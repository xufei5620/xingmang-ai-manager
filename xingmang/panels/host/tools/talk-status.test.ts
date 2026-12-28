import { describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk, type ChatBridgeService, type ChatConversationStatus, type ChatStatusSnapshot } from '../../../core/index'
import { createFakeBridge, settle } from '../fake-bridge'
import { createTalkStatusStore } from './talk-status'

const answered = '2026-12-28T08:00:00.000Z'

function status(conversationId: string, change: Partial<ChatConversationStatus> = {}): ChatConversationStatus {
  return { conversationId, readSessionId: 'session-1', providerId: 'codex', nativeState: 'unknown', canOpenInNativeApp: false, readAt: null, answeredAt: null, unread: false, ...change }
}

function open(items: ReadonlyArray<ChatConversationStatus>, chat: Partial<ChatBridgeService> = {}) {
  const stored = new Map(items.map((item) => [item.conversationId, item]))
  const getConversationStatus = vi.fn<ChatBridgeService['getConversationStatus']>(async () => uiOk({ items: [...stored.values()], tools: [] }))
  const markConversationRead = vi.fn<ChatBridgeService['markConversationRead']>(async ({ conversationId }) => {
    change(status(conversationId, { readAt: answered, answeredAt: answered }))
    return uiOk({ marked: true })
  })
  const fake = createFakeBridge({ chat: { getConversationStatus, markConversationRead, ...chat } })
  const store = createTalkStatusStore(fake.bridge.chat)
  const stop = store.connect()
  function change(item: ChatConversationStatus) {
    stored.set(item.conversationId, item)
    fake.emit.chat({ type: 'conversation-status-changed', sessionRevision: 1, conversationId: item.conversationId })
  }
  const unread = () => [...store.getState().values()].filter((item) => item.unread).map(({ conversationId }) => conversationId)
  return { store, fake, stop, change, stored, unread, getConversationStatus, markConversationRead }
}

describe('what the main process knows about each conversation', () => {
  it('reads every tool at once and again when one of them changes or the same person signs in again', async () => {
    const { change, fake, getConversationStatus, stop, unread } = open([status('a', { unread: true, answeredAt: answered }), status('b')])
    await settle()
    expect(getConversationStatus.mock.calls).toEqual([[]])
    expect(unread()).toEqual(['a'])
    change(status('b', { unread: true, answeredAt: answered }))
    await settle()
    expect(unread()).toEqual(['a', 'b'])
    fake.emit.chat({ type: 'account-scope-reset', sessionRevision: 2, lease: { siteId: 'xm', userId: 7, sessionRevision: 2 } })
    await settle()
    expect(getConversationStatus).toHaveBeenCalledTimes(3)
    fake.emit.chat({ type: 'account-scope-reset', sessionRevision: 3, lease: null })
    stop()
    change(status('b'))
    await settle()
    expect(getConversationStatus).toHaveBeenCalledTimes(3)
  })

  it('never shows an answer read before the last change, and reads once more however many changes came meanwhile', async () => {
    const answers: Array<(snapshot: ChatStatusSnapshot) => void> = []
    const read = vi.fn<ChatBridgeService['getConversationStatus']>(() => new Promise((resolve) => { answers.push((snapshot) => resolve(uiOk(snapshot))) }))
    const { change, unread } = open([], { getConversationStatus: read })
    change(status('a'))
    change(status('a'))
    answers[0]({ items: [status('a', { unread: true })], tools: [] })
    await settle()
    expect(unread()).toEqual([])
    expect(read).toHaveBeenCalledTimes(2)
    answers[1]({ items: [status('b', { unread: true })], tools: [] })
    await settle()
    expect(unread()).toEqual(['b'])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('drops every mark it can no longer vouch for when a read fails, and brings them back with the next one', async () => {
    let reachable = true
    const items = [status('a', { unread: true, answeredAt: answered })]
    const { change, unread } = open([], { getConversationStatus: async () => reachable ? uiOk({ items, tools: [] }) : uiErr('CONVERSATION_RECORDS_UNREADABLE', '') })
    await settle()
    expect(unread()).toEqual(['a'])
    reachable = false
    change(status('a'))
    await settle()
    expect(unread()).toEqual([])
    reachable = true
    change(status('a'))
    await settle()
    expect(unread()).toEqual(['a'])
  })
})

describe('what counts as read', () => {
  it('hands back exactly the answer that was on screen', async () => {
    const { store, unread, markConversationRead } = open([status('a', { unread: true, answeredAt: answered })])
    await settle()
    await store.markRead('a')
    await settle()
    expect(markConversationRead.mock.calls).toEqual([[{ conversationId: 'a', readSessionId: 'session-1', answeredAt: answered }]])
    expect(unread()).toEqual([])
  })

  it('says nothing about a conversation that is read already, unknown, or not in the answer', async () => {
    const { store, markConversationRead } = open([status('read'), status('unknown', { unread: null })])
    await settle()
    for (const id of ['read', 'unknown', 'gone']) await store.markRead(id)
    expect(markConversationRead).not.toHaveBeenCalled()
  })

  it('looks again when a newer answer came in between, without asking for the same one over and over', async () => {
    const markConversationRead = vi.fn<ChatBridgeService['markConversationRead']>(async () => uiOk({ marked: false }))
    const { store, stored, getConversationStatus } = open([status('a', { unread: true, answeredAt: answered })], { markConversationRead })
    await settle()
    await store.markRead('a')
    await store.markRead('a')
    expect(markConversationRead).toHaveBeenCalledTimes(1)
    expect(getConversationStatus).toHaveBeenCalledTimes(2)
    const later = '2026-12-28T08:05:00.000Z'
    stored.set('a', status('a', { unread: true, answeredAt: later }))
    store.connect()
    await settle()
    await store.markRead('a')
    expect(markConversationRead).toHaveBeenLastCalledWith({ conversationId: 'a', readSessionId: 'session-1', answeredAt: later })
  })

  it('tries again the next time the answer is on screen when the main process could not note it', async () => {
    const markConversationRead = vi.fn<ChatBridgeService['markConversationRead']>()
      .mockResolvedValueOnce(uiErr('CONVERSATION_READ_FAILED', ''))
      .mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValue(uiOk({ marked: true }))
    const { store, unread } = open([status('a', { unread: true, answeredAt: answered })], { markConversationRead })
    await settle()
    await store.markRead('a')
    // 没记上，记号还亮着。
    expect(unread()).toEqual(['a'])
    await store.markRead('a')
    await store.markRead('a')
    await store.markRead('a')
    expect(markConversationRead).toHaveBeenCalledTimes(3)
  })
})
