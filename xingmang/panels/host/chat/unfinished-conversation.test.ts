import { describe, expect, it, vi } from 'vitest'
import { uiOk } from '../../../core'
import { createFakeBridge, createFakeConversation, createFakeMessage, settle } from '../fake-bridge'
import { createUnfinishedConversation } from './unfinished-conversation'

function fixture(owner = 'xm:7') {
  const conversation = createFakeConversation('previous')
  let resolve!: () => void
  const wait = new Promise<void>(done => { resolve = done })
  const updateConversation = vi.fn(async () => uiOk(conversation))
  const fake = createFakeBridge({ chat: {
    listConversations: async () => {
      await wait
      return uiOk({ items: [conversation], nextCursor: null, hasMore: false, unfinishedTurnId: 'last' })
    },
    updateConversation,
  } })
  const notify = vi.fn()
  const hint = createUnfinishedConversation(fake.bridge.chat, owner, 2, notify)
  const off = hint.connect()
  const start = (sessionRevision: number) => fake.emit.chat({
    type: 'turn-started', sessionRevision, conversationId: 'new', turnId: 'next',
    message: createFakeMessage('m', 'next', 'user', '另一句话'),
  })
  return { hint, notify, off, fake, start, updateConversation, finish: async () => { resolve(); await settle() } }
}

describe('unfinished conversation on Home', () => {
  it('waits for the chat account to settle when the initial read overtakes sign-in', async () => {
    const conversation = createFakeConversation('previous')
    const listConversations = vi.fn(async () => uiOk({ items: [conversation], nextCursor: null, hasMore: false, unfinishedTurnId: 'turn' }))
    listConversations.mockRejectedValueOnce(new Error('not ready'))
    const fake = createFakeBridge({ chat: { listConversations } })
    const hint = createUnfinishedConversation(fake.bridge.chat, 'xm:7', 2, vi.fn())
    const off = hint.connect()
    await settle()
    expect(hint.getState()).toBeUndefined()
    fake.emit.chat({ type: 'account-scope-reset', sessionRevision: 2, lease: { siteId: 'xm', userId: 7, sessionRevision: 2 } })
    await settle()
    expect(hint.getState()?.conversationId).toBe('previous')
    off?.()
  })

  it.each(['xm:8', 'api:7'])('ignores the same conversation id under a different owner %s', async owner => {
    const f = fixture(owner)
    await f.finish()
    expect(f.hint.getState()).toBeUndefined()
    expect(f.updateConversation).not.toHaveBeenCalled()
    f.off?.()
  })

  it.each(['opened', 'sent'])('does not restore a slow hint after the customer has already %s', async action => {
    const f = fixture()
    if (action === 'opened') f.hint.opened('previous')
    else f.start(2)
    await f.finish()
    expect(f.hint.getState()).toBeUndefined()
    expect(f.updateConversation).toHaveBeenCalledExactlyOnceWith({ conversationId: 'previous', dismissUnfinishedTurnId: 'last' })
    f.off?.()
  })

  it('keeps a renamed hint across other visits and stale events and dismisses a double click once', async () => {
    const f = fixture()
    f.hint.opened('other')
    await f.finish()
    f.start(1)
    f.fake.emit.chat({ type: 'conversation-updated', sessionRevision: 2, conversation: createFakeConversation('previous', { title: '改过的标题' }) })
    const current = f.hint.getState()
    expect(current?.title).toBe('改过的标题')
    f.updateConversation.mockRejectedValueOnce(new Error('disk'))
    current?.dismiss()
    current?.dismiss()
    await settle()
    expect(f.hint.getState()).toBeUndefined()
    expect(f.updateConversation).toHaveBeenCalledOnce()
    expect(f.notify).toHaveBeenCalledOnce()
    f.off?.()
  })

  it('drops a late list on sign out and forgets a deleted conversation', async () => {
    const first = fixture()
    first.off?.()
    await first.finish()
    expect(first.fake.listenerCount()).toBe(0)
    expect(first.hint.getState()).toBeUndefined()
    const next = fixture()
    await next.finish()
    expect(next.hint.getState()?.conversationId).toBe('previous')
    next.fake.emit.chat({ type: 'conversation-removed', sessionRevision: 2, conversationId: 'previous' })
    expect(next.hint.getState()).toBeUndefined()
    expect(next.updateConversation).not.toHaveBeenCalled()
    next.off?.()
  })
})
