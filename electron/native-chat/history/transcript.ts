import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { redactSecretPatterns } from '../../redaction-patterns'
import { resolveRelocatedPath } from '../../relocated-folders'
import { CHAT_FILE_CHANGE_SCAN_LIMITS, isSafeSystemOpenFileName } from '../../ui-bridge/core/chat-contract'
import { redactChatContentText } from '../events'
import { mapErrorToNativeChatError, toChatUiError, type ChatMessageAttachmentInput, type ChatErrorCode, type UiDomainError } from '../types'
import { isPathInside, stripVerbatimPrefix } from './history-files'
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
const { maxDiffPreviewLines, maxDiffPreviewBytes } = CHAT_FILE_CHANGE_SCAN_LIMITS
const binaryExtensions = new Set([
  'png', 'jpeg', 'jpg', 'gif', 'webp', 'bmp', 'ico', 'tif', 'tiff', 'heic', 'heif', 'avif',
  'mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v',
  'pdf', 'doc', 'docx', 'odt', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp',
  'zip', 'gz', 'tar', '7z', 'rar', 'bz2', 'xz', 'exe', 'dll', 'bin', 'wasm', 'sqlite', 'db', 'woff', 'woff2', 'ttf', 'otf',
])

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

/** The displayed path must round-trip to exactly the same file in the open/reveal handler. */
export function isSafeHistoryRelativePath(relative: string): boolean {
  if (!relative || relative.length > 4096 || relative !== relative.trim()
    || /\[(?:REDACTED|TRUNCATED|CIRCULAR|CODEX_HOME|HOME)\]|%\w+%/i.test(relative)
    || /^(?:~[^/]*|\$(?:\{[^}]+\}|\w+))(?:\/|$)/.test(relative)) return false
  const parts = relative.split('/')
  return parts.length <= 64 && parts.every(part =>
    !!part && part.length <= 255 && !/[\\<>:"|?*\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]|[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(part.split('.')[0].trim()))
}

/** 项目里的给相对位置，项目外的只给文件名。 */
export function describeHistoryFile(filePath: string, scope: HistoryPathScope): HistoryFileName {
  const windows = process.platform === 'win32'
  const file = windows ? stripVerbatimPrefix(filePath) : filePath
  const folders = windows ? scope.projectFolders.map(stripVerbatimPrefix) : scope.projectFolders
  const base = folders[0]
  const outside = { name: file.split(/[\\/]/).filter(Boolean).pop() ?? '', outside: true }
  // Reject ambiguous input before resolve can turn a drive-relative path or
  // a traversal through an unknown directory into a different, local file.
  if (!base || !path.isAbsolute(base) || !file || file !== file.trim() || /^[\\/]{2}|[\\/]\.?$|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file)
    || (windows ? /^(?:[\\/]|[a-z]:(?![\\/]))/i.test(file) : file.includes('\\'))) return outside
  const absolute = path.resolve(base, file)
  for (const folder of folders) {
    if (!path.isAbsolute(folder)) continue
    if (isPathInside(folder, absolute)) {
      const name = path.relative(folder, absolute).split(path.sep).join('/')
      return isSafeHistoryRelativePath(name) ? { name, outside: false } : outside
    }
    if (path.relative(folder, absolute) === '') return { name: '.', outside: false }
  }
  return outside
}

export interface HistoryFileChangeInput {
  readonly path: string
  readonly previousPath?: string
  readonly kind: HistoryFileChangeKind
  readonly linesAdded?: number
  readonly linesRemoved?: number
  /** Added files carry their initial text. Updates carry a patch, never a path to read later. */
  readonly diff?: string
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
  /** 工具记下的步骤编号跟实时上报的不同，按实时编号核对原件。空串表示无法核实。 */
  readonly fileActionId?: string
  /** 只有做成了的才算改动。 */
  readonly fileChanges?: readonly HistoryFileChangeInput[]
  /** 片段不全，不能据此新增文件或展示这份文件的对比。null 表示连涉及哪份文件都无法确定。 */
  readonly incompleteFilePaths?: readonly (string | null)[]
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
  markIncompleteFile(file: string | null): void
  /** 收尾并返回这一轮的消息，从旧到新。 */
  finish(end: HistoryTurnEnd, at?: string): HistoryMessageRecord[]
}

type Draft<T = HistoryMessageRecord> = { -readonly [K in keyof T]: T[K] }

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

interface ChangePreview {
  readonly diffText: string
  readonly truncated: boolean
}

// Only the original item kept by the main process can retrieve its preview.
// Cloning a message for IPC copies neither a patch nor a pointer to its contents.
const previews = new WeakMap<HistoryFileChangeItem, ChangePreview>()
const historyActions = new WeakMap<HistoryFileChangeItem, string>()

export function readChangePreview(item: HistoryFileChangeItem): ChangePreview | undefined {
  return previews.get(item)
}

