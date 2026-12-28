import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createUsageAdapter } from './adapters/usage'
import { createFakeConversations } from './automations/fake-conversations.test-support'
import { createAutomationService } from './automations/service'
import type { AutomationState } from './automations/store'
import { createUnattendedRateLimiter } from './automations/unattended-rate-limiter'
import { createBotsService } from './bots/bots-service'
import { createFakeClock } from './bots/bots.test-support'
import { resolveDeadline } from './mail/mail-dates'
import { createMailBench, leaseA, unwrap } from './mail/mail-service.test-support'
import { parseAccountProfile, parseAccountUsageRecord } from './new-api-client'
import { usageCalendarDate } from './usage-date-range'
import { formatReceivedAt, localDate, reportTitle } from '../xingmang/panels/pages/mail/mail-view'

const originalZone = process.env.TZ
const beijing = 'Asia/Shanghai'
const newYork = 'America/New_York'
const hour = 3_600_000

function restoreZone() {
  if (originalZone === undefined) delete process.env.TZ
  else process.env.TZ = originalZone
}

afterEach(restoreZone)
afterAll(restoreZone)

type Site = 'solov' | 'solov-api'

function usageFixture(site: Site, instants: string[]) {
  const clock = createFakeClock('2026-12-25T12:00:00Z')
  const records = instants.map((at, index) => {
    const record = parseAccountUsageRecord({ id: index + 1, type: 2, created_at: Date.parse(at) / 1000, quota: 500_000 })
    if (!record) throw new Error('Invalid usage fixture')
    return record
  }).reverse()
  const { service } = createUsageAdapter({
    client: {
      getActiveSiteId: () => site,
      getSessionRevision: () => 1,
      getSessionState: () => ({ authenticated: true, account: parseAccountProfile({ id: 1, username: 'demo' }) }),
      getBalance: async () => ({ quota: 0, usedQuota: 0, quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 7, displayAmount: 0 }),
      async getUsage({ page = 1, pageSize = 20, type, startTimestamp, endTimestamp, startDate, endDate, timezone } = {}) {
        const matches = records.filter((row) => {
          if (type !== undefined && type !== row.type) return false
          if (startDate && endDate && timezone) {
            const day = usageCalendarDate(new Date(row.createdAt), timezone)
            return startDate <= day && day <= endDate
          }
          const seconds = Date.parse(row.createdAt) / 1000
          return (startTimestamp ?? 0) <= seconds && seconds <= (endTimestamp ?? Infinity)
        })
        return {
          page, pageSize, total: matches.length, records: matches.slice((page - 1) * pageSize, page * pageSize),
          stats: { quota: matches.length * 500_000, rpm: null, tpm: null },
        }
      },
      getDashboard: async () => { throw new Error('Unexpected dashboard read') },
      listKeys: async () => { throw new Error('Unexpected key list') },
    },
    assertReady() {},
    save: async () => null,
    now: () => clock.now().getTime(),
  })
  async function overview(day: string) {
    const result = await service.getOverview({ span: { from: day, to: day } })
    if (!result.ok) throw new Error(result.error.code)
    return result.data
  }
  return { clock, overview }
}

async function changeUsageZone(site: Site) {
  const day = '2026-12-23'
  // 同一批记录，北京只算前两笔，纽约只算后两笔。只比总额会漏掉错日。
  const rows = ['2026-12-22T17:00:00Z', '2026-12-23T12:00:00Z', '2026-12-23T20:00:00Z']
  process.env.TZ = beijing
  const { clock, overview } = usageFixture(site, rows)
  const before = await overview(day)
  process.env.TZ = newYork
  const immediate = await overview(day)
  await clock.advance(31_000)
  const expired = await overview(day)
  const fresh = await usageFixture(site, rows).overview(day)
  return { before, immediate, expired, fresh }
}

