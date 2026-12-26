import { describe, expect, it } from 'vitest'
import { createFakeHostedChatPort } from '../native-chat/internal/fake.test-support'
import { failure } from '../native-chat/service-scope'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { AutomationConversationEvent } from './conversation-port'
import { createHostedConversations } from './hosted-conversations'

const alice: UiAccountLease = { siteId: 'xm', userId: 1, sessionRevision: 1 }
const bob: UiAccountLease = { siteId: 'xm', userId: 2, sessionRevision: 2 }
const number = '00000000-0000-4000-8000-000000000001'

function createFixture() {
  const chats = createFakeHostedChatPort({ origin: 'automation', lease: alice })
  const paths = new Map([['shop', '/home/me/店里']])
  const port = createHostedConversations(chats.port, { pathOf: async (_owner, folderId) => paths.get(folderId) ?? null })
  const events: AutomationConversationEvent[] = []
  port.subscribe((event) => events.push(event))
  async function open(folderId: string | null = 'shop'): Promise<string> {
    const opened = await port.open({ lease: alice, title: '日报', providerId: 'codex', folderId })
    if (!opened.ok) throw new Error(opened.reason)
    return opened.conversationId
  }
  const send = (conversationId: string, lease = alice, folderId: string | null = 'shop') => (
    port.send({ lease, conversationId, folderId, clientRequestId: number, text: '做日报' })
  )
  return { chats, port, paths, events, open, send }
}

describe('hosted conversations for scheduled tasks', () => {
  it('asks before every write, and tells the customer only the folder name', async () => {
    const { chats, port, open, send } = createFixture()
    expect(await port.open({ lease: alice, title: '日报', providerId: 'codex', folderId: 'shop' })).toMatchObject({ ok: true, folderName: '店里' })
    expect(await port.open({ lease: alice, title: '日报', providerId: 'codex', folderId: null })).toMatchObject({ ok: true, folderName: '默认文件夹' })
    await send(await open())
    expect(chats.opened()[0]).toMatchObject({ projectPath: '/home/me/店里', permission: 'ask-every-write' })
    expect(chats.turns[0].input.permission).toBe('ask-every-write')
  })

  it('reports what the AI does, waits for and finally says', async () => {
    const { chats, port, events, open, send } = createFixture()
    const conversationId = await open()
    expect(await send(conversationId)).toEqual({ outcome: 'accepted' })
    const turn = chats.turns[0]
    turn.text('开始')
    const answer = turn.askApproval()
    const waiting = events.at(-1)
    if (waiting?.type !== 'waiting') throw new Error('not waiting')
    expect(waiting).toMatchObject({ kind: 'confirmation', canRemember: false })
    expect(await port.decline({ lease: alice, conversationId, requestId: waiting.requestId })).toBe(true)
    expect(await answer).toMatchObject({ decision: 'deny' })
    expect(await port.decline({ lease: alice, conversationId, requestId: waiting.requestId })).toBe(false)
    void turn.ask([])
    expect(events.at(-1)).toMatchObject({ type: 'waiting', kind: 'answer', canRemember: true })
    turn.complete('做好了')
    expect(events.map(({ type }) => type)).toEqual([
      'turn-started', 'progress', 'waiting', 'resolved', 'waiting', 'resolved', 'completed',
    ])
    expect(events.at(-1)).toEqual({ conversationId, type: 'completed', text: '做好了' })
  })

  it('refuses every call once the sign-in has changed', async () => {
    const { chats, port, open, send } = createFixture()
    const conversationId = await open()
    chats.changeLease(bob)
    expect(await port.open({ lease: alice, title: '日报', providerId: 'codex', folderId: null })).toEqual({ ok: false, reason: 'account-switched' })
    expect(await send(conversationId)).toEqual({ outcome: 'not-sent', reason: 'account-switched' })
    expect(await port.listAiOptions(alice)).toEqual([])
    await port.stop({ lease: alice, conversationId })
    expect(chats.turns).toHaveLength(0)
    expect(chats.opened()).toHaveLength(1)
  })

  it('picks a conversation up again after a restart, in its own folder', async () => {
    const { chats, paths, open, send } = createFixture()
    const conversationId = await open()
    chats.restart()
    const later = createHostedConversations(chats.port, { pathOf: async (_owner, folderId) => paths.get(folderId) ?? null })
    const again = { lease: alice, conversationId, clientRequestId: number, text: '继续' }
    expect(await later.send({ ...again, folderId: 'gone' })).toEqual({ outcome: 'not-sent', reason: 'folder-unavailable' })
    expect(await later.send({ ...again, folderId: 'shop' })).toEqual({ outcome: 'accepted' })
    expect(await send('missing')).toMatchObject({ outcome: 'not-sent' })
    expect(chats.turns).toHaveLength(1)
  })

  it('never claims a stop that could not be confirmed', async () => {
    const { chats, port, open, send } = createFixture()
    const conversationId = await open()
    await send(conversationId)
    await port.stop({ lease: alice, conversationId })
    chats.loseTool()
    await expect(port.stop({ lease: alice, conversationId })).rejects.toThrow('没有确认停下')
  })

  it('keeps an unclear send unclear, and names why others failed', async () => {
    const { chats, events, open, send } = createFixture()
    chats.failNextSend('unknown')
    expect(await send(await open())).toEqual({ outcome: 'unknown' })
    chats.failNextSend('not-sent')
    expect(await send(await open())).toEqual({ outcome: 'not-sent', reason: 'network' })
    await send(await open())
    chats.turns[0].fail(failure('INSUFFICIENT_BALANCE'))
    expect(events.at(-1)).toMatchObject({ type: 'failed', reason: 'insufficient-balance' })
  })
})
