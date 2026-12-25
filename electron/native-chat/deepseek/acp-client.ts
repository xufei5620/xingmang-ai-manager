import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { windowsSystemExecutable } from '../../command-runner'
import { redactDiagnosticText } from '../../diagnostics-redaction'

const ACP_PROTOCOL_VERSION = 1
const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024
const DEFAULT_MAX_PENDING_REQUESTS = 256
const DEFAULT_MAX_INCOMING_REQUESTS = 128
const DEFAULT_RPC_TIMEOUT_MS = 15_000

export interface AcpSelectOptionChoice {
  readonly value: string
  readonly name: string
  readonly description?: string | null
}

export interface AcpSelectGroup {
  readonly group: string
  readonly name: string
  readonly options: readonly AcpSelectOptionChoice[]
}

export interface AcpSelectConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string | null
  readonly category?: string | null
  readonly type: 'select'
  readonly currentValue: string
  readonly options: readonly (AcpSelectOptionChoice | AcpSelectGroup)[]
}

export interface AcpBooleanConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string | null
  readonly category?: string | null
  readonly type: 'boolean'
  readonly currentValue: boolean
}

export type AcpConfigOption = AcpSelectConfigOption | AcpBooleanConfigOption

export interface AcpModeInfo {
  readonly id: string
  readonly name: string
  readonly description?: string | null
}

export interface AcpModesState {
  readonly currentModeId: string
  readonly availableModes: readonly AcpModeInfo[]
}

export interface AcpModelInfo {
  readonly modelId: string
  readonly name: string
  readonly description?: string | null
}

export interface AcpModelsState {
  readonly currentModelId: string
  readonly availableModels: readonly AcpModelInfo[]
}

export interface AcpInitializeResult {
  readonly protocolVersion: number
  readonly agentInfo?: { readonly name?: string; readonly version?: string }
  readonly agentCapabilities?: {
    readonly loadSession?: boolean
    readonly sessionCapabilities?: {
      readonly resume?: unknown
    }
  }
}

export interface AcpSessionStartResult {
  readonly sessionId: string
  readonly configOptions?: readonly AcpConfigOption[] | null
  readonly modes?: AcpModesState | null
  readonly models?: AcpModelsState | null
}

export interface AcpPromptResult {
  readonly stopReason: string
  readonly usage?: unknown
  readonly _meta?: Record<string, unknown> | null
}

export interface AcpPermissionOptionWire {
  readonly optionId: string
  readonly name: string
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string
}

export interface AcpRequestPermissionParams {
  readonly sessionId: string
  readonly toolCall: {
    readonly toolCallId: string
    readonly title?: string | null
    readonly name?: string | null
    readonly kind?: string | null
    readonly rawInput?: unknown
  }
  readonly options: readonly AcpPermissionOptionWire[]
}

export type AcpRequestPermissionOutcome =
  | { readonly outcome: 'cancelled' }
  | { readonly outcome: 'selected'; readonly optionId: string }

export class AcpJsonRpcError extends Error {
  readonly rpcCode: number
  readonly data?: unknown

  constructor(rpcCode: number, message: string, data?: unknown) {
    super(message)
    this.name = 'AcpJsonRpcError'
    this.rpcCode = rpcCode
    if (data !== undefined) this.data = data
  }
}

export interface DeepSeekAcpClientOptions {
  readonly executable: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly spawnProcess?: typeof spawn
  readonly resolveWindowsSystemExecutable?: (fileName: string) => string
  readonly signalProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
  readonly userHome?: string
  readonly getSensitiveValues?: () => readonly string[]
  readonly maxLineBytes?: number
  readonly maxStderrBytes?: number
  readonly defaultRpcTimeoutMs?: number
  readonly onSessionUpdate?: (notification: { readonly sessionId: string; readonly update: Record<string, unknown> }) => void
  readonly onPermissionRequest?: (rpcId: string | number, params: AcpRequestPermissionParams) => void
  readonly onDiagnostic?: (message: string) => void
  readonly onUnexpectedExit?: (info: {
    readonly code: number | null
    readonly signal: NodeJS.Signals | null
    readonly error?: Error
    readonly stderr: string
  }) => void
}

