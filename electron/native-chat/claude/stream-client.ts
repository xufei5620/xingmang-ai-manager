import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { windowsSystemExecutable } from '../../command-runner'
import { assertNativeChatLaunch, trackNativeChatProcess } from '../quit-processes'
import { spawnInChatJob } from '../windows-chat-job'
import {
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NativeChatAdapterError,
} from '../types'
import { redactClaudeDiagnosticString } from './loopback-gateway'
import type {
  ClaudeCliCapabilities,
  ClaudeWirePermissionMode,
  ResolvedClaudeCliExecutable,
} from './settings-config'

export const CLAUDE_STREAM_MAX_LINE_BYTES = 8 * 1024 * 1024
export const CLAUDE_STREAM_MAX_STDERR_BYTES = 32 * 1024
export const CLAUDE_DEFAULT_CONTROL_TIMEOUT_MS = 15_000
export const CLAUDE_DEFAULT_GRACEFUL_EXIT_TIMEOUT_MS = 2_000
export const CLAUDE_DEFAULT_FORCE_KILL_TIMEOUT_MS = 3_000

export interface BuildClaudeStreamArgsOptions {
  settingsPath: string
  probeMode?: boolean
  sessionId?: string
  resumeSessionId?: string
  modelId?: string
  wirePermissionMode: ClaudeWirePermissionMode
  allowDangerouslySkipPermissions?: boolean
  effort?: string
  capabilities: ClaudeCliCapabilities
  strictMcpConfig?: boolean
  settingSources?: string
}

export interface ClaudeControlRequestPayload {
  subtype: string
  [key: string]: unknown
}

export interface ClaudeInboundControlRequest {
  requestId: string
  request: ClaudeControlRequestPayload
  signal: AbortSignal
}

export class ClaudeControlRequestError extends Error {
  readonly errorCode?: string

  constructor(message: string, errorCode?: string) {
    super(message)
    this.name = 'ClaudeControlRequestError'
    this.errorCode = errorCode
  }
}

export interface ClaudeStreamClientCallbacks {
  onFrame?: (frame: Record<string, unknown>) => void
  onInboundControlRequest?: (req: ClaudeInboundControlRequest) => void | Promise<void>
  onInboundControlCancel?: (requestId: string) => void
  onStderr?: (chunkText: string) => void
  onLineOverflow?: (byteLength: number) => void
  onExit?: (info: { exitCode: number | null; signal: NodeJS.Signals | null; unexpected: boolean }) => void
  onError?: (error: Error) => void
}

export interface SpawnClaudeStreamClientOptions {
  resolvedCommand: ResolvedClaudeCliExecutable
  args: readonly string[]
  env: NodeJS.ProcessEnv
  cwd?: string
  platform?: NodeJS.Platform
  maxLineBytes?: number
  maxStderrBytes?: number
  gracefulExitTimeoutMs?: number
  forceKillTimeoutMs?: number
  extraSecrets?: readonly (string | undefined)[]
  callbacks?: ClaudeStreamClientCallbacks
  spawnProcess?: (
    executable: string,
    args: readonly string[],
    options: {
      cwd?: string
      env: NodeJS.ProcessEnv
      detached: boolean
      windowsHide: boolean
      shell: false
      stdio: ['pipe', 'pipe', 'pipe']
    },
  ) => ChildProcess
  execTaskkill?: (pid: number) => Promise<void>
}

