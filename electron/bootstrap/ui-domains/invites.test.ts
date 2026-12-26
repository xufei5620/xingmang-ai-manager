import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NewApiAccountProfileDetail } from '../../new-api-client'
import { invitesDomain } from '../../ui-bridge/domains/invites'
import { createDomainFixture, deferred } from './domain-fixture.test-support'
import {
  buildInviteLink,
  buildInvitesSummary,
  createInvitesRuntime,
  createInviteVisitStore,
  resolveTransferQuota,
  type InvitesNativeActions,
  type InviteVisitStore,
} from './invites'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, shell: {}, clipboard: {}, dialog: {}, ClipboardItem: class {} }))

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-invites-'))
  temporaryDirectories.push(directory)
  return directory
}

function profile(overrides: Partial<NewApiAccountProfileDetail> = {}): NewApiAccountProfileDetail {
  return {
    userId: 7, username: 'demo', displayName: '示例', email: null, group: null, quota: 0, usedQuota: 0, requestCount: 0,
    affCode: 'AB12', affCount: 3, affQuota: 6_000_000, affHistoryQuota: 18_000_000, affRebateRatePercent: 10,
    ...overrides,
  }
}

const historyProfile = profile({
  affQuota: 4.123456, affHistoryQuota: 9.5,
  invitees: [
    { userId: 21, email: 'a***@example.test', username: 'a', createdAt: '2026-12-18T03:00:00.000Z', totalRebate: 2 },
    { userId: 0, email: '', username: '', createdAt: 'not a date', totalRebate: Number.NaN },
  ],
})

