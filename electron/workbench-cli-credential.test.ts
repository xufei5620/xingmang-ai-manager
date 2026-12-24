import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { resolveWorkbenchCliCredential, type ManagedCliKeyStoreLike } from './account-cli-provisioner'
import { activeProviderIds, resolveManagedCliKeyProfiles, type ActiveProviderId } from './catalog'
import { defaultCliModels } from './cli-model-defaults'
import type { StoredManagedCliKey } from './managed-cli-key-store'

type Account = Parameters<typeof resolveWorkbenchCliCredential>[0]
type Expected = Parameters<typeof resolveWorkbenchCliCredential>[5]

const secret = 'sk-synthetic-credential-123'
const detail = 'private-backend-detail ' + secret

function fixture(provider: ActiveProviderId = 'codex', siteId: Expected['siteId'] = 'solov') {
  const expected = { siteId, userId: 17, revision: 9 }
  const current = { ...expected, authenticated: true, cacheSite: siteId }
  const profiles = resolveManagedCliKeyProfiles(siteId)
  const profile = profiles[provider]
  const issued = { id: 71, name: profile.keyName, key: secret }
  const cached: StoredManagedCliKey = { ...issued, provider, group: profile.group }
  const provisionCliKey = vi.fn<Account['provisionCliKey']>(async () => issued)
  const getCliModelHints = vi.fn<NonNullable<Account['getCliModelHints']>>(async () => null)
  const listUsableGroups = vi.fn(async () => [{ name: profile.group, description: 'test', ratio: 1 }])
  const revokeKey = vi.fn<NonNullable<Account['revokeKey']>>()
  const account: Account = {
    getSessionState: () => ({
      authenticated: current.authenticated,
      account: { userId: current.userId, username: 'test', group: null, role: null, quota: null, usedQuota: null },
    }),
    getActiveSiteId: () => current.siteId,
    getSessionRevision: () => current.revision,
    provisionCliKey, listUsableGroups, getCliModelHints, revokeKey,
  }
  const store = {
    getSiteId: () => current.cacheSite,
    read: vi.fn<ManagedCliKeyStoreLike['read']>(async () => []),
    save: vi.fn<ManagedCliKeyStoreLike['save']>(async () => true),
    remove: vi.fn<ManagedCliKeyStoreLike['remove']>(async () => undefined),
  }
  const fetchAvailableModels = vi.fn(async () => [defaultCliModels[provider]])
  const resolve = (preferredModel?: string) => resolveWorkbenchCliCredential(
    account, { fetchAvailableModels }, provider, preferredModel, store, expected,
  )
  return { resolve, expected, current, profile, issued, cached, store, account,
    provisionCliKey, listUsableGroups, getCliModelHints, revokeKey, fetchAvailableModels }
}

function regroupFixture(siteId: Expected['siteId']) {
  const f = fixture('codex', siteId)
  const previous = { ...f.cached, id: 62, group: 'Previous GPT', key: 'sk-synthetic-previous-credential' }
  const entry = {
    id: previous.id, name: previous.name, group: previous.group, maskedKey: 'sk-****', status: 1,
    remainQuota: 25, unlimitedQuota: false, usedQuota: 3, createdAt: '', expiredAt: null as string | null, accessedAt: null,
  }
  f.store.read.mockResolvedValue([previous])
  f.account.listKeys = vi.fn(async () => ({ page: 1, pageSize: 100, total: 1, keys: [entry] }))
  return { ...f, previous, entry }
}

