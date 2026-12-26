export const LOOPBACK_TURN_GATE_REJECT_STATUS = 403
export const LOOPBACK_TURN_GATE_REJECT_CODE = 'TURN_NOT_ACTIVE'
export const LOOPBACK_TURN_GATE_REJECT_MESSAGE =
  '当前没有进行中的对话轮次，本机已拦截后台或过期请求'

export const LOOPBACK_TURN_GATE_REJECT_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-should-retry': 'false',
  connection: 'close',
}

export interface LoopbackTurnGateAcquireAllowed {
  readonly allowed: true
  readonly generation: number
  readonly turnKey: string
  readonly signal: AbortSignal
  release(): void
}

export interface LoopbackTurnGateAcquireDenied {
  readonly allowed: false
  readonly reason: 'no-active-turn' | 'disposed'
  readonly statusCode: typeof LOOPBACK_TURN_GATE_REJECT_STATUS
  readonly code: typeof LOOPBACK_TURN_GATE_REJECT_CODE
}

export type LoopbackTurnGateAcquireResult =
  | LoopbackTurnGateAcquireAllowed
  | LoopbackTurnGateAcquireDenied

export interface LoopbackTurnGate {
  isOpen(): boolean
  getActiveTurnKey(): string | null
  getGeneration(): number
  getInFlightCount(): number
  getBlockedCount(): number
  openTurn(turnKey: string): number
  closeTurn(reason?: string, expectedTurnKey?: string): boolean
  tryAcquire(): LoopbackTurnGateAcquireResult
  dispose(reason?: string): void
}

export function buildLoopbackTurnGateRejectErrorBody(
  message: string = LOOPBACK_TURN_GATE_REJECT_MESSAGE,
): string {
  return JSON.stringify({
    error: {
      message,
      type: 'permission_error',
      code: LOOPBACK_TURN_GATE_REJECT_CODE,
    },
  })
}

export function buildAnthropicLoopbackTurnGateRejectErrorBody(
  message: string = LOOPBACK_TURN_GATE_REJECT_MESSAGE,
): string {
  return JSON.stringify({
    type: 'error',
    error: {
      type: 'permission_error',
      code: LOOPBACK_TURN_GATE_REJECT_CODE,
      message,
    },
  })
}

/**
 * 本地回环网关的「单轮次活动门禁」。
 * 仅在客户主动发起的那一轮进行中放行转发；未开始、已完成、已停止或已失败后一律本机拒收，
 * 防止 CLI 后台任务、自动目标驱动等在界面无感知时继续向中转站发请求并产生扣费。
 */
export function createLoopbackTurnGate(): LoopbackTurnGate {
  let open = false
  let disposed = false
  let activeTurnKey: string | null = null
  let generation = 0
  let blockedCount = 0
  const inFlightControllers = new Set<AbortController>()

  function abortInFlight(reason: string): void {
    const controllers = [...inFlightControllers]
    inFlightControllers.clear()
    for (const controller of controllers) {
      if (!controller.signal.aborted) {
        controller.abort(new Error(`${LOOPBACK_TURN_GATE_REJECT_CODE}: ${reason}`))
      }
    }
  }

  return {
    isOpen() {
      return open && !disposed && activeTurnKey !== null
    },
    getActiveTurnKey() {
      return open && !disposed ? activeTurnKey : null
    },
    getGeneration() {
      return generation
    },
    getInFlightCount() {
      return inFlightControllers.size
    },
    getBlockedCount() {
      return blockedCount
    },
    openTurn(turnKey: string) {
      if (disposed) {
        throw new Error('LoopbackTurnGate has been disposed')
      }
      const normalized = turnKey.trim()
      if (!normalized) {
        throw new Error('turnKey must be a non-empty string')
      }
      if (open || activeTurnKey !== null || inFlightControllers.size > 0) {
        open = false
        activeTurnKey = null
        abortInFlight('superseded')
      }
      generation += 1
      activeTurnKey = normalized
      open = true
      return generation
    },
    closeTurn(reason = 'turn-closed', expectedTurnKey?: string) {
      if (expectedTurnKey !== undefined && activeTurnKey !== expectedTurnKey) {
        return false
      }
      const wasOpen = open || activeTurnKey !== null || inFlightControllers.size > 0
      open = false
      activeTurnKey = null
      abortInFlight(reason)
      return wasOpen
    },
    tryAcquire() {
      if (disposed) {
        blockedCount += 1
        return {
          allowed: false,
          reason: 'disposed',
          statusCode: LOOPBACK_TURN_GATE_REJECT_STATUS,
          code: LOOPBACK_TURN_GATE_REJECT_CODE,
        }
      }
      if (!open || activeTurnKey === null) {
        blockedCount += 1
        return {
          allowed: false,
          reason: 'no-active-turn',
          statusCode: LOOPBACK_TURN_GATE_REJECT_STATUS,
          code: LOOPBACK_TURN_GATE_REJECT_CODE,
        }
      }
      const controller = new AbortController()
      inFlightControllers.add(controller)
      const acquiredGeneration = generation
      const acquiredTurnKey = activeTurnKey
      let released = false
      return {
        allowed: true,
        generation: acquiredGeneration,
        turnKey: acquiredTurnKey,
        signal: controller.signal,
        release() {
          if (released) return
          released = true
          inFlightControllers.delete(controller)
        },
      }
    },
    dispose(reason = 'gateway-disposed') {
      disposed = true
      open = false
      activeTurnKey = null
      abortInFlight(reason)
    },
  }
}
