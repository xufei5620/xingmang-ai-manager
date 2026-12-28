import path from 'node:path'
import { isRecord } from '../../input-guards'
import { localPathPresentSync } from '../../safe-local-data'
import type { ChatMessageAttachmentInput } from '../types'
import {
  forEachJsonLine,
  historyReadFailed,
  listChildDirectories,
  readHistoryFile,
  sameProjectFolder,
  throwIfAborted,
} from './history-files'
import {
  COMPACTED_NOTICE,
  UNKNOWN_TIME,
  countLines,
  createHistoryTurn,
  toIsoTime,
  type HistoryFileChangeInput,
  buildHistoryPathScope,
  type HistoryPathScope,
  type HistoryStepInput,
  type HistoryStepResult,
  type HistoryTurnBuilder,
  type HistoryTurnEnd,
} from './transcript'
import type { HistoryMessageRecord, NativeChatHistorySource } from './types'

const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MAX_TRANSCRIPT_BYTES = 128 * 1024 * 1024
// 一行里可能带着几张图片的 base64。
const MAX_LINE_BYTES = 48 * 1024 * 1024
const MAX_PROJECT_FOLDERS = 10_000

export interface ClaudeHistoryOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly userHome: string
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function blocksOf(content: unknown): Record<string, unknown>[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content.filter(isRecord) : []
}

function describeClaudeTool(name: string, input: Record<string, unknown>): Omit<HistoryStepInput, 'id' | 'at'> {
  const file = text(input.file_path) || text(input.notebook_path) || text(input.path)
  const files = file ? [file] : []
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  if (mcp) return { toolName: mcp[2]!, kind: 'connector', connectorName: mcp[1]! }
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return { toolName: name, kind: 'command', command: text(input.command), label: text(input.description) }
    case 'Read':
      return { toolName: name, kind: 'read-file', files }
    case 'LS':
      return { toolName: name, kind: 'list-directory', files }
    case 'Glob':
    case 'Grep':
      return { toolName: name, kind: 'search', label: text(input.pattern) }
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return { toolName: name, kind: 'edit-file', files }
    case 'WebSearch':
      return { toolName: name, kind: 'web', label: text(input.query) }
    case 'WebFetch':
      return { toolName: name, kind: 'web', label: text(input.url) }
    case 'Agent':
    case 'Task':
      return {
        toolName: name,
        kind: 'subagent',
        subagent: {
          displayName: text(input.subagent_type) || '子智能体',
          taskSummary: text(input.description) || text(input.prompt),
        },
      }
    default:
      return { toolName: name, kind: 'other' }
  }
}

function readClaudeFileChange(result: unknown): HistoryFileChangeInput[] {
  if (!isRecord(result) || !text(result.filePath)) return []
  if (result.type === 'create') {
    return [{ path: text(result.filePath), kind: 'added', diff: text(result.content), linesAdded: countLines(text(result.content)), linesRemoved: 0 }]
  }
  if (!Array.isArray(result.structuredPatch)) return []
  let linesAdded = 0
  let linesRemoved = 0
  const patch: string[] = []
  for (const hunk of result.structuredPatch) {
    if (isRecord(hunk) && Number.isSafeInteger(hunk.oldStart) && Number.isSafeInteger(hunk.newStart)) {
      patch.push('@@ -' + hunk.oldStart + ' +' + hunk.newStart + ' @@')
    }
    for (const line of isRecord(hunk) && Array.isArray(hunk.lines) ? hunk.lines : []) {
      patch.push(text(line))
      if (text(line).startsWith('+')) linesAdded += 1
      else if (text(line).startsWith('-')) linesRemoved += 1
    }
  }
  return [{ path: text(result.filePath), kind: 'modified', diff: patch.join('\n'), linesAdded, linesRemoved }]
}

function readClaudeToolResult(block: Record<string, unknown>, row: Record<string, unknown>): HistoryStepResult {
  const output = blocksOf(block.content).map((part) => text(part.text)).filter(Boolean).join('\n')
  const result = row.toolUseResult
  if (block.is_error === true) {
    if (typeof row.toolDenialKind === 'string') return { status: 'denied' }
    return { status: isRecord(result) && result.interrupted === true ? 'stopped' : 'failed', output }
  }
  return { status: 'completed', output, fileChanges: readClaudeFileChange(result) }
}

/** Claude 把自己跑的斜杠命令、系统提示也写成 user，这些不是客户说的话。 */
function isInjectedText(value: string): boolean {
  return /^\s*<(?:system-reminder|command-name|command-message|local-command-(?:stdout|stderr|caveat)|bash-(?:input|stdout|stderr)|task-notification)>/.test(value)
}

