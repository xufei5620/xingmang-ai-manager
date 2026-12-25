import { StringDecoder } from 'node:string_decoder'
import { isRecord } from './input-guards'

// 驱动本机 `codex app-server`（标准输入输出，一行一条 JSON-RPC，不带 "jsonrpc" 字段）。手机遥控只用
// 它的会话、发消息、打断和「请求批准」那几样。协议照 codex-cli 0.162.1 `app-server generate-ts` 的产物。
//
// The child is spawned by the service with an argv array (I1); this module only
// speaks the protocol. Lines from the child are bounded: a line longer than the
// cap means the stream can no longer be trusted to be in sync, so the process is
// killed rather than buffered without limit.

export interface AppServerReadable {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
}

export interface AppServerWritable {
  write(chunk: string): boolean
  end(): void
  on(event: 'error', listener: (error: Error) => void): unknown
}

/** 测试里换成假的；正式环境是 child_process.spawn 的结果。 */
export interface AppServerProcess {
  stdin: AppServerWritable
  stdout: AppServerReadable
  stderr: AppServerReadable
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
}

export type AppServerRequestId = string | number

export interface AppServerHandlers {
  onNotification(method: string, params: unknown): void
  /** 返回值原样作为 result 回给 Codex；抛 AppServerMethodError 回 error。 */
  onServerRequest(method: string, params: unknown, id: AppServerRequestId): Promise<unknown>
  /** expected = 是 stop() 叫停的，不是自己退出的。 */
  onExit(detail: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string; expected: boolean }): void
}

export class AppServerMethodError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
    this.name = 'AppServerMethodError'
  }
}

export class AppServerRequestError extends Error {
  /** kind：Codex 报错里 data.type 那一项（比如 modelProviderNotConfigured），认得出是哪一种才看它；没带是 null。 */
  constructor(message: string, readonly code: number | null, readonly kind: string | null = null) {
    super(message)
    this.name = 'AppServerRequestError'
  }
}

/** 到点没等到回执（M02）：Codex 可能根本没收到，也可能已经照做、只是回执还在路上，跟它明着拒绝不是一回事。 */
export class AppServerTimeoutError extends AppServerRequestError {
  constructor(message: string) {
    super(message, null)
    this.name = 'AppServerTimeoutError'
  }
}

export interface AppServerClientInfo {
  readonly name: string
  readonly title: string
  readonly version?: string
}

export interface AppServerRequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface AppServerClientOptions {
  spawn(): Promise<AppServerProcess>
  clientVersion: string
  /** 单次请求的超时；turn/start 只等它确认收到，不等这一轮做完。 */
  requestTimeoutMs?: number
  maxLineBytes?: number
  optOutNotificationMethods?: readonly string[]
  clientInfo?: AppServerClientInfo
  stopGraceMs?: number
  forceKillTimeoutMs?: number
  log(level: 'info' | 'warn' | 'error', event: string, detail?: Record<string, string | number | boolean | null>): void
}

/** 这些通知手机遥控用不上，量又大（逐字输出），请 Codex 别发。 */
export const appServerOptOutNotifications = [
  'item/agentMessage/delta',
  'item/plan/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/textDelta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'command/exec/outputDelta',
  'process/outputDelta',
  'thread/tokenUsage/updated',
  'rawResponseItem/completed',
  'rawResponse/completed',
] as const

const defaultRequestTimeoutMs = 60_000
const defaultMaxLineBytes = 16 * 1024 * 1024
const stderrTailBytes = 4096
const defaultStopGraceMs = 5000
const defaultForceKillTimeoutMs = 5000

function toAbortError(reason: unknown, fallbackMessage: string): Error {
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === 'string' && reason.trim() ? reason : fallbackMessage)
  error.name = 'AbortError'
  return error
}

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
  method: string
}

export function parseAppServerLine(line: string): unknown {
  try {
    return JSON.parse(line) as unknown
  } catch {
    return null
  }
}

export class CodexAppServerClient {
  private child: AppServerProcess | null = null
  private handlers: AppServerHandlers | null = null
  private nextId = 1
  private readonly pending = new Map<string, PendingRequest>()
  private buffer = ''
  private stderrTail = ''
  // 管道按字节切块，一个汉字的三个字节可能落在两块里；逐块 toString 会把它拆成两个「�」，
  // 手机上的回答、审批卡里的中文路径就偶尔夹乱码（#1489 N8）。解码器把半个字留到下一块再拼。
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private readonly stderrDecoder = new StringDecoder('utf8')
  private exited = false
  private stopping = false
  private exitWaiters: Array<() => void> = []
  private escalateTimer: NodeJS.Timeout | null = null

  constructor(private readonly options: AppServerClientOptions) {}

  get running(): boolean {
    return this.child !== null && !this.exited
  }

  /** Codex 往 stderr 写的最后一段。起不来、半路退出时记进日志给客服看，用的人要先脱敏。 */
  get lastStderr(): string {
    return this.stderrTail
  }

