import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockUiBackend, type ChatDomainEvent, type UiResult } from '../../xingmang/core'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import type { IndexedConversation, ServiceProviderId } from '../native-chat/service-model'
import { failure } from '../native-chat/service-scope'
import { account, cleanUpServices, fixture as nativeFixture } from '../native-chat/service.test-support'
import { mapErrorToNativeChatError, NativeChatAdapterError } from '../native-chat/types'
import type { UiAccountLease } from '../ui-bridge/core/common'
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

async function fixture(records: IndexedConversation[] = [record(1)], currentLease: () => UiAccountLease = () => lease) {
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
  const onCatalog = vi.fn()
  const open = () => createChatStatus({ index, currentLease, service, reads, platform: 'win32', onCatalog })
  const host = open()
  return {
    open, host, index, reads, service, listeners, onCatalog,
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
  it('finishes dismissing the previous turn if the same account immediately quits', async () => {
    const f = nativeFixture({ defaultScript: { requireApproval: {
      approvalId: 'approval', toolName: 'bash', summary: '查看状态',
      arguments: { command: 'git status' }, allowedDecisions: ['allow-once', 'deny'],
    } } })
    const open = (service: typeof f.chat) => createChatStatus({
      service, index: f.store, currentLease: () => account, reads: createChatReadStore(f.root), platform: 'win32', dataDirectory: f.root,
    })
    const id = await f.create()
    const first = open(f.chat)
    const turn = take(await f.send(id))
    if (!turn.accepted) throw new Error('expected a live reply')
    const save = first.rememberForQuit()
    first.pause()
    await Promise.all([save, f.chat.quiesce()])
    first.close()
    const next = open(f.build())
    const input = { unfinishedOnly: true } as const
    expect(take(await next.methods.listConversations(input)).unfinishedTurnId).toBe(turn.turnId)
    const closing = next.methods.updateConversation({ conversationId: id, dismissUnfinishedTurnId: turn.turnId })
    next.pause()
    await next.drain()
    next.close()
    expect(await closing).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    const again = open(f.build())
    expect(take(await again.methods.listConversations(input)).items).toEqual([])
    again.close()
  })

  it('does not treat an old session without a preview or a bare completion as read evidence', async () => {
    const { status, emit, host } = await fixture([{ ...record(1), preview: null }])
    expect(take(await status()).items[0].unread).toBeNull()
    emit({ ...completed, message: { ...message, content: '  ' } })
    expect(take(await status()).items[0]).toMatchObject({ answeredAt: null, unread: null })
    emit({ ...completed, message: { ...message, content: '', attachments: [
      { attachmentId: 'file-1', name: 'answer.txt', sizeBytes: 12, kind: 'text' },
    ] } })
    expect(take(await status()).items[0].unread).toBe(true)
    host.close()
  })

  it('only counts files from the completed turn and never counts its notification twice', async () => {
    const { status, mark, emit, host } = await fixture()
    const empty = { ...completed, message: { ...message, content: '' } }
    const changes = {
      turnId: 'other', complete: true, totalCount: 1,
      items: [{ changeId: 'change-1', relativePath: 'output.txt', kind: 'added', isText: true, diffAvailable: true, outsideProjectFolder: false }],
    } as const
    emit({ ...empty, fileChanges: changes })
    expect(take(await status()).items[0].answeredAt).toBeNull()
    const answer = { ...empty, fileChanges: { ...changes, turnId: turn.turnId } }
    emit(answer)
    const { conversationId, answeredAt, readSessionId, unread } = take(await status()).items[0]
    expect(unread).toBe(true)
    expect(take(await mark({ conversationId, answeredAt, readSessionId })).marked).toBe(true)
    emit(answer)
    expect(take(await status()).items[0]).toMatchObject({ answeredAt, unread: false })
    host.close()
  })

  it('rejects a receipt from an earlier login even when the identity and clock are unchanged', async () => {
    const { status, mark, emit, host } = await fixture()
    emit(completed)
    const { conversationId, answeredAt, readSessionId } = take(await status()).items[0]
    host.pause()
    host.settle()
    expect(await mark({ conversationId, answeredAt, readSessionId })).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    const fresh = take(await status()).items[0]
    expect(fresh.readSessionId).not.toBe(readSessionId)
    expect(fresh.unread).toBe(true)
    expect(take(await mark({ conversationId, answeredAt, readSessionId: fresh.readSessionId }))).toEqual({ marked: true })
    host.close()
  })

  it('does not apply old acknowledgements or pending writes to another site or person with the same identifiers', async () => {
    let current: UiAccountLease = lease
    const { index, status, mark, emit, reads, host } = await fixture([record(1)], () => current)
    emit(completed)
    const { readSessionId, answeredAt, conversationId } = take(await status()).items[0]
    if (!answeredAt) throw new Error('Missing answer')
    const original = await reads.read(lease)
    for (const next of [{ ...lease, siteId: 'api' } as const, { ...lease, userId: 8 }]) {
      host.pause()
      emit({ ...completed, turnId: 'late', message: { ...message, turnId: 'late' } })
      current = next
      host.settle()
      await host.drain()
      expect(await reads.read(lease)).toEqual(original)
      expect(await reads.read(next)).toEqual(new Map())
      await index.update(next, draft => { draft.conversations.push(record(1)) })
      await reads.appendAnswer(next, conversationId, answeredAt, () => {}, 't1')
      expect(await mark({ readSessionId, conversationId, answeredAt })).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
      expect(take(await status()).items[0]).toMatchObject({ answeredAt, unread: true })
      current = lease
      host.settle()
    }
    host.close()
  })

  it.each([
    { kind: 'an answer', first: '已完成第一步。', channel: 'text', unread: true },
    { kind: 'whitespace', first: ' \n', channel: 'text', unread: false },
    { kind: 'reasoning', first: '正在思考', channel: 'reasoning', unread: false },
  ] as const)('checks the entire turn when $kind precedes a trailing newline', async ({ first, channel, unread }) => {
    const f = nativeFixture({
      onSendMessage({ nativeSessionId, requestId }, { emit }) {
        const ids = { nativeSessionId, requestId, turnId: 'split-answer' }
        emit({ ...ids, type: 'turn-started' })
        emit({ ...ids, type: 'text-delta', channel, delta: first })
        emit({ ...ids, type: 'message-ended' })
        emit({ ...ids, type: 'text-delta', delta: '\n' })
        emit({ ...ids, type: 'turn-completed' })
        return { ...ids, accepted: true }
      },
    })
    const open = () => createChatStatus({
      currentLease: () => account, service: f.chat, index: f.store, reads: createChatReadStore(f.root), platform: 'win32',
    })
    const host = open()
    const id = await f.create()
    take(await f.send(id))
    await f.idle()
    await host.drain()
    expect(f.events.find(event => event.type === 'turn-completed')?.message.content).toBe('\n')
    const item = take(await host.methods.getConversationStatus()).items[0]
    host.close()
    const reopened = open()
    const restored = take(await reopened.methods.getConversationStatus()).items[0]
    reopened.close()
    for (const status of [item, restored]) {
      expect(status.unread === true).toBe(unread)
      expect(status.answeredAt !== null).toBe(unread)
    }
    expect(f.beginTurn).toHaveBeenCalledOnce()
  })

  it('only credits text from the matching conversation, turn and login, including while draining', async () => {
    const { host, emit, reads } = await fixture()
    const text = { ...turn, type: 'message-delta', messageId: 'early', delta: '正文' } as const
    const end = { ...completed, message: { ...message, content: '\n' } }
    emit({ ...text, conversationId: 'other' })
    emit({ ...text, turnId: 'previous' })
    emit({ ...text, sessionRevision: 2 })
    emit(end)
    await host.drain()
    expect(await reads.read(lease)).toEqual(new Map())
    emit(text)
    host.pause()
    host.settle()
    emit(end)
    await host.drain()
    expect(await reads.read(lease)).toEqual(new Map())
    host.pause()
    emit(text)
    emit(end)
    await host.drain()
    expect((await reads.read(lease)).get(turn.conversationId)?.turnId).toBe(turn.turnId)
    host.close()
  })

  it.each(['codex', 'claude', 'dsh'] as const)('does not announce an empty %s completion', async provider => {
    const f = nativeFixture({ defaultScript: { deltas: [], completionText: '' } })
    const host = createChatStatus({
      currentLease: () => account, service: f.chat, index: f.store, reads: createChatReadStore(f.root), platform: 'win32',
    })
    const id = await f.create(provider)
    take(await f.send(id))
    await f.idle()
    const item = take(await host.methods.getConversationStatus()).items[0]
    expect(item.answeredAt).toBeNull()
    expect(item.unread).not.toBe(true)
    host.close()
  })

  it.each(['codex', 'claude', 'dsh'] as const)('keeps confirmed %s failures with no stop reason after a restart', async provider => {
    const f = nativeFixture({ scriptsByRequestId: {
      first: { turnId: 'one', deltas: [], emitTurnFailed: mapErrorToNativeChatError({ code: 'SUBSCRIPTION_LIMIT' }) },
      second: { turnId: 'two', deltas: [], emitTurnFailed: mapErrorToNativeChatError({ statusCode: 402 }) },
    } })
    for (const request of ['first', 'second']) {
      const id = await f.create(provider)
      take(await f.send(id, request))
      await f.idle()
      const service = f.build()
      const summary = take(await service.listConversations()).items.find(item => item.conversationId === id)
      expect(summary).toMatchObject({ runState: 'failed', lastStopReason: null })
      const host = createChatStatus({
        currentLease: () => account, service, index: f.store, reads: createChatReadStore(f.root), platform: 'win32',
      })
      const status = take(await host.methods.getConversationStatus())
      expect(status.tools.find(tool => tool.providerId === provider)?.attention).toEqual({ conversationId: id, kind: 'unfinished' })
      host.close()
    }
  })

  it.each(['codex', 'claude', 'dsh'] as const)('clears a stale %s disconnect after reading a completed history and pinning it', async provider => {
    const f = nativeFixture({ defaultScript: { deltas: [], emitTurnFailed: mapErrorToNativeChatError({ code: 'NETWORK_ERROR' }) } },
      { now: () => '2025-12-31T23:59:59.000Z' })
    const id = await f.create(provider)
    take(await f.send(id))
    await f.idle()
    const service = f.build({ history: async () => ({ ok: true, data: {
      messages: [{ ...message, turnId: 'next' }], hasEarlier: false, nextBeforeMessageId: null,
      incomplete: false, title: null, modelId: null, updatedAt: null,
    } }) })
    const host = createChatStatus({
      currentLease: () => account, service, index: f.store, reads: createChatReadStore(f.root), platform: 'win32',
    })
    const attention = async () => take(await host.methods.getConversationStatus()).tools.find(tool => tool.providerId === provider)?.attention
    expect(await attention()).toEqual({ conversationId: id, kind: 'unfinished' })
    expect(take(await host.methods.getConversation({ conversationId: id }))).toMatchObject({ runState: 'idle', lastStopReason: null })
    expect(await attention()).toBeNull()
    take(await service.updateConversation({ conversationId: id, pinned: true }))
    expect(await attention()).toBeNull()
    host.pause()
    await service.quiesce()
    await host.drain()
    host.settle()
    await service.accountSwitched()
    expect(take(await host.methods.listConversations()).items[0]).toMatchObject({
      conversationId: id, pinned: true, runState: 'idle', lastStopReason: null,
    })
    expect(await attention()).toBeNull()
    host.close()
  })

  it('does not let history from a different login hide an interruption with the same conversation id', async () => {
    const f = nativeFixture()
    const id = await f.create()
    let current = account
    const host = createChatStatus({
      currentLease: () => current, service: f.chat, index: f.store, reads: createChatReadStore(f.root), platform: 'win32',
    })
    // The status service is released before the chat service finishes switching.
    for (const next of [{ ...account, siteId: 'api' } as const, { ...account, userId: 8 }, { ...account, sessionRevision: 7 }]) {
      host.pause()
      current = next
      await f.store.update(next, draft => {
        draft.conversations = [{ ...record(1), conversationId: id, lastStopReason: 'network-disconnected' }]
      })
      host.settle()
      expect(take(await host.methods.getConversationStatus()).tools[0].attention).toEqual({ conversationId: id, kind: 'unfinished' })
    }
    host.close()
  })

  it.each(['before', 'during', 'failed write'])('never reuses a read time after a second answer (%s)', async when => {
    const f = nativeFixture({ scriptsByRequestId: {
      first: { deltas: ['answer one'] }, second: { deltas: ['answer two'] },
    } })
    const reads = createChatReadStore(f.root)
    const open = () => createChatStatus({ currentLease: () => account, service: f.chat, index: f.store, reads, platform: 'win32' })
    const host = open()
    const conversationId = await f.create()
    take(await f.send(conversationId))
    await f.idle()
    const { answeredAt, readSessionId } = take(await host.methods.getConversationStatus()).items[0]
    const old = { conversationId, answeredAt, readSessionId }
    expect(take(await host.methods.markConversationRead(old))).toEqual({ marked: true })
    f.chat.subscribe(event => {
      if ((when === 'before' && event.type === 'turn-started') || (when === 'during' && event.type === 'turn-completed')) host.pause()
    })
    if (when === 'failed write') vi.spyOn(reads, 'appendAnswer').mockRejectedValueOnce(new Error('not writable'))
    take(await f.send(conversationId, 'second'))
    await f.idle()
    expect((await f.store.read(account)).conversations[0].preview).toBe('answer two')
    await host.drain()
    host.close()
    const reopened = open()
    const latest = take(await reopened.methods.getConversationStatus()).items[0]
    expect(latest.unread).toBe(when === 'failed write' ? null : true)
    expect(latest.answeredAt).not.toBe(answeredAt)
    expect(take(await reopened.methods.markConversationRead({ conversationId, answeredAt, readSessionId: latest.readSessionId })))
      .toEqual({ marked: false })
    if (when === 'failed write') {
      expect(take(await reopened.methods.markConversationRead({ conversationId, answeredAt: null, readSessionId: latest.readSessionId })))
        .toEqual({ marked: false })
    }
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
    reopened.close()
  })

  it('distinguishes a live preparation from an abandoned reservation before the first delta', async () => {
    const f = nativeFixture()
    const id = await f.create()
    let resume!: () => void
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const preparing = new Promise<void>(resolve => { resume = resolve })
    f.beginTurn.mockImplementationOnce(() => { started(); return preparing })
    const open = (service: typeof f.chat) => createChatStatus({
      currentLease: () => account, service, index: f.store, reads: createChatReadStore(f.root), platform: 'win32',
    })
    const host = open(f.chat)
    const pending = host.methods.sendMessage(f.input(id))
    try {
      await Promise.race([entered, pending])
      expect(f.beginTurn).toHaveBeenCalledOnce()
      expect(f.operations[0].getCalls().sendMessage).toHaveLength(0)
      expect((await f.store.read(account)).conversations[0].activeTurnId).toBeTruthy()
      expect(take(await host.methods.getConversationStatus()).tools[0].attention).toBeNull()
      const cold = open(f.build())
      expect(take(await cold.methods.getConversationStatus()).tools[0].attention).toEqual({ conversationId: id, kind: 'unfinished' })
      cold.close()
    } finally {
      resume()
      take(await pending)
      await f.idle()
      await host.drain()
      host.close()
    }
  })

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
      take(await host.methods.markConversationRead({ conversationId: id, answeredAt: answer.answeredAt, readSessionId: answer.readSessionId }))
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
    const shown = { conversationId: answer.conversationId, answeredAt: answer.answeredAt, readSessionId: answer.readSessionId }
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
    const { status, host, service, emit, onCatalog } = await fixture()
    const seed = take(await service.listProviders())
    const newer = { ...seed, lease, providers: seed.providers.map(p => ({ ...p, availability: 'ready' as const })) }
    const older = { ...seed, lease, providers: seed.providers.map(p => ({ ...p, availability: 'not-installed' as const })) }
    const catalog = vi.spyOn(service, 'listProviders').mockResolvedValueOnce({ ok: true, data: older })
    const pending = host.methods.listProviders()
    emit({ type: 'providers-changed', sessionRevision: 3, snapshot: newer })
    await pending
    emit({ type: 'providers-changed', sessionRevision: 3, snapshot: { ...older, lease: { ...lease, userId: 9 } } })
    expect(onCatalog).toHaveBeenCalledExactlyOnceWith(newer)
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
    const item = take(await status()).items[0]
    expect(item.unread).toBeNull()
    expect(await mark({ conversationId: 'chat-1', answeredAt: null, readSessionId: item.readSessionId }))
      .toMatchObject({ error: { code: 'CONVERSATION_READ_FAILED' } })
    emit({ ...completed, turnId: 't2', message: { ...message, turnId: 't2' } })
    expect(take(await status()).items[0].unread).toBe(true)
    host.close()
  })

  it('never invents read state or accepts missing, invalid or foreign IDs', async () => {
    const { status, mark, index, reads, host } = await fixture()
    const { readSessionId } = take(await status()).items[0]
    const read = vi.spyOn(index, 'read')
    expect(await status({ query: 'x'.repeat(201) })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(await status({ providerId: 'other' })).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(await mark({ conversationId: '../other', answeredAt: null, readSessionId })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(await mark({ conversationId: 'chat-1', answeredAt: 'invalid', readSessionId })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(await mark({ conversationId: 'chat-1', answeredAt: null, readSessionId: '' })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(read).not.toHaveBeenCalled()
    expect(await mark({ conversationId: 'chat-2', answeredAt: null, readSessionId })).toMatchObject({ error: { code: 'CONVERSATION_NOT_FOUND' } })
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
    const { conversationId, readSessionId } = items[0]
    expect(take(await chat.markConversationRead({ conversationId, answeredAt: null, readSessionId }))).toEqual({ marked: true })
    expect(take(await chat.getConversationStatus({ query: 'Demo [' })).items).toHaveLength(2)
    expect(take(await chat.getConversationStatus({ providerId: 'codex', query: 'Demo [' })).items[0].readAt).toBeTruthy()
    expect(await createMockUiBackend({ scenario: 'unauthenticated' }).chat.getConversationStatus())
      .toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
  })
})
