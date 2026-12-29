import path from 'node:path'
import type { SpawnAppServerProcess } from '../../codex-remote-process'
import { spawnCodexAppServer } from '../../codex-remote-process'
import { AppServerMethodError, AppServerRequestError, CodexAppServerClient } from '../../codex-remote-app-server'
import { redactDiagnosticText } from '../../diagnostics-redaction'
import { isRecord } from '../../input-guards'
import { resolveCliCommand, type ResolvedCliCommand } from '../../tool-installation'
import type { WindowsCliExecutionMode } from '../../windows-elevation'
import {
  buildCodexLaunchEnv,
  buildCodexLaunchPrefixArgs,
  detectCodexModelProviderFromConfig,
  resolveCodexCliCommand,
  resolveCodexLaunchHome,
} from '../codex/launch-config'
import { startCodexLoopbackGateway } from '../codex/loopback-gateway'
import { isPlainSkillName } from '../skill-names'
import {
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NativeChatAdapterError,
  type ChatMessageAttachmentInput,
} from '../types'
import { assertHistoryFile, historyReadFailed, sameProjectFolder, stripVerbatimPrefix, throwIfAborted } from './history-files'
import {
  COMPACTED_NOTICE,
  UNKNOWN_TIME,
  countDiffLines,
  countLines,
  createHistoryTurn,
  toIsoTime,
  type HistoryFileChangeInput,
  buildHistoryPathScope,
  type HistoryPathScope,
  type HistoryStepResult,
  type HistoryTurnBuilder,
  type HistoryTurnEnd,
} from './transcript'
import type { HistoryMessageRecord, NativeChatHistorySource, NativeChatHistorySourceInput, NativeChatHistoryTranscript } from './types'

const CODEX_THREAD_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MAX_ROLLOUT_BYTES = 512 * 1024 * 1024
const MAX_LINE_BYTES = 64 * 1024 * 1024
// 一次取太多轮，几十兆的回答挤在一行里解析，整个软件会跟着卡住。
const TURNS_PER_PAGE = 5
const MAX_TURN_PAGES = 2_000
const DEFAULT_TIMEOUT_MS = 30_000
const STOP_GRACE_MS = 1_000
// 拒绝一步时附的原因由 codex/adapter.ts 当成一句话送进去，Codex 记成了客户说的。
const DENIAL_NOTE_RE = /^（刚才那一步没有同意。原因：[\s\S]*）$/

export interface CodexHistoryOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly userHome: string
  readonly isPackaged?: boolean
  readonly platform?: NodeJS.Platform
  readonly timeoutMs?: number
  readonly resolveCommand?: () => Promise<ResolvedCliCommand>
  /** 软件是不是可能带着管理员权限在跑；没给按 trusted-only，找程序和启动环境都从严（I2）。 */
  readonly windowsExecutionMode?: WindowsCliExecutionMode
  readonly spawnProcess?: SpawnAppServerProcess
  readonly resolveWindowsSystemExecutable?: (fileName: string) => string
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function secondsToIso(value: unknown, fallback: string): string {
  return typeof value === 'number' ? toIsoTime(value * 1000, fallback) : fallback
}

function readUserInput(item: Record<string, unknown>, messageId: string): {
  text: string
  attachments: ChatMessageAttachmentInput[]
  skillIds: string[]
} {
  const texts: string[] = []
  const skills = new Set<string>()
  const attachments: ChatMessageAttachmentInput[] = []
  function attach(name: string, kind: ChatMessageAttachmentInput['kind'], sizeBytes: number): void {
    attachments.push({ attachmentId: `history:${messageId}:${attachments.length + 1}`, name, kind, sizeBytes })
  }
  for (const part of list(item.content)) {
    if (!isRecord(part)) continue
    if (part.type === 'text') {
      // 发送时附带的文本文件跟在客户的话后面，写成 “\n[文件名]\n内容”，文件名里也可能有“]”。
      const file = texts.length > 0 ? /^\n\[([^\n]{1,255})\]\n/.exec(text(part.text)) : null
      if (file) attach(file[1]!, 'text', Buffer.byteLength(text(part.text).slice(file[0].length)))
      else texts.push(text(part.text))
    } else if (part.type === 'localImage' || part.type === 'image') {
      attach(part.type === 'localImage' ? path.basename(text(part.path)) || '图片' : '图片', 'image', 0)
    } else if (part.type === 'skill' && isPlainSkillName(part.name)) skills.add(part.name)
  }
  // 最前面的 “$名字” 可能是发送时加的，也可能是客户自己写的，这里分不出来，原样交出去：哪几条是我们加的，对话服务有记录。
  return { text: texts.join('\n'), attachments, skillIds: [...skills] }
}

