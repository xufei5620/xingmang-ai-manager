import { randomUUID } from 'node:crypto'
import { isRecord } from '../input-guards'
import type { PaymentOrderProgress } from '../new-api-client'
import { paymentFollowUpDelayMs, type PaymentWindowTerminalEvent } from '../payment-window'
import { storedMethodNameLength, storedPaymentLifetimeMs, storedPlanTitleLength, type BillingPaymentStore, type PaymentOwner, type StoredPayment } from './billing-payment-store'
import { parseBilling, rejectBilling, rejectChangedPayment, rejectReopen, rejectUnfinishedPayment, type BillingLease, type createBillingScope } from './billing-scope'

/** 站点已经收到钱、还没入账的，过了平常的跟单时限以后隔这么久问一次。 */
const creditingFollowUpMs = 5 * 60 * 1_000

/** 站点说钱已经收到，或者分不清收没收到。 */
function mayBePaid(stage: Stage): boolean {
  return stage === 'crediting' || stage === 'review'
}

/** 用余额买套餐没有订单号，自己编一个记着，只用来认这一次，不给客户看。 */
const balancePurchasePrefix = 'balance-'
function isBalancePurchase({ tradeNo }: Pick<StoredPayment, 'tradeNo'>): boolean {
  return tradeNo.startsWith(balancePurchasePrefix)
}

type Stage = 'waiting' | 'confirming' | 'crediting' | 'unconfirmed' | 'review' | 'success' | 'failed' | 'expired'
export type PaymentDraft = Omit<StoredPayment, 'tradeNo' | 'createdAt' | 'expiresAt' | 'acknowledged'>
interface Snapshot extends Omit<StoredPayment, 'latestSubscriptionId'> { stage: Stage; canReopen: boolean }
type PaymentEvent = { type: 'payment-changed'; sessionRevision: number; payment: Snapshot | null }

interface Tracked {
  owner: string
  payment: StoredPayment
  stage: Stage
  /** 回到同一单付款页的办法，只在内存里：里面有付款地址和表单，不落盘、不过界。 */
  reopen: ((lease: BillingLease) => Promise<unknown>) | null
  timer: ReturnType<typeof setTimeout> | null
}

export interface BillingPaymentsOptions {
  scope: ReturnType<typeof createBillingScope>
  store: BillingPaymentStore
  /** 去账号后端问这一单的结果。付款页上显示什么都不算数。 */
  readStatus(tradeNo: string): Promise<PaymentOrderProgress>
  /** 用余额买套餐没收到结果的，看套餐开通了没有。只有真看到开通了才回 true。 */
  hasBalancePurchase(lease: BillingLease, payment: StoredPayment): Promise<boolean>
  /** 到账以后重读余额和订阅。 */
  onPaid(lease: BillingLease): void
  onStoreError?(error: unknown): void
  now?(): number
}

function ownerKey({ siteId, userId }: PaymentOwner): string {
  return `${siteId}:${userId}`
}
function settled(stage: Stage): boolean {
  return stage === 'success' || stage === 'failed' || stage === 'expired'
}

/** 钱已经收到、或者分不清收没收到的，不能再打开付款页。 */
function payable(stage: Stage): boolean {
  return stage === 'waiting' || stage === 'confirming' || stage === 'unconfirmed'
}