function createFixture(overrides: {
  siteId?: 'xm' | 'api'
  getProfile?: () => Promise<NewApiAccountProfileDetail>
  transfer?: (input: { quota: number }) => Promise<unknown>
  native?: Partial<InvitesNativeActions>
  visits?: InviteVisitStore
} = {}) {
  const api = overrides.siteId === 'api'
  const copied: string[] = []
  const native: InvitesNativeActions = {
    copyText: async (text) => { copied.push(text) },
    copyPng: vi.fn(async (_png: Buffer) => undefined),
    chooseSavePath: vi.fn(async (_name: string): Promise<string | null> => null),
    ...overrides.native,
  }
  const getProfile = vi.fn(overrides.getProfile ?? (async () => (api ? historyProfile : profile())))
  const transfer = vi.fn(overrides.transfer ?? (async () => ({ ok: true, data: { transferred: true } })))
  const fixture = createDomainFixture({
    definition: invitesDomain,
    lease: { siteId: api ? 'api' : 'xm', userId: 7, sessionRevision: 1 },
    parts: {
      hostOptions: { accountService: { getProfile, getBalance: async () => ({ quotaPerUnit: api ? 1 : 500_000, displayAmount: 128.5 }) } } as never,
      billing: { service: { topup: { transferAffiliateQuota: transfer } } } as never,
    },
    create: (environment) => createInvitesRuntime(environment, native, overrides.visits ?? { read: async () => null, write: async () => undefined }),
  })
  return { ...fixture, native, copied, getProfile, transfer }
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

describe('invite summary', () => {
  it('converts quota to the money shown in the sidebar and draws the invite link', () => {
    const summary = buildInvitesSummary('xm', profile(), { quotaPerUnit: 500_000, displayAmount: 128.5 }, 2)
    expect(summary).toMatchObject({
      accountName: '示例', balance: 128.5, code: 'AB12', rebatePercent: 10, invitedCount: 3, joinedSinceLastVisit: true,
      availableReward: 12, totalReward: 36, records: null, transferAllOnly: false,
    })
    expect(summary.qr?.modules).toHaveLength(summary.qr!.size ** 2)
    expect(buildInviteLink('solov', 'A+B 1')).toMatch(/^https:\/\/[^/]+\/register\?aff=A%2BB\+1$/)
  })

  it('counts 500000 quota as one dollar', () => {
    const summary = buildInvitesSummary('xm', profile({ affQuota: 500_000, affHistoryQuota: 1_000_000 }), { quotaPerUnit: 500_000, displayAmount: 1 })
    expect(summary).toMatchObject({ balance: 1, availableReward: 1, totalReward: 2 })
  })

  it('lists friends and allows only a full transfer for historical accounts', () => {
    const summary = buildInvitesSummary('api', historyProfile, { quotaPerUnit: 1, displayAmount: 5 })
    expect(summary).toMatchObject({ availableReward: 4.123456, transferAllOnly: true, joinedSinceLastVisit: false })
    expect(summary.records).toEqual([
      { id: '21', account: 'a***@example.test', joinedAt: '2026-12-18T03:00:00.000Z', earned: 2 },
      { id: 'row-1', account: '好友', joinedAt: null, earned: 0 },
    ])
  })

  it('leaves out what the server did not say', () => {
    const summary = buildInvitesSummary('xm', profile({ affCode: ' ', affRebateRatePercent: undefined, displayName: null }), { quotaPerUnit: 500_000, displayAmount: Number.NaN })
    expect(summary).toMatchObject({ accountName: 'demo', balance: null, code: null, qr: null, rebatePercent: null })
    expect(buildInvitesSummary('xm', profile({ affCode: 'https://evil.test/?' }), { quotaPerUnit: 1, displayAmount: 0 }).code).toBeNull()
  })
})

describe('resolveTransferQuota', () => {
  it('sends the exact server number for a full transfer', () => {
    expect(resolveTransferQuota({ kind: 'all' }, 4.123456, 1, true)).toBe(4.123456)
    expect(resolveTransferQuota({ kind: 'amount', amount: 4.123456 }, 4.123456, 1, true)).toBeNull()
  })

  it('refuses amounts above what is available', () => {
    expect(resolveTransferQuota({ kind: 'amount', amount: 3 }, 6_000_000, 500_000, false)).toBe(1_500_000)
    expect(resolveTransferQuota({ kind: 'amount', amount: 12.01 }, 6_000_000, 500_000, false)).toBeNull()
    // 只多出不到一分也不当成「全部」。
    expect(resolveTransferQuota({ kind: 'amount', amount: 12 }, 5_999_999, 500_000, false)).toBeNull()
    expect(resolveTransferQuota({ kind: 'amount', amount: 0.0000001 }, 6_000_000, 500_000, false)).toBeNull()
    expect(resolveTransferQuota({ kind: 'all' }, 0, 500_000, false)).toBeNull()
  })
})

describe('invites domain', () => {
  it('sends one request for one transfer and tells the page to read again', async () => {
    const pending = deferred<unknown>()
    const fixture = createFixture({ transfer: () => pending.promise })
    await fixture.call('getSummary')
    const first = fixture.call('transferReward', { kind: 'amount', amount: 3 })
    await vi.waitFor(() => expect(fixture.transfer).toHaveBeenCalledOnce())
    expect(fixture.host.activeWork()).toEqual([{ label: '返利转入', count: 1, mayCost: false }])
    expect(await fixture.call('transferReward', { kind: 'amount', amount: 3 })).toMatchObject({ ok: false, error: { code: 'TRANSFER_REJECTED' } })
    pending.resolve({ ok: true, data: { transferred: true } })
    expect(await first).toEqual({ ok: true, data: { transferred: true } })
    expect(fixture.transfer).toHaveBeenCalledExactlyOnceWith({ quota: 1_500_000 })
    expect(fixture.events()).toEqual([{ type: 'summary-changed', sessionRevision: 1 }])
    expect(fixture.host.activeWork()).toEqual([])
  })

  it('never resends after an unclear answer until fresh numbers were read', async () => {
    const fixture = createFixture({ transfer: async () => ({ ok: false, error: { code: 'NETWORK_ERROR', customerMessage: '', retryable: false } }) })
    await fixture.call('getSummary')
    expect(await fixture.call('transferReward', { kind: 'all' })).toMatchObject({ ok: false, error: { code: 'TRANSFER_UNCERTAIN', retryable: false } })
    expect(await fixture.call('transferReward', { kind: 'all' })).toMatchObject({ ok: false, error: { code: 'TRANSFER_REJECTED' } })
    expect(fixture.transfer).toHaveBeenCalledOnce()
    await fixture.call('getSummary')
    await fixture.call('transferReward', { kind: 'all' })
    expect(fixture.transfer).toHaveBeenCalledTimes(2)
  })

  it('does not transfer on numbers read before the last transfer finished', async () => {
    const reads: Array<ReturnType<typeof deferred<NewApiAccountProfileDetail>>> = []
    const fixture = createFixture({ getProfile: () => { const read = deferred<NewApiAccountProfileDetail>(); reads.push(read); return read.promise } })
    const first = fixture.call('getSummary')
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    reads[0].resolve(profile())
    await first
    const slow = fixture.call('getSummary')
    await vi.waitFor(() => expect(reads).toHaveLength(2))
    await fixture.call('transferReward', { kind: 'all' })
    reads[1].resolve(profile())
    await slow
    expect(await fixture.call('transferReward', { kind: 'all' })).toMatchObject({ ok: false, error: { code: 'TRANSFER_REJECTED' } })
    expect(fixture.transfer).toHaveBeenCalledOnce()
  })

  it('says a rejected transfer did not happen', async () => {
    const fixture = createFixture({ transfer: async () => ({ ok: false, error: { code: 'AFFILIATE_TRANSFER_REJECTED', customerMessage: 'x', retryable: false } }) })
    await fixture.call('getSummary')
    expect(await fixture.call('transferReward', { kind: 'amount', amount: 0.5 })).toMatchObject({ ok: false, error: { code: 'TRANSFER_REJECTED', customerMessage: '没有转入，金额可能太小了，请填 1 以上再试' } })
  })

  it('refuses a transfer before the numbers were read', async () => {
    const fixture = createFixture()
    expect(await fixture.call('transferReward', { kind: 'all' })).toMatchObject({ ok: false, error: { code: 'TRANSFER_REJECTED' } })
    expect(fixture.transfer).not.toHaveBeenCalled()
  })

  it('fails instead of showing zeros when the historical rebate read came back empty', async () => {
    const fixture = createFixture({ siteId: 'api', getProfile: async () => profile({ affCode: null, affCount: 0, affQuota: 0, affHistoryQuota: 0, invitees: [] }) })
    expect(await fixture.call('getSummary')).toMatchObject({ ok: false, error: { code: 'READ_FAILED' } })
  })

  it('drops the previous account: no result, no event, no stale transfer', async () => {
    const pending = deferred<unknown>()
    const fixture = createFixture({ transfer: () => pending.promise })
    await fixture.call('getSummary')
    const running = fixture.call('transferReward', { kind: 'all' })
    await vi.waitFor(() => expect(fixture.transfer).toHaveBeenCalledOnce())
    fixture.beginSwitch()
    fixture.finishSwitch({ siteId: 'xm', userId: 9, sessionRevision: 3 })
    pending.resolve({ ok: true, data: { transferred: true } })
    expect(await running).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(fixture.events()).toEqual([])
    expect(await fixture.call('transferReward', { kind: 'all' })).toMatchObject({ ok: false, error: { code: 'TRANSFER_REJECTED' } })
    expect(fixture.transfer).toHaveBeenCalledOnce()
  })

  it('copies the code and the link, reading them first when needed', async () => {
    const fixture = createFixture()
    expect(await fixture.call('copyCode')).toEqual({ ok: true, data: { copied: true } })
    await fixture.call('copyLink')
    expect(fixture.copied).toEqual(['AB12', expect.stringMatching(/\/register\?aff=AB12$/)])
    expect(fixture.getProfile).toHaveBeenCalledOnce()
    const without = createFixture({ getProfile: async () => profile({ affCode: null }) })
    expect(await without.call('copyLink')).toMatchObject({ ok: false, error: { code: 'NO_INVITE_CODE' } })
  })

  it('saves the picture where the customer chose and reports a cancel', async () => {
    const target = path.join(temporaryDirectory(), 'card.png')
    const fixture = createFixture({ native: { chooseSavePath: vi.fn().mockResolvedValueOnce(null).mockResolvedValue(target) } })
    expect(await fixture.call('saveImage', { png })).toEqual({ ok: true, data: { saved: false } })
    expect(await fixture.call('saveImage', { png })).toEqual({ ok: true, data: { saved: true } })
    expect(new Uint8Array(fs.readFileSync(target))).toEqual(png)
    expect(await fixture.call('copyImage', { png })).toEqual({ ok: true, data: { copied: true } })
  })

  it('refuses extra, missing, and malformed fields', async () => {
    const fixture = createFixture()
    const refused = { ok: false, error: { code: 'INVALID_INPUT' } }
    for (const [name, input] of [
      ['getSummary', {}], ['copyCode', {}], ['copyLink', { link: 'x' }],
      ['transferReward', undefined], ['transferReward', {}], ['transferReward', { kind: 'all', amount: 1 }],
      ['transferReward', { kind: 'amount' }], ['transferReward', { kind: 'amount', amount: 0 }], ['transferReward', { kind: 'amount', amount: '3' }],
      ['transferReward', { kind: 'amount', amount: 3, quota: 3 }], ['transferReward', { kind: 'half' }],
      ['copyImage', {}], ['copyImage', { png: [1] }], ['copyImage', { png: new Uint8Array(20) }], ['copyImage', { png, path: 'C:/x.png' }],
      ['saveImage', undefined], ['saveImage', { png: 'x' }], ['saveImage', { png, fileName: 'x' }],
    ] as const) expect(await fixture.call(name, input), `${name} ${JSON.stringify(input)}`).toMatchObject(refused)
    expect(fixture.transfer).not.toHaveBeenCalled()
    expect(fixture.native.copyPng).not.toHaveBeenCalled()
  })

  it('stops telling the page anything once disposed', async () => {
    const fixture = createFixture()
    fixture.host.onOnline()
    expect(fixture.events()).toHaveLength(1)
    fixture.host.dispose()
    fixture.host.onOnline()
    expect(fixture.events()).toHaveLength(1)
    expect(fixture.handlers.size).toBe(0)
  })
})

describe('invite visit store', () => {
  it('remembers how many friends each account had last time', async () => {
    const directory = temporaryDirectory()
    const store = createInviteVisitStore(directory)
    expect(await store.read('xm:7')).toBeNull()
    await store.write('xm:7', 3)
    await store.write('api:7', 1)
    expect(await createInviteVisitStore(directory).read('xm:7')).toBe(3)
    fs.writeFileSync(path.join(directory, 'ui-invites', 'visits.json'), '{broken')
    await store.write('xm:7', 4)
    expect(await store.read('xm:7')).toBe(4)
  })
})