describe.each(['solov', 'solov-api'] as const)('daily usage on %s', (site) => {
  let moved: Awaited<ReturnType<typeof changeUsageZone>>
  beforeAll(async () => { moved = await changeUsageZone(site) })

  it.each([
    { day: '2026-03-08', start: '2026-03-08T05:00Z', next: '2026-03-09T04:00Z', hours: [1, 0, 1] },
    { day: '2026-11-01', start: '2026-11-01T04:00Z', next: '2026-11-02T05:00Z', hours: [2, 0, 0] },
  ])('includes local midnight and the last second of $day exactly once', async ({ day, start, next, hours }) => {
    process.env.TZ = newYork
    const previousSecond = (iso: string) => new Date(Date.parse(iso) - 1000).toISOString()
    const afterMidnight = (elapsed: number) => new Date(Date.parse(start) + elapsed * hour).toISOString()
    const { overview } = usageFixture(site, [previousSecond(start), start, afterMidnight(1.5), afterMidnight(2.5), previousSecond(next), next])
    const { daily, hourly } = await overview(day)
    expect(daily).toEqual([{ day, amount: 4 }])
    expect(hourly?.[0]).toBe(1)
    expect(hourly?.[23]).toBe(1)
    expect(hourly?.slice(1, 4)).toEqual(hours)
  })

  it('reads the correct local dates on cold reads and after the scan expires', () => {
    const daily = [{ day: '2026-12-23', amount: 2 }]
    expect(moved.before).toMatchObject({ daily, earliestDay: '2026-12-23' })
    expect(moved.fresh).toMatchObject({ daily, earliestDay: '2026-12-22' })
    expect(moved.before.hourly?.[1]).toBe(1)
    expect(moved.fresh.hourly?.[15]).toBe(1)
    expect(moved.expired.daily).toEqual(daily)
    expect(moved.expired.hourly).toEqual(moved.fresh.hourly)
  })

  // X-32 只补测试。两份缓存分别按日期和账号复用，换时区后仍拿到原时区的结果。
  // 固定数据、请求和对照组都在普通检查里验证。修复后去掉对应的 .fails。
  it.fails('uses the new local day boundaries immediately after a time zone change', () => {
    expect(moved.immediate.daily).toEqual(moved.fresh.daily)
  })

  it.fails('updates the first selectable day when the time zone changes', () => {
    expect(moved.expired.earliestDay).toBe(moved.fresh.earliestDay)
  })
})

describe('usage after winding the clock back', () => {
  let amount: number
  beforeAll(async () => {
    process.env.TZ = beijing
    const rows = ['2026-12-23T00:00:00Z', '2026-12-23T01:30:00Z']
    const { clock, overview } = usageFixture('solov', rows)
    const day = '2026-12-23'
    clock.jump('2026-12-23T02:00:00Z')
    expect((await overview(day)).totalAmount).toBe(2)
    clock.jump('2026-12-23T01:00:00Z')
    await clock.advance(31_000)
    amount = (await overview(day)).totalAmount
    const fresh = usageFixture('solov', rows)
    fresh.clock.jump(clock.now().toISOString())
    expect((await fresh.overview(day)).totalAmount).toBe(1)
  })

  // X-32：回拨后缓存年龄为负，超过半分钟仍包括校正后当前时间以后的记录。
  it.fails('limits a fresh scan to the corrected time after the cache lifetime', () => {
    expect(amount).toBe(1)
  })
})

interface DailyCase {
  name: string
  zone: string
  time: string
  day: string
  first: string
  next: string
  change?: 'west' | 'rewind'
}

// 从到点前一小时开始走。春天没有 2:30，顺延到 3:30；秋天取第一次 1:30。
// 常规用例走到第二天的约定时间，既能抓到当天重复，也能抓到第二天漏跑。
const repeatedHour: DailyCase = { name: 'the repeated hour', zone: newYork, time: '01:30', day: '2026-11-01', first: '2026-11-01T05:30:00.000Z', next: '2026-11-02T06:30:00.000Z' }
const cases: DailyCase[] = [
  { name: 'midnight', zone: beijing, time: '00:00', day: '2027-01-01', first: '2026-12-31T16:00:00.000Z', next: '2027-01-01T16:00:00.000Z' },
  { name: 'the missing hour', zone: newYork, time: '02:30', day: '2026-03-08', first: '2026-03-08T07:30:00.000Z', next: '2026-03-09T06:30:00.000Z' },
  repeatedHour,
  { name: 'changing to New York', zone: beijing, time: '08:00', day: '2026-12-23', first: '2026-12-23T00:00:00.000Z', next: '2026-12-24T13:00:00.000Z', change: 'west' },
  { name: 'turning the clock back', zone: beijing, time: '08:00', day: '2026-12-23', first: '2026-12-23T00:00:00.000Z', next: '2026-12-24T00:00:00.000Z', change: 'rewind' },
]

