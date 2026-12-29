import path from 'node:path'
import { isRecord } from '../../input-guards'
import { localPathPresentSync } from '../../safe-local-data'
import { patchChanges } from '../service-interactive-approval'
import type { ChatMessageAttachmentInput } from '../types'
import {
  forEachJsonLine,
  historyReadFailed,
  historyTooLarge,
  isInsideRecordRoot,
  listChildDirectories,
  readHistoryFile,
  sameProjectFolder,
  throwIfAborted,
} from './history-files'
import {
  UNKNOWN_TIME,
  changeLocation,
  countDiffLines,
  countLines,
  createHistoryTurn,
  describeReplacement,
  toIsoTime,
  type HistoryFileChangeInput,
  buildHistoryPathScope,
  type HistoryPathScope,
  type HistoryStepInput,
  type HistoryStepResult,
  type HistoryTurnBuilder,
  type HistoryTurnEnd,
} from './transcript'
import type { HistoryFileChangeItem, HistoryMessageRecord, NativeChatHistorySource } from './types'
import { ZstdOutputLimitError, decompressZstdFrames } from './zstd-frames'

const WORKER_SESSION_ID_RE = /^xm-dsh-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const VENDOR_SESSION_ID_RE = /^session-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const RECORD_FILE_NAME = 'session.v4.jsonl.zstd'
const RECORD_VERSION = 4
const MAX_WORKER_STATE_BYTES = 32 * 1024 * 1024
const MAX_COMPRESSED_BYTES = 64 * 1024 * 1024
const MAX_RECORD_BYTES = 256 * 1024 * 1024
const MAX_LINE_BYTES = 48 * 1024 * 1024
const MAX_SESSION_FOLDERS = 10_000

