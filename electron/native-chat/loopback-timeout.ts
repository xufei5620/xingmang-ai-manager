import { createAwakeDeadline, type AwakeDeadline } from '../awake-deadline'

export const DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS = 180_000
export const DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS = 180_000

export type LoopbackTimeoutPhase = 'connect' | 'idle'

export interface LoopbackRequestTimeoutOptions {
  readonly connectTimeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly parentSignal?: AbortSignal
  readonly onTimeout?: (phase: LoopbackTimeoutPhase) => void
}

export interface LoopbackRequestTimeoutController {
  readonly signal: AbortSignal
  onHeadersReceived(): void
  onChunk(): void
  isTimedOut(): boolean
  getTimedOutPhase(): LoopbackTimeoutPhase | null
  dispose(): void
}

function normalizeTimeoutMs(value: number | undefined, fallbackMs: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : fallbackMs
}

/**
 * 为本地回环网关请求提供「连接超时 + 分片空闲超时」双阶段控制，不设总响应时长封顶。
 * 收到分片或从睡眠中醒来，给上游一个完整的等待窗口。只等原来的请求，不另发。
 */
export function createLoopbackRequestTimeout(
  options: LoopbackRequestTimeoutOptions = {},
): LoopbackRequestTimeoutController {
  const connectTimeoutMs = normalizeTimeoutMs(options.connectTimeoutMs, DEFAULT_LOOPBACK_CONNECT_TIMEOUT_MS)
  const idleTimeoutMs = normalizeTimeoutMs(options.idleTimeoutMs, DEFAULT_LOOPBACK_IDLE_TIMEOUT_MS)
  const controller = new AbortController()

  let phase: LoopbackTimeoutPhase = 'connect'
  let timedOutPhase: LoopbackTimeoutPhase | null = null
  let timer: AwakeDeadline | null = null
  let disposed = false

  function clearActiveTimer(): void {
    timer?.stop()
    timer = null
  }

  function armTimer(targetPhase: LoopbackTimeoutPhase, delayMs: number): void {
    if (disposed || controller.signal.aborted) return
    clearActiveTimer()
    phase = targetPhase
    timer = createAwakeDeadline({ stallMs: delayMs }, () => {
      timer = null
      if (disposed || controller.signal.aborted) return
      timedOutPhase = targetPhase
      options.onTimeout?.(targetPhase)
      controller.abort(
        new Error(targetPhase === 'connect' ? 'Upstream connection timed out' : 'Upstream idle timed out'),
      )
    })
  }

  function handleParentAbort(): void {
    clearActiveTimer()
    if (!controller.signal.aborted) {
      controller.abort(options.parentSignal?.reason ?? new Error('Request aborted'))
    }
  }

  if (options.parentSignal) {
    if (options.parentSignal.aborted) {
      handleParentAbort()
    } else {
      options.parentSignal.addEventListener('abort', handleParentAbort, { once: true })
    }
  }

  armTimer('connect', connectTimeoutMs)

  return {
    signal: controller.signal,
    onHeadersReceived() {
      if (disposed || controller.signal.aborted) return
      if (phase === 'connect') {
        armTimer('idle', idleTimeoutMs)
      }
    },
    onChunk() {
      if (disposed || controller.signal.aborted) return
      // 从收到这一片开始计，避免把下次检查前的零头加到原有的空闲时限上。
      armTimer('idle', idleTimeoutMs)
    },
    isTimedOut() {
      return timedOutPhase !== null
    },
    getTimedOutPhase() {
      return timedOutPhase
    },
    dispose() {
      if (disposed) return
      disposed = true
      clearActiveTimer()
      if (options.parentSignal) {
        options.parentSignal.removeEventListener('abort', handleParentAbort)
      }
    },
  }
}