export function readHistoryChangeAction(item: HistoryFileChangeItem): string | undefined {
  return historyActions.get(item)
}

/** For tools which report a single replacement instead of a unified patch. */
export function describeReplacement(args: Record<string, unknown>): string | undefined {
  const { old_string: before, new_string: after } = args
  if (typeof before !== 'string' || typeof after !== 'string' || before === after || args.replace_all === true) return
  // A prefix of either side cannot establish the extent of a replacement.
  if (before.length + after.length > 2 * maxDiffPreviewBytes) return
  function lines(text: string): string[] {
    // The shared lines may be the only markers of a multiline secret.
    return text ? redactSecretPatterns(text).replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n') : []
  }
  const old = lines(before)
  const next = lines(after)
  let start = 0
  while (start < old.length && start < next.length && old[start] === next[start]) start++
  while (old.length > start && next.length > start && old.at(-1) === next.at(-1)) {
    old.pop()
    next.pop()
  }
  if (start === old.length && start === next.length) return
  return [...old.slice(start).map(line => '-' + line), ...next.slice(start).map(line => '+' + line)].join('\n')
}

function makePreview(diff: string, added: boolean, scope: HistoryPathScope): ChangePreview | undefined {
  // Bound the work of path and credential matching too. Never feed them a
  // partial line: e.g. a URL missing its final @ no longer looks sensitive.
  let raw = diff.slice(0, maxDiffPreviewBytes).replace(/\r\n?/g, '\n')
  let truncated = diff.length > maxDiffPreviewBytes
  if (truncated) raw = raw.slice(0, raw.lastIndexOf('\n') + 1)
  if (!raw) return
  const source = raw.replace(/\n$/, '').split('\n', maxDiffPreviewLines + 1)
  if (source.length > maxDiffPreviewLines) truncated = true
  const visible = hideLocalPaths(source.slice(0, maxDiffPreviewLines).join('\n'), scope)
  // A quoted credential can span lines. Supply both possible closing
  // quotes at the cut so the redactor can still recognise its entire body.
  const safe = truncated ? redactSecretPatterns(visible + '\n"\'').replace(/\n"'$|'$/, '') : redactSecretPatterns(visible)
  const lines = safe.replace(/[\x01-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '\ufffd')
    .split('\n', maxDiffPreviewLines + 1)
  const text = lines.slice(0, maxDiffPreviewLines).map(line => added ? '+' + line : line).join('\n')
  if (!text) return
  const bytes = Buffer.from(text.slice(0, maxDiffPreviewBytes + 1))
  let end = Math.min(bytes.length, maxDiffPreviewBytes)
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return { diffText: bytes.toString('utf8', 0, end), truncated: truncated || end < bytes.length || lines.length > maxDiffPreviewLines }
}

export function changeLocation(filePath: string, scope: HistoryPathScope) {
  const { name, outside } = describeHistoryFile(filePath, scope)
  // Outside entries disclose only the basename. Using it as an identity
  // would let unrelated files erase each other or a real project change.
  if (outside || name === '.') return { name, outside: true, key: 'outside:' + filePath }
  return { name, outside: false, key: 'inside:' + (process.platform === 'win32' ? name.toLowerCase() : name) }
}

export function mergeFileChange(
  changes: Map<string, HistoryFileChangeItem>,
  change: HistoryFileChangeInput,
  scope: HistoryPathScope,
): Draft<HistoryFileChangeItem> | undefined {
  const file = changeLocation(change.path, scope)
  const previous = change.previousPath ? changeLocation(change.previousPath, scope) : null
  const source = previous && changes.get(previous.key)
  const existing = source ?? changes.get(file.key)
  if (previous && previous.key !== file.key) changes.delete(previous.key)
  if (existing?.kind === 'added' && change.kind === 'deleted') {
    // 同一轮里建了又删，对客户来说什么都没留下。
    changes.delete(file.key)
    return
  }
  let kind = change.kind
  if (existing?.kind === 'added') kind = 'added'
  else if (existing?.kind === 'deleted' && kind === 'added') kind = 'modified'
  else if (existing?.kind === 'renamed' && kind === 'modified') kind = 'renamed'
  const previousRelativePath = existing?.previousRelativePath ?? (previous && !previous.outside ? previous.name : undefined)
  // A later edit does not describe the whole turn. Keep the filename but
  // never offer only the last patch as a complete comparison.
  const isText = !change.diff?.includes('\0') && !binaryExtensions.has(path.extname(file.name).slice(1).toLowerCase())
  const preview = !existing && isText && !file.outside && !previous?.outside && kind !== 'deleted' && change.diff
    ? makePreview(change.diff, kind === 'added', scope) : undefined
  const item: HistoryFileChangeItem = {
    changeId: existing?.changeId ?? randomUUID(),
    relativePath: file.name,
    ...(previousRelativePath ? { previousRelativePath } : {}),
    kind,
    // 改过几次的行数不能相加（后一次可能改掉前一次加的行），算不准就不给。
    ...(!existing && change.linesAdded !== undefined ? { linesAdded: change.linesAdded } : {}),
    ...(!existing && change.linesRemoved !== undefined ? { linesRemoved: change.linesRemoved } : {}),
    isText,
    diffAvailable: !!preview,
    outsideProjectFolder: file.outside,
    systemOpenable: !file.outside && kind !== 'deleted' && isSafeSystemOpenFileName(file.name),
  }
  if (preview) previews.set(item, preview)
  changes.set(file.key, item)
  return item
}

export function createHistoryTurn(turnId: string, scope: HistoryPathScope, latestFiles?: Map<string, Draft<HistoryFileChangeItem>>): HistoryTurnBuilder {
  const messages: Draft[] = []
  const usedIds = new Set<string>()
  const steps = new Map<string, Draft>()
  const changes = new Map<string, HistoryFileChangeItem>()
  const incompleteFiles = new Set<string | null>()
  let sequence = 0
  let sawCommand = false

  function markIncompleteFile(file: string | null): void {
    incompleteFiles.add(file === null ? null : changeLocation(file, scope).key)
  }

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
    markIncompleteFile,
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
      if (result.status === 'completed' && draft.activity.kind === 'edit-file') {
        const actionId = result.fileActionId ?? id
        for (const file of result.incompleteFilePaths ?? []) markIncompleteFile(file)
        for (const change of result.fileChanges ?? []) {
          const item = mergeFileChange(changes, change, scope)
          if (!item) continue
          // The transcript alone cannot say that an open action is available.
          item.fileActionUnavailable = true
          if (actionId) historyActions.set(item, actionId)
        }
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
      const hasFileReport = changes.size > 0 || incompleteFiles.size > 0
      if (!closing && (end.kind !== 'completed' || hasFileReport)) {
        closing = push('end', 'assistant', '', at ?? last?.createdAt ?? new Date(0).toISOString())
      }
      // 整轮标成完成却只留下步骤时，切页前记下这轮没有正文。单看末页的一步，
      // 分不出之前是否已给过答复。是否真的中断仍要由同一轮的拒绝记录确认。
      const tail = closing ?? last
      if (end.kind === 'completed' && hasProgress && tail && !closing?.content) tail.hasProgress = true
      if (end.kind === 'completed' && closing?.content.trim() && last && last !== closing) tailsAfterAnswer.add(last)
      if (closing) {
        if (hasFileReport) {
          // 只影响侧栏，不改旧轮正文。完全不知涉及哪份文件时，旧对比都不能再当成最新结果。
          if (latestFiles && incompleteFiles.has(null)) {
            for (const prior of latestFiles.values()) prior.hasLaterUnconfirmedEdit = true
            latestFiles.clear()
          } else {
            for (const key of incompleteFiles) {
              if (key === null || changes.has(key)) continue
              const prior = latestFiles?.get(key)
              if (prior) prior.hasLaterUnconfirmedEdit = true
            }
          }
          // 残缺的片段可能在另一条工具记录里，等整轮收齐再判断。新对象不带原来的预览。
          const items = [...changes].map(([key, item]) => {
            let file = item
            if (incompleteFiles.has(null) || incompleteFiles.has(key)) {
              const { linesAdded, linesRemoved, ...rest } = item
              file = { ...rest, diffAvailable: false }
            }
            if (!file.outsideProjectFolder) latestFiles?.set(key, file)
            return file
          })
          // 命令改了哪些文件，工具的记录里没有，不能说这就是全部。
          closing.fileChanges = { turnId, items, totalCount: items.length, complete: !sawCommand && !incompleteFiles.size }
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
  // Count the whole file without allocating a line array for a large patch.
  let lines = /[\r\n]$/.test(text) ? 0 : 1
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) lines++
  }
  return lines
}

export function countDiffLines(diff: string): { linesAdded: number; linesRemoved: number } {
  let linesAdded = 0
  let linesRemoved = 0
  // Match the viewer: after a hunk starts, even "--- " is changed text.
  const hunk = diff.search(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m)
  const headerEnd = hunk >= 0 ? hunk : /^--- (?:\/dev\/null|a\/[^\r\n]+)\r?\n\+\+\+ (?:\/dev\/null|b\/[^\r\n]+)(?:\r?\n|$)/.exec(diff)?.[0].length ?? 0
  for (const match of diff.matchAll(/^[+-]/gm)) {
    if (match.index < headerEnd && (diff.startsWith('+++ ', match.index) || diff.startsWith('--- ', match.index))) continue
    if (match[0] === '+') linesAdded += 1
    else linesRemoved += 1
  }
  return { linesAdded, linesRemoved }
}

export function toIsoTime(value: unknown, fallback: string): string {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : fallback
}

export const UNKNOWN_TIME = new Date(0).toISOString()
export const COMPACTED_NOTICE = '较早的内容已压缩。'
