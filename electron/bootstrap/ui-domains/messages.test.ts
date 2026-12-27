import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
    for (const name of ['getSnapshot', 'markAllRead']) expect(await fixture.call(name, {})).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    fixture.host.dispose()
  })
})
