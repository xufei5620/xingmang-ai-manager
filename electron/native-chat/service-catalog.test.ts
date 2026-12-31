import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { createNativeChatCatalog, type NativeChatCatalogDeps } from './service-catalog'
import { deepSeekOffMessage } from '../remote-features'
import type { ChatUpdateDefaultsInput } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { NativeChatIndex, ServicePreferences, ServiceProviderId } from './service-model'
import { mapErrorToNativeChatError, NativeChatAdapterError, type NativeChatProviderOptions } from './types'

const firstLease: UiAccountLease = { siteId: 'xm', userId: 9, sessionRevision: 2 }
const now = '2026-12-26T10:00:00.000Z'
const folder = { folderId: 'default', displayName: '默认项目', isDefaultWorkspace: true }
const codex = { providerId: 'codex' }
const preferences: ServicePreferences = {
  modelId: 'shared', reasoningEffort: 'low', permissionMode: 'ask', interactionMode: 'default', fastMode: null, updatedAt: now,
}

function capabilities(provider: ServiceProviderId): NativeChatProviderOptions {
  const common = { supportsImages: true, supportsReasoningEffort: false }
  return {
    providerId: provider === 'dsh' ? 'deepseek' : provider,
    permissionModes: ['ask', 'full-access'],
    defaultPermissionMode: 'full-access',
    interactionModeSupport: provider === 'dsh'
      ? { supported: false }
      : { supported: true, modes: ['default', 'plan'], defaultMode: 'default' },
    supportsPlanMode: provider !== 'dsh',
    defaultModelId: 'local-only',
    contextWindowTokens: 99999,
    models: [
      { ...common, id: 'local-only', displayName: '本地', isDefault: true },
      {
        ...common, id: 'shared', displayName: '可用', isDefault: false, contextWindowTokens: 12345,
        supportsReasoningEffort: true, defaultReasoningEffort: 'high',
        reasoningEfforts: [{ id: 'low', displayName: '低' }, { id: 'high', displayName: '高' }],
      },
      { ...common, id: 'plain', displayName: '普通', isDefault: false },
    ],
  }
}

function fixture() {
  const state: { lease: UiAccountLease | null } = { lease: firstLease }
  const index: NativeChatIndex = { defaultProviderId: null, defaults: {}, conversations: [] }
  const emit = vi.fn<NativeChatCatalogDeps['emit']>()
  const readOptions = vi.fn<NativeChatCatalogDeps['readOptions']>(async (_lease, provider) => ({
    ok: true, data: capabilities(provider),
  }))
  const listAccountModels = vi.fn<NativeChatCatalogDeps['listAccountModels']>(async () => ['plain', 'shared', 'remote-only'])
  const deps: NativeChatCatalogDeps = {
    store: { async read() { return index }, async update(_lease, change) { return change(index) }, reset: async () => false },
    verifyProject: async () => true,
    getLease: () => state.lease,
    isCurrent: (lease) => state.lease?.siteId === lease.siteId && state.lease.userId === lease.userId
      && state.lease.sessionRevision === lease.sessionRevision,
    now: () => now,
    defaultProjectFolder: () => folder,
    emit, readOptions, listAccountModels,
  }
  return { service: createNativeChatCatalog(deps), deps, state, index, emit, readOptions, listAccountModels }
}

