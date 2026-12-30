import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFakeHostedChatPort } from '../native-chat/internal/fake.test-support'
import { connectHostedChats } from '../native-chat/internal/hosted-chats'
import type { HostedChatPort } from '../native-chat/internal/types'
import { account, cleanUpServices, fixture as createChatFixture } from '../native-chat/service.test-support'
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
  const port = createHostedConversations(() => chats.port, { pathOf: async (_owner, folderId) => paths.get(folderId) ?? null })
  const events: AutomationConversationEvent[] = []
  port.subscribe((event) => events.push(event))
  async function open(folderId: string | null = 'shop'): Promise<string> {
    const opened = await port.open({ lease: alice, title: '日报', providerId: 'codex', folderId })
    if (!opened.ok) throw new Error(opened.reason)
    return opened.conversationId
  }
  const send = (conversationId: string, lease = alice) => port.send({ lease, conversationId, clientRequestId: number, text: '做日报' })
  return { chats, port, paths, events, open, send }
}

describe('scheduled tasks with saved home preferences', () => {
  afterEach(cleanUpServices)

  it.each([
    ['codex', { modelId: 'retired' }, 'MODEL_UNAVAILABLE'],
    ['dsh', { modelId: 'retired' }, 'MODEL_UNAVAILABLE'],
    ['claude', { reasoningEffort: 'retired' }, 'EFFORT_UNSUPPORTED'],
    ['codex', { interactionMode: 'plan' }, 'INTERACTION_MODE_UNSUPPORTED'],
    ['codex', { fastMode: true }, 'FAST_MODE_UNSUPPORTED'],
  ] as const)('opens and sends once despite a stale %s preference %j', async (providerId, stale, code) => {
    const home = createChatFixture({ options: {
      interactionModeSupport: { supported: true, modes: ['default'], defaultMode: 'default' },
    } })
    const chats = connectHostedChats({ currentLease: () => account, home: home.chat, hidden: createChatFixture().chat })
    const port = createHostedConversations(() => chats.port('automation'), { pathOf: async () => null })
    const saved = {
      modelId: 'fake-model-standard', reasoningEffort: 'high', permissionMode: 'full-access', interactionMode: 'default',
      fastMode: null, updatedAt: '2026-12-24T00:00:00.000Z', ...stale,
    } as const
    await home.store.update(account, index => { index.defaults[providerId] = saved })
    const input = { lease: account, providerId, title: '日报', folderId: null }
    const request = { lease: account, providerId, projectPath: null, permission: 'ask-every-write' } as const
    expect(await home.chat.createConversation({ providerId, permissionMode: 'ask' })).toMatchObject({ ok: false, error: { code } })
    expect(await chats.port('remote').open(request)).toMatchObject({ ok: false, error: { code } })
    const opened = await port.open(input)
    expect(opened).toMatchObject({ ok: true })
    if (!opened.ok) throw new Error(opened.reason)
    expect(await port.send({ lease: account, conversationId: opened.conversationId, clientRequestId: number, text: '整理日报' }))
      .toEqual({ outcome: 'accepted' })
    await home.idle()
    const index = await home.store.read(account)
    expect(index.defaults[providerId]).toEqual(saved)
    expect(index.conversations).toMatchObject([{
      providerId, modelId: 'fake-model-standard', reasoningEffort: code === 'EFFORT_UNSUPPORTED' ? 'medium' : 'high',
      interactionMode: 'default', fastMode: null, permissionMode: 'ask',
    }])
    expect(home.operations.flatMap(adapter => adapter.getCalls().sendMessage)).toHaveLength(1)
  })

  it('keeps supported choices and refuses invalid explicit choices, even for a task', async () => {
    const home = createChatFixture()
    const chats = connectHostedChats({ currentLease: () => account, home: home.chat, hidden: createChatFixture().chat })
    const automation = chats.port('automation')
    const request = { lease: account, providerId: 'codex', projectPath: null, permission: 'ask-every-write' } as const
    home.listAccountModels.mockResolvedValue(['fake-model-standard', 'fake-model-unreadable'])
    const valid = { modelId: 'fake-model-unreadable', interactionMode: 'plan' } as const
    expect(await home.chat.updateDefaults({ providerId: 'codex', ...valid })).toMatchObject({ ok: true })
    expect(await automation.open({ ...request, modelId: 'retired' })).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE' } })
    expect(await automation.open({ ...request, reasoningEffort: 'retired' })).toMatchObject({ ok: false, error: { code: 'EFFORT_UNSUPPORTED' } })
    const opened = await automation.open(request)
    if (!opened.ok) throw new Error(opened.error.code)
    expect((await home.store.read(account)).conversations).toMatchObject([{ ...valid, permissionMode: 'ask' }])
    // A conversation already has its own selection. Even its first send must not change that model.
    home.listAccountModels.mockResolvedValue(['fake-model-standard'])
    home.chat.hosted.forgetTools()
    expect(await automation.send({
      lease: account, conversationId: opened.data.conversationId, clientRequestId: number, text: '整理日报', permission: 'ask-every-write',
    })).toMatchObject({ outcome: 'not-sent', error: { code: 'MODEL_UNAVAILABLE' } })
    expect(home.beginTurn).not.toHaveBeenCalled()
  })

  it('never falls back to full access when ask is unavailable', async () => {
    const home = createChatFixture({ options: { permissionModes: ['full-access'], defaultPermissionMode: 'full-access' } })
    const chats = connectHostedChats({ currentLease: () => account, home: home.chat, hidden: createChatFixture().chat })
    const port = createHostedConversations(() => chats.port('automation'), { pathOf: async () => null })
    expect(await port.open({ lease: account, providerId: 'codex', title: '日报', folderId: null }))
      .toEqual({ ok: false, reason: 'ai-unavailable' })
    expect((await home.store.read(account)).conversations).toEqual([])
    expect(home.beginTurn).not.toHaveBeenCalled()
  })
})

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
    const [, , , , asked] = events
    if (asked?.type !== 'waiting') throw new Error('not waiting')
    await chats.port.respondQuestion({ lease: alice, conversationId, requestId: asked.requestId, answers: {} })
    void turn.ask([{ id: 'q1', question: '店铺名', multiSelect: false, options: [] }, { id: 'q2', question: '密码', multiSelect: false, options: [], secretInput: true }])
    expect(events.at(-1)).toMatchObject({ type: 'waiting', kind: 'answer', canRemember: false })
    turn.complete('做好了')
    expect(events.map(({ type }) => type)).toEqual([
      'turn-started', 'progress', 'waiting', 'resolved', 'waiting', 'resolved', 'waiting', 'resolved', 'completed',
    ])
    expect(events.at(-1)).toEqual({ conversationId, clientRequestId: number, type: 'completed', text: '做好了', stillOpen: false })
  })

  it('names the files that wait, never their folders, and knows what can only be declined', async () => {
    const { chats, port, events, open, send } = createFixture()
    const conversationId = await open()
    await send(conversationId)
    const [turn] = chats.turns
    const inShop = (name: string) => path.join(path.resolve('/home/me/店里'), name)
    async function waiting(options: Parameters<typeof turn.askApproval>[0]) {
      const answer = turn.askApproval(options)
      const event = events.at(-1)
      if (event?.type !== 'waiting') throw new Error('not waiting')
      await port.decline({ lease: alice, conversationId, requestId: event.requestId })
      await answer
      return event
    }
    expect(await waiting({ writeTargets: [{ absolutePath: inShop('日报.txt'), change: 'create' }] }))
      .toMatchObject({ change: { action: 'create', fileName: '日报.txt', fileCount: 1 }, declineOnly: false })
    expect(await waiting({ writeTargets: [{ absolutePath: inShop('日报.txt'), change: 'modify' }, { absolutePath: inShop('汇总.txt'), change: 'create' }] }))
      .toMatchObject({ change: { action: 'several', fileName: '日报.txt', fileCount: 2 }, declineOnly: false })
    // 只写不能允许的那几个，客户才知道为什么只能拒绝。
    expect(await waiting({ approval: { complete: false }, fileChanges: [{ absolutePath: inShop('日报.txt'), change: 'modify' }, { absolutePath: inShop('旧的.txt'), change: 'delete' }] }))
      .toMatchObject({ change: { action: 'delete', fileName: '旧的.txt', fileCount: 1 }, declineOnly: true })
    expect(await waiting({ approval: { complete: false }, fileChanges: [{ absolutePath: inShop('旧的.txt'), change: 'move', movedTo: inShop('新的.txt') }] }))
      .toMatchObject({ change: { action: 'move', fileName: '旧的.txt', fileCount: 1 }, declineOnly: true })
    expect(await waiting({ approval: { complete: false } })).toMatchObject({ change: null, declineOnly: true })
    expect(await waiting({})).toMatchObject({ change: null, declineOnly: false })
    expect(JSON.stringify(events)).not.toContain('店里')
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
    const later = createHostedConversations(() => chats.port, { pathOf: async (_owner, folderId) => paths.get(folderId) ?? null })
    const again = { lease: alice, conversationId }
    expect(await later.reconnect({ ...again, folderId: 'gone' })).toEqual({ ok: false, reason: 'folder-unavailable' })
    expect(await later.reconnect({ ...again, conversationId: 'missing', folderId: null })).toMatchObject({ ok: false })
    expect(await later.reconnect({ ...again, folderId: 'shop' })).toEqual({ ok: true })
    expect(chats.turns).toHaveLength(0)
    expect(await later.send({ ...again, clientRequestId: number, text: '继续' })).toEqual({ outcome: 'accepted' })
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

  it('identifies an unsent continuation when the conversation is open in Codex', async () => {
    const { chats, open, send } = createFixture()
    chats.port.send = async () => ({ outcome: 'not-sent', error: failure('CONVERSATION_IN_USE') })
    expect(await send(await open())).toEqual({ outcome: 'not-sent', reason: 'conversation-in-use' })
  })

  it.each([
    ['MODEL_TEMPORARILY_UNAVAILABLE', 'model-unavailable'],
    ['MODEL_UNAVAILABLE', 'model-unavailable'],
    ['CHAT_ALLOWANCE_LIMIT', 'chat-allowance-limit'],
    ['SUBSCRIPTION_LIMIT', 'subscription-limit'],
    ['EFFORT_UNSUPPORTED', 'ai-unavailable'],
    ['INTERACTION_MODE_UNSUPPORTED', 'ai-unavailable'],
    ['FAST_MODE_UNSUPPORTED', 'ai-unavailable'],
    ['PROVIDER_UNAVAILABLE', 'ai-unavailable'],
    ['INSUFFICIENT_BALANCE', 'insufficient-balance'],
  ] as const)('keeps the cause and progress of a failed turn without resending: %s', async (code, reason) => {
    const { chats, events, open, send } = createFixture()
    const conversationId = await open()
    await send(conversationId)
    chats.turns[0].text('做到一半')
    chats.turns[0].fail(failure(code, '上游返回的原文'))
    expect(events.at(-1)).toEqual({ conversationId, clientRequestId: number, type: 'failed', reason, hasProgress: true, stillOpen: false })
    expect(chats.turns).toHaveLength(1)
  })

  it.each([
    ['CHAT_ALLOWANCE_LIMIT', 'chat-allowance-limit'],
    ['SUBSCRIPTION_LIMIT', 'subscription-limit'],
    ['MODEL_TEMPORARILY_UNAVAILABLE', 'model-unavailable'],
  ] as const)('keeps an unsent refusal specific and drops the raw message for %s', async (code, reason) => {
    const { chats, open, send } = createFixture()
    chats.port.send = async () => ({ outcome: 'not-sent', error: failure(code, '上游返回的原文') })
    expect(await send(await open())).toEqual({ outcome: 'not-sent', reason })
    expect(chats.turns).toHaveLength(0)
  })

  it('keeps an unclear send unclear, and names why others failed', async () => {
    const { chats, events, open, send } = createFixture()
    chats.failNextSend('unknown')
    expect(await send(await open())).toEqual({ outcome: 'unknown' })
    chats.failNextSend('not-sent')
    expect(await send(await open())).toEqual({ outcome: 'not-sent', reason: 'network' })
    await send(await open())
    chats.turns[0].fail(failure('INSUFFICIENT_BALANCE'))
    expect(events.at(-1)).toMatchObject({ type: 'failed', reason: 'insufficient-balance', hasProgress: false, stillOpen: false })
  })

  it('says how far a turn got and whether its tool may still be writing', async () => {
    const { chats, port, events, open, send } = createFixture()
    const conversationId = await open()
    await send(conversationId)
    chats.turns[0].text('做到一半')
    chats.loseTool()
    await expect(port.stop({ lease: alice, conversationId })).rejects.toThrow('没有确认停下')
    expect(events.at(-1)).toEqual({ conversationId, type: 'stopped', clientRequestId: number, hasProgress: true, stillOpen: true })
    await send(await open())
    chats.turns[1].fail()
    expect(events.at(-1)).toMatchObject({ type: 'failed', hasProgress: false, stillOpen: true })
    await send(await open())
    chats.turns[2].complete('做好了')
    expect(events.at(-1)).toMatchObject({ type: 'completed', stillOpen: true })
  })

  it('sends nothing before the entrance is there, and listens to the newest one only', async () => {
    const first = createFakeHostedChatPort({ origin: 'automation', lease: alice })
    const second = createFakeHostedChatPort({ origin: 'automation', lease: alice })
    let current: HostedChatPort | null = null
    const port = createHostedConversations(() => current, { pathOf: async () => null })
    const events: AutomationConversationEvent[] = []
    const unsubscribe = port.subscribe((event) => events.push(event))
    const input = { lease: alice, title: '日报', providerId: 'codex', folderId: null }
    const message = { lease: alice, conversationId: 'any', clientRequestId: number, text: '做日报' }
    expect(await port.open(input)).toEqual({ ok: false, reason: 'ai-unavailable' })
    expect(await port.reconnect({ ...message, folderId: null })).toEqual({ ok: false, reason: 'ai-unavailable' })
    expect(await port.send(message)).toEqual({ outcome: 'not-sent', reason: 'ai-unavailable' })
    await expect(port.stop(message)).rejects.toThrow('没有确认停下')
    for (const chats of [first, second]) {
      current = chats.port
      const opened = await port.open(input)
      if (!opened.ok) throw new Error(opened.reason)
      await port.send({ ...message, conversationId: opened.conversationId })
    }
    events.length = 0
    first.turns[0].complete('旧的')
    expect(events).toEqual([])
    second.turns[0].complete('新的')
    expect(events).toMatchObject([{ type: 'completed', text: '新的' }])
    unsubscribe()
    const opened = await port.open(input)
    if (!opened.ok) throw new Error(opened.reason)
    await port.send({ ...message, conversationId: opened.conversationId })
    second.turns[1].complete('没人听')
    expect(events).toHaveLength(1)
  })

  it('finds an answer only when it was given since the app was opened', async () => {
    const { chats, port, open, send } = createFixture()
    const conversationId = await open()
    expect(await port.readNewAnswer({ lease: alice, conversationId })).toBeNull()
    await send(conversationId)
    chats.turns[0].complete('做好了')
    expect(await port.readNewAnswer({ lease: alice, conversationId })).toBe('做好了')
    expect(await port.readNewAnswer({ lease: bob, conversationId })).toBeNull()
    chats.port.readLatestAnswer = async () => ({ ok: true, data: { status: 'found', text: '上次的', turnId: null } })
    expect(await port.readNewAnswer({ lease: alice, conversationId })).toBeNull()
  })

  it('only forwards the receipt of the attached request, turn and original sign-in', async () => {
    const chats = createFakeHostedChatPort({ origin: 'automation', lease: alice })
    const subscribe = chats.port.subscribe
    const events: AutomationConversationEvent[] = []
    chats.port.subscribe = listener => subscribe(event => {
      if (event.type === 'completed') {
        listener({ ...event, clientRequestId: 'earlier', answer: '上一条' })
        listener({ ...event, turnId: 'earlier', answer: '上一轮' })
        listener({ ...event, sessionRevision: bob.sessionRevision, answer: '另一次登录' })
      }
      listener(event)
    })
    const port = createHostedConversations(() => chats.port, { pathOf: async () => null })
    port.subscribe(event => events.push(event))
    const opened = await port.open({ lease: alice, title: '日报', providerId: 'codex', folderId: null })
    if (!opened.ok) throw new Error(opened.reason)
    await port.send({ lease: alice, conversationId: opened.conversationId, clientRequestId: number, text: '做日报' })
    chats.changeLease(null)
    expect(await port.stop({ lease: alice, conversationId: opened.conversationId })).toBe('unconfirmed')
    chats.turns[0].complete('这一条')
    expect(events).toMatchObject([{ type: 'turn-started' }, { type: 'completed', text: '这一条' }])
  })

  it('keeps listening for the matching closed receipt after an uncertain stop', async () => {
    const chats = createFakeHostedChatPort({ origin: 'automation', lease: alice })
    const subscribe = chats.port.subscribe
    chats.port.subscribe = listener => subscribe(event => {
      if (event.type === 'stopped') {
        listener({ ...event, toolClosed: false })
        listener({ ...event, turnId: 'earlier' })
      }
      listener(event)
    })
    const port = createHostedConversations(() => chats.port, { pathOf: async () => null })
    const events: AutomationConversationEvent[] = []
    const unsubscribe = port.subscribe(event => events.push(event))
    const opened = await port.open({ lease: alice, title: '日报', providerId: 'codex', folderId: null })
    if (!opened.ok) throw new Error(opened.reason)
    const ref = { lease: alice, conversationId: opened.conversationId }
    await port.send({ ...ref, clientRequestId: number, text: '做日报' })
    await port.stop({ ...ref, forQuit: true })
    expect(events).toMatchObject([
      { type: 'turn-started' },
      { type: 'stopped', clientRequestId: number, stillOpen: true },
      { type: 'stopped', clientRequestId: number, stillOpen: false },
    ])
    unsubscribe()
  })
})