/** 跟着一笔付款走到底：关窗、断网、重启以后都先查这一单，永远不在这里另下一单。 */
export function createBillingPayments(options: BillingPaymentsOptions) {
  const { scope, store } = options
  const now = options.now ?? Date.now
  const listeners = new Set<(event: PaymentEvent) => void>()
  let tracked: Tracked | null = null
  /** 即使客户在核价期间又收起了到账提示，之前点的那次付款也要作废。只记当前单，不算后台的旧单。 */
  let paidRevision = 0
  /** 客户看过以后又另下了一单，前面那几单还没有结果的，不显示，但照样查到底。 */
  const background = new Set<Tracked>()
  /** 已经把盘上那份读进来的账号。 */
  let loadedOwner: string | null = null
  let loading: { owner: string; done: Promise<void> } | null = null
  let disposed = false
  /** 正在用余额买、还没回话的账号。途中同一个人又登录一遍，也不能再买一次。 */
  const spending = new Set<string>()

  function snapshot({ payment, stage, reopen }: Tracked): Snapshot {
    const expired = payment.expiresAt !== null && Date.parse(payment.expiresAt) <= now()
    const { latestSubscriptionId: _internal, ...shown } = payment
    return { ...shown, stage, canReopen: reopen !== null && payable(stage) && !expired }
  }
  function emit() {
    const lease = scope.current()
    const event: PaymentEvent = {
      type: 'payment-changed', sessionRevision: scope.revision(),
      payment: tracked && lease && tracked.owner === ownerKey(lease) ? snapshot(tracked) : null,
    }
    for (const listener of [...listeners]) {
      try { listener(structuredClone(event)) } catch { /* 观察者不能改变已经记下的结果。 */ }
    }
  }
  function stopTimer(target: Tracked) {
    if (target.timer) clearTimeout(target.timer)
    target.timer = null
  }
  function stopAll() {
    if (tracked) stopTimer(tracked)
    for (const target of background) stopTimer(target)
    tracked = null
    background.clear()
  }
  function live(target: Tracked): boolean {
    return !disposed && (tracked === target || background.has(target))
  }
  let storeTail: Promise<void> = Promise.resolve()
  /** 读出来改完再写回去，前后两次不能交错。 */
  function updateStore(owner: PaymentOwner, change: (payments: StoredPayment[]) => StoredPayment[]): Promise<void> {
    storeTail = storeTail.then(async () => store.write(owner, change(await store.read(owner)))).catch((error: unknown) => {
      // 记不下来只是重启后不能自动去问，不能因此拦住客户付款。
      options.onStoreError?.(error)
    })
    return storeTail
  }
  function move(target: Tracked, stage: Stage, lease: BillingLease, refreshes = true) {
    if (!live(target) || target.stage === stage || settled(target.stage)) return
    if (mayBePaid(stage) || stage === 'success') {
      if (tracked === target) paidRevision += 1
      // 之前的确认只算当时看到的状态。已到账的马上要从盘上移除，只更新给客户看的那份。
      if (stage === 'success') target.payment = { ...target.payment, acknowledged: false }
      else setAcknowledged(target, lease, false)
    } else if (mayBePaid(target.stage) && !settled(stage)) return // 说过钱可能已收到的，不往回改口。
    target.stage = stage
    if (settled(stage) || stage === 'review') stopTimer(target)
    if (settled(stage)) {
      target.reopen = null
      background.delete(target)
      void updateStore(lease, payments => payments.filter(({ tradeNo }) => tradeNo !== target.payment.tradeNo))
    }
    if (tracked === target) emit()
    if (stage === 'success' && refreshes) options.onPaid(lease)
  }

  function setAcknowledged(target: Tracked, lease: BillingLease, acknowledged: boolean) {
    if (target.payment.acknowledged === acknowledged) return
    target.payment = { ...target.payment, acknowledged }
    void updateStore(lease, payments => payments.map(item => item.tradeNo === target.payment.tradeNo ? { ...item, acknowledged } : item))
  }

  /** 问一次。站点没给出结果时返回 false。 */
  async function ask(target: Tracked, lease: BillingLease): Promise<boolean> {
    if (isBalancePurchase(target.payment)) {
      const opened = await options.hasBalancePurchase(lease, target.payment)
      scope.check(lease)
      // 没看到开通不等于没扣钱，一直留在「待核对」。
      if (opened) move(target, 'success', lease)
      return true
    }
    const status = await options.readStatus(target.payment.tradeNo)
    scope.check(lease)
    if (status === 'processing') {
      move(target, 'crediting', lease)
      // 付款窗口自己跟的那一轮有时限，重新查、继续支付时才发现的更没有人在跟，这里接着问。
      if (live(target) && !target.timer) follow(target)
      return false
    }
    if (status === 'review') {
      move(target, 'review', lease)
      return true
    }
    if (status !== 'success' && status !== 'failed' && status !== 'expired') return false
    move(target, status, lease)
    return true
  }
  function following({ stage }: Tracked): boolean {
    return stage === 'confirming' || stage === 'crediting'
  }
  /** 问一次，没有结果就接着跟。 */
  function askThenFollow(target: Tracked, lease: BillingLease) {
    void ask(target, lease).catch(() => false).then(() => {
      // 断网、站点一时出错都接着问，绝不当成没付成。
      if (live(target) && following(target)) follow(target)
    })
  }
  function follow(target: Tracked) {
    stopTimer(target)
    // 站点说过钱已收到的，等多久都不改口说「未确认」，过了平常的时限就隔久一点接着问。
    const delay = paymentFollowUpDelayMs(now() - Date.parse(target.payment.createdAt)) ?? (target.stage === 'crediting' ? creditingFollowUpMs : null)
    const lease = scope.current()
    if (!lease || ownerKey(lease) !== target.owner) return
    if (delay === null) return move(target, 'unconfirmed', lease)
    target.timer = setTimeout(() => {
      target.timer = null
      askThenFollow(target, lease)
    }, delay)
    target.timer.unref?.()
  }

  async function load(lease: BillingLease) {
    const owner = ownerKey(lease)
    let payments: StoredPayment[] = []
    try { payments = await store.read(lease) } catch (error) { options.onStoreError?.(error) }
    if (disposed || !scope.active(lease) || tracked?.owner === owner) return
    const fresh = payments.filter(({ createdAt }) => now() - Date.parse(createdAt) < storedPaymentLifetimeMs)
    if (fresh.length !== payments.length) void updateStore(lease, current => current.filter(({ tradeNo }) => fresh.some(item => item.tradeNo === tradeNo)))
    loadedOwner = owner
    const targets = fresh.map((payment): Tracked => ({ owner, payment, stage: isBalancePurchase(payment) ? 'review' : 'confirming', reopen: null, timer: null }))
    const last = targets.pop()
    if (!last) return
    tracked = last
    for (const target of targets) background.add(target)
    emit()
    for (const target of [last, ...targets]) askThenFollow(target, lease)
  }
  async function ensureLoaded(lease: BillingLease) {
    const owner = ownerKey(lease)
    if (loadedOwner === owner) return
    if (loading?.owner !== owner) {
      const entry = { owner, done: load(lease) }
      loading = entry
      void entry.done.finally(() => { if (loading === entry) loading = null })
    }
    await loading.done
    scope.check(lease)
  }

  /** 换成跟新的这一单，前一单还没有结果的转到后面接着查。 */
  function replaceTracked(next: Tracked) {
    const previous = tracked
    tracked = next
    if (previous?.owner === next.owner && !settled(previous.stage) && previous.payment.tradeNo !== next.payment.tradeNo) {
      background.add(previous)
      // 窗口关了、新窗口又开了，前一单的结果只能在这里等。
      if (previous.stage === 'waiting') previous.stage = 'confirming'
      if (following(previous) && !previous.timer) follow(previous)
    }
    emit()
  }

  /** 这次余额购买有了说法，不用再摆着。途中换过登录的，重读盘上那份时可能已经摆出来了。 */
  function dropBalancePurchases(owner: string, matches: (payment: StoredPayment) => boolean) {
    for (const target of background) {
      if (target.owner !== owner || !isBalancePurchase(target.payment) || !matches(target.payment)) continue
      stopTimer(target)
      background.delete(target)
    }
    if (tracked?.owner !== owner || !isBalancePurchase(tracked.payment) || !matches(tracked.payment)) return
    stopTimer(tracked)
    tracked = null
    emit()
  }

  function requireTracked(lease: BillingLease, input: unknown): Tracked {
    const tradeNo = parseBilling(() => {
      if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.tradeNo !== 'string') throw new Error('invalid')
      return input.tradeNo
    })
    if (!tracked || tracked.owner !== ownerKey(lease) || tracked.payment.tradeNo !== tradeNo) return rejectBilling('INVALID_INPUT')
    return tracked
  }

  return {
    /** 先拦住没确认的旧单。充值还要核价、查规则，发出建单请求前用返回的函数同步再核对一次。 */
    async assertCanStart(lease: BillingLease) {
      const owner = ownerKey(lease)
      const revision = paidRevision
      const arrived = tracked?.owner === owner && tracked.stage === 'success'
      await ensureLoaded(lease)
      function checkPrevious() {
        if (spending.has(owner)) rejectUnfinishedPayment()
        if (tracked?.owner === owner && !settled(tracked.stage) && !tracked.payment.acknowledged) rejectUnfinishedPayment()
      }
      checkPrevious()
      return () => {
        scope.check(lease)
        if (arrived || paidRevision !== revision) rejectChangedPayment()
        checkPrevious()
      }
    },
    /** 订单已经在站点建好、付款窗口还没打开时调用：先记下来，中途断电也找得回这一单。 */
    async begin(lease: BillingLease, tradeNo: string, expiresAt: string | null, draft: PaymentDraft, reopen: (lease: BillingLease) => Promise<unknown>) {
      const payment: StoredPayment = {
        ...draft,
        // 太长的写得进去、读不回来，重启以后就找不到这一单了。
        methodName: draft.methodName.slice(0, storedMethodNameLength), planTitle: draft.planTitle?.slice(0, storedPlanTitleLength) || null,
        acknowledged: false, tradeNo, expiresAt, createdAt: new Date(now()).toISOString(),
      }
      await updateStore(lease, payments => [...payments.filter(item => item.tradeNo !== tradeNo), payment])
      scope.check(lease)
      loadedOwner = ownerKey(lease)
      replaceTracked({ owner: loadedOwner, payment, stage: 'waiting', reopen, timer: null })
    },
    /**
     * 用余额买套餐：点了就扣，没有订单可查。先记下来再发，没收到结果的（断网、超时、中途退出）
     * 留着，下一次付款之前要客户先看过。站点明确拒绝的不留。
     */
    async spendBalance<T>(lease: BillingLease, draft: Omit<PaymentDraft, 'methodType' | 'methodName'>, purchase: () => Promise<T>, isRefused: (error: unknown) => boolean): Promise<T> {
      const payment: StoredPayment = {
        ...draft, methodType: 'balance', methodName: '余额', planTitle: draft.planTitle?.slice(0, storedPlanTitleLength) || null,
        acknowledged: false, tradeNo: `${balancePurchasePrefix}${randomUUID()}`, expiresAt: null, createdAt: new Date(now()).toISOString(),
      }
      const owner = ownerKey(lease)
      const forget = () => updateStore(lease, payments => payments.filter(({ tradeNo }) => tradeNo !== payment.tradeNo))
      await updateStore(lease, payments => [...payments, payment])
      if (!scope.active(lease)) {
        await forget()
        scope.check(lease)
      }
      spending.add(owner)
      try {
        const result = await purchase()
        // 这次买成了，之前没收到结果的那几次客户也都看过了，不用再问。
        await updateStore(lease, payments => payments.filter(item => !isBalancePurchase(item)))
        dropBalancePurchases(owner, () => true)
        return result
      } catch (error) {
        // 途中又登录过一遍的，只要还是这个人就照样摆出来；换成别人的只留在盘上。
        const latest = scope.current()
        if (isRefused(error)) {
          await forget()
          dropBalancePurchases(owner, ({ tradeNo }) => tradeNo === payment.tradeNo)
        } else if (!disposed && latest && ownerKey(latest) === owner) {
          // 正在读盘的先读完，读到的那份里可能已经有这一次。
          await ensureLoaded(latest).catch(() => undefined)
          const known = [tracked, ...background].some((target) => target?.payment.tradeNo === payment.tradeNo)
          const current = scope.current()
          if (!known && !disposed && current && ownerKey(current) === owner) {
            const target: Tracked = { owner, payment, stage: 'review', reopen: null, timer: null }
            replaceTracked(target)
            askThenFollow(target, current)
          }
        }
        throw error
      } finally {
        spending.delete(owner)
      }
    },
    /** 付款窗口没能打开。订单已经在站点上，只能说还没确认，不能说失败。 */
    openFailed(lease: BillingLease, tradeNo: string) {
      if (tracked?.payment.tradeNo === tradeNo) move(tracked, 'unconfirmed', lease)
    },
    onTerminal(lease: BillingLease, { status, tradeNo, confirming }: PaymentWindowTerminalEvent) {
      if (!tradeNo || tracked?.payment.tradeNo !== tradeNo || tracked.owner !== ownerKey(lease)) return
      if (lease.siteId === 'api' && (status === 'failed' || status === 'unconfirmed')) {
        // 付款窗口分不出「没付成」「付了、入账出错」和「付了、还在入账」，自己再问一次才算数。
        move(tracked, 'confirming', lease)
        if (following(tracked)) askThenFollow(tracked, lease)
        return
      }
      // 付款窗口报上来的成功，账单那边已经重读过余额。
      move(tracked, status === 'closed' ? confirming ? 'confirming' : 'unconfirmed' : status, lease, false)
      // 付款窗口不分「还没付」和「付了、还在入账」，历史账号的关窗时自己问一次。
      if (confirming && lease.siteId === 'api') askThenFollow(tracked, lease)
    },
    onSessionChanged() {
      const lease = scope.current()
      if (lease && loadedOwner === ownerKey(lease)) return
      stopAll()
      loadedOwner = null
      emit()
    },
    onOnline() {
      const lease = scope.current()
      if (!lease) return
      // 已经不再定时问的也问一次：可能就是断网那会儿错过了结果。
      for (const target of [...(tracked ? [tracked] : []), ...background]) {
        if (target.owner !== ownerKey(lease) || target.stage === 'waiting' || settled(target.stage)) continue
        stopTimer(target)
        askThenFollow(target, lease)
      }
    },
    service: {
      getCurrent: () => scope.run(async lease => {
        await ensureLoaded(lease)
        return tracked && tracked.owner === ownerKey(lease) ? snapshot(tracked) : null
      }, true),
      check: (input: unknown) => scope.run(async lease => {
        const target = requireTracked(lease, input)
        if (!settled(target.stage)) await ask(target, lease)
        return snapshot(target)
      }, true),
      reopen: (input: unknown) => scope.run(async lease => {
        const target = requireTracked(lease, input)
        if (settled(target.stage)) return snapshot(target)
        if (await ask(target, lease)) return snapshot(target)
        if (!payable(target.stage)) return snapshot(target)
        if (tracked !== target || !target.reopen || !snapshot(target).canReopen) return rejectReopen()
        try {
          await target.reopen(lease)
        } catch (error) {
          // 旧窗口已经收掉、新窗口没打开：这一单还在，接着写「未确认」。
          if (scope.active(lease)) move(target, 'unconfirmed', lease)
          throw error
        }
        scope.check(lease)
        // 又打开付款页了，客户看过的是上一次；这一次没有结果之前不能再下新的。
        setAcknowledged(target, lease, false)
        move(target, 'waiting', lease)
        return snapshot(target)
      }),
      acknowledge: (input: unknown) => scope.run(async lease => {
        const target = requireTracked(lease, input)
        if (settled(target.stage)) {
          tracked = null
          emit()
        } else {
          setAcknowledged(target, lease, true)
          emit()
        }
        return { acknowledged: true as const }
      }),
      subscribe(listener: (event: PaymentEvent) => void) {
        if (!disposed) listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    dispose() {
      disposed = true
      stopAll()
      listeners.clear()
    },
  }
}
