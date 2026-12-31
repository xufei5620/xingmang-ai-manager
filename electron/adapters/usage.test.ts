import { describe, expect, it, vi } from 'vitest'
import { usageCalendarDate } from '../usage-date-range'
import type { NewApiAccountUsageQuery, NewApiAccountUsageRecord } from '../new-api-client'
import { NewApiNetworkError, parseAccountDashboardData } from '../new-api-client'
import type { UsageDomainService } from '../../xingmang/core/usage-contract'
import type { DocumentToSave } from './save-document'
import { createUsageAdapter } from './usage'
import { resolveUsageSource } from './usage-records'

const now = new Date(2026, 11, 23, 20, 0, 0)

function record(id: number, at: Date, change: Partial<Omit<NewApiAccountUsageRecord, 'details'>> & { details?: Partial<NewApiAccountUsageRecord['details']> } = {}): NewApiAccountUsageRecord {
  return {
    id, createdAt: at.toISOString(), type: 2, modelName: 'gpt-6.2-sol', promptTokens: 1200, completionTokens: 300, quota: 500_000,
    isStream: true, tokenName: 'demo-GPT', group: 'GPT', useTimeSeconds: 4, content: '', requestId: `req-${id}`, upstreamRequestId: 'upstream-secret', ...change,
    details: {
      cacheTokens: 800, cacheCreationTokens: 0, cacheCreationTokens5m: 0, cacheCreationTokens1h: 0, firstResponseTimeMs: 600, reasoningEffort: 'high',
      modelRatio: null, completionRatio: null, modelPrice: null, groupRatio: null, userGroupRatio: null, cacheRatio: null, cacheCreationRatio: null,
      cacheCreationRatio5m: null, cacheCreationRatio1h: null, billingMode: '', matchedTier: '', upstreamModelName: '', streamStatus: null,
      billingType: 'balance', ...change.details,
    },
  }
}

function setup({ records = [] as NewApiAccountUsageRecord[], site = 'solov', unit = 500_000, dashboardRows = Infinity } = {}) {
  const state = { userId: 7, revision: 1, site, now: now.getTime() }
  const getUsage = vi.fn(async (query: NewApiAccountUsageQuery = {}) => {
    const { page = 1, pageSize = 20 } = query
    const matching = records.filter((item) => {
      const seconds = Date.parse(item.createdAt) / 1000
      const day = query.startDate && usageCalendarDate(new Date(item.createdAt), query.timezone ?? '')
      return (query.type === undefined || item.type === query.type)
        && (query.modelName === undefined || item.modelName === query.modelName)
        && (query.tokenName === undefined || item.tokenName === query.tokenName)
        && seconds >= (query.startTimestamp ?? 0) && seconds <= (query.endTimestamp ?? Infinity)
        && (!day || (day >= query.startDate! && day <= query.endDate!))
    }).sort((left, right) => right.id - left.id)
    const quota = matching.reduce((total, item) => total + item.quota, 0)
    // 跟真站点一样：给的编号只是这次查询里的第几条，每换一种查法都从 1 数起。
    const listed = matching.slice((page - 1) * pageSize, page * pageSize).map((item, index) => ({ ...item, id: site === 'solov' ? (page - 1) * pageSize + index + 1 : item.id }))
    return { page, pageSize, total: matching.length, records: query.statsOnly ? [] : listed, stats: { quota, rpm: null, tpm: null } }
  })
  const getBalance = vi.fn(async () => ({ quota: 1, usedQuota: 0, quotaPerUnit: unit, quotaDisplayType: 'USD', usdExchangeRate: 7, displayAmount: 1 }))
  const getDashboard = vi.fn(async (query: { startTimestamp: number; endTimestamp: number; hourly?: boolean }) => {
    // 看板只存整点。先按发生时间过滤再取整，会掩盖跨本地午夜那一小时的错账。
    const every = records.filter((item) => item.type === 2).map((item) => ({
      created_at: Math.floor(Date.parse(item.createdAt) / 3_600_000) * 3_600, model_name: item.modelName, quota: item.quota, count: 1,
    })).filter(({ created_at }) => created_at >= query.startTimestamp && created_at <= query.endTimestamp)
    const rows = every.slice(0, dashboardRows)
    const data = parseAccountDashboardData(rows, query)
    return { ...data, discardedCount: data.discardedCount + every.length - rows.length }
  })
  const listKeys = vi.fn(async () => ({
    page: 1, pageSize: 100, total: 1,
    keys: [{ id: 1, name: 'demo-GPT', maskedKey: 'sk-masked', group: 'GPT', status: 1, remainQuota: 0, unlimitedQuota: true, usedQuota: 9, createdAt: '', expiredAt: null, accessedAt: null }],
  }))
  const saved: DocumentToSave[] = []
  const save = vi.fn(async (document: DocumentToSave, canProceed: () => void): Promise<string | null> => {
    canProceed()
    saved.push(document)
    return 'usage.csv'
  })
  const adapter = createUsageAdapter({
    client: {
      getActiveSiteId: () => state.site as 'solov',
      getSessionState: () => state.userId ? { authenticated: true, account: { userId: state.userId, username: 'demo' } as never } : { authenticated: false, account: null },
      getSessionRevision: () => state.revision,
      getUsage, getBalance, getDashboard, listKeys,
    },
    assertReady: () => {},
    save,
    now: () => state.now,
  })
  // 主进程不能引界面接口，放在用例里核对两边长得一样。
  const service: UsageDomainService = adapter.service as unknown as UsageDomainService
  return { state, adapter, service, getUsage, getBalance, getDashboard, listKeys, save, saved }
}

const week = { from: '2026-12-17', to: '2026-12-23' }
const firstPage = { span: week, page: 1, pageSize: 20 }

function valueOf<T>(result: { ok: true; data: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error))
  return result.data
}

async function inTimezone(zone: string, run: () => Promise<void>) {
  const original = process.env.TZ
  const initial = original ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  try {
    process.env.TZ = zone
    await run()
  } finally {
    // Windows 上只删除 TZ 时，Date 仍可能留在上一次设置的时区。
    process.env.TZ = initial
    if (original === undefined) delete process.env.TZ
  }
}

describe('usage source', () => {
  const owner = { username: 'demo' }
  it.each([
    ['xingmang-desktop-codex', 'GPT', 'codex'],
    ['xingmang-desktop-claude', '', 'claude-code'],
    ['demo-Claude-MAX', 'Claude-MAX', 'claude-code'],
    ['demo-GPT', 'GPT', 'codex'],
    ['demo-GPT-对话', 'GPT', 'chat'],
    ['xingmang-chat-1a2b', 'GPT', 'chat'],
    ['demo-图片模型-对话', '图片模型', 'canvas'],
    ['demo-视频模型-对话', '视频模型', 'canvas'],
    ['网站后台', 'GPT', 'external-app'],
    ['other-GPT', 'GPT', 'external-app'],
    ['', 'GPT', 'unknown'],
  ])('reads %s in %s as %s', (name, group, source) => {
    expect(resolveUsageSource(name, group, owner)).toBe(source)
  })
})

