import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatKeyQuotaExhaustedError, type ResolvedChatCredential } from '../chat-credential-coordinator'
import { bundledDeepSeekCodexModelCatalogSource, readBundledCodexModelCatalog } from '../codex-model-catalog'
import type { CodexhostHost } from '../codexhost-host'
import { networkFailureMessages } from '../network-failure'
import { NewApiNetworkError } from '../new-api-client'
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
import type { ServiceProviderId } from './service-model'
import { createFakeNativeChatAdapter } from './fake-adapter.test-support'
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
    runtime, state, resolveCredential, resolveGroup, listAccountModels, resolve, credential, fetchImpl, latestBalance,
    codexhostHost, codex, claude, deepseek, turn: { ...request, modelId },
  }
}

afterEach(cleanUpServices)
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('native chat runtime', () => {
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

  it.each([
    ['codex', '/responses'], ['claude', '/v1/messages'], ['dsh', '/chat/completions'],
  ] as const)('forwards one %s request through a real local gateway with a fake transport and rejects late requests', async (provider, suffix) => {
    const localFetch = globalThis.fetch
    const unexpected = vi.fn(async () => { throw new Error('outbound fetch disabled') })
    vi.stubGlobal('fetch', unexpected)
    const f = fixture(provider)
    f.fetchImpl.mockImplementation(async () => Response.json({ id: 'ok' }))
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

  it('resumes Flash exactly once across account renames and stops on ambiguous or changed payers after restart', async () => {
    const old = 'deepseek-v4-flash'
    const current = 'deepseek-flash'
    const pro = 'deepseek-v4-pro'
    const offered = new Map([['Alpha', [old]], ['Beta', [pro]]])
    const currentLease = () => account
    const models = createNativeChatAccountModels({
      currentLease,
      accountService: {
        getActiveSiteId: () => 'solov',
        listUsableGroups: async () => [...offered.keys()].map(name => ({ name })),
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
    const f = chatFixture({}, {
      listAccountModels: models.listAccountModels,
      createRuntime(input) {
        const runtime = factory(input)
        const adapter = createFakeNativeChatAdapter({
          providerId: 'deepseek',
          onSendMessage: ({ modelId }) => { sent.push(String(modelId)) },
        })
        // The guard reads the current account again when opening the session.
        return { ...runtime, adapter: { ...adapter, readOptions: runtime.adapter.readOptions } }
      },
    })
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
    offered.set('Beta', [old, pro])
    for (const alpha of [[], [current]]) {
      offered.set('Alpha', alpha)
      const attempt = await restarted.sendMessage(f.input(id, 'third'))
      expect(attempt).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE' } })
      expect(await f.store.read(account)).toEqual(before)
    }
    expect(sent).toEqual([old, current])
    expect(resolveCredential.mock.calls).toEqual([['Alpha'], ['Alpha']])
    take(await restarted.sendMessage({ ...f.input(id, 'selected'), modelId: pro }))
    await restarted.quiesce()
    expect(restarted.getActiveTurnCount()).toBe(0)
    expect(sent).toEqual([old, current, pro])
    expect(resolveCredential.mock.calls.at(-1)).toEqual(['Beta'])
    await tool.runtime.adapter.close()
  })

  it('requires a fresh selection to continue an older DeepSeek index with no recorded payer', async () => {
    const modelId = 'deepseek-flash'
    const f = chatFixture({ options: {
      models: [{ id: modelId, displayName: modelId, isDefault: true, supportsImages: true, supportsReasoningEffort: false }],
    } }, { listAccountModels: async () => [modelId] })
    const id = await f.create('dsh')
    take(await f.send(id))
    await f.idle()
    await f.chat.dispose()
    await f.store.update(account, draft => { delete draft.conversations[0].deepSeekGroupHash })
    const before = await f.store.read(account)
    expect(before.conversations[0].modelId).toBe(modelId)
    const restarted = f.build()
    expect(take(await restarted.getConversation({ conversationId: id })).modelId).toBeNull()
    const request = f.input(id, 'next')
    expect(await restarted.sendMessage(request)).toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    expect(await f.store.read(account)).toEqual(before)
    expect(f.beginTurn).toHaveBeenCalledTimes(1)
    take(await restarted.sendMessage({ ...request, modelId }))
    await restarted.quiesce()
    expect(restarted.getActiveTurnCount()).toBe(0)
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
    expect((await f.store.read(account)).conversations[0].deepSeekGroupHash).toMatch(/^[a-f0-9]{64}$/)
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
