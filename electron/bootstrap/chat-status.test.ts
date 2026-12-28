import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockUiBackend, type ChatDomainEvent, type UiResult } from '../../xingmang/core'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import type { IndexedConversation, ServiceProviderId } from '../native-chat/service-model'
import { failure } from '../native-chat/service-scope'
import { account, cleanUpServices, fixture as nativeFixture } from '../native-chat/service.test-support'
import { NativeChatAdapterError } from '../native-chat/types'
import { createChatReadStore } from './chat-read-store'
import { createChatStatus } from './chat-status'

const lease = { siteId: 'xm', userId: 7, sessionRevision: 3 } as const
const roots: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  await cleanUpServices()
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

function record(id: number, providerId: ServiceProviderId = 'codex'): IndexedConversation {
  const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, id)).toISOString()
  return {
    conversationId: 'chat-' + id, providerId, billingSourceKind: 'xingmang-account',
    title: 'Title ' + id, titleSource: 'customer', pinned: false, preview: 'summary ' + id,
    projectLabel: null, projectPath: '/private/' + id % 100, folderIdentity: null,
    projectFolder: { folderId: 'grant-' + id, isDefaultWorkspace: false, displayName: 'Project ' + id % 100 },
    modelId: null, permissionMode: null, interactionMode: null, reasoningEffort: null, fastMode: null,
    nativeSessionId: 'private-' + id, activeTurnId: null, lastStopReason: null, lastStopHasProgress: false, lastStopRequestSent: false,
    createdAt: updatedAt, updatedAt, receipts: [], retiredRequests: '', skillTurns: [],
  }
}