export interface DeepSeekHistoryOptions {
  /**
   * 当前站点、当前账号自己的 workerState 目录（codexhost 的 stateDir），由主进程给。
   * 编号只在这个目录里找，不会去别的账号的目录。
   */
  readonly stateDir: string
  readonly userHome: string
  /** 让 DeepSeek 用客户自己的 DSH 目录时传它；缺省只认 stateDir 里面的。 */
  readonly sharedHomeDir?: string
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value
  try {
    const parsed: unknown = JSON.parse(text(value))
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function isDeepSeekWriteTool(name: string, args: Record<string, unknown>): boolean {
  if (name === 'str_replace_editor') return ['create', 'str_replace', 'insert', 'undo_edit'].includes(text(args.command))
  return name === 'write' || name === 'edit' || name === 'apply_patch'
}

function recordedPath(value: unknown): string {
  return typeof value === 'string' && value === value.trim() && !/[\0\r\n]/.test(value) ? value : ''
}

function toolFile(args: Record<string, unknown>): string {
  return recordedPath(args.file_path) || recordedPath(args.path)
}

function describeDeepSeekTool(name: string, args: Record<string, unknown>): Omit<HistoryStepInput, 'id' | 'at'> {
  const file = toolFile(args)
  const files = file ? [file] : []
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  if (mcp) return { toolName: mcp[2]!, kind: 'connector', connectorName: mcp[1]! }
  if (isDeepSeekWriteTool(name, args)) return { toolName: name, kind: 'edit-file', files }
  switch (name) {
    case 'bash':
    case 'pwsh':
      return { toolName: name, kind: 'command', command: text(args.command), label: text(args.description) }
    case 'read':
    case 'read_image':
      return { toolName: name, kind: 'read-file', files }
    case 'glob':
    case 'grep':
      return { toolName: name, kind: 'search', label: text(args.pattern) }
    case 'str_replace_editor':
      return { toolName: name, kind: args.command === 'view' ? 'read-file' : 'other', files }
    case 'web_search':
      return { toolName: name, kind: 'web', label: text(args.query) }
    case 'web_fetch':
      return { toolName: name, kind: 'web', label: text(args.url) }
    case 'subagent':
      return {
        toolName: name,
        kind: 'subagent',
        subagent: { displayName: '子智能体', taskSummary: text(args.description) || text(args.prompt) },
      }
    default:
      return { toolName: name, kind: 'other' }
  }
}

interface RecordedWrite {
  name: string
  args: Record<string, unknown>
  fileActionId?: string
}

function readFileChanges(raw: unknown, { name, args }: RecordedWrite, scope: HistoryPathScope): Pick<HistoryStepResult, 'fileChanges' | 'incompleteFilePaths'> {
  const meta = isRecord(raw) ? raw : {}
  const target = recordedPath(meta.path)
  const fragments = records(meta.diffs)
  const incompleteFilePaths: (string | null)[] = []
  // The call can invalidate an older comparison, never prove that a write
  // happened. Only the result supplies file entries and their contents.
  const key = (file: string) => changeLocation(file, scope).key
  const missing = new Map<string, string>()
  const requested = toolFile(args)
  const primaryPath = target || requested
  if (primaryPath) missing.set(key(primaryPath), primaryPath)
  if (name === 'apply_patch' && args.input !== undefined) {
    const patch = patchChanges(args.input)
    if (!patch?.length) incompleteFilePaths.push(null)
    else for (const change of patch) missing.set(key(change.path), change.path)
  }
  let unnamed = meta.diffs !== undefined && (!Array.isArray(meta.diffs) || meta.diffs.length !== fragments.length)
  // A single patch can name a primary path and still change several files.
  // Prefer the recorded fragment when both spellings name the same file.
  let primary: Record<string, unknown> | undefined
  if (target && (meta.operation === 'create' || meta.operation === 'delete')) {
    const location = key(target)
    primary = fragments.find(({ path: file }) => typeof file === 'string' && location === key(file))
    if (!primary) {
      primary = { path: target }
      fragments.unshift(primary)
    }
  }
  const changes: HistoryFileChangeInput[] = []
  for (const fragment of fragments) {
    const { oldText, newText } = fragment
    const file = recordedPath(fragment.path)
    if (!file) {
      unnamed = true
      continue
    }
    missing.delete(key(file))
    const legacy = oldText === undefined && newText === undefined
    const operation = legacy && fragment === primary ? meta.operation : undefined
    if (operation === 'create' || (oldText === null && typeof newText === 'string')) {
      const content = newText ?? args.content
      changes.push({
        path: file, kind: 'added',
        ...(typeof content === 'string' ? { diff: content, linesAdded: countLines(content), linesRemoved: 0 } : {}),
      })
    } else if (operation === 'delete' || (newText === null && typeof oldText === 'string')) {
      changes.push({
        path: file, kind: 'deleted',
        ...(typeof oldText === 'string' ? { linesAdded: 0, linesRemoved: countLines(oldText) } : {}),
      })
    } else {
      if (!legacy && (typeof oldText !== 'string' || typeof newText !== 'string')) {
        incompleteFilePaths.push(file)
        continue
      }
      if (!legacy && oldText === newText) continue
      const replacement = legacy ? args : { old_string: oldText, new_string: newText }
      const diff = legacy && (fragments.length > 1 || (requested && key(requested) !== key(file)))
        ? undefined : describeReplacement(replacement)
      if (legacy && !diff) incompleteFilePaths.push(file)
      changes.push({ path: file, kind: 'modified', ...(diff ? { diff, ...countDiffLines(diff) } : {}) })
    }
  }
  for (const file of missing.values()) incompleteFilePaths.push(file)
  if (!missing.size && (unnamed || !fragments.length)) incompleteFilePaths.push(null)
  return { fileChanges: changes, incompleteFilePaths }
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  return records(content).filter((part) => part.type === 'text').map((part) => text(part.text)).filter(Boolean).join('\n')
}

function readTurnEnd(reason: unknown): HistoryTurnEnd {
  const kind = isRecord(reason) ? reason.kind : null
  if (kind === 'completed' || kind === 'max-tokens') return { kind: 'completed' }
  if (kind === 'aborted') return { kind: 'stopped', reason: 'user-stopped' }
  // 上次没收尾的一轮，工具下次打开时补记成 interrupted。
  if (kind === 'interrupted') return { kind: 'stopped', reason: 'app-restarted' }
  const error = isRecord(reason) && isRecord(reason.error) ? reason.error : {}
  // 点停止、关掉软件、断网，记下来都是连接断开，不替它猜是哪种。
  if (error.code === 'TRANSPORT') return { kind: 'stopped' }
  return {
    kind: 'failed',
    error: { message: text(error.message), ...(typeof error.status === 'number' ? { statusCode: error.status } : {}) },
  }
}

export interface DeepSeekTranscriptParser {
  row(raw: unknown): void
  finish(): {
    header: Record<string, unknown> | null
    messages: HistoryMessageRecord[]
    title: string | null
    modelId: string | null
    updatedAt: string | null
    unrecognized: number
  }
}

// The live harness names toolExecution items from tool/call, not from the
// model's earlier announcement or the later tool/result. An empty override
// keeps a model-supplied call id from being trusted as a live action.
function deepSeekFileActionId(header: Record<string, unknown> | null, seq: unknown): string {
  const session = text(header?.id)
  if (header?.version !== RECORD_VERSION || !VENDOR_SESSION_ID_RE.test(session)
    || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return ''
  return `dsh-modern:${session}:event:${seq}:tool`
}

export function createDeepSeekTranscriptParser(scope: HistoryPathScope): DeepSeekTranscriptParser {
  const messages: HistoryMessageRecord[] = []
  const latestFiles = new Map<string, HistoryFileChangeItem>()
  const writesByCall = new Map<string, RecordedWrite>()
  const denied = new Set<string>()
  const approvals = new Map<string, string>()
  let header: Record<string, unknown> | null = null
  let turn: HistoryTurnBuilder | null = null
  let title: string | null = null
  let modelId: string | null = null
  let updatedAt: string | null = null
  let unrecognized = 0

  function closeTurn(end: HistoryTurnEnd): void {
    if (turn) {
      // 最后一段压缩记录截断时，只能读到调用。被明确拒绝的操作没有执行。
      for (const [callId, write] of writesByCall) {
        if (denied.has(callId)) continue
        const { incompleteFilePaths } = readFileChanges(undefined, write, scope)
        for (const file of incompleteFilePaths ?? []) turn.markIncompleteFile(file)
      }
      messages.push(...turn.finish(end, updatedAt ?? undefined))
    }
    turn = null
    writesByCall.clear()
    denied.clear()
    approvals.clear()
  }

  function startStep(callId: string, name: string, rawArguments: unknown, at: string): void {
    if (!turn || !callId || turn.hasStep(callId)) return
    const args = parseArguments(rawArguments)
    const step = describeDeepSeekTool(name, args)
    if (step.kind === 'edit-file') writesByCall.set(callId, { name, args })
    turn.step({ id: callId, at, ...step })
  }

  function userMessage(data: Record<string, unknown>, id: string, at: string): void {
    // 时间、权限变化、运行环境这些也写成 user，来源不是客户的不算客户说的话。
    if (!isRecord(data.source) || data.source.kind !== 'user') return
    const attachments: ChatMessageAttachmentInput[] = []
    let words: string | null = null
    for (const part of records(data.content)) {
      if (part.type === 'text' && words === null) {
        words = text(part.text)
        continue
      }
      // 第一段是客户的话，后面的文字是随附的文本文件；工具没记文件名。
      const kind = part.type === 'text' ? 'text' : part.type === 'image' ? 'image' : 'file'
      attachments.push({
        attachmentId: `history:${id}:${attachments.length + 1}`,
        name: text(part.name) || (kind === 'image' ? '图片' : '附件'),
        kind,
        ...(text(part.mimeType) ? { mimeType: text(part.mimeType) } : {}),
        sizeBytes: Buffer.byteLength(text(part.text)),
      })
    }
    turn?.user(id, words ?? '', at, attachments)
  }

  function assistantMessage(data: Record<string, unknown>, id: string, at: string): void {
    if (!turn || !isRecord(data.message)) return
    const source = isRecord(data.message.source) ? data.message.source : {}
    if (text(source.model)) modelId = text(source.model)
    for (const [index, part] of records(data.message.content).entries()) {
      if (part.type === 'reasoning') turn.reasoning(`${id}:${index}`, text(part.text), at)
      if (part.type === 'text') turn.text(`${id}:${index}`, text(part.text), at)
      if (part.type === 'tool-call') startStep(text(part.id), text(part.name), part.arguments, at)
    }
  }

  /** 没说完的回答没有整段的文字，只留着一截一截的流。 */
  function unfinishedAnswer(data: Record<string, unknown>, id: string, at: string): void {
    const parts = new Map<number, { reasoning: boolean; text: string }>()
    for (const event of records(data.stream)) {
      if ((event.type !== 'text-chunks' && event.type !== 'reasoning-chunks') || !Array.isArray(event.texts)) continue
      const index = typeof event.index === 'number' ? event.index : 0
      const part = parts.get(index) ?? { reasoning: event.type === 'reasoning-chunks', text: '' }
      part.text += event.texts.map(text).join('')
      parts.set(index, part)
    }
    for (const [index, part] of parts) {
      if (part.reasoning) turn?.reasoning(`${id}:${index}`, part.text, at)
      else turn?.text(`${id}:${index}`, part.text, at)
    }
  }

  function toolResult(data: Record<string, unknown>): void {
    const message = isRecord(data.message) ? data.message : {}
    const callId = text(message.toolCallId)
    const output = contentText(message.content)
    const error = isRecord(data.error) ? data.error : {}
    const write = writesByCall.get(callId)
    writesByCall.delete(callId)
    let result: HistoryStepResult
    if (denied.has(callId) || error.code === 'SANDBOX_ESCALATION_REJECTED') result = { status: 'denied' }
    else if (data.error !== undefined || (message.isError !== undefined && message.isError !== false)) result = { status: 'failed', output }
    else result = {
      status: 'completed',
      output,
      fileActionId: write?.fileActionId ?? '',
      ...(write ? readFileChanges(data.meta, write, scope) : {}),
    }
    turn?.settleStep(callId, result)
  }

  return {
    row(raw) {
      if (!isRecord(raw) || typeof raw.type !== 'string') {
        unrecognized += 1
        return
      }
      if (raw.type === 'session') {
        header ??= raw
        return
      }
      const data = isRecord(raw.data) ? raw.data : {}
      const at = toIsoTime(raw.time, updatedAt ?? UNKNOWN_TIME)
      const id = typeof raw.seq === 'number' ? `event-${raw.seq}` : 'event'
      switch (raw.type) {
        case 'turn/start':
          closeTurn({ kind: 'stopped', reason: 'app-restarted' })
          turn = createHistoryTurn(`turn-${String(data.turn)}`, scope, latestFiles)
          break
        case 'turn/end':
          updatedAt = at
          closeTurn(readTurnEnd(data.reason))
          return
        case 'user/message':
          userMessage(data, id, at)
          break
        case 'assistant/message':
          assistantMessage(data, id, at)
          break
        case 'assistant/attempt':
          unfinishedAnswer(data, id, at)
          break
        case 'tool/call': {
          const callId = text(data.callId)
          const name = text(data.name)
          const announced = writesByCall.get(callId)
          if (!announced) startStep(callId, name, data.arguments, at)
          const write = announced ?? writesByCall.get(callId)
          if (write && write.name !== name) writesByCall.delete(callId)
          else if (write) {
            // Either record can be a placeholder. Never splice the contents
            // of one call into a different target from the other record.
            if (announced) {
              const args = parseArguments(data.arguments)
              if (Object.keys(args).length) write.args = args
            }
            write.fileActionId = write.fileActionId === undefined ? deepSeekFileActionId(header, raw.seq) : ''
          }
          break
        }
        case 'approval/asked':
          approvals.set(text(data.id), text(data.callId))
          break
        case 'approval/decided': {
          const callId = approvals.get(text(data.id))
          if (callId && data.outcome === 'rejected') denied.add(callId)
          break
        }
        case 'tool/result':
          toolResult(data)
          break
        case 'session/title':
          title = text(data.title) || title
          return
        default:
          return
      }
      updatedAt = at
    },
    finish() {
      closeTurn({ kind: 'stopped', reason: 'app-restarted' })
      return { header, messages, title, modelId, updatedAt, unrecognized }
    },
  }
}

export function createDeepSeekHistorySource(options: DeepSeekHistoryOptions): NativeChatHistorySource {
  async function readWorkerState(sessionId: string): Promise<{ vendorSessionId: string; sessionsDir: string; homeRoot: string; cwd: unknown }> {
    const bytes = await readHistoryFile(options.stateDir, path.join(options.stateDir, `${sessionId}.session.json`), MAX_WORKER_STATE_BYTES)
    let state: unknown
    try {
      state = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw historyReadFailed('deepseek worker state malformed')
    }
    if (!isRecord(state) || state.sessionId !== sessionId || !VENDOR_SESSION_ID_RE.test(text(state.vendorSessionId))) {
      throw historyReadFailed('deepseek worker state malformed')
    }
    const home = text(state.dshHomeDir)
    const sessionsDir = text(state.sessionsDir) || path.join(home, 'sessions')
    // 位置是从文件里读来的，只认得出是自己的目录才跟过去。
    const homeRoot = [options.stateDir, options.sharedHomeDir].find((root) => root !== undefined && path.isAbsolute(sessionsDir) && isInsideRecordRoot(root, sessionsDir))
    if (!home || !homeRoot) throw historyReadFailed('deepseek record outside of its root')
    return { vendorSessionId: text(state.vendorSessionId), sessionsDir, homeRoot, cwd: state.cwd }
  }

  /** 中间那层文件夹是按项目位置编码出来的，规则归工具管，所以按编号找，不自己推。 */
  async function findRecord(sessionsDir: string, vendorSessionId: string): Promise<string> {
    for (const folder of await listChildDirectories(sessionsDir, MAX_SESSION_FOLDERS)) {
      const file = path.join(sessionsDir, folder, vendorSessionId, RECORD_FILE_NAME)
      if (localPathPresentSync(file)) return file
    }
    throw historyReadFailed('deepseek record missing')
  }

  return async function readDeepSeekHistory(input) {
    if (!WORKER_SESSION_ID_RE.test(input.nativeSessionId)) throw historyReadFailed('deepseek session id invalid')
    const state = await readWorkerState(input.nativeSessionId)
    if (!sameProjectFolder(state.cwd, input.projectFolder)) throw historyReadFailed('deepseek record belongs to another folder')
    const file = await findRecord(state.sessionsDir, state.vendorSessionId)
    const compressed = await readHistoryFile(state.homeRoot, file, MAX_COMPRESSED_BYTES)
    throwIfAborted(input.signal)
    let record: { content: Buffer; truncated: boolean }
    try {
      record = await decompressZstdFrames(compressed, MAX_RECORD_BYTES)
    } catch (error) {
      if (error instanceof ZstdOutputLimitError) throw historyTooLarge('deepseek record too large')
      throw historyReadFailed('deepseek record malformed')
    }
    const parser = createDeepSeekTranscriptParser(buildHistoryPathScope([input.projectFolder, text(state.cwd)], options.userHome))
    const lines = await forEachJsonLine(record.content, { maximumLineBytes: MAX_LINE_BYTES, signal: input.signal }, (row) => parser.row(row))
    const { header, unrecognized, ...transcript } = parser.finish()
    if (!header || header.id !== state.vendorSessionId) throw historyReadFailed('deepseek record malformed')
    if (header.version !== RECORD_VERSION) throw historyReadFailed('deepseek record version unsupported')
    return { ...transcript, earlierOmitted: false, incomplete: record.truncated || lines.skipped + unrecognized > 0 }
  }
}
