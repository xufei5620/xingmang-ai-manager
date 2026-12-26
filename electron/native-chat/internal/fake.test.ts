import { describe, expect, it } from 'vitest'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { take } from '../service-scope'
import { createFakeHostedChatPort } from './fake.test-support'
import type { HostedChatEvent } from './types'

const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 3 }

async function setup() {
  const fake = createFakeHostedChatPort({ origin: 'teamwork', lease })
  const events: HostedChatEvent[] = []
  fake.port.subscribe(event => events.push(event))
  const { conversationId } = take(await fake.port.open({ lease, providerId: 'codex', projectPath: '/tmp/x', permission: 'ask-every-write' }))
  const input = { lease, conversationId, clientRequestId: 'one', text: '整理', permission: 'ask-every-write' as const }
  return { fake, events, conversationId, input }
}

describe('fake hosted chat port', () => {
  it('runs a turn once per number and carries approvals, the reason of a denial and the answer', async () => {
    const { fake, events, conversationId, input } = await setup()
    const first = await fake.port.send(input)
    expect(first.outcome).toBe('accepted')
    expect(await fake.port.send(input)).toEqual(first)
    expect(await fake.port.send({ ...input, text: '别的' })).toMatchObject({ outcome: 'not-sent' })
    expect(await fake.port.send({ ...input, clientRequestId: 'two' })).toMatchObject({ error: { code: 'TURN_ALREADY_RUNNING' } })
    expect(fake.port.getActiveTurnCount()).toBe(1)
    const [turn] = fake.turns
    const decision = turn.askApproval({ writeTargets: [{ absolutePath: '/tmp/x/a.txt', change: 'create' }] })
    const pending = take(await fake.port.getPendingRequest({ lease, conversationId }))!
    take(await fake.port.respondApproval({ lease, conversationId, requestId: pending.requestId, decision: 'deny', reason: '写到副本里' }))
    expect(await decision).toEqual({ decision: 'deny', reason: '写到副本里' })
    turn.text('好了')
    turn.complete()
    expect(take(await fake.port.readLatestAnswer({ lease, conversationId }))).toMatchObject({ status: 'found', text: '好了' })
    expect(events.map(event => event.type)).toEqual(['turn-started', 'approval-opened', 'request-closed', 'text', 'completed'])
  })

  it('sends nothing for an account that is no longer signed in, even before anyone is told', async () => {
    const { fake, input } = await setup()
    fake.changeLease({ ...lease, userId: 8 })
    expect(await fake.port.send(input)).toMatchObject({ outcome: 'not-sent', error: { code: 'ACCOUNT_SWITCHED' } })
    expect(await fake.port.open({ lease, providerId: 'codex', projectPath: null, permission: 'ask' })).toMatchObject({ ok: false })
    expect(fake.turns).toHaveLength(0)
  })

  it('keeps an unclear number taken, frees one that never left, and only allows incomplete requests to be denied', async () => {
    const { fake, conversationId, input } = await setup()
    fake.failNextSend('unknown')
    expect(await fake.port.send(input)).toMatchObject({ outcome: 'unknown' })
    expect(await fake.port.send(input)).toMatchObject({ outcome: 'unknown' })
    fake.failNextSend('not-sent')
    expect(await fake.port.send({ ...input, clientRequestId: 'two' })).toMatchObject({ outcome: 'not-sent' })
    expect(await fake.port.send({ ...input, clientRequestId: 'two' })).toMatchObject({ outcome: 'accepted' })
    const decision = fake.turns[0].askApproval({ approval: { complete: false }, writeTargets: [{ absolutePath: '/tmp/x/a', change: 'modify' }] })
    const pending = take(await fake.port.getPendingRequest({ lease, conversationId }))!
    expect(await fake.port.respondApproval({ lease, conversationId, requestId: pending.requestId, decision: 'allow-once' })).toMatchObject({ ok: false })
    fake.loseTool()
    expect(take(await fake.port.stop({ lease, conversationId }))).toMatchObject({ toolClosed: false })
    expect(await decision).toBeNull()
  })
})