async function fixture(records: IndexedConversation[] = [record(1)]) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-chat-status-'))
  roots.push(directory)
  const index = createNativeChatIndexStore(directory)
  await index.update(lease, draft => { draft.conversations.push(...records) })
  const reads = createChatReadStore(directory)
  const listeners = new Set<(event: ChatDomainEvent) => void>()
  const service = {
    ...createMockUiBackend().chat,
    subscribe(listener: (event: ChatDomainEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    sendMessage: vi.fn(async () => ({ ok: false as const, error: failure('CONVERSATION_IN_USE') })),
  }
  const open = () => createChatStatus({ index, currentLease: () => lease, service, reads, platform: 'win32' })
  const host = open()
  return {
    open, host, index, reads, service, listeners,
    emit(event: ChatDomainEvent) { for (const listener of listeners) listener(event) },
    status: host.methods.getConversationStatus,
    mark: host.methods.markConversationRead,
  }
}

const message = {
  messageId: 'm1', turnId: 't1', role: 'assistant', content: 'private answer', createdAt: '2026-01-01T00:00:00.000Z', status: 'completed',
} as const
const turn = { conversationId: 'chat-1', sessionRevision: 3, turnId: 't1' }
const completed = { ...turn, type: 'turn-completed', message, contextUsage: { status: 'unknown', reason: 'provider-unreported' } } as const
const send = { conversationId: 'chat-1', clientRequestId: 'one', text: 'private question' }

function take<T>(result: UiResult<T, string>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

describe('conversation status in the main window', () => {
  it('follows a real service refusal and explicit retry without probing the tool or mistaking a receipt for a new turn', async () => {
    const f = nativeFixture()
    const host = createChatStatus({
      currentLease: () => account, service: f.chat, index: f.store, reads: createChatReadStore(f.root), platform: 'win32',
    })
    try {
      const id = await f.create()
      const read = async () => take(await host.methods.getConversationStatus()).items[0]
      const first = f.input(id, 'first')
      take(await host.methods.sendMessage(first))
      await f.idle()
      const answer = await read()
      expect(answer).toMatchObject({ unread: true, canOpenInNativeApp: false })
      take(await host.methods.markConversationRead({ conversationId: id, answeredAt: answer.answeredAt }))
      f.hasForwarded.mockReturnValue(false)
      f.beginTurn.mockImplementationOnce(async () => {
        f.operations.at(-1)!.setOpenError(new NativeChatAdapterError('CONVERSATION_IN_USE', 'busy'))
      })
      const retry = f.input(id, 'second')
      expect(await host.methods.sendMessage(retry)).toMatchObject({ error: { code: 'CONVERSATION_IN_USE' } })
      expect(await read()).toMatchObject({ nativeState: 'open', unread: false })
      take(await host.methods.sendMessage(first))
      expect((await read()).nativeState).toBe('open')
      expect(f.resumedIds).toHaveLength(2)
      expect(f.operations[1].getCalls().sendMessage).toHaveLength(0)
      take(await host.methods.sendMessage(retry))
      await f.idle()
      expect(await read()).toMatchObject({ nativeState: 'unknown', unread: true })
      expect(f.resumedIds).toHaveLength(3)
    } finally {
      host.close()
    }
  })

  it('uses one index read for 2,000 conversations, filters before returning, and ranks attention across all tools', async () => {
    const records = Array.from({ length: 2000 }, (_, i) => record(i))
    records[1].lastStopReason = 'network-disconnected'
    records[2] = { ...record(2, 'claude'), lastStopReason: 'user-stopped' }
    records[3] = { ...record(3, 'dsh'), lastStopReason: 'app-restarted' }
    const { status, index, emit, host } = await fixture(records)
    const read = vi.spyOn(index, 'read')
    emit({ ...turn, type: 'turn-started', conversationId: 'chat-1999', message: { ...message, role: 'user' } })
    const result = take(await status())
    expect(read).toHaveBeenCalledOnce()
    expect(result.items).toHaveLength(2000)
    expect(result.tools).toMatchObject([
      { providerId: 'codex', attention: { conversationId: 'chat-1', kind: 'unfinished' } },
      { providerId: 'claude', attention: null },
      { providerId: 'dsh', attention: { conversationId: 'chat-3', kind: 'unfinished' } },
    ])
    expect(JSON.stringify(result)).not.toMatch(/private|grant|summary|Title|projectPath|nativeSessionId/)
    emit({ type: 'interactive-request-opened', sessionRevision: 3, conversationId: 'chat-1999',
      request: { kind: 'plan', requestId: 'r1', conversationId: 'chat-1999', turnId: 't1', sessionRevision: 3, planMarkdown: 'plan', createdAt: message.createdAt } })
    const filtered = take(await status({ providerId: 'claude', query: 'SuMMary 2' }))
    expect(filtered.items.map(item => item.conversationId)).toEqual(['chat-2'])
    expect(filtered.tools[0].attention).toEqual({ conversationId: 'chat-1999', kind: 'pending' })
    expect(take(await status({ query: 'PROJECT 42' })).items).toHaveLength(20)
    host.close()
  })

  it('notifies only on evidence for this conversation and forgets stale occupancy', async () => {
    const { host, status, emit, listeners } = await fixture([record(1), record(2)])
    const events: ChatDomainEvent[] = []
    const unsubscribe = host.methods.subscribe(event => events.push(event))
    const first = async () => take(await status({ query: 'Title 1' })).items[0]
    expect(await first()).toMatchObject({ nativeState: 'unknown', canOpenInNativeApp: false })
    expect(await host.methods.sendMessage(send)).toMatchObject({ error: { code: 'CONVERSATION_IN_USE' } })
    expect(await first()).toMatchObject({ nativeState: 'open' })
    expect(take(await status({ query: 'Title 2' })).items[0].nativeState).toBe('unknown')
    expect(events).toContainEqual({ type: 'conversation-status-changed', sessionRevision: 3, conversationId: 'chat-1' })
    emit({ ...turn, type: 'turn-started', sessionRevision: 2, message: { ...message, role: 'user' } })
    expect((await first()).nativeState).toBe('open')
    emit({ ...turn, type: 'turn-started', message: { ...message, role: 'user' } })
    expect((await first()).nativeState).toBe('closed')
    expect(take(await status()).tools[0].attention?.kind).toBe('running')
    emit({ ...turn, type: 'turn-stopped', hasProgress: false, reason: 'user-stopped' })
    expect((await first()).nativeState).toBe('unknown')
    await host.methods.sendMessage(send)
    host.pause()
    host.settle()
    expect((await first()).nativeState).toBe('unknown')
    unsubscribe()
    host.close()
    expect(listeners.size).toBe(0)
  })

  it('remembers a completed answer across restarts without letting an old acknowledgement hide a newer one', async () => {
    const { status, mark, emit, host, open } = await fixture()
    emit(completed)
    const answer = take(await status()).items[0]
    expect(answer).toMatchObject({ unread: true, readAt: null })
    expect(answer.answeredAt).toBeTruthy()
    const shown = { conversationId: answer.conversationId, answeredAt: answer.answeredAt }
    expect(take(await mark(shown))).toEqual({ marked: true })
    expect(take(await status()).items[0].unread).toBe(false)
    emit({ ...completed, turnId: 't2', message: { ...message, turnId: 't2', messageId: 'm2' } })
    expect(take(await mark(shown))).toEqual({ marked: false })
    host.close()
    const reopened = open()
    expect(take(await reopened.methods.getConversationStatus()).items[0].unread).toBe(true)
    reopened.close()
  })

  it('drops a late conflict when the same login returns and expires the next conflict without probing Codex', async () => {
    const { status, host, service } = await fixture()
    const pending = host.methods.sendMessage(send)
    host.pause()
    host.settle()
    expect(await pending).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(take(await status()).items[0].nativeState).toBe('unknown')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const changed = vi.fn()
    const off = host.methods.subscribe(changed)
    await host.methods.sendMessage(send)
    expect(changed).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(30_000)
    expect(changed).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
    expect(take(await status()).items[0].nativeState).toBe('unknown')
    expect(service.sendMessage).toHaveBeenCalledTimes(2)
    off()
    host.close()
  })

  it('never replaces newer tool facts with an older catalog response or another account', async () => {
    const { status, host, service, emit } = await fixture()
    const seed = take(await service.listProviders())
    const newer = { ...seed, lease, providers: seed.providers.map(p => ({ ...p, availability: 'ready' as const })) }
    const older = { ...seed, lease, providers: seed.providers.map(p => ({ ...p, availability: 'not-installed' as const })) }
    const catalog = vi.spyOn(service, 'listProviders').mockResolvedValueOnce({ ok: true, data: older })
    const pending = host.methods.listProviders()
    emit({ type: 'providers-changed', sessionRevision: 3, snapshot: newer })
    await pending
    emit({ type: 'providers-changed', sessionRevision: 3, snapshot: { ...older, lease: { ...lease, userId: 9 } } })
    expect(take(await status()).tools.map(tool => tool.installed)).toEqual([true, true, true])
    expect(catalog).toHaveBeenCalledOnce()
    host.pause()
    host.settle()
    expect(take(await status()).tools.map(tool => tool.installed)).toEqual([null, null, null])
    host.close()
  })

  it('does not mark a reply read when recording its completion failed', async () => {
    const { status, mark, reads, emit, host } = await fixture()
    vi.spyOn(reads, 'appendAnswer').mockRejectedValueOnce(new Error('private'))
    emit(completed)
    expect(take(await status()).items[0].unread).toBeNull()
    expect(await mark({ conversationId: 'chat-1', answeredAt: null })).toMatchObject({ error: { code: 'CONVERSATION_READ_FAILED' } })
    emit({ ...completed, turnId: 't2', message: { ...message, turnId: 't2' } })
    expect(take(await status()).items[0].unread).toBe(true)
    host.close()
  })

  it('never invents read state or accepts missing, invalid or foreign IDs', async () => {
    const { status, mark, index, reads, host } = await fixture()
    const read = vi.spyOn(index, 'read')
    expect(await status({ query: 'x'.repeat(201) })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(await status({ providerId: 'other' })).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(await mark({ conversationId: '../other', answeredAt: null })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(await mark({ conversationId: 'chat-1', answeredAt: 'invalid' })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(read).not.toHaveBeenCalled()
    expect(await mark({ conversationId: 'chat-2', answeredAt: null })).toMatchObject({ error: { code: 'CONVERSATION_NOT_FOUND' } })
    vi.spyOn(reads, 'read').mockRejectedValueOnce(new Error('private'))
    expect(take(await status()).items[0]).toMatchObject({ readAt: null, answeredAt: null, unread: null })
    host.close()
  })

  it('limits preview search to the requested tool and acknowledges only the displayed answer', async () => {
    const { chat } = createMockUiBackend()
    for (const providerId of ['codex', 'claude']) {
      const { conversationId } = take(await chat.createConversation({ providerId }))
      take(await chat.updateConversation({ conversationId, title: 'Demo [1]' }))
    }
    const { items, tools } = take(await chat.getConversationStatus({ providerId: 'codex', query: 'dEMO [' }))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ providerId: 'codex', unread: false, answeredAt: null })
    expect(tools.map(tool => tool.providerId).sort()).toEqual(['claude', 'codex', 'dsh'])
    const { conversationId } = items[0]
    expect(take(await chat.markConversationRead({ conversationId, answeredAt: null }))).toEqual({ marked: true })
    expect(take(await chat.getConversationStatus({ query: 'Demo [' })).items).toHaveLength(2)
    expect(take(await chat.getConversationStatus({ providerId: 'codex', query: 'Demo [' })).items[0].readAt).toBeTruthy()
    expect(await createMockUiBackend({ scenario: 'unauthenticated' }).chat.getConversationStatus())
      .toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
  })
})