function stepStatus(status: unknown): HistoryStepResult['status'] | null {
  if (status === 'completed') return 'completed'
  if (status === 'failed') return 'failed'
  if (status === 'declined') return 'denied'
  return null
}

function describeCommand(item: Record<string, unknown>): string {
  const actions = list(item.commandActions)
  const only = actions.length === 1 && isRecord(actions[0]) ? actions[0] : null
  // 没拆出动作的单条命令，这里是去掉外层 shell 之后的原文；拆过的可能被简化，那就给原样。
  return (only?.type === 'unknown' && text(only.command)) || text(item.command)
}

function fileName(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || redactDiagnosticText(value) !== value) return null
  return value
}

export function readCodexFileChanges(item: Record<string, unknown>): HistoryFileChangeInput[] {
  const changes: HistoryFileChangeInput[] = []
  for (const change of list(item.changes)) {
    if (!isRecord(change) || !isRecord(change.kind)) continue
    const file = fileName(change.path)
    if (!file) continue
    const kind = change.kind
    if (kind.move_path != null && kind.movePath != null && kind.move_path !== kind.movePath) continue
    const movedTo = kind.move_path ?? kind.movePath
    if (movedTo != null && kind.type !== 'update') continue
    const diff = text(change.diff)
    if (kind.type === 'add') changes.push({ path: file, kind: 'added', diff, linesAdded: countLines(diff), linesRemoved: 0 })
    else if (kind.type === 'delete') changes.push({ path: file, kind: 'deleted', linesAdded: 0, linesRemoved: countLines(diff) })
    else if (kind.type === 'update' && movedTo != null) {
      const destination = fileName(movedTo)
      if (destination) changes.push({ path: destination, previousPath: file, kind: 'renamed', diff, ...countDiffLines(diff) })
    } else if (kind.type === 'update') changes.push({ path: file, kind: 'modified', diff, ...countDiffLines(diff) })
  }
  return changes
}

function joinResultText(result: unknown): string {
  return isRecord(result)
    ? list(result.content).map((part) => (isRecord(part) ? text(part.text) : '')).filter(Boolean).join('\n')
    : ''
}

