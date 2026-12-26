import { describe, expect, it } from 'vitest'
import {
  buildAnthropicLoopbackTurnGateRejectErrorBody,
  buildLoopbackTurnGateRejectErrorBody,
  createLoopbackTurnGate,
  LOOPBACK_TURN_GATE_REJECT_CODE,
  LOOPBACK_TURN_GATE_REJECT_HEADERS,
  LOOPBACK_TURN_GATE_REJECT_STATUS,
} from './loopback-turn-gate'

describe('createLoopbackTurnGate', () => {
  it('starts fail-closed and rejects acquire before any turn opens', () => {
    const gate = createLoopbackTurnGate()
    expect(gate.isOpen()).toBe(false)
    expect(gate.getActiveTurnKey()).toBeNull()
    expect(gate.getGeneration()).toBe(0)
    expect(gate.getBlockedCount()).toBe(0)

    const denied = gate.tryAcquire()
    expect(denied).toEqual({
      allowed: false,
      reason: 'no-active-turn',
      statusCode: LOOPBACK_TURN_GATE_REJECT_STATUS,
      code: LOOPBACK_TURN_GATE_REJECT_CODE,
    })
    expect(LOOPBACK_TURN_GATE_REJECT_STATUS).toBe(403)
    expect(LOOPBACK_TURN_GATE_REJECT_HEADERS['x-should-retry']).toBe('false')
    expect(gate.getBlockedCount()).toBe(1)
  })

  it('allows requests while a turn is open and aborts in-flight requests when closed', () => {
    const gate = createLoopbackTurnGate()
    const gen1 = gate.openTurn('turn-1')
    expect(gen1).toBe(1)
    expect(gate.isOpen()).toBe(true)
    expect(gate.getActiveTurnKey()).toBe('turn-1')

    const lease = gate.tryAcquire()
    expect(lease.allowed).toBe(true)
    if (!lease.allowed) return
    expect(lease.generation).toBe(1)
    expect(lease.turnKey).toBe('turn-1')
    expect(lease.signal.aborted).toBe(false)
    expect(gate.getInFlightCount()).toBe(1)

    // Mismatched expectedTurnKey must not close turn-1
    expect(gate.closeTurn('stale', 'turn-0')).toBe(false)
    expect(gate.isOpen()).toBe(true)
    expect(lease.signal.aborted).toBe(false)

    // Matching closeTurn aborts active lease and rejects subsequent requests
    expect(gate.closeTurn('turn-completed', 'turn-1')).toBe(true)
    expect(gate.isOpen()).toBe(false)
    expect(lease.signal.aborted).toBe(true)
    expect(gate.getInFlightCount()).toBe(0)
    lease.release()

    const afterClose = gate.tryAcquire()
    expect(afterClose.allowed).toBe(false)
    expect(gate.getBlockedCount()).toBe(1)
  })

  it('supersedes an earlier open turn cleanly and supports opening subsequent turns', () => {
    const gate = createLoopbackTurnGate()
    gate.openTurn('turn-1')
    const lease1 = gate.tryAcquire()
    expect(lease1.allowed).toBe(true)
    if (!lease1.allowed) return

    const gen2 = gate.openTurn('turn-2')
    expect(gen2).toBe(2)
    expect(lease1.signal.aborted).toBe(true)
    expect(gate.getActiveTurnKey()).toBe('turn-2')

    const lease2 = gate.tryAcquire()
    expect(lease2.allowed).toBe(true)
    if (!lease2.allowed) return
    expect(lease2.generation).toBe(2)
    expect(lease2.signal.aborted).toBe(false)
    lease2.release()
    expect(gate.getInFlightCount()).toBe(0)
  })

  it('stays permanently closed after dispose and formats standard JSON error payloads', () => {
    const gate = createLoopbackTurnGate()
    gate.openTurn('turn-1')
    const lease = gate.tryAcquire()
    expect(lease.allowed).toBe(true)
    if (!lease.allowed) return

    gate.dispose('shutdown')
    expect(gate.isOpen()).toBe(false)
    expect(lease.signal.aborted).toBe(true)
    expect(gate.tryAcquire()).toEqual({
      allowed: false,
      reason: 'disposed',
      statusCode: 403,
      code: LOOPBACK_TURN_GATE_REJECT_CODE,
    })
    expect(() => gate.openTurn('turn-2')).toThrow()

    const standard = JSON.parse(buildLoopbackTurnGateRejectErrorBody('blocked'))
    expect(standard.error.code).toBe(LOOPBACK_TURN_GATE_REJECT_CODE)
    expect(standard.error.message).toBe('blocked')

    const anthropic = JSON.parse(buildAnthropicLoopbackTurnGateRejectErrorBody('blocked'))
    expect(anthropic.type).toBe('error')
    expect(anthropic.error.type).toBe('permission_error')
    expect(anthropic.error.code).toBe(LOOPBACK_TURN_GATE_REJECT_CODE)
  })
})