export interface ClaudeStreamClient {
  readonly pid: number | undefined
  isRunning(): boolean
  isClosed(): boolean
  hasExited(): boolean
  getStderrTail(): string
  sendUserMessage(frame: Record<string, unknown>): Promise<void>
  sendControlRequest<T = Record<string, unknown>>(
    subtype: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>
  sendControlResponseSuccess(requestId: string, response: Record<string, unknown>): Promise<boolean>
  sendControlResponseError(requestId: string, error: string, errorCode?: string): Promise<boolean>
  initialize(timeoutMs?: number, options?: { readonly appendSystemPrompt?: string }): Promise<Record<string, unknown>>
  listModels(timeoutMs?: number): Promise<Record<string, unknown>>
  getSettings(timeoutMs?: number): Promise<Record<string, unknown>>
  interrupt(timeoutMs?: number): Promise<Record<string, unknown>>
  applyFlagSettings(settings: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>
  getContextUsage(detail?: string, timeoutMs?: number): Promise<Record<string, unknown>>
  setPermissionMode(mode: ClaudeWirePermissionMode, timeoutMs?: number): Promise<Record<string, unknown>>
  setModel(model: string, timeoutMs?: number): Promise<Record<string, unknown>>
  stopTask(taskId: string, timeoutMs?: number): Promise<Record<string, unknown>>
  close(gracefulTimeoutMs?: number): Promise<void>
  forceKill(): Promise<void>
}

interface PendingControlRequest {
  subtype: string
  resolve: (value: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export function buildClaudeStreamArgs(options: BuildClaudeStreamArgsOptions): string[] {
  const args: string[] = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool',
    'stdio',
    '--replay-user-messages',
    '--settings',
    options.settingsPath,
    `--setting-sources=${options.settingSources ?? ''}`,
  ]

  if (options.strictMcpConfig !== false) {
    args.push('--strict-mcp-config')
  }

  if (options.probeMode) {
    if (options.capabilities.supportsNoSessionPersistence) {
      args.push('--no-session-persistence')
    }
    return args
  }

  if (options.resumeSessionId) {
    args.push('--resume', options.resumeSessionId)
  } else if (options.sessionId) {
    args.push('--session-id', options.sessionId)
  }

  if (options.modelId) {
    args.push('--model', options.modelId)
  }

  if (options.wirePermissionMode === 'bypassPermissions') {
    args.push('--permission-mode', 'bypassPermissions')
    if (options.allowDangerouslySkipPermissions) {
      args.push('--allow-dangerously-skip-permissions')
    }
  } else {
    args.push('--permission-mode', options.wirePermissionMode)
    if (options.allowDangerouslySkipPermissions) {
      args.push('--allow-dangerously-skip-permissions')
    }
  }

  if (options.effort && options.capabilities.supportsEffort) {
    args.push('--effort', options.effort)
  }

  if (options.capabilities.supportsThinkingDisplaySummarized) {
    args.push('--thinking-display', 'summarized')
  }

  return args
}

export async function runWindowsTaskkill(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return
  }
  const exe = windowsSystemExecutable('taskkill.exe', process.env, platform)
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (success = false) => {
      if (!settled) {
        settled = true
        if (success) resolve()
        else reject(new Error('关闭对话进程失败。'))
      }
    }
    try {
      const killer = spawn(exe, ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      })
      const timer = setTimeout(() => {
        try {
          killer.kill()
        } catch {
          // ignore
        }
        finish()
      }, 2_500)
      killer.on('close', (code) => {
        clearTimeout(timer)
        finish(code === 0)
      })
      killer.on('error', () => {
        clearTimeout(timer)
        finish()
      })
    } catch {
      finish()
    }
  })
}