describe('native chat catalog', () => {
  it('lists the others when one tool is slow, and says so once that one can be used', async () => {
    vi.useFakeTimers()
    try {
      const { deps, readOptions } = fixture()
      const answeredLate = vi.fn()
      const service = createNativeChatCatalog({ ...deps, answeredLate })
      let answer: () => void = () => undefined
      readOptions.mockImplementation((_lease, provider) => provider === 'codex'
        ? new Promise((resolve) => { answer = () => resolve({ ok: true, data: capabilities(provider) }) })
        : Promise.resolve({ ok: true, data: capabilities(provider) }))
      const shown = async () => {
        const result = await service.listProviders({ includeUnverified: true })
        if (!result.ok) throw result.error
        return result.data.providers.filter(({ availability }) => availability === 'ready').map(({ id }) => id)
      }
      const first = shown()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await first).toEqual(['dsh', 'claude'])
      expect(answeredLate).not.toHaveBeenCalled()

      answer()
      await vi.advanceTimersByTimeAsync(0)
      expect(answeredLate).toHaveBeenCalledOnce()
      expect(await shown()).toEqual(['dsh', 'codex', 'claude'])
      expect(readOptions.mock.calls.filter(([, provider]) => provider === 'codex')).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('exposes the intersection only, without transferring native defaults, secrets or unfinished features', async () => {
    const { service, readOptions } = fixture()
    readOptions.mockImplementation(async (_lease, provider) => {
      const raw = capabilities(provider)
      const models = raw.models.map((model) => ({ ...model, apiKey: 'private-extra' }))
      return { ok: true, data: { ...raw, models: [...models, models[1]] } }
    })
    const result = await service.listProviders({ includeUnverified: true })
    if (!result.ok) throw result.error
    expect(result.data.defaultProviderId).toBe('dsh')
    expect(result.data.attachmentLimits.allowedKinds).toEqual([])
    expect(result.data.providers.filter((item) => item.availability === 'ready').map((item) => item.id))
      .toEqual(['dsh', 'codex', 'claude'])
    for (const entry of result.data.providers.filter((item) => item.availability === 'ready')) {
      expect(entry.models.map((model) => model.id)).toEqual(['shared', 'plain'])
      expect(entry.models[0]).toMatchObject({ isDefault: true, contextWindowTokens: 12345, supportsImages: true })
      expect(entry.models[1]).not.toHaveProperty('contextWindowTokens')
      expect(entry.billingSource.availableSources.map((item) => item.kind)).toEqual(['xingmang-account'])
      expect(entry.compactionSupport.supported || entry.fastModeSupport.supported).toBe(false)
      expect(entry.skillSupport).toMatchObject(entry.id === 'codex' ? { supported: true, maxSkillsPerMessage: 8 } : { supported: false })
      expect(entry.nativeAppAccess.canForkToCli || entry.nativeAppAccess.canOpenNativeDesktopApp).toBe(false)
    }
    expect(JSON.stringify(result)).not.toContain('private-extra')
    expect(JSON.stringify(result)).not.toContain('local-only')
  })

  it.each([
    ['deepseek-v4-flash', 'deepseek-flash'],
    ['deepseek-flash', 'deepseek-v4-flash'],
  ])('resolves a stored %s to the offered %s without falling back to Pro', async (saved, offered) => {
    const { service, index, readOptions, listAccountModels } = fixture()
    const pro = 'deepseek-v4-pro'
    const input = { providerId: 'dsh' }
    const base = { ...preferences, modelId: saved, interactionMode: null }
    index.defaults.dsh = base
    readOptions.mockImplementation(async (_lease, provider) => {
      const raw = capabilities(provider)
      const models = [{ ...raw.models[0], id: pro }, { ...raw.models[1], id: offered }]
      return { ok: true, data: { ...raw, models, defaultModelId: pro } }
    })
    listAccountModels.mockResolvedValue([pro, offered])
    expect(await service.getDefaults(input)).toMatchObject({ data: { modelId: offered, missingNotices: [] } })
    for (const changes of [input, { ...input, modelId: saved }]) {
      expect(await service.resolve(firstLease, 'dsh', base, changes)).toMatchObject({
        ok: true, data: { selectedModelId: offered, selectedReasoningEffort: 'low', selectedPermissionMode: 'ask' },
      })
    }
    expect(index.defaults.dsh?.modelId).toBe(saved)
    expect(await service.resolve(firstLease, 'codex', base, codex)).toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    expect(await service.resolve(firstLease, 'dsh', base, { ...input, modelId: saved + '-other' }))
      .toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
  })

  it.each([
    ['deepseek-v4-flash', ['deepseek-flash']],
    ['deepseek-flash', ['deepseek-v4-flash']],
    ['deepseek-v4-flash', ['deepseek-v4-flash', 'deepseek-flash']],
  ] as const)('keeps the Flash capabilities when the site renames %s between the two catalog reads', async (first, second) => {
    const { service, readOptions, listAccountModels } = fixture()
    const raw = capabilities('dsh')
    const pro = 'deepseek-v4-pro'
    const models = [{ ...raw.models[1], id: first, displayName: first }, { ...raw.models[0], id: pro }]
    readOptions.mockResolvedValue({ ok: true, data: { ...raw, defaultModelId: first, models } })
    listAccountModels.mockResolvedValue([...second, pro])
    const result = await service.getProviderOptions({ providerId: 'dsh' })
    const expected = second.at(-1)
    expect(result).toMatchObject({ ok: true, data: {
      selectedModelId: expected, selectedReasoningEffort: 'high',
      models: [
        { id: expected, displayName: expected, isDefault: true, contextWindowTokens: 12345 },
        { id: pro, isDefault: false, supportsReasoningEffort: false },
      ],
    } })
  })

  it.each([
    ['deepseek-v4-flash', 'deepseek-flash', undefined],
    ['deepseek-flash', 'deepseek-v4-flash', undefined],
    ['deepseek-v4-flash', 'deepseek-flash', 'deepseek-v4-flash'],
  ])('checks the current account spelling before sending with a cached %s', async (first, current, extra) => {
    const { service, readOptions, listAccountModels } = fixture()
    const raw = capabilities('dsh')
    const models = [{ ...raw.models[1], id: first }, { ...raw.models[0], id: 'deepseek-v4-pro' }]
    readOptions.mockResolvedValue({ ok: true, data: { ...raw, models, defaultModelId: first } })
    listAccountModels.mockResolvedValue([first, 'deepseek-v4-pro'])
    const base = { ...preferences, modelId: first, interactionMode: null }
    const input = { providerId: 'dsh', modelId: first }
    expect(await service.resolve(firstLease, 'dsh', base, input)).toMatchObject({ data: { selectedModelId: first } })
    listAccountModels.mockResolvedValue([...(extra ? [extra] : []), current, 'deepseek-v4-pro'])
    expect(await service.resolve(firstLease, 'dsh', base, input)).toMatchObject({
      ok: true, data: { selectedModelId: current, selectedReasoningEffort: 'low' },
    })
    listAccountModels.mockResolvedValue(['deepseek-v4-pro'])
    expect(await service.resolve(firstLease, 'dsh', base, input)).toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    expect(readOptions).toHaveBeenCalledTimes(1)
  })

  it('can verify Flash again after a temporarily ambiguous catalog without switching to Pro', async () => {
    const { service, readOptions, listAccountModels } = fixture()
    const pro = 'deepseek-v4-pro'
    const current = 'deepseek-flash'
    const raw = capabilities('dsh')
    const input = { providerId: 'dsh', modelId: current }
    const saved = { ...preferences, modelId: 'deepseek-v4-flash', interactionMode: null }
    const models = [{ ...raw.models[0], id: pro }, { ...raw.models[1], id: current }]
    readOptions.mockResolvedValue({ ok: true, data: { ...raw, models, defaultModelId: pro } })
    listAccountModels.mockResolvedValueOnce([pro]).mockResolvedValue([pro, current])
    expect(await service.resolve(firstLease, 'dsh', saved, input)).toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    expect(await service.resolve(firstLease, 'dsh', saved, input)).toMatchObject({
      data: { selectedModelId: current, selectedReasoningEffort: 'low' },
    })
    expect(readOptions).toHaveBeenCalledTimes(2)
  })

  it('keeps unavailable DeepSeek choices pending instead of suggesting another payer by default', async () => {
    const { service, index, readOptions, listAccountModels } = fixture()
    const raw = capabilities('dsh')
    const pro = 'deepseek-v4-pro'
    const saved = { ...preferences, modelId: 'deepseek-flash', interactionMode: null }
    index.defaults.dsh = { ...saved }
    readOptions.mockResolvedValue({ ok: true, data: { ...raw, models: [{ ...raw.models[1], id: pro }], defaultModelId: pro } })
    listAccountModels.mockResolvedValue([pro])
    expect(await service.getDefaults({ providerId: 'dsh' })).toMatchObject({ data: {
      modelId: saved.modelId, reasoningEffort: null, missingNotices: [{ field: 'model', fallbackValue: null }],
    } })
    expect(await service.getProviderOptions({ providerId: 'dsh' })).toMatchObject({ data: {
      selectedModelId: saved.modelId, selectedReasoningEffort: null,
    } })
    expect(await service.resolve(firstLease, 'dsh', saved, { providerId: 'dsh' }))
      .toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    expect(index.defaults.dsh).toEqual(saved)
    expect(await service.updateDefaults({ providerId: 'dsh', permissionMode: 'full-access' })).toMatchObject({ data: {
      modelId: saved.modelId, permissionMode: 'full-access', missingNotices: [{ field: 'model', fallbackValue: null }],
    } })
    expect(index.defaults.dsh).toEqual({ ...saved, permissionMode: 'full-access' })
  })

  it('asks to choose again when no DeepSeek model has an unambiguous group, including a cached tool', async () => {
    const { service, readOptions, listAccountModels } = fixture()
    const raw = capabilities('dsh')
    const modelId = 'deepseek-flash'
    const saved = { ...preferences, modelId, interactionMode: null }
    readOptions.mockResolvedValue({ ok: true, data: { ...raw, models: [{ ...raw.models[1], id: modelId }], defaultModelId: modelId } })
    for (const cached of [false, true]) {
      if (cached) {
        listAccountModels.mockResolvedValue([modelId])
        expect(await service.getProviderOptions({ providerId: 'dsh' })).toMatchObject({ ok: true })
      }
      listAccountModels.mockResolvedValue([])
      expect(await service.resolve(firstLease, 'dsh', saved, { providerId: 'dsh' }))
        .toMatchObject({ error: { code: 'MODEL_UNAVAILABLE', customerMessage: expect.stringContaining('重新选择') } })
    }
  })

  it.each(['ready', 'TOOL_NOT_INSTALLED', 'PROVIDER_UNAVAILABLE'])('treats DeepSeek as missing from the account while it is switched off (tool: %s)', async (tool) => {
    const { deps, readOptions, listAccountModels } = fixture()
    let off = true
    const service = createNativeChatCatalog({ ...deps, isDeepSeekOff: async () => off })
    listAccountModels.mockImplementation(async (_lease, provider) => provider === 'dsh' && off ? [] : ['shared'])
    if (tool !== 'ready') readOptions.mockImplementation(async (_lease, provider) => provider === 'dsh'
      ? { ok: false, error: mapErrorToNativeChatError({ code: tool }) }
      : { ok: true, data: capabilities(provider) })
    const list = await service.listProviders()
    if (!list.ok) throw list.error
    // Not "not-installed": a new customer would otherwise get DeepSeek installed and be refused at the first message.
    expect(list.data.providers.map((entry) => entry.availability)).toEqual(['not-configured', 'ready', 'ready'])
    expect(list.data.defaultProviderId).toBe('codex')
    const saved = { ...preferences, modelId: 'shared', interactionMode: null }
    expect(await service.resolve(firstLease, 'dsh', saved, { providerId: 'dsh' }))
      .toMatchObject({ error: { code: 'MODEL_UNAVAILABLE', customerMessage: deepSeekOffMessage } })
    off = false
    service.forget()
    const back = await service.listProviders()
    if (!back.ok) throw back.error
    expect(back.data.providers[0]?.availability).toBe({ ready: 'ready', TOOL_NOT_INSTALLED: 'not-installed' }[tool] ?? 'unavailable')
  })

  it('never grants an implicit permission, even when a native tool advertises full access', async () => {
    const { service, index } = fixture()
    expect(await service.getDefaults(codex)).toMatchObject({ ok: true, data: { permissionMode: null } })
    expect(await service.getProviderOptions(codex)).toMatchObject({ ok: true, data: { selectedPermissionMode: null } })
    expect(await service.resolve(firstLease, 'codex', null, codex)).toMatchObject({ error: { code: 'PERMISSION_MODE_REQUIRED' } })
    expect(await service.updateDefaults({ ...codex, permissionMode: 'full-access' })).toMatchObject({
      ok: true, data: { permissionMode: 'full-access' },
    })
    expect(await service.resolve(firstLease, 'codex', index.defaults.codex!, { ...codex, interactionMode: 'plan' }))
      .toMatchObject({ ok: true, data: { selectedPermissionMode: 'full-access', selectedInteractionMode: 'plan' } })
    expect(await service.updateDefaults({ ...codex, permissionMode: null })).toMatchObject({ data: { permissionMode: null } })
    expect(index.defaults.codex?.permissionMode).toBeNull()
  })

  it('keeps stale saved choices until reset and never turns a stale permission into a grant', async () => {
    const { service, index } = fixture()
    index.defaults.codex = { ...preferences, permissionMode: 'auto', modelId: 'retired', reasoningEffort: 'obsolete' }
    const updated = await service.updateDefaults({ ...codex, interactionMode: 'plan', modelId: undefined })
    if (!updated.ok) throw updated.error
    expect(updated.data).toMatchObject({ modelId: 'shared', reasoningEffort: 'high', permissionMode: null })
    expect(updated.data.missingNotices.map((notice) => notice.field)).toEqual(['model', 'reasoningEffort', 'permissionMode'])
    expect(index.defaults.codex).toMatchObject({ modelId: 'retired', permissionMode: 'auto', reasoningEffort: 'obsolete' })
    const reset = await service.updateDefaults({ ...codex, modelId: null, permissionMode: null, reasoningEffort: null })
    expect(reset).toMatchObject({ data: { missingNotices: [], interactionMode: 'plan', permissionMode: null } })
  })

  it.each([
    [{ modelId: 'local-only' }, 'MODEL_UNAVAILABLE'],
    [{ modelId: 'remote-only' }, 'MODEL_UNAVAILABLE'],
    [{ modelId: 'plain', reasoningEffort: 'low' }, 'EFFORT_UNSUPPORTED'],
    [{ permissionMode: 'auto' }, 'PERMISSION_MODE_UNSUPPORTED'],
    [{ providerId: 'dsh', interactionMode: 'plan' }, 'INTERACTION_MODE_UNSUPPORTED'],
    [{ fastMode: true }, 'FAST_MODE_UNSUPPORTED'],
    [{ pendingAttachmentIds: ['../image'] }, 'INVALID_INPUT'],
    [{ modelId: 42 }, 'INVALID_INPUT'],
    [{ projectFolder: '/sensitive' }, 'INVALID_INPUT'],
  ] as const)('rejects the whole options patch for %j', async (patch, code) => {
    const { service, index, emit } = fixture()
    const input = { ...codex, ...patch } as ChatUpdateDefaultsInput
    expect(await service.updateDefaults(input)).toMatchObject({ ok: false, error: { code } })
    expect(index.defaults).toEqual({})
    expect(emit).not.toHaveBeenCalled()
  })

  it('never admits a model outside the exact intersection with random inputs', async () => {
    const { service } = fixture()
    const ids = fc.oneof(fc.string(), fc.constantFrom('plain', 'shared', 'local-only', 'remote-only', 'Shared'))
    await fc.assert(fc.asyncProperty(ids, async (modelId) => {
      const result = await service.resolve(firstLease, 'codex', preferences, { ...codex, modelId })
      return result.ok === ['shared', 'plain'].includes(modelId)
    }), { numRuns: 30 })
  })

  it('requires the task permission and keeps supported home choices with random saved defaults', async () => {
    const { service } = fixture()
    const defaults = fc.record({
      modelId: fc.constantFrom('plain', 'shared', 'retired', null),
      reasoningEffort: fc.constantFrom('low', 'high', 'retired', null),
      interactionMode: fc.constantFrom<ServicePreferences['interactionMode']>('plan', 'default', null),
      fastMode: fc.option(fc.boolean()),
    })
    await fc.assert(fc.asyncProperty(defaults, async values => {
      const saved = Object.freeze({ ...preferences, ...values, permissionMode: 'full-access' as const })
      const resolve = (input: ChatUpdateDefaultsInput) => service.resolve(firstLease, 'codex', saved, input, undefined, 'automation')
      expect(await resolve(codex)).toMatchObject({ ok: false, error: { code: 'PERMISSION_MODE_REQUIRED' } })
      expect(await resolve({ ...codex, permissionMode: 'ask' })).toMatchObject({ ok: true, data: {
        selectedModelId: saved.modelId === 'plain' ? 'plain' : 'shared',
        selectedReasoningEffort: saved.modelId === 'plain' ? null : saved.reasoningEffort === 'low' ? 'low' : 'high',
        selectedPermissionMode: 'ask', selectedInteractionMode: saved.interactionMode ?? 'default', selectedFastMode: null,
      } })
    }), { numRuns: 30 })
  })

  it('does not read capabilities, account state or stored selections without a current lease', async () => {
    const { service, state, readOptions, listAccountModels, deps } = fixture()
    state.lease = null
    const read = vi.spyOn(deps.store, 'read')
    expect(await service.listProviders()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
    expect(await service.resolve(firstLease, 'codex', preferences, codex)).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(read).not.toHaveBeenCalled()
    expect(readOptions).not.toHaveBeenCalled()
    expect(listAccountModels).not.toHaveBeenCalled()
  })

  it('uses the account lease and a stored workspace only for the matching conversation', async () => {
    const { service, state, index, readOptions, listAccountModels, deps } = fixture()
    state.lease = { ...firstLease, siteId: 'api' }
    index.conversations.push({
      ...preferences, conversationId: 'conversation', nativeSessionId: null, providerId: 'codex',
      billingSourceKind: 'xingmang-account', title: '测试', projectLabel: null, projectFolder: folder,
      projectPath: '/private/example', createdAt: now, activeTurnId: null, lastStopReason: null,
      titleSource: 'default', pinned: false, preview: null, folderIdentity: null, lastStopHasProgress: false, lastStopRequestSent: false, receipts: [], retiredRequests: '', skillTurns: [],
    })
    const input = { ...codex, conversationId: 'conversation' }
    const verifyProject = vi.spyOn(deps, 'verifyProject')
    verifyProject.mockResolvedValueOnce(false)
    expect(await service.getProviderOptions(input)).toMatchObject({ error: { code: 'CONVERSATION_NOT_FOUND' } })
    expect(verifyProject).toHaveBeenCalledWith(state.lease, index.conversations[0])
    expect(readOptions).not.toHaveBeenCalled()
    verifyProject.mockImplementationOnce(async () => {
      state.lease = firstLease
      return true
    })
    expect(await service.getProviderOptions(input)).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(readOptions).not.toHaveBeenCalled()
    state.lease = { ...firstLease, siteId: 'api' }
    const result = await service.getProviderOptions(input)
    expect(result).toMatchObject({ data: { selectedPermissionMode: 'ask', selectedReasoningEffort: 'low' } })
    expect(JSON.stringify(result)).not.toContain('/private/example')
    expect(readOptions).toHaveBeenCalledWith(state.lease, 'codex', '/private/example')
    expect(listAccountModels).toHaveBeenCalledWith(state.lease, 'codex')
    expect(await service.getProviderOptions({ ...input, providerId: 'claude' }))
      .toMatchObject({ error: { code: 'CONVERSATION_NOT_FOUND' } })
    index.conversations[0].billingSourceKind = 'customer-own-credential'
    expect(await service.getProviderOptions(input)).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(readOptions).toHaveBeenCalledTimes(1)
  })

  it('keeps an uninstalled DeepSeek selected and distinguishes its failure from unreadable account models', async () => {
    const { service, readOptions, listAccountModels } = fixture()
    readOptions.mockImplementation(async (_lease, provider) => provider === 'dsh'
      ? { ok: false, error: { ...mapErrorToNativeChatError({ code: 'TOOL_NOT_INSTALLED' }), customerMessage: '/private/raw' } }
      : { ok: true, data: capabilities(provider) })
    listAccountModels.mockImplementation(async (_lease, provider) => {
      if (provider === 'codex') throw new Error('/private/raw')
      return ['unrelated']
    })
    const list = await service.listProviders()
    if (!list.ok) throw list.error
    expect(list.data.defaultProviderId).toBe('dsh')
    expect(list.data.providers.map((entry) => entry.availability)).toEqual(['not-installed', 'unavailable', 'not-configured'])
    // The menu offers to install Codex for the sake of its skills, so it has to say so before it works.
    expect(list.data.providers.filter((entry) => entry.skillSupport.supported).map((entry) => entry.id)).toEqual(['codex'])
    expect(list.data.providers.every((entry) => !entry.models.length)).toBe(true)
    expect(JSON.stringify(list)).not.toContain('/private/raw')
    expect(await service.getProviderOptions({ providerId: 'dsh' })).toMatchObject({ error: { code: 'TOOL_NOT_INSTALLED' } })
    expect(await service.resolve(firstLease, 'codex', preferences, codex)).toMatchObject({ error: { code: 'NETWORK_ERROR' } })
    expect(await service.getDefaults({ providerId: 'claude' })).toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
  })

  it('reports account failures by code only and never falls back to an earlier answer after a change', async () => {
    const { service, listAccountModels } = fixture()
    expect(await service.getProviderOptions(codex)).toMatchObject({ ok: true })
    for (const code of ['UNAUTHENTICATED', 'ACCOUNT_SWITCHED', 'TOOL_NOT_CONFIGURED']) {
      service.forget('codex')
      listAccountModels.mockRejectedValueOnce(new NativeChatAdapterError(code, '/private/raw', { customerMessage: 'sk-secret-token' }))
      const result = await service.getProviderOptions(codex)
      expect(result).toMatchObject({ ok: false, error: { code } })
      expect(JSON.stringify(result)).not.toMatch(/private|secret-token/)
    }
  })

  it.each([
    ['MODEL_UNAVAILABLE', '当前账号不能使用这个分组，请换一个分组或模型后重试。'],
    ['TOOL_NOT_CONFIGURED', '当前账号的密钥已失效，重新发送后将自动更换新密钥'],
    ['TOOL_NOT_CONFIGURED', '对话用的 API Key 被你停用了'],
  ])('preserves only an exact matching account refusal for %s: %s', async (code, message) => {
    const { service, listAccountModels } = fixture()
    listAccountModels.mockRejectedValue(new NativeChatAdapterError(code, message))
    const list = await service.listProviders()
    expect(list.ok && list.data.providers.map(p => p.unavailableReason)).toEqual([message, message, message])
    for (const [wrongCode, wrongMessage] of [[code, message + ' private'], ['NETWORK_ERROR', message]]) {
      service.forget()
      listAccountModels.mockRejectedValue(new NativeChatAdapterError(wrongCode, wrongMessage))
      const invalid = await service.listProviders()
      expect(invalid.ok).toBe(true)
      expect(JSON.stringify(invalid)).not.toContain(message)
    }
  })

  it('falls back only to a ready tool, preserves explicit selections and publishes both events', async () => {
    const { service, index, emit, listAccountModels } = fixture()
    listAccountModels.mockImplementation(async (_lease, provider) => provider === 'dsh' ? [] : ['shared'])
    const choice = { defaultProviderId: 'codex', missingNotice: null }
    expect(await service.getDefaultProvider()).toMatchObject({ data: choice })
    expect(await service.listProviders()).toMatchObject({ data: {
      defaultProviderId: choice.defaultProviderId, missingDefaultProviderNotice: choice.missingNotice,
    } })
    expect(index.defaultProviderId).toBeNull()
    listAccountModels.mockResolvedValue([])
    service.forget()
    expect(await service.getDefaultProvider()).toMatchObject({ data: { defaultProviderId: null, missingNotice: null } })
    listAccountModels.mockResolvedValue(['shared'])
    expect(await service.setDefaultProvider({ providerId: 'claude' })).toMatchObject({ data: { defaultProviderId: 'claude' } })
    expect(index.defaultProviderId).toBe('claude')
    expect(emit.mock.calls.map(([event]) => event.type)).toEqual(['default-provider-changed', 'providers-changed'])
    expect(await service.getDefaultProvider()).toMatchObject({ data: { defaultProviderId: 'claude', missingNotice: null } })
  })

  it('tells only a customer who chose a tool that it cannot be used any more', async () => {
    const { service, index, readOptions, listAccountModels } = fixture()
    readOptions.mockImplementation(async (_lease, provider) => provider === 'claude'
      ? { ok: false, error: mapErrorToNativeChatError({ code: 'PROVIDER_UNAVAILABLE' }) }
      : { ok: true, data: capabilities(provider) })
    listAccountModels.mockImplementation(async (_lease, provider) => provider === 'dsh' ? [] : ['shared'])
    expect(await service.getDefaultProvider()).toMatchObject({ data: { defaultProviderId: 'codex', missingNotice: null } })
    index.defaultProviderId = 'claude'
    expect(await service.getDefaultProvider()).toMatchObject({ data: {
      defaultProviderId: 'codex', missingNotice: { previousValue: 'claude', fallbackValue: 'codex' },
    } })
  })

  it('never asks to install a tool the account has no models for', async () => {
    const { service, readOptions, listAccountModels } = fixture()
    readOptions.mockResolvedValue({ ok: false, error: mapErrorToNativeChatError({ code: 'TOOL_NOT_INSTALLED' }) })
    listAccountModels.mockImplementation(async (_lease, provider) => provider === 'dsh' ? [] : ['shared'])
    const list = await service.listProviders()
    expect(list).toMatchObject({ data: { defaultProviderId: 'codex', missingDefaultProviderNotice: null } })
    expect(list.ok && list.data.providers.map((entry) => entry.availability)).toEqual(['not-configured', 'not-installed', 'not-installed'])
  })

  it('does not call a tool missing before it knows whether the account could use it', async () => {
    const { service, readOptions, listAccountModels } = fixture()
    readOptions.mockResolvedValue({ ok: false, error: mapErrorToNativeChatError({ code: 'TOOL_NOT_INSTALLED' }) })
    listAccountModels.mockRejectedValueOnce(new Error('/private/raw'))
    expect(await service.getDefaults(codex)).toMatchObject({ error: { code: 'NETWORK_ERROR', customerMessage: '暂时无法读取当前账号的可用模型，请稍后重试。' } })
    expect(await service.getDefaults(codex)).toMatchObject({ error: { code: 'TOOL_NOT_INSTALLED' } })
  })

  it('asks for a new installation when the one on this computer cannot be used, in its own words', async () => {
    const { service, readOptions } = fixture()
    readOptions.mockResolvedValue({
      ok: false, error: { ...mapErrorToNativeChatError({ code: 'PROVIDER_UNAVAILABLE' }), customerMessage: '/private/raw', actionHint: 'install-tool' },
    })
    const customerMessage = '请在星芒里重新安装 Claude Code。'
    expect(await service.getDefaults({ providerId: 'claude' })).toMatchObject({ error: { code: 'PROVIDER_UNAVAILABLE', customerMessage, retryable: false, actionHint: 'install-tool' } })
    const list = await service.listProviders()
    expect(list.ok && list.data.providers.at(-1)).toMatchObject({ id: 'claude', availability: 'unavailable', unavailableReason: customerMessage })
  })

  it('shares one answer per tool and folder for a few minutes, but never a failure', async () => {
    const { service, readOptions } = fixture()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      await Promise.all([service.getProviderOptions(codex), service.getDefaults(codex)])
      await service.resolve(firstLease, 'codex', preferences, codex)
      expect(readOptions).toHaveBeenCalledTimes(1)
      await service.resolve(firstLease, 'codex', preferences, codex, '/another/project')
      expect(readOptions).toHaveBeenCalledTimes(2)
      clock.mockReturnValue(1_000_000 + 5 * 60_000)
      readOptions.mockResolvedValueOnce({ ok: false, error: mapErrorToNativeChatError({ code: 'TOOL_NOT_INSTALLED' }) })
      expect(await service.getDefaults(codex)).toMatchObject({ error: { code: 'TOOL_NOT_INSTALLED' } })
      expect(await service.getDefaults(codex)).toMatchObject({ ok: true })
      expect(readOptions).toHaveBeenCalledTimes(4)
      // An answer still on its way when things change is not kept either.
      service.forget()
      const pending = service.getDefaults(codex)
      service.forget('codex')
      await pending
      await service.getDefaults(codex)
      expect(readOptions).toHaveBeenCalledTimes(6)
    } finally {
      clock.mockRestore()
    }
  })

  it('discards a late model response if the same user signed in again while it was pending', async () => {
    const { service, state, emit, index, listAccountModels } = fixture()
    listAccountModels.mockImplementation(async () => {
      state.lease = { ...firstLease, sessionRevision: 3 }
      return ['shared']
    })
    const result = await service.updateDefaults({ ...codex, permissionMode: 'full-access' })
    expect(result).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(index.defaults).toEqual({})
    expect(emit).not.toHaveBeenCalled()
  })

  it('checks the lease inside queued writes and between notifications', async () => {
    const { service, state, index, deps, emit } = fixture()
    const update = deps.store.update
    deps.store.update = async (_lease, change) => {
      state.lease = { ...firstLease, siteId: 'api' }
      return change(index)
    }
    expect(await service.updateDefaults({ ...codex, permissionMode: 'full-access' }))
      .toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(index.defaults).toEqual({})
    state.lease = firstLease
    deps.store.update = update
    emit.mockImplementationOnce(() => { state.lease = null })
    expect(await service.setDefaultProvider(codex)).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('rejects accessors, inherited grants and unsupported providers before probing any tool', async () => {
    const { service, readOptions } = fixture()
    const accessor = vi.fn(() => 'full-access')
    const inherited = Object.assign(Object.create({ permissionMode: 'full-access' }), codex)
    const dynamic = Object.defineProperty({ ...codex }, 'permissionMode', { get: accessor, enumerable: true })
    for (const input of [inherited, dynamic, null, [], { ...codex, apiKey: 'sk-secret-token' }]) {
      expect(await service.updateDefaults(input)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(await service.getProviderOptions({ providerId: 'grok' })).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(await service.resolve(firstLease, 'claude', preferences, codex)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(accessor).not.toHaveBeenCalled()
    expect(readOptions).not.toHaveBeenCalled()
  })

  it('never switches an existing turn to another model or uses a removed permission when capabilities change', async () => {
    const { service, readOptions } = fixture()
    const invalidModel = { ...preferences, modelId: 'retired' }
    expect(await service.resolve(firstLease, 'codex', invalidModel, codex)).toMatchObject({ error: { code: 'MODEL_UNAVAILABLE' } })
    service.forget()
    readOptions.mockResolvedValue({ ok: true, data: { ...capabilities('codex'), permissionModes: ['full-access'] } })
    expect(await service.resolve(firstLease, 'codex', preferences, codex)).toMatchObject({ error: { code: 'PERMISSION_MODE_REQUIRED' } })
    expect(await service.resolve(firstLease, 'codex', preferences, { ...codex, permissionMode: 'ask' }))
      .toMatchObject({ error: { code: 'PERMISSION_MODE_UNSUPPORTED' } })
    service.forget()
    readOptions.mockResolvedValue({ ok: true, data: { ...capabilities('codex'), permissionModes: [] } })
    expect(await service.getProviderOptions(codex)).toMatchObject({ error: { code: 'PERMISSION_MODE_UNSUPPORTED' } })
  })

  it('keeps a pending patch inert and merges it into the newest stored preferences', async () => {
    const { service, index, emit } = fixture()
    const patch: { providerId: string; modelId: string; permissionMode?: 'full-access' } = { ...codex, modelId: 'plain' }
    const pending = service.updateDefaults(patch)
    patch.permissionMode = 'full-access'
    patch.modelId = 'shared'
    index.defaults.codex = { ...preferences, reasoningEffort: null, interactionMode: 'plan' }
    expect(await pending).toMatchObject({ ok: true, data: { modelId: 'plain', permissionMode: 'ask', interactionMode: 'plan' } })
    expect(index.defaults.codex).toMatchObject({ modelId: 'plain', permissionMode: 'ask', interactionMode: 'plan' })
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      type: 'defaults-changed', sessionRevision: firstLease.sessionRevision,
      defaults: expect.objectContaining({ modelId: 'plain', permissionMode: 'ask', interactionMode: 'plan' }),
    })
  })

  it('uses dynamic capabilities for the native default only and scrubs labels from the adapter', async () => {
    const { service, readOptions } = fixture()
    const native = capabilities('codex')
    readOptions.mockResolvedValue({ ok: true, data: {
      ...native, defaultModelId: 'shared',
      effortOptions: [{ id: 'medium', displayName: '/private/label' }], defaultEffort: 'medium',
      models: [
        { id: 'shared', displayName: 'sk-secret-token', isDefault: false, supportsImages: true, supportsReasoningEffort: true },
        { id: 'plain', displayName: '普通', isDefault: true, supportsImages: true, supportsReasoningEffort: true },
      ],
    } })
    const result = await service.getProviderOptions(codex)
    expect(result).toMatchObject({ ok: true, data: {
      selectedModelId: 'shared', selectedReasoningEffort: 'medium',
      models: [
        { displayName: 'shared', contextWindowTokens: 99999, isDefault: true, reasoningEfforts: [{ displayName: 'medium' }] },
        { displayName: '普通', isDefault: false, supportsReasoningEffort: false },
      ],
    } })
    expect(JSON.stringify(result)).not.toMatch(/private|secret-token/)
    service.forget()
    readOptions.mockResolvedValue({ ok: true, data: capabilities('claude') })
    expect(await service.getProviderOptions(codex)).toMatchObject({ error: { code: 'PROVIDER_UNAVAILABLE' } })
  })

  it('fails closed for malformed leases and never discloses storage exceptions', async () => {
    const { service, state, readOptions, deps } = fixture()
    state.lease = { ...firstLease, userId: -1 }
    expect(await service.getProviderOptions(codex)).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(readOptions).not.toHaveBeenCalled()
    state.lease = firstLease
    deps.store.read = async () => { throw new Error('/secret/account-data') }
    const result = await service.getDefaults(codex)
    expect(result).toMatchObject({ ok: false, error: { code: 'CONVERSATION_READ_FAILED' } })
    expect(JSON.stringify(result)).not.toContain('/secret')
  })
})