type Clock = ReturnType<typeof createFakeClock>

function startClock({ zone, first }: DailyCase) {
  process.env.TZ = zone
  return createFakeClock(new Date(Date.parse(first) - hour).toISOString())
}

async function advanceToNext(clock: Clock, { change, first, next }: DailyCase) {
  if (change === 'west') process.env.TZ = newYork
  if (change === 'rewind') clock.jump(new Date(Date.parse(first) - hour).toISOString())
  await clock.advance(Date.parse(next) - clock.now().getTime())
}

async function observeAutomation(sample: DailyCase, resumeInRepeatedHour = false) {
  const clock = startClock(sample)
  const conversations = createFakeConversations()
  const errors: unknown[] = []
  let stored: AutomationState = { tasks: [], runs: [] }
  const service = createAutomationService({
    store: {
      read: async () => stored,
      async write(_owner, state) { stored = state },
      async refreshPrevious() {},
    },
    conversations: conversations.port,
    host: {
      notify() {}, chooseFolder: async () => null, resolveFolder: async () => null,
      readLaunchAtLogin: async () => false, async writeLaunchAtLogin() {},
    },
    limiter: createUnattendedRateLimiter({ setTimer: clock.setTimer }),
    now: clock.now, setTimer: clock.setTimer, startDelay: () => 0, onError: (error) => errors.push(error),
  })
  try {
    await service.switchAccount(leaseA)
    const { taskId } = unwrap(await service.createTask({ draft: {
      templateId: null, title: '每日汇总', content: '整理日报', schedule: { frequency: 'daily', time: sample.time },
      providerId: 'codex', folderId: null, notifyOnCompletion: false,
    } }))
    await clock.advance(hour - 1)
    expect(conversations.sent).toHaveLength(0)
    await clock.advance(1)
    expect(conversations.sent).toHaveLength(1)
    conversations.emit(conversations.sent[0].conversationId, { type: 'completed', text: '完成' })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(stored.runs[0].status).toBe('completed')
    if (resumeInRepeatedHour) {
      // 第一次 1:30 已经完成，40 分钟后是第二次 1:10。
      await clock.advance(40 * 60_000)
      unwrap(await service.setEnabled({ taskId, enabled: false }))
      unwrap(await service.setEnabled({ taskId, enabled: true }))
      await clock.advance(30 * 60_000)
    } else {
      await advanceToNext(clock, sample)
    }
    expect(errors).toEqual([])
    return {
      sends: conversations.sent.length,
      runs: stored.runs.map(({ scheduledFor, startedAt }) => [scheduledFor, startedAt]),
    }
  } finally {
    await service.dispose()
  }
}