export interface DeepSeekAcpClient {
  readonly pid: number | undefined
  initialize(timeoutMs?: number): Promise<AcpInitializeResult>
  newSession(input: { readonly cwd: string; readonly mcpServers?: readonly unknown[]; readonly timeoutMs?: number }): Promise<AcpSessionStartResult>
  resumeSession(input: { readonly sessionId: string; readonly cwd: string; readonly mcpServers?: readonly unknown[]; readonly timeoutMs?: number }): Promise<AcpSessionStartResult>
  setConfigOption(input: { readonly sessionId: string; readonly configId: string; readonly value: string | boolean; readonly timeoutMs?: number }): Promise<{ readonly configOptions: readonly AcpConfigOption[] }>
  setMode(input: { readonly sessionId: string; readonly modeId: string; readonly timeoutMs?: number }): Promise<void>
  prompt(input: { readonly sessionId: string; readonly prompt: readonly unknown[]; readonly timeoutMs?: number | null }): Promise<AcpPromptResult>
  cancel(input: { readonly sessionId: string }): Promise<void>
  replyPermissionRequest(rpcId: string | number, outcome: AcpRequestPermissionOutcome): Promise<void>
  getObservedState(): {
    readonly initialized: AcpInitializeResult | null
    readonly sessionId: string | null
    readonly configOptions: readonly AcpConfigOption[]
    readonly modes: AcpModesState | null
    readonly models: AcpModelsState | null
  }
  getRedactedStderr(): string
  isExited(): boolean
  close(graceMs?: number): Promise<boolean>
  forceKill(): Promise<void>
}

export function parseDshModelTuple(value: string): readonly [string, string] | null {
  const trimmed = value.trim()
  if (!trimmed.startsWith('[')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (
      Array.isArray(parsed)
      && parsed.length === 2
      && typeof parsed[0] === 'string'
      && parsed[0].trim().length > 0
      && typeof parsed[1] === 'string'
      && parsed[1].trim().length > 0
    ) {
      return [parsed[0], parsed[1]]
    }
  } catch {
    return null
  }
  return null
}

export function dshWireEffortToNormalized(wireValue: string): string {
  return wireValue === '' ? 'default' : wireValue
}

export function normalizedEffortToDshWire(
  effort: string,
  choices: readonly AcpSelectOptionChoice[],
): string {
  if (effort === 'default' && choices.some((choice) => choice.value === '')) {
    return ''
  }
  return effort
}

export function flattenAcpSelectChoices(
  options: readonly (AcpSelectOptionChoice | AcpSelectGroup)[],
): Array<AcpSelectOptionChoice & { readonly group?: string; readonly groupName?: string }> {
  const flat: Array<AcpSelectOptionChoice & { readonly group?: string; readonly groupName?: string }> = []
  for (const item of options) {
    if ('options' in item && Array.isArray(item.options)) {
      for (const child of item.options) {
        flat.push({ ...child, group: item.group, groupName: item.name })
      }
    } else {
      flat.push(item as AcpSelectOptionChoice)
    }
  }
  return flat
}

export function resolveDshWireModelValue(
  requestedModelId: string,
  modelOption: AcpSelectConfigOption | null,
  modelsState?: AcpModelsState | null,
): string | null {
  const flatValues = modelOption
    ? flattenAcpSelectChoices(modelOption.options).map((item) => item.value)
    : (modelsState?.availableModels.map((m) => m.modelId) ?? [])

  if (flatValues.includes(requestedModelId)) {
    return requestedModelId
  }

  const slash = requestedModelId.indexOf('/')
  if (slash > 0 && slash < requestedModelId.length - 1) {
    const reqProvider = requestedModelId.slice(0, slash)
    const reqModel = requestedModelId.slice(slash + 1)
    const matched = flatValues.find((val) => {
      const tuple = parseDshModelTuple(val)
      return tuple ? tuple[0] === reqProvider && tuple[1] === reqModel : false
    })
    if (matched) return matched
  }

  const bareMatches = flatValues.filter((val) => {
    const tuple = parseDshModelTuple(val)
    return tuple ? tuple[1] === requestedModelId : val === requestedModelId
  })
  return bareMatches.length === 1 ? bareMatches[0]! : null
}