  async start(handlers: AppServerHandlers): Promise<unknown> {
    if (this.child) throw new Error('Codex 已在运行')
    this.handlers = handlers
    this.exited = false
    this.stopping = false
    const child = await this.options.spawn()
    this.child = child
    child.stdout.on('data', (chunk) => this.onStdout(chunk))
    child.stderr.on('data', (chunk) => this.onStderr(chunk))
    child.stdin.on('error', () => this.fail('stdin-error'))
    child.on('error', () => this.fail('spawn-error'))
    child.on('exit', (code, signal) => this.onExit(code, signal))
    const configuredClientInfo = this.options.clientInfo
    const clientInfo = configuredClientInfo
      ? {
          name: configuredClientInfo.name,
          title: configuredClientInfo.title,
          version: configuredClientInfo.version ?? this.options.clientVersion,
        }
      : {
          name: 'xingmang_remote',
          title: '星芒手机遥控',
          version: this.options.clientVersion,
        }
    const optOutNotificationMethods = this.options.optOutNotificationMethods
      ? [...this.options.optOutNotificationMethods]
      : [...appServerOptOutNotifications]

    const result = await this.request('initialize', {
      clientInfo,
      capabilities: {
        // 接着电脑上已有的对话时，遥控的规矩只能靠试验字段写进去（Codex 0.169 实测，resume 带 developerInstructions 不生效）：
        // thread/settings/update 的 collaborationMode 写一次、再接一次核过 Codex 认它（codex-remote-service 的 applyRemoteRules），
        // 之后每句 turn/start 的 additionalContext 带上规矩（buildRemoteRulesContext，GPT-6 系列上只有这一路送得到模型）。
        // 开了只是让 Codex 认试验字段、多发几样字段，遥控只在接已有对话时用这两个，别的照旧。
        experimentalApi: true,
        requestAttestation: false,
        optOutNotificationMethods,
      },
    })
    this.write({ method: 'initialized' })
    return result
  }

  request(method: string, params: unknown, timeoutOrOptions?: number | AppServerRequestOptions): Promise<unknown> {
    if (!this.child || this.exited) return Promise.reject(new AppServerRequestError('Codex 未运行', null))
    const timeoutMs = typeof timeoutOrOptions === 'number'
      ? timeoutOrOptions
      : (timeoutOrOptions?.timeoutMs ?? this.options.requestTimeoutMs ?? defaultRequestTimeoutMs)
    const signal = typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null
      ? timeoutOrOptions.signal
      : undefined
    if (signal?.aborted) {
      return Promise.reject(toAbortError(signal.reason, `Codex 请求已取消（${method}）`))
    }
    const id = `xm-${this.nextId}`
    this.nextId += 1
    return new Promise<unknown>((resolve, reject) => {
      let settled = false
      let onAbort: (() => void) | null = null
      const cleanup = () => {
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort)
          onAbort = null
        }
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.pending.delete(id)
        cleanup()
        reject(new AppServerTimeoutError(`Codex 未响应（${method}）`))
      }, timeoutMs)
      timer.unref?.()

      if (signal) {
        onAbort = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.pending.delete(id)
          cleanup()
          reject(toAbortError(signal.reason, `Codex 请求已取消（${method}）`))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      this.pending.set(id, {
        resolve: (value) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(value)
        },
        reject: (error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        },
        timer,
        method,
      })
      try {
        this.write({ id, method, params })
      } catch (error) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.pending.delete(id)
        cleanup()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /**
   * 进程真退出了才兑现；没起过、已经退了的当场兑现。stop() 只发信号不等它：关遥控、退出星芒都不该被它拖住，
   * 只有装、卸 Codex 前要等它放开自己的程序文件（#1407 P3-3）。
   */
  whenExited(): Promise<void> {
    if (!this.child || this.exited) return Promise.resolve()
    return new Promise((resolve) => { this.exitWaiters.push(resolve) })
  }

  async stop(): Promise<void> {
    const child = this.child
    if (!child) return
    this.stopping = true
    this.rejectAll('Codex 已停止')
    try {
      child.stdin.end()
    } catch {
      // Already closed.
    }
    if (this.exited) return
    child.kill('SIGTERM')
    const graceMs = Math.max(0, this.options.stopGraceMs ?? defaultStopGraceMs)
    if (this.escalateTimer) clearTimeout(this.escalateTimer)
    this.escalateTimer = setTimeout(() => {
      this.escalateTimer = null
      if (!this.exited) child.kill('SIGKILL')
    }, graceMs)
    this.escalateTimer.unref?.()
  }