/** 认不出的条目返回 false，由上层记成“读回来的不是全部”。 */
function addCodexItem(turn: HistoryTurnBuilder, item: unknown, turnTime: string): boolean {
  if (!isRecord(item) || !text(item.type)) return false
  const id = text(item.id) || text(item.type)
  const at = toIsoTime(item.startedAtMs, turnTime)
  const elapsed = typeof item.startedAtMs === 'number' && typeof item.completedAtMs === 'number'
    ? item.completedAtMs - item.startedAtMs
    : null
  const durationMs = typeof item.durationMs === 'number' ? item.durationMs : elapsed
  const status = stepStatus(item.status)

  function step(
    input: Omit<Parameters<HistoryTurnBuilder['step']>[0], 'id' | 'at'>,
    result: Omit<HistoryStepResult, 'status' | 'durationMs'> = {},
    settled = status,
  ): boolean {
    turn.step({ id, at, ...input })
    if (settled) turn.settleStep(id, { status: settled, durationMs, ...result })
    return true
  }

  switch (item.type) {
    case 'userMessage': {
      const input = readUserInput(item, id)
      turn.user(id, input.text, at, input.attachments, input.skillIds)
      return true
    }
    case 'agentMessage':
    case 'plan':
      turn.text(id, text(item.text), at)
      return true
    case 'reasoning': {
      const summary = list(item.summary).map(text).filter(Boolean)
      turn.reasoning(id, (summary.length > 0 ? summary : list(item.content).map(text)).join('\n\n'), at, elapsed)
      return true
    }
    case 'commandExecution':
      return step(
        { toolName: 'commandExecution', kind: 'command', command: describeCommand(item) },
        { output: text(item.aggregatedOutput) },
      )
    case 'fileChange': {
      const fileChanges = readCodexFileChanges(item)
      return step(
        { toolName: 'fileChange', kind: 'edit-file', files: fileChanges.map((change) => change.path) },
        { fileChanges },
        item.error != null && status === 'completed' ? 'failed' : status,
      )
    }
    case 'mcpToolCall':
      return step(
        { toolName: text(item.tool), kind: 'connector', connectorName: text(item.server) },
        { output: joinResultText(item.result) || (isRecord(item.error) ? text(item.error.message) : '') },
      )
    case 'dynamicToolCall':
      return step({ toolName: text(item.tool), kind: 'other' })
    case 'collabAgentToolCall':
      return step({
        toolName: text(item.tool),
        kind: 'subagent',
        subagent: { displayName: '子智能体', taskSummary: text(item.prompt) },
      })
    case 'webSearch':
      return step({ toolName: 'webSearch', kind: 'web', label: text(item.query) }, {}, 'completed')
    case 'imageView':
      return step({ toolName: 'imageView', kind: 'read-file', files: [text(item.path)] }, {}, 'completed')
    case 'contextCompaction':
      turn.notice(id, COMPACTED_NOTICE, at)
      return true
    case 'imageGeneration':
      return step({ toolName: 'imageGeneration', kind: 'other' }, {}, status ?? 'completed')
    // Codex 自己的过程记录，对话进行时也不显示。
    case 'enteredReviewMode':
    case 'exitedReviewMode':
    case 'functionCallOutput':
    case 'hookPrompt':
    case 'sleep':
    case 'subAgentActivity':
      return true
    default:
      return false
  }
}

function codexTurnError(raw: unknown): unknown {
  const error = isRecord(raw) ? raw : {}
  const info = error.codexErrorInfo
  const message = text(error.message)
  if (typeof info === 'string') {
    const statusCode = info === 'internalServerError' || info === 'serverOverloaded' ? 500 : undefined
    return { message, kind: info, ...(statusCode ? { statusCode } : {}) }
  }
  // 带细节的写成 { httpConnectionFailed: { httpStatusCode } } 这样，只有一个键。
  const [kind, detail] = isRecord(info) ? Object.entries(info)[0] ?? [] : []
  const httpStatus = isRecord(detail) && typeof detail.httpStatusCode === 'number' ? detail.httpStatusCode : null
  if (httpStatus !== null) return { message, statusCode: httpStatus }
  return kind ? { message, code: 'NETWORK_ERROR' } : { message }
}

function codexTurnEnd(turn: Record<string, unknown>): HistoryTurnEnd {
  if (turn.status === 'completed') return { kind: 'completed' }
  if (turn.status === 'failed') return { kind: 'failed', error: codexTurnError(turn.error) }
  // 客户点停止和软件关掉，Codex 都记成 interrupted。
  if (turn.status === 'interrupted') return { kind: 'stopped' }
  return { kind: 'stopped', reason: 'app-restarted' }
}