export async function spawnClaudeStreamClient(
  options: SpawnClaudeStreamClientOptions,
): Promise<ClaudeStreamClient> {
  const platform = options.platform ?? process.platform
  const maxLineBytes = options.maxLineBytes ?? CLAUDE_STREAM_MAX_LINE_BYTES
  const maxStderrBytes = options.maxStderrBytes ?? CLAUDE_STREAM_MAX_STDERR_BYTES
  const gracefulExitTimeoutMs = options.gracefulExitTimeoutMs ?? CLAUDE_DEFAULT_GRACEFUL_EXIT_TIMEOUT_MS
  const forceKillTimeoutMs = options.forceKillTimeoutMs ?? CLAUDE_DEFAULT_FORCE_KILL_TIMEOUT_MS
  const extraSecrets = options.extraSecrets ?? []
  const callbacks = options.callbacks ?? {}

  const fullArgs = [...options.resolvedCommand.baseArgv, ...options.args]
  const detached = platform !== 'win32'
  const spawnImpl =
    options.spawnProcess ??
    ((exe, argv, spawnOpts) => spawn(exe, [...argv], spawnOpts))

  let child: ChildProcess
  try {
    assertNativeChatLaunch()
    child = spawnInChatJob(platform, () => spawnImpl(options.resolvedCommand.executable, fullArgs, {
      cwd: options.cwd,
      env: options.env,
      detached,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    }))
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : ''
    if (code === 'ENOENT') {
      throw new NativeChatAdapterError(
        'TOOL_NOT_INSTALLED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED,
        { cause: 'ENOENT' },
      )
    }
    throw new NativeChatAdapterError(
      'PROVIDER_UNAVAILABLE',
      NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
      { retryable: true, cause: code || 'spawn-threw' },
    )
  }

  let closedRequested = false
  let forceKilled = false
  let exited = false
  let controlSeq = 0
  let stderrTail = ''
  let exitInfo: { exitCode: number | null; signal: NodeJS.Signals | null } | null = null
  let forceKillPromise: Promise<void> | null = null
  let closePromise: Promise<void> | null = null
  let taskkill: Promise<void> | null = null

  const killWindowsTree = (pid: number) => {
    // Graceful close and the app quit deadline can overlap. Do not kill the
    // root out from under taskkill /T while it is enumerating descendants.
    taskkill ??= (async () => {
      try {
        if (options.execTaskkill) await options.execTaskkill(pid)
        else await runWindowsTaskkill(pid, platform)
      } catch {
        tracked.killChild()
      }
    })().finally(() => { taskkill = null })
    return taskkill
  }
  const tracked = trackNativeChatProcess(child, platform, detached, killWindowsTree)

  const pendingOutbound = new Map<string, PendingControlRequest>()
  const pendingInbound = new Map<string, AbortController>()
  const exitWaiters = new Set<() => void>()

  const notifyExitWaiters = () => {
    for (const resolve of exitWaiters) {
      resolve()
    }
    exitWaiters.clear()
  }

  const waitForProcessExit = (timeoutMs: number): Promise<void> => {
    if (exited) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined
      const done = () => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        exitWaiters.delete(done)
        resolve()
      }
      exitWaiters.add(done)
      timer = setTimeout(done, timeoutMs)
    })
  }

  const rejectAllPending = (reasonMessage: string) => {
    for (const [reqId, pending] of pendingOutbound.entries()) {
      clearTimeout(pending.timer)
      pendingOutbound.delete(reqId)
      pending.reject(new ClaudeControlRequestError(reasonMessage, 'PROCESS_EXITED'))
    }
    for (const [reqId, controller] of pendingInbound.entries()) {
      pendingInbound.delete(reqId)
      try {
        controller.abort(new Error(reasonMessage))
      } catch {
        // ignore
      }
    }
  }

  const appendStderr = (chunkText: string) => {
    const safe = redactClaudeDiagnosticString(chunkText, extraSecrets)
    const next = stderrTail + safe
    if (Buffer.byteLength(next, 'utf8') <= maxStderrBytes) {
      stderrTail = next
    } else {
      const buf = Buffer.from(next, 'utf8')
      stderrTail = buf.subarray(buf.length - maxStderrBytes).toString('utf8')
    }
    callbacks.onStderr?.(safe)
  }

  let spawnResolve!: () => void
  let spawnReject!: (error: Error) => void
  const spawnReady = new Promise<void>((resolve, reject) => {
    spawnResolve = resolve
    spawnReject = reject
  })

  if (typeof child.pid === 'number' && child.pid > 0) {
    spawnResolve()
  } else {
    child.once('spawn', () => spawnResolve())
  }

  child.on('error', (err) => {
    const code = err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : ''
    const mapped =
      code === 'ENOENT'
        ? new NativeChatAdapterError(
            'TOOL_NOT_INSTALLED',
            NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED,
            { cause: 'ENOENT' },
          )
        : new NativeChatAdapterError(
            'PROVIDER_UNAVAILABLE',
            NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
            { retryable: true, cause: code || 'child-process-error' },
          )
    spawnReject(mapped)
    rejectAllPending('Process errored before control response')
    exited = true
    notifyExitWaiters()
    callbacks.onError?.(mapped)
  })

  child.stdin?.on('error', () => {
    // Prevent uncaught EPIPE when child closes stdin unexpectedly while writing
  })

  const stdoutDecoder = new StringDecoder('utf8')
  let lineBuffer = ''
  let lineBufferBytes = 0
  let skippingOverflowLine = false

  const dispatchParsedFrame = (frame: Record<string, unknown>) => {
    const type = frame.type
    if (type === 'control_response') {
      const resp =
        frame.response && typeof frame.response === 'object' && !Array.isArray(frame.response)
          ? (frame.response as Record<string, unknown>)
          : null
      const reqId = typeof resp?.request_id === 'string' ? resp.request_id : ''
      const pending = reqId ? pendingOutbound.get(reqId) : undefined
      if (!pending || !resp) {
        return
      }
      clearTimeout(pending.timer)
      pendingOutbound.delete(reqId)
      if (resp.subtype === 'error') {
        const rawErr = typeof resp.error === 'string' ? resp.error : 'Control request rejected'
        const safeErr = redactClaudeDiagnosticString(rawErr, extraSecrets)
        const errorCode =
          typeof resp.error_code === 'string'
            ? resp.error_code
            : typeof resp.errorCode === 'string'
              ? resp.errorCode
              : undefined
        pending.reject(new ClaudeControlRequestError(safeErr, errorCode))
        return
      }
      const payload =
        resp.response && typeof resp.response === 'object' && !Array.isArray(resp.response)
          ? (resp.response as Record<string, unknown>)
          : {}
      pending.resolve(payload)
      return
    }

    if (type === 'control_request') {
      const reqId = typeof frame.request_id === 'string' ? frame.request_id : ''
      const requestBody =
        frame.request && typeof frame.request === 'object' && !Array.isArray(frame.request)
          ? (frame.request as ClaudeControlRequestPayload)
          : null
      if (!reqId || !requestBody || typeof requestBody.subtype !== 'string') {
        return
      }
      const abortController = new AbortController()
      pendingInbound.set(reqId, abortController)
      try {
        const maybePromise = callbacks.onInboundControlRequest?.({
          requestId: reqId,
          request: requestBody,
          signal: abortController.signal,
        })
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
          void Promise.resolve(maybePromise).catch((err) => {
            const safeMsg = redactClaudeDiagnosticString(
              err instanceof Error ? err.message : String(err),
              extraSecrets,
            )
            void sendControlResponseError(reqId, safeMsg)
          })
        }
      } catch (err) {
        const safeMsg = redactClaudeDiagnosticString(
          err instanceof Error ? err.message : String(err),
          extraSecrets,
        )
        void sendControlResponseError(reqId, safeMsg)
      }
      return
    }

    if (type === 'control_cancel_request') {
      const reqId = typeof frame.request_id === 'string' ? frame.request_id : ''
      if (!reqId) {
        return
      }
      const controller = pendingInbound.get(reqId)
      if (controller) {
        pendingInbound.delete(reqId)
        try {
          controller.abort(new Error('CONTROL_REQUEST_CANCELLED'))
        } catch {
          // ignore
        }
      }
      callbacks.onInboundControlCancel?.(reqId)
      return
    }

    callbacks.onFrame?.(frame)
  }

  const processCompleteLine = (rawLine: string) => {
    const trimmed = rawLine.endsWith('\r') ? rawLine.slice(0, -1).trim() : rawLine.trim()
    if (!trimmed) {
      return
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        dispatchParsedFrame(parsed as Record<string, unknown>)
      }
    } catch {
      // Ignore non-JSON preamble/noise lines safely
    }
  }

  const consumeStdoutText = (text: string) => {
    let cursor = 0
    while (cursor < text.length) {
      const nl = text.indexOf('\n', cursor)
      if (nl === -1) {
        const tail = text.slice(cursor)
        if (skippingOverflowLine) {
          break
        }
        const tailBytes = Buffer.byteLength(tail, 'utf8')
        if (lineBufferBytes + tailBytes > maxLineBytes) {
          const observedBytes = lineBufferBytes + tailBytes
          lineBuffer = ''
          lineBufferBytes = 0
          skippingOverflowLine = true
          callbacks.onLineOverflow?.(observedBytes)
          break
        }
        lineBuffer += tail
        lineBufferBytes += tailBytes
        break
      }

      const part = text.slice(cursor, nl)
      cursor = nl + 1
      if (skippingOverflowLine) {
        skippingOverflowLine = false
        lineBuffer = ''
        lineBufferBytes = 0
        continue
      }
      const partBytes = Buffer.byteLength(part, 'utf8')
      if (lineBufferBytes + partBytes > maxLineBytes) {
        const observedBytes = lineBufferBytes + partBytes
        lineBuffer = ''
        lineBufferBytes = 0
        callbacks.onLineOverflow?.(observedBytes)
        continue
      }
      const fullLine = lineBuffer + part
      lineBuffer = ''
      lineBufferBytes = 0
      processCompleteLine(fullLine)
    }
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    consumeStdoutText(stdoutDecoder.write(chunk))
  })

  const stderrDecoder = new StringDecoder('utf8')
  child.stderr?.on('data', (chunk: Buffer) => {
    appendStderr(stderrDecoder.write(chunk))
  })

  child.on('close', (exitCode, signal) => {
    const stdoutTrail = stdoutDecoder.end()
    if (stdoutTrail) {
      consumeStdoutText(stdoutTrail)
    }
    if (!skippingOverflowLine && lineBuffer.length > 0) {
      processCompleteLine(lineBuffer)
      lineBuffer = ''
      lineBufferBytes = 0
    }
    const stderrTrail = stderrDecoder.end()
    if (stderrTrail) {
      appendStderr(stderrTrail)
    }

    exited = true
    exitInfo = { exitCode, signal }
    rejectAllPending('Claude process exited')
    notifyExitWaiters()
    callbacks.onExit?.({
      exitCode,
      signal,
      unexpected: !closedRequested && !forceKilled,
    })
  })

  await spawnReady

  const writeJsonLine = async (payload: Record<string, unknown>): Promise<void> => {
    if (exited || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new ClaudeControlRequestError('Claude stdin is not writable', 'STDIN_CLOSED')
    }
    const line = `${JSON.stringify(payload)}\n`
    const ok = child.stdin.write(line, 'utf8')
    if (!ok) {
      await new Promise<void>((resolve) => {
        if (!child.stdin || child.stdin.destroyed) {
          resolve()
          return
        }
        const onDone = () => {
          child.stdin?.removeListener('drain', onDone)
          child.stdin?.removeListener('close', onDone)
          child.stdin?.removeListener('error', onDone)
          resolve()
        }
        child.stdin.once('drain', onDone)
        child.stdin.once('close', onDone)
        child.stdin.once('error', onDone)
      })
    }
  }

  const sendControlRequest = async <T = Record<string, unknown>>(
    subtype: string,
    payload?: Record<string, unknown>,
    timeoutMs = CLAUDE_DEFAULT_CONTROL_TIMEOUT_MS,
  ): Promise<T> => {
    if (exited) {
      throw new ClaudeControlRequestError('Claude process already exited', 'PROCESS_EXITED')
    }
    const reqId = `req_${++controlSeq}_${randomUUID().slice(0, 8)}`

    const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingOutbound.delete(reqId)
        reject(new ClaudeControlRequestError(`Control request timed out: ${subtype}`, 'TIMEOUT'))
      }, timeoutMs)
      pendingOutbound.set(reqId, {
        subtype,
        resolve,
        reject,
        timer,
      })
    })

    try {
      await writeJsonLine({
        type: 'control_request',
        request_id: reqId,
        request: {
          subtype,
          ...(payload ?? {}),
        },
      })
    } catch (err) {
      const pending = pendingOutbound.get(reqId)
      if (pending) {
        clearTimeout(pending.timer)
        pendingOutbound.delete(reqId)
      }
      throw err
    }

    return (await responsePromise) as T
  }

  const sendControlResponseSuccess = async (
    requestId: string,
    response: Record<string, unknown>,
  ): Promise<boolean> => {
    if (!pendingInbound.has(requestId) || exited) {
      return false
    }
    pendingInbound.delete(requestId)
    try {
      await writeJsonLine({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response,
        },
      })
      return true
    } catch {
      return false
    }
  }

  const sendControlResponseError = async (
    requestId: string,
    error: string,
    errorCode?: string,
  ): Promise<boolean> => {
    if (!pendingInbound.has(requestId) || exited) {
      return false
    }
    pendingInbound.delete(requestId)
    try {
      await writeJsonLine({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId,
          error,
          ...(errorCode ? { error_code: errorCode } : {}),
        },
      })
      return true
    } catch {
      return false
    }
  }

  const forceKill = async (): Promise<void> => {
    if (forceKillPromise) {
      return forceKillPromise
    }
    forceKilled = true
    closedRequested = true
    const run = (async () => {
      rejectAllPending('Claude process force killed')
      if (exited || !tracked.isAlive()) {
        return
      }
      const pid = child.pid
      if (platform === 'win32') {
        if (typeof pid === 'number' && pid > 0) {
          await killWindowsTree(pid)
        }
      } else {
        if (typeof pid === 'number' && pid > 0) {
          try {
            process.kill(-pid, 'SIGTERM')
          } catch {
            try {
              child.kill('SIGTERM')
            } catch {
              // ignore
            }
          }
          await waitForProcessExit(400)
          if (!exited && tracked.isAlive()) {
            try {
              process.kill(-pid, 'SIGKILL')
            } catch {
              try {
                child.kill('SIGKILL')
              } catch {
                // ignore
              }
            }
          }
        } else {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
      }
      await waitForProcessExit(forceKillTimeoutMs)
      if (!exited) {
        throw new Error('Claude process did not exit after forceKill')
      }
    })().finally(() => {
      if (!exited) {
        forceKillPromise = null
      }
    })
    forceKillPromise = run
    return run
  }

  const close = async (customTimeoutMs?: number): Promise<void> => {
    if (closePromise) {
      return closePromise
    }
    closedRequested = true
    const run = (async () => {
      rejectAllPending('Claude client closing')
      if (exited) {
        return
      }
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end()
        }
      } catch {
        // ignore stdin end failure
      }
      await waitForProcessExit(customTimeoutMs ?? gracefulExitTimeoutMs)
      if (!exited) {
        await forceKill()
      }
    })().finally(() => {
      if (!exited) {
        closePromise = null
      }
    })
    closePromise = run
    return run
  }

  return {
    pid: child.pid,
    isRunning() {
      return !exited && !closedRequested && exitInfo === null
    },
    isClosed() {
      return closedRequested || exited
    },
    hasExited() {
      return exited
    },
    getStderrTail() {
      return stderrTail
    },
    sendUserMessage: writeJsonLine,
    sendControlRequest,
    sendControlResponseSuccess,
    sendControlResponseError,
    initialize(timeoutMs, options) {
      return sendControlRequest('initialize', { ...options }, timeoutMs)
    },
    listModels(timeoutMs) {
      return sendControlRequest('list_models', undefined, timeoutMs)
    },
    getSettings(timeoutMs) {
      return sendControlRequest('get_settings', undefined, timeoutMs)
    },
    interrupt(timeoutMs) {
      return sendControlRequest('interrupt', undefined, timeoutMs)
    },
    applyFlagSettings(settings, timeoutMs) {
      return sendControlRequest('apply_flag_settings', { settings }, timeoutMs)
    },
    getContextUsage(detail = 'summary', timeoutMs) {
      return sendControlRequest('get_context_usage', { detail }, timeoutMs)
    },
    setPermissionMode(mode, timeoutMs) {
      return sendControlRequest('set_permission_mode', { mode }, timeoutMs)
    },
    setModel(model, timeoutMs) {
      return sendControlRequest('set_model', { model }, timeoutMs)
    },
    stopTask(taskId, timeoutMs) {
      return sendControlRequest('stop_task', { task_id: taskId }, timeoutMs)
    },
    close,
    forceKill,
  }
}
