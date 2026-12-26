import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createStreamBuffers, flushStreamBuffers, redactFinishedText, redactStreamDelta, releaseStreamTails } from './events'
import { createFakeNativeChatAdapter } from './fake-adapter.test-support'
import { createNativeChatGuard } from './guard'
import { mapErrorToNativeChatError, type NativeChatAdapterEvent, type NativeChatGuardEvent } from './types'

const secret = 'sk-fixed-tail-credential'
const error = mapErrorToNativeChatError({ code: 'PROVIDER_RESPONSE_FAILED' })

async function runningTurn(requestId = 'first') {
  let turn = 0
  const adapter = createFakeNativeChatAdapter({
    // The turn stays open: only the events emitted by each test decide how it ends.
    async onSendMessage(input, { emit }) {
      turn += 1
      const turnId = `turn-${turn}`
      emit({ type: 'turn-started', nativeSessionId: input.nativeSessionId, turnId, requestId: input.requestId })
      return { requestId: input.requestId, nativeSessionId: input.nativeSessionId, turnId, accepted: true }
    },
  })
  const guard = createNativeChatGuard(adapter, { sensitiveValues: [secret] })
  const events: NativeChatGuardEvent[] = []
  guard.subscribe(event => events.push(event))
  const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/tail', permissionMode: 'ask' })
  if (!opened.ok) throw new Error('expected an open session')
  const { nativeSessionId } = opened.data
  async function send(id: string) {
    const sent = await guard.sendMessage({ nativeSessionId, requestId: id, text: 'hi', permissionMode: 'ask' })
    if (!sent.ok || !sent.data.accepted) throw new Error('expected an accepted turn')
    return sent.data.turnId
  }
  const turnId = await send(requestId)
  function say(delta: string, channel: 'text' | 'reasoning' = 'text', id = turnId) {
    adapter.emitEvent({ type: 'text-delta', nativeSessionId, turnId: id, channel, delta })
  }
  function shown(channel: 'text' | 'reasoning' = 'text') {
    return events.map(event => event.type === 'text-delta' && (event.channel ?? 'text') === channel ? event.delta : '').join('')
  }
  return { adapter, guard, events, nativeSessionId, turnId, send, say, shown }
}

const endings: Record<string, (turnId: string) => Partial<NativeChatAdapterEvent>> = {
  completed: turnId => ({ type: 'turn-completed', turnId }),
  failed: turnId => ({ type: 'turn-failed', turnId, error }),
  'failed without a turn id': () => ({ type: 'turn-failed', error }),
  disconnected: () => ({ type: 'disconnected', reason: 'gone' }),
}