describe('resolveWorkbenchCliCredential', () => {
  describe.each(['solov', 'solov-api'] as const)('regrouping on %s', siteId => {
    it.each([
      { status: 2 }, { status: 3 }, { status: 4 }, { status: 0 },
      { status: 1, remainQuota: 0 }, { status: 1, expiredAt: '2020-01-01T00:00:00Z' },
    ])('does not replace an unusable key even if the new group is active (case %#)', async changes => {
      const f = regroupFixture(siteId)
      Object.assign(f.entry, changes)
      await expect(f.resolve()).rejects.toThrow(changes.status === 4 ? /额度已用完/ : /密钥|额度/)
      expect(f.provisionCliKey).not.toHaveBeenCalled()
      expect(f.store.save).not.toHaveBeenCalled()
      expect(f.fetchAvailableModels).not.toHaveBeenCalled()
    })

    it('will not assume the old key is unrestricted if there is no way to check it', async () => {
      const f = regroupFixture(siteId)
      delete f.account.listKeys
      await expect(f.resolve()).rejects.toThrow(/密钥/)
      expect(f.provisionCliKey).not.toHaveBeenCalled()
    })

    it('does not treat an unreadable cache as a missing key', async () => {
      const f = regroupFixture(siteId)
      f.store.read.mockRejectedValueOnce(new Error(detail))
      await expect(f.resolve()).rejects.toThrow(/密钥/)
      expect(f.provisionCliKey).not.toHaveBeenCalled()
    })

    it('refuses a forced replacement that resolves back to the old credential', async () => {
      const f = regroupFixture(siteId)
      f.provisionCliKey.mockResolvedValue(f.previous)
      await expect(f.resolve()).rejects.toThrow(/密钥/)
      expect(f.store.save).not.toHaveBeenCalled()
      expect(f.fetchAvailableModels).not.toHaveBeenCalled()
    })

    it('keeps the remaining allowance of an active key and reuses a successful cache write', async () => {
      const f = regroupFixture(siteId)
      f.store.save.mockImplementation(async (_id, keys) => {
        f.store.read.mockResolvedValue([...keys])
        return true
      })
      await expect(f.resolve()).resolves.toMatchObject({ apiKey: secret })
      await expect(f.resolve()).resolves.toMatchObject({ apiKey: secret })
      expect(f.provisionCliKey).toHaveBeenCalledExactlyOnceWith({
        group: f.profile.group, name: f.profile.keyName, fresh: true, remainQuota: 25, unlimitedQuota: false, expiredTime: -1,
      }, expect.objectContaining({ provider: 'codex', confirmExpiredReplacement: false }))
    })

    it.each(['save error', 'revision conflict', 'second read error'])(
      'does not issue a second capped key after a failed cache update (%s)', async failure => {
        const f = regroupFixture(siteId)
        if (failure === 'save error') f.store.save.mockRejectedValue(new Error(detail))
        if (failure === 'revision conflict') f.store.save.mockResolvedValue(false)
        if (failure === 'second read error') f.store.read.mockResolvedValueOnce([f.previous]).mockRejectedValueOnce(new Error(detail))
        await expect(f.resolve()).rejects.toThrow(/密钥/)
        await expect(f.resolve()).rejects.toThrow(/密钥/)
        f.current.revision = ++f.expected.revision
        f.listUsableGroups.mockRejectedValue(new Error('offline'))
        await expect(f.resolve()).rejects.toThrow(/密钥/)
        f.store.read.mockResolvedValue([])
        await expect(f.resolve()).rejects.toThrow(/密钥/)
        expect(f.fetchAvailableModels).not.toHaveBeenCalled()
        expect(f.provisionCliKey).toHaveBeenCalledTimes(1)
        expect(f.revokeKey).not.toHaveBeenCalled()
        expect(f.store.remove).not.toHaveBeenCalled()
      })

    it('isolates a failed regroup by account and resumes only from an updated cache', async () => {
      const f = regroupFixture(siteId)
      f.store.save.mockRejectedValueOnce(new Error(detail))
      await expect(f.resolve()).rejects.toThrow(/密钥/)
      f.current.userId = f.expected.userId = 18
      f.current.revision = ++f.expected.revision
      const other = { ...f.cached, id: f.previous.id, key: 'sk-synthetic-other-account' }
      f.store.read.mockResolvedValue([other])
      await expect(f.resolve()).resolves.toMatchObject({ apiKey: other.key })
      f.current.userId = f.expected.userId = 17
      f.current.revision = ++f.expected.revision
      f.store.read.mockResolvedValue([f.previous])
      await expect(f.resolve()).rejects.toThrow(/密钥/)
      const synced = { ...f.cached, id: 79, key: 'sk-synthetic-synced-credential' }
      f.store.read.mockResolvedValue([synced])
      await expect(f.resolve()).resolves.toMatchObject({ apiKey: synced.key })
      expect(f.provisionCliKey).toHaveBeenCalledOnce()
      expect(f.fetchAvailableModels.mock.calls).toEqual([
        [other.key, { bypassCache: true }], [synced.key, { bypassCache: true }],
      ])
    })
  })

  it.each(activeProviderIds)('resolves just the confirmed %s credential and preserves unrelated cached keys', async provider => {
    const f = fixture(provider)
    const other: StoredManagedCliKey = { id: 51, name: 'legacy', provider: 'gemini', group: 'Gemini', key: 'sk-old-retired-secret' }
    f.store.read.mockResolvedValue([other])
    await expect(f.resolve()).resolves.toEqual({ apiKey: secret, model: defaultCliModels[provider] })
    expect(f.provisionCliKey).toHaveBeenCalledExactlyOnceWith(
      { name: f.profile.keyName, group: f.profile.group },
      { provider, confirmExpiredReplacement: false, assertSession: expect.any(Function) },
    )
    expect(f.store.save).toHaveBeenCalledExactlyOnceWith(17, [f.cached, other])
    expect(f.fetchAvailableModels).toHaveBeenCalledExactlyOnceWith(secret, { bypassCache: true })
    expect(f.revokeKey).not.toHaveBeenCalled()
    expect(f.store.remove).not.toHaveBeenCalled()
  })

  it('reuses only the historical account key and selects listed preferences before current hints', async () => {
    const f = fixture('codex', 'solov-api')
    f.store.read.mockResolvedValue([f.cached])
    f.getCliModelHints.mockResolvedValue({ codex: { default: 'gpt-new' } })
    f.fetchAvailableModels.mockResolvedValue(['gpt-first', 'gpt-preferred', 'gpt-new'])
    await expect(f.resolve('gpt-preferred')).resolves.toEqual({ apiKey: secret, model: 'gpt-preferred' })
    await expect(f.resolve('gpt-gone')).resolves.toEqual({ apiKey: secret, model: 'gpt-new' })
    expect(f.profile.group).toBe('Codex_pro')
    expect(f.store.read).toHaveBeenCalledWith(17)
    expect(f.store.save).not.toHaveBeenCalled()
    expect(f.provisionCliKey).not.toHaveBeenCalled()
    expect(f.fetchAvailableModels).toHaveBeenCalledTimes(2)
  })

  it.each([
    { siteId: 'solov-api' }, { userId: 19 }, { revision: 10 }, { authenticated: false }, { cacheSite: 'solov-api' },
  ] as const)('blocks an initial session or cache mismatch before accessing keys (case %#)', async mismatch => {
    const f = fixture()
    Object.assign(f.current, mismatch)
    await expect(f.resolve()).rejects.toThrow(/账号|登录/)
    expect(f.store.read).not.toHaveBeenCalled()
    expect(f.listUsableGroups).not.toHaveBeenCalled()
    expect(f.provisionCliKey).not.toHaveBeenCalled()
    expect(f.fetchAvailableModels).not.toHaveBeenCalled()
  })

  it('rejects missing or invalid confirmation revisions before signing', async () => {
    const f = fixture()
    await fc.assert(fc.asyncProperty(fc.oneof(fc.integer({ max: -1 }), fc.constantFrom(NaN, Infinity, 1.5)), async revision => {
      f.current.revision = f.expected.revision = revision
      await expect(f.resolve()).rejects.toThrow(/账号|登录/)
    }))
    f.current.revision = f.expected.revision = 1
    delete f.account.getSessionRevision
    await expect(f.resolve()).rejects.toThrow(/账号|登录/)
    expect(f.provisionCliKey).not.toHaveBeenCalled()
    expect(f.store.read).not.toHaveBeenCalled()
  })

  it('does not expose failures from the session reader or accept an unscoped cache', async () => {
    const f = fixture()
    const { read, save, remove } = f.store
    await expect(resolveWorkbenchCliCredential(
      f.account, { fetchAvailableModels: f.fetchAvailableModels }, 'codex', undefined, { read, save, remove }, f.expected,
    )).rejects.toThrow(/账号|登录/)
    f.account.getSessionState = () => { throw new Error(detail) }
    const attempt = f.resolve()
    await expect(attempt).rejects.toThrow(/账号|登录/)
    await expect(attempt).rejects.not.toThrow(/synthetic|private-backend-detail/)
    expect(f.store.read).not.toHaveBeenCalled()
    expect(f.provisionCliKey).not.toHaveBeenCalled()
  })

  it.each(['cache', 'groups', 'provision', 'save', 'hints', 'models', 'probe failure'])(
    'stops after a session transition during %s', async stage => {
      const f = fixture()
      if (stage === 'cache') f.store.read.mockImplementationOnce(async () => { f.current.userId += 1; return [] })
      if (stage === 'groups') f.listUsableGroups.mockImplementationOnce(async () => { f.current.siteId = 'solov-api'; return [] })
      if (stage === 'provision') f.provisionCliKey.mockImplementationOnce(async () => { f.current.revision += 1; return f.issued })
      if (stage === 'save') f.store.save.mockImplementationOnce(async () => { f.current.authenticated = false })
      if (stage === 'hints') f.getCliModelHints.mockImplementationOnce(async () => { f.current.userId += 1; return null })
      if (stage === 'models') f.fetchAvailableModels.mockImplementationOnce(async () => {
        f.current.revision = ++f.expected.revision
        return ['gpt-new']
      })
      if (stage === 'probe failure') f.fetchAvailableModels.mockImplementationOnce(async () => {
        f.current.siteId = 'solov-api'
        throw new Error(detail)
      })
      await expect(f.resolve()).rejects.toThrow(/账号已切换|登录状态/)
      if (stage === 'cache' || stage === 'groups') expect(f.provisionCliKey).not.toHaveBeenCalled()
      if (stage === 'provision') expect(f.store.save).not.toHaveBeenCalled()
      if (!['models', 'probe failure'].includes(stage)) expect(f.fetchAvailableModels).not.toHaveBeenCalled()
      expect(f.revokeKey).not.toHaveBeenCalled()
    })

  it('does not let a preferred model or hint override the interactive model filter', async () => {
    const f = fixture()
    f.getCliModelHints.mockResolvedValue({ codex: { default: 'codex-auto-review', retired: ['gpt-retired'] } })
    f.fetchAvailableModels.mockResolvedValue(['codex-auto-review', 'gpt-image-1', 'gpt-retired', 'gpt-valid'])
    await expect(f.resolve('gpt-image-1')).resolves.toEqual({ apiKey: secret, model: 'gpt-valid' })
  })

  it.each([[], ['gpt-image-1', 'codex-auto-review'], ['gpt-5.5'], ['grok-4.6'], ['invalid\nmodel'], [secret], ['gpt-' + secret]])(
    'rejects a model listing with no compatible choice (case %#)', async (...models) => {
      const f = fixture()
      f.fetchAvailableModels.mockResolvedValue(models)
      await expect(f.resolve(models[0])).rejects.toThrow(/模型/)
      expect(f.provisionCliKey).toHaveBeenCalledTimes(1)
      expect(f.revokeKey).not.toHaveBeenCalled()
    })

  it('does not pass malformed model metadata through to the caller', async () => {
    const f = fixture()
    f.getCliModelHints.mockResolvedValue({ codex: { get default(): string { throw new Error(detail) } } })
    const attempt = f.resolve()
    await expect(attempt).rejects.toThrow(/模型/)
    await expect(attempt).rejects.not.toThrow(/synthetic|private-backend-detail/)
  })

  it.each(['', 'missing-prefix', 'sk-1234**********5678', 'sk-controls\u0000here', 'sk-one two three'])(
    'refuses malformed cached credentials before the probe (case %#)', async key => {
      const f = fixture()
      f.store.read.mockResolvedValue([{ ...f.cached, key }])
      await expect(f.resolve()).rejects.toThrow(/密钥/)
      expect(f.fetchAvailableModels).not.toHaveBeenCalled()
      expect(f.provisionCliKey).not.toHaveBeenCalled()
      expect(f.store.remove).not.toHaveBeenCalled()
    })

  it.each([
    ['模型查询失败，服务返回 403：用户额度不足', '余额不足'],
    ['模型查询失败，服务返回 401：token quota is not enough', '额度已用完'],
    ['模型查询失败，服务返回 401：无效的令牌', '密钥'],
    ['模型查询失败，服务返回 403：无权访问 GPT 分组', '密钥'],
    ['unexpected service failure', '密钥'],
  ])('reports only a safe reason when a cached credential fails validation (case %#)', async (message, expected) => {
    const f = fixture()
    f.store.read.mockResolvedValue([f.cached])
    f.fetchAvailableModels.mockRejectedValue(new Error(message + detail))
    const attempt = f.resolve()
    await expect(attempt).rejects.toThrow(expected)
    await expect(attempt).rejects.not.toThrow(/synthetic|private-backend-detail|unexpected service failure/)
    expect(f.fetchAvailableModels).toHaveBeenCalledTimes(1)
    expect(f.provisionCliKey).not.toHaveBeenCalled()
    expect(f.revokeKey).not.toHaveBeenCalled()
    expect(f.store.remove).not.toHaveBeenCalled()
    expect(f.store.save).not.toHaveBeenCalled()
  })

  it('keeps upstream errors and credentials out of provisioning failures', async () => {
    const f = fixture()
    f.provisionCliKey.mockRejectedValue(new Error(detail))
    const attempt = f.resolve()
    await expect(attempt).rejects.toThrow(/密钥/)
    await expect(attempt).rejects.not.toThrow(/synthetic|private-backend-detail/)
    expect(f.fetchAvailableModels).not.toHaveBeenCalled()
    expect(f.provisionCliKey).toHaveBeenCalledTimes(1)
  })
})