describe('usage adapter', () => {
  it('lists calls, failures and refunds newest first with the charge source the site reported', async () => {
    const { service } = setup({ records: [
      record(1, new Date(2026, 11, 20, 9)),
      record(2, new Date(2026, 11, 21, 9), { details: { billingType: 'subscription', subscriptionPlanTitle: '示例套餐' } }),
      record(3, new Date(2026, 11, 21, 10), { type: 5, quota: 0, promptTokens: 0, completionTokens: 0 }),
      record(4, new Date(2026, 11, 22, 10), { type: 6, quota: 250_000, details: { billingType: null } }),
      record(5, new Date(2026, 11, 23, 10), { tokenName: '网站后台', details: { billingType: null } }),
      record(6, new Date(2026, 11, 23, 11), { type: 1 }),
      record(7, new Date(2026, 11, 23, 12), { type: 7 }),
    ] })
    const page = valueOf(await service.listRequests(firstPage))
    expect(page.requests.map(({ requestId, billing, outcome, amount }) => [requestId, billing, outcome, amount])).toEqual([
      ['req-5', { kind: 'unknown' }, 'completed', 1],
      ['req-4', { kind: 'free' }, 'refunded', -.5],
      ['req-3', { kind: 'free' }, 'failed', 0],
      ['req-2', { kind: 'subscription', planTitle: '示例套餐' }, 'completed', 1],
      ['req-1', { kind: 'balance' }, 'completed', 1],
    ])
    expect(page.requests[0]).toMatchObject({ origin: 'external-app', keyName: '网站后台', sourceId: 'external-app' })
    expect(page.requests[4]).toMatchObject({ origin: 'unmatched', keyName: null, sourceId: 'codex', durationMs: 4000, firstResponseMs: 600 })
    expect(page.requests[2]).toMatchObject({ inputTokens: null, outputTokens: null, cachedTokens: null })
    expect(page).toMatchObject({ total: 5, totalAmount: 2.5, requestCount: 5, conversationCount: null, coveredFrom: null })
    expect(JSON.stringify(page)).not.toContain('upstream-secret')
  })

  // 真站点把每一类的编号都从 1 数起。照编号去重时，一次失败会顶掉一次成功，客户看到的条数和金额都少了。
  it('keeps every call when failures and refunds carry the same row numbers', async () => {
    const at = (second: number) => new Date(2026, 11, 23, 11, 38, second)
    const { service } = setup({ records: [
      ...[1, 2, 3, 4].map((id) => record(id, at(id))),
      ...[5, 6, 7, 8, 9].map((id) => record(id, at(29), { type: 5, quota: 0, tokenName: 'demo-GPT-对话' })),
      record(10, at(40), { type: 6, quota: 250_000 }),
    ] })
    const page = valueOf(await service.listRequests(firstPage))
    expect(page.requests.map(({ requestId }) => requestId)).toEqual(['req-10', 'req-9', 'req-8', 'req-7', 'req-6', 'req-5', 'req-4', 'req-3', 'req-2', 'req-1'])
    expect(page).toMatchObject({ total: 10, totalAmount: 3.5 })
    expect(new Set(page.requests.map(({ recordId }) => recordId)).size).toBe(10)
    expect(valueOf(await service.getOverview({ span: week }))).toMatchObject({ totalAmount: 3.5 })
  })

  it('lists one failure for a request the site retried, and none when a retry got through', async () => {
    const at = (second: number) => new Date(2026, 11, 23, 11, 38, second)
    const failed = { type: 5, quota: 0 }
    const { service } = setup({ records: [
      record(1, at(1), { ...failed, requestId: 'retried' }), record(2, at(2), { ...failed, requestId: 'retried' }), record(3, at(3), { requestId: 'retried' }),
      record(4, at(4), { ...failed, requestId: 'refused' }), record(5, at(5), { ...failed, requestId: 'refused' }),
      record(6, at(6), { ...failed, requestId: '' }), record(7, at(7), { ...failed, requestId: '' }),
    ] })
    const page = valueOf(await service.listRequests(firstPage))
    expect(page.requests.map(({ requestId, outcome }) => [requestId, outcome])).toEqual([[null, 'failed'], [null, 'failed'], ['refused', 'failed'], ['retried', 'completed']])
    expect(page).toMatchObject({ total: 4, requestCount: 4, totalAmount: 1 })
    expect(page.requests[2]?.occurredAt).toBe(at(5).toISOString())
  })

  describe('while new records keep arriving', () => {
    const cutOff = Math.floor(now.getTime() / 1000) * 1000
    const earlier = (count: number) => Array.from({ length: count }, (_, index) => record(index + 1, new Date(cutOff - (count - index) * 1000), { quota: (index + 1) * 1000 }))
    async function readAll(service: UsageDomainService, count: number) {
      const pages = await Promise.all(Array.from({ length: Math.ceil(count / 100) }, (_, index) => service.listRequests({ span: week, page: index + 1, pageSize: 100 })))
      return pages.flatMap((page) => valueOf(page).requests.map(({ requestId }) => requestId))
    }

    it.each([2, 5, 6])('keeps type %i rows from the newest second even when an older timestamp interrupts them', async (type) => {
      const records = Array.from({ length: 101 }, (_, index) => record(index + 1, new Date(cutOff - (index === 1 ? 1000 : 0)), {
        type, quota: type === 5 ? 0 : 500_000,
      }))
      records[0]!.requestId = 'first-call'
      if (type === 2) records.push(record(102, new Date(cutOff - 2000), { type: 5, quota: 0, requestId: 'first-call' }))
      const { service, saved } = setup({ records })
      const outcome = type === 2 ? 'completed' : type === 5 ? 'failed' : 'refunded'
      const amount = type === 2 ? 1 : type === 5 ? 0 : -1
      const found = valueOf(await service.listRequests({ ...firstPage, search: 'first-call' }))
      expect(found.requests).toMatchObject([{ outcome, amount }])
      expect(await readAll(service, 101)).toEqual([...records.slice(2, 101).reverse().map(({ requestId }) => requestId), 'first-call', 'req-2'])
      expect(valueOf(await service.getOverview({ span: week })).totalAmount).toBe(101 * amount)
      expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ rowCount: 101 })
      expect(saved[0]!.content.toString('utf8')).toContain(`,${amount},first-call\r\n`)
    })

    it.each([[201, 2], [200, 2], [200, 1], [300, 2]])('reads all %i original calls when a late write lands after counting page %i', async (count, page) => {
      const records = earlier(count)
      const arrival = new Date(cutOff - (count === 201 ? 2000 : 0))
      if (count !== 201) for (const item of records) item.createdAt = now.toISOString()
      const { service, getUsage, saved } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let inserted = false
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        if (inserted || query?.type !== 2 || query.page !== page) return result
        inserted = true
        records.push(record(9_001, arrival))
        return { ...await answer(query), total: result.total }
      })
      const listed = await readAll(service, count + 1)
      expect(inserted).toBe(true)
      expect(listed.filter((id) => id !== 'req-9001')).toEqual(records.slice(0, count).reverse().map(({ requestId }) => requestId))
      expect(new Set(listed).size).toBe(listed.length)
      const amount = count * (count + 1) / 2 / 500 + (listed.length - count)
      expect(valueOf(await service.listRequests(firstPage)).totalAmount).toBeCloseTo(amount)
      expect(valueOf(await service.getOverview({ span: week })).totalAmount).toBeCloseTo(amount)
      expect(valueOf(await service.listRequests({ ...firstPage, search: 'req-101' })).total).toBe(1)
      expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ rowCount: listed.length })
      const lines = saved[0]!.content.toString('utf8').trim().split('\r\n').slice(1).map((line) => line.split(','))
      expect(lines.map((cells) => cells.at(-1))).toEqual(listed)
      expect(lines.reduce((sum, cells) => sum + Number(cells.at(-2)), 0)).toBeCloseTo(amount)
    })

    it.each([2, 5, 6])('opens the same recent type %i request after a refresh changes the newest second', async (type) => {
      const records = earlier(100).map((item) => ({ ...item, type }))
      records[99]!.createdAt = records[97]!.createdAt
      const { service, state } = setup({ records })
      const recent = valueOf(await service.listRequests(firstPage)).requests[0]!
      expect(recent.requestId).toBe('req-99')
      records.push(record(101, new Date(cutOff), { type }))
      state.now += 31_000
      const page = valueOf(await service.listRequests(firstPage))
      expect(page.requests.find((item) => item.recordId === recent.recordId)).toEqual(recent)
    })

    it.each([100, 101])('keeps the oldest successful request when the first page changes during the reread of %i calls', async (count) => {
      const records = earlier(count)
      if (count === 100) for (const item of records) item.createdAt = now.toISOString()
      records[0]!.requestId = 'first-call'
      records.push(record(0, new Date(cutOff - 200_000), { type: 5, quota: 0, requestId: 'first-call' }))
      const { service, getUsage, saved } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let reads = 0
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        if (query?.type !== 2 || query.page !== 1 || ++reads !== 2) return result
        records.push(record(9_001, new Date(cutOff - (count === 100 ? 0 : 2000))))
        return { ...await answer(query), total: result.total }
      })
      const found = valueOf(await service.listRequests({ ...firstPage, search: 'first-call' }))
      expect(found.requests).toMatchObject([{ outcome: 'completed', amount: .002 }])
      expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ saved: true })
      expect(saved[0]!.content.toString('utf8')).toContain(',成功,0.002,first-call\r\n')
    })

    it.each(['', 'same'])('keeps equal calls with request id "%s" numbered from the oldest across date changes', async (requestId) => {
      const records = [record(1, new Date(2026, 11, 21)), record(2, now, { requestId }), record(3, now, { requestId })]
      const { service, state } = setup({ records })
      const recent = valueOf(await service.listRequests(firstPage)).requests.slice(0, 2)
      expect(recent[0]!.recordId).not.toBe(recent[1]!.recordId)
      records.push(record(4, now, { requestId, quota: 250_000 }))
      state.now += 31_000
      const page = valueOf(await service.listRequests({ ...firstPage, span: { from: week.to, to: week.to } }))
      expect(page.requests.slice(1)).toEqual(recent)
      expect(page.totalAmount).toBe(2.5)
    })

    it('does not reuse the selected anonymous call ID when the limit cuts through its second', async () => {
      const records = [record(1, now, { requestId: '' }), record(2, now, { requestId: '', modelName: 'other', promptTokens: 12 })]
      const { service, state } = setup({ records })
      const [newer, older] = valueOf(await service.listRequests(firstPage)).requests
      for (let i = 1; i <= 4_998; i++) records.push(record(i + 2, new Date(cutOff + i * 1_000)))
      state.now += 31_000
      const last = { ...firstPage, page: 250 }
      expect(valueOf(await service.listRequests(last)).requests.slice(-2)).toEqual([newer, older])
      records.push(record(5_001, new Date(cutOff + 4_999_000)))
      state.now += 31_000
      const page = valueOf(await service.listRequests(last))
      expect(page.requests.at(-1)).toMatchObject({ model: 'other', inputTokens: 12 })
      expect(page.requests.some(({ recordId }) => recordId === older!.recordId)).toBe(false)
    })

    it('detects a shifted page and keeps the right selection even when the count is capped', async () => {
      const records = earlier(10_100)
      const { service, state, getUsage } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let inserted = false
      getUsage.mockImplementation(async (query) => {
        if (!inserted && query?.page === 2) {
          inserted = true
          records.push(record(10_101, new Date(cutOff - 90_000)))
        }
        const result = await answer(query)
        return { ...result, total: Math.min(10_000, result.total) }
      })
      const listed = await readAll(service, 5_000)
      expect(new Set(listed).size).toBe(5_000)
      expect(listed).toContain('req-10101')
      const recent = valueOf(await service.listRequests(firstPage)).requests[0]!
      records.push(record(10_102, now))
      state.now += 31_000
      const page = valueOf(await service.listRequests(firstPage))
      expect(page.requests.find((item) => item.recordId === recent.recordId)).toEqual(recent)
    })

    it('uses the latest server second minus a minute and finishes while newer calls keep arriving', async () => {
      const records = earlier(201)
      records[200]!.createdAt = new Date(cutOff - 90_000).toISOString()
      const { service, getUsage, state } = setup({ records })
      state.now -= 3_600_000
      const answer = getUsage.getMockImplementation()!
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        if (query?.type === 2) records.push(record(records.length + 1, now))
        return result
      })
      const pivot = cutOff / 1000 - 62
      const listed = await readAll(service, 202)
      expect(listed).toHaveLength(202)
      expect(new Set(listed).size).toBe(202)
      const calls = getUsage.mock.calls.map(([query]) => query).filter((query) => query?.type === 2)
      expect(calls.filter((query) => query?.startTimestamp === pivot + 1)).toHaveLength(1)
      expect(calls.filter((query) => query?.endTimestamp === pivot).map((query) => query?.page)).toEqual([1, 2, 1])
    })

    it.each([2, 3])('checks the head after the last page and stops after three attempts with %i shifts', async (shifts) => {
      const records = Array.from({ length: 200 }, (_, index) => record(index + 1, now))
      const { service, getUsage, save } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let lastPages = 0
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        if (query?.page === Math.ceil(result.total / 100) && ++lastPages <= shifts) records.push(record(records.length + 1, now))
        return result
      })
      const exported = await service.exportRecords({ span: week })
      if (shifts === 2) expect(valueOf(exported)).toMatchObject({ saved: true, rowCount: 202 })
      else {
        expect(exported).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
        expect(save).not.toHaveBeenCalled()
      }
      expect(lastPages).toBe(3)
    })

    it('keeps the newest 5000 calls even when an early write belongs in the latest minute', async () => {
      const records = earlier(5_050)
      records[0]!.createdAt = records[5_049]!.createdAt
      records[0]!.requestId = 'first-call'
      const { service } = setup({ records })
      const page = valueOf(await service.listRequests(firstPage))
      expect(page).toMatchObject({ total: 5_000, coveredFrom: records[51]!.createdAt })
      expect(page.requests.slice(0, 2).map((item) => item.requestId)).toEqual(['req-5050', 'first-call'])
    })

    it.each([2, 5, 6])('keeps the newer type %i call just beyond the last full page of the older range', async (type) => {
      const records = earlier(4_901).map((item) => ({ ...item, type, quota: type === 5 ? 0 : 500_000 }))
      for (const item of records) item.createdAt = new Date(Date.parse(item.createdAt) - 60_000).toISOString()
      const firstTime = records[0]!.createdAt
      records[0]!.createdAt = records[1]!.createdAt
      records[1]!.createdAt = firstTime
      for (let id = 4_902; id <= 5_001; id += 1) records.push(record(id, now, { type, quota: type === 5 ? 0 : 500_000 }))
      if (type === 2) records.push(record(0, new Date(firstTime), { type: 5, requestId: 'req-1', quota: 0 }))
      const { service, saved } = setup({ records })
      const page = valueOf(await service.listRequests(firstPage))
      expect(page).toMatchObject({ total: 5_000, coveredFrom: records[0]!.createdAt })
      const listed = await readAll(service, 5_000)
      expect(listed.at(-1)).toBe('req-1')
      expect(listed).not.toContain('req-2')
      expect(new Set(listed).size).toBe(5_000)
      expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ rowCount: 5_000 })
      expect(saved[0]!.content.toString('utf8').trim().endsWith(',req-1')).toBe(true)
    })

    it('keeps the newest calls even when the later timestamps alone hit the site count cap', async () => {
      const records = Array.from({ length: 15_100 }, (_, index) => {
        const secondsAgo = index < 10_100 ? (index < 200 ? 65 : 70) : 80
        return record(index + 1, new Date(cutOff - secondsAgo * 1_000))
      })
      records.push(record(15_101, now))
      const { service, getUsage } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        return { ...result, total: Math.min(10_000, result.total) }
      })
      const listed = await readAll(service, 5_000)
      expect(listed).toEqual([
        'req-15101',
        ...Array.from({ length: 200 }, (_, index) => `req-${200 - index}`),
        ...Array.from({ length: 4_799 }, (_, index) => `req-${10_100 - index}`),
      ])
    })

    it.each([1, 3])('rechecks a recent range that comes back one call short for %i reads', async (staleReads) => {
      const records = earlier(100)
      records.push(record(0, new Date(cutOff - 110_000), { type: 5, requestId: 'req-100', quota: 0 }))
      const { service, getUsage, save, saved } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let reads = 0
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        if (query?.type !== 2 || query.startTimestamp !== cutOff / 1000 - 60 || ++reads > staleReads) return result
        return { ...result, total: result.total - 1, records: result.records.slice(1) }
      })
      if (staleReads === 3) {
        expect(await service.exportRecords({ span: week })).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
        expect(save).not.toHaveBeenCalled()
        expect(reads).toBe(3)
      }
      const latest = valueOf(await service.listRequests({ ...firstPage, search: 'req-100' }))
      expect(latest.requests).toMatchObject([{ outcome: 'completed', amount: .2 }])
      expect(reads).toBe(staleReads + 1)
      expect(valueOf(await service.getOverview({ span: week })).totalAmount).toBeCloseTo(10.1)
      expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ rowCount: 100 })
      expect(saved[0]!.content.toString('utf8')).toContain(',成功,0.2,req-100\r\n')
    })

    it('rechecks the split total when a stale tail still contains every row seen on the first page', async () => {
      const { service, getUsage } = setup({ records: earlier(150) })
      const answer = getUsage.getMockImplementation()!
      let stale = true
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        if (!stale || query?.type !== 2 || query.endTimestamp !== cutOff / 1000 - 61) return result
        stale = false
        return { ...result, total: result.total - 1, records: result.records.slice(0, -1) }
      })
      expect(await readAll(service, 150)).toEqual(Array.from({ length: 150 }, (_, index) => `req-${150 - index}`))
    })

    it('remembers the higher recent count across retries of the older range', async () => {
      const records = earlier(100)
      const { service, getUsage } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let reads = 0
      getUsage.mockImplementation(async (query) => {
        if (query?.type !== 2) return answer(query)
        const recent = query.startTimestamp === cutOff / 1000 - 60
        if (recent && ++reads === 1) records.push(record(101, now))
        const result = await answer(query)
        if (recent && reads === 2) return { ...result, total: 60, records: result.records.slice(1) }
        if (!recent && reads === 1) return { ...result, total: 39, records: result.records.slice(1) }
        return result
      })
      const page = valueOf(await service.listRequests(firstPage))
      expect(page.total).toBe(101)
      expect(page.requests[0]?.requestId).toBe('req-101')
    })

    it('accepts a single partial page when a new row already made it into the list but not the count', async () => {
      const records = earlier(201)
      const { service, getUsage } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let shortReads = 0
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        if (query?.type !== 2 || result.total >= 100) return result
        shortReads += 1
        records.push(record(records.length + 1, now))
        return { ...await answer(query), total: result.total }
      })
      expect(valueOf(await service.listRequests(firstPage))).toMatchObject({ total: 202 })
      expect(shortReads).toBe(1)
    })

    it.each([1, 2])('remembers a larger unsplit count first seen on attempt %i before exporting', async (largerAt) => {
      const { service, getUsage, save } = setup({ records: earlier(99) })
      const answer = getUsage.getMockImplementation()!
      let reads = 0
      getUsage.mockImplementation(async (query) => {
        const page = await answer(query)
        if (query?.type !== 2 || ++reads > largerAt) return page
        return reads === largerAt ? { ...page, total: 100 } : { ...page, records: page.records.slice(0, 98) }
      })
      expect(await service.exportRecords({ span: week })).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
      expect(reads).toBe(3)
      expect(save).not.toHaveBeenCalled()
    })

    it('remembers a larger total reported by the final check of an unsplit page', async () => {
      const records = Array.from({ length: 100 }, (_, index) => record(index + 1, new Date(2026, 11, 17, 0, 0, 5)))
      const { service, getUsage } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let reads = 0
      getUsage.mockImplementation(async (query) => {
        const page = await answer(query)
        return query?.type === 2 && ++reads === 2 ? { ...page, total: 101 } : page
      })
      expect(await service.listRequests(firstPage)).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
      getUsage.mockImplementation(answer)
      records.push(record(101, now))
      expect(valueOf(await service.listRequests(firstPage)).total).toBe(101)
    })

    it('does not save or cache a scan with a short middle page even if all totals agree', async () => {
      const { service, getUsage, save } = setup({ records: earlier(301) })
      const answer = getUsage.getMockImplementation()!
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        return query?.page === 2 ? { ...result, records: result.records.slice(1) } : result
      })
      expect(await service.exportRecords({ span: week })).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
      expect(save).not.toHaveBeenCalled()
      getUsage.mockImplementation(answer)
      expect(valueOf(await service.listRequests(firstPage)).total).toBe(301)
    })

    it('discards a shared scan when the account changes during the final first-page check', async () => {
      const { service, getUsage, state, save } = setup({ records: earlier(201) })
      const answer = getUsage.getMockImplementation()!
      let readLaterPage = false
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        if (query?.page === 2) readLaterPage = true
        if (readLaterPage && query?.page === 1) state.revision += 1
        return result
      })
      const results = await Promise.all([service.listRequests(firstPage), service.exportRecords({ span: week })])
      for (const result of results) expect(result).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
      expect(save).not.toHaveBeenCalled()
    })

    it.each([[200, 1], [250, 1], [250, 2]])('lists each of %i calls once when more come in after reading page %i', async (count, arrivesAfter) => {
      const records = earlier(count)
      const { service, getUsage } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let reads = 0
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        if (query?.type === 2 && (reads += 1) === arrivesAfter) records.push(record(9_001, new Date(cutOff)))
        return result
      })
      const listed = await readAll(service, count + 1)
      expect(new Set(listed).size).toBe(listed.length)
      expect(listed.filter((id) => id !== 'req-9001')).toEqual(records.slice(0, count).reverse().map(({ requestId }) => requestId))
      const { totalAmount } = valueOf(await service.listRequests(firstPage))
      expect(totalAmount).toBeCloseTo(count * (count + 1) / 2 * 1000 / 500_000 + (listed.length - count))
    })

    // 站点先数总数、再取这一页，两步中间来的那条在列表里，不在总数里。
    it('keeps both calls when one lands between the count and the list', async () => {
      const records = earlier(150)
      const { service, getUsage } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let isFirst = true
      getUsage.mockImplementation(async (query) => {
        if (query?.type !== 2 || !isFirst) return answer(query)
        isFirst = false
        records.push(record(9_001, new Date(cutOff)))
        return { ...await answer(query), total: 150 }
      })
      const listed = await readAll(service, 151)
      expect(listed).toEqual(['req-9001', ...records.slice(0, 150).reverse().map(({ requestId }) => requestId)])
    })

    it('says it could not read rather than showing a short list when the total never settles', async () => {
      const records = earlier(250)
      const { service, getUsage } = setup({ records })
      const answer = getUsage.getMockImplementation()!
      let extra = 0
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        return query?.type === 2 ? { ...result, total: result.total + (extra += 1) } : result
      })
      expect(await service.listRequests(firstPage)).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
      getUsage.mockImplementation(answer)
      expect(valueOf(await service.listRequests(firstPage)).total).toBe(250)
    })
  })

  it('sums the whole filtered set, not just the visible page', async () => {
    const { service, getUsage } = setup({ records: Array.from({ length: 250 }, (_, index) => record(index + 1, new Date(2026, 11, 22, 1, 0, index))) })
    const page = valueOf(await service.listRequests({ ...firstPage, page: 3 }))
    expect(page).toMatchObject({ total: 250, totalAmount: 250, dayTotals: [{ day: '2026-12-22', amount: 250 }] })
    expect(page.requests).toHaveLength(20)
    const calls = getUsage.mock.calls.length
    expect(valueOf(await service.listRequests({ ...firstPage, sourceId: 'grok' })).total).toBe(0)
    expect(valueOf(await service.listRequests({ ...firstPage, search: 'REQ-250' })).requests[0]?.requestId).toBe('req-250')
    expect(getUsage).toHaveBeenCalledTimes(calls)
  })

  it('reads again once the kept copy is half a minute old', async () => {
    const { service, state, getUsage } = setup({ records: [record(1, new Date(2026, 11, 22))] })
    await service.listRequests(firstPage)
    const calls = getUsage.mock.calls.length
    state.now += 31_000
    await service.listRequests(firstPage)
    expect(getUsage.mock.calls.length).toBeGreaterThan(calls)
  })

  it.each(['solov', 'solov-api'])('refreshes the overview and CSV within the scan lifetime after a timezone change on %s', async (site) => {
    await inTimezone('Asia/Shanghai', async () => {
      const span = { from: '2026-12-22', to: '2026-12-22' }
      const { service, saved, state, getUsage } = setup({ site, records: [
        record(1, new Date('2026-12-21T17:00:00Z')),
        record(2, new Date('2026-12-22T04:00:00Z')),
        record(3, new Date('2026-12-22T17:00:00Z'), { quota: 1_000_000 }),
      ] })
      state.now = Date.parse('2026-12-23T04:00:00Z')
      expect(valueOf(await service.getOverview({ span }))).toMatchObject({ earliestDay: span.from, totalAmount: 2 })
      state.now += 5_000
      process.env.TZ = 'Asia/Kolkata'
      expect(valueOf(await service.exportRecords({ span }))).toMatchObject({ saved: true, rowCount: 2 })
      const csv = saved[0]!.content.toString('utf8')
      expect(csv).not.toContain('req-1')
      expect(csv).toContain('req-3')
      expect(csv).toContain('2026-12-22 22:30:00')
      const overview = valueOf(await service.getOverview({ span }))
      expect(overview).toMatchObject({ earliestDay: '2026-12-21', totalAmount: 3, daily: [{ day: span.from, amount: 3 }] })
      const calls = getUsage.mock.calls.length
      const page = valueOf(await service.listRequests({ ...firstPage, span }))
      expect(page.requests.map(({ requestId }) => requestId)).toEqual(['req-3', 'req-2'])
      expect(getUsage).toHaveBeenCalledTimes(calls)
    })
  })

  it('reinterprets the oldest call in the new timezone even after the scan expires', async () => {
    await inTimezone('Asia/Shanghai', async () => {
      const { service, state } = setup({ records: [record(1, new Date('2026-12-19T17:00:00Z'))] })
      expect(valueOf(await service.getOverview({ span: week })).earliestDay).toBe('2026-12-20')
      state.now += 31_000
      process.env.TZ = 'Asia/Kolkata'
      expect(valueOf(await service.getOverview({ span: week })).earliestDay).toBe('2026-12-19')
    })
  })

  it('discards an in-flight overview and guards the save dialog across timezone changes', async () => {
    await inTimezone('Asia/Shanghai', async () => {
      const { service, getUsage, save, saved } = setup({ records: [record(1, new Date('2026-12-19T17:00:00Z'))] })
      const read = getUsage.getMockImplementation()!
      getUsage.mockImplementationOnce(async (query) => {
        const page = await read(query)
        process.env.TZ = 'Asia/Kolkata'
        return page
      })
      const retry = { ok: false, error: { code: 'SERVER_ERROR', retryable: true } }
      expect(await service.getOverview({ span: week })).toMatchObject(retry)
      expect(valueOf(await service.getOverview({ span: week })).earliestDay).toBe('2026-12-19')
      const write = save.getMockImplementation()!
      save.mockImplementationOnce(async (document, check) => {
        process.env.TZ = 'Asia/Shanghai'
        return write(document, check)
      })
      expect(await service.exportRecords({ span: week })).toMatchObject(retry)
      expect(saved).toHaveLength(0)
      expect(valueOf(await service.getOverview({ span: week })).earliestDay).toBe('2026-12-20')
      expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ saved: true, rowCount: 1 })
    })
  })

  it('builds the overview by local day, hour, source and model', async () => {
    const { service } = setup({ records: [
      record(1, new Date(2026, 10, 2, 9)),
      record(2, new Date(2026, 11, 23, 0, 30)),
      record(3, new Date(2026, 11, 23, 9, 30), { tokenName: 'demo-Claude-MAX', group: 'Claude-MAX', modelName: 'claude-sonnet-5.6', quota: 1_000_000 }),
    ] })
    const overview = valueOf(await service.getOverview({ span: { from: '2026-12-23', to: '2026-12-23' } }))
    expect(overview).toMatchObject({
      capabilities: { siteId: 'xm', currency: 'USD', supportsConversations: false }, earliestDay: '2026-11-02', totalAmount: 3,
      daily: [{ day: '2026-12-23', amount: 3 }], coveredFrom: null,
    })
    expect(overview.hourly?.[0]).toBe(1)
    expect(overview.hourly?.[9]).toBe(2)
    expect(overview.bySource).toEqual([{ sourceId: 'claude-code', amount: 2 }, { sourceId: 'codex', amount: 1 }])
    expect(overview.byModel).toContainEqual({ model: 'claude-sonnet-5.6', sourceId: 'claude-code', amount: 2 })
  })

  it.each([5, 6])('finds the first day of an account whose only old records are of type %i', async (type) => {
    const { service } = setup({ records: [record(1, new Date(2026, 9, 5, 9), { type, quota: 0 })] })
    expect(valueOf(await service.getOverview({ span: week })).earliestDay).toBe('2026-10-05')
  })

  it('reports an account that never used anything', async () => {
    const { service } = setup()
    expect(valueOf(await service.getOverview({ span: week })).earliestDay).toBeNull()
  })

  it('stops at the row limit, says since when, and takes the totals from the site instead', async () => {
    const start = new Date(2026, 11, 20).getTime()
    const records = Array.from({ length: 5_300 }, (_, index) => record(index + 1, new Date(start + index * 1_000)))
    const { service, getUsage, getDashboard } = setup({ records })
    const page = valueOf(await service.listRequests(firstPage))
    expect(page.total).toBe(5_000)
    expect(page.coveredFrom).toBe(new Date(start + 300_000).toISOString())
    expect(getUsage.mock.calls.length).toBeLessThan(60)
    const overview = valueOf(await service.getOverview({ span: week }))
    expect(overview).toMatchObject({ totalAmount: 5_300, coveredFrom: null, bySource: [{ sourceId: 'codex', amount: 5_300 }] })
    expect(getDashboard).toHaveBeenCalledWith(expect.objectContaining({ hourly: true }))
  })

  it.each([
    { earlier: 0, perSecond: 2, clock: '15:41:39', next: '16:42:10' },
    { earlier: 4_881, perSecond: 1, clock: '15:02:00', next: '16:02:20' },
    { earlier: 4_999, perSecond: 1, clock: '15:59:28', next: '16:00:01' },
  ])('keeps the full selected day when call 5001 switches to site totals with the local clock at $clock', async ({ earlier, perSecond, clock, next }) => {
    const at = (time: string) => new Date(`${week.to}T${time}`)
    const records = Array.from({ length: 5_000 }, (_, index) => {
      const time = index < earlier
        ? new Date(2026, 11, 23, 13, 0, index)
        : new Date(2026, 11, 23, 16, 0, Math.floor((index - earlier) / perSecond))
      return record(index + 1, time)
    })
    const { service, state, getDashboard, getUsage, saved } = setup({ records })
    state.now = at(clock).getTime()
    expect(valueOf(await service.getOverview({ span: week })).totalAmount).toBe(5_000)
    expect(getDashboard).not.toHaveBeenCalled()

    records.push(record(5_001, at(next)))
    state.now += 31_000
    const overview = valueOf(await service.getOverview({ span: week }))
    const page = valueOf(await service.listRequests(firstPage))
    expect(page).toMatchObject({ total: 5_000, totalAmount: 5_000, coveredFrom: records[1]!.createdAt })
    expect(page.requests[0]?.requestId).toBe('req-5001')
    expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ rowCount: 5_000 })
    const exported = saved[0]!.content.toString('utf8').trim().split('\r\n').slice(1)
    expect(exported.map((line) => line.split(',').at(-1))).toEqual(records.slice(1).reverse().map(({ requestId }) => requestId))
    expect(overview).toMatchObject({
      totalAmount: 5_001, coveredFrom: null, daily: [{ day: week.to, amount: 5_001 }],
      bySource: [{ sourceId: 'codex', amount: 5_001 }], byModel: [{ model: 'gpt-6.2-sol', amount: 5_001 }],
    })
    const endTimestamp = at('23:59:59').getTime() / 1000
    expect(getDashboard).toHaveBeenCalledWith(expect.objectContaining({ endTimestamp }))
    expect(getUsage).toHaveBeenCalledWith(expect.objectContaining({ statsOnly: true, endTimestamp }))
  })

  it.each(['Asia/Kolkata', 'Asia/Kathmandu', 'America/St_Johns'])('keeps the next day out of a full overview with a slow clock in %s', async (zone) => {
    const original = process.env.TZ
    try {
      process.env.TZ = zone
      const at = (day: number, hour: number, minute: number, second = 0) => new Date(2026, 11, day, hour, minute, second)
      const records = Array.from({ length: 5_001 }, (_, index) => record(index + 1, at(23, 13, 0, index)))
      const { service, state } = setup({ records })
      state.now = at(23, 23, 4, 40).getTime()
      const day = { from: week.to, to: week.to }
      const before = valueOf(await service.getOverview({ span: week }))
      expect(before.totalAmount).toBe(5_001)
      records.push(record(5_002, at(24, 0, 5), { modelName: 'tomorrow' }))
      state.now += 31_000
      expect(valueOf(await service.getOverview({ span: week }))).toEqual(before)
      const today = valueOf(await service.getOverview({ span: day }))
      expect(today).toMatchObject({ totalAmount: 5_001, daily: before.daily, byModel: before.byModel, bySource: before.bySource })
      expect(today.hourly?.[13]).toBe(3_600)
      expect(today.hourly?.[14]).toBe(1_401)
      expect(today.hourly?.[23]).toBe(0)
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })

  it('includes both partial hours and divides a shared midnight by actual usage, even across models', async () => {
    const original = process.env.TZ
    try {
      process.env.TZ = 'Asia/Kathmandu'
      const records = Array.from({ length: 5_001 }, (_, index) => record(index + 1, new Date(2026, 11, 22, 13, 0, index)))
      const add = (day: number, hour: number, minute: number, modelName: string, amount: number) =>
        records.push(record(records.length + 1, new Date(2026, 11, day, hour, minute), { modelName, quota: amount * 500_000 }))
      add(16, 23, 55, 'outside', 9)
      add(17, 0, 0, 'early', 2)
      add(22, 23, 59, 'night', 3)
      add(23, 0, 0, 'night', 4)
      add(23, 23, 59, 'late', 5)
      add(24, 0, 0, 'outside', 10)
      const { service } = setup({ records })
      const result = valueOf(await service.getOverview({ span: week }))
      expect(result.totalAmount).toBe(5_015)
      expect(result.daily).toEqual([{ day: week.from, amount: 2 }, { day: '2026-12-22', amount: 5_004 }, { day: week.to, amount: 9 }])
      expect(Object.fromEntries(result.byModel.map(({ model, amount }) => [model, amount]))).toEqual({
        early: 2, 'gpt-6.2-sol': 5_001, night: 7, late: 5,
      })
      expect(result.bySource).toEqual([{ sourceId: 'codex', amount: 5_015 }])
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })

  it('splits a busy partial hour by model without paging past the limit or trusting inconsistent totals', async () => {
    const original = process.env.TZ
    try {
      process.env.TZ = 'Asia/Kolkata'
      const records = Array.from({ length: 5_001 }, (_, index) => record(index + 1, new Date(2026, 11, 23, 23, 45), {
        modelName: index % 2 ? 'model-a' : 'model-b',
      }))
      records.push(record(5_002, new Date(2026, 11, 24, 0, 5), { modelName: 'model-a' }))
      const { service, getUsage } = setup({ records })
      const span = { from: week.to, to: week.to }
      const result = valueOf(await service.getOverview({ span }))
      expect(result.totalAmount).toBe(5_001)
      expect(result.hourly?.[23]).toBe(5_001)
      expect(Object.fromEntries(result.byModel.map(({ model, amount }) => [model, amount]))).toEqual({ 'model-a': 2_500, 'model-b': 2_501 })
      expect(getUsage.mock.calls.length).toBeLessThan(70)

      const answer = getUsage.getMockImplementation()!
      getUsage.mockImplementation(async (query) => {
        const result = await answer(query)
        return query?.modelName === 'model-a' ? { ...result, stats: { ...result.stats, quota: 0 } } : result
      })
      expect(await service.getOverview({ span })).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })

  it.each([
    { hour: 0, count: 100, reported: 99 },
    { hour: 23, count: 101, reported: 100 },
  ])('retries when matching model and range totals miss observed calls at hour $hour', async ({ hour, count, reported }) => {
    await inTimezone('Asia/Kolkata', async () => {
      const at = new Date(2026, 11, 22, hour, hour ? 45 : 15)
      const midday = new Date(2026, 11, 22, 12)
      const times = [...Array<Date>(5_001).fill(midday), ...Array<Date>(count).fill(at)]
      if (hour === 0) times.reverse()
      const records = times.map((time, index) => record(index + 1, time))
      const { service, getUsage } = setup({ records })
      const span = { from: '2026-12-22', to: '2026-12-22' }
      const answer = getUsage.getMockImplementation()!
      getUsage.mockImplementation(async (query) => {
        const page = await answer(query)
        if (query?.statsOnly && !query.tokenName && page.stats.quota === count * 500_000) {
          page.stats.quota = reported * 500_000
        }
        return page
      })
      expect(await service.getOverview({ span })).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
      getUsage.mockImplementation(answer)
      expect(valueOf(await service.getOverview({ span })).totalAmount).toBe(5_001 + count)
    })
  })

  it('rejects a future end date before requesting chunks of site totals', async () => {
    const { service, getUsage, getDashboard } = setup()
    const span = { from: week.from, to: '9999-12-31' }
    expect(await service.getOverview({ span })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(getUsage).not.toHaveBeenCalled()
    expect(getDashboard).not.toHaveBeenCalled()
  })

  it('asks again in smaller pieces when the site totals come back cut short, and never reports a partial sum', async () => {
    const start = new Date(2026, 11, 20).getTime()
    const records = Array.from({ length: 5_300 }, (_, index) => record(index + 1, new Date(start + index * 10_000)))
    const { service, getDashboard } = setup({ records, dashboardRows: 1_000 })
    expect(valueOf(await service.getOverview({ span: week }))).toMatchObject({ totalAmount: 5_300, coveredFrom: null })
    expect(getDashboard.mock.calls.length).toBeGreaterThan(1)
    // 一小时里就有 360 笔，拆到底也收不全。
    const cut = setup({ records, dashboardRows: 100 })
    expect(await cut.service.getOverview({ span: week })).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR' } })
  })

  it('asks the other site by calendar day and keeps its dollar amounts as they are', async () => {
    const { service, getUsage } = setup({ site: 'solov-api', unit: 1, records: [record(1, new Date(2026, 11, 22, 9), {
      quota: .25, tokenName: 'xingmang-desktop-claude', details: { imageCount: 2, costs: { input: null, output: null, cacheRead: null, cacheCreation: null, total: .5, actual: .25 } },
    })] })
    const page = valueOf(await service.listRequests(firstPage))
    expect(page.requests[0]).toMatchObject({ amount: .25, sourceId: 'claude-code', imageCount: 2, billing: { kind: 'balance' } })
    expect(getUsage).toHaveBeenCalledTimes(1)
    expect(getUsage.mock.calls[0]?.[0]).toEqual({ startDate: week.from, endDate: week.to, timezone: expect.any(String), page: 1, pageSize: 100 })
  })

  it('throws the result away when the account changes while reading, and asks for no more pages', async () => {
    const { service, state, getUsage } = setup({ records: Array.from({ length: 900 }, (_, index) => record(index + 1, new Date(2026, 11, 22, 1, 0, index))) })
    const original = getUsage.getMockImplementation()!
    getUsage.mockImplementation(async (query) => {
      const page = await original(query)
      state.userId = 8
      state.revision = 2
      return page
    })
    expect(await service.listRequests(firstPage)).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(getUsage.mock.calls.length).toBeLessThanOrEqual(3)
  })

  it('never reuses one account\'s records for the next', async () => {
    const { service, state, adapter, getUsage } = setup({ records: [record(1, new Date(2026, 11, 22))] })
    await service.listRequests(firstPage)
    const events: unknown[] = []
    service.subscribe((event) => events.push(event))
    state.userId = 8
    state.revision = 2
    adapter.resetForAccountSwitch()
    const calls = getUsage.mock.calls.length
    await service.listRequests(firstPage)
    expect(getUsage.mock.calls.length).toBeGreaterThan(calls)
    expect(events).toEqual([{ type: 'account-scope-reset', sessionRevision: 2, lease: { siteId: 'xm', userId: 8, sessionRevision: 2 } }])
  })

  it('reports a failed read instead of an empty list and tries again next time', async () => {
    const { service, getUsage } = setup({ records: [record(1, new Date(2026, 11, 22))] })
    getUsage.mockRejectedValueOnce(new NewApiNetworkError('offline' as never))
    expect(await service.listRequests(firstPage)).toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR', retryable: true } })
    expect(valueOf(await service.listRequests(firstPage)).total).toBe(1)
  })

  it.each([
    [{ ...firstPage, span: { from: '2026-02-30', to: '2026-03-01' } }],
    [{ ...firstPage, span: { from: '2026-12-23', to: '2026-12-01' } }],
    [{ ...firstPage, page: 0 }],
    [{ ...firstPage, pageSize: 5_000 }],
    [{ ...firstPage, sourceId: 'constructor' }],
    [{ ...firstPage, search: 'x'.repeat(300) }],
    [{ ...firstPage, userId: 9 }],
    [null],
  ])('refuses input %#', async (input) => {
    const { service, getUsage } = setup()
    expect(await service.listRequests(input as never)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(getUsage).not.toHaveBeenCalled()
  })

  it('refuses the conversation view and signed-out reads', async () => {
    const { service, state } = setup()
    expect(await service.listConversations(firstPage)).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
    state.userId = 0
    expect(await service.getOverview({ span: week })).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })

  it('opens just one usage save dialog while loading or saving, and unlocks on cancellation', async () => {
    const { service, save } = setup({ records: [record(1, now)] })
    let finish!: (name: null) => void
    const dialog = new Promise<null>(resolve => { finish = resolve })
    save.mockReturnValueOnce(dialog)
    const start = () => service.exportRecords({ span: week })
    const first = start()
    const repeated = start()
    await vi.waitFor(() => expect(save).toHaveBeenCalled())
    const duringSave = start()
    const replies = await Promise.all([repeated, duringSave])
    finish(null)
    expect(valueOf(await first)).toEqual({ saved: false, reason: 'canceled' })
    expect(save).toHaveBeenCalledTimes(1)
    for (const reply of replies) expect(reply).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('正在导出') } })
    expect(valueOf(await start())).toMatchObject({ saved: true })
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('keeps an old save dialog from blocking or completing the next account export', async () => {
    const { service, save, state, adapter } = setup({ records: [record(1, now)] })
    let finish!: () => void
    const dialog = new Promise<void>(resolve => { finish = resolve })
    save.mockImplementationOnce(async (_document, canProceed) => {
      await dialog
      canProceed()
      return 'old.csv'
    })
    const first = service.exportRecords({ span: week })
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
    state.userId++
    state.revision++
    adapter.resetForAccountSwitch()
    expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ saved: true })
    finish()
    expect(await first).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
  })

  it('exports every filtered row and keeps names from turning into formulas', async () => {
    const { service, saved } = setup({ records: [
      record(1, new Date(2026, 11, 22, 9, 5, 7), { tokenName: '=HYPERLINK("http://x","y")' }),
      record(2, new Date(2026, 11, 22, 10), { type: 6, quota: 250_000 }),
    ] })
    expect(valueOf(await service.exportRecords({ span: week }))).toEqual({ saved: true, fileName: 'usage.csv', rowCount: 2 })
    const text = saved[0]!.content.toString('utf8')
    expect(saved[0]!.defaultName).toBe('用量明细 2026-12-17 至 2026-12-23')
    expect(text.startsWith('\uFEFF时间,')).toBe(true)
    expect(text).toContain('2026-12-22 09:05:07,API Key,"\'=HYPERLINK(""http://x"",""y"")"')
    expect(text).toContain(',退款,-0.5,')
  })

  it('says in the exported table that a failed request was not charged, in the words of the page', async () => {
    const { service, saved } = setup({ records: [record(1, new Date(2026, 11, 22), { type: 5, quota: 0 })] })
    expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ saved: true, rowCount: 1 })
    expect(saved[0]!.content.toString('utf8')).toContain(',未扣费,失败,0,')
  })

  it('never says in the exported table that a refund was not charged', async () => {
    const { service, saved } = setup({ records: [record(1, new Date(2026, 11, 22), { type: 6, quota: 250_000, details: { billingType: null } })] })
    expect(valueOf(await service.exportRecords({ span: week }))).toMatchObject({ saved: true, rowCount: 1 })
    expect(saved[0]!.content.toString('utf8')).toContain(',退款,退款,-0.5,')
  })

  it('writes nothing when the customer cancels or the account changed behind the save dialog', async () => {
    const { service, save, state, saved } = setup({ records: [record(1, new Date(2026, 11, 22))] })
    save.mockResolvedValueOnce(null)
    expect(valueOf(await service.exportRecords({ span: week }))).toEqual({ saved: false, reason: 'canceled' })
    save.mockImplementationOnce(async (_document, canProceed) => {
      state.revision = 2
      canProceed()
      return 'never.csv'
    })
    expect(await service.exportRecords({ span: week })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(saved).toEqual([])
  })
})
