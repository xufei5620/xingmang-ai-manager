import { isRecord } from '../input-guards'
import type { NewApiTopupOrderStatus } from '../new-api-client'
import { paymentFollowUpDelayMs, type PaymentWindowTerminalEvent } from '../payment-window'
import { storedPaymentLifetimeMs, type BillingPaymentStore, type PaymentOwner, type StoredPayment } from './billing-payment-store'
import { parseBilling, rejectBilling, type BillingLease, type createBillingScope } from './billing-scope'

type Stage = 'waiting' | 'confirming' | 'unconfirmed' | 'success' | 'failed' | 'expired'
export type PaymentDraft = Omit<StoredPayment, 'tradeNo' | 'createdAt' | 'expiresAt'>
interface Snapshot extends StoredPayment { stage: Stage; canReopen: boolean }
type PaymentEvent = { type: 'payment-changed'; sessionRevision: number; payment: Snapshot | null }

interface Tracked {
  owner: string
  payment: StoredPayment
  stage: Stage
  /** 回到同一单付款页的办法，只在内存里：里面有付款地址和表单，不落盘、不过界。 */
  reopen: ((lease: BillingLease) => Promise<unknown>) | null
  acknowledged: boolean
}

export interface BillingPaymentsOptions {
  scope: ReturnType<typeof createBillingScope>
  store: BillingPaymentStore
  /** 去账号后端问这一单的结果。付款页上显示什么都不算数。 */
  readStatus(tradeNo: string): Promise<NewApiTopupOrderStatus>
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

/** 跟着一笔付款走到底：关窗、断网、重启以后都先查这一单，永远不在这里另下一单。 */
export function createBillingPayments(options: BillingPaymentsOptions) {
  const { scope, store } = options
  const now = options.now ?? Date.now
  const listeners = new Set<(event: PaymentEvent) => void>()
  let tracked: Tracked | null = null
  /** 已经把盘上那份读进来的账号。 */
  let loadedOwner: string | null = null
  let loading: { owner: string; done: Promise<void> } | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  function snapshot({ payment, stage, reopen }: Tracked): Snapshot {
    const expired = payment.expiresAt !== null && Date.parse(payment.expiresAt) <= now()
    return { ...payment, stage, canReopen: reopen !== null && !settled(stage) && !expired }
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
  function stopTimer() {
    if (timer) clearTimeout(timer)
    timer = null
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
    if (tracked !== target || target.stage === stage || settled(target.stage)) return
    target.stage = stage
    if (settled(stage)) {
      stopTimer()
      target.reopen = null
      void updateStore(lease, payments => payments.filter(({ tradeNo }) => tradeNo !== target.payment.tradeNo))
    }
    emit()
    if (stage === 'success' && refreshes) options.onPaid(lease)
  }

  /** 问一次。站点没给出结果时返回 false。 */
  async function ask(target: Tracked, lease: BillingLease): Promise<boolean> {
    const status = await options.readStatus(target.payment.tradeNo)
    scope.check(lease)
    if (status !== 'success' && status !== 'failed' && status !== 'expired') return false
    move(target, status, lease)
    return true
  }
  function follow(target: Tracked) {
    stopTimer()
    const delay = paymentFollowUpDelayMs(now() - Date.parse(target.payment.createdAt))
    const lease = scope.current()
    if (!lease || ownerKey(lease) !== target.owner) return
    if (delay === null) return move(target, 'unconfirmed', lease)
    timer = setTimeout(() => {
      timer = null
      void ask(target, lease).catch(() => false).then(() => {
        // 断网、站点一时出错都接着问，绝不当成没付成。
        if (!disposed && tracked === target && target.stage === 'confirming') follow(target)
      })
    }, delay)
    timer.unref?.()
  }

  async function load(lease: BillingLease) {
    const owner = ownerKey(lease)
    let payments: StoredPayment[] = []
    try { payments = await store.read(lease) } catch (error) { options.onStoreError?.(error) }
    if (disposed || !scope.active(lease) || tracked?.owner === owner) return
    const fresh = payments.filter(({ createdAt }) => now() - Date.parse(createdAt) < storedPaymentLifetimeMs)
    if (fresh.length !== payments.length) void updateStore(lease, current => current.filter(({ tradeNo }) => fresh.some(item => item.tradeNo === tradeNo)))
    loadedOwner = owner
    const last = fresh.at(-1)
    if (!last) return
    const target: Tracked = { owner, payment: last, stage: 'confirming', reopen: null, acknowledged: false }
    tracked = target
    emit()
    void ask(target, lease).catch(() => false).then(answered => {
      if (!answered && !disposed && tracked === target && target.stage === 'confirming') follow(target)
    })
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

  function requireTracked(lease: BillingLease, input: unknown): Tracked {
    const tradeNo = parseBilling(() => {
      if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.tradeNo !== 'string') throw new Error('invalid')
      return input.tradeNo
    })
    if (!tracked || tracked.owner !== ownerKey(lease) || tracked.payment.tradeNo !== tradeNo) return rejectBilling('INVALID_INPUT')
    return tracked
  }

  return {
    /** 下单之前问一句：上一单没有结果、客户也没看过，就不再下新的。 */
    async assertCanStart(lease: BillingLease) {
      await ensureLoaded(lease)
      if (tracked && tracked.owner === ownerKey(lease) && !settled(tracked.stage) && !tracked.acknowledged) rejectBilling('BACKEND_GUARD_BLOCKED')
    },
    /** 订单已经在站点建好、付款窗口还没打开时调用：先记下来，中途断电也找得回这一单。 */
    async begin(lease: BillingLease, tradeNo: string, expiresAt: string | null, draft: PaymentDraft, reopen: (lease: BillingLease) => Promise<unknown>) {
      const payment: StoredPayment = { ...draft, tradeNo, expiresAt, createdAt: new Date(now()).toISOString() }
      await updateStore(lease, payments => [...payments.filter(item => item.tradeNo !== tradeNo), payment])
      scope.check(lease)
      stopTimer()
      loadedOwner = ownerKey(lease)
      tracked = { owner: loadedOwner, payment, stage: 'waiting', reopen, acknowledged: false }
      emit()
    },
    /** 付款窗口没能打开。订单已经在站点上，只能说还没确认，不能说失败。 */
    openFailed(lease: BillingLease, tradeNo: string) {
      if (tracked?.payment.tradeNo === tradeNo) move(tracked, 'unconfirmed', lease)
    },
    onTerminal(lease: BillingLease, { status, tradeNo, confirming }: PaymentWindowTerminalEvent) {
      if (!tradeNo || tracked?.payment.tradeNo !== tradeNo || tracked.owner !== ownerKey(lease)) return
      // 付款窗口报上来的成功，账单那边已经重读过余额。
      move(tracked, status === 'closed' ? confirming ? 'confirming' : 'unconfirmed' : status, lease, false)
    },
    onSessionChanged() {
      const lease = scope.current()
      if (lease && loadedOwner === ownerKey(lease)) return
      stopTimer()
      tracked = null
      loadedOwner = null
      emit()
    },
    onOnline() {
      const lease = scope.current()
      const target = tracked
      if (!lease || !target || target.owner !== ownerKey(lease) || !timer) return
      stopTimer()
      void ask(target, lease).catch(() => false).then(() => {
        if (!disposed && tracked === target && target.stage === 'confirming') follow(target)
      })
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
        if (tracked !== target || !target.reopen || !snapshot(target).canReopen) return rejectBilling('PAYMENT_WINDOW_REJECTED')
        try {
          await target.reopen(lease)
        } catch (error) {
          // 旧窗口已经收掉、新窗口没打开：这一单还在，接着写「未确认」。
          if (scope.active(lease)) move(target, 'unconfirmed', lease)
          throw error
        }
        scope.check(lease)
        move(target, 'waiting', lease)
        return snapshot(target)
      }),
      acknowledge: (input: unknown) => scope.run(async lease => {
        const target = requireTracked(lease, input)
        if (settled(target.stage)) {
          tracked = null
          emit()
        } else target.acknowledged = true
        return { acknowledged: true as const }
      }),
      subscribe(listener: (event: PaymentEvent) => void) {
        if (!disposed) listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    dispose() {
      disposed = true
      stopTimer()
      listeners.clear()
      tracked = null
    },
  }
}