async function observeNewsBot(sample: DailyCase, resumeInRepeatedHour = false) {
  const clock = startClock(sample)
  const reads: string[] = []
  const logs: string[] = []
  const service = createBotsService({
    store: { load: async () => ({ bots: [], unreadable: 0 }), async save() {}, async remove() {} },
    model: {
      listOptions: async () => [{ family: 'deepseek', displayName: 'DeepSeek', available: true, unavailableReason: null }],
      complete: async () => { throw new Error('Unexpected model call') },
    },
    currentAccount: () => ({ owner: { realmId: 'xm-account', userId: '1' }, lease: leaseA }),
    onAccountChanged: () => () => {},
    limiter: createUnattendedRateLimiter({ setTimer: clock.setTimer }),
    folders: { platform: 'linux', home: '/test', ownFolders: [] },
    findPlace: () => null, isElevated: () => false, chooseFolder: async () => null, findDocuments: () => null,
    async openPath() {}, async openExternal() {}, async printHtml() {}, startsWithComputer: () => true,
    web: {
      async collect() {
        reads.push(clock.now().toISOString())
        return []
      },
      readPage: async () => { throw new Error('Unexpected page read') },
    },
    now: clock.now, timers: { setTimer: clock.setTimer, startDelay: () => 0 },
    log: ({ message }) => logs.push(message),
  })
  try {
    await service.start()
    const { companionId } = unwrap(await service.addPreset({ kind: 'news' }))
    unwrap(await service.updateNewsSettings({ companionId, topics: ['天气'], addSite: 'example.com' }))
    unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: sample.time } }))
    await clock.advance(hour)
    expect(reads).toEqual([sample.first])
    expect(unwrap(await service.getCompanion({ companionId })).result).toMatchObject({ kind: 'news', date: sample.day })
    if (resumeInRepeatedHour) {
      await clock.advance(40 * 60_000)
      unwrap(await service.pause({ companionId }))
      unwrap(await service.resume({ companionId }))
      await clock.advance(30 * 60_000)
    } else {
      await advanceToNext(clock, sample)
    }
    expect(logs).toEqual([])
    const { currentRun, history } = unwrap(await service.getCompanion({ companionId }))
    return { reads, slots: [currentRun?.scheduledFor, ...history.map(({ scheduledFor }) => scheduledFor)] }
  } finally {
    await service.dispose()
  }
}

describe('daily schedules', () => {
  it.each(cases)('sends one automation request per local date across $name', async (sample) => {
    expect(await observeAutomation(sample)).toEqual({
      sends: 2, runs: [[sample.next, sample.next], [sample.first, sample.first]],
    })
  })

  it.each(cases)('collects news once per local date across $name', async (sample) => {
    expect(await observeNewsBot(sample)).toEqual({
      reads: [sample.first, sample.next], slots: [sample.next, sample.first],
    })
  })
})

async function observeMail(sample: DailyCase, retimeInRepeatedHour = false) {
  const clock = startClock(sample)
  let bench = await createMailBench({ now: clock.now() })
  // 同一天的汇报会合并，直接数模拟邮箱实际被读了几次。
  const reads = () => bench.servers.qq.commands.filter((line) => line.startsWith('EXAMINE')).length
  try {
    await bench.connect()
    const { settings } = unwrap(await bench.service.getState())
    unwrap(await bench.service.updateSettings({ expectedRevision: settings.revision, dailyTime: sample.time }))
    await bench.accept()
    const initial = reads()
    expect(unwrap(await bench.service.getState()).nextRunAt).toBe(sample.first)
    await bench.advance(hour)
    expect(reads()).toBe(initial + 1)
    expect(unwrap(await bench.service.getState()).reports[0]).toMatchObject({ date: sample.day, startedAt: sample.first })
    if (retimeInRepeatedHour) {
      await bench.advance(40 * 60_000)
      for (const dailyTime of ['02:00', '01:30']) {
        const { settings } = unwrap(await bench.service.getState())
        unwrap(await bench.service.updateSettings({ expectedRevision: settings.revision, dailyTime }))
      }
      await bench.advance(30 * 60_000)
    } else {
      if (sample.change === 'west') process.env.TZ = newYork
      if (sample.change === 'rewind') {
        // 回拨后从同一份存档重开，不能靠旧定时器一直没有响来躲过第二次到点。
        await bench.service.dispose()
        bench = await createMailBench({ now: clock.now(), disk: bench.disk, servers: bench.servers })
      }
      expect(unwrap(await bench.service.getState()).nextRunAt).toBe(sample.next)
      await bench.advance(Date.parse(sample.next) - bench.clock.getTime())
      expect(unwrap(await bench.service.getState()).reports[0]?.startedAt).toBe(sample.next)
    }
    expect(bench.errors).toEqual([])
    return reads() - initial
  } finally {
    await bench.service.dispose()
  }
}

describe('daily mail report', () => {
  it.each(cases)('checks the inbox once per local date across $name', async (sample) => {
    expect(await observeMail(sample)).toBe(2)
  })
})

