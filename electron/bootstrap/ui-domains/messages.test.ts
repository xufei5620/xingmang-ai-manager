import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CustomerNotification } from '../../desktop-notifications'
import type { NativeChatService } from '../../native-chat/service'
import type { ChatDomainEvent } from '../../ui-bridge/core/chat-contract'
import { messagesDomain } from '../../ui-bridge/domains/messages'
import { createDomainFixture } from './domain-fixture.test-support'
import { createMessagesRuntime } from './messages'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, shell: {} }))

let directory = ''
beforeEach(() => { directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-messages-domain-')) })
afterEach(async () => { await fs.promises.rm(directory, { recursive: true, force: true }) })

function createChat() {
  const listeners = new Set<(event: ChatDomainEvent) => void>()
  const conversation = { conversationId: 'c1', title: '订单表格', hasPendingRequest: true, pendingRequestKind: 'permission', activeTurnId: 't1', updatedAt: '2026-12-27T01:00:00.000Z' }
  const chat = {
    listConversations: vi.fn(async () => ({ ok: true, data: { items: [conversation], nextCursor: null, hasMore: false } })),
    getActiveTurns: () => [{ conversationId: 'c1', origin: 'home' }],
    subscribe(listener: (event: ChatDomainEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return { chat: chat as unknown as NativeChatService, listeners }
}

describe('messages domain', () => {
  it('shows a conversation that waits for the customer and marks it as read', async () => {
    const { chat, listeners } = createChat()
    const fixture = createDomainFixture({ definition: messagesDomain, create: createMessagesRuntime, parts: { userDataDirectory: directory, nativeChat: chat } })
    expect(await fixture.call('getSnapshot')).toMatchObject({
      ok: true, data: { categories: ['waiting'], unreadCount: 1, items: [{ id: 'chat:c1:t1', title: '订单表格', target: { kind: 'conversation', conversationId: 'c1' } }] },
    })
    expect(await fixture.call('markRead', { id: 'chat:c1:t1' })).toMatchObject({ ok: true, data: { unreadCount: 0 } })
    fixture.host.dispose()
    expect(listeners.size).toBe(0)
  })

  it('refuses a missing or an extra field', async () => {
    const fixture = createDomainFixture({ definition: messagesDomain, create: createMessagesRuntime, parts: { userDataDirectory: directory } })
    for (const input of [{}, { id: 'a', extra: 1 }, { id: 'a\nb' }]) {
      expect(await fixture.call('markRead', input)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    for (const name of ['getSnapshot', 'markAllRead', 'takeRequested']) expect(await fixture.call(name, {})).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    fixture.host.dispose()
  })

  it('raises a notice for a finished answer while the customer is elsewhere, and opens that conversation on a click', async () => {
    const { chat, listeners } = createChat()
    const notices: CustomerNotification[] = []
    const fixture = createDomainFixture({
      definition: messagesDomain, create: createMessagesRuntime,
      parts: { userDataDirectory: directory, nativeChat: chat, notifyCustomer: (notice) => { notices.push(notice); return 'requested' } },
    })
    await fixture.call('getSnapshot')
    const finish = (turnId: string) => {
      for (const listener of listeners) listener({ type: 'turn-completed', sessionRevision: 1, conversationId: 'c1', turnId } as unknown as ChatDomainEvent)
    }
    fixture.windowState.focused = true
    finish('t1')
    expect(notices).toEqual([])
    fixture.windowState.focused = false
    finish('t2')
    expect(notices).toMatchObject([{ key: 'chat:t2', kind: 'task', title: 'AI 已完成' }])
    // Where it leads stays in the main process.
    expect(notices[0]).not.toHaveProperty('target')
    notices[0].onClick?.()
    expect(fixture.events()).toContainEqual(expect.objectContaining({ type: 'open-requested' }))
    expect(await fixture.call('takeRequested')).toEqual({ ok: true, data: { target: { kind: 'conversation', conversationId: 'c1' } } })

    finish('t3')
    fixture.beginSwitch()
    fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 3 })
    notices[1].onClick?.()
    expect(await fixture.call('takeRequested')).toEqual({ ok: true, data: { target: null } })
    fixture.host.dispose()
  })
})
