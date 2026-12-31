import { mkdirSync } from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatKeyQuotaExhaustedError, type ResolvedChatCredential } from '../chat-credential-coordinator'
import { bundledDeepSeekCodexModelCatalogSource, readBundledCodexModelCatalog } from '../codex-model-catalog'
import type { CodexhostHost } from '../codexhost-host'
import { networkAuthenticationMessage, networkFailureMessages } from '../network-failure'
import { ChatKeyDisabledError, createNewApiClient, NewApiNetworkError, type NewApiFetch } from '../new-api-client'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import { requireRelaySite, type RelayEndpointId } from '../relay-sites'
import { resolveCliCommand } from '../tool-installation'
import { nativeCliSingleLinkMessage } from '../trusted-native-cli'
import { createClaudeNativeChatAdapter } from './claude'
import { startClaudeLoopbackGateway } from './claude/loopback-gateway'
import { createCodexNativeChatAdapter } from './codex'
import { startCodexLoopbackGateway } from './codex/loopback-gateway'
import { createDeepSeekNativeChatAdapter } from './deepseek'
import { startDeepSeekLoopbackGateway } from './deepseek/loopback-gateway'
import { createLoopbackTurnGate } from './loopback-turn-gate'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { ChooseDeepSeekGroup } from './service'
import type { NativeChatRuntimeFactory, ServiceProviderId } from './service-model'
import { createFakeNativeChatAdapter } from './fake-adapter.test-support'
import { connectHostedChats } from './internal/hosted-chats'
import type { HostedChatOrigin } from './internal/types'
import { createNativeChatAccountModels, createNativeChatRuntimeFactory } from './service-runtime'
import { safeAccountError } from './service-runtime-errors'
import { take } from './service-scope'
import { account, cleanUpServices, fixture as chatFixture } from './service.test-support'
import { mapErrorToNativeChatError, NativeChatAdapterError } from './types'

// Spy only on construction. Never start a CLI, execute a model or consult the actual account.
vi.mock('./codex', { spy: true })
vi.mock('./claude', { spy: true })
vi.mock('./deepseek', { spy: true })
vi.mock('../tool-installation', async (original) => ({
  ...await original<typeof import('../tool-installation')>(),
  resolveCliCommand: vi.fn(async () => { throw new Error('CLI disabled in fixture') }),
}))
vi.mock('../codex-model-catalog', { spy: true })

const xm: UiAccountLease = { siteId: 'xm', userId: 5, sessionRevision: 12 }
const legacy: UiAccountLease = { ...xm, siteId: 'api' }
const request = { requestId: 'turn-a', modelId: 'gpt-test' }
const secret = 'test-only-private-credential'
const group = 'test-group'

function fixture(providerId: ServiceProviderId = 'codex', lease = xm, conversationId: string | null = 'conv-1', catalog?: string) {
  const modelId = { codex: 'gpt-test', claude: 'claude-test', dsh: 'deepseek-flash' }[providerId]
  const state: { lease: UiAccountLease | null; live: boolean; line: RelayEndpointId } = {
    lease: { ...lease }, live: true, line: 'primary',
  }
  const credential: ResolvedChatCredential = {
    userId: lease.userId, group, apiKey: secret, keyName: 'private-name', keyId: 4, keyCreated: true, models: [modelId],
  }
  const resolveCredential = vi.fn(async (_group: string) => credential)
  const resolveGroup = vi.fn(async (): Promise<string | null> => group)
  const latestBalance = vi.fn<() => { quota: number; quotaPerUnit: number; readAt: number } | null>().mockReturnValue(null)
  const listAccountModels = vi.fn(async () => [modelId])
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response('ok'))
  const codexhostHost: CodexhostHost = {
    bundlePath: 'fake',
    subscribe: () => () => undefined,
    check: vi.fn<CodexhostHost['check']>().mockResolvedValue({ status: 'ready', engine: 'deepseek', models: [] }),
    open: vi.fn(), resume: vi.fn(), close: vi.fn(), send: vi.fn(), stop: vi.fn(), ping: vi.fn(),
    getState: vi.fn(), dispose: vi.fn(), deleteSession: vi.fn(), forceTerminateSession: vi.fn(),
    quiesce: vi.fn(), suspendForQuit: vi.fn(), resumeAfterAbortedQuit: vi.fn(),
    respondApproval: vi.fn(), respondQuestion: vi.fn(),
  }
  const factory = createNativeChatRuntimeFactory({
    currentLease: () => state.lease, coordinator: { resolveCredential }, listAccountModels, resolveGroup, latestBalance,
    codexhostHost, windowsExecutionMode: 'trusted-only', userDataPath: 'fixture-root', fetchImpl, bundledDeepSeekCodexModelCatalogPath: catalog,
    routes: { lines: () => ({
      solov: { line: state.line, settled: true }, 'solov-api': { line: state.line, settled: true },
    }) },
  })
  const runtime = factory({ lease, providerId, conversationId, isCurrent: () => state.live })
  const codex = vi.mocked(createCodexNativeChatAdapter).mock.lastCall?.[0]
  const claude = vi.mocked(createClaudeNativeChatAdapter).mock.lastCall?.[0]
  const deepseek = vi.mocked(createDeepSeekNativeChatAdapter).mock.lastCall?.[0]
  const resolve = async () => {
    switch (providerId) {
      case 'codex': return codex!.resolveUpstream()
      case 'claude': return (await claude!.resolveCredentials())!
      case 'dsh': return deepseek!.resolveUpstream({ purpose: 'request', modelId })
    }
  }
  return {
    factory, runtime, state, resolveCredential, resolveGroup, listAccountModels, resolve, credential, fetchImpl, latestBalance,
    codexhostHost, codex, claude, deepseek, turn: { ...request, modelId },
  }
}