describe('resuming during the second 01:10 in New York', () => {
  let automation: Awaited<ReturnType<typeof observeAutomation>>
  let mailReads: number
  let news: Awaited<ReturnType<typeof observeNewsBot>>
  beforeAll(async () => {
    automation = await observeAutomation(repeatedHour, true)
    news = await observeNewsBot(repeatedHour, true)
    mailReads = await observeMail(repeatedHour, true)
  })

  // X-32：第二次 1:10 恢复时，本地时间标记退到了已完成的 1:30 之前。
  it.fails('does not resend an automation completed at the first 01:30', () => {
    expect(automation).toEqual({ sends: 1, runs: [[repeatedHour.first, repeatedHour.first]] })
  })

  it.fails('does not read the news a second time for the same slot', () => {
    expect(news).toEqual({ reads: [repeatedHour.first], slots: [repeatedHour.first] })
  })

  it.fails('does not read the inbox again when restoring the original report time', () => {
    expect(mailReads).toBe(1)
  })
})

describe('today and yesterday in the panels', () => {
  // 这几份纯函数的类型引用了 TSX 图标。主进程的测试项目不编译 JSX，由 Vitest 加载原模块。
  type TimeLabel = (instant: string, now: Date) => string
  type BotLabel = (run: { startedAt: string; scheduledFor: null }, now: Date) => string
  let history: TimeLabel
  let automation: TimeLabel
  let bot: BotLabel
  beforeAll(async () => {
    history = (await vi.importActual<{ formatUpdatedAt: TimeLabel }>('../xingmang/panels/pages/history/history-list')).formatUpdatedAt
    automation = (await vi.importActual<{ describeMoment: TimeLabel }>('../xingmang/panels/pages/automations/automation-state')).describeMoment
    bot = (await vi.importActual<{ formatRunTime: BotLabel }>('../xingmang/panels/pages/bots/bot-state')).formatRunTime
  })

  function checkLabels(at: string, now: Date, day: '今天' | '昨天', time: string) {
    expect(history(at, now)).toBe(day)
    expect(automation(at, now)).toBe(`${day} ${time}`)
    expect(formatReceivedAt(at, now)).toBe(`${day} ${time}`)
    expect(reportTitle(localDate(new Date(at)), localDate(now))).toBe(day === '今天' ? '今日汇报' : '昨日汇报')
    expect(bot({ startedAt: at, scheduledFor: null }, now)).toBe(day === '今天' ? time : `昨天 ${time}`)
  }

  it('moves a two-hour-old conversation at midnight, on rollback and on switching zones', async () => {
    process.env.TZ = beijing
    const at = '2026-12-31T14:00:00Z'
    const clock = createFakeClock('2026-12-31T15:59:59.999Z')
    checkLabels(at, clock.now(), '今天', '22:00')
    await clock.advance(1)
    checkLabels(at, clock.now(), '昨天', '22:00')
    clock.jump('2026-12-31T15:30:00Z')
    checkLabels(at, clock.now(), '今天', '22:00')
    clock.jump('2026-12-31T16:00:00Z')
    process.env.TZ = newYork
    checkLabels(at, clock.now(), '今天', '9:00')
  })

  it('uses calendar dates even when yesterday started less than 24 hours ago', () => {
    process.env.TZ = newYork
    const at = '2026-03-08T05:15:00Z'
    checkLabels(at, new Date('2026-03-09T04:00:00Z'), '昨天', '0:15')
    expect(resolveDeadline('明天', new Date(at))).toBe('2026-03-09')
  })

  it('keeps both occurrences of 01:30 on a 25-hour day and rolls over at local midnight', () => {
    process.env.TZ = newYork
    const at = '2026-11-01T04:15:00Z'
    const night = new Date('2026-11-02T04:59:59Z')
    checkLabels(at, night, '今天', '0:15')
    expect(resolveDeadline('明天', new Date(at))).toBe('2026-11-02')
    for (const value of ['2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z']) {
      checkLabels(value, night, '今天', '1:30')
      checkLabels(value, new Date('2026-11-02T05:00:00Z'), '昨天', '1:30')
    }
  })
})
