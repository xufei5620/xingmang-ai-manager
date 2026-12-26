import { describe, expect, it, vi } from 'vitest'
import type { NewApiAccountKey } from '../../new-api-client'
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
  it('lists the last characters and the amount, never the content or the masked value', async () => {
    const f = createFixture({ keys: [accountKey(), accountKey({ id: 12, status: 3, expiredAt: '2026-12-20T00:00:00.000Z' })] })
    const result = await f.service.list()
    expect(result).toEqual({ ok: true, data: {
      entries: [
        { entryId: '11', name: '编辑器', tail: '7f2a', usedAmount: 3.2, status: 'enabled', expiresAt: null },
        { entryId: '12', name: '编辑器', tail: '7f2a', usedAmount: 3.2, status: 'expired', expiresAt: '2026-12-20T00:00:00.000Z' },
      ],
      incomplete: false,
      canEnable: true,
    } })
    expect(JSON.stringify(result)).not.toContain('sk-')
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

  it('saves the limits of a tool key before deleting it and forgets the local copies', async () => {
    const f = createFixture({
      keys: [accountKey({ unlimitedQuota: false, remainQuota: 500 })],
      cached: [{ id: 11, provider: 'codex', key: content, name: '编辑器', group: 'default' }],
    })
    await expect(f.service.remove({ entryId: '11' })).resolves.toEqual({ ok: true, data: { removed: true } })
    expect(f.keyReplacements.set).toHaveBeenCalledExactlyOnceWith('solov:7:codex', { remainQuota: 500, unlimitedQuota: false, expiredAt: null })
    expect(f.keyReplacements.set.mock.invocationCallOrder[0]).toBeLessThan(f.client.revokeKey.mock.invocationCallOrder[0])
    expect(f.managedCliKeys.remove).toHaveBeenCalledExactlyOnceWith(7, 11)
    expect(f.chatKeyStore.removeByKeyId).toHaveBeenCalledExactlyOnceWith(7, 11)
  })

  it('does not delete when the limits cannot be saved or the account changed meanwhile', async () => {
    const limited = { keys: [accountKey({ unlimitedQuota: false })], cached: [{ id: 11, provider: 'codex', key: content }] }
    const refused = createFixture(limited)
    refused.keyReplacements.set.mockRejectedValue(new Error('EACCES'))
    await expect(refused.service.remove({ entryId: '11' })).resolves.toMatchObject({ ok: false, error: { code: 'REFUSED', customerMessage: '未能保存该密钥的额度设置，暂未删除。请稍后重试。' } })
    expect(refused.client.revokeKey).not.toHaveBeenCalled()
    const switched = createFixture(limited)
    switched.keyReplacements.set.mockImplementation(async () => { switched.switchAway() })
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