afterEach(cleanUpServices)
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('native chat runtime', () => {
  function workspaceRuntime(provider: ServiceProviderId) {
    const tool = fixture(provider, account)
    tool.resolveCredential.mockResolvedValue({ ...tool.credential, models: ['fake-model-standard'] })
    const latest = () => {
      switch (provider) {
        case 'codex': return vi.mocked(createCodexNativeChatAdapter).mock.lastCall![0]
        case 'claude': return vi.mocked(createClaudeNativeChatAdapter).mock.lastCall![0]
        case 'dsh': return vi.mocked(createDeepSeekNativeChatAdapter).mock.lastCall![0]
      }
    }
    const createRuntime: NativeChatRuntimeFactory = input => {
      const runtime = tool.factory(input)
      const adapter = createFakeNativeChatAdapter({ providerId: provider === 'dsh' ? 'deepseek' : provider })
      return { ...runtime, adapter }
    }
    return { createRuntime, latest }
  }

  async function sendHosted(provider: ServiceProviderId, origin: HostedChatOrigin, selectFolder = false) {
    const { createRuntime, latest } = workspaceRuntime(provider)
    const home = chatFixture({}, { createRuntime })
    const hidden = chatFixture({}, { createRuntime })
    const chats = connectHostedChats({ currentLease: () => account, home: home.chat, hidden: hidden.chat })
    const port = chats.port(origin)
    const permission = 'ask-every-write'
    const projectPath = selectFolder ? take(await port.inspectFolder({ lease: account, folderId: null })).projectPath : null
    const { conversationId } = take(await port.open({ lease: account, providerId: provider, permission, projectPath }))
    const input = home.input(conversationId)
    expect(await port.send({ ...input, lease: account, permission })).toMatchObject({ outcome: 'accepted' })
    await Promise.all([home.idle(), hidden.idle()])
    return { home, input, options: latest() }
  }

  describe.each(['remote', 'automation'] as const)('%s conversations', origin => {
    it.each(['codex', 'claude', 'dsh'] as const)('protects the default workspace for %s without changing the message or write permission', async provider => {
      const { home, input, options } = await sendHosted(provider, origin)
      expect(options.workspaceNotice).toMatch(/其他对话.*新建.*换.*名.*覆盖.*明确指定/)
      if (provider === 'codex') expect(options).toMatchObject({ askBeforeEveryWrite: true })
      expect((await home.read(input.conversationId)).messages[0].content).toBe(input.text)
      expect(JSON.stringify([home.events, await home.store.read(account)])).not.toContain(options.workspaceNotice)
    })

    it('omits the notice when the same folder was explicitly selected', async () => {
      expect((await sendHosted('codex', origin, true)).options.workspaceNotice).toBeUndefined()
    })
  })

  it.each(['group', 'teamwork'] as const)('keeps the workspace notice out of hidden %s turns', async origin => {
    expect((await sendHosted('codex', origin)).options.workspaceNotice).toBeUndefined()
  })

  it.each(['codex', 'claude', 'dsh'] as const)('protects the shared workspace in new %s chats across restarts without changing the message or old chats', async provider => {
    const { createRuntime, latest } = workspaceRuntime(provider)
    const f = chatFixture({}, { createRuntime })
    const id = await f.create(provider)
    take(await f.send(id))
    await f.idle()
    const notice = latest().workspaceNotice
    expect(notice).toMatch(/其他对话.*新建.*换.*名.*覆盖.*明确指定/)
    expect((await f.read(id)).messages[0].content).toBe(f.input(id).text)
    expect(JSON.stringify([f.events, await f.store.read(account)])).not.toContain(notice)
    await f.chat.dispose()
    const next = f.build()
    take(await next.sendMessage(f.input(id, 'next')))
    expect(latest().workspaceNotice).toBe(notice)
    await next.dispose()

    // Pre-upgrade references were plain UUIDs. Loading one must not opt it in.
    await f.store.update(account, draft => {
      draft.conversations[0].projectFolder = {
        folderId: '10d52f3f-8aec-4093-8d22-bf692e51b61a', displayName: '默认工作目录', isDefaultWorkspace: true,
      }
    })
    const old = f.build()
    take(await old.sendMessage(f.input(id, 'old')))
    expect(latest().workspaceNotice).toBeUndefined()
    await old.dispose()

    // A chosen folder can have exactly the same name as the default.
    const chosen = path.join(f.root, '默认文件夹')
    mkdirSync(chosen)
    // Each fake CLI starts at session 1, so use a fresh index for the second conversation.
    const project = chatFixture({}, { createRuntime, chooseFolder: async () => chosen })
    const folder = take(await project.chat.selectProjectFolder()).folder!
    const selected = take(await project.chat.createConversation({ providerId: provider, permissionMode: 'ask', projectFolderId: folder.folderId }))
    take(await project.send(selected.conversationId))
    await project.idle()
    expect(latest().workspaceNotice).toBeUndefined()
  })

  it.each(['401：无效的令牌', '403：API_KEY_EXPIRED', '403：该令牌已过期', '403：该令牌状态不可用'])(
    'keeps a confirmed model probe key refusal separate from tool configuration: %s', async refusal => {
      const f = fixture()
      f.resolveCredential.mockRejectedValueOnce(new Error(`模型查询失败，服务返回 ${refusal} (request id: private)`))
      const error = await f.runtime.beginTurn(f.turn).then(() => null, mapErrorToNativeChatError)
      expect(error).toMatchObject({
        code: 'TOOL_NOT_CONFIGURED', customerMessage: relayQuotaFailureMessages.keyInvalid, retryable: false, actionHint: 'retry',
      })
      expect(mapErrorToNativeChatError(error)).toEqual(error)
      expect(f.fetchImpl).not.toHaveBeenCalled()
      expect(f.runtime.getSensitiveValues()).toEqual([])
    },
  )

  it.each([
    '当前账号不可使用分组「private」',
    '模型查询失败，服务返回 403：无权访问 private 分组',
    '模型查询失败，服务返回 403：Group private has been deprecated',
  ])('reports a group refusal without the group name or a configuration prompt: %s', async message => {
    const f = fixture()
    f.resolveCredential.mockRejectedValueOnce(new Error(message))
    const error = await f.runtime.beginTurn(f.turn).then(() => null, mapErrorToNativeChatError)
    expect(error).toMatchObject({
      code: 'MODEL_UNAVAILABLE', customerMessage: '当前账号不能使用这个分组，请换一个分组或模型后重试。',
    })
    expect(error?.actionHint).not.toBe('configure-tool')
    expect(f.fetchImpl).not.toHaveBeenCalled()
    expect(f.runtime.getSensitiveValues()).toEqual([])
  })

  it('treats an empty result from the model probe as an unavailable model', async () => {
    const f = fixture()
    f.resolveCredential.mockRejectedValueOnce(new Error('当前 API Key 没有返回可用模型'))
    const error = await f.runtime.beginTurn(f.turn).then(() => null, mapErrorToNativeChatError)
    expect(error).toEqual(mapErrorToNativeChatError({ code: 'MODEL_UNAVAILABLE' }))
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it.each(['codex', 'claude', 'dsh'] as const)('returns the disabled key hint before starting %s without leaking the account error', async provider => {
    const f = fixture(provider)
    const error = new ChatKeyDisabledError()
    error.message += ' private'
    f.resolveCredential.mockRejectedValueOnce(error)
    const blocked = await f.runtime.beginTurn(f.turn).catch(mapErrorToNativeChatError)
    expect(blocked).toMatchObject({
      code: 'TOOL_NOT_CONFIGURED', customerMessage: '对话用的 API Key 被你停用了', retryable: false,
    })
    expect(f.fetchImpl).not.toHaveBeenCalled()
    expect(f.resolveCredential).toHaveBeenCalledTimes(1)
    // DeepSeek hands back which group it settled on. The others hand back nothing.
    const resumed = await f.runtime.beginTurn(f.turn)
    expect(resumed).toEqual(provider === 'dsh' ? { deepSeekGroupHash: expect.any(String) } : undefined)
  })

  it.each(['codex', 'claude', 'dsh'] as const)('uses only the current account and a recent balance for %s failures', async provider => {
    for (const owner of [xm, legacy]) {
      const f = fixture(provider, owner)
      await f.runtime.beginTurn(f.turn)
      const adapter = { codex: f.codex, claude: f.claude, dsh: f.deepseek }[provider]
      const context = () => adapter?.getQuotaContext?.()
      const quotaPerUnit = owner.siteId === 'api' ? 1 : 500000
      expect(context()).toEqual({ siteId: owner.siteId, keyTail: 'tial' })
      for (const [dollars, age, hasBalance] of [[12, 0, true], [0.01, 0, false], [0, 0, false], [12, 120000, undefined]] as const) {
        f.latestBalance.mockReturnValue({ quota: dollars * quotaPerUnit, quotaPerUnit, readAt: Date.now() - age })
        expect(context()).toEqual({ siteId: owner.siteId, hasBalance, keyTail: 'tial' })
      }
      f.state.lease = { ...owner, userId: owner.userId + 1 }
      f.latestBalance.mockClear()
      expect(context()).toEqual({ siteId: owner.siteId })
      expect(f.latestBalance).not.toHaveBeenCalled()
      expect(f.fetchImpl).not.toHaveBeenCalled()
    }
  })

  it.each([
    ['模型查询失败，服务返回 402', 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['模型查询失败，服务返回 403：订阅额度不足或未配置订阅', 'SUBSCRIPTION_LIMIT'],
    ['模型查询失败，服务返回 403：用户额度不足', 'MODEL_TEMPORARILY_UNAVAILABLE'],
    [relayQuotaFailureMessages.keyLimit, 'CHAT_ALLOWANCE_LIMIT'],
  ])('checks the existing balance before explaining a rejected credential lookup: %s', async (message, code) => {
    const f = fixture()
    f.latestBalance.mockReturnValue({ quota: 5000000, quotaPerUnit: 500000, readAt: Date.now() })
    f.resolveCredential.mockRejectedValueOnce(new Error(message))
    await expect(f.runtime.beginTurn(request)).rejects.toMatchObject({ code })
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it('shows the same safe key tail for a capped key before dispatch and in a failed turn', async () => {
    const f = fixture()
    f.resolveCredential.mockRejectedValueOnce(new ChatKeyQuotaExhaustedError('tial'))
    const before = await f.runtime.beginTurn(request).then(() => { throw new Error('Expected a quota refusal') }, mapErrorToNativeChatError)
    expect(before?.customerMessage).toContain('尾号 tial')
    await f.runtime.beginTurn(request)
    const refusal = { statusCode: 403, error: { code: 'pre_consume_token_quota_failed', message: 'private-body' } }
    const failed = mapErrorToNativeChatError(refusal, { quotaContext: f.codex?.getQuotaContext?.() })
    // A prepayment refusal does not prove the very last unit was spent.
    expect(before?.customerMessage).toContain('额度上限已用完')
    expect(failed.customerMessage).toContain('尾号 tial')
    expect(failed.customerMessage).toContain('剩余额度不足')
    expect(failed.customerMessage).not.toContain('已用完')
    expect(failed.customerMessage).toContain('改额度')
    expect(mapErrorToNativeChatError(failed)).toEqual(failed)
    expect(JSON.stringify([before, failed])).not.toMatch(/private|test-only/)
    f.runtime.endTurn(request.requestId)
    expect(f.codex?.getQuotaContext?.().keyTail).toBeUndefined()
  })

  it('starts every tool with the execution mode of this app', () => {
    const { codex } = fixture('codex')
    const { claude } = fixture('claude')
    expect([codex?.windowsExecutionMode, claude?.windowsExecutionMode]).toEqual(['trusted-only', 'trusted-only'])
  })

  async function localGateway(provider: ServiceProviderId) {
    const f = fixture(provider)
    const turnGate = createLoopbackTurnGate()
    const gateway = provider === 'claude'
      ? await startClaudeLoopbackGateway({
        turnGate, resolveCredentials: f.claude!.resolveCredentials, fetchImpl: f.claude!.fetchImpl,
      })
      : provider === 'codex'
        ? await startCodexLoopbackGateway({ turnGate, resolveUpstream: f.codex!.resolveUpstream })
        : await startDeepSeekLoopbackGateway({
          turnGate, resolveUpstream: () => f.deepseek!.resolveUpstream({ purpose: 'request', modelId: f.turn.modelId }),
        })
    return { f, turnGate, gateway }
  }

  const gatewayPaths = [
    ['codex', '/responses'], ['claude', '/v1/messages'], ['dsh', '/chat/completions'],
  ] as const

  it.each(gatewayPaths)('rejects network authentication pages before the %s tool sees them', async (provider, suffix) => {
    const localFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('outbound fetch disabled') }))
    const { f, turnGate, gateway } = await localGateway(provider)
    try {
      await f.runtime.beginTurn(f.turn)
      turnGate.openTurn(f.turn.requestId)
      const html = '<!doctype html><html>private-portal: 请先登录，用户额度不足</html>'
      const cases = [
        new Response(html, { headers: { 'content-type': 'text/html' } }),
        new Response(html, { status: 403, headers: { 'content-type': 'text/html' } }),
        new Response(html, { status: 401 }),
        new Response(html, { headers: { 'content-type': 'application/json' } }),
        new Response(null, { status: 302, headers: { location: 'https://private-portal.invalid/' } }),
        new Response(new ReadableStream({ start(controller) { controller.error(new Error('private-portal')) } }), { status: 407 }),
        new Error('net::ERR_PROXY_AUTH_REQUESTED'),
        new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
      ]
      for (const response of cases) {
        if (response instanceof Error) f.fetchImpl.mockRejectedValueOnce(response)
        else f.fetchImpl.mockResolvedValueOnce(response)
        const result = await localFetch(gateway.baseUrl + suffix, {
          method: 'POST', headers: { authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json' },
          redirect: 'error', signal: AbortSignal.timeout(5000), body: JSON.stringify({ model: f.turn.modelId, messages: [] }),
        })
        expect.soft(result.ok).toBe(false)
        expect.soft(result.headers.get('x-should-retry')).toBe('false')
        const failure = 'getLastObservedFailure' in gateway ? gateway.getLastObservedFailure('message') : gateway.getLastUpstreamError()
        expect.soft(failure).toMatchObject({ code: 'NETWORK_ERROR', message: networkAuthenticationMessage })
        expect.soft(JSON.stringify(failure) + await result.text()).not.toContain('private-portal')
      }
      expect(f.fetchImpl).toHaveBeenCalledTimes(cases.length)
      expect(f.fetchImpl.mock.calls.every(([, init]) => init?.redirect === (provider === 'dsh' ? 'manual' : 'error'))).toBe(true)
    } finally {
      f.runtime.endTurn(f.turn.requestId)
      await gateway.close()
      await f.runtime.adapter.close()
    }
  })

  it.each(gatewayPaths)('forwards one %s request through a real local gateway with a fake transport and rejects late requests', async (provider, suffix) => {
    const localFetch = globalThis.fetch
    const unexpected = vi.fn(async () => { throw new Error('outbound fetch disabled') })
    vi.stubGlobal('fetch', unexpected)
    const { f, turnGate, gateway } = await localGateway(provider)
    f.fetchImpl.mockImplementation(async () => Response.json({ id: 'ok' }))
    try {
      expect(new URL(gateway.baseUrl).hostname).toBe('127.0.0.1')
      const headers = { authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json' }
      const post = () => localFetch(gateway.baseUrl + suffix, {
        method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ model: f.turn.modelId, messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect((await post()).status).toBe(403)
      expect(f.resolveCredential).not.toHaveBeenCalled()
      await f.runtime.beginTurn(f.turn)
      turnGate.openTurn(f.turn.requestId)
      const result = await post()
      expect(result.status).toBe(200)
      expect(await result.text()).not.toContain(secret)
      const [url, init] = f.fetchImpl.mock.calls[0]
      expect(new URL(String(url)).pathname).toBe(provider === 'claude' ? suffix : '/v1' + suffix)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + secret)
      expect(JSON.stringify(init?.body)).not.toContain(secret)
      expect(f.runtime.lastRequestBytes?.()).toBe(Buffer.from(init?.body as string).byteLength)
      if (provider === 'claude') {
        await localFetch(gateway.baseUrl + '/v1/models', { headers, redirect: 'error', signal: AbortSignal.timeout(5000) })
      }
      f.runtime.endTurn(f.turn.requestId)
      // Even if the lower-level gate is still open, the service has revoked this turn.
      expect((await post()).ok).toBe(false)
      expect(f.fetchImpl).toHaveBeenCalledTimes(1)
      expect(unexpected).not.toHaveBeenCalled()
    } finally {
      await gateway.close()
      await f.runtime.adapter.close()
    }
  })

  it.each(['codex', 'claude', 'dsh'] as const)('opens the real %s adapter with a per-turn, revocable upstream resolver', async (provider) => {
    const f = fixture(provider)
    expect(f.runtime.adapter.providerId).toBe(provider === 'dsh' ? 'deepseek' : provider)
    await expect(f.resolve()).rejects.toMatchObject({ code: 'TURN_NOT_RUNNING' })
    expect(f.resolveCredential).not.toHaveBeenCalled()
    await f.runtime.beginTurn(f.turn)
    const family = provider === 'claude' ? 'claude' : 'codex'
    expect(await f.resolve()).toMatchObject({ apiKey: secret, baseUrl: requireRelaySite('solov', 'primary').providerBaseUrls[family] })
    f.state.line = 'direct'
    expect(await f.resolve()).toMatchObject({ apiKey: secret, baseUrl: requireRelaySite('solov', 'direct').providerBaseUrls[family] })
    expect(f.resolveCredential).toHaveBeenCalledExactlyOnceWith(group)
    expect(f.runtime.getSensitiveValues()).toEqual([secret])
    expect(JSON.stringify(f.runtime)).not.toContain(secret)
    f.runtime.endTurn('earlier')
    expect(f.runtime.getSensitiveValues()).toEqual([secret])
    f.runtime.endTurn(f.turn.requestId)
    await expect(f.resolve()).rejects.toMatchObject({ code: 'TURN_NOT_RUNNING' })
    expect(f.runtime.getSensitiveValues()).toEqual([])
    await f.runtime.adapter.close()
  })

  it('does not authorize a catalog-only runtime and gives the host only model metadata and an account scope', async () => {
    const f = fixture('dsh', legacy, null)
    const options = await f.runtime.adapter.readOptions()
    expect(options.models[0]).toMatchObject({ id: 'deepseek-flash', supportsImages: true })
    const check = vi.mocked(f.codexhostHost.check).mock.calls[0][0]
    expect(check.apiKey).toBeUndefined()
    await expect(f.runtime.beginTurn(f.turn)).rejects.toMatchObject({ code: 'CONVERSATION_NOT_FOUND' })
    expect(f.resolveCredential).not.toHaveBeenCalled()
    await f.runtime.adapter.close()
    const session = fixture('dsh', legacy)
    const init = await session.deepseek!.resolveRuntime({ purpose: 'session' })
    expect(init.harnessAccount).toMatchObject({
      userDataPath: 'fixture-root', source: 'xingmang-account', owner: { realmId: 'api-account', userId: '5' },
    })
    expect(init.harnessAccount?.isCurrent()).toBe(true)
    session.state.live = false
    expect(init.harnessAccount?.isCurrent()).toBe(false)
    expect(session.resolveCredential).not.toHaveBeenCalled()
    await session.runtime.adapter.close()
  })

  it('forwards the offered legacy Flash name through the local gateway without changing the model in the request', async () => {
    const f = fixture('dsh')
    const legacyId = 'deepseek-v4-flash'
    f.listAccountModels.mockResolvedValue([legacyId])
    f.resolveCredential.mockResolvedValue({ ...f.credential, models: [legacyId] })
    const options = await f.runtime.adapter.readOptions()
    expect(options.models).toMatchObject([{ id: legacyId, supportsImages: true }])
    const modelId = options.models[0].id
    const runtime = await f.deepseek!.resolveRuntime({ purpose: 'session' })
    expect(runtime.models).toMatchObject([{ id: modelId, supportsImages: true }])
    const turnGate = createLoopbackTurnGate()
    const gateway = await startDeepSeekLoopbackGateway({
      turnGate, allowedModels: [modelId],
      resolveUpstream: () => f.deepseek!.resolveUpstream({ purpose: 'request', modelId }),
    })
    try {
      await f.runtime.beginTurn({ ...f.turn, modelId })
      turnGate.openTurn(f.turn.requestId)
      gateway.setExpectedModel(modelId)
      f.fetchImpl.mockImplementation(async () => Response.json({ id: 'ok' }))
      const response = await fetch(gateway.baseUrl + '/chat/completions', {
        method: 'POST', headers: { authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'hi' }] }),
        redirect: 'error', signal: AbortSignal.timeout(5000),
      })
      expect(response.status).toBe(200)
      expect(f.fetchImpl).toHaveBeenCalledTimes(1)
      expect(JSON.parse(String(f.fetchImpl.mock.calls[0][1]?.body)).model).toBe(legacyId)
      await expect(f.resolve()).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
    } finally {
      f.runtime.endTurn(f.turn.requestId)
      await gateway.close()
      await f.runtime.adapter.close()
    }
  })

  it('shares verified Flash capabilities but picks the current site spelling on each lookup', async () => {
    const f = fixture('dsh', xm, 'conv-1', 'fixture-catalog')
    const oldId = 'deepseek-v4-flash'
    const id = 'deepseek-flash'
    vi.mocked(readBundledCodexModelCatalog).mockReturnValueOnce({
      models: [{
        slug: id, input_modalities: ['text'], context_window: 600,
        supported_reasoning_levels: [{ effort: 'high' }], default_reasoning_level: 'high',
      }], rejected: [],
    })
    f.listAccountModels.mockResolvedValueOnce([oldId]).mockResolvedValueOnce([oldId, id])
    expect((await f.runtime.adapter.readOptions()).models).toMatchObject([
      { id: oldId, supportsImages: false, contextWindowTokens: 600, defaultReasoningEffort: 'high' },
    ])
    expect((await f.runtime.adapter.readOptions()).models).toMatchObject([{ id, supportsImages: false }])
    expect(f.resolveCredential).not.toHaveBeenCalled()
    await f.runtime.adapter.close()
  })

  it('uses only verified bundled DeepSeek capabilities for offered models and stays conservative on missing data', async () => {
    const read = vi.mocked(readBundledCodexModelCatalog)
    read.mockReturnValueOnce({
      models: [{
        slug: 'deepseek-flash', context_window: 512, input_modalities: ['text', 'image'],
        supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }], default_reasoning_level: 'high',
      }, { slug: 'deepseek-v4-pro' }], rejected: [],
    })
    const f = fixture('dsh', xm, 'conv-1', 'fixture-catalog')
    const result = await f.runtime.adapter.readOptions()
    expect(read).toHaveBeenCalledExactlyOnceWith('fixture-catalog', bundledDeepSeekCodexModelCatalogSource.sha256)
    expect(result.models).toHaveLength(1)
    expect(result.models[0]).toMatchObject({
      id: 'deepseek-flash', supportsImages: true, contextWindowTokens: 512, defaultReasoningEffort: 'high',
    })
    expect(result.models[0].reasoningEfforts?.map((entry) => entry.id)).toEqual(['high', 'max'])
    await f.runtime.adapter.close()
    read.mockImplementationOnce(() => { throw new Error('digest mismatch') })
    const missing = fixture('dsh', xm, 'conv-2', 'missing')
    expect((await missing.runtime.adapter.readOptions()).models[0]).toMatchObject({
      supportsReasoningEffort: false, contextWindowTokens: null,
    })
    await missing.runtime.adapter.close()
  })

  it('reports the actual missing Claude binary as not installed before any gateway or credential use', async () => {
    vi.mocked(resolveCliCommand).mockRejectedValueOnce(new Error('未检测到 Claude Code'))
    const f = fixture('claude')
    await expect(f.runtime.adapter.readOptions()).rejects.toMatchObject({ code: 'TOOL_NOT_INSTALLED' })
    expect(f.resolveCredential).not.toHaveBeenCalled()
    await f.runtime.adapter.close()
  })

  it.each([['codex', 'Codex'], ['claude', 'Claude Code']] as const)('says what to do about a copy of %s that may not be run', async (providerId, name) => {
    vi.mocked(resolveCliCommand).mockRejectedValueOnce(new Error(nativeCliSingleLinkMessage))
    const f = fixture(providerId)
    await expect(f.runtime.adapter.readOptions()).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE', customerMessage: `请在星芒里重新安装 ${name}。`, retryable: false, actionHint: 'install-tool',
    })
    await f.runtime.adapter.close()
  })

  it('uses the right account and rechecks the model, group and key on each new turn', async () => {
    const f = fixture('codex', legacy)
    await f.runtime.beginTurn(request)
    expect((await f.resolve()).baseUrl).toBe(requireRelaySite('solov-api', 'primary').providerBaseUrls.codex)
    await expect(f.runtime.beginTurn(request)).rejects.toMatchObject({ code: 'TURN_ALREADY_RUNNING' })
    f.runtime.endTurn(request.requestId)
    f.resolveCredential.mockResolvedValueOnce({ ...f.credential, apiKey: 'next-private' })
    await f.runtime.beginTurn({ ...request, requestId: 'turn-b' })
    expect((await f.resolve()).apiKey).toBe('next-private')
    expect(f.resolveCredential).toHaveBeenCalledTimes(2)
    expect(f.resolveGroup).toHaveBeenCalledTimes(2)
    f.state.lease = xm
    await expect(f.resolve()).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' })
    expect(f.runtime.getSensitiveValues()).toEqual([])
  })

  function flashFixture(chooseDeepSeekGroup?: ChooseDeepSeekGroup, listUsableGroups?: () => Promise<{ name: string }[]>) {
    const old = 'deepseek-v4-flash'
    const current = 'deepseek-flash'
    const pro = 'deepseek-v4-pro'
    const offered = new Map([['Alpha', [old]], ['Beta', [pro]]])
    let owner = account
    const currentLease = () => owner
    const models = createNativeChatAccountModels({
      currentLease, chooseDeepSeekGroup,
      accountService: {
        getActiveSiteId: () => 'solov',
        listUsableGroups: listUsableGroups ?? (async () => [...offered.keys()].map(name => ({ name }))),
        listGroupModels: async name => offered.get(name) ?? [],
      },
    })
    const tool = fixture('dsh', account)
    const resolveCredential = vi.fn(async (group: string) => ({ ...tool.credential, group, models: offered.get(group) ?? [] }))
    const factory = createNativeChatRuntimeFactory({
      ...models, currentLease, coordinator: { resolveCredential }, codexhostHost: tool.codexhostHost, userDataPath: 'fixture-root',
      routes: { lines: () => ({ solov: { line: 'primary', settled: true }, 'solov-api': { line: 'primary', settled: true } }) },
    })
    const sent: string[] = []
    const files: string[][] = []
    const beforeAuthorization = vi.fn<() => void>()
    const text = Buffer.from('附件内容')
    const f = chatFixture({}, {
      ...models, currentLease,
      attachments: {
        codec: { decode: () => null }, readClipboardImage: async () => null, readClipboardFiles: async () => [],
        pickFiles: async () => [path.resolve('note.txt')], readLocalFile: async () => text,
        inspectFile: async () => ({ size: text.length, head: text }),
      },
      createRuntime(input) {
        if (input.conversationId) beforeAuthorization()
        const runtime = factory(input)
        const adapter = createFakeNativeChatAdapter({
          providerId: 'deepseek',
          onSendMessage: ({ modelId, attachments }) => {
            sent.push(String(modelId))
            files.push(attachments?.map(file => file.name) ?? [])
          },
        })
        // The guard reads the current account again when opening the session.
        return { ...runtime, adapter: { ...adapter, readOptions: runtime.adapter.readOptions } }
      },
    })
    return {
      ...f, old, current, pro, offered, sent, files, resolveCredential, tool, beforeAuthorization,
      signOut: () => { owner = { ...account, sessionRevision: 7 } },
    }
  }

  async function signedInWithGroupReply(reply: () => Response) {
    const retryOffProxy = vi.fn(async () => true)
    const fetchImpl = vi.fn<NewApiFetch>(async () => reply())
    fetchImpl.mockResolvedValueOnce(Response.json({ success: true, data: {
      access_token: 'fixture', user: { id: account.userId, username: 'fixture', group: 'default', role: 1 },
    } }))
    const client = createNewApiClient({ baseUrl: 'https://account.invalid', fetchImpl, retryOffProxy })
    await client.login({ username: 'fixture', password: 'fixture-only' })
    fetchImpl.mockClear()
    return { client, fetchImpl, retryOffProxy }
  }

  it.each([407, 403, 401, 200])('keeps the network sign-in hint from the group query through the catalog and first DeepSeek send (%i)', async status => {
    const { client, fetchImpl, retryOffProxy } = await signedInWithGroupReply(
      () => new Response(status === 407 ? null : '<html>private-portal</html>', { status }),
    )
    const models = createNativeChatAccountModels({
      currentLease: () => account,
      accountService: { getActiveSiteId: () => 'solov', listUsableGroups: client.listUsableGroups, listGroupModels: client.listGroupModels },
    })
    const home = chatFixture({}, { listAccountModels: models.listAccountModels })
    const catalog = take(await home.chat.listProviders())
    expect.soft(catalog.providers.map(item => item.unavailableReason)).toEqual(Array(3).fill(networkAuthenticationMessage))
    let connected = false
    const deepSeek = flashFixture(undefined, async () => connected ? [{ name: 'Alpha' }] : client.listUsableGroups())
    const result = await deepSeek.chat.createConversation({ providerId: 'dsh', permissionMode: 'ask' })
    const expected = { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: networkAuthenticationMessage } }
    expect.soft(result).toMatchObject(expected)
    connected = true
    const id = await deepSeek.create('dsh')
    connected = false
    const firstSend = await deepSeek.send(id)
    expect.soft(firstSend).toMatchObject(expected)
    expect(JSON.stringify([catalog, result, firstSend])).not.toContain('private-portal')
    expect(fetchImpl.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(Array(5).fill('/api/user/self/groups'))
    expect(retryOffProxy).not.toHaveBeenCalled()
    expect(deepSeek.resolveCredential).not.toHaveBeenCalled()
    expect(deepSeek.sent).toEqual([])
  })

  it.each([new Error('private-portal'), 'private-portal'])('recognizes a proxy challenge even if the group response body breaks without an error code (%#)', async cause => {
    const { client, fetchImpl, retryOffProxy } = await signedInWithGroupReply(() => new Response(new ReadableStream({
      start(controller) { controller.error(cause) },
    }), { status: 407 }))
    const f = flashFixture(undefined, client.listUsableGroups)
    const result = await f.chat.createConversation({ providerId: 'dsh', permissionMode: 'ask' })
    expect(result).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR', customerMessage: networkAuthenticationMessage } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(retryOffProxy).not.toHaveBeenCalled()
    expect(f.resolveCredential).not.toHaveBeenCalled()
  })

  async function oldFlash(choose: ChooseDeepSeekGroup) {
    const f = flashFixture(choose)
    const id = await f.create('dsh')
    take(await f.send(id))
    await f.idle()
    await f.chat.dispose()
    await f.store.update(account, draft => { delete draft.conversations[0].deepSeekGroupHash })
    f.resolveCredential.mockClear()
    f.offered.set('Beta', [f.current, f.pro])
    const restarted = f.build()
    take(await restarted.getConversation({ conversationId: id }))
    return { ...f, id, restarted, before: await f.store.read(account) }
  }

  it('resumes Flash exactly once across account renames and stops on ambiguous or changed payers after restart', async () => {
    const f = flashFixture()
    const { old, current, pro, offered, sent, files, resolveCredential, tool } = f
    const id = await f.create('dsh')
    take(await f.send(id))
    await f.idle()
    offered.set('Alpha', [old, current])
    const second = f.input(id, 'second')
    const result = await f.chat.sendMessage(second)
    expect(take(result)).toMatchObject({ accepted: true })
    await f.idle()
    expect(await f.chat.sendMessage(second)).toEqual(result)
    expect(sent).toEqual([old, current])
    expect(await f.read(id)).not.toHaveProperty('deepSeekGroupHash')
    const before = await f.store.read(account)
    expect(before.conversations[0]).toMatchObject({ modelId: current, deepSeekGroupHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(JSON.stringify(before)).not.toContain('Alpha')
    await f.chat.dispose()
    const restarted = f.build()
    take(await restarted.getConversation({ conversationId: id }))
    const { added } = take(await restarted.selectAttachments({ conversationId: id }))
    expect(added).toMatchObject([{ name: 'note.txt', kind: 'text' }])
    offered.set('Beta', [old, pro])
    for (const alpha of [[], [current]]) {
      offered.set('Alpha', alpha)
      const attempt = await restarted.sendMessage({ ...f.input(id, 'third'), attachments: added })
      expect(attempt).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE', customerMessage: expect.stringContaining('重新选择') } })
      expect(await f.store.read(account)).toEqual(before)
    }
    expect(sent).toEqual([old, current])
    expect(resolveCredential.mock.calls).toEqual([['Alpha'], ['Alpha']])
    take(await restarted.sendMessage({ ...f.input(id, 'selected'), modelId: pro, attachments: added }))
    await restarted.quiesce()
    expect(restarted.getActiveTurnCount()).toBe(0)
    expect(sent).toEqual([old, current, pro])
    expect(files).toEqual([[], [], ['note.txt']])
    expect(resolveCredential.mock.calls.at(-1)).toEqual(['Beta'])
    await tool.runtime.adapter.close()
  })

  it('offers a payer only to the old Flash conversation and sticks to that wire spelling across restarts', async () => {
    const choose = vi.fn<ChooseDeepSeekGroup>(async () => 'Alpha')
    const f = await oldFlash(choose)
    const { id, restarted, current, old, pro } = f
    const query = { providerId: 'dsh' }
    const globalOptions = () => restarted.getProviderOptions(query).then(take)
    expect((await globalOptions()).models.map(model => model.id)).toEqual([pro])
    const options = take(await restarted.getProviderOptions({ ...query, conversationId: id }))
    expect(options.models.map(model => model.id)).toEqual([current, pro])
    expect(options.selectedModelId).toBe(current)
    expect(JSON.stringify(options)).not.toMatch(/Alpha|Beta|deepSeekGroupHash/)
    expect((await globalOptions()).models.map(model => model.id)).toEqual([pro])
    expect(take(await restarted.getDefaults(query)).modelId).toBe(pro)
    expect(await restarted.createConversation({ ...query, modelId: current, permissionMode: 'ask' }))
      .toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    expect(choose).not.toHaveBeenCalled()
    expect(f.resolveCredential).not.toHaveBeenCalled()
    const next = f.input(id, 'second')
    const result = take(await restarted.sendMessage(next))
    expect(take(await restarted.sendMessage(next))).toEqual(result)
    await restarted.dispose()
    expect(choose).toHaveBeenCalledWith({ origin: 'home', groups: ['Alpha', 'Beta'], signal: expect.any(AbortSignal), modelId: current })
    expect(f.sent).toEqual([old, old])
    const saved = (await f.store.read(account)).conversations[0]
    expect(saved).toMatchObject({
      modelId: old, deepSeekGroupHash: expect.stringMatching(/^[0-9a-f]{64}$/), nativeSessionId: f.before.conversations[0].nativeSessionId,
    })
    expect(JSON.stringify(saved)).not.toMatch(/Alpha|Beta/)
    const again = f.build()
    take(await again.getConversation({ conversationId: id }))
    expect(take(await again.getProviderOptions({ ...query, conversationId: id })).selectedModelId).toBe(old)
    take(await again.sendMessage(f.input(id, 'third')))
    await again.dispose()
    f.offered.delete('Alpha')
    const moved = f.build()
    take(await moved.getConversation({ conversationId: id }))
    expect(await moved.sendMessage(f.input(id, 'moved'))).toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    expect(f.resolveCredential.mock.calls).toEqual([['Alpha'], ['Alpha']])
    expect(f.sent).toEqual([old, old, old])
    expect(choose).toHaveBeenCalledTimes(1)
    await f.tool.runtime.adapter.close()
  })

  it.each(['group', 'teamwork', 'automation'] as const)('uses the explicitly selected Flash payer for an old %s turn', async origin => {
    const choose = vi.fn<ChooseDeepSeekGroup>(async () => 'Beta')
    const f = await oldFlash(choose)
    let settled!: () => void
    const done = new Promise<void>(resolve => { settled = resolve })
    const result = await f.restarted.hosted.submitTurn(f.input(f.id, 'second'), origin, { onSettled: settled })
    expect(result).toMatchObject({ outcome: 'accepted' })
    await done
    expect(choose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin, groups: ['Alpha', 'Beta'] }))
    expect(f.sent).toEqual([f.old, f.current])
    expect(f.resolveCredential.mock.calls).toEqual([['Beta']])
    await f.tool.runtime.adapter.close()
  })

  it('can choose a payer for identical Flash names when no model is available to new conversations', async () => {
    const choose = vi.fn<ChooseDeepSeekGroup>(async () => 'Beta')
    const f = await oldFlash(choose)
    f.offered.set('Beta', [f.old])
    const query = { providerId: 'dsh' }
    expect(await f.restarted.getProviderOptions(query)).toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    expect(take(await f.restarted.getProviderOptions({ ...query, conversationId: f.id })).models).toMatchObject([{ id: f.old }])
    expect(choose).not.toHaveBeenCalled()
    take(await f.restarted.sendMessage(f.input(f.id, 'resumed')))
    await f.restarted.quiesce()
    expect(choose).toHaveBeenCalledTimes(1)
    expect(f.resolveCredential.mock.calls).toEqual([['Beta']])
    expect(f.sent).toEqual([f.old, f.old])
    await f.tool.runtime.adapter.close()
  })

  it('does not silently bind an unconfirmed payer if another group starts offering Flash before authorization', async () => {
    const choose = vi.fn<ChooseDeepSeekGroup>(async () => 'Beta')
    const f = await oldFlash(choose)
    f.offered.set('Beta', [f.pro])
    f.beforeAuthorization.mockImplementationOnce(() => { f.offered.set('Beta', [f.current, f.pro]) })
    const next = f.input(f.id, 'changed')
    expect(await f.restarted.sendMessage(next)).toMatchObject({
      ok: false, error: { code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'choose-other-payment', retryable: false },
    })
    expect(choose).not.toHaveBeenCalled()
    expect(f.resolveCredential).not.toHaveBeenCalled()
    expect(await f.store.read(account)).toEqual(f.before)
    take(await f.restarted.sendMessage(next))
    await f.restarted.quiesce()
    expect(choose).toHaveBeenCalledTimes(1)
    expect(f.resolveCredential.mock.calls).toEqual([['Beta']])
    await f.tool.runtime.adapter.close()
  })

  it('keeps the message and files unspent on canceled, unavailable or invalid payer choices', async () => {
    const choose = vi.fn<ChooseDeepSeekGroup>(async () => 'Beta')
      .mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('private reason')).mockResolvedValueOnce('Outside')
    const f = await oldFlash(choose)
    const { added } = take(await f.restarted.selectAttachments({ conversationId: f.id }))
    const request = { ...f.input(f.id, 'choice'), attachments: added }
    for (let i = 0; i < 3; i++) {
      const canceled = await f.restarted.sendMessage(request)
      expect(canceled).toMatchObject({ ok: false, error: {
        code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'choose-other-payment', retryable: false,
        customerMessage: expect.stringContaining('没有发出'),
      } })
      expect(JSON.stringify(canceled)).not.toMatch(/private|Outside|Alpha|Beta/)
      expect(await f.store.read(account)).toEqual(f.before)
      expect(f.resolveCredential).not.toHaveBeenCalled()
    }
    take(await f.restarted.sendMessage(request))
    await f.restarted.quiesce()
    expect(f.resolveCredential.mock.calls).toEqual([['Beta']])
    expect(f.files).toEqual([[], ['note.txt']])
    await f.tool.runtime.adapter.close()
  })

  it.each(['stop', 'account', 'removed'] as const)('rechecks a delayed payer choice before any credential lookup after %s', async change => {
    let finish!: (group: string) => void
    let opened!: () => void
    const shown = new Promise<void>(resolve => { opened = resolve })
    const choose = vi.fn<ChooseDeepSeekGroup>(() => new Promise<string | null>(resolve => { finish = resolve; opened() }))
    const f = await oldFlash(choose)
    const pending = f.restarted.sendMessage(f.input(f.id, 'delayed'))
    await Promise.race([shown, pending.then(() => { throw new Error('Expected a choice before the turn settled') })])
    if (change === 'stop') take(await f.restarted.stopTurn({ conversationId: f.id }))
    if (change === 'account') f.signOut()
    if (change === 'removed') f.offered.delete('Alpha')
    finish('Alpha')
    const code = change === 'stop' ? 'TURN_NOT_RUNNING' : change === 'account' ? 'ACCOUNT_SWITCHED' : 'MODEL_UNAVAILABLE'
    expect(await pending).toMatchObject({ ok: false, error: { code } })
    if (change === 'stop') expect(choose.mock.calls[0][0].signal.aborted).toBe(true)
    expect(f.resolveCredential).not.toHaveBeenCalled()
    expect(f.sent).toEqual([f.old])
    expect(await f.store.read(account)).toEqual(f.before)
    await f.tool.runtime.adapter.close()
  })

  it.each([
    ['deepseek-flash', 'deepseek-flash'],
    ['deepseek-v4-flash', 'deepseek-flash'],
    ['deepseek-flash', 'deepseek-v4-flash'],
  ])('continues an unbound %s conversation on the only group offering %s without choosing Pro', async (modelId, offered) => {
    const pro = 'deepseek-v4-pro'
    const models = [pro, 'deepseek-flash', 'deepseek-v4-flash'].map(id => ({
      id, displayName: id, isDefault: id === pro, supportsImages: id !== pro, supportsReasoningEffort: false,
    }))
    let available = [pro, modelId]
    const f = chatFixture({ options: { models } }, { listAccountModels: async () => available })
    const { conversationId: id } = take(await f.chat.createConversation({ providerId: 'dsh', permissionMode: 'ask', modelId }))
    take(await f.send(id))
    await f.idle()
    await f.chat.dispose()
    await f.store.update(account, draft => { delete draft.conversations[0].deepSeekGroupHash })
    const before = await f.store.read(account)
    expect(before.conversations[0].modelId).toBe(modelId)
    available = [pro, offered]
    const restarted = f.build()
    expect(take(await restarted.listConversations()).items[0].modelId).toBe(modelId)
    expect(take(await restarted.getConversation({ conversationId: id })).modelId).toBe(modelId)
    expect(take(await restarted.getProviderOptions({ providerId: 'dsh', conversationId: id })).selectedModelId).toBe(offered)
    expect(await f.store.read(account)).toEqual(before)
    const request = f.input(id, 'next')
    const accepted = take(await restarted.sendMessage(request))
    if (!accepted.accepted) throw new Error('Expected the original conversation to continue')
    await restarted.quiesce()
    expect(restarted.getActiveTurnCount()).toBe(0)
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
    expect(f.beginTurn).toHaveBeenLastCalledWith(expect.objectContaining({ modelId: offered, requireSingleDeepSeekGroup: true }))
    expect(f.resumedIds).toEqual([null, before.conversations[0].nativeSessionId])
    expect((await f.store.read(account)).conversations[0]).toMatchObject({
      modelId: offered, nativeSessionId: before.conversations[0].nativeSessionId, deepSeekGroupHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      receipts: [expect.objectContaining({ requestId: 'first' }), expect.objectContaining({ turnId: accepted.turnId })],
    })
  })

  it('never supplies a model for an older DeepSeek session that recorded none, even on a permission change', async () => {
    const f = chatFixture()
    const id = await f.create('dsh')
    take(await f.send(id))
    await f.idle()
    await f.chat.dispose()
    await f.store.update(account, draft => {
      delete draft.conversations[0].deepSeekGroupHash
      draft.conversations[0].modelId = null
    })
    const before = await f.store.read(account)
    const restarted = f.build()
    expect(take(await restarted.getConversation({ conversationId: id })).modelId).toBeNull()
    expect(take(await restarted.getProviderOptions({ providerId: 'dsh', conversationId: id })).selectedModelId).toBeNull()
    expect(await restarted.updateConversationOptions({ conversationId: id, permissionMode: 'full-access' }))
      .toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    const request = f.input(id, 'next')
    expect(await restarted.sendMessage(request)).toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    expect(await f.store.read(account)).toEqual(before)
    expect(f.beginTurn).toHaveBeenCalledTimes(1)
    take(await restarted.sendMessage({ ...request, modelId: 'fake-model-standard' }))
    await restarted.quiesce()
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
    expect((await f.store.read(account)).conversations[0].deepSeekGroupHash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('requires a unique payer before looking up a credential for unbound DeepSeek history', async () => {
    const f = fixture('dsh', legacy)
    f.resolveGroup.mockImplementation(async (...args: { requireSingleDeepSeekGroup?: boolean }[]) =>
      args[0]?.requireSingleDeepSeekGroup ? null : group)
    const resumed = { ...f.turn, requireSingleDeepSeekGroup: true }
    await expect(f.runtime.beginTurn(resumed)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
    expect(f.resolveCredential).not.toHaveBeenCalled()
    expect(f.runtime.getSensitiveValues()).toEqual([])
    await f.runtime.adapter.close()
  })

  it('never authorizes the same DeepSeek model moved to a different paying group', async () => {
    const first = fixture('dsh')
    const binding = await first.runtime.beginTurn(first.turn)
    first.runtime.endTurn(first.turn.requestId)
    await first.runtime.adapter.close()
    const next = fixture('dsh')
    next.resolveGroup.mockResolvedValue('different')
    next.resolveCredential.mockResolvedValue({ ...next.credential, group: 'different' })
    const resumed = { ...next.turn, ...binding }
    await expect(next.runtime.beginTurn(resumed)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
    expect(next.resolveCredential).not.toHaveBeenCalled()
    expect(next.runtime.getSensitiveValues()).toEqual([])
    next.resolveGroup.mockResolvedValue(group)
    next.resolveCredential.mockResolvedValue(next.credential)
    expect(await next.runtime.beginTurn(resumed)).toEqual(binding)
    expect(next.resolveCredential).toHaveBeenCalledExactlyOnceWith(group)
    next.runtime.endTurn(resumed.requestId)
    await next.runtime.adapter.close()
  })

  it('blocks stale, stopped and unconfigured requests before any key lookup', async () => {
    const f = fixture()
    f.state.lease = null
    await expect(f.runtime.beginTurn(request)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' })
    f.state.lease = xm
    f.resolveGroup.mockResolvedValueOnce(null)
    await expect(f.runtime.beginTurn(request)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
    f.resolveGroup.mockImplementationOnce(async () => { f.runtime.endTurn(request.requestId); return group })
    await expect(f.runtime.beginTurn(request)).rejects.toMatchObject({ code: 'TURN_NOT_RUNNING' })
    f.resolveGroup.mockImplementationOnce(async () => { f.state.live = false; return group })
    await expect(f.runtime.beginTurn(request)).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' })
    expect(f.resolveCredential).not.toHaveBeenCalled()
  })

  it('rejects a same-user re-login and suppresses even the late rejection from an old account', async () => {
    for (const reject of [true, false]) {
      const f = fixture()
      f.resolveCredential.mockImplementationOnce(async () => {
        f.state.lease = { ...xm, sessionRevision: xm.sessionRevision + 1 }
        if (reject) throw new Error(secret)
        return f.credential
      })
      await expect(f.runtime.beginTurn(request)).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' })
      expect(f.runtime.getSensitiveValues()).toEqual([])
    }
  })

  it('does not let a stopped lookup reauthorize the next turn even if the request id is reused', async () => {
    const f = fixture()
    let finish!: (value: ResolvedChatCredential) => void
    const pending = new Promise<ResolvedChatCredential>((resolve) => { finish = resolve })
    const started = new Promise<void>((resolve) => {
      f.resolveCredential.mockImplementationOnce(() => { resolve(); return pending })
    })
    const stale = f.runtime.beginTurn(request)
    await started
    f.runtime.endTurn(request.requestId)
    await f.runtime.beginTurn(request)
    finish({ ...f.credential, apiKey: 'stale-secret' })
    await expect(stale).rejects.toMatchObject({ code: 'TURN_NOT_RUNNING' })
    expect((await f.resolve()).apiKey).toBe(secret)
  })

  it.each([
    [{ userId: 3 }, 'ACCOUNT_SWITCHED'],
    [{ group: 'other' }, 'TOOL_NOT_CONFIGURED'],
    [{ apiKey: 'bad\r\nx: injected' }, 'TOOL_NOT_CONFIGURED'],
    [{ models: ['wrong-model'] }, 'MODEL_UNAVAILABLE'],
  ] as const)('rejects an inconsistent coordinator response %j', async (change, code) => {
    const f = fixture()
    f.resolveCredential.mockResolvedValueOnce({ ...f.credential, ...change, models: [...('models' in change ? change.models : f.credential.models)] })
    await expect(f.runtime.beginTurn(request)).rejects.toMatchObject({ code })
    await expect(f.resolve()).rejects.toMatchObject({ code: 'TURN_NOT_RUNNING' })
    expect(f.runtime.getSensitiveValues()).toEqual([])
  })

  it('checks the lease again after Claude reads its body and before dispatching any request', async () => {
    const f = fixture('claude')
    await f.runtime.beginTurn(f.turn)
    const { apiKey, baseUrl } = await f.resolve()
    const init = { method: 'POST', headers: new Headers({ authorization: 'Bearer ' + apiKey }), redirect: 'error' as const }
    const url = baseUrl + '/v1/messages'
    await f.claude!.fetchImpl!(url, init)
    expect(f.fetchImpl).toHaveBeenCalledTimes(1)
    f.state.lease = legacy
    await expect(f.claude!.fetchImpl!(url, init)).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' })
    expect(f.fetchImpl).toHaveBeenCalledTimes(1)
    expect(f.fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })

  it('refuses unapproved destinations, forwarding headers, redirects and mismatched send inputs', async () => {
    const f = fixture()
    await f.runtime.beginTurn(request)
    const target = await f.codex!.resolveUpstream()
    const init = { method: 'POST', headers: new Headers({ authorization: 'Bearer ' + target.apiKey }), redirect: 'error' as const }
    const url = target.baseUrl + '/responses'
    await expect(target.fetchImpl!('https://example.invalid/responses', init)).rejects.toMatchObject({ code: 'BACKEND_GUARD_BLOCKED' })
    await expect(target.fetchImpl!(url, { ...init, headers: {} })).rejects.toMatchObject({ code: 'BACKEND_GUARD_BLOCKED' })
    await expect(target.fetchImpl!(url, { ...init, redirect: 'follow' })).rejects.toMatchObject({ code: 'BACKEND_GUARD_BLOCKED' })
    await expect(f.runtime.adapter.sendMessage({
      ...request, nativeSessionId: 's', text: 'mock', modelId: 'different', permissionMode: 'ask',
    })).rejects.toMatchObject({ code: 'TURN_MISMATCH' })
    expect(f.fetchImpl).not.toHaveBeenCalled()
    await f.runtime.adapter.close()
    await expect(f.resolve()).rejects.toMatchObject({ code: 'TURN_NOT_RUNNING' })
  })

  it('rejects a non-text credential and non-list models without coercion', async () => {
    const f = fixture()
    for (const [change, code] of [[{ apiKey: undefined }, 'TOOL_NOT_CONFIGURED'], [{ models: request.modelId }, 'MODEL_UNAVAILABLE']] as const) {
      f.resolveCredential.mockResolvedValueOnce(Object.assign({ ...f.credential }, change))
      await expect(f.runtime.beginTurn(request)).rejects.toMatchObject({ code })
      expect(f.runtime.getSensitiveValues()).toEqual([])
    }
  })

  it('revokes in-flight requests and blocks reusing a resolver after the next turn starts', async () => {
    const f = fixture()
    await f.runtime.beginTurn(request)
    const target = await f.codex!.resolveUpstream()
    const init = { method: 'POST', headers: new Headers({ authorization: 'Bearer ' + target.apiKey }), redirect: 'error' as const }
    const url = target.baseUrl + '/responses'
    await target.fetchImpl!(url, init)
    const signal = f.fetchImpl.mock.calls[0][1]?.signal
    expect(signal?.aborted).toBe(false)
    f.runtime.endTurn(request.requestId)
    expect(signal?.aborted).toBe(true)
    await f.runtime.beginTurn({ ...request, requestId: 'turn-b' })
    await expect(target.fetchImpl!(url, init)).rejects.toMatchObject({ code: 'TURN_NOT_RUNNING' })
    expect(f.fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each([
    [new Error('请先登录账号'), 'UNAUTHENTICATED', 'sign-in'],
    [new Error('余额不足'), 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry'],
    [new Error(relayQuotaFailureMessages.balance), 'MODEL_TEMPORARILY_UNAVAILABLE', 'retry'],
    [{ statusCode: 403, error: { code: 'insufficient_user_quota', message: '用户额度不足' } }, 'INSUFFICIENT_BALANCE', 'topup'],
    [new Error(relayQuotaFailureMessages.keyLimit), 'CHAT_ALLOWANCE_LIMIT', 'configure-tool'],
    [new Error('网络 network timeout'), 'NETWORK_ERROR', 'retry'],
    [{ code: 'ENOENT' }, 'TOOL_NOT_INSTALLED', 'install-tool'],
    [{ code: 'STALE' }, 'ACCOUNT_SWITCHED', undefined],
  ])('maps account errors without surfacing backend details %j', async (error, code, actionHint) => {
    const f = fixture()
    f.resolveCredential.mockRejectedValueOnce(error)
    const data = await f.runtime.beginTurn(request).then(() => null, mapErrorToNativeChatError)
    expect(data?.code).toBe(code)
    expect(data?.actionHint).toBe(actionHint)
    expect(f.runtime.getSensitiveValues()).toEqual([])
  })

  it.each([
    new NewApiNetworkError('intercepted', 'private-portal'),
    new Error('net::ERR_PROXY_AUTH_REQUESTED'),
    new Error('模型查询失败，服务返回 407：请先登录 private-portal'),
    { statusCode: 407, message: 'private-portal' },
  ])('keeps network authentication separate from account failures while preparing a turn: %j', async cause => {
    const f = fixture()
    f.resolveCredential.mockRejectedValueOnce(cause)
    const error = await f.runtime.beginTurn(f.turn).then(() => null, mapErrorToNativeChatError)
    expect(error).toMatchObject({
      code: 'NETWORK_ERROR', customerMessage: networkAuthenticationMessage,
    })
    expect(mapErrorToNativeChatError(error)).toEqual(error)
    expect(safeAccountError(safeAccountError(cause)).customerMessage).toBe(error?.customerMessage)
    expect(JSON.stringify(error)).not.toContain('private-portal')
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    ['as Chromium says it', new Error('net::ERR_INTERNET_DISCONNECTED'), true],
    ['as the account client says it', new NewApiNetworkError('offline', '读取分组请求失败', undefined, 'ERR_INTERNET_DISCONNECTED'), true],
    ['switching to another network', new NewApiNetworkError('offline', '读取分组请求失败', undefined, 'ERR_NETWORK_CHANGED'), false],
    ['refused by the other side', new NewApiNetworkError('refused', '读取分组请求失败', undefined, 'ERR_CONNECTION_REFUSED'), false],
    ['the service is down', new NewApiNetworkError('serviceUnavailable'), false],
  ])('says that this computer is offline only when that is certain: %s', async (_, cause, offline) => {
    for (const lookUp of ['resolveGroup', 'resolveCredential'] as const) {
      const f = fixture()
      f[lookUp].mockRejectedValueOnce(cause)
      const data = await f.runtime.beginTurn(request).then(() => null, mapErrorToNativeChatError)
      expect(data?.code === 'NETWORK_ERROR' && data.customerMessage === networkFailureMessages.offline).toBe(offline)
      // Looking it up twice on the way must not lose the reason.
      if (offline) expect(safeAccountError(safeAccountError(cause)).customerMessage).toBe(networkFailureMessages.offline)
    }
  })

  it('does not expose arbitrary coordinator error details to the UI, logs or serialized history', async () => {
    const f = fixture()
    await fc.assert(fc.asyncProperty(fc.string(), async (suffix) => {
      const text = secret + suffix
      f.resolveCredential.mockRejectedValueOnce(new NativeChatAdapterError('PROVIDER_UNAVAILABLE', text, {
        cause: text, customerMessage: text, actionHint: 'sign-in',
      }))
      const result = await f.runtime.beginTurn(request).then(() => null, (error: unknown) => error)
      expect(result).toBeInstanceOf(NativeChatAdapterError)
      expect(String(result) + JSON.stringify([result, mapErrorToNativeChatError(result)])).not.toContain(secret)
      expect(f.runtime.getSensitiveValues()).toEqual([])
    }))
  })
})
