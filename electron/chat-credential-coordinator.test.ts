import { describe, expect, it, vi } from 'vitest'
import {
  chatKeyStatusUnknownMessage,
  createChatCredentialCoordinator,
  type ChatKeyStoreLike,
} from './chat-credential-coordinator'
import type { StoredChatKey } from './chat-key-store'
import type { RelayBackendClient } from './relay-backend'
import type { NewApiAccountKey } from './new-api-client'
import { chatKeyQuotaExhaustedMessage } from './account-key-quota'
import { noteModelProbeFailure } from './ai-request-quota'
import { safeAccountError } from './native-chat/service-runtime-errors'
import type { AccountGroupHints } from './managed-cli-groups'

function setup(overrides: {
  userId?: number
  cached?: StoredChatKey[]
  storeFailure?: Error
  keys?: NewApiAccountKey[]
  groups?: string[]
  siteId?: 'solov' | 'solov-api'
  loadAccountGroupHints?: () => Promise<AccountGroupHints | null>
  // new-api lists a group's models with the login session; Sub2API has no such read.
  groupModels?: Record<string, string[]>
} = {}) {
  let userId = overrides.userId ?? 7
  let sessionRevision = 0
  let cached = overrides.cached ?? []
  let revision = 0
  const accountService = {
    getSessionState: vi.fn(() => ({ authenticated: true, account: { userId, username: 'tester' } })),
    getSessionRevision: vi.fn(() => sessionRevision),
    getActiveSiteId: vi.fn(() => overrides.siteId ?? 'solov'),
    listUsableGroups: vi.fn(async () => (overrides.groups ?? ['codex-pro', '生图分组'])
      .map((name, index) => ({ name, description: '', ratio: index + 1 }))),
    provisionCliKey: vi.fn(async (input: { name?: string; group?: string } = {}) => ({
      id: 10,
      name: input.name ?? 'generated',
      key: `sk-${userId}-${input.group}`,
    })),
    listKeys: vi.fn(async () => ({ page: 1, pageSize: 100, total: overrides.keys?.length ?? 0, keys: overrides.keys ?? [] })),
    ...(overrides.groupModels ? { listGroupModels: vi.fn(async (group: string) => overrides.groupModels?.[group] ?? []) } : {}),
  } as unknown as Pick<RelayBackendClient, 'getSessionState' | 'getActiveSiteId' | 'listUsableGroups' | 'provisionCliKey' | 'listKeys' | 'listGroupModels'>
  const store: ChatKeyStoreLike = {
    read: vi.fn(async (targetUserId) => cached.filter((entry) => entry.userId === targetUserId)),
    captureRevision: vi.fn(() => revision),
    remove: vi.fn(async (targetUserId, group) => {
      revision += 1
      cached = cached.filter((entry) => !(entry.userId === targetUserId && entry.group === group))
    }),
    upsert: vi.fn(async (entry, expectedRevision = revision) => {
      if (overrides.storeFailure) throw overrides.storeFailure
      if (expectedRevision !== revision) return false
      cached = [entry, ...cached.filter((candidate) => !(
        candidate.userId === entry.userId && candidate.group === entry.group
      ))]
      return true
    }),
  }
  const modelService = {
    fetchAvailableModels: vi.fn(async (key: string) => key.includes('生图')
      ? ['gpt-image-2', 'jimeng_high_aes_general_v21_L']
      : ['gpt-5.4']),
  }
  const coordinator = createChatCredentialCoordinator({
    accountService,
    keyStore: store,
    modelService,
    ...(overrides.loadAccountGroupHints ? { loadAccountGroupHints: overrides.loadAccountGroupHints } : {}),
  })
  return {
    coordinator,
    accountService,
    store,
    modelService,
    invalidate: () => { revision += 1 },
    switchUser: (next: number) => { userId = next; sessionRevision += 1 },
  }
}