function readUserPrompt(row: Record<string, unknown>, id: string): { text: string; attachments: ChatMessageAttachmentInput[] } | null {
  const message = isRecord(row.message) ? row.message : {}
  const texts: string[] = []
  const attachments: ChatMessageAttachmentInput[] = []
  for (const block of blocksOf(message.content)) {
    if (block.type === 'text' && !isInjectedText(text(block.text))) texts.push(text(block.text))
    if (block.type !== 'image' && block.type !== 'document') continue
    const source = isRecord(block.source) ? block.source : {}
    const data = text(source.data)
    const kind = block.type === 'image' ? 'image' : source.type === 'text' ? 'text' : 'file'
    attachments.push({
      attachmentId: `history:${id}:${attachments.length + 1}`,
      name: text(block.title) || (kind === 'image' ? '图片' : '附件'),
      kind,
      ...(text(source.media_type) ? { mimeType: text(source.media_type) } : {}),
      sizeBytes: source.type === 'base64' ? Buffer.byteLength(data, 'base64') : Buffer.byteLength(data),
    })
  }
  return texts.length > 0 || attachments.length > 0 ? { text: texts.join('\n'), attachments } : null
}

function claudeFailure(row: Record<string, unknown>, message: Record<string, unknown>): HistoryTurnEnd {
  // 停下、关掉软件、断网，留下的都是同一条“连接断开”，不替它猜是哪种。
  if (row.apiError === 'connection_failed') return { kind: 'stopped' }
  return {
    kind: 'failed',
    error: {
      message: blocksOf(message.content).map((block) => text(block.text)).join('\n'),
      ...(typeof row.apiErrorStatus === 'number' ? { statusCode: row.apiErrorStatus } : {}),
    },
  }
}

export interface ClaudeTranscriptParser {
  row(raw: unknown): void
  finish(): {
    messages: HistoryMessageRecord[]
    title: string | null
    modelId: string | null
    updatedAt: string | null
    cwd: string | null
    unrecognized: number
  }
}

export function createClaudeTranscriptParser(buildScope: (recordedFolder: string | null) => HistoryPathScope): ClaudeTranscriptParser {
  const messages: HistoryMessageRecord[] = []
  const seenRows = new Set<string>()
  let turn: HistoryTurnBuilder | null = null
  let end: HistoryTurnEnd = { kind: 'completed' }
  let turnCount = 0
  let title: string | null = null
  let customTitle: string | null = null
  let modelId: string | null = null
  let updatedAt: string | null = null
  let cwd: string | null = null
  let scope = buildScope(null)
  let unrecognized = 0

  function closeTurn(): void {
    if (turn) messages.push(...turn.finish(end, updatedAt ?? undefined))
    turn = null
  }

  function openTurn(id: string): HistoryTurnBuilder {
    closeTurn()
    turnCount += 1
    end = { kind: 'stopped', reason: 'app-restarted' }
    turn = createHistoryTurn(id || `turn-${turnCount}`, scope)
    return turn
  }

  function userRow(row: Record<string, unknown>, message: Record<string, unknown>, id: string, at: string): void {
    let handled = false
    for (const block of blocksOf(message.content)) {
      if (block.type !== 'tool_result') continue
      handled = true
      turn?.settleStep(text(block.tool_use_id), readClaudeToolResult(block, row))
    }
    if (handled) return
    const words = blocksOf(message.content).map((block) => text(block.text)).join('\n')
    if (row.interruptedByCancel === true || /^\[Request interrupted by user(?: for tool use)?\]\s*$/.test(words)) {
      end = { kind: 'stopped', reason: 'user-stopped' }
      return
    }
    if (row.isMeta === true || row.isCompactSummary === true || row.rowSource === 'harness') return
    const prompt = readUserPrompt(row, id)
    // 同一个 promptId 会出现在好几行上，轮次用这一行自己的编号，才不会两轮撞在一起。
    if (prompt) openTurn(id).user(id, prompt.text, at, prompt.attachments)
  }

  function assistantRow(row: Record<string, unknown>, message: Record<string, unknown>, id: string, at: string): void {
    const current = turn ?? openTurn(id)
    if (row.isApiErrorMessage === true || message.model === '<synthetic>') {
      // “没有要回复的”这类占位不是错误，也不是回答。
      if (row.isApiErrorMessage === true) end = claudeFailure(row, message)
      return
    }
    if (text(message.model)) modelId = text(message.model)
    for (const [index, block] of blocksOf(message.content).entries()) {
      const blockId = `${id}:${index}`
      if (block.type === 'text') {
        current.text(blockId, text(block.text), at)
        const unfinished = row.isAbortedMidStream === true || message.stop_reason === 'tool_use'
        end = unfinished ? { kind: 'stopped', reason: 'app-restarted' } : { kind: 'completed' }
      } else if (block.type === 'thinking') {
        current.reasoning(blockId, text(block.thinking), at, typeof row.thinkingDurationMs === 'number' ? row.thinkingDurationMs : null)
      } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
        const input = isRecord(block.input) ? block.input : {}
        current.step({ id: text(block.id) || blockId, at, ...describeClaudeTool(text(block.name), input) })
        end = { kind: 'stopped', reason: 'app-restarted' }
        // 由服务商那边执行的步骤没有单独的结果行。
        if (block.type === 'server_tool_use') current.settleStep(text(block.id) || blockId, { status: 'completed' })
      }
    }
  }

  return {
    row(raw) {
      if (!isRecord(raw)) {
        unrecognized += 1
        return
      }
      if (raw.type === 'ai-title' || raw.type === 'summary') title = text(raw.aiTitle) || text(raw.summary) || title
      if (raw.type === 'custom-title') customTitle = text(raw.customTitle) || customTitle
      if (raw.type === 'system' && raw.subtype === 'compact_boundary' && turn) {
        turn.notice(text(raw.uuid) || 'compact', COMPACTED_NOTICE, toIsoTime(raw.timestamp, updatedAt ?? UNKNOWN_TIME))
        return
      }
      if ((raw.type !== 'user' && raw.type !== 'assistant') || raw.isSidechain === true) return
      if (!isRecord(raw.message)) {
        unrecognized += 1
        return
      }
      const id = text(raw.uuid)
      if (id && seenRows.has(id)) return
      if (id) seenRows.add(id)
      if (cwd === null && text(raw.cwd)) {
        cwd = text(raw.cwd)
        // 工具记的可能是同一个文件夹的另一种写法，两种都要认得出是项目里的。
        scope = buildScope(cwd)
      }
      const at = toIsoTime(raw.timestamp, updatedAt ?? UNKNOWN_TIME)
      updatedAt = at
      const rowId = id || `row-${seenRows.size}-${messages.length}`
      if (raw.type === 'user') userRow(raw, raw.message, rowId, at)
      else assistantRow(raw, raw.message, rowId, at)
    },
    finish() {
      closeTurn()
      return { messages, title: customTitle ?? title, modelId, updatedAt, cwd, unrecognized }
    },
  }
}

