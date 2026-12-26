import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeNativeChatAdapter, type FakeNativeChatAdapter, type FakeNativeChatAdapterConfig } from './fake-adapter.test-support'
import { createChatDomain, type NativeChatService } from './service'
import type { ChatDomainEvent, ChatSendMessageInput, UiAccountLease } from './service-contract'
import { createNativeChatIndexStore } from './service-index'
import type { NativeChatRuntimeFactory, ServiceProviderId } from './service-model'
import { take } from './service-scope'
import { NativeChatAdapterError } from './types'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const account: UiAccountLease = { siteId: 'xm', userId: 314, sessionRevision: 6 }
const ask = {
  requireApproval: {
    approvalId: 'native-approval', toolName: 'bash', summary: '查看状态',
    arguments: { command: 'git status' }, allowedDecisions: ['allow-once', 'deny'] as const,
  },
}

function fixture(config: FakeNativeChatAdapterConfig = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'xm-chat-flow-')))
  const store = createNativeChatIndexStore(root)
  const events: ChatDomainEvent[] = []
  const operations: FakeNativeChatAdapter[] = []
  const beginTurn = vi.fn(async (_: { requestId: string; modelId: string | null }) => {})
  const endTurn = vi.fn()
  let lease: UiAccountLease | null = account
  const createRuntime: NativeChatRuntimeFactory = ({ providerId, conversationId }) => {
    const adapter = createFakeNativeChatAdapter({ ...config, providerId: providerId === 'dsh' ? 'deepseek' : providerId })
    // Separate fake processes otherwise all start their counter at session-1.
    const open = adapter.openOrResumeSession
    adapter.openOrResumeSession = async input => {
      const opened = await open({ ...input, nativeSessionId: input.nativeSessionId ?? 'native-' + conversationId })
      return { ...opened, resumed: !!input.nativeSessionId }
    }
    if (conversationId) operations.push(adapter)
    return { adapter, beginTurn, endTurn, getSensitiveValues: () => [] }
  }
  const listAccountModels = vi.fn(async () => ['fake-model-standard'])
  const services: NativeChatService[] = []
  function build() {
    const app = createChatDomain({
      currentLease: () => lease, createRuntime, store, listAccountModels, chooseFolder: async () => null,
      defaultProjectPath: current => path.join(root, 'project', current.siteId, String(current.userId)),
    })
    services.push(app)
    return app
  }
  const chat = build()
  const unsubscribe = chat.subscribe(event => events.push(event))
  cleanups.push(async () => {
    await Promise.all(services.map(service => service.dispose()))
    rmSync(root, { recursive: true, force: true })
  })
  async function create(providerId: ServiceProviderId = 'codex') {
    return take(await chat.createConversation({ providerId, permissionMode: 'ask' })).conversationId
  }
  function input(conversationId: string, clientRequestId = 'first'): ChatSendMessageInput {
    return { conversationId, clientRequestId, text: '只作为模拟消息，不能进索引' }
  }
  async function read(conversationId: string) {
    return take(await chat.getConversation({ conversationId }))
  }
  async function idle() {
    await vi.waitFor(() => expect(chat.getActiveTurnCount()).toBe(0), { timeout: 5000, interval: 10 })
  }
  function send(id: string, request?: string) { return chat.sendMessage(input(id, request)) }
  return {
    chat, store, operations, events, create, input, read, send, idle, build, beginTurn, endTurn, unsubscribe, listAccountModels,
    switchTo(next: UiAccountLease | null) { lease = next; return chat.accountSwitched() },
  }
}

