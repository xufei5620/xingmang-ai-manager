import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeNativeChatAdapter, type FakeNativeChatAdapter, type FakeNativeChatAdapterConfig } from '../fake-adapter.test-support'
import { createChatDomain, type NativeChatService } from '../service'
import { createHostedAgents } from '../../orchestration/hosted-agents'
import { createTeamworkService } from '../../orchestration/service'
import { createTaskRollbackService } from '../../task-rollback'
import type { ChatDomainEvent } from '../../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { createNativeChatIndexStore } from '../service-index'
import type { NativeChatRuntimeFactory } from '../service-model'
import { take } from '../service-scope'
import { mapErrorToNativeChatError } from '../types'
import { connectHostedChats } from './hosted-chats'
import type { HostedChatEvent, HostedChatOrigin, HostedChatPort, HostedChatSendInput } from './types'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const account: UiAccountLease = { siteId: 'xm', userId: 314, sessionRevision: 6 }

function fixture(config: FakeNativeChatAdapterConfig = {}, keepRecords?: number, beginTurn = async () => {}) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'xm-hosted-unit-')))
  const project = path.join(root, 'project')
  mkdirSync(project)
  writeFileSync(path.join(project, 'old.txt'), 'old')
  const adapters: FakeNativeChatAdapter[] = []
  const opened: Parameters<NativeChatRuntimeFactory>[0][] = []
  const hasForwarded = vi.fn(() => true)
  let lease: UiAccountLease | null = account
  const createRuntime: NativeChatRuntimeFactory = input => {
    const { providerId, conversationId } = input
    const adapter = createFakeNativeChatAdapter({ ...config, providerId: providerId === 'dsh' ? 'deepseek' : providerId })
    const open = adapter.openOrResumeSession
    adapter.openOrResumeSession = async request => {
      const session = await open({ ...request, nativeSessionId: request.nativeSessionId ?? 'native-' + conversationId })
      return { ...session, resumed: !!request.nativeSessionId }
    }
    if (conversationId) {
      adapters.push(adapter)
      opened.push(input)
    }
    return { adapter, beginTurn, endTurn: () => {}, hasForwarded, getSensitiveValues: () => [] }
  }
  const stores = { home: createNativeChatIndexStore(root), hidden: createNativeChatIndexStore(path.join(root, 'hidden')) }
  function build() {
    const domain = (store: keyof typeof stores): NativeChatService => createChatDomain({
      currentLease: () => lease, createRuntime, store: stores[store], chooseFolder: async () => project,
      listAccountModels: async () => config.options?.models?.map(model => model.id) ?? ['fake-model-standard'],
      keepRecords: store === 'hidden' ? keepRecords : undefined,
      defaultProjectPath: () => path.join(root, 'workspace'),
    })
    const home = domain('home')
    const chats = connectHostedChats({ currentLease: () => lease, home, hidden: domain('hidden') })
    cleanups.push(async () => { await chats.dispose(); await home.dispose() })
    return { home, chats }
  }
  cleanups.push(async () => { rmSync(root, { recursive: true, force: true }) })
  const { home, chats } = build()
  async function start(origin: HostedChatOrigin = 'teamwork', projectPath: string | null = project) {
    const port = chats.port(origin)
    const events: HostedChatEvent[] = []
    port.subscribe(event => events.push(event))
    const { conversationId } = take(await port.open({ lease: account, providerId: 'codex', projectPath, permission: 'ask' }))
    function input(clientRequestId = 'one'): HostedChatSendInput {
      return { lease: account, conversationId, clientRequestId, text: '整理一下', permission: 'ask-every-write' }
    }
    async function until(type: HostedChatEvent['type']) {
      return vi.waitFor(() => events.find(event => event.type === type) ?? Promise.reject(new Error(type)), { timeout: 5000, interval: 5 })
    }
    return { port, events, conversationId, input, until, ref: { lease: account, conversationId } }
  }
  return {
    root, project, stores, adapters, opened, home, chats, build, start, hasForwarded,
    signIn(next: UiAccountLease | null) { lease = next },
    async switchTo(next: UiAccountLease | null) {
      lease = next
      await chats.accountSwitched(home.accountSwitched())
    },
  }
}