describe('chat credential coordinator', () => {
  const savedChat = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat', key: 'sk-fixture-only' }

  it('lists a cached legacy group read-only and never replaces an invalid key on a later read', async () => {
    const { coordinator, store, modelService, accountService } = setup({ siteId: 'solov-api', cached: [savedChat] })
    await expect(coordinator.prepareGroup(savedChat.group, { readOnly: true })).resolves.toEqual({ group: savedChat.group, models: ['gpt-5.4'], keyCreated: false })
    modelService.fetchAvailableModels.mockRejectedValueOnce(new Error('服务返回 401'))
    await expect(coordinator.prepareGroup(savedChat.group, { readOnly: true })).rejects.toThrow('生成')
    expect(store.remove).not.toHaveBeenCalled()
    expect(store.upsert).not.toHaveBeenCalled()
    expect(accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(accountService.listKeys).not.toHaveBeenCalled()
  })

  it('does not resume an old model lookup against a different account after a cached credential fails', async () => {
    const f = setup({ siteId: 'solov-api', cached: [savedChat] })
    f.modelService.fetchAvailableModels.mockImplementationOnce(async () => {
      f.switchUser(8)
      throw new Error('服务返回 401')
    })
    await expect(f.coordinator.prepareGroup(savedChat.group)).rejects.toThrow('账号已切换')
    expect(f.accountService.listKeys).not.toHaveBeenCalled()
    expect(f.accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(f.store.remove).not.toHaveBeenCalled()
  })

  it('stops before reading another page of keys if the login changes during the first page', async () => {
    const f = setup({ siteId: 'solov-api', cached: [savedChat] })
    f.modelService.fetchAvailableModels.mockRejectedValueOnce(new Error('服务返回 401'))
    vi.mocked(f.accountService.listKeys).mockImplementationOnce(async () => {
      f.switchUser(8)
      return { page: 1, pageSize: 1, total: 2, keys: [{ id: 1 } as NewApiAccountKey] }
    })
    await expect(f.coordinator.prepareGroup(savedChat.group)).rejects.toThrow('账号已切换')
    expect(f.accountService.listKeys).toHaveBeenCalledOnce()
    expect(f.store.remove).not.toHaveBeenCalled()
  })

  it('uses an encrypted local cache without provisioning and returns no key from prepareGroup', async () => {
    const cached: StoredChatKey = {
      userId: 7,
      group: 'codex-pro',
      keyId: 3,
      keyName: 'xingmang-chat-cached',
      key: 'sk-cached-secret',
    }
    const { coordinator, accountService, modelService } = setup({ cached: [cached] })

    const prepared = await coordinator.prepareGroup('codex-pro')

    expect(prepared).toEqual({ group: 'codex-pro', models: ['gpt-5.4'], keyCreated: false })
    expect(JSON.stringify(prepared)).not.toContain(cached.key)
    expect(accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(modelService.fetchAvailableModels).toHaveBeenCalledWith(cached.key, { bypassCache: true })
  })

  it('uses a cached key named after the account, the group and 对话', async () => {
    const cached: StoredChatKey = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'tester-codex-pro-对话', key: 'sk-chat-secret' }
    const { coordinator, accountService } = setup({ cached: [cached] })

    await expect(coordinator.resolveCredential('codex-pro')).resolves.toMatchObject({ keyCreated: false, keyId: 3 })
    expect(accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  // 以前对话按分组复用，缓存里存的可能是同组工具那把：两边额度会互相连累（#1077）。
  it.each(['tester-codex-pro', 'xingmang-desktop-codex', 'hand-made'])(
    'issues a chat key of its own instead of a cached %s key it once took over by group',
    async (keyName) => {
      const cached: StoredChatKey = { userId: 7, group: 'codex-pro', keyId: 3, keyName, key: 'sk-tool-secret' }
      const { coordinator, accountService, modelService, store } = setup({ cached: [cached] })

      const credential = await coordinator.resolveCredential('codex-pro')

      expect(credential).toMatchObject({ keyCreated: true, keyId: 10, apiKey: 'sk-7-codex-pro' })
      expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({ group: 'codex-pro', purpose: 'chat' }))
      expect(modelService.fetchAvailableModels).not.toHaveBeenCalledWith(cached.key, expect.anything())
      await expect(store.read(7)).resolves.toEqual([expect.objectContaining({ group: 'codex-pro', keyId: 10 })])
    },
  )

  it('provisions and saves a missing group once for concurrent callers', async () => {
    const { coordinator, accountService, store } = setup()

    const [first, second] = await Promise.all([
      coordinator.resolveCredential('生图分组'),
      coordinator.resolveCredential('生图分组'),
    ])

    expect(first).toEqual(second)
    expect(first.keyCreated).toBe(true)
    expect(accountService.provisionCliKey).toHaveBeenCalledTimes(1)
    // 对话签的 Key 跟同分组的命令行工具分开起名（「用户名-分组-对话」），由账号客户端换名字。
    expect(accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({ group: '生图分组', purpose: 'chat' }))
    expect(store.upsert).toHaveBeenCalledTimes(1)
  })

  it('filters and orders the production image group models before exposing them', async () => {
    const context = setup()
    vi.mocked(context.modelService.fetchAvailableModels).mockResolvedValue([
      'gpt-image-3',
      'gpt-4o',
      'gpt-image-2-2026-04-21',
      'jimeng_high_aes_general_v21_L',
      'gpt-image-2',
    ])
    const prepared = await context.coordinator.prepareGroup('生图分组')
    expect(prepared.models).toEqual([
      'gpt-image-2',
      'jimeng_high_aes_general_v21_L',
      // Not in the curated order, so it follows the curated ones.
      'gpt-image-3',
    ])
  })

  it('curates the renamed image group from the group map without a client release', async () => {
    const loadAccountGroupHints = vi.fn(async () => ({ image: ['画图-新名字', '图片模型-中转/订阅'] }))
    const context = setup({ groups: ['codex-pro', '画图-新名字'], loadAccountGroupHints })
    vi.mocked(context.modelService.fetchAvailableModels).mockResolvedValue(['gpt-4o', 'gpt-image-3', 'gpt-image-2'])

    await expect(context.coordinator.prepareGroup('画图-新名字')).resolves.toMatchObject({
      models: ['gpt-image-2', 'gpt-image-3'],
    })
    await expect(context.coordinator.prepareGroup('codex-pro')).resolves.toMatchObject({
      models: ['gpt-4o', 'gpt-image-3', 'gpt-image-2'],
    })
    expect(loadAccountGroupHints).toHaveBeenCalledTimes(2)
  })

  it('keeps listing every model when the group map cannot be read', async () => {
    const context = setup({
      groups: ['画图-新名字'],
      loadAccountGroupHints: vi.fn(async () => { throw new Error('service status unavailable') }),
    })
    vi.mocked(context.modelService.fetchAvailableModels).mockResolvedValue(['gpt-4o', 'gpt-image-2'])

    await expect(context.coordinator.prepareGroup('画图-新名字')).resolves.toMatchObject({
      models: ['gpt-4o', 'gpt-image-2'],
    })
  })

  it('ignores the xm group map for the legacy relay account', async () => {
    const loadAccountGroupHints = vi.fn(async () => ({ image: ['openai'] }))
    const context = setup({ siteId: 'solov-api', groups: ['openai'], loadAccountGroupHints })
    vi.mocked(context.modelService.fetchAvailableModels).mockResolvedValue(['gpt-4o', 'gpt-image-2'])

    await expect(context.coordinator.prepareGroup('openai')).resolves.toMatchObject({
      models: ['gpt-4o', 'gpt-image-2'],
    })
    expect(loadAccountGroupHints).not.toHaveBeenCalled()
  })

  it('rejects groups not returned by the server', async () => {
    const { coordinator, accountService } = setup()
    await expect(coordinator.prepareGroup('not-allowed')).rejects.toThrow('不可使用分组')
    expect(accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('rejects a result when the account changes while models load', async () => {
    const context = setup()
    let release: () => void = () => undefined
    const blocked = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(context.modelService.fetchAvailableModels).mockImplementation(async () => {
      await blocked
      return ['gpt-5.4']
    })
    const result = context.coordinator.prepareGroup('codex-pro')
    await vi.waitFor(() => expect(context.modelService.fetchAvailableModels).toHaveBeenCalled())
    context.switchUser(9)
    release()
    await expect(result).rejects.toThrow('账号已切换，已停止本次 AI 聊天初始化')
    expect(context.store.upsert).not.toHaveBeenCalled()
  })

  it('does not reuse an in-flight credential after leaving and returning to the same account', async () => {
    const context = setup()
    let releaseOld: () => void = () => undefined
    const oldModels = new Promise<void>((resolve) => { releaseOld = resolve })
    vi.mocked(context.modelService.fetchAvailableModels).mockImplementationOnce(async () => {
      await oldModels
      return ['gpt-5.4']
    })

    const oldRequest = context.coordinator.prepareGroup('codex-pro')
    await vi.waitFor(() => expect(context.modelService.fetchAvailableModels).toHaveBeenCalledTimes(1))
    context.switchUser(9)
    context.switchUser(7)
    const newRequest = context.coordinator.prepareGroup('codex-pro')
    expect(newRequest).not.toBe(oldRequest)
    await expect(newRequest).resolves.toMatchObject({ group: 'codex-pro' })
    releaseOld()
    await expect(oldRequest).rejects.toThrow('账号已切换')
  })

  it('returns a storage warning after remote success without provisioning again', async () => {
    const { coordinator, accountService } = setup({ storeFailure: new Error('磁盘只读') })
    const credential = await coordinator.resolveCredential('codex-pro')
    expect(credential.storageWarning).toBe('磁盘只读')
    expect(credential.apiKey).toContain('sk-7-codex-pro')
    expect(accountService.provisionCliKey).toHaveBeenCalledTimes(1)
  })

  it('replaces a cached key after the model endpoint reports authentication failure', async () => {
    const cached: StoredChatKey = {
      userId: 7,
      group: 'codex-pro',
      keyId: 3,
      keyName: 'xingmang-chat-expired',
      key: 'sk-expired-secret',
    }
    const context = setup({ cached: [cached] })
    vi.mocked(context.modelService.fetchAvailableModels)
      .mockRejectedValueOnce(new Error('模型查询失败，服务返回 401'))
      .mockResolvedValueOnce(['gpt-5.4'])

    const result = await context.coordinator.resolveCredential('codex-pro')

    expect(result.keyCreated).toBe(true)
    expect(result.apiKey).toContain('sk-7-codex-pro')
    expect(context.store.remove).toHaveBeenCalledWith(7, 'codex-pro')
    expect(context.accountService.provisionCliKey).toHaveBeenCalledTimes(1)
    expect(context.store.upsert).toHaveBeenCalledTimes(1)
  })

  it.each([
    '模型查询失败，服务返回 403：该令牌状态不可用', '模型查询失败，服务返回 403：API key is disabled',
    '模型查询失败，服务返回 403：API_KEY_DISABLED', '模型查询失败，服务返回 403：API_KEY_EXPIRED', '模型查询失败，服务返回 403：该令牌已过期',
    '该令牌状态不可用', 'API_KEY_DISABLED', 'API_KEY_EXPIRED', '该令牌已过期', '服务返回 401',
  ])(
    'rechecks and replaces a missing cached credential exactly once after a model probe says %s', async message => {
      const cached = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat', key: 'fixture-only-expired' }
      const context = setup({ cached: [cached] })
      context.modelService.fetchAvailableModels.mockRejectedValueOnce(new Error(message))
      await expect(context.coordinator.resolveCredential(cached.group)).resolves.toMatchObject({ keyCreated: true, keyId: 10 })
      expect(context.accountService.listKeys).toHaveBeenCalledTimes(1)
      expect(context.store.remove).toHaveBeenCalledTimes(1)
      expect(context.accountService.provisionCliKey).toHaveBeenCalledTimes(1)
      expect(context.modelService.fetchAvailableModels).toHaveBeenCalledTimes(2)
      expect(context.store.upsert).toHaveBeenCalledTimes(1)
    },
  )

  it('keeps a stopped key when the account list is unavailable', async () => {
    const cached = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat', key: 'fixture-only-disabled' }
    const context = setup({ cached: [cached] })
    context.modelService.fetchAvailableModels.mockRejectedValueOnce(new Error('模型查询失败，服务返回 403：该令牌状态不可用'))
    vi.mocked(context.accountService.listKeys).mockRejectedValueOnce(new Error('private'))
    await expect(context.coordinator.resolveCredential(cached.group)).rejects.toThrow(chatKeyStatusUnknownMessage)
    expect(context.store.remove).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('keeps a periodic refusal and only the safe tail when wrapping a cached key limit', async () => {
    const cached = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat', key: 'fixture-only-disabled-Bs42' }
    const context = setup({ cached: [cached], siteId: 'solov-api' })
    const refusal = noteModelProbeFailure(new Error('模型查询失败，服务返回 403：private'), 403,
      { error: { type: 'billing_error', message: 'api key 每周限额已用完' } }, 'sub2api')
    context.modelService.fetchAvailableModels.mockRejectedValueOnce(refusal)
    const error = await context.coordinator.resolveCredential(cached.group).then(() => null, (cause: unknown) => cause)
    expect(error).toMatchObject({ keyTail: 'Bs42' })
    const safe = safeAccountError(error, { siteId: 'api', keyTail: 'Bs42' })
    expect(safe).toMatchObject({ code: 'CHAT_ALLOWANCE_LIMIT', actionHint: 'retry' })
    expect(safe.customerMessage).toContain('尾号 Bs42')
    expect(safe.customerMessage).toContain('每周限额已用完')
    expect(safe.customerMessage).not.toMatch(/改额度|private|fixture-only|充值/)
    expect(context.store.remove).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it.each([
    '403：disabled', '403：account disabled', '403：IP 不在访问白名单',
    '403：分组 invalid api key 已被弃用', '403：无权访问 令牌已过期 分组',
    '403：No permission to access group API_KEY_EXPIRED',
    '403：上游返回 invalid api key', '401：provider: invalid api key',
    '403：API key has an invalid IP restriction', '503：invalid api key',
  ])('never rotates a cached key for an ambiguous or unrelated refusal: %s', async reason => {
    const cached = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat', key: 'fixture-only-restricted' }
    const context = setup({ cached: [cached] })
    const refusal = new Error(`模型查询失败，服务返回 ${reason}`)
    context.modelService.fetchAvailableModels.mockRejectedValueOnce(refusal)
    await expect(context.coordinator.resolveCredential(cached.group)).rejects.toBe(refusal)
    expect(context.store.remove).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(context.modelService.fetchAvailableModels).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['该令牌状态不可用', 1, 50, '状态不可用'],
    ['API_KEY_DISABLED', 2, 50, '对话用的 API Key 被你停用了'],
    ['该令牌状态不可用', 2, 0, '对话用的 API Key 被你停用了'],
    ['API key is disabled', 4, 0, chatKeyQuotaExhaustedMessage],
  ] as const)('respects the account record after %s with status %i', async (detail, status, remainQuota, expected) => {
    const cached = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat', key: 'fixture-only-disabled' }
    const context = setup({ cached: [cached], keys: [{
      id: 3, name: cached.keyName, maskedKey: '', group: cached.group, status, remainQuota,
      unlimitedQuota: false, usedQuota: 10, createdAt: '', expiredAt: null, accessedAt: null,
    }] })
    context.modelService.fetchAvailableModels.mockRejectedValueOnce(new Error(`模型查询失败，服务返回 403：${detail}`))
    await expect(context.coordinator.resolveCredential(cached.group)).rejects.toThrow(expected)
    expect(context.accountService.listKeys).toHaveBeenCalledTimes(1)
    expect(context.store.remove).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it.each([
    ['模型查询失败，服务返回 401', 25],
    ['模型查询失败，服务返回 403：令牌已禁用', 0],
  ] as const)('keeps the same disabled key and its cap until the owner re-enables it after %s', async (message, remainQuota) => {
    const cached = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'tester-codex-pro-对话', key: 'fixture-only-local' }
    const record = {
      id: 3, name: cached.keyName, maskedKey: '', group: cached.group, status: 2, remainQuota,
      unlimitedQuota: false, usedQuota: 500, createdAt: '', expiredAt: null, accessedAt: null,
    }
    const context = setup({ cached: [cached], keys: [record] })
    vi.mocked(context.modelService.fetchAvailableModels).mockRejectedValueOnce(new Error(message))

    await expect(context.coordinator.resolveCredential(cached.group)).rejects.toThrow('对话用的 API Key 被你停用了')
    expect(context.store.remove).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(context.modelService.fetchAvailableModels).toHaveBeenCalledTimes(1)

    record.status = 1
    await expect(context.coordinator.resolveCredential(cached.group)).resolves.toMatchObject({ keyCreated: false, keyId: 3 })
    expect(context.store.upsert).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('stops instead of replacing a cached key whose own cap is used up (401 like a deleted key)', async () => {
    const cached: StoredChatKey = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat-1', key: 'sk-capped-secret' }
    const context = setup({
      cached: [cached],
      keys: [{
        id: 3, name: 'xingmang-chat-1', maskedKey: '', group: 'codex-pro', status: 4, remainQuota: 0,
        unlimitedQuota: false, usedQuota: 500, createdAt: '', expiredAt: null, accessedAt: null,
      }],
    })
    vi.mocked(context.modelService.fetchAvailableModels).mockRejectedValueOnce(new Error('模型查询失败，服务返回 401'))

    await expect(context.coordinator.resolveCredential('codex-pro')).rejects.toThrow(chatKeyQuotaExhaustedMessage)
    expect(context.store.remove).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('keeps a cached key instead of replacing it when the key list cannot tell a used-up cap from a deleted key', async () => {
    const cached: StoredChatKey = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat-1', key: 'sk-capped-secret' }
    const context = setup({ cached: [cached] })
    vi.mocked(context.modelService.fetchAvailableModels).mockRejectedValueOnce(new Error('模型查询失败，服务返回 401'))
    vi.mocked(context.accountService.listKeys).mockRejectedValueOnce(new Error('network down'))

    await expect(context.coordinator.resolveCredential('codex-pro')).rejects.toThrow(chatKeyStatusUnknownMessage)
    expect(context.store.remove).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('stops when the upstream names the key quota itself', async () => {
    const cached: StoredChatKey = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat', key: 'sk-capped-secret' }
    const context = setup({ cached: [cached] })
    vi.mocked(context.modelService.fetchAvailableModels).mockRejectedValueOnce(new Error('服务返回 429：API key 额度已用完'))

    await expect(context.coordinator.resolveCredential('codex-pro')).rejects.toThrow(chatKeyQuotaExhaustedMessage)
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it.each(['服务返回 429：API key 额度已用完', '模型查询失败，服务返回 401'])('identifies the capped chat key by its display tail only for %s', async message => {
    const cached = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'xingmang-chat', key: 'fixture-only-private-X7a9' }
    const context = setup({ cached: [cached], keys: [{
      id: 3, name: cached.keyName, maskedKey: '', group: cached.group, status: 4, remainQuota: 0,
      unlimitedQuota: false, usedQuota: 500, createdAt: '', expiredAt: null, accessedAt: null,
    }] })
    vi.mocked(context.modelService.fetchAvailableModels).mockRejectedValueOnce(new Error(message))
    const error = await context.coordinator.resolveCredential(cached.group).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ keyTail: 'X7a9', message: chatKeyQuotaExhaustedMessage })
    expect(JSON.stringify(error)).not.toContain('fixture-only')
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(context.store.remove).not.toHaveBeenCalled()
  })

  it('keeps a cached key when model loading fails for an ordinary network error', async () => {
    const cached: StoredChatKey = {
      userId: 7,
      group: 'codex-pro',
      keyId: 3,
      keyName: 'xingmang-chat-cached',
      key: 'sk-cached-secret',
    }
    const context = setup({ cached: [cached] })
    vi.mocked(context.modelService.fetchAvailableModels)
      .mockRejectedValueOnce(new Error('模型查询失败，请检查网络连接'))

    await expect(context.coordinator.resolveCredential('codex-pro'))
      .rejects.toThrow('请检查网络连接')
    expect(context.store.remove).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(context.store.upsert).not.toHaveBeenCalled()
  })

  it('does not replace a cached key for a generic 403 permission failure', async () => {
    const cached: StoredChatKey = {
      userId: 7,
      group: 'codex-pro',
      keyId: 3,
      keyName: 'xingmang-chat-restricted',
      key: 'sk-restricted-secret',
    }
    const context = setup({ cached: [cached] })
    vi.mocked(context.modelService.fetchAvailableModels)
      .mockRejectedValueOnce(new Error('模型查询失败，服务返回 403：IP 不在访问白名单'))

    await expect(context.coordinator.resolveCredential('codex-pro'))
      .rejects.toThrow('IP 不在访问白名单')
    expect(context.store.remove).not.toHaveBeenCalled()
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('retries instead of reviving a key invalidated during first-time initialization', async () => {
    const context = setup()
    let finishFirstProvision: () => void = () => undefined
    vi.mocked(context.accountService.provisionCliKey)
      .mockReturnValueOnce(new Promise((resolve) => {
        finishFirstProvision = () => resolve({ id: 42, name: 'revoked', key: 'sk-revoked-secret' })
      }))
      .mockResolvedValueOnce({ id: 43, name: 'replacement', key: 'sk-replacement-secret' })

    const pending = context.coordinator.resolveCredential('codex-pro')
    await vi.waitFor(() => expect(context.accountService.provisionCliKey).toHaveBeenCalledTimes(1))
    context.invalidate()
    finishFirstProvision()

    await expect(pending).resolves.toMatchObject({ keyId: 43, keyName: 'replacement' })
    expect(context.accountService.provisionCliKey).toHaveBeenCalledTimes(2)
    expect(context.store.upsert).toHaveBeenCalledTimes(2)
    await expect(vi.mocked(context.store.upsert).mock.results[0].value).resolves.toBe(false)
  })

  it('lists groups only for an authenticated account', async () => {
    const { coordinator } = setup()
    await expect(coordinator.listGroups()).resolves.toHaveLength(2)
  })
})

// 0.2.22 回归审查第 1 条：new-api 上签一把密钥要取一次明文，那个接口按出口 IP 20 分钟只给 20 次，
// 和登录、续登录、充值下单共用。菜单列模型不能为每个分组都签一把。
describe('chat credential coordinator on new-api: preparing a group signs no key', () => {
  const xmGroups = ['Claude Max/订阅', 'Claude Pro/订阅', 'Claude 官转', 'Claude 逆向', 'GPT', 'GPT Plus', 'Grok', 'Grok Heavy', 'Gemini', '图片模型', '视频模型']

  it('lists a group through the login session without reading, signing or using a key', async () => {
    const cached: StoredChatKey = { userId: 7, group: 'codex-pro', keyId: 3, keyName: 'tester-codex-pro-对话', key: 'sk-chat-secret' }
    const context = setup({ cached: [cached], groupModels: { 'codex-pro': ['gpt-6-astra', 'gpt-5.4'] } })

    const prepared = await context.coordinator.prepareGroup('codex-pro')

    expect(prepared).toEqual({ group: 'codex-pro', models: ['gpt-6-astra', 'gpt-5.4'], keyCreated: false })
    expect(context.accountService.listGroupModels).toHaveBeenCalledWith('codex-pro')
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(context.modelService.fetchAvailableModels).not.toHaveBeenCalled()
    expect(context.store.read).not.toHaveBeenCalled()
    expect(context.accountService.listUsableGroups).not.toHaveBeenCalled()
  })

  it('opens the menu over every group of the account for no key, then signs one where the customer sends', async () => {
    const context = setup({ groups: xmGroups, groupModels: Object.fromEntries(xmGroups.map((group) => [group, ['gpt-5.4']])) })

    await Promise.all(xmGroups.map((group) => context.coordinator.prepareGroup(group)))
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()

    await expect(context.coordinator.resolveCredential('GPT')).resolves.toMatchObject({ keyCreated: true, models: ['gpt-5.4'] })
    expect(context.accountService.provisionCliKey).toHaveBeenCalledTimes(1)
    expect(context.accountService.provisionCliKey).toHaveBeenCalledWith(expect.objectContaining({ group: 'GPT', purpose: 'chat' }))
    // 第二句话复用本机存下的那把，不再签。
    await context.coordinator.resolveCredential('GPT')
    expect(context.accountService.provisionCliKey).toHaveBeenCalledTimes(1)
  })

  it('still curates the image group from the group map', async () => {
    const context = setup({
      groups: ['画图-新名字'],
      groupModels: { '画图-新名字': ['gpt-4o', 'gpt-image-3', 'gpt-image-2', 'gpt-image-2-2026-04-21'] },
      loadAccountGroupHints: vi.fn(async () => ({ image: ['画图-新名字'] })),
    })

    await expect(context.coordinator.prepareGroup('画图-新名字')).resolves.toMatchObject({ models: ['gpt-image-2', 'gpt-image-3'] })
  })

  it('tells a group the account cannot use apart from a group with no models', async () => {
    const context = setup({ groups: ['codex-pro', 'empty'], groupModels: {} })

    await expect(context.coordinator.prepareGroup('empty')).resolves.toEqual({ group: 'empty', models: [], keyCreated: false })
    await expect(context.coordinator.prepareGroup('not-allowed')).rejects.toThrow('当前账号不可使用分组「not-allowed」')
    expect(context.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('rejects the list when the account changes while it loads', async () => {
    const context = setup({ groupModels: {} })
    let release: () => void = () => undefined
    const blocked = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(context.accountService.listGroupModels!).mockImplementation(async () => {
      await blocked
      return ['gpt-5.4']
    })

    const result = context.coordinator.prepareGroup('codex-pro')
    await vi.waitFor(() => expect(context.accountService.listGroupModels).toHaveBeenCalled())
    context.switchUser(9)
    release()
    await expect(result).rejects.toThrow('账号已切换')
  })

  it('rejects a malformed group before asking the server', async () => {
    const context = setup({ groupModels: {} })
    await expect(context.coordinator.prepareGroup('a\u0000b')).rejects.toThrow('AI聊天分组格式错误')
    expect(context.accountService.listGroupModels).not.toHaveBeenCalled()
  })
})
