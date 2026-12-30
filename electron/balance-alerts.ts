import path from 'node:path'
import { resolveEmptyBalanceState, type EmptyBalanceRecord } from './empty-balance-alert'
import type { NewApiAccountUsageQuery, NewApiSubscriptionSelf } from './new-api-client'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from './safe-local-data'
import { createSpendSpikeWatch, pruneSpendSpikeRecord, type SpendBaseline, type SpendSpikeNotice } from './spend-spike'
import { resolveUsableSubscription } from './subscription-summary'
import { usageDateRange } from './usage-date-range'

/**
 * 跟着余额走的三条系统通知：余额跌破 5 美元、余额到了 $0（empty-balance-alert.ts）、一小时里花得远超平时
 * （spend-spike.ts）。
 *
 * 原先由界面每次读到余额时判断。缩到托盘久了界面会被关掉省内存（renderer-release.ts），那段时间
 * 恰恰最需要这几条提醒，所以整个挪进主进程：界面开着时它读余额走 account:get-balance，主进程在
 * 那里看到；界面关着时主进程自己按时读，也交到这里。只此一处判断，不会两边各提醒一次。
 */

export const lowBalanceDollars = 5

export interface BalanceAlertObservation {
  /**
   * 哪个站点的哪个账号：换了就从头记，上一个账号的余额不拿来比。也是落盘记录（余额用完、花费突增
   * 6 小时安静期）的键，只能由站点和用户编号拼成，软件重开后还得是同一个。
   */
  scope: string
  userId: number
  quota: number
  quotaPerUnit: number
  at: number
  /** 账号能按时段查用量：花费突增要读用量核账，查不了就不看。 */
  supportsUsage: boolean
  /**
   * 当前账号有能扣的订阅：先扣订阅，钱包少于 5 美元不算余额不足。null = 这个账号的订阅还没读到：
   * 两种余额提醒都要等读到了再说（只靠订阅的客户钱包本来就是 0）。
   */
  subscribed: boolean | null
}

export interface BalanceAlertsOptions {
  /** 1.0 缩到托盘也要跟着余额核对订阅，不依赖客户打开套餐页。 */
  subscription?: {
    read(): Promise<NewApiSubscriptionSelf>
    isCurrent(): boolean
    publish(self: NewApiSubscriptionSelf | null): void
  }
  /** 文案固定在通知层（platform/notifications.ts），这里只给事件编号和花费的两个整数。 */
  notify(kind: 'balance' | 'spend', eventKey: string, notice?: SpendSpikeNotice): void
  readBaseline(): Promise<SpendBaseline>
  readNotifiedAt(account: string): number | null | Promise<number | null>
  rememberNotifiedAt(account: string, at: number): void | Promise<void>
  /** 余额用完那条「同一次只说一次」的记录（empty-balance-alert.ts）；缺省时不发这一条。 */
  emptyRecord?: EmptyBalanceRecord
  /**
   * 客户正看着星芒（星芒有窗口在前台）：余额用完那条先不发，下次读到余额时再看。新注册的账号余额就是 $0，
   * 登录后新手引导、首页工具卡都已经在说「余额为零」，这时右下角再弹一条是重复的（第二轮回归第 4 条）。
   * 缺省 = 不等。
   */
  holdEmptyNotice?(): boolean
}

export interface BalanceAlerts {
  observe(observation: BalanceAlertObservation): Promise<void>
  observeSubscription(self: NewApiSubscriptionSelf): Promise<void>
}

export interface SpendBaselineSource {
  /** 历史账号（api 站）的用量只能按日期查，读不出一小时。 */
  dateOnly: boolean
  /** 和界面「用量账单」读的是同一条。 */
  getUsage(query: NewApiAccountUsageQuery): Promise<{ stats: { quota: number } }>
}

/**
 * 「花费突然变多」核账：最近一小时和最近七天各花了多少。只在余额一小时里掉了 5 美元以上时才读一次，
 * 不是又一处定时拉取。按日期查用量的账号读不出一小时，hourQuota 为 null，那边改用余额的差。
 */