describe('M1-27 native chat service', () => {
  it('does not resolve a key for the catalog, defaults, folder, list, conversation or edit; requires an explicit permission', async () => {
    const f = fixture()
    const { chat } = f
    const catalog = take(await chat.listProviders({ includeUnverified: true }))
    expect(catalog.providers.map(p => p.id)).toEqual(['dsh', 'codex', 'claude'])
    expect(take(await chat.getDefaultProvider()).defaultProviderId).toBe('dsh')
    expect(take(await chat.setDefaultProvider({ providerId: 'codex' })).defaultProviderId).toBe('codex')
    expect(take(await chat.selectProjectFolder())).toEqual({ canceled: true, folder: null })
    expect(await chat.createConversation({ providerId: 'codex' })).toMatchObject({ ok: false, error: { code: 'PERMISSION_MODE_REQUIRED' } })
    take(await chat.updateDefaults({ providerId: 'codex', permissionMode: 'ask' }))
    expect(take(await chat.getDefaults({ providerId: 'codex' })).permissionMode).toBe('ask')
    const { conversationId } = take(await chat.createConversation({ providerId: 'codex' }))
    expect(take(await chat.getProviderOptions({ providerId: 'codex', conversationId })).selectedModelId).toBe('fake-model-standard')
    const updated = take(await chat.updateConversationOptions({ conversationId, reasoningEffort: 'high' }))
    expect(updated.selectedReasoningEffort).toBe('high')
    expect(take(await chat.listConversations()).items[0]).toMatchObject({ conversationId, reasoningEffort: 'high' })
    expect(f.beginTurn).not.toHaveBeenCalled()
    expect(f.operations).toHaveLength(0)
  })

  it('reserves before dispatch, shares in-flight calls, rejects changed content, preserves accepted receipts after completion and restart', async () => {
    let receiptAtSend: string | undefined
    const f = fixture({
      async onSendMessage() {
        receiptAtSend = (await f.store.read(account)).conversations[0].receipts[0]?.status
      },
      defaultScript: { deltas: ['一', '二', '三'], completionText: '一二三' },
    })
    const id = await f.create()
    const request = f.input(id)
    const result = await Promise.all([f.send(id), f.send(id), f.chat.sendMessage({ ...request, text: '不同' })])
    expect(result[2]).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(take(result[0])).toMatchObject({ accepted: true, conversationId: id })
    expect(result[1]).toEqual(result[0])
    expect(receiptAtSend).toBe('pending')
    await f.idle()
    expect(f.events.filter(e => e.type === 'message-delta').map(e => e.delta).join('')).toBe('一二三')
    expect(f.events.filter(e => e.type === 'turn-completed')).toHaveLength(1)
    expect((await f.read(id)).messages.map(m => m.content)).toEqual([request.text, '一二三'])
    expect(await f.send(id)).toEqual(result[0])
    expect(await f.chat.sendMessage({ ...request, reasoningEffort: 'low' })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    const saved = await f.store.read(account)
    expect(saved.conversations[0]).toMatchObject({ activeTurnId: null, receipts: [{ requestId: 'first', status: 'accepted' }] })
    expect(JSON.stringify(saved)).not.toContain(request.text)
    expect(JSON.stringify(saved)).not.toContain('一二三')
    await f.chat.dispose()
    const restarted = f.build()
    expect(take(await restarted.listConversations()).items).toEqual([])
    expect(await restarted.sendMessage(request)).toEqual(result[0])
    expect(f.operations).toHaveLength(1)
    expect(f.operations[0].getCalls().sendMessage).toMatchObject([{ requestId: 'first', permissionMode: 'ask' }])
  })

  it('refuses an ambiguous receipt after a crash and does not create a second worker', async () => {
    const f = fixture()
    const id = await f.create()
    take(await f.send(id))
    await f.idle()
    await f.store.update(account, draft => {
      const record = draft.conversations[0]
      record.activeTurnId = record.receipts[0].turnId
      record.receipts[0].status = 'pending'
    })
    await f.chat.dispose()
    const again = f.build()
    expect(await again.sendMessage(f.input(id))).toMatchObject({
      ok: false, error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage: '上一次发送没有确认结果，请先核对对话内容' },
    })
    expect(f.operations).toHaveLength(1)
  })

  it('allows an explicit retry with the same ID after a pre-dispatch failure, without leaking the raw error', async () => {
    const f = fixture()
    const id = await f.create()
    f.beginTurn.mockRejectedValueOnce(new NativeChatAdapterError('INSUFFICIENT_BALANCE', 'private-raw-upstream'))
    const error = await f.send(id)
    expect(error).toMatchObject({ ok: false, error: { code: 'INSUFFICIENT_BALANCE', actionHint: 'topup' } })
    expect(JSON.stringify(error)).not.toContain('private-raw')
    expect(f.operations[0].getCalls().sendMessage).toHaveLength(0)
    expect((await f.store.read(account)).conversations[0].receipts).toEqual([])
    take(await f.send(id))
    await f.idle()
    expect(f.operations[1].getCalls().sendMessage).toHaveLength(1)
  })

  it('rejects an unexpected permission and retires the session without sending', async () => {
    const f = fixture({ openPermissionModeOverride: 'full-access' })
    const id = await f.create()
    expect(await f.send(id)).toMatchObject({ error: { code: 'PERMISSION_MODE_UNSUPPORTED' } })
    expect(f.operations[0].getCalls().close.length).toBeGreaterThan(0)
    expect(f.operations[0].getCalls().sendMessage).toHaveLength(0)
    expect(f.chat.getActiveTurnCount()).toBe(0)
  })

  it('counts two live conversations with a lost renderer, stops one, and accepts only the other active prompt', async () => {
    const f = fixture({ defaultScript: ask })
    const ids = [await f.create(), await f.create()]
    f.unsubscribe()
    const responses = await Promise.all(ids.map(id => f.send(id)))
    expect(responses.map(take)).toMatchObject([{ accepted: true }, { accepted: true }])
    expect(f.chat.getActiveTurnCount()).toBe(2)
    const left = await f.read(ids[0])
    const right = await f.read(ids[1])
    expect(left.runState).toBe('awaiting-answer')
    expect(right.pendingRequest?.kind).toBe('permission')
    expect(await f.chat.stopTurn({ conversationId: ids[0], turnId: right.activeTurnId! })).toMatchObject({ error: { code: 'TURN_MISMATCH' } })
    expect(await f.send(ids[1], 'another')).toMatchObject({ error: { code: 'TURN_ALREADY_RUNNING' } })
    const stopping = f.chat.stopTurn({ conversationId: ids[0], turnId: left.activeTurnId! })
    expect(f.chat.getActiveTurnCount()).toBe(2)
    take(await stopping)
    expect(f.chat.getActiveTurnCount()).toBe(1)
    expect((await f.read(ids[0])).lastStopReason).toBe('user-stopped')
    const response = { kind: 'permission', conversationId: ids[1], decision: 'allow-once' } as const
    expect(await f.chat.respondInteractiveRequest({ ...response, requestId: left.pendingRequest!.requestId })).toMatchObject({ ok: false })
    take(await f.chat.respondInteractiveRequest({ ...response, requestId: right.pendingRequest!.requestId }))
    await f.idle()
    expect(f.operations.flatMap(op => op.getCalls().respondApproval)).toMatchObject([{ decision: 'allow-once' }])
    expect(f.events.some(e => e.type === 'turn-completed')).toBe(false)
    expect((await f.read(ids[1])).messages.length).toBeGreaterThanOrEqual(2)
  })

  it('a rejected request cannot be reused after the renderer comes back', async () => {
    const f = fixture({ defaultScript: ask })
    const id = await f.create('claude')
    take(await f.send(id))
    const { pendingRequest } = await f.read(id)
    const input = { kind: 'permission', conversationId: id, requestId: pendingRequest!.requestId, decision: 'deny' } as const
    take(await f.chat.respondInteractiveRequest(input))
    await f.idle()
    expect(await f.chat.respondInteractiveRequest(input)).toMatchObject({ error: { code: 'INTERACTIVE_REQUEST_EXPIRED' } })
    expect(f.operations[0].getCalls().respondApproval).toMatchObject([{ decision: 'deny' }])
  })

  it.each([false, true])('delivers explicit answers or a skip to the right turn (skip=%s)', async skip => {
    const f = fixture({ defaultScript: { requireQuestion: {
      questionId: 'private-question', questions: [{ id: 'private-option', question: '确认选项', options: [{ label: '甲' }], multiSelect: false }],
    } } })
    const id = await f.create('dsh')
    take(await f.send(id))
    const { pendingRequest } = await f.read(id)
    expect(pendingRequest?.kind).toBe('question')
    take(await f.chat.respondInteractiveRequest({
      conversationId: id, kind: 'question', requestId: pendingRequest!.requestId,
      ...(skip ? { unanswered: true, answers: {} } : { answers: { q1: ['甲'] } }),
    }))
    await f.idle()
    const [reply] = f.operations[0].getCalls().respondQuestion
    expect(!!reply.unanswered).toBe(skip)
    if (!skip) expect(reply.answers).toMatchObject({ 'private-option': ['甲'] })
    expect(JSON.stringify(f.events)).not.toContain('private-question')
  })

  it.each(['dsh', 'codex', 'claude'] as const)('%s command completed then disconnected before text counts as progress', async providerId => {
    const f = fixture({ defaultScript: {
      deltas: [], actions: [{ actionId: 'action', actionType: 'command', title: '读取目录', output: 'ok' }],
      emitDisconnected: { reason: 'ECONNRESET' },
    } })
    const id = await f.create(providerId)
    take(await f.send(id))
    await f.idle()
    expect(f.events.find(e => e.type === 'turn-failed')).toMatchObject({ hasProgress: true })
    expect(await f.read(id)).toMatchObject({ runState: 'failed', lastStopHasProgress: true })
    expect(f.operations).toHaveLength(1)
  })

  it('revokes the old turn before switching, retains the same account after renewal, then clears different owners', async () => {
    const f = fixture({ defaultScript: ask })
    const id = await f.create()
    const accepted = await f.send(id)
    take(accepted)
    const approval = (await f.read(id)).pendingRequest!
    const barrier = f.chat.quiesce()
    expect(f.endTurn).toHaveBeenCalledWith('first')
    expect(await f.send(id, 'not-allowed')).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    await barrier
    await f.switchTo({ ...account, sessionRevision: 7 })
    expect((await f.read(id)).pendingRequest).toBeNull()
    expect(await f.send(id)).toEqual(accepted)
    expect(await f.chat.respondInteractiveRequest({
      kind: 'permission', conversationId: id, requestId: approval.requestId, decision: 'allow-once',
    })).toMatchObject({ ok: false })
    take(await f.send(id, 'second'))
    await f.switchTo({ ...account, sessionRevision: 8, siteId: 'api' })
    expect(take(await f.chat.listConversations()).items).toHaveLength(0)
    expect(await f.chat.getConversation({ conversationId: id })).toMatchObject({ error: { code: 'CONVERSATION_NOT_FOUND' } })
    expect(f.operations.flatMap(a => a.getCalls().respondApproval)).toHaveLength(0)
    await f.switchTo(null)
    expect(await f.chat.listConversations()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
  })

  it('does not hand a message to a tool when blocked on credentials during a switch', async () => {
    const f = fixture()
    const id = await f.create()
    let release!: () => void
    const preparation = new Promise<void>(resolve => { release = resolve })
    f.beginTurn.mockImplementationOnce(() => preparation)
    const result = f.send(id)
    let barrier: Promise<void>
    try {
      await vi.waitFor(() => expect(f.beginTurn).toHaveBeenCalledOnce(), { timeout: 10000, interval: 20 })
      barrier = f.chat.quiesce()
    } finally {
      release()
    }
    await barrier
    expect(await result).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.operations[0].getCalls().sendMessage).toHaveLength(0)
    expect((await f.store.read(account)).conversations[0].receipts).toEqual([])
    await f.switchTo(account)
    take(await f.send(id))
    await f.idle()
  })

  it('validates request identifiers before any send, and rejects unsupported operations without native calls', async () => {
    const f = fixture()
    const id = await f.create()
    for (const value of [null, undefined, '', 'id 1', 'a_b', 'a'.repeat(65)]) {
      expect(await f.chat.sendMessage({ ...f.input(id), clientRequestId: value as string })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(await f.chat.selectAttachments()).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(await f.chat.getVoiceInputState()).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(await f.chat.openInNativeApp({ conversationId: id })).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(f.beginTurn).not.toHaveBeenCalled()
  })
})