export function dshWireModelToDisplayId(wireValue: string, allWireValues: readonly string[]): string {
  const tuple = parseDshModelTuple(wireValue)
  if (!tuple) return wireValue
  const [, bare] = tuple
  const sameBareCount = allWireValues.filter((candidate) => parseDshModelTuple(candidate)?.[1] === bare).length
  return sameBareCount <= 1 ? bare : `${tuple[0]}/${bare}`
}

export async function forceKillProcessTree(
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'>,
  options: {
    readonly platform?: NodeJS.Platform
    readonly spawnProcess?: typeof spawn
    readonly resolveWindowsSystemExecutable?: (fileName: string) => string
    readonly signalProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
  } = {},
): Promise<void> {
  const pid = child.pid
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return
  if (child.exitCode !== null || child.signalCode !== null) return

  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    const taskkillPath = (options.resolveWindowsSystemExecutable ?? windowsSystemExecutable)('taskkill.exe')
    const spawnFn = options.spawnProcess ?? spawn
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      try {
        const killer = spawnFn(taskkillPath, ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        })
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // 进程可能已退出
          }
          finish()
        }, 2_000)
        timer.unref?.()
        killer.once('exit', (code) => {
          clearTimeout(timer)
          if (code !== 0) {
            try {
              child.kill('SIGKILL')
            } catch {
              // 进程可能已退出
            }
          }
          finish()
        })
        killer.once('error', () => {
          clearTimeout(timer)
          try {
            child.kill('SIGKILL')
          } catch {
            // 进程可能已退出
          }
          finish()
        })
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // 进程可能已退出
        }
        finish()
      }
    })
    return
  }

  try {
    const signalGroup = options.signalProcessGroup ?? ((targetPid: number, sig: NodeJS.Signals) => {
      process.kill(-targetPid, sig)
    })
    signalGroup(pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // 进程可能已退出
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function spawnDeepSeekAcpClient(options: DeepSeekAcpClientOptions): DeepSeekAcpClient {
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
  const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES
  const defaultRpcTimeoutMs = options.defaultRpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
  const spawnFn = options.spawnProcess ?? spawn

  const child = spawnFn(options.executable, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  })

  let nextRpcId = 1
  let closing = false
  let exited = false
  let initializedState: AcpInitializeResult | null = null
  let sessionIdState: string | null = null
  let configOptionsState: readonly AcpConfigOption[] = []
  let modesState: AcpModesState | null = null
  let modelsState: AcpModelsState | null = null

  const stderrChunks: string[] = []
  let stderrBytes = 0

  const pendingCalls = new Map<number, {
    readonly method: string
    readonly resolve: (value: unknown) => void
    readonly reject: (error: Error) => void
    readonly timer: ReturnType<typeof setTimeout> | null
  }>()
  const activeIncomingIds = new Set<string | number>()

  function redact(text: string): string {
    return redactDiagnosticText(text, {
      userHome: options.userHome,
      sensitiveValues: options.getSensitiveValues?.() ?? [],
    })
  }

  function appendStderr(chunk: string): void {
    const safe = redact(chunk)
    const len = Buffer.byteLength(safe, 'utf8')
    stderrChunks.push(safe)
    stderrBytes += len
    while (stderrBytes > maxStderrBytes && stderrChunks.length > 1) {
      const removed = stderrChunks.shift()!
      stderrBytes -= Buffer.byteLength(removed, 'utf8')
    }
  }

  function writeMessage(payload: Record<string, unknown>): Promise<void> {
    if (exited || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(new Error('ACP stdin is closed'))
    }
    const line = `${JSON.stringify(payload)}\n`
    return new Promise<void>((resolve, reject) => {
      try {
        child.stdin!.write(line, 'utf8', (err) => {
          if (err) reject(err)
          else resolve()
        })
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  function rejectAllPending(error: Error): void {
    for (const [id, entry] of [...pendingCalls.entries()]) {
      if (entry.timer) clearTimeout(entry.timer)
      pendingCalls.delete(id)
      entry.reject(error)
    }
  }

  function sendJsonRpcError(rpcId: string | number, code: number, message: string): void {
    void writeMessage({
      jsonrpc: '2.0',
      id: rpcId,
      error: { code, message },
    }).catch(() => undefined)
  }

  function handleEnvelope(record: unknown): void {
    if (!isPlainRecord(record)) return

    if (record.method === undefined && record.id !== undefined) {
      const id = typeof record.id === 'number' ? record.id : Number(record.id)
      const pending = pendingCalls.get(id)
      if (!pending) return
      if (pending.timer) clearTimeout(pending.timer)
      pendingCalls.delete(id)
      if (isPlainRecord(record.error)) {
        const rpcCode = typeof record.error.code === 'number' ? record.error.code : -32603
        const rawMsg = typeof record.error.message === 'string' ? record.error.message : 'ACP RPC error'
        pending.reject(new AcpJsonRpcError(rpcCode, redact(rawMsg), record.error.data))
      } else {
        pending.resolve(record.result)
      }
      return
    }

    if (typeof record.method === 'string' && record.id === undefined) {
      if (record.method === 'session/update' && isPlainRecord(record.params)) {
        const sessionId = typeof record.params.sessionId === 'string' ? record.params.sessionId : (sessionIdState ?? '')
        const update = isPlainRecord(record.params.update) ? record.params.update : null
        if (update) {
          if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
            configOptionsState = update.configOptions as AcpConfigOption[]
          } else if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string' && modesState) {
            modesState = { ...modesState, currentModeId: update.currentModeId }
          }
          options.onSessionUpdate?.({ sessionId, update })
        }
      }
      return
    }

    if (typeof record.method === 'string' && (typeof record.id === 'string' || typeof record.id === 'number')) {
      const rpcId = record.id
      if (activeIncomingIds.size >= DEFAULT_MAX_INCOMING_REQUESTS) {
        sendJsonRpcError(rpcId, -32000, 'Too many concurrent incoming ACP requests')
        return
      }
      if (record.method === 'session/request_permission' && isPlainRecord(record.params) && options.onPermissionRequest) {
        const params = record.params as unknown as AcpRequestPermissionParams
        if (typeof params.sessionId === 'string' && isPlainRecord(params.toolCall) && Array.isArray(params.options)) {
          activeIncomingIds.add(rpcId)
          options.onPermissionRequest(rpcId, params)
          return
        }
        sendJsonRpcError(rpcId, -32602, 'Invalid session/request_permission params')
        return
      }
      sendJsonRpcError(rpcId, -32601, `Unsupported client method: ${record.method}`)
    }
  }

  const stdoutDecoder = new StringDecoder('utf8')
  let stdoutBuffer = ''
  let stdoutOverflow = false

  function processStdoutLine(rawLine: string): void {
    const trimmed = rawLine.trim()
    if (!trimmed) return
    try {
      handleEnvelope(JSON.parse(trimmed))
    } catch {
      options.onDiagnostic?.(redact(`Ignored invalid ACP stdout line: ${trimmed.slice(0, 200)}`))
    }
  }

  if (child.stdout) {
    child.stdout.on('data', (chunk: Buffer | string) => {
      let remaining = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk)
      if (stdoutOverflow) {
        const nl = remaining.indexOf('\n')
        if (nl === -1) {
          return
        }
        stdoutOverflow = false
        stdoutBuffer = ''
        remaining = remaining.slice(nl + 1)
      }
      stdoutBuffer += remaining
      let nl = stdoutBuffer.indexOf('\n')
      while (nl !== -1) {
        const line = stdoutBuffer.slice(0, nl)
        stdoutBuffer = stdoutBuffer.slice(nl + 1)
        if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
          options.onDiagnostic?.('Dropped oversized ACP stdout line')
        } else {
          processStdoutLine(line)
        }
        nl = stdoutBuffer.indexOf('\n')
      }
      if (Buffer.byteLength(stdoutBuffer, 'utf8') > maxLineBytes) {
        stdoutBuffer = ''
        stdoutOverflow = true
        options.onDiagnostic?.('Dropped oversized ACP stdout buffer')
      }
    })
  }

  if (child.stderr) {
    const stderrDecoder = new StringDecoder('utf8')
    child.stderr.on('data', (chunk: Buffer | string) => {
      appendStderr(typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk))
    })
  }

  child.stdin?.on('error', () => {
    // 关闭写入期间的 EPIPE 由退出或 pending 拒绝统一处理
  })

  const exitPromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
    let settled = false
    const onDone = (code: number | null, signal: NodeJS.Signals | null, err?: Error) => {
      if (settled) return
      settled = true
      exited = true
      const tail = stdoutDecoder.end()
      if (!stdoutOverflow) {
        const rem = `${stdoutBuffer}${tail}`.trim()
        if (rem && Buffer.byteLength(rem, 'utf8') <= maxLineBytes) {
          processStdoutLine(rem)
        }
      }
      const stderr = stderrChunks.join('')
      const exitError = err ?? new Error(
        `ACP child process exited (code=${String(code)}, signal=${String(signal)})`,
      )
      rejectAllPending(exitError)
      if (!closing) {
        options.onUnexpectedExit?.({ code, signal, ...(err ? { error: err } : {}), stderr })
      }
      resolve({ code, signal })
    }
    child.once('error', (err) => onDone(child.exitCode, child.signalCode, err))
    child.once('exit', (code, signal) => onDone(code, signal))
  })

  async function request<T>(
    method: string,
    params: unknown,
    timeoutMs: number | null = defaultRpcTimeoutMs,
  ): Promise<T> {
    if (exited) throw new Error('ACP child process already exited')
    if (pendingCalls.size >= DEFAULT_MAX_PENDING_REQUESTS) {
      throw new Error('ACP pending request capacity exceeded')
    }
    const id = nextRpcId++
    return await new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      if (timeoutMs !== null && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          pendingCalls.delete(id)
          reject(new Error(`ACP request ${method} timed out after ${String(timeoutMs)}ms`))
        }, timeoutMs)
        timer.unref?.()
      }
      pendingCalls.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      void writeMessage({ jsonrpc: '2.0', id, method, params }).catch((err) => {
        const entry = pendingCalls.get(id)
        if (!entry) return
        if (entry.timer) clearTimeout(entry.timer)
        pendingCalls.delete(id)
        entry.reject(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }

  return {
    get pid() {
      return child.pid
    },

    async initialize(timeoutMs = defaultRpcTimeoutMs): Promise<AcpInitializeResult> {
      const result = await request<AcpInitializeResult>(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} },
          },
          clientInfo: { name: 'xingmang-ai-manager', version: '1.0.0' },
        },
        timeoutMs,
      )
      if (!isPlainRecord(result) || result.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new AcpJsonRpcError(-32602, `Unsupported ACP protocol version: ${String((result as { protocolVersion?: unknown } | undefined)?.protocolVersion)}`)
      }
      initializedState = result
      return result
    },

    async newSession({ cwd, mcpServers = [], timeoutMs = defaultRpcTimeoutMs }): Promise<AcpSessionStartResult> {
      const result = await request<AcpSessionStartResult>('session/new', { cwd, mcpServers }, timeoutMs)
      if (!isPlainRecord(result) || typeof result.sessionId !== 'string' || !result.sessionId.trim()) {
        throw new AcpJsonRpcError(-32603, 'ACP session/new returned invalid sessionId')
      }
      sessionIdState = result.sessionId.trim()
      configOptionsState = Array.isArray(result.configOptions) ? result.configOptions : []
      modesState = isPlainRecord(result.modes) ? (result.modes as unknown as AcpModesState) : null
      modelsState = isPlainRecord(result.models) ? (result.models as unknown as AcpModelsState) : null
      return result
    },

    async resumeSession({ sessionId, cwd, mcpServers = [], timeoutMs = defaultRpcTimeoutMs }): Promise<AcpSessionStartResult> {
      const canLoad = initializedState?.agentCapabilities?.loadSession === true
      const canResume = initializedState?.agentCapabilities?.sessionCapabilities?.resume != null
      const method = !canResume && canLoad ? 'session/load' : 'session/resume'
      const result = await request<AcpSessionStartResult>(method, { sessionId, cwd, mcpServers }, timeoutMs)
      const resolvedId = isPlainRecord(result) && typeof result.sessionId === 'string' && result.sessionId.trim()
        ? result.sessionId.trim()
        : sessionId
      sessionIdState = resolvedId
      configOptionsState = isPlainRecord(result) && Array.isArray(result.configOptions) ? result.configOptions : []
      modesState = isPlainRecord(result) && isPlainRecord(result.modes) ? (result.modes as unknown as AcpModesState) : null
      modelsState = isPlainRecord(result) && isPlainRecord(result.models) ? (result.models as unknown as AcpModelsState) : null
      return {
        ...(isPlainRecord(result) ? result : {}),
        sessionId: resolvedId,
      }
    },

    async setConfigOption({ sessionId, configId, value, timeoutMs = defaultRpcTimeoutMs }): Promise<{ readonly configOptions: readonly AcpConfigOption[] }> {
      const payload = typeof value === 'boolean'
        ? { sessionId, configId, value, type: 'boolean' }
        : { sessionId, configId, value }
      const result = await request<{ readonly configOptions?: readonly AcpConfigOption[] }>(
        'session/set_config_option',
        payload,
        timeoutMs,
      )
      if (isPlainRecord(result) && Array.isArray(result.configOptions)) {
        configOptionsState = result.configOptions as AcpConfigOption[]
      }
      return { configOptions: configOptionsState }
    },

    async setMode({ sessionId, modeId, timeoutMs = defaultRpcTimeoutMs }): Promise<void> {
      await request('session/set_mode', { sessionId, modeId }, timeoutMs)
      if (modesState) {
        modesState = { ...modesState, currentModeId: modeId }
      }
    },

    async prompt({ sessionId, prompt, timeoutMs = null }): Promise<AcpPromptResult> {
      return await request<AcpPromptResult>('session/prompt', { sessionId, prompt }, timeoutMs)
    },

    async cancel({ sessionId }): Promise<void> {
      await writeMessage({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId },
      })
    },

    async replyPermissionRequest(rpcId: string | number, outcome: AcpRequestPermissionOutcome): Promise<void> {
      activeIncomingIds.delete(rpcId)
      await writeMessage({
        jsonrpc: '2.0',
        id: rpcId,
        result: { outcome },
      })
    },

    getObservedState() {
      return {
        initialized: initializedState,
        sessionId: sessionIdState,
        configOptions: configOptionsState,
        modes: modesState,
        models: modelsState,
      }
    },

    getRedactedStderr(): string {
      return stderrChunks.join('')
    },

    isExited(): boolean {
      return exited
    },

    async close(graceMs = 1_000): Promise<boolean> {
      closing = true
      rejectAllPending(new Error('ACP client closing'))
      if (exited) return true
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
      const timed = await Promise.race([
        exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), graceMs)
          t.unref?.()
        }),
      ])
      return timed
    },

    async forceKill(): Promise<void> {
      closing = true
      rejectAllPending(new Error('ACP client force killed'))
      await forceKillProcessTree(child, {
        spawnProcess: options.spawnProcess,
        resolveWindowsSystemExecutable: options.resolveWindowsSystemExecutable,
        signalProcessGroup: options.signalProcessGroup,
      })
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(() => resolve(), 300)
          t.unref?.()
        }),
      ])
    },
  }
}
