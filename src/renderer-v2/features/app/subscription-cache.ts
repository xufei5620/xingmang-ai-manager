import type { AccountSubscriptionPlan, AccountSubscriptionSelf } from '../../../../electron/ipc-contract'

export interface AccountSubscriptionCacheSnapshot {
  scope: string | null
  self: AccountSubscriptionSelf | null
  failed?: boolean
  plans?: AccountSubscriptionPlan[]
  /** 套餐 id → 名字；订阅本身带了名字（历史账号）时不去读套餐列表。 */
  planNames: ReadonlyMap<number, string>
  /**
   * 这个账号上一次读成功的时间。null = 还没读到过（刚登录、刚换账号、正在读，或者读失败了）：
   * 这时不知道有没有订阅，界面不能当成「没有订阅」去说「余额是 $0」（F1）。
   */
  readAt: number | null
}

export interface AccountSubscriptionCache {
  getSnapshot(): AccountSubscriptionCacheSnapshot
  subscribe(listener: () => void): () => void
  /** 换站或换号立即清空上一个账号，不依赖余额请求先完成。 */
  setScope(scope: string | null): void
  /** 换了账号，或上次读过超过 maxAge 才真去读；其余时候什么都不做。 */
  refreshIfStale(scope: string | null): Promise<void>
  /** 刚买好订阅，废弃付款前的旧请求并立即重读。 */
  refreshNow(scope: string | null): Promise<void>
  readPage(scope: string, force: boolean): Promise<{ subscriptions: AccountSubscriptionSelf; plans: AccountSubscriptionPlan[] }>
  dispose(): void
}

// 余额是唯一定时拉服务端的地方（#519），订阅不另起定时器：只在余额读回来时顺带
// 看一眼，而且几分钟内读过就不再读。订阅是按天到期、按次扣费的东西，晚几分钟
// 看到不耽误事；多一条每分钟一次的请求却是实打实的服务端压力。
export const subscriptionCacheMaxAge = 5 * 60_000
/**
 * 这个账号还一次都没读到时，读失败后隔多久再试：30 秒起、每失败一次翻一倍、最多到 maxAge。
 * 没读到的这段时间界面只能先不说钱的事，干等满 5 分钟太久（F1）；读到过的照旧 5 分钟一次。
 */
export const subscriptionFirstReadRetry = 30_000

const empty: AccountSubscriptionCacheSnapshot = { scope: null, self: null, planNames: new Map(), readAt: null }

export function createAccountSubscriptionCache({ readSelf, readPlans, now = Date.now, maxAge = subscriptionCacheMaxAge, firstReadRetry = subscriptionFirstReadRetry }: {
  readSelf: () => Promise<AccountSubscriptionSelf>
  readPlans: () => Promise<AccountSubscriptionPlan[]>
  now?: () => number
  maxAge?: number
  firstReadRetry?: number
}): AccountSubscriptionCache {
  let snapshot = empty
  let disposed = false
  let inFlight: { scope: string; promise: Promise<void> } | null = null
  // A failed read counts as an attempt, so an outage does not turn every
  // balance refresh into a second request.
  let attemptedAt: number | null = null
  let generation = 0
  let planRead: Promise<AccountSubscriptionPlan[]> | null = null
  function plansForPage() {
    if (planRead) return planRead
    const current = readPlans().finally(() => { if (planRead === current) planRead = null })
    planRead = current
    return current
  }
  // Failures in a row before this account was ever read. Only these shorten
  // the wait: once a read has landed the old value stays on screen, so the
  // usual few-minute rhythm is fine.
  let firstReadFailures = 0
  const listeners = new Set<() => void>()

  function publish(next: AccountSubscriptionCacheSnapshot) {
    snapshot = next
    for (const listener of listeners) listener()
  }

  function setScope(scope: string | null) {
    if (!disposed && scope !== snapshot.scope) {
      generation++
      planRead = null
      inFlight = null
      attemptedAt = null
      firstReadFailures = 0
      publish({ ...empty, scope })
    }
  }

  function refreshIfStale(scope: string | null): Promise<void> {
    if (disposed) return Promise.resolve()
    setScope(scope)
    if (!scope) return Promise.resolve()
    if (inFlight?.scope === scope) return inFlight.promise
    const wait = firstReadFailures > 0 ? Math.min(maxAge, firstReadRetry * 2 ** (firstReadFailures - 1)) : maxAge
    if (attemptedAt !== null && now() - attemptedAt < wait) return Promise.resolve()
    attemptedAt = now()
    const turn = generation
    const flight = { scope, promise: Promise.resolve() }
    flight.promise = (async () => {
      try {
        const self = await readSelf()
        if (disposed || generation !== turn) return
        if (self.activeSubscriptions.some(item => item.status === 'active'
          && (!Number.isFinite(Date.parse(item.endsAt)) || (item.startedAt && !Number.isFinite(Date.parse(item.startedAt)))))) {
          throw new Error('订阅有效期暂时无法核对')
        }
        const needsNames = self.activeSubscriptions.some((subscription) => !subscription.groupName)
        const plans = needsNames || snapshot.plans ? await plansForPage().catch(() => undefined) : undefined
        if (!disposed && generation === turn) {
          firstReadFailures = 0
          const planNames = plans ? new Map(plans.map(plan => [plan.id, plan.title])) : snapshot.planNames
          publish({ scope, self, plans, planNames, readAt: now() })
        }
      } catch {
        if (!disposed && generation === turn) {
          if (snapshot.readAt === null) firstReadFailures++
          publish({ ...snapshot, failed: true })
        }
      } finally {
        if (inFlight === flight) inFlight = null
      }
    })()
    inFlight = flight
    return flight.promise
  }

  async function refreshNow(scope: string | null): Promise<void> {
    if (!scope || scope !== snapshot.scope) return
    // 购买前发出的响应不再发布。旧账号的回调也不能把缓存切回去。
    generation++
    inFlight = null
    planRead = null
    attemptedAt = null
    return refreshIfStale(scope)
  }

  async function readPage(scope: string, force: boolean) {
    if (disposed || snapshot.scope !== scope) throw new Error('账号已切换，请重新读取订阅')
    const request = force ? refreshNow(scope) : refreshIfStale(scope)
    const turn = generation
    await request
    if (disposed || turn !== generation || snapshot.failed || !snapshot.self) throw new Error('暂时无法读取订阅，请稍后重试')
    const plans = snapshot.plans ?? await plansForPage()
    if (disposed || turn !== generation) throw new Error('账号已切换，请重新读取订阅')
    if (!snapshot.plans) publish({ ...snapshot, plans, planNames: new Map(plans.map(plan => [plan.id, plan.title])) })
    return { subscriptions: snapshot.self, plans }
  }

  return {
    setScope,
    readPage,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refreshIfStale,
    refreshNow,
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}
