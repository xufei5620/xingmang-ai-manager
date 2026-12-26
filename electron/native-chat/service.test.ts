import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeNativeChatAdapter, type FakeNativeChatAdapter, type FakeNativeChatAdapterConfig } from './fake-adapter.test-support'
import { createChatDomain, type NativeChatService } from './service'
import type { ChatDomainEvent, ChatSendMessageInput } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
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
  // As a rule a fake turn has reached the site, unless a test says otherwise.
  const hasForwarded = vi.fn(() => true)
  const readOptions = vi.fn()
  const resumedIds: (string | null)[] = []
  let lease: UiAccountLease | null = account
  const createRuntime: NativeChatRuntimeFactory = ({ providerId, conversationId }) => {
    const adapter = createFakeNativeChatAdapter({ ...config, providerId: providerId === 'dsh' ? 'deepseek' : providerId })
    // Separate fake processes otherwise all start their counter at session-1.
    const open = adapter.openOrResumeSession
    adapter.openOrResumeSession = async input => {
      resumedIds.push(input.nativeSessionId ?? null)
      const opened = await open({ ...input, nativeSessionId: input.nativeSessionId ?? 'native-' + conversationId })
      return { ...opened, resumed: !!input.nativeSessionId }
    }
    if (conversationId) operations.push(adapter)
    else readOptions(providerId)
    return { adapter, beginTurn, endTurn, hasForwarded, getSensitiveValues: () => [] }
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
    chat, store, operations, resumedIds, events, create, input, read, send, idle, build, beginTurn, endTurn, hasForwarded, readOptions, unsubscribe, listAccountModels,
    renew() { lease = lease && { ...lease } },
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
      ok: false, error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage: '未能确认上一次发送的结果，请先核对对话内容。' },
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

  describe('the outcome of a send', () => {
    const exited = new NativeChatAdapterError('TOOL_EXITED', 'private-raw')

    it('frees the number when the tool is gone and nothing had left for the site', async () => {
      const f = fixture({ defaultScript: { rejectWith: exited } })
      f.hasForwarded.mockReturnValue(false)
      const id = await f.create()
      expect(await f.chat.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'not-sent', error: { code: 'TOOL_EXITED' } })
      expect((await f.store.read(account)).conversations[0]).toMatchObject({ activeTurnId: null, receipts: [] })
      expect((await f.read(id)).messages).toEqual([])
      expect(f.events.some(e => e.type === 'turn-started' || e.type === 'turn-failed')).toBe(false)
      // The same draft can be sent again as it is, and starts one new attempt.
      f.chat.submitTurn(f.input(id), 'home')
      await vi.waitFor(() => expect(f.operations).toHaveLength(2))
      await f.idle()
    })

    it('frees the number when the tool plainly refuses the message', async () => {
      const f = fixture({ async onSendMessage(input) {
        return { accepted: false, code: 'CONTEXT_FULL', nativeSessionId: input.nativeSessionId, requestId: input.requestId } as never
      } })
      f.hasForwarded.mockReturnValue(false)
      const id = await f.create()
      expect(await f.chat.submitTurn(f.input(id), 'remote')).toMatchObject({ outcome: 'not-sent' })
      expect((await f.store.read(account)).conversations[0].receipts).toEqual([])
    })

    it('keeps the number and says so when a request had left but no answer came', async () => {
      const f = fixture({ defaultScript: { rejectWith: exited } })
      const id = await f.create()
      const unconfirmed = { outcome: 'unknown', error: { customerMessage: '未能确认上一次发送的结果，请先核对对话内容。' } }
      expect(await f.chat.submitTurn(f.input(id), 'automation')).toMatchObject(unconfirmed)
      expect(await f.chat.submitTurn(f.input(id), 'automation')).toMatchObject(unconfirmed)
      expect(f.operations).toHaveLength(1)
      // The conversation shows it as interrupted, never as something to simply retry.
      expect(f.events.find(e => e.type === 'turn-failed')).toMatchObject({ hasProgress: true })
      expect(await f.read(id)).toMatchObject({ runState: 'failed', lastStopHasProgress: true, activeTurnId: null })
      expect((await f.read(id)).messages[0]).toMatchObject({ role: 'user', content: f.input(id).text })
      expect(JSON.stringify(f.events)).not.toContain('private-raw')
      // A different message is not blocked by it.
      f.chat.submitTurn(f.input(id, 'second'), 'automation')
      await vi.waitFor(() => expect(f.operations).toHaveLength(2))
      await f.idle()
    })

    it('does not call it unsent while the tool may still be running', async () => {
      const f = fixture({ defaultScript: { rejectWith: exited }, closeReturnsFalse: true, forceTerminateError: new Error('stuck') })
      f.hasForwarded.mockReturnValue(false)
      const id = await f.create()
      expect(await f.chat.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'unknown' })
      expect((await f.store.read(account)).conversations[0].receipts).toMatchObject([{ status: 'interrupted' }])
    })

    it('starts no second tool until the last one is really gone, and says so on stop', async () => {
      const f = fixture({ defaultScript: ask, closeReturnsFalse: true, forceTerminateError: new Error('private-raw') })
      const id = await f.create()
      expect(await f.chat.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'accepted' })
      const blocked = { code: 'BACKEND_GUARD_BLOCKED', customerMessage: expect.stringContaining('还没有完全关闭') }
      expect(await f.chat.stopTurn({ conversationId: id })).toMatchObject({ ok: false, error: blocked })
      expect(await f.chat.submitTurn(f.input(id, 'second'), 'home')).toMatchObject({ outcome: 'not-sent', error: blocked })
      expect(f.operations).toHaveLength(1)
      // What was sent before is still answered from the record.
      expect(await f.chat.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'accepted' })
      // Other conversations go on, and so do signing out and quitting.
      const other = await f.create()
      expect(await f.chat.submitTurn(f.input(other), 'home')).toMatchObject({ outcome: 'accepted' })
      await f.chat.quiesce()
      await f.chat.accountSwitched()
      f.operations[0].setCloseReturnsFalse(false)
      expect(await f.chat.submitTurn(f.input(id, 'second'), 'home')).toMatchObject({ outcome: 'accepted' })
      expect(f.operations).toHaveLength(3)
      for (const tool of f.operations) tool.setCloseReturnsFalse(false)
      await f.chat.dispose()
    })

    it('tells the main process who is running, with the permission of this turn only', async () => {
      const f = fixture({ defaultScript: ask })
      const id = await f.create()
      take(await f.chat.updateConversationOptions({ conversationId: id, permissionMode: 'accept-edits' }))
      expect(await f.chat.submitTurn({ ...f.input(id), permissionMode: 'ask' }, 'remote')).toMatchObject({ outcome: 'accepted' })
      expect(f.chat.getActiveTurns()).toEqual([{ conversationId: id, origin: 'remote' }])
      expect(f.operations[0].getCalls().sendMessage).toMatchObject([{ permissionMode: 'ask' }])
      take(await f.chat.stopTurn({ conversationId: id }))
      expect(f.chat.getActiveTurns()).toEqual([])
    })
  })

  it('answers the next message even if the result of the last one could not be saved', async () => {
    const f = fixture()
    const id = await f.create()
    const update = f.store.update.bind(f.store)
    const failing = vi.spyOn(f.store, 'update').mockImplementation(async (lease, change) => update(lease, draft => {
      const running = draft.conversations[0].activeTurnId
      const result = change(draft)
      if (running && !draft.conversations[0].activeTurnId) throw new Error('disk full')
      return result
    }))
    take(await f.send(id))
    await f.idle()
    expect((await f.store.read(account)).conversations[0].activeTurnId).toBeTruthy()
    failing.mockRestore()
    take(await f.chat.updateConversationOptions({ conversationId: id, reasoningEffort: 'high' }))
    expect((await f.store.read(account)).conversations[0]).toMatchObject({
      activeTurnId: null, lastStopReason: 'app-restarted', lastStopHasProgress: true,
    })
    take(await f.send(id, 'second'))
    await f.idle()
    expect((await f.store.read(account)).conversations[0]).toMatchObject({ activeTurnId: null, lastStopReason: null })
  })

  it('marks a turn left behind by a crash as interrupted before anything else', async () => {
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
    expect(await again.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'unknown' })
    expect((await f.store.read(account)).conversations[0]).toMatchObject({
      activeTurnId: null, lastStopReason: 'app-restarted', lastStopHasProgress: true, receipts: [{ status: 'interrupted' }],
    })
  })

  it('takes nothing a tool sends after the stop, however fast it comes', async () => {
    const f = fixture({ defaultScript: { ...ask, deltas: ['先说'] } })
    const id = await f.create()
    take(await f.send(id))
    await vi.waitFor(async () => expect((await f.read(id)).pendingRequest).toBeTruthy())
    const operation = f.operations[0]
    const { sendMessage: [sent], } = operation.getCalls()
    const stop = operation.stopTurn
    operation.stopTurn = input => {
      operation.emitEvent({ type: 'text-delta', nativeSessionId: input.nativeSessionId, turnId: input.turnId ?? 'x', requestId: sent.requestId, delta: '后来的' })
      return stop(input)
    }
    take(await f.chat.stopTurn({ conversationId: id }))
    expect((await f.read(id)).messages.map(m => m.content)).toEqual([f.input(id).text, '先说'])
    expect(f.events.at(-1)).not.toMatchObject({ type: 'message-delta' })
  })

  it('starts each tool once for the list, the default, the options and the first message, and again after a change', async () => {
    const f = fixture()
    await Promise.all([f.chat.listProviders(), f.chat.getDefaultProvider(), f.chat.getProviderOptions({ providerId: 'codex' })])
    expect(f.readOptions.mock.calls.flat().sort()).toEqual(['claude', 'codex', 'dsh'])
    await f.chat.getDefaults({ providerId: 'codex' })
    expect(f.readOptions).toHaveBeenCalledTimes(3)
    const id = await f.create()
    f.readOptions.mockClear()
    take(await f.send(id))
    await f.idle()
    take(await f.send(id, 'second'))
    await f.idle()
    expect(f.readOptions).not.toHaveBeenCalled()
    await f.chat.toolsChanged()
    expect(f.readOptions).toHaveBeenCalledTimes(3)
    expect(f.events.at(-1)).toMatchObject({ type: 'providers-changed' })
    f.readOptions.mockClear()
    await f.switchTo({ ...account, sessionRevision: 7 })
    await f.chat.getProviderOptions({ providerId: 'codex' })
    expect(f.readOptions).toHaveBeenCalledTimes(1)
  })

  it('asks the tool again after it turned a message down', async () => {
    const f = fixture({ openPermissionModeOverride: 'full-access' })
    const id = await f.create()
    f.readOptions.mockClear()
    await f.send(id)
    expect(f.readOptions).not.toHaveBeenCalled()
    await f.send(id)
    expect(f.readOptions).toHaveBeenCalledTimes(1)
  })

  it('keeps answering while the same sign-in is renewed in the background', async () => {
    const f = fixture({ defaultScript: { delayMs: 60, deltas: ['还在', '回答'], completionText: '还在回答' } })
    const id = await f.create()
    take(await f.send(id))
    // Renewing hands out a new object with the same content, and no account switch.
    f.renew()
    await f.idle()
    expect(f.events.at(-1)).toMatchObject({ type: 'conversation-updated', conversation: { runState: 'idle', lastStopReason: null } })
    expect((await f.read(id)).messages.at(-1)).toMatchObject({ content: '还在回答', status: 'completed' })
  })

  it('opens a fresh session after the very first message was stopped before it left', async () => {
    const f = fixture()
    const id = await f.create()
    f.hasForwarded.mockReturnValue(false)
    const write = f.store.update
    const stopping = vi.spyOn(f.store, 'update').mockImplementation(async (lease, change) => {
      const result = await write(lease, change)
      const saved = (await f.store.read(account)).conversations[0]
      // The number of the session is on disk, the message is not yet on its way.
      if (saved?.nativeSessionId && saved.activeTurnId) void f.chat.stopTurn({ conversationId: id })
      return result
    })
    expect(await f.send(id)).toMatchObject({ ok: false, error: { code: 'TURN_NOT_RUNNING' } })
    stopping.mockRestore()
    await f.idle()
    expect(f.operations[0].getCalls().sendMessage).toEqual([])
    expect((await f.store.read(account)).conversations[0]).toMatchObject({ nativeSessionId: null, receipts: [], activeTurnId: null })
    f.hasForwarded.mockReturnValue(true)
    expect(await f.send(id, 'second')).toMatchObject({ ok: true })
    expect(f.resumedIds).toEqual([null, null])
  })

  it('lets go at once when stopped while the key is still being looked up', async () => {
    const f = fixture()
    const id = await f.create()
    f.hasForwarded.mockReturnValue(false)
    f.beginTurn.mockImplementationOnce(() => new Promise(() => {}))
    const sending = f.send(id)
    await vi.waitFor(() => expect(f.beginTurn).toHaveBeenCalled())
    take(await f.chat.stopTurn({ conversationId: id }))
    expect(await sending).toMatchObject({ ok: false })
    expect(await f.send(id)).toMatchObject({ ok: true })
  })

  it('does not send a message that was stopped while the last tool was still being put away', async () => {
    const f = fixture({ defaultScript: { deltas: ['好'], completionText: '好' }, closeDelayMs: 300 })
    const id = await f.create()
    let next: ReturnType<typeof f.chat.submitTurn> | undefined
    let stopped: ReturnType<typeof f.chat.stopTurn> | undefined
    f.chat.subscribe(event => {
      if (event.type !== 'turn-completed' || next) return
      next = f.chat.submitTurn(f.input(id, 'second'), 'home')
      stopped = new Promise(resolve => setTimeout(resolve, 20)).then(() => f.chat.stopTurn({ conversationId: id }))
    })
    expect(await f.send(id)).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(stopped).toBeDefined())
    expect(await stopped).toMatchObject({ ok: true })
    expect(await next).toMatchObject({ outcome: 'not-sent' })
    await f.idle()
    expect(f.operations.flatMap(operation => operation.getCalls().sendMessage)).toHaveLength(1)
    // Its number was never used, so the customer may send the same draft after all.
    expect(await f.send(id, 'second')).toMatchObject({ ok: true })
  })

  it('takes the next message as soon as the answer is complete on screen', async () => {
    const f = fixture({ defaultScript: { deltas: ['好'], completionText: '好' } })
    const id = await f.create()
    let next: Promise<unknown> | undefined
    f.chat.subscribe(event => {
      if (event.type === 'turn-completed' && !next) next = f.send(id, 'second')
    })
    expect(await f.send(id)).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(next).toBeDefined())
    expect(await next).toMatchObject({ ok: true })
    await f.idle()
    expect((await f.read(id)).messages.filter(message => message.role === 'assistant')).toHaveLength(2)
  })
})