function writeRequest(file: string) {
  return { approvalId: 'a1', toolName: 'write', summary: '写文件', arguments: { file_path: file, content: 'x' }, allowedDecisions: ['allow-once', 'deny'] as const }
}

describe('hosted chats', () => {
  it.each(['unknown', 'not-sent'] as const)('persists the final %s receipt from a real hosted plan turn', async (expected) => {
    const preparing = vi.fn(async () => {})
    if (expected === 'not-sent') preparing.mockImplementation(() => new Promise<void>(() => {}))
    const f = fixture({ defaultScript: { rejectWith: new Error('gone') }, closeReturnsFalse: expected === 'unknown', forceTerminateError: new Error('stuck') }, undefined, preparing)
    f.hasForwarded.mockReturnValue(false)
    const getLease = () => account
    const { recorder } = createTaskRollbackService({ rootDirectory: path.join(f.root, 'rollback'), getLease, trashItem: async () => undefined })
    const build = () => {
      const agents = createHostedAgents({ chats: f.chats.port('teamwork'), getLease, isOnline: () => true, platform: 'win32' })
      const sent = vi.spyOn(agents, 'send')
      const service = createTeamworkService({ rootDirectory: path.join(f.root, 'teamwork'), getLease, agents, recorder, resolveProject: async () => ({ folder: f.project, displayName: '项目' }) })
      cleanups.push(() => service.dispose())
      return { service, sent }
    }
    const { service, sent } = build()
    const conversationId = 'plan'
    const created = await service.domain.create({ conversationId, clientRequestId: 'request', projectId: 'project', coordinatorProviderId: 'codex', permissionMode: 'ask', text: '列一份清单' })
    if (!created.ok) throw new Error(created.error.code)
    await vi.waitFor(() => expect(preparing).toHaveBeenCalled(), { timeout: 5000 })
    if (expected === 'not-sent') expect(await service.domain.stop({ teamworkId: created.data.teamworkId })).toMatchObject({ ok: true })
    expect(sent).toHaveBeenCalledTimes(1)
    expect(await sent.mock.results[0].value).toMatchObject({ outcome: expected })
    await service.dispose()
    const reopened = build()
    const result = await reopened.service.domain.getByConversation({ conversationId })
    expect(result).toMatchObject({ ok: true, data: { status: 'plan-failed', planMayHaveCharged: expected === 'unknown' } })
    if (expected === 'unknown') expect(result).toMatchObject({ data: { startBlockedReason: expect.stringContaining('未能确认') } })
    expect(f.adapters.flatMap((adapter) => adapter.getCalls().sendMessage)).toHaveLength(expected === 'unknown' ? 1 : 0)
    expect(reopened.sent).not.toHaveBeenCalled()
  })

  it('keeps the request receipt when a hosted model rejects the turn before any text', async () => {
    const f = fixture({ defaultScript: { deltas: [], emitTurnFailed: mapErrorToNativeChatError({ statusCode: 402 }) } })
    const { port, input, until } = await f.start()
    expect(await port.send(input())).toMatchObject({ outcome: 'accepted' })
    const event = await until('failed')
    expect(event).toMatchObject({ requestSent: true, error: { code: 'MODEL_TEMPORARILY_UNAVAILABLE' } })
    expect(event).not.toHaveProperty('sendUnconfirmed')
  })

  it.each(['failed', 'stopped'] as const)('marks a %s group turn before returning an unknown send receipt', async type => {
    const f = fixture({
      onSendMessage: ({ signal }) => {
        if (type === 'failed') throw new Error('gone')
        return new Promise<void>((_, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
        })
      },
    })
    const { port, input, ref, events } = await f.start('group')
    const sending = port.send(input())
    if (type === 'stopped') {
      await vi.waitFor(() => expect(f.adapters[0]?.getCalls().sendMessage).toHaveLength(1), { timeout: 5000, interval: 10 })
      take(await port.stop(ref))
    }
    expect(await sending).toMatchObject({ outcome: 'unknown' })
    expect(events.at(-1)).toMatchObject({ type, sendUnconfirmed: true, requestSent: true, hasProgress: true, toolClosed: true })
    expect(f.adapters[0].getCalls().sendMessage).toHaveLength(1)
  })

  it('sends once, keeps this permission out of the settings, and ends each turn with one event after the tool is gone', async () => {
    const f = fixture({ defaultScript: { deltas: ['好', '了'], completionText: '好了' } })
    const { port, events, input, until, ref } = await f.start('automation')
    const sent = await port.send(input())
    expect(sent.outcome).toBe('accepted')
    expect(await until('completed')).toMatchObject({ clientRequestId: 'one', origin: 'automation', answer: '好了', toolClosed: true })
    expect(port.getActiveTurnCount()).toBe(0)
    expect(await port.send(input())).toEqual(sent)
    expect(await port.send({ ...input(), permission: 'ask' })).toMatchObject({ outcome: 'not-sent', error: { code: 'INVALID_INPUT' } })
    expect(f.opened).toMatchObject([{ askBeforeEveryWrite: true }])
    expect(events.map(event => event.type)).toEqual(['turn-started', 'text', 'completed'])
    expect(take(await port.readLatestAnswer(ref))).toMatchObject({ status: 'found' })
    // A new number works as soon as the last event is out.
    expect(await port.send({ ...input('two'), permission: 'full-access' })).toMatchObject({ outcome: 'accepted' })
    await vi.waitFor(() => expect(port.getActiveTurnCount()).toBe(0))
    expect(take(await f.home.listConversations()).items).toMatchObject([{ conversationId: ref.conversationId, permissionMode: 'ask' }])
  })

  it('keeps teamwork and group chats out of the list and the events of the home page', async () => {
    const f = fixture()
    const seen: ChatDomainEvent[] = []
    f.home.subscribe(event => seen.push(event))
    for (const origin of ['teamwork', 'group'] as const) {
      const { port, input, until } = await f.start(origin)
      await port.send(input())
      await until('completed')
    }
    expect(seen).toEqual([])
    expect(take(await f.home.listConversations()).items).toEqual([])
    expect((await f.stores.home.read(account)).conversations).toEqual([])
    expect((await f.stores.hidden.read(account)).conversations).toHaveLength(2)
  })

  it('takes no new message from anybody while held, and lets everybody go together', async () => {
    const f = fixture()
    const ports = await Promise.all((['automation', 'remote', 'teamwork', 'group'] as const).map(origin => f.start(origin)))
    const letGo = f.chats.holdNewTurns('released')
    for (const { port, input } of ports) expect(await port.send(input())).toMatchObject({ outcome: 'not-sent' })
    const own = take(await f.home.createConversation({ providerId: 'codex', permissionMode: 'ask' })).conversationId
    const sending = { conversationId: own, clientRequestId: 'home', text: '你好' }
    expect(await f.home.sendMessage(sending)).toMatchObject({ ok: false })
    letGo()
    for (const { port, input } of ports) expect(await port.send(input())).toMatchObject({ outcome: 'accepted' })
    take(await f.home.sendMessage(sending))
  })

  it('does nothing for an account that is no longer signed in, before and after anybody is told', async () => {
    const f = fixture()
    const next = { ...account, userId: 315, sessionRevision: 7 }
    const { port, input, ref } = await f.start('automation')
    const calls = () => Promise.all([
      port.open({ lease: account, providerId: 'codex', projectPath: f.project, permission: 'ask' }),
      port.stop(ref), port.close(ref), port.readLatestAnswer(ref),
      port.respondApproval({ ...ref, requestId: 'x', decision: 'deny' }), port.resume({ ...ref, projectPath: f.project }),
    ])
    for (const change of [() => f.signIn(next), () => f.switchTo(next)]) {
      await change()
      expect(await port.send(input())).toMatchObject({ outcome: 'not-sent', error: { code: 'ACCOUNT_SWITCHED' } })
      for (const result of await calls()) expect(result).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    }
    expect(f.adapters).toHaveLength(0)
    expect(take(await f.home.listConversations()).items).toEqual([])
    expect((await f.stores.home.read(next)).conversations).toEqual([])
    await f.switchTo(null)
    expect(await port.send(input())).toMatchObject({ outcome: 'not-sent', error: { code: 'UNAUTHENTICATED' } })
  })

  it('gives full paths for a plain write, passes on the reason of a denial, and never shows the paths to the interface', async () => {
    const f = fixture()
    const target = path.join(f.project, 'old.txt')
    const g = fixture({ defaultScript: { requireApproval: writeRequest('old.txt') } })
    const { port, until, input, ref } = await g.start('remote')
    const seen: ChatDomainEvent[] = []
    g.home.subscribe(event => seen.push(event))
    await port.send(input())
    const opened = await until('approval-opened')
    expect(opened).toMatchObject({ writeTargets: [{ absolutePath: target.replace(f.root, g.root), change: 'modify' }] })
    if (opened.type !== 'approval-opened') return
    expect(seen.length).toBeGreaterThan(0)
    expect(JSON.stringify(seen)).not.toContain(g.root)
    const { requestId } = opened.request
    expect(await port.respondApproval({ ...ref, requestId, decision: 'deny', reason: 'x'.repeat(2001) })).toMatchObject({ ok: false })
    take(await port.respondApproval({ ...ref, requestId, decision: 'deny', reason: '写到副本里' }))
    await until('completed')
    expect(g.adapters[0].getCalls().respondApproval).toMatchObject([{ decision: 'deny', reason: '写到副本里' }])
  })

  it('marks a refusal confirmed as soon as the matching receipt arrives while the turn is still running', async () => {
    const f = fixture({ defaultScript: { requireApproval: writeRequest('../outside.txt') } })
    const { port, until, input, ref } = await f.start('group')
    await port.send(input())
    const opened = await until('approval-opened')
    if (opened.type !== 'approval-opened') throw new Error('missing approval')
    const { requestId } = opened.request
    // Keep the turn open instead of ending it as soon as the fake receives a denial.
    vi.spyOn(f.adapters[0], 'respondApproval').mockImplementationOnce(async ({ approvalId, decision }) =>
      ({ approvalId, decision, accepted: true }))
    take(await port.respondApproval({ ...ref, requestId, decision: 'deny', reason: '请在当前文件夹继续' }))
    expect(await until('request-closed')).toMatchObject({ requestId, confirmed: true })
    expect(port.getActiveTurnCount()).toBe(1)
    take(await port.stop(ref))
  })

  it.each([
    ['a command', { ...writeRequest(''), toolName: 'bash', arguments: { command: 'git status' } }, true],
    ['a write outside the project', writeRequest('../outside.txt'), false],
    ['a deletion', { ...writeRequest('old.txt'), toolName: 'delete' }, null],
  ])('gives no paths for %s', async (_name, requireApproval, complete) => {
    const f = fixture({ defaultScript: { requireApproval } })
    const { port, until, input, ref } = await f.start()
    await port.send(input())
    const event = await until('approval-opened')
    if (event.type !== 'approval-opened') return
    expect(event.writeTargets).toBeNull()
    if (complete !== null) expect(event.request.approval.complete).toBe(complete)
    if (complete === false) {
      expect(await port.respondApproval({ ...ref, requestId: event.request.requestId, decision: 'allow-once' })).toMatchObject({ ok: false })
    }
  })

  it('reports a stop with its progress when the account changes in the middle of a turn', async () => {
    const f = fixture({ defaultScript: { requireApproval: writeRequest('new.txt') } })
    const { port, events, until, input } = await f.start()
    await port.send(input())
    await until('approval-opened')
    expect(f.chats.getActiveTurnCount()).toBe(1)
    await f.switchTo({ ...account, sessionRevision: 7 })
    const last = events.slice(-2)
    expect(last).toMatchObject([{ type: 'stopped', clientRequestId: 'one', toolClosed: true }, { type: 'account-reset', lease: { sessionRevision: 7 } }])
    expect(f.chats.getActiveTurnCount()).toBe(0)
  })

  it('tells what certainly was not sent from what may have been, and says so if the tool cannot be closed', async () => {
    const f = fixture({ defaultScript: { rejectWith: new Error('gone') }, closeReturnsFalse: true, forceTerminateError: new Error('stuck') })
    const { port, input, ref } = await f.start()
    expect(await port.send(input())).toMatchObject({ outcome: 'unknown' })
    expect(await port.send(input())).toMatchObject({ outcome: 'unknown' })
    expect(f.adapters).toHaveLength(1)
    const stopped = take(await port.stop(ref))
    expect(stopped).toEqual({ stoppedTurnId: null, toolClosed: false })
    // A second tool would work on the same files as the one that is still there.
    expect(await port.send(input('two'))).toMatchObject({ outcome: 'not-sent' })
    expect(f.adapters).toHaveLength(1)

    const g = fixture({ openError: new Error('not started') })
    g.hasForwarded.mockReturnValue(false)
    const other = await g.start()
    expect(await other.port.send(other.input())).toMatchObject({ outcome: 'not-sent' })
    expect(await other.port.send(other.input())).toMatchObject({ outcome: 'not-sent' })
    expect(g.adapters).toHaveLength(2)
  })

  it('continues after a restart only with the folder it was opened with', async () => {
    const f = fixture()
    const { port, input, until, ref } = await f.start()
    await port.send(input())
    await until('completed')
    await f.chats.dispose()
    const again = f.build().chats.port('teamwork')
    expect(await again.send(input('two'))).toMatchObject({ outcome: 'not-sent', error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    const other = path.join(f.root, 'other')
    mkdirSync(other)
    for (const projectPath of [other, null, 'project']) {
      expect(await again.resume({ ...ref, projectPath })).toMatchObject({ ok: false })
    }
    expect(take(await again.resume({ ...ref, projectPath: f.project }))).toMatchObject({ lastStopReason: null })
    expect(await again.send(input())).toMatchObject({ outcome: 'accepted' })
    expect(await again.send(input('two'))).toMatchObject({ outcome: 'accepted' })
    expect(f.adapters).toHaveLength(2)
    expect(f.adapters[1].getCalls().openOrResumeSession).toMatchObject([{ nativeSessionId: 'native-' + ref.conversationId }])
  })

  it.each(['group', 'teamwork', 'automation'] as const)('continues an unbound Flash session after a %s restart', async origin => {
    const modelId = 'deepseek-v4-flash'
    const current = 'deepseek-flash'
    const models = [modelId].map(id => ({ id, displayName: id, isDefault: true, supportsImages: true, supportsReasoningEffort: false }))
    const f = fixture({ options: { models } })
    const port = f.chats.port(origin)
    const place = { lease: account, projectPath: f.project }
    const { conversationId } = take(await port.open({ ...place, providerId: 'dsh', permission: 'ask', modelId }))
    const input = { lease: account, conversationId, permission: 'ask', text: '请继续', clientRequestId: 'one' } as const
    async function sendAndWait(target: HostedChatPort, request: HostedChatSendInput) {
      const completed = new Promise<HostedChatEvent>(resolve => {
        const unsubscribe = target.subscribe(event => {
          if ((event.type === 'completed' || event.type === 'failed' || event.type === 'stopped') &&
              event.clientRequestId === request.clientRequestId && event.conversationId === request.conversationId) {
            unsubscribe()
            resolve(event)
          }
        })
      })
      const sent = await target.send(request)
      expect(sent).toMatchObject({ outcome: 'accepted' })
      expect(await completed).toMatchObject({ type: 'completed', toolClosed: true })
      return sent
    }
    await sendAndWait(port, input)
    await f.chats.dispose()
    await f.home.dispose()
    const store = origin === 'automation' ? f.stores.home : f.stores.hidden
    const [before] = (await store.read(account)).conversations
    expect(before).toMatchObject({ conversationId, modelId, nativeSessionId: 'native-' + conversationId })
    expect(before).not.toHaveProperty('deepSeekGroupHash')
    models[0] = { ...models[0], id: current, displayName: current }
    const restarted = f.build().chats.port(origin)
    take(await restarted.resume({ ...place, conversationId }))
    const sent = await sendAndWait(restarted, { ...input, clientRequestId: 'two' })
    expect(await restarted.send({ ...input, clientRequestId: 'two' })).toEqual(sent)
    expect(f.adapters).toHaveLength(2)
    expect(f.adapters[1].getCalls().sendMessage).toMatchObject([{ modelId: current, nativeSessionId: before.nativeSessionId }])
  })

  it('says that it cannot read an answer from before the restart, instead of that there was none', async () => {
    const f = fixture()
    const { port, input, until, ref } = await f.start()
    expect(take(await port.readLatestAnswer(ref))).toEqual({ status: 'none' })
    const unused = await f.start()
    await port.send(input())
    await until('completed')
    await f.chats.dispose()
    const again = f.build().chats.port('teamwork')
    for (const [{ conversationId }, status] of [[ref, 'unreadable'], [unused.ref, 'none']] as const) {
      const place = { lease: account, conversationId }
      take(await again.resume({ ...place, projectPath: f.project }))
      expect(take(await again.readLatestAnswer(place))).toEqual({ status })
    }
  })

  it('lets nobody but the sender stop a turn or answer for it', async () => {
    const f = fixture({ defaultScript: { requireApproval: writeRequest('new.txt') } })
    const { port, input, until, ref } = await f.start('teamwork')
    await port.send(input())
    const opened = await until('approval-opened')
    if (opened.type !== 'approval-opened') return
    const group = f.chats.port('group')
    const answer = { ...ref, requestId: opened.request.requestId, decision: 'deny' as const }
    expect(take(await group.getPendingRequest(ref))).toBeNull()
    expect(await group.respondApproval(answer)).toMatchObject({ ok: false, error: { code: 'INTERACTIVE_REQUEST_EXPIRED' } })
    for (const end of [group.stop, group.close]) expect(await end(ref)).toMatchObject({ ok: false, error: { code: 'TURN_NOT_RUNNING' } })
    expect(port.getActiveTurnCount()).toBe(1)
    expect(take(await port.getPendingRequest(ref))).toMatchObject({ requestId: answer.requestId })
    take(await port.respondApproval(answer))
    await until('completed')
  })

  it('shows a hidden origin what was picked on the home page, without using the selection up', async () => {
    const f = fixture()
    const { folder } = take(await f.home.selectProjectFolder())
    if (!folder) throw new Error('nothing picked')
    const port = f.chats.port('teamwork')
    const input = { lease: account, folderId: folder.folderId }
    for (let time = 0; time < 2; time += 1) {
      expect(take(await port.inspectFolder(input))).toEqual({ projectPath: f.project, displayName: folder.displayName })
    }
    expect(take(await port.inspectFolder({ lease: account, folderId: null })).projectPath).toBe(path.join(f.root, 'workspace'))
    expect(await port.inspectFolder({ lease: account, folderId: 'unknown' })).toMatchObject({ ok: false })
    expect(await f.home.createConversation({ providerId: 'codex', permissionMode: 'ask', projectFolderId: folder.folderId })).toMatchObject({ ok: true })
    // Used up by that conversation, so nobody else may take it from here.
    expect(await port.inspectFolder(input)).toMatchObject({ ok: false })
  })

  it('gives a folder kept from an earlier start a new id, unless it is gone or belongs to another login', async () => {
    const f = fixture()
    const port = f.chats.port('teamwork')
    const { folderId } = take(await port.grantFolder({ lease: account, projectPath: f.project }))
    expect(take(await port.inspectFolder({ lease: account, folderId })).projectPath).toBe(f.project)
    expect(await port.grantFolder({ lease: account, projectPath: path.join(f.root, 'gone') })).toMatchObject({ ok: false })
    await f.switchTo({ ...account, sessionRevision: 8 })
    expect(await port.grantFolder({ lease: account, projectPath: f.project })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
  })

  it('shows a picked folder to nobody but the login that picked it', async () => {
    const f = fixture()
    const { folder } = take(await f.home.selectProjectFolder())
    if (!folder) throw new Error('nothing picked')
    const port = f.chats.port('teamwork')
    for (const next of [{ ...account, userId: 315, sessionRevision: 7 }, { ...account, sessionRevision: 8 }]) {
      await f.switchTo(next)
      expect(await port.inspectFolder({ lease: account, folderId: folder.folderId })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
      expect(await port.inspectFolder({ lease: next, folderId: folder.folderId })).toMatchObject({ ok: false })
    }
  })

  it('tells of a new account only after the home page is ready for it as well', async () => {
    const f = fixture()
    const { events } = await f.start('automation')
    let ready = () => {}
    f.signIn({ ...account, sessionRevision: 9 })
    const switched = f.chats.accountSwitched(new Promise(resolve => { ready = resolve }))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(events).toEqual([])
    ready()
    await switched
    expect(events).toMatchObject([{ type: 'account-reset', lease: { sessionRevision: 9 } }])
  })

  it('hands over images by content and refuses anything else', async () => {
    const f = fixture()
    const { port, input } = await f.start('remote')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    expect(await port.send({ ...input(), images: [{ bytes: Buffer.from('no image') }] })).toMatchObject({ outcome: 'not-sent' })
    expect(await port.send({ ...input(), images: Array.from({ length: 9 }, () => ({ bytes: png })) })).toMatchObject({ outcome: 'not-sent' })
    expect(await port.send({ ...input(), images: [{ bytes: png }] })).toMatchObject({ outcome: 'accepted' })
    const [{ attachments }] = f.adapters[0].getCalls().sendMessage
    expect(attachments).toMatchObject([{ kind: 'image', mimeType: 'image/png' }])
    expect(await f.opened[0].resolveAttachment?.(attachments![0])).toMatchObject({ kind: 'image', bytes: png })
    // The picture belongs to the message, so the same number cannot carry another one.
    expect(await port.send(input())).toMatchObject({ outcome: 'not-sent', error: { code: 'INVALID_INPUT' } })
  })

  it('lets go of the oldest hidden conversations instead of refusing new ones', async () => {
    const f = fixture({}, 2)
    const store = f.stores.hidden
    await f.start()
    await f.chats.dispose()
    const { chats } = f.build()
    const port = chats.port('group')
    const ids: string[] = []
    for (let count = 0; count < 3; count++) {
      ids.push(take(await port.open({ lease: account, providerId: 'codex', projectPath: null, permission: 'ask' })).conversationId)
    }
    // What is still in use stays, even beyond the limit.
    expect((await store.read(account)).conversations.map(item => item.conversationId)).toEqual(ids)
    take(await port.close({ lease: account, conversationId: ids[1] }))
    const last = take(await port.open({ lease: account, providerId: 'codex', projectPath: null, permission: 'ask' })).conversationId
    expect((await store.read(account)).conversations.map(item => item.conversationId)).toEqual([ids[0], ids[2], last])
  })

  it('does not pass an older answer off as the result of a turn that has none', async () => {
    const f = fixture({ defaultScript: { requireApproval: writeRequest('new.txt'), completionText: '好了' } })
    const { port, events, input, until, ref } = await f.start()
    await port.send(input())
    const opened = await until('approval-opened')
    if (opened.type !== 'approval-opened') return
    take(await port.respondApproval({ ...ref, requestId: opened.request.requestId, decision: 'deny' }))
    await until('completed')
    expect(take(await port.readLatestAnswer(ref))).toMatchObject({ status: 'found' })
    await port.send(input('two'))
    await vi.waitFor(() => expect(events.filter(event => event.type === 'approval-opened')).toHaveLength(2))
    await port.stop(ref)
    expect(take(await port.readLatestAnswer(ref))).toEqual({ status: 'none' })
  })
})