export function readCodexTurn(raw: unknown, scope: HistoryPathScope): { messages: HistoryMessageRecord[]; recognized: boolean } {
  if (!isRecord(raw) || !text(raw.id) || !Array.isArray(raw.items)) return { messages: [], recognized: false }
  const startedAt = secondsToIso(raw.startedAt, UNKNOWN_TIME)
  const turn = createHistoryTurn(text(raw.id), scope)
  let recognized = true
  for (const [index, item] of raw.items.entries()) {
    if (index > 0 && isRecord(item) && item.type === 'userMessage' && DENIAL_NOTE_RE.test(readUserInput(item, '').text.trim())) continue
    if (!addCodexItem(turn, item, startedAt)) recognized = false
  }
  return { messages: turn.finish(codexTurnEnd(raw), secondsToIso(raw.completedAt, startedAt)), recognized }
}

async function readTurns(
  client: CodexAppServerClient,
  input: NativeChatHistorySourceInput,
  scope: HistoryPathScope,
): Promise<{ messages: HistoryMessageRecord[]; earlierOmitted: boolean; incomplete: boolean }> {
  let messages: HistoryMessageRecord[] = []
  let incomplete = false
  let cursor: string | null = null
  for (let page = 0; page < MAX_TURN_PAGES; page += 1) {
    // 从新往旧翻，够切一页就停：长对话没必要每次都从头读到尾。
    const result: unknown = await client.request(
      'thread/turns/list',
      { threadId: input.nativeSessionId, limit: TURNS_PER_PAGE, sortDirection: 'desc', itemsView: 'full', ...(cursor ? { cursor } : {}) },
      { signal: input.signal },
    )
    if (!isRecord(result) || !Array.isArray(result.data)) throw historyReadFailed('codex turns malformed')
    const older: HistoryMessageRecord[] = []
    for (const raw of [...result.data].reverse()) {
      const turn = readCodexTurn(raw, scope)
      if (!turn.recognized) incomplete = true
      older.push(...turn.messages)
    }
    messages = [...older, ...messages]
    const next = text(result.nextCursor)
    if (!next || next === cursor) return { messages, earlierOmitted: false, incomplete }
    if (input.isEnough(messages)) return { messages, earlierOmitted: true, incomplete }
    cursor = next
  }
  return { messages, earlierOmitted: true, incomplete: true }
}

/** stop 过了宽限期会自己强杀，这里只等它真的退出，别留着占住客户目录里的数据库。 */
async function closeClient(client: CodexAppServerClient): Promise<void> {
  await client.stop().catch(() => undefined)
  let timer: NodeJS.Timeout | undefined
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, STOP_GRACE_MS * 2)
  })
  await Promise.race([client.whenExited(), waited])
  clearTimeout(timer)
}