  async forceKill(timeoutMs?: number): Promise<void> {
    const child = this.child
    if (!child) return
    this.stopping = true
    if (this.escalateTimer) {
      clearTimeout(this.escalateTimer)
      this.escalateTimer = null
    }
    this.rejectAll('Codex 已停止')
    try {
      child.stdin.end()
    } catch {
      // Already closed.
    }
    if (this.exited) return

    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.max(1, Math.floor(timeoutMs))
        : (typeof this.options.forceKillTimeoutMs === 'number'
            && Number.isFinite(this.options.forceKillTimeoutMs)
            && this.options.forceKillTimeoutMs > 0
            ? Math.max(1, Math.floor(this.options.forceKillTimeoutMs))
            : defaultForceKillTimeoutMs)

    let resolveExit!: () => void
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    this.exitWaiters.push(resolveExit)
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, effectiveTimeoutMs)
      timer.unref?.()
    })

    try {
      try {
        child.kill('SIGKILL')
      } catch {
        // Process may have exited concurrently.
      }
      await Promise.race([exitPromise, timeoutPromise])
    } finally {
      if (timer) clearTimeout(timer)
      const idx = this.exitWaiters.indexOf(resolveExit)
      if (idx >= 0) {
        this.exitWaiters.splice(idx, 1)
      }
    }

    if (!this.exited) {
      throw new AppServerTimeoutError(`Codex 强制终止超时（${String(effectiveTimeoutMs)}ms）`)
    }
  }

  private write(message: Record<string, unknown>): void {
    if (!this.child || this.exited) throw new AppServerRequestError('Codex 未运行', null)
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private onStdout(chunk: Buffer | string): void {
    const maxLineBytes = this.options.maxLineBytes ?? defaultMaxLineBytes
    this.buffer += typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk)
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (Buffer.byteLength(line) > maxLineBytes) {
        this.overflow(Buffer.byteLength(line))
        return
      }
      if (line) this.onLine(line)
      newline = this.buffer.indexOf('\n')
    }
    const pendingBytes = Buffer.byteLength(this.buffer)
    if (pendingBytes > maxLineBytes) this.overflow(pendingBytes)
  }

  private overflow(bytes: number): void {
    this.options.log('error', 'app-server.line-too-long', { bytes })
    this.buffer = ''
    this.fail('line-too-long')
  }

  private onStderr(chunk: Buffer | string): void {
    this.appendStderr(typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk))
  }

  private appendStderr(text: string): void {
    if (text) this.stderrTail = `${this.stderrTail}${text}`.slice(-stderrTailBytes)
  }

  private onLine(line: string): void {
    const message = parseAppServerLine(line)
    if (!isRecord(message)) {
      this.options.log('warn', 'app-server.unparsable-line', { bytes: line.length })
      return
    }
    const id = message.id
    const hasId = typeof id === 'string' || typeof id === 'number'
    const method = typeof message.method === 'string' ? message.method : null
    if (hasId && method) {
      void this.answerServerRequest(id, method, message.params)
      return
    }
    if (hasId) {
      this.settle(String(id), message)
      return
    }
    if (method) {
      try {
        this.handlers?.onNotification(method, message.params)
      } catch (error) {
        this.options.log('error', 'app-server.notification-handler-failed', {
          method,
          reason: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
  }

  private settle(id: string, message: Record<string, unknown>): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (isRecord(message.error)) {
      const code = typeof message.error.code === 'number' ? message.error.code : null
      const text = typeof message.error.message === 'string' ? message.error.message : ''
      const kind = isRecord(message.error.data) && typeof message.error.data.type === 'string' ? message.error.data.type.slice(0, 80) : null
      pending.reject(new AppServerRequestError(text || `Codex 拒绝了请求（${pending.method}）`, code, kind))
      return
    }
    pending.resolve(message.result)
  }

  private async answerServerRequest(id: AppServerRequestId, method: string, params: unknown): Promise<void> {
    let reply: Record<string, unknown>
    try {
      if (!this.handlers) throw new AppServerMethodError(-32601, 'not supported')
      const result = await this.handlers.onServerRequest(method, params, id)
      reply = { id, result }
    } catch (error) {
      const code = error instanceof AppServerMethodError ? error.code : -32603
      const message = error instanceof AppServerMethodError ? error.message : 'request failed'
      reply = { id, error: { code, message } }
    }
    if (!this.child || this.exited) return
    try {
      this.write(reply)
    } catch {
      // The process went away while the user was deciding; nothing to answer.
    }
  }

  private fail(reason: string): void {
    this.options.log('error', 'app-server.failed', { reason })
    this.child?.kill('SIGKILL')
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return
    this.exited = true
    if (this.escalateTimer) {
      clearTimeout(this.escalateTimer)
      this.escalateTimer = null
    }
    // 退出前最后半个字也冲出来：stderr 尾巴要进日志给客服看。stdout 没有换行的半行本来就不算一条消息，丢掉。
    this.appendStderr(this.stderrDecoder.end())
    this.stdoutDecoder.end()
    this.rejectAll('Codex 已退出')
    this.child = null
    const waiters = this.exitWaiters
    this.exitWaiters = []
    for (const resolve of waiters) resolve()
    this.handlers?.onExit({ code, signal, stderrTail: this.stderrTail, expected: this.stopping })
  }

  private rejectAll(message: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new AppServerRequestError(message, null))
      this.pending.delete(id)
    }
  }
}
