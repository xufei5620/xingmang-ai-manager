import { describe, expect, it, vi } from 'vitest'
import type { NewApiAccountKey } from '../../new-api-client'
import { KeyQuotaReadError } from '../../relay-backend'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { accessDomain } from '../../ui-bridge/domains/access'
import { createAccessRuntime, readMaskedTail } from './access'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ clipboard: {} }))

const content = 'sk-example-full-content-7f2a'

function accountKey(change: Partial<NewApiAccountKey> = {}): NewApiAccountKey {
  return {
    id: 11, name: '编辑器', maskedKey: 'sk-exam****7f2a', group: 'default', status: 1, remainQuota: 0, unlimitedQuota: true,
    usedQuota: 1_600_000, createdAt: '2026-12-01T00:00:00.000Z', expiredAt: null, accessedAt: null, ...change,
  }
}

function createFixture({ keys = [accountKey()], cached = [] as unknown[], backend = {} as Record<string, unknown> } = {}) {
  const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 3 }
  let current = true
  const listed = [...keys]
  const client = {
    getActiveSiteId: () => 'solov',
    listKeys: vi.fn(async ({ page = 1, pageSize = 100 }: { page?: number; pageSize?: number }) => ({ page, pageSize, total: listed.length, keys: listed.slice((page - 1) * pageSize, page * pageSize) })),
    getBalance: vi.fn(async () => ({ quotaPerUnit: 500_000 })),
    listUsableGroups: vi.fn(async () => [{ name: 'default', description: ' 全部模型 ', ratio: 1 }, { name: 'media', description: '', ratio: 1 }]),
    createKey: vi.fn(async ({ name }: { name: string }) => { listed.unshift(accountKey({ id: 99, name, maskedKey: 'sk-new0****k3d8', usedQuota: 0 })) }),
    enableKey: vi.fn(async () => undefined),
    revokeKey: vi.fn(async () => undefined),
    revealKey: vi.fn(async () => content),
    ...backend,
  }
  const managedCliKeys = { read: vi.fn(async () => cached), remove: vi.fn(async () => undefined) }
  const keyReplacements = { set: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) }
  const chatKeyStore = { removeByKeyId: vi.fn(async () => undefined) }
  const sensitiveClipboard = { write: vi.fn(async () => undefined), dispose: vi.fn() }
  const fetchAvailableModels = vi.fn(async () => ['a', 'b'])
  const exception = vi.fn()
  const writeText = vi.fn()
  let clock = 1_000_000
  const environment = {
    captureAccount: () => (current ? { lease, isCurrent: () => current } : null),
    runtimeLog: { log: vi.fn(), exception },
    systemService: {
      fetchAvailableModels,
      getConfig: () => ({ providers: { codex: { baseUrl: 'https://relay.example/v1' }, claude: { baseUrl: 'https://relay.example' } } }),
    },
    hostOptions: { accountService: client, managedCliKeys, keyReplacements, chatKeyStore, sensitiveClipboard, previewOnboarding: false },
  } as unknown as UiDomainEnvironment
  const runtime = createAccessRuntime(environment, { writeText, now: () => (clock += 400) })!
  const events = vi.fn()
  runtime.service.subscribe(events)
  return { ...runtime, client, managedCliKeys, keyReplacements, chatKeyStore, sensitiveClipboard, fetchAvailableModels, exception, writeText, events, switchAway() { current = false } }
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
    await expect(f.service.changeQuota(change)).resolves.toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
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
    const f = createFixture({ keys: [accountKey(), accountKey({ id: 12, status: 3, expiredAt: '2026-12-20T00:00:00.000Z' })] })
    const result = await f.service.list()
    expect(result).toEqual({ ok: true, data: {
      entries: [
        { entryId: '11', name: '编辑器', tail: '7f2a', usedAmount: 3.2, remainingAmount: null, unlimited: true, status: 'enabled', expiresAt: null },
        { entryId: '12', name: '编辑器', tail: '7f2a', usedAmount: 3.2, remainingAmount: null, unlimited: true, status: 'expired', expiresAt: '2026-12-20T00:00:00.000Z' },
      ],
      incomplete: false,
      sessionRevision: 3,
      canEnable: true,
      quotaRules: { unit: 500_000, historical: false },
    } })
    expect(JSON.stringify(result)).not.toContain('sk-')
  })

  it('names the entries this software made in plain words and leaves the customer\'s own names alone', async () => {
    const names = ['xingmang-desktop-claude', 'xingmang-desktop-codex', 'xingmang-desktop-gemini', 'xingmang-desktop-grok', 'xingmang-chat', 'xingmang-chat-mvbyybt3-be1d5adce5a6', 'my-editor', 'xingmang-desktop-other']
    const result = await createFixture({ keys: names.map((name, index) => accountKey({ id: index + 1, name })) }).service.list()
    expect(result.ok && result.data.entries.map(({ name }) => name)).toEqual(['Claude Code（自动创建）', 'Codex（自动创建）', 'Antigravity（自动创建）', 'Grok（自动创建）', 'AI 对话（自动创建）', 'AI 对话（自动创建）', 'my-editor', 'xingmang-desktop-other'])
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
