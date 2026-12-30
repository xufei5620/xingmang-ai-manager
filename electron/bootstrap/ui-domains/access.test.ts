import { describe, expect, it, vi } from 'vitest'
import { accountKeyEnableExpiredMessage, accountKeyEnableUsedUpMessage } from '../../account-key-quota'
import { managedKeyDigest } from '../../managed-cli-key-store'
import type { NewApiAccountKey } from '../../new-api-client'
import { KeyQuotaReadError } from '../../relay-backend'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { accessDomain } from '../../ui-bridge/domains/access'
import { inspectXingmangAiSkillKeyIds } from '../../xingmang-ai-skill'
import { createAccessRuntime, readMaskedTail } from './access'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ clipboard: {} }))
vi.mock('../../xingmang-ai-skill', () => ({ inspectXingmangAiSkillKeyIds: vi.fn() }))

const content = 'sk-example-full-content-7f2a'

function accountKey(change: Partial<NewApiAccountKey> = {}): NewApiAccountKey {
  return {
    id: 11, name: '编辑器', maskedKey: 'sk-exam****7f2a', group: 'default', status: 1, remainQuota: 0, unlimitedQuota: true,
    usedQuota: 1_600_000, createdAt: '2026-12-01T00:00:00.000Z', expiredAt: null, accessedAt: null, ...change,
  }
}

function createFixture({ keys = [accountKey()], cached = [] as unknown[], backend = {} as Record<string, unknown> } = {}) {
  const siteId = typeof backend.getActiveSiteId === 'function' ? backend.getActiveSiteId() : 'solov'
  const lease: UiAccountLease = { siteId: siteId === 'solov-api' ? 'api' : 'xm', userId: 7, sessionRevision: 3 }
  let current = true
  const listed = [...keys]
  const client = {
    getActiveSiteId: () => 'solov',
    getSessionState: () => ({ authenticated: true, account: { userId: 7, username: 'demo' } }),
    listKeys: vi.fn(async ({ page = 1, pageSize = 100 }: { page?: number; pageSize?: number }) => ({ page, pageSize, total: listed.length, keys: listed.slice((page - 1) * pageSize, page * pageSize) })),
    getBalance: vi.fn(async () => ({ quotaPerUnit: 500_000 })),
    listUsableGroups: vi.fn(async () => [{ name: 'default', description: ' 全部模型 ', ratio: 1 }, { name: 'media', description: '', ratio: 1 }]),
    createKey: vi.fn(async ({ name }: { name: string }) => { listed.unshift(accountKey({ id: 99, name, maskedKey: 'sk-new0****k3d8', usedQuota: 0 })) }),
    enableKey: vi.fn(async () => undefined),
    revokeKey: vi.fn(async () => undefined),
    revealKey: vi.fn(async () => content),
    ...backend,
  }
  const managedCliKeys = {
    getSiteId: vi.fn(() => siteId),
    read: vi.fn(async () => cached),
    readSkillKeys: vi.fn<() => Promise<unknown>>(async () => undefined),
    readUsage: vi.fn(async () => ({ tools: cached, skills: {} as Record<string, unknown> })),
    remove: vi.fn(async () => undefined),
  }
  const inspectSkill = vi.mocked(inspectXingmangAiSkillKeyIds).mockReset().mockResolvedValue([])
  const keyReplacements = { set: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) }
  const chatKeyStore = { read: vi.fn(async (): Promise<unknown[]> => []), removeByKeyId: vi.fn(async () => undefined) }
  const readStoredConfig = vi.fn(() => ({ officialProviders: [] as string[], antigravityOfficial: false }))
  const updateStoredConfig = vi.fn(async (change: unknown) => change)
  const revealApiKey = vi.fn((_provider: string) => '')
  const inspectForWorkbench = vi.fn(async () => ({ cli: { configuration: 'xingmang' }, desktop: { configuration: 'unknown' } }))
  const getConfig = vi.fn(() => ({ providers: {
    codex: { baseUrl: 'https://relay.example/v1', configurationAccountMatched: true },
    claude: { baseUrl: 'https://relay.example', configurationAccountMatched: true },
    grok: { configurationAccountMatched: false },
  } }))
  const sensitiveClipboard = { write: vi.fn(async () => undefined), dispose: vi.fn() }
  const fetchAvailableModels = vi.fn(async () => ['a', 'b'])
  const exception = vi.fn()
  const writeText = vi.fn()
  let clock = 1_000_000
  const environment = {
    captureAccount: () => (current ? { lease, isCurrent: () => current } : null),
    currentBusiness: () => ({ managedCliKeyStore: managedCliKeys }),
    runtimeLog: { log: vi.fn(), exception },
    systemService: {
      fetchAvailableModels,
      revealApiKey,
      readStoredConfig,
      updateStoredConfig,
      getConfig,
      antigravity: { inspectForWorkbench },
    },
    hostOptions: { accountService: client, managedCliKeys, keyReplacements, chatKeyStore, sensitiveClipboard, previewOnboarding: false, xingmangAiSkill: { userHome: 'fixture-home' } },
  } as unknown as UiDomainEnvironment
  const runtime = createAccessRuntime(environment, { writeText, now: () => (clock += 400) })!
  const events = vi.fn()
  runtime.service.subscribe(events)
  return { ...runtime, client, managedCliKeys, keyReplacements, chatKeyStore, readStoredConfig, updateStoredConfig, revealApiKey, inspectForWorkbench, inspectSkill, getConfig, sensitiveClipboard, fetchAvailableModels, exception, writeText, events, switchAway() { current = false } }
}