export async function readSpendBaseline(source: SpendBaselineSource, now = new Date()): Promise<SpendBaseline> {
  if (source.dateOnly) {
    const week = await source.getUsage({ ...usageDateRange({}, now), page: 1, pageSize: 1 })
    return { hourQuota: null, weekQuota: week.stats.quota }
  }
  const endTimestamp = Math.floor(now.getTime() / 1000)
  // 只用合计：星芒账号只查合计那一个接口，不再陪着查一页明细。
  const [hour, week] = await Promise.all([
    source.getUsage({ type: 2, statsOnly: true, startTimestamp: endTimestamp - 3600, endTimestamp }),
    source.getUsage({ type: 2, statsOnly: true, startTimestamp: endTimestamp - 7 * 86400, endTimestamp }),
  ])
  return { hourQuota: hour.stats.quota, weekQuota: week.stats.quota }
}

/** 同一个账号上一次读到的余额在 5 美元以上、这一次跌到 5 美元以下，才算跌破。 */
export function crossedLowBalance(previous: number | null, current: number): boolean {
  return previous !== null && previous >= lowBalanceDollars && current < lowBalanceDollars
}

async function readAlertSubscription(source: NonNullable<BalanceAlertsOptions['subscription']>) {
  try {
    const self = await source.read()
    return self.billingDataIncomplete ? null : self
  } catch {
    // 余额已读到，订阅暂时读不到。下次刷新余额时再核，不能猜客户没有套餐。
    return null
  }
}

export function createBalanceAlerts(options: BalanceAlertsOptions): BalanceAlerts {
  let previous: { scope: string; dollars: number } | null = null
  let latest: BalanceAlertObservation | undefined
  let checking: Promise<NewApiSubscriptionSelf | null> | undefined
  const spend = createSpendSpikeWatch({
    readBaseline: options.readBaseline,
    notify: (eventKey, notice) => options.notify('spend', eventKey, notice),
    readNotifiedAt: options.readNotifiedAt,
    rememberNotifiedAt: options.rememberNotifiedAt,
  })
  function holdingEmptyNotice(): boolean {
    try { return options.holdEmptyNotice?.() === true } catch { return false }
  }
  // 钱包到了 0、又确定没有能扣的订阅：这一次用完还没说过就说一次。说了返回 true；先不说、等下次再看的
  // 也返回 true，这一次同样不另说「不足 $5」。
  async function observeEmptyBalance(observation: BalanceAlertObservation, dollars: number): Promise<boolean> {
    const record = options.emptyRecord
    if (!record) return false
    const state = resolveEmptyBalanceState(dollars, observation.subscribed)
    if (state === 'funded') {
      // 正余额到达时已经解除过提醒，这里只补钱包为零但套餐可用的情况。
      if (dollars <= 0) await record.release(observation.scope)
      return false
    }
    if (state === 'unknown') return false
    // 先看要不要等，再去占「说过了」：等的这一次不占，下次读到余额时还能说。
    if (holdingEmptyNotice()) return true
    if (!await record.claim(observation.scope, observation.at)) return true
    // 写盘期间可能又读到零余额，甚至刚买了套餐。只有记下的这次能弹，等最新核对结束再决定。
    if (checking) await checking
    if (latest?.scope === observation.scope && latest.quota <= 0) {
      if (latest.subscribed === false) options.notify('balance', `balance-empty:${observation.userId}:${observation.at}`)
      else if (latest.subscribed === null) await record.release(observation.scope)
    }
    return true
  }
  async function observeWallet(observation: BalanceAlertObservation, dollars: number, before: number | null) {
    const subscription = options.subscription
    if (subscription) {
      // 同时只问一次。查询期间余额有变，只替最后一份补查，避免把付款前的结果用到付款后。
      if (checking) await checking
      if (latest !== observation || !subscription.isCurrent()) return
      checking = readAlertSubscription(subscription)
      const self = await checking
      checking = undefined
      if (latest !== observation || !subscription.isCurrent()) return
      observation.subscribed = self === null ? null
        : resolveUsableSubscription(self, { now: Date.now(), quotaPerUnit: observation.quotaPerUnit }) !== null
      subscription.publish(self)
    }
    // 跌破时还没核清订阅，留住跌破前的余额，下次核清了再决定是否提醒。
    if (observation.subscribed !== null) previous = { scope: observation.scope, dollars }
    const emptied = await observeEmptyBalance(observation, dollars)
    if (latest === observation && !emptied && observation.subscribed === false && crossedLowBalance(before, dollars)) {
      options.notify('balance', `balance:${observation.userId}:${observation.at}`)
    }
  }
  return {
    async observeSubscription(self) {
      const source = options.subscription
      if (!source?.isCurrent() || self.billingDataIncomplete) return
      source.publish(self)
      // 主动查看或刚买好套餐时，旧钱包可能还没刷新。能用的套餐立刻解除旧提醒，
      // 没有套餐也不单凭旧余额叫客户去充值。
      if (!latest || !resolveUsableSubscription(self, { now: Date.now(), quotaPerUnit: latest.quotaPerUnit })) return
      latest = { ...latest, subscribed: true }
      previous = { scope: latest.scope, dollars: latest.quota / latest.quotaPerUnit }
      await options.emptyRecord?.release(latest.scope)
    },
    async observe(sample) {
      const observation = { ...sample, subscribed: options.subscription ? null : sample.subscribed }
      if (!(observation.quotaPerUnit > 0)) return
      const dollars = observation.quota / observation.quotaPerUnit
      const before = previous?.scope === observation.scope ? previous.dollars : null
      latest = observation
      if (dollars >= lowBalanceDollars || before === null) previous = { scope: observation.scope, dollars }
      // 钱包确实进过钱就结束上一次归零，不能在等套餐时被下一笔扣费盖掉。
      const rearm = dollars > 0 ? options.emptyRecord?.release(observation.scope) : undefined
      // 用量采样不等订阅请求，仍按余额到达的顺序核账。
      const wallet = observeWallet(observation, dollars, before)
      const usage = observation.supportsUsage && spend.observe({
        scope: observation.scope,
        // 6 小时安静期按站点加账号记：星芒账号和历史账号的用户编号会撞上，只记编号的话一边说过、
        // 另一边 6 小时里也不说了。升级前只按编号记的那条还在安静期里时照旧算数。
        account: observation.scope,
        legacyAccount: String(observation.userId),
        quota: observation.quota,
        quotaPerUnit: observation.quotaPerUnit,
        at: observation.at,
      })
      await Promise.all([rearm, wallet, usage])
    },
  }
}