export function createClaudeHistorySource(options: ClaudeHistoryOptions): NativeChatHistorySource {
  const configured = (options.env ?? process.env).CLAUDE_CONFIG_DIR?.trim()
  const root = path.join(configured && path.isAbsolute(configured) ? configured : path.join(options.userHome, '.claude'), 'projects')

  /** 文件夹名是把项目路径里的符号换掉得来的，规则变过、过长还会截断，所以按编号找，不自己推。 */
  async function findTranscripts(sessionId: string): Promise<string[]> {
    const folders = await listChildDirectories(root, MAX_PROJECT_FOLDERS)
    return folders.map((folder) => path.join(root, folder, `${sessionId}.jsonl`)).filter((file) => localPathPresentSync(file))
  }

  return async function readClaudeHistory(input) {
    if (!CLAUDE_SESSION_ID_RE.test(input.nativeSessionId)) throw historyReadFailed('claude session id invalid')
    const candidates = await findTranscripts(input.nativeSessionId)
    throwIfAborted(input.signal)
    let unreadable: unknown = null
    for (const file of candidates) {
      let bytes: Buffer
      try {
        bytes = await readHistoryFile(root, file, MAX_TRANSCRIPT_BYTES)
      } catch (error) {
        // 同一个编号可能有几份，前一份坏了不该挡住后面好的那份。
        unreadable ??= error
        continue
      }
      const parser = createClaudeTranscriptParser((recordedFolder) => (
        buildHistoryPathScope([input.projectFolder, ...(recordedFolder ? [recordedFolder] : [])], options.userHome)
      ))
      const lines = await forEachJsonLine(bytes, { maximumLineBytes: MAX_LINE_BYTES, signal: input.signal }, (row) => parser.row(row))
      const { cwd, unrecognized, ...transcript } = parser.finish()
      if (!sameProjectFolder(cwd, input.projectFolder)) continue
      return { ...transcript, earlierOmitted: false, incomplete: lines.skipped + unrecognized > 0 }
    }
    if (unreadable) throw unreadable
    throw historyReadFailed(candidates.length > 0 ? 'claude record belongs to another folder' : 'claude record missing')
  }
}