describe('access domain', () => {
  const change = { entryId: '11', sessionRevision: 3, remainingAmount: 2.25, unlimited: false }

  it('distinguishes a failed preflight from an uncertain write on both sites', async () => {
    for (const site of ['solov', 'solov-api']) {
      const error = new Error('offline')
      const changeKeyQuota = vi.fn(async () => { throw new KeyQuotaReadError(error) })
      const f = createFixture({ backend: { changeKeyQuota, getActiveSiteId: () => site } })
      const result = await f.service.changeQuota(change)
      expect(result).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', retryable: true, customerMessage: expect.stringContaining('尚未修改') } })
      expect(JSON.stringify(result)).not.toContain(error.message)
      expect(f.exception).toHaveBeenCalledWith('account', 'access-change-quota', error)
      expect(changeKeyQuota).toHaveBeenCalledOnce()
      expect(f.events).not.toHaveBeenCalled()
    }
  })

  it('reports quota rules from the existing balance read and rejects invalid historical precision before a write', async () => {
    const xm = createFixture()
    await expect(xm.service.list()).resolves.toMatchObject({ ok: true, data: { quotaRules: { unit: 500_000, historical: false } } })
    expect(xm.client.getBalance).toHaveBeenCalledOnce()
    const changeKeyQuota = vi.fn(async () => 'saved')
    const history = createFixture({ backend: { getActiveSiteId: () => 'solov-api', changeKeyQuota } })
    await expect(history.service.list()).resolves.toMatchObject({ ok: true, data: { quotaRules: { unit: 1, historical: true } } })
    for (const remainingAmount of [1e12, 0.000000001, 1.000000001]) {
      await expect(history.service.changeQuota({ ...change, remainingAmount })).resolves.toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    }
    expect(changeKeyQuota).not.toHaveBeenCalled()
  })

  it('limits only the current site to its maximum dollar allowance', async () => {
    const changeKeyQuota = vi.fn(async () => 'saved')
    const xm = createFixture({ backend: { changeKeyQuota } })
    const historical = createFixture({ backend: { getActiveSiteId: () => 'solov-api', changeKeyQuota } })
    const large = { ...change, remainingAmount: 1_000_000_001 }
    await expect(xm.service.changeQuota(large)).resolves.toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    expect(changeKeyQuota).not.toHaveBeenCalled()
    await expect(historical.service.changeQuota(large)).resolves.toMatchObject({ ok: true })
    await expect(xm.service.changeQuota({ ...large, remainingAmount: 1_000_000_000 })).resolves.toMatchObject({ ok: true })
  })

  it('links only this account’s local consumers by id without network lookups or copying secrets', async () => {
    const keys = [
      accountKey({ id: 10, name: 'demo-GPT', group: 'GPT' }),
      accountKey({ id: 11, name: 'demo-GPT-对话', group: 'GPT' }),
      accountKey({ id: 12, name: 'demo-image-对话', group: 'image' }),
      accountKey({ id: 13, name: '自己起的', group: 'GPT' }),
      accountKey({ id: 14, name: 'xingmang-chat-personal', group: 'GPT' }),
      accountKey({ id: 15, name: 'xingmang-desktop-claude', group: 'Claude-MAX' }),
      accountKey({ id: 16, name: 'demo-Grok', group: 'Grok' }),
      accountKey({ id: 17, name: 'xingmang-chat', status: 2 }),
    ]
    const tools = [
      { provider: 'codex', id: 10, group: 'GPT', key: content },
      { provider: 'claude', id: 15, group: 'Claude-MAX', key: 'old' },
      { provider: 'grok', id: 16, group: 'Grok', key: 'changed' },
    ]
    const f = createFixture({ keys, cached: tools })
    f.readStoredConfig.mockReturnValue({ officialProviders: ['claude'], antigravityOfficial: false })
    f.revealApiKey.mockImplementation((provider) => provider === 'codex' ? content : 'old')
    f.chatKeyStore.read.mockResolvedValue([
      { userId: 7, keyId: 11, key: 'chat-local-only', keyName: keys[1].name, group: 'GPT' },
      { userId: 7, keyId: 12, key: 'media-local-only', keyName: keys[2].name, group: 'image' },
      { userId: 8, keyId: 13, key: 'other-local-only', keyName: 'xingmang-chat', group: 'GPT' },
    ])
    const skills = { codex: { id: 10, group: 'GPT', digest: 'codex-local-only' }, image: { id: 12, group: 'image', digest: 'media-local-only' } }
    f.managedCliKeys.readUsage.mockResolvedValue({ tools, skills })
    f.inspectSkill.mockResolvedValue([10, 12])
    const result = await f.service.list()
    if (!result.ok) throw new Error('expected entries')
    const rows = result.data.entries
    expect(rows[0]).toMatchObject({ createdAt: keys[0].createdAt, usage: { automatic: true, consumers: ['Codex', '画图技能'] } })
    expect(rows[1].usage?.consumers).toEqual(['首页对话（GPT 模型）'])
    expect(rows[2].usage?.consumers).toEqual(['画布（图片模型）', '画图技能'])
    expect(rows[3].usage).toBeUndefined()
    expect(rows[4].name).toBe('xingmang-chat-personal')
    expect(rows[4].usage).toBeUndefined()
    for (const row of rows.slice(5, 7)) expect(row.usage).toEqual({ automatic: true, consumers: [] })
    expect(rows[7].usage).toBeUndefined()
    expect(rows[7].name).toBe('xingmang-chat')
    expect(f.chatKeyStore.read).toHaveBeenCalledExactlyOnceWith(7)
    expect(f.managedCliKeys.readUsage).toHaveBeenCalledExactlyOnceWith(7, expect.any(Map))
    expect(f.managedCliKeys.read).not.toHaveBeenCalled()
    expect(f.managedCliKeys.readSkillKeys).not.toHaveBeenCalled()
    expect(f.inspectSkill).toHaveBeenCalledExactlyOnceWith('fixture-home', 'solov', skills)
    expect(f.client.listKeys).toHaveBeenCalledOnce()
    expect(f.client.getBalance).toHaveBeenCalledOnce()
    expect(f.client.listUsableGroups).not.toHaveBeenCalled()
    expect(f.client.revealKey).not.toHaveBeenCalled()
    expect(f.revealApiKey).not.toHaveBeenCalled()
    expect(f.fetchAvailableModels).not.toHaveBeenCalled()
    for (const value of [content, 'local-only', 'sk-exam']) expect(JSON.stringify(result)).not.toContain(value)
  })

  it('ignores obsolete chat records and distinguishes switched or unverified tool configurations', async () => {
    const f = createFixture({
      keys: [
        accountKey({ name: 'xingmang-desktop-claude', group: 'Claude-MAX' }),
        accountKey({ id: 12, name: 'xingmang-desktop-gemini', group: 'Gemini' }),
        accountKey({ id: 13, name: 'xingmang-desktop-codex', group: 'GPT' }),
        accountKey({ id: 14, name: 'xingmang-desktop-grok', group: 'Grok' }),
        accountKey({ id: 15, name: 'demo-Claude-MAX-对话', group: 'Claude-MAX' }),
        accountKey({ id: 16, name: 'demo-GPT-对话', group: 'GPT', remainQuota: 0, unlimitedQuota: false }),
      ],
      cached: ['claude', 'gemini', 'codex', 'grok'].map((provider, index) => ({ provider, id: index + 11, key: content })),
    })
    f.chatKeyStore.read.mockResolvedValue([
      { userId: 7, keyId: 11, key: content, keyName: 'xingmang-desktop-claude', group: 'Claude-MAX' },
      { userId: 7, keyId: 15, key: content, keyName: 'demo-Claude-MAX-对话', group: 'Claude-MAX' },
    ])
    f.revealApiKey.mockReturnValue(content)
    const first = await f.service.list()
    if (!first.ok) throw new Error('expected list')
    expect(first.data.entries.map((row) => row.usage?.consumers)).toEqual([
      ['Claude Code'], ['Antigravity'], ['Codex'], [], ['首页对话（Claude 模型）'], undefined,
    ])
    expect(first.data.entries[5].status).toBe('exhausted')
    expect(f.inspectForWorkbench).toHaveBeenCalledExactlyOnceWith({ cachedAccountKey: { owner: JSON.stringify(['solov', 7]), key: content } })
    f.readStoredConfig.mockReturnValue({ officialProviders: ['claude'], antigravityOfficial: true })
    f.getConfig.mockImplementation(() => { throw new Error('unavailable') })
    const second = await f.service.list()
    expect(second.ok && second.data.entries.slice(0, 4).every(({ usage }) => usage?.consumers.length === 0)).toBe(true)
    expect(f.inspectForWorkbench).toHaveBeenCalledOnce()
  })

  it('skips all local credential stores and tool probes for an empty list', async () => {
    const f = createFixture({ keys: [], cached: [{ id: 1, provider: 'codex', key: content }] })
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { entries: [] } })
    for (const read of [f.managedCliKeys.read, f.managedCliKeys.readSkillKeys, f.managedCliKeys.readUsage, f.chatKeyStore.read,
      f.getConfig, f.inspectForWorkbench, f.inspectSkill]) expect(read).not.toHaveBeenCalled()
  })

  it('ignores the other site and does not retry a failed local cache read or reveal a key', async () => {
    const f = createFixture({ keys: [accountKey({ name: 'xingmang-desktop-codex' })], cached: [{ id: 11, provider: 'codex', key: content }] })
    f.managedCliKeys.getSiteId.mockReturnValueOnce('solov-api')
    const first = await f.service.list()
    expect(first.ok && first.data.entries[0].usage).toBeUndefined()
    expect(f.managedCliKeys.readUsage).not.toHaveBeenCalled()
    f.managedCliKeys.readUsage.mockRejectedValue(new Error(content))
    const second = await f.service.list()
    expect(second.ok && second.data.entries[0].usage).toBeUndefined()
    expect(f.managedCliKeys.readUsage).toHaveBeenCalledOnce()
    expect(f.managedCliKeys.read).not.toHaveBeenCalled()
    expect(f.client.revealKey).not.toHaveBeenCalled()
    expect(f.getConfig).not.toHaveBeenCalled()
  })

  it.each(['solov', 'solov-api'])('only marks confirmed live skill configurations on %s and drops late results', async (site) => {
    const f = createFixture({ keys: [accountKey({ name: 'xingmang-ai', group: 'image' })], backend: { getActiveSiteId: () => site } })
    const skills = { image: { id: 11, group: 'image', digest: 'private-digest' } }
    f.managedCliKeys.readUsage.mockResolvedValue({ tools: [], skills })
    f.managedCliKeys.readSkillKeys.mockResolvedValue({ image: { id: 11, key: content } })
    f.inspectSkill.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error(content)).mockResolvedValueOnce([11])
    for (let index = 0; index < 2; index += 1) {
      const result = await f.service.list()
      expect(result.ok && (result.data.entries[0].usage?.consumers ?? [])).not.toContain('画图技能')
      expect(result.ok).toBe(true)
      expect(JSON.stringify(result)).not.toContain('private-digest')
    }
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { entries: [{ usage: { consumers: ['画图技能'] } }] } })
    expect(f.inspectSkill).toHaveBeenLastCalledWith('fixture-home', site, skills)
    f.inspectSkill.mockImplementationOnce(async () => { f.switchAway(); return [11] })
    await expect(f.service.list()).resolves.toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(f.client.revealKey).not.toHaveBeenCalled()
  })

  it.each(['solov', 'solov-api'])('uses real expiry and quota ahead of stale status codes on %s', async (site) => {
    const expiredAt = '1970-01-01T00:00:01.000Z'
    const keys = [
      ...[1, 2].flatMap((status) => [
        { status, expiredAt }, { status, expiredAt, remainQuota: -1, unlimitedQuota: false },
        { status, remainQuota: 0, unlimitedQuota: false }, { status, remainQuota: -1, unlimitedQuota: false }, { status, remainQuota: -1 },
      ]),
      { status: 3, expiredAt: '2030-01-01T00:00:00.000Z' }, { status: 4, remainQuota: 1, unlimitedQuota: false }, { status: 4 },
    ].map((change, index) => accountKey({ id: index + 1, ...change }))
    const result = await createFixture({ keys, backend: { getActiveSiteId: () => site } }).service.list()
    expect(result.ok && result.data.entries.map((entry) => entry.status)).toEqual([
      'expired', 'expired', 'exhausted', 'exhausted', 'enabled',
      'expired', 'expired', 'exhausted', 'exhausted', 'disabled',
      'disabled', 'disabled', 'disabled',
    ])
  })

  it('explains known enable refusals and never returns arbitrary backend text', async () => {
    const f = createFixture()
    for (const [message, reason] of [[accountKeyEnableExpiredMessage, '已过期'], [accountKeyEnableUsedUpMessage, '额度已用完']]) {
      f.client.enableKey.mockRejectedValueOnce(new Error(message))
      const result = await f.service.enable({ entryId: '11' })
      expect(result).toMatchObject({ ok: false, error: { code: 'REFUSED', customerMessage: expect.stringContaining(reason) } })
      expect(JSON.stringify(result)).not.toContain('「编辑」')
    }
    f.client.enableKey.mockRejectedValueOnce(new Error(accountKeyEnableExpiredMessage + content))
    const unknown = await f.service.enable({ entryId: '11' })
    expect(unknown).toMatchObject({ ok: false, error: { code: 'UNCONFIRMED' } })
    expect(JSON.stringify(unknown)).not.toContain(content)
    expect(f.events).not.toHaveBeenCalled()
  })

  it('keeps partial lists honest when a page is empty, overlapping, or a local cache is unavailable', async () => {
    const listKeys = vi.fn().mockResolvedValueOnce({ keys: [accountKey()], total: 2 }).mockResolvedValueOnce({ keys: [], total: 2 })
    const f = createFixture({ backend: { listKeys } })
    f.chatKeyStore.read.mockRejectedValue(new Error(content))
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { incomplete: true, entries: [{ entryId: '11' }] } })
    listKeys.mockResolvedValueOnce({ keys: [accountKey(), accountKey()], total: 2 })
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { incomplete: true } })
    expect(f.client.revealKey).not.toHaveBeenCalled()
  })

  it('drops a stale list while reading the local cache and classifies active but expired rows as stopped', async () => {
    const f = createFixture({ keys: [accountKey({ expiredAt: '1970-01-01T00:00:01.000Z' })] })
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { entries: [{ status: 'expired' }] } })
    f.chatKeyStore.read.mockImplementation(async () => { f.switchAway(); return [] })
    await expect(f.service.list()).resolves.toMatchObject({ ok: false })
  })

  it('requires a live list revision to disable and never removes, issues or enables a key', async () => {
    const disableKey = vi.fn(async () => undefined)
    const f = createFixture({ backend: { disableKey } })
    const target = { entryId: '11', sessionRevision: 3 }
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { canDisable: true } })
    await expect(f.service.disable({ ...target, sessionRevision: 2 })).resolves.toMatchObject({ ok: false })
    expect(disableKey).not.toHaveBeenCalled()
    await expect(f.service.disable(target)).resolves.toEqual({ ok: true, data: { disabled: true } })
    expect(disableKey).toHaveBeenCalledExactlyOnceWith(11, expect.any(Function))
    expect(f.events).toHaveBeenCalledOnce()
    expect(f.client.revokeKey).not.toHaveBeenCalled()
    expect(f.client.enableKey).not.toHaveBeenCalled()
    expect(f.client.createKey).not.toHaveBeenCalled()
    expect(f.managedCliKeys.remove).not.toHaveBeenCalled()
    await expect(createFixture().service.disable(target)).resolves.toMatchObject({ ok: false })
    const parse = accessDomain.methods.disable.input
    expect(parse(target)).toEqual(target)
    for (const bad of [{ entryId: '11' }, { ...target, status: 1 }, { ...target, sessionRevision: -1 }, { ...target, entryId: '1a' }]) {
      expect(() => parse(bad)).toThrow()
    }
  })

  it('persists just the three group flags without reloading the key list', async () => {
    const f = createFixture()
    const flags = { local: false, other: true, stopped: true }
    const parse = accessDomain.methods.saveGroups.input
    expect(parse(flags)).toEqual(flags)
    for (const bad of [{ ...flags, other: 1 }, { ...flags, keys: [] }, { ...flags, stopped: null }, {}, null]) {
      expect(() => parse(bad)).toThrow()
    }
    await expect(f.service.saveGroups(flags)).resolves.toMatchObject({ ok: true })
    expect(f.updateStoredConfig).toHaveBeenCalledExactlyOnceWith({ version: 2, accessKeyGroups: flags })
    expect(f.client.listKeys).not.toHaveBeenCalled()
    expect(f.events).not.toHaveBeenCalled()
  })

  it('rejects a second disable while pending and drops late results after a login change', async () => {
    let finish!: () => void
    const disableKey = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const f = createFixture({ backend: { disableKey } })
    const target = { entryId: '11', sessionRevision: 3 }
    const pending = f.service.disable(target)
    await expect(f.service.disable(target)).resolves.toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    f.switchAway()
    finish()
    await expect(pending).resolves.toMatchObject({ ok: false })
    expect(f.events).not.toHaveBeenCalled()
    expect(disableKey).toHaveBeenCalledOnce()
  })

  it('lists remaining dollars separately from spending, unlimited and unknown amounts', async () => {
    const keys = [
      accountKey({ name: 'xingmang-desktop-codex', status: 4, remainQuota: 0, unlimitedQuota: false }),
      accountKey({ id: 12, remainQuota: 625_000, unlimitedQuota: false }),
      accountKey({ id: 13 }),
    ]
    const f = createFixture({ keys })
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { sessionRevision: 3, entries: [
      { remainingAmount: 0, unlimited: false, status: 'exhausted' },
      { remainingAmount: 1.25, unlimited: false },
      { remainingAmount: null, unlimited: true },
    ] } })
    f.client.getBalance.mockRejectedValueOnce(new Error('offline'))
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { entries: [
      { remainingAmount: null, unlimited: false }, { remainingAmount: null, unlimited: false }, { unlimited: true },
    ] } })
  })

  it('changes the remaining allowance of an automatic key with the fresh site ratio and keeps the enable result', async () => {
    const changeKeyQuota = vi.fn(async () => 'enabled')
    const f = createFixture({ keys: [accountKey({ name: 'xingmang-desktop-codex', status: 4 })], backend: { changeKeyQuota } })
    await f.service.list()
    f.client.getBalance.mockResolvedValueOnce({ quotaPerUnit: 1_000 })
    await expect(f.service.changeQuota(change)).resolves.toEqual({ ok: true, data: { outcome: 'enabled' } })
    expect(changeKeyQuota).toHaveBeenCalledExactlyOnceWith({ id: 11, remainQuota: 2250, unlimitedQuota: false }, expect.any(Function))
    expect(f.client.enableKey).not.toHaveBeenCalled()
    expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'access-changed', sessionRevision: 3 })
    changeKeyQuota.mockResolvedValueOnce('needs-enable')
    await expect(f.service.changeQuota({ ...change, unlimited: true, remainingAmount: null })).resolves.toEqual({ ok: true, data: { outcome: 'needs-enable' } })
    expect(changeKeyQuota).toHaveBeenLastCalledWith({ id: 11, remainQuota: 0, unlimitedQuota: true }, expect.any(Function))
  })

  it('leaves dollar amounts as entered on the historical site and never retries an uncertain write', async () => {
    const changeKeyQuota = vi.fn(async () => 'saved')
    const f = createFixture({ backend: { getActiveSiteId: () => 'solov-api', changeKeyQuota } })
    await expect(f.service.changeQuota(change)).resolves.toEqual({ ok: true, data: { outcome: 'saved' } })
    expect(changeKeyQuota).toHaveBeenCalledExactlyOnceWith({ id: 11, remainQuota: 2.25, unlimitedQuota: false }, expect.any(Function))
    changeKeyQuota.mockResolvedValueOnce('unconfirmed').mockRejectedValueOnce(new Error('timeout'))
    for (const expectedCalls of [2, 3]) {
      await expect(f.service.changeQuota(change)).resolves.toMatchObject({ ok: false, error: { code: 'UNCONFIRMED', retryable: false } })
      expect(changeKeyQuota).toHaveBeenCalledTimes(expectedCalls)
      expect(f.events).toHaveBeenCalledTimes(expectedCalls)
    }
  })

  it('rejects malformed inputs and refuses missing conversion data, stale sessions and late writes', async () => {
    const parse = accessDomain.methods.changeQuota.input
    expect(parse(change)).toEqual(change)
    for (const remainingAmount of [0, -1, null, NaN, Infinity, '', '2', {}, undefined]) {
      expect(() => parse({ ...change, remainingAmount })).toThrow()
    }
    for (const invalid of [{ entryId: '01' }, { unlimited: true }, { unlimited: 'false' }, { sessionRevision: -1 }, { status: 1 }]) {
      expect(() => parse({ ...change, ...invalid })).toThrow()
    }
    const changeKeyQuota = vi.fn(async () => 'saved')
    const f = createFixture({ backend: { changeKeyQuota } })
    await expect(f.service.changeQuota({ ...change, sessionRevision: 2 })).resolves.toMatchObject({ ok: false })
    f.client.getBalance.mockRejectedValueOnce(new Error('offline'))
    await expect(f.service.changeQuota(change)).resolves.toMatchObject({
      ok: false, error: { code: 'UNAVAILABLE', customerMessage: '暂时无法修改额度，请稍后重试', retryable: true },
    })
    await expect(f.service.changeQuota({ ...change, remainingAmount: 1e-20 })).resolves.toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    f.client.getBalance.mockImplementationOnce(async () => { f.switchAway(); return { quotaPerUnit: 10 } })
    await expect(f.service.changeQuota(change)).resolves.toMatchObject({ ok: false })
    expect(changeKeyQuota).not.toHaveBeenCalled()
    expect(f.events).not.toHaveBeenCalled()
  })

  it('discards a late response and never enables through the generic action', async () => {
    const f = createFixture({ backend: { changeKeyQuota: async () => { f.switchAway(); return 'needs-enable' } } })
    await expect(f.service.changeQuota(change)).resolves.toMatchObject({ ok: false })
    expect(f.events).not.toHaveBeenCalled()
    expect(f.client.enableKey).not.toHaveBeenCalled()
  })

  it('lists the last characters and the amount, never the content or the masked value', async () => {
    const f = createFixture({ keys: [accountKey(), accountKey({ id: 12, status: 3, expiredAt: '1970-01-01T00:00:01.000Z' })] })
    const result = await f.service.list()
    expect(result).toEqual({ ok: true, data: {
      entries: [
        { entryId: '11', name: '编辑器', tail: '7f2a', usedAmount: 3.2, remainingAmount: null, unlimited: true, status: 'enabled', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null },
        { entryId: '12', name: '编辑器', tail: '7f2a', usedAmount: 3.2, remainingAmount: null, unlimited: true, status: 'expired', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '1970-01-01T00:00:01.000Z' },
      ],
      incomplete: false,
      sessionRevision: 3,
      canEnable: true,
      canDisable: false,
      quotaRules: { unit: 500_000, historical: false },
    } })
    expect(JSON.stringify(result)).not.toContain('sk-')
  })

  it.each(['solov', 'solov-api'])('keeps verified automatic names intact and separates usage from titles on %s', async (site) => {
    const keys = [
      accountKey({ id: 1, name: 'xingmang-desktop-codex', group: 'GPT', status: 2 }),
      accountKey({ id: 2, name: 'xingmang-chat', group: 'image' }),
      accountKey({ id: 3, name: 'xingmang-chat', group: 'image' }),
    ]
    const cached = [{ id: 1, provider: 'codex', name: keys[0].name, group: 'GPT', key: content }]
    const f = createFixture({ keys, cached, backend: { getActiveSiteId: () => site } })
    f.chatKeyStore.read.mockResolvedValue([{ userId: 7, keyId: 2, keyName: 'xingmang-chat', group: 'image', key: content }])
    const result = await f.service.list()
    if (!result.ok) throw new Error('expected list')
    const [codex, chat, manual] = result.data.entries
    expect(codex).toMatchObject({ status: 'disabled', usage: { automatic: true, consumers: ['Codex'] } })
    expect(codex.name).toBe(keys[0].name)
    expect(chat.usage).toEqual({ automatic: true, consumers: ['画布（图片模型）'] })
    expect(chat.name).toBe(keys[1].name)
    expect(manual.name).toBe(keys[2].name)
    expect(manual.usage).toBeUndefined()
  })

  it.each(['solov', 'solov-api'])('keeps manual names searchable on %s even if they match automatic patterns', async (site) => {
    const names = ['xingmang-desktop-claude', 'xingmang-desktop-codex', 'xingmang-desktop-gemini', 'xingmang-desktop-grok', 'xingmang-chat', 'xingmang-chat-mvbyybt3-be1d5adce5a6', 'my-editor', 'xingmang-desktop-other', 'xingmang-ai', 'demo-GPT', 'demo-GPT-对话']
    const keys = names.map((name, index) => accountKey({ id: index + 1, name, group: 'GPT' }))
    const f = createFixture({ keys, backend: { getActiveSiteId: () => site } })
    f.chatKeyStore.read.mockResolvedValue([
      { userId: 8, keyId: 5, keyName: 'xingmang-chat', group: 'GPT' },
      { userId: 7, keyId: 5, keyName: 'xingmang-chat', group: 'Gemini' },
      { userId: 7, keyId: 6, keyName: 'xingmang-chat', group: 'GPT' },
    ])
    const result = await f.service.list()
    expect(result.ok && result.data.entries.map(({ name }) => name)).toEqual(names)
    expect(result.ok && result.data.entries.every(({ usage }) => usage === undefined)).toBe(true)
    await expect(f.service.create({ name: 'xingmang-chat', scopeId: 'GPT', validDays: null })).resolves.toMatchObject({
      ok: true, data: { entry: { name: 'xingmang-chat' } },
    })
  })

  it('says which models a choice covers in Chinese, and keeps two choices apart', async () => {
    const labelsOf = async (groups: ReadonlyArray<readonly [string, string]>) => {
      const result = await createFixture({ backend: { listUsableGroups: async () => groups.map(([name, description]) => ({ name, description, ratio: 1 })) } }).service.listModelScopes()
      return result.ok && result.data.map(({ label }) => label)
    }
    await expect(labelsOf([['default', ''], ['GPT', 'GPT'], ['Claude-MAX', 'Claude'], ['Grok', ''], ['Gemini', 'gemini'], ['图片模型', ''], ['视频模型', '仅视频'], ['auto', '']]))
      .resolves.toEqual(['默认模型', 'GPT 模型', 'Claude 模型', 'Grok 模型', 'Gemini 模型', '图片模型', '仅视频', '自动选择'])
    await expect(labelsOf([['Claude-MAX', 'Claude'], ['Claude AWS-B', 'Claude']])).resolves.toEqual(['Claude 模型（Claude-MAX）', 'Claude 模型（Claude AWS-B）'])
    // 站点给账号自己那个分组的说明就是这几个字，不管分组叫什么。
    await expect(labelsOf([['default', 'User group'], ['图片模型', '仅图片']])).resolves.toEqual(['默认模型', '仅图片'])
    await expect(labelsOf([['member', '用户分组'], ['GPT', 'User group']])).resolves.toEqual(['默认模型', 'GPT 模型'])
    // 说明里还写了别的，或者名字对得上两家、是专做图片视频的，都照原样，免得选错。
    await expect(labelsOf([['gpt-image', 'Image only']])).resolves.toEqual(['Image only'])
    await expect(labelsOf([['GPT', 'GPT for teams']])).resolves.toEqual(['GPT for teams'])
    await expect(labelsOf([['claude-gpt', '']])).resolves.toEqual(['claude-gpt'])
    await expect(labelsOf([['gpt-image', '']])).resolves.toEqual(['gpt-image'])
    await expect(labelsOf([['default', 'Default group']])).resolves.toEqual(['默认模型'])
    await expect(labelsOf([['somewhere-else', '']])).resolves.toEqual(['somewhere-else'])
  })

  it('does not treat an unmasked value as the last characters', () => {
    expect(readMaskedTail(content.replaceAll('-', ''))).toBe('')
    expect(readMaskedTail('sk-ab**********')).toBe('')
    expect(readMaskedTail('sk-ab...longer-than-four')).toBe('four')
  })

  it('keeps the list when the amount cannot be read, and says when it is cut short', async () => {
    const f = createFixture({ backend: { getBalance: async () => { throw new Error('offline') } } })
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { entries: [{ usedAmount: null }] } })
    const many = createFixture({ keys: Array.from({ length: 501 }, (_, index) => accountKey({ id: index + 1 })) })
    const result = await many.service.list()
    expect(result.ok && [result.data.entries.length, result.data.incomplete]).toEqual([500, true])
  })

  it('creates one and gives back exactly the new entry', async () => {
    const f = createFixture()
    await expect(f.service.listModelScopes()).resolves.toEqual({ ok: true, data: [{ scopeId: 'default', label: '全部模型' }, { scopeId: 'media', label: 'media' }] })
    await expect(f.service.create({ name: '编辑器', scopeId: 'default', validDays: 30 })).resolves.toMatchObject({ ok: true, data: { entry: { entryId: '99', tail: 'k3d8' } } })
    expect(f.client.createKey).toHaveBeenCalledExactlyOnceWith({ name: '编辑器', group: 'default', remainQuota: 0, unlimitedQuota: true, expiredTime: 1000 + 30 * 86_400 })
    expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'access-changed', sessionRevision: 3 })
  })

  it('never says a create failed when it only lost the answer, and hides the raw message', async () => {
    const f = createFixture({ backend: { createKey: async () => { throw new Error('ECONNRESET sk-raw') } } })
    const result = await f.service.create({ name: '翻译软件', scopeId: 'default', validDays: null })
    expect(result).toMatchObject({ ok: false, error: { code: 'UNCONFIRMED', retryable: false } })
    expect(JSON.stringify(result)).not.toContain('ECONNRESET')
    expect(f.events).toHaveBeenCalledOnce()
    await expect(createFixture().service.create({ name: '很长的名字'.repeat(5), scopeId: 'default', validDays: null })).resolves.toMatchObject({ ok: false, error: { code: 'NAME_INVALID' } })
  })

  it('never deletes the one a tool on this computer is using, and names the tool', async () => {
    // 不限额的也不许删：删了工具马上连不上。
    for (const [provider, name] of [['claude', 'Claude Code'], ['codex', 'Codex'], ['gemini', 'Antigravity'], ['grok', 'Grok']]) {
      const f = createFixture({ cached: [{ id: 11, provider, key: content }] })
      await expect(f.service.remove({ entryId: '11' })).resolves.toMatchObject({ ok: false, error: { code: 'REFUSED', customerMessage: `${name} 正在使用该 API Key，无法删除` } })
      expect(f.client.revokeKey).not.toHaveBeenCalled()
    }
    const unreadable = createFixture()
    unreadable.managedCliKeys.read.mockRejectedValue(new Error('damaged'))
    await expect(unreadable.service.remove({ entryId: '11' })).resolves.toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    expect(unreadable.client.revokeKey).not.toHaveBeenCalled()
  })

  it.each(['solov', 'solov-api'])('protects a key used only by the drawing skill on %s and rechecks it before removal', async (site) => {
    const image = { id: 11, name: 'drawing', group: 'image', key: content }
    const skills = { image: { id: image.id, group: image.group, digest: managedKeyDigest(content) } }
    const f = createFixture({ keys: [accountKey({ name: image.name, group: image.group })], backend: { getActiveSiteId: () => site } })
    f.managedCliKeys.readUsage.mockResolvedValue({ tools: [], skills })
    f.managedCliKeys.readSkillKeys.mockResolvedValue({ image })
    f.inspectSkill.mockResolvedValue([image.id])
    await expect(f.service.list()).resolves.toMatchObject({ ok: true, data: { entries: [{ usage: { consumers: ['画图技能'] } }] } })
    f.inspectSkill.mockClear()

    const result = await f.service.remove({ entryId: '11' })
    expect(result).toMatchObject({ ok: false, error: { code: 'REFUSED', customerMessage: expect.stringContaining('画图技能') } })
    expect(f.inspectSkill).toHaveBeenCalledExactlyOnceWith('fixture-home', site, skills)
    expect(f.client.revokeKey).not.toHaveBeenCalled()
    expect(f.managedCliKeys.remove).not.toHaveBeenCalled()
    expect(f.chatKeyStore.removeByKeyId).not.toHaveBeenCalled()
    expect(f.events).not.toHaveBeenCalled()
    expect(f.client.revealKey).not.toHaveBeenCalled()
    expect(f.client.listKeys).toHaveBeenCalledOnce()

    // 配置换掉后，旧缓存和先前的标签都不能挡住删除。
    f.inspectSkill.mockResolvedValue([])
    await expect(f.service.remove({ entryId: '11' })).resolves.toMatchObject({ ok: true })
    expect(f.client.revokeKey).toHaveBeenCalledExactlyOnceWith(image.id)
  })

  it('checks both roles together even without listing first and only blocks the configured id', async () => {
    const f = createFixture()
    const image = { id: 11, name: 'image', group: 'image', key: content }
    const codex = { id: 12, name: 'coding', group: 'GPT', key: 'local-codex-fixture' }
    f.managedCliKeys.readSkillKeys.mockResolvedValue({ image, codex })
    f.inspectSkill.mockResolvedValue([codex.id])
    await expect(f.service.remove({ entryId: '12' })).resolves.toMatchObject({ ok: false, error: { code: 'REFUSED', customerMessage: expect.stringContaining('画图技能') } })
    expect(f.managedCliKeys.readSkillKeys).toHaveBeenCalledExactlyOnceWith(7)
    expect(f.inspectSkill).toHaveBeenCalledExactlyOnceWith('fixture-home', 'solov', {
      image: { id: 11, group: 'image', digest: managedKeyDigest(image.key) },
      codex: { id: 12, group: 'GPT', digest: managedKeyDigest(codex.key) },
    })
    await expect(f.service.remove({ entryId: '11' })).resolves.toMatchObject({ ok: true })
    expect(f.client.revokeKey).toHaveBeenCalledExactlyOnceWith(image.id)
    expect(f.client.listKeys).not.toHaveBeenCalled()
  })

  it('does not revoke or clean up after a failed skill check, a site mismatch or an account switch', async () => {
    const f = createFixture()
    f.managedCliKeys.readSkillKeys.mockResolvedValue({ image: { id: 11, group: 'image', key: content } })
    f.managedCliKeys.getSiteId.mockReturnValueOnce('solov-api')
    await expect(f.service.remove({ entryId: '11' })).resolves.toMatchObject({ ok: false })
    expect(f.managedCliKeys.readSkillKeys).not.toHaveBeenCalled()
    f.inspectSkill.mockRejectedValueOnce(new Error(content))
    const failed = await f.service.remove({ entryId: '11' })
    expect(failed).toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    expect(JSON.stringify(failed)).not.toContain(content)
    expect(f.exception).not.toHaveBeenCalled()
    f.inspectSkill.mockImplementationOnce(async () => { f.switchAway(); return [] })
    await expect(f.service.remove({ entryId: '11' })).resolves.toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(f.client.revokeKey).not.toHaveBeenCalled()
    expect(f.managedCliKeys.remove).not.toHaveBeenCalled()
    expect(f.chatKeyStore.removeByKeyId).not.toHaveBeenCalled()
    expect(f.events).not.toHaveBeenCalled()
  })

  it('deletes one no tool is using and forgets the local copies, but not after the account changed', async () => {
    const f = createFixture()
    await expect(f.service.remove({ entryId: '11' })).resolves.toEqual({ ok: true, data: { removed: true } })
    expect(f.managedCliKeys.remove).toHaveBeenCalledExactlyOnceWith(7, 11)
    expect(f.chatKeyStore.removeByKeyId).toHaveBeenCalledExactlyOnceWith(7, 11)
    const switched = createFixture()
    switched.managedCliKeys.read.mockImplementation(async () => { switched.switchAway(); return [] })
    await expect(switched.service.remove({ entryId: '11' })).resolves.toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(switched.client.revokeKey).not.toHaveBeenCalled()
  })

  it('copies through the clipboard that clears itself and never returns the content', async () => {
    const f = createFixture()
    await expect(f.service.copyContent({ entryId: '11' })).resolves.toEqual({ ok: true, data: { copied: true } })
    expect(f.sensitiveClipboard.write).toHaveBeenCalledExactlyOnceWith(content)
    const switched = createFixture({ backend: { revealKey: async () => { switched.switchAway(); return content } } })
    await expect(switched.service.copyContent({ entryId: '11' })).resolves.toMatchObject({ ok: false })
    expect(switched.sensitiveClipboard.write).not.toHaveBeenCalled()
    await f.service.copyAddress({ kind: 'openai' })
    await f.service.copyAddress({ kind: 'anthropic' })
    expect(f.writeText.mock.calls).toEqual([['https://relay.example/v1'], ['https://relay.example']])
  })

  it('tests by reading the model list once', async () => {
    const f = createFixture()
    await expect(f.service.test({ entryId: '11' })).resolves.toEqual({ ok: true, data: { modelCount: 2, durationMs: 400 } })
    expect(f.fetchAvailableModels).toHaveBeenCalledExactlyOnceWith(content, { bypassCache: true })
    f.fetchAvailableModels.mockRejectedValue(new Error(`401 ${content}`))
    const failed = await f.service.test({ entryId: '11' })
    expect(failed).toMatchObject({ ok: false, error: { code: 'TEST_FAILED' } })
    expect(JSON.stringify(failed)).not.toContain(content)
  })

  it('refuses anything that is not a plain entry number', () => {
    const { input } = accessDomain.methods.remove
    for (const entryId of ['0', '-1', '../1', '1/2', '99999999999999999', 1, null, '']) expect(() => input({ entryId })).toThrow()
    expect(() => input({ entryId: '1', extra: true })).toThrow()
    expect(input({ entryId: '12' })).toEqual({ entryId: '12' })
    const create = accessDomain.methods.create.input
    expect(() => create({ name: '一\n二', scopeId: 'default', validDays: 30 })).toThrow()
    expect(() => create({ name: '一', scopeId: 'default', validDays: 31 })).toThrow()
  })
})