const recordLabel = '花费突增提醒记录'
const recordMaximumBytes = 16 * 1024

/**
 * 每个账号上次「花费突然变多」提醒的时间，6 小时安静期按它算，软件重开也不再说一遍。
 * 第一次要用时才读盘，之后都用内存里那份；写盘排队、原子替换，写不进去只少记一次。
 */
export function createSpendSpikeRecordStore(directory: string, now: () => number = Date.now): Pick<BalanceAlertsOptions, 'readNotifiedAt' | 'rememberNotifiedAt'> {
  const filePath = path.join(directory, 'spend-spike-notified.json')
  let loaded: Promise<Record<string, number>> | null = null
  let writes: Promise<void> = Promise.resolve()
  const load = () => {
    loaded ??= readSafeUtf8File(filePath, recordLabel, recordMaximumBytes).then((content) => {
      if (content === null) return {}
      try { return pruneSpendSpikeRecord(JSON.parse(content), now()) } catch { return {} }
    }).catch(() => ({}))
    return loaded
  }
  return {
    async readNotifiedAt(account) {
      return (await load())[account] ?? null
    },
    async rememberNotifiedAt(account, at) {
      const record = pruneSpendSpikeRecord({ ...await load(), [account]: at }, at)
      loaded = Promise.resolve(record)
      const content = `${JSON.stringify(record)}\n`
      writes = writes.then(async () => {
        ensureSafeDataDirectory(directory, recordLabel)
        await writeAtomicSafeUtf8File(filePath, content, recordLabel)
      }).catch(() => undefined)
      await writes
    },
  }
}