describe('text the guard still holds when a turn ends', () => {
  for (const [name, ending] of Object.entries(endings)) {
    it(`releases a short tail before the final event when the turn is ${name}`, async () => {
      const { adapter, events, nativeSessionId, turnId, say, shown } = await runningTurn()
      say('thinking s', 'reasoning')
      say('answer sk')
      expect([shown('reasoning'), shown()]).toEqual(['thinking ', 'answer '])
      adapter.emitEvent({ ...ending(turnId), nativeSessionId } as NativeChatAdapterEvent)
      expect([shown('reasoning'), shown()]).toEqual(['thinking s', 'answer sk'])
      expect(events.at(-1)?.type).toBe(ending(turnId).type)
      say('late')
      expect(shown()).toBe('answer sk')
    })

    it(`masks a tail longer than eight characters when the turn is ${name}`, async () => {
      const { adapter, events, nativeSessionId, turnId, say, shown } = await runningTurn()
      say(`answer ${secret.slice(0, 9)}`)
      adapter.emitEvent({ ...ending(turnId), nativeSessionId } as NativeChatAdapterEvent)
      expect(shown()).toBe('answer [REDACTED]')
      expect(JSON.stringify(events)).not.toContain(secret.slice(0, 9))
    })
  }

  it('releases its own tail once on stop, then accepts nothing more, not even while stopping', async () => {
    const { adapter, guard, events, nativeSessionId, turnId, say, shown } = await runningTurn()
    const stopUpstream = adapter.stopTurn
    adapter.stopTurn = input => {
      say(' from the adapter, too late')
      return stopUpstream(input)
    }
    say('answer sk')
    const stopping = guard.stopTurn({ nativeSessionId, turnId })
    expect(shown()).toBe('answer sk')
    await stopping
    say(' much too late')
    adapter.emitEvent({ type: 'turn-completed', nativeSessionId, turnId, text: 'answer sk and more' })
    expect(shown()).toBe('answer sk')
    expect(events.some(event => event.type === 'turn-completed')).toBe(false)
  })

  it('masks a long tail on stop', async () => {
    const { guard, nativeSessionId, turnId, say, shown } = await runningTurn()
    say(`answer ${secret.slice(0, 12)}`)
    await guard.stopTurn({ nativeSessionId, turnId })
    expect(shown()).toBe('answer [REDACTED]')
  })

  it('stops upstream once when a subscriber stops again from inside the released tail', async () => {
    const { adapter, guard, nativeSessionId, turnId, say } = await runningTurn()
    guard.subscribe(event => {
      if (event.type === 'text-delta' && event.delta === 'sk') void guard.stopTurn({ nativeSessionId, turnId })
    })
    say('answer sk')
    await guard.stopTurn({ nativeSessionId, turnId })
    expect(adapter.getCalls().stopTurn).toHaveLength(1)
  })

  it('does not release the tail for a late ending of an earlier turn, nor carry it into the next one', async () => {
    const { adapter, guard, nativeSessionId, turnId, send, say, shown } = await runningTurn()
    say('one')
    await guard.stopTurn({ nativeSessionId, turnId })
    const second = await send('second')
    say(' two sk', 'text', second)
    say(' stale', 'text', turnId)
    adapter.emitEvent({ type: 'turn-failed', nativeSessionId, turnId, error })
    adapter.emitEvent({ type: 'turn-completed', nativeSessionId, turnId, text: 'one' })
    expect(shown()).toBe('one two ')
    adapter.emitEvent({ type: 'turn-completed', nativeSessionId, turnId: second })
    expect(shown()).toBe('one two sk')
    const third = await send('third')
    say(' three', 'text', third)
    expect(shown()).toBe('one two sk three')
  })

  it('drops the tail when the account changes', async () => {
    const { guard, say, shown } = await runningTurn()
    say('answer sk')
    await guard.accountSwitched()
    expect(shown()).toBe('answer ')
  })

  it('keeps the joined text equal to the final text for short and long tails', async () => {
    for (const length of [2, 8, 9, 20]) {
      const { adapter, events, nativeSessionId, turnId, say, shown } = await runningTurn()
      const text = `answer ${secret} then ${secret.slice(0, length)}`
      for (const char of text) say(char)
      adapter.emitEvent({ type: 'turn-completed', nativeSessionId, turnId, text })
      expect(events.at(-1)).toMatchObject({ type: 'turn-completed', text: shown() })
      expect(shown()).toBe(`answer [REDACTED] then ${length > 8 ? '[REDACTED]' : secret.slice(0, length)}`)
    }
  })
})

describe('redactFinishedText', () => {
  it('only touches the very end of the text', () => {
    expect(redactFinishedText('fixed-tail goes on', ['fixed-tail-credential'])).toBe('fixed-tail goes on')
    expect(redactFinishedText('goes on fixed-tail', ['fixed-tail-credential'])).toBe('goes on [REDACTED]')
    expect(redactFinishedText('plain answer', [secret])).toBe('plain answer')
    expect(redactFinishedText('', [secret])).toBe('')
  })
})

describe('text around a tool action', () => {
  it('hands over an ordinary last letter before the action, not after it', async () => {
    const { adapter, events, nativeSessionId, turnId, say } = await runningTurn()
    say('Let me look at the files')
    adapter.emitEvent({ type: 'action-started', nativeSessionId, turnId, actionId: 'a', actionType: 'command', title: 'ls' })
    say('Done')
    const order = events.map(event => event.type === 'text-delta' ? event.delta : event.type === 'action-started' ? '|' : '')
    expect(order.join('')).toBe('Let me look at the files|Done')
  })

  // Whatever the pieces and wherever an action falls between them, no more than the eight
  // characters that were already public may be seen of a secret, and ordinary text is never lost.
  it('never spells out a secret across actions with random inputs', () => {
    const known = 'fixed-tail-credential'
    fc.assert(fc.property(
      fc.array(fc.oneof(
        fc.constantFrom('f', 'fixed-', 'tail', '-credential', known, ' ok ', '好'),
        fc.constant(null),
      ), { maxLength: 24 }),
      (pieces) => {
        const buffers = createStreamBuffers()
        let shown = ''
        const collect = (event: NativeChatGuardEvent) => { if (event.type === 'text-delta') shown += event.delta }
        for (const piece of pieces) {
          if (piece === null) releaseStreamTails(buffers, 'n', 't', 'r', collect)
          else shown += redactStreamDelta(buffers, 'text', piece, [known])
        }
        flushStreamBuffers(buffers, 'n', 't', 'r', [known], collect)
        const raw = pieces.filter(piece => piece !== null).join('')
        expect(shown).not.toContain(known)
        expect(shown).not.toContain('fixed-tail-c')
        if (!raw.includes('fixed-tail')) expect(shown).toBe(raw)
      },
    ))
  })
})
