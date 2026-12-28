import path from 'node:path'
import { redactSecretPatterns } from '../../redaction-patterns'
import { resolveRelocatedPath } from '../../relocated-folders'
import { redactChatContentText } from '../events'
import { mapErrorToNativeChatError, toChatUiError, type ChatMessageAttachmentInput, type ChatErrorCode, type UiDomainError } from '../types'
import { isPathInside } from './history-files'
import type {
  HistoryActivityKind,
  HistoryActivityRecord,
  HistoryActivityStatus,
  HistoryFileChangeItem,
  HistoryFileChangeKind,
  HistoryMessageRecord,
  HistoryTurnStopReason,
} from './types'

const MAX_COMMAND_LENGTH = 8_000
const MAX_OUTPUT_LENGTH = 32_000
const MAX_LABEL_LENGTH = 500
const MAX_FILE_NAMES = 50

export interface HistoryPathScope {
  /** 项目文件夹，以及工具记下来的同一个文件夹的另一种写法。 */
  readonly projectFolders: readonly string[]
  readonly userHomes: readonly string[]
}

/** 搬过家的文件夹有两个写法，命令和输出里哪个都可能出现，两个都要换掉。 */
export function buildHistoryPathScope(projectFolders: readonly string[], userHome: string): HistoryPathScope {
  function withActualLocations(folders: readonly string[]): string[] {
    return [...new Set(folders.flatMap((folder) => (folder ? [folder, resolveRelocatedPath(folder)] : [])))]
  }
  return { projectFolders: withActualLocations(projectFolders), userHomes: withActualLocations([userHome]) }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 同一个位置在命令和输出里可能写成 \、\\ 或 /，空格也可能写成“\ ”或 %20，都要认出来。 */
function folderPattern(folder: string): string {
  const parts = folder.split(/[\\/]+/).map((part) => escapeRegExp(part).replace(/ /g, '(?:\\\\? |%20)'))
  const [, letter] = /^([a-z]):$/i.exec(parts[0] ?? '') ?? []
  // Git Bash 写成 /c/…，WSL 写成 /mnt/c/…。
  if (letter && parts.length > 1) parts[0] = `(?:${letter}:|(?:[\\\\/]mnt)?[\\\\/]${letter})`
  return parts.join('[\\\\/]+')
}

/** 命令和输出里的项目文件夹换成相对位置，主目录换成 ~：完整的本地路径不交给界面。 */
export function hideLocalPaths(text: string, scope: HistoryPathScope): string {
  const flags = process.platform === 'win32' ? 'gi' : 'g'
  let result = text
  for (const [folder, inside, itself] of [
    ...scope.projectFolders.map((folder) => [folder, '', '.'] as const),
    ...scope.userHomes.map((folder) => [folder, '~/', '~'] as const),
  ]) {
    const trimmed = folder.replace(/[\\/]+$/, '')
    // 空的、或者就是盘符根目录：换掉它等于把所有路径都改乱。
    if (!trimmed || /^[a-z]:$/i.test(trimmed)) continue
    // 中文后面常常直接跟路径，中间没有空格。
    const pattern = `(?<![A-Za-z0-9_.-])${folderPattern(trimmed)}`
    result = result
      .replace(new RegExp(`${pattern}[\\\\/]+(?=[^\\s"'\`<>|;&)])`, `${flags}u`), () => inside)
      .replace(new RegExp(`${pattern}(?![\\p{L}\\p{N}_.-])`, `${flags}u`), () => itself)
  }
  return result
}

export interface HistoryFileName {
  readonly name: string
  readonly outside: boolean
}

/** 项目里的给相对位置，项目外的只给文件名。 */
export function describeHistoryFile(filePath: string, scope: HistoryPathScope): HistoryFileName {
  const base = scope.projectFolders[0]!
  const absolute = path.resolve(base, filePath)
  for (const folder of scope.projectFolders) {
    if (isPathInside(folder, absolute)) {
      return { name: path.relative(folder, absolute).split(path.sep).join('/'), outside: false }
    }
    if (path.relative(folder, absolute) === '') return { name: '.', outside: false }
  }
  // Windows 的记录里可能混着 /，两种分隔都切，别把整条路径当成文件名交出去。
  return { name: absolute.split(/[\\/]/).filter(Boolean).pop() ?? '', outside: true }
}

export interface HistoryFileChangeInput {
  readonly path: string
  readonly previousPath?: string
  readonly kind: HistoryFileChangeKind
  readonly linesAdded?: number
  readonly linesRemoved?: number
}

export interface HistoryStepInput {
  readonly id: string
  readonly at: string
  readonly toolName: string
  readonly kind: HistoryActivityKind
  readonly label?: string | null
  readonly command?: string | null
  readonly files?: readonly string[]
  readonly connectorName?: string | null
  readonly subagent?: { readonly displayName: string; readonly taskSummary: string }
}

export interface HistoryStepResult {
  readonly status: Exclude<HistoryActivityStatus, 'running'>
  readonly output?: string | null
  readonly durationMs?: number | null
  /** 只有做成了的才算改动。 */
  readonly fileChanges?: readonly HistoryFileChangeInput[]
}

export type HistoryTurnEnd =
  | { readonly kind: 'completed' }
  /** 没有 reason：工具没记下是客户点的停止还是软件退出，不替它猜。 */
  | { readonly kind: 'stopped'; readonly reason?: HistoryTurnStopReason }
  | { readonly kind: 'failed'; readonly error: unknown }

export interface HistoryTurnBuilder {
  user(id: string, text: string, at: string, attachments?: readonly ChatMessageAttachmentInput[], skillIds?: readonly string[]): void
  text(id: string, text: string, at: string): void
  reasoning(id: string, text: string, at: string, durationMs?: number | null): void
  notice(id: string, text: string, at: string): void
  step(input: HistoryStepInput): void
  hasStep(id: string): boolean
  settleStep(id: string, result: HistoryStepResult): void
  /** 收尾并返回这一轮的消息，从旧到新。 */
  finish(end: HistoryTurnEnd, at?: string): HistoryMessageRecord[]
}

type Draft = { -readonly [K in keyof HistoryMessageRecord]: HistoryMessageRecord[K] }

// Pages slice the original messages. Keep positive evidence on the tail
// when the answer may be cut off, without adding a field to IPC or the index.
const tailsAfterAnswer = new WeakSet<HistoryMessageRecord>()

export function followsCompletedAnswer(message: HistoryMessageRecord): boolean {
  return tailsAfterAnswer.has(message)
}

function capText(text: string, maximum: number): string {
  return text.length > maximum ? text.slice(0, maximum) : text
}

function toFailure(error: unknown): UiDomainError<ChatErrorCode> {
  const mapped = mapErrorToNativeChatError(error, {
    fallbackCode: 'PROVIDER_RESPONSE_FAILED',
  })
  // The transcript has no account or gateway evidence. Only a matching receipt may suggest a top-up.
  return toChatUiError(mapped.chatErrorCode === 'INSUFFICIENT_BALANCE'
    ? mapErrorToNativeChatError({ code: 'MODEL_TEMPORARILY_UNAVAILABLE' }) : mapped)
}

function mergeFileChange(
  changes: Map<string, HistoryFileChangeItem>,
  change: HistoryFileChangeInput,
  turnId: string,
  scope: HistoryPathScope,
): void {
  const file = describeHistoryFile(change.path, scope)
  const previous = change.previousPath ? describeHistoryFile(change.previousPath, scope) : null
  const existing = changes.get(change.path)
  if (existing?.kind === 'added' && change.kind === 'deleted') {
    // 同一轮里建了又删，对客户来说什么都没留下。
    changes.delete(change.path)
    return
  }
  const kind = existing?.kind === 'added'
    ? 'added'
    : existing?.kind === 'deleted' && change.kind === 'added' ? 'modified' : change.kind
  changes.set(change.path, {
    changeId: existing?.changeId ?? `${turnId}:change:${changes.size + 1}`,
    relativePath: file.name,
    ...(previous ? { previousRelativePath: previous.name } : {}),
    kind,
    // 改过几次的行数不能相加（后一次可能改掉前一次加的行），算不准就不给。
    ...(!existing && change.linesAdded !== undefined ? { linesAdded: change.linesAdded } : {}),
    ...(!existing && change.linesRemoved !== undefined ? { linesRemoved: change.linesRemoved } : {}),
    isText: true,
    diffAvailable: false,
    outsideProjectFolder: file.outside,
  })
}

export function createHistoryTurn(turnId: string, scope: HistoryPathScope): HistoryTurnBuilder {
  const messages: Draft[] = []
  const usedIds = new Set<string>()
  const steps = new Map<string, Draft>()
  const changes = new Map<string, HistoryFileChangeItem>()
  let sequence = 0
  let sawCommand = false

  // 工具给的编号会重复（Codex 的 msg_ 编号跨轮重复过），消息编号要当分页的锚点，必须唯一。
  function messageId(id: string): string {
    const base = `${turnId}:${id}`
    let candidate = base
    for (let copy = 2; usedIds.has(candidate); copy += 1) candidate = `${base}:${copy}`
    usedIds.add(candidate)
    return candidate
  }

  function push(id: string, role: HistoryMessageRecord['role'], content: string, createdAt: string): Draft {
    const draft: Draft = {
      messageId: messageId(id),
      turnId,
      role,
      content: redactChatContentText(content, []),
      createdAt,
      status: 'completed',
    }
    messages.push(draft)
    return draft
  }

  function safeText(text: string): string {
    return redactSecretPatterns(hideLocalPaths(text, scope))
  }

  function nextActivity(id: string, kind: HistoryActivityKind, status: HistoryActivityStatus): HistoryActivityRecord {
    sequence += 1
    return { activityId: `${turnId}:${id}`, sequence, kind, status }
  }

  return {
    user(id, text, at, attachments, skillIds) {
      const draft = push(id, 'user', text, at)
      if (attachments && attachments.length > 0) draft.attachments = attachments
      if (skillIds && skillIds.length > 0) draft.skillIds = skillIds
    },
    text(id, text, at) {
      if (text.trim()) push(id, 'assistant', text, at)
    },
    reasoning(id, text, at, durationMs) {
      if (!text.trim()) return
      const draft = push(id, 'reasoning', text, at)
      draft.activity = {
        ...nextActivity(id, 'thinking', 'completed'),
        ...(typeof durationMs === 'number' && durationMs > 0 ? { durationMs } : {}),
      }
    },
    notice(id, text, at) {
      push(id, 'system', text, at)
    },
    step(input) {
      if (steps.has(input.id)) return
      if (input.kind === 'command') sawCommand = true
      const draft = push(input.id, 'tool', '', input.at)
      draft.toolName = input.toolName
      const fileNames = (input.files ?? []).slice(0, MAX_FILE_NAMES).map((file) => describeHistoryFile(file, scope).name).filter(Boolean)
      draft.activity = {
        ...nextActivity(input.id, input.kind, 'running'),
        ...(input.label?.trim() ? { label: capText(safeText(input.label.trim()), MAX_LABEL_LENGTH) } : {}),
        ...(input.command ? { command: capText(safeText(input.command), MAX_COMMAND_LENGTH) } : {}),
        ...(fileNames.length > 0 ? { fileNames } : {}),
        ...(input.connectorName ? { connectorName: input.connectorName } : {}),
        ...(input.subagent
          ? {
              subagent: {
                subagentId: `${turnId}:${input.id}`,
                displayName: input.subagent.displayName,
                taskSummary: capText(safeText(input.subagent.taskSummary), MAX_LABEL_LENGTH),
              },
            }
          : {}),
      }
      steps.set(input.id, draft)
    },
    hasStep(id) {
      return steps.has(id)
    },
    settleStep(id, result) {
      const draft = steps.get(id)
      if (!draft?.activity || draft.activity.status !== 'running') return
      // 先脱敏再截：反过来会把一把密钥截成认不出的半截漏出去。
      const output = result.output ? safeText(capText(result.output, MAX_OUTPUT_LENGTH * 4)) : ''
      draft.activity = {
        ...draft.activity,
        status: result.status,
        ...(output.trim() ? { output: capText(output, MAX_OUTPUT_LENGTH) } : {}),
        ...(output.length > MAX_OUTPUT_LENGTH ? { outputTruncated: true } : {}),
        ...(typeof result.durationMs === 'number' && result.durationMs >= 0 ? { durationMs: result.durationMs } : {}),
      }
      if (result.status === 'failed') draft.status = 'failed'
      if (result.status === 'completed') {
        for (const change of result.fileChanges ?? []) mergeFileChange(changes, change, turnId, scope)
      }
    },
    finish(end, at) {
      for (const draft of steps.values()) {
        if (draft.activity?.status !== 'running') continue
        draft.activity = { ...draft.activity, status: 'stopped' }
        draft.status = 'stopped'
      }
      const hasProgress = messages.some((message) => message.role !== 'user' && message.role !== 'system')
      const last = messages.at(-1)
      let closing = last?.role === 'assistant' ? last : undefined
      if (!closing && end.kind === 'completed') closing = messages.filter((message) => message.role === 'assistant').pop()
      if (!closing && (end.kind !== 'completed' || changes.size > 0)) {
        closing = push('end', 'assistant', '', at ?? last?.createdAt ?? new Date(0).toISOString())
      }
      // 整轮标成完成却只留下步骤时，切页前记下这轮没有正文。单看末页的一步，
      // 分不出之前是否已给过答复。是否真的中断仍要由同一轮的拒绝记录确认。
      const tail = closing ?? last
      if (end.kind === 'completed' && hasProgress && tail && !closing?.content) tail.hasProgress = true
      if (end.kind === 'completed' && closing?.content.trim() && last && last !== closing) tailsAfterAnswer.add(last)
      if (closing) {
        if (changes.size > 0) {
          const items = [...changes.values()]
          // 命令改了哪些文件，工具的记录里没有，不能说这就是全部。
          closing.fileChanges = { turnId, items, totalCount: items.length, complete: !sawCommand }
        }
        // 没看到进展不等于没有：没说完的字有的工具不落盘。只报看到的，缺省时界面按有进展处理。
        if (end.kind !== 'completed' && hasProgress) closing.hasProgress = true
        if (end.kind === 'stopped') {
          closing.status = 'stopped'
          if (end.reason) closing.stopReason = end.reason
        }
        if (end.kind === 'failed') {
          closing.status = 'failed'
          closing.failure = toFailure(end.error)
          if (closing.failure.code === 'CONTEXT_FULL') closing.stopReason = 'context-full'
        }
      }
      return messages
    },
  }
}

export function countLines(text: string): number {
  if (!text) return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

export function countDiffLines(diff: string): { linesAdded: number; linesRemoved: number } {
  let linesAdded = 0
  let linesRemoved = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) linesAdded += 1
    else if (line.startsWith('-') && !line.startsWith('---')) linesRemoved += 1
  }
  return { linesAdded, linesRemoved }
}

export function toIsoTime(value: unknown, fallback: string): string {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : fallback
}

export const UNKNOWN_TIME = new Date(0).toISOString()
export const COMPACTED_NOTICE = '较早的内容已压缩。'