export function createCodexHistorySource(options: CodexHistoryOptions): NativeChatHistorySource {
  const platform = options.platform ?? process.platform
  const windowsExecutionMode = options.windowsExecutionMode ?? 'trusted-only'

  async function resolveExecutable(): Promise<ResolvedCliCommand> {
    try {
      return await resolveCodexCliCommand({
        env: options.env,
        platform,
        resolveCommand: options.resolveCommand,
        // 它自己固定按 same-user 找，这里换成软件真正的运行模式。
        resolveCliCommandFn: (provider, env, _mode, resolveOptions) => resolveCliCommand(provider, env, windowsExecutionMode, resolveOptions),
      })
    } catch (error) {
      // 解析不到命令时抛的就是没装；别的（目录读不了之类）说不准，按读不到报。
      const detail = error instanceof Error ? `${(error as NodeJS.ErrnoException).code ?? ''} ${error.message}` : ''
      if (!/enoent|not installed|未检测到|未安装|找不到|缺少运行文件/i.test(detail)) {
        throw historyReadFailed('codex executable unavailable')
      }
      throw new NativeChatAdapterError('TOOL_NOT_INSTALLED', NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED, {
        retryable: false,
        actionHint: 'install-tool',
      })
    }
  }

  async function readThread(client: CodexAppServerClient, input: NativeChatHistorySourceInput, codexHome: string): Promise<NativeChatHistoryTranscript> {
    const result = await client.request(
      'thread/read',
      { threadId: input.nativeSessionId, includeTurns: false },
      { signal: input.signal },
    )
    const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null
    if (!thread || thread.id !== input.nativeSessionId) throw historyReadFailed('codex thread malformed')
    if (!sameProjectFolder(thread.cwd, input.projectFolder)) throw historyReadFailed('codex thread belongs to another folder')
    assertHistoryFile(codexHome, stripVerbatimPrefix(text(thread.path)), MAX_ROLLOUT_BYTES)
    const scope = buildHistoryPathScope([input.projectFolder, stripVerbatimPrefix(text(thread.cwd))], options.userHome)
    const turns = await readTurns(client, input, scope)
    return {
      ...turns,
      title: text(thread.name) || text(thread.preview) || null,
      modelId: text(thread.model) || null,
      updatedAt: secondsToIso(thread.updatedAt, '') || null,
    }
  }

  return async function readCodexHistory(input) {
    if (!CODEX_THREAD_ID_RE.test(input.nativeSessionId)) throw historyReadFailed('codex thread id invalid')
    const home = resolveCodexLaunchHome({ isPackaged: options.isPackaged, env: options.env, userHome: options.userHome })
    const command = await resolveExecutable()
    throwIfAborted(input.signal)
    // 不接任何上游的本机入口：就算 Codex 自己想发请求，也只会在这里被挡下，不会花客户的钱。
    const gateway = await startCodexLoopbackGateway({
      probeOnly: true,
      resolveUpstream: async () => {
        throw new Error('history reads never reach an upstream')
      },
    })
    function stopEarly(): void {
      void client.stop().catch(() => undefined)
    }
    const client = new CodexAppServerClient({
      spawn: async () => {
        const child = await spawnCodexAppServer({
          env: buildCodexLaunchEnv({
            baseEnv: home.codexEnv,
            codexHome: home.codexHome,
            loopbackToken: gateway.token,
            platform,
            trustedOnly: windowsExecutionMode === 'trusted-only',
          }),
          resolveCommand: async () => command,
          platform,
          // 不从项目文件夹里起：那样 Codex 会去读项目自带的设置。
          cwd: home.codexHome,
          spawnProcess: options.spawnProcess,
          resolveWindowsSystemExecutable: options.resolveWindowsSystemExecutable,
          prefixArgs: [
            ...buildCodexLaunchPrefixArgs({
              baseUrl: gateway.baseUrl,
              modelProviderName: detectCodexModelProviderFromConfig(home.codexHome),
            }),
            // 只读记录用不上插件；开着的话一启动就去连插件市场，还会在客户的目录里写下载缓存。
            '-c', 'features.plugins=false',
          ],
          detachedProcessGroup: platform !== 'win32',
        })
        // 正在起的那一下切走了，这时还没有进程可关，等它起来马上补关。
        if (input.signal?.aborted) setImmediate(stopEarly)
        return child
      },
      clientVersion: '1.0.0',
      clientInfo: { name: 'xingmang_native_chat', title: '星芒原生对话', version: '1.0.0' },
      requestTimeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxLineBytes: MAX_LINE_BYTES,
      stopGraceMs: STOP_GRACE_MS,
      log: () => undefined,
    })
    // 启动那一步自己不认取消：客户已经切走了，就直接把它关掉，不等它起完。
    input.signal?.addEventListener('abort', stopEarly, { once: true })
    try {
      await client.start({
        onNotification: () => undefined,
        onServerRequest: async () => {
          throw new AppServerMethodError(-32601, 'not supported while reading history')
        },
        onExit: () => undefined,
      })
      throwIfAborted(input.signal)
      return await readThread(client, input, home.codexHome)
    } catch (error) {
      if (error instanceof NativeChatAdapterError) throw error
      throw historyReadFailed(error instanceof AppServerRequestError ? 'codex refused the read' : 'codex app-server failed')
    } finally {
      input.signal?.removeEventListener('abort', stopEarly)
      await closeClient(client)
      await gateway.close().catch(() => undefined)
    }
  }
}
