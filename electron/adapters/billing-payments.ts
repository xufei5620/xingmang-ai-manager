import { randomUUID } from 'node:crypto'
import { isRecord } from '../input-guards'
import type { PaymentOrderProgress } from '../new-api-client'
import { paymentFollowUpDelayMs, type PaymentWindowTerminalEvent } from '../payment-window'
import type { PaymentSnapshot, PaymentStage as Stage } from '../ui-bridge/core/payment-contract'
import { storedMethodNameLength, storedPaymentLifetimeMs, storedPlanTitleLength, type BillingPaymentStore, type PaymentOwner, type StoredPayment } from './billing-payment-store'
import { parseBilling, rejectBilling, rejectChangedPayment, rejectPaymentRead, rejectReopen, rejectUnconfirmedPrice, rejectUnfinishedPayment, rejectUnknownPayment, rejectUnreviewedHistory, type BillingLease, type createBillingScope } from './billing-scope'

/** 站点已经收到钱、还没入账的，过了平常的跟单时限以后隔这么久问一次。 */
const creditingFollowUpMs = 5 * 60 * 1_000

/** 站点说钱已经收到，或者分不清收没收到。 */
function mayBePaid(stage: Stage): stage is 'crediting' | 'review' {
  return stage === 'crediting' || stage === 'review'
}

/** 用余额买套餐没有订单号，自己编一个记着，只用来认这一次，不给客户看。 */
const balancePurchasePrefix = 'balance-'
function isBalancePurchase({ tradeNo }: Pick<StoredPayment, 'tradeNo'>): boolean {
  return tradeNo.startsWith(balancePurchasePrefix)
}

type PaymentDetails = Omit<StoredPayment, 'confirmation' | 'receipt'>
export type PaymentDraft = Omit<PaymentDetails, 'tradeNo' | 'createdAt' | 'expiresAt' | 'acknowledged'>
type PaymentEvent = { type: 'payment-changed'; sessionRevision: number; payment: PaymentSnapshot | null }

export interface PaymentAttempt {
  check(): void
  changed(): boolean
}

interface Tracked {
  owner: string
  payment: PaymentDetails
  stage: Stage
  statusRevision: number
  confirmation?: PaymentSnapshot['confirmation']
  /** 收窗前后的查单可能重叠，不能用先到的过期结果盖住后到的收款。 */
  checks?: number
  expiryPending?: boolean
  /** 回到同一单付款页的办法，只在内存里：里面有付款地址和表单，不落盘、不过界。 */
  reopen: ((lease: BillingLease) => Promise<unknown>) | null
  reopening?: { revision: number; result: Promise<PaymentSnapshot> }
  timer: ReturnType<typeof setTimeout> | null
}

export interface BillingPaymentsOptions {
  scope: ReturnType<typeof createBillingScope>
  store: BillingPaymentStore
  /** 去账号后端问这一单的结果。付款页上显示什么都不算数。 */
  readStatus(tradeNo: string): Promise<PaymentOrderProgress>
  cancelWindow(lease: BillingLease, tradeNo: string): void
  hasPendingQrCheck(tradeNo: string): boolean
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
  // 新单已经建好，上一单却刚有收款结果。先让客户看完上一单，再展示这一单，绝不自动开窗。
  let held: Tracked | null = null
  let statusRevision = 0
  /** 即使客户在核价期间又收起了到账提示，之前点的那次付款也要作废。 */
  let paidRevision = 0
  /** 前几单继续查。未读收款按顺序展示，绝不被更新的订单盖住。 */
  const background = new Set<Tracked>()
  /** 已经把盘上那份读进来的账号。 */
  let loadedOwner: string | null = null
  let historyReview: string | undefined
  let loading: { owner: string; done: Promise<void> } | null = null
  let disposed = false
  /** 正在用余额买、还没回话的账号。途中同一个人又登录一遍，也不能再买一次。 */
  const spending = new Set<string>()

  function checkingExpiry(target: Tracked) {
    return !!target.expiryPending && (!!target.checks || options.hasPendingQrCheck(target.payment.tradeNo))
  }
  function canReopen(target: Tracked): boolean {
    const { payment, stage, reopen } = target
    return reopen !== null && payable(stage) && !checkingExpiry(target)
      && (payment.expiresAt === null || Date.parse(payment.expiresAt) > now())
  }
  function resumable(target: Tracked): boolean {
    return target.payment.acknowledged && target.stage !== 'waiting' && canReopen(target)
  }
  function canSwitchQuote(current: Tracked): boolean {
    return !held && current.payment.acknowledged && !current.reopening && !checkingExpiry(current) && payable(current.stage) && current.stage !== 'waiting'
  }
  function snapshot(target: Tracked): PaymentSnapshot {
    const { payment, stage, statusRevision, confirmation } = target
    const { latestSubscriptionId: _internal, ...shown } = payment
    const others = target === tracked && canSwitchQuote(target)
      ? [...background].filter(item => item.owner === target.owner && resumable(item)).map(item => item.payment.tradeNo)
      : []
    return {
      ...shown, stage, statusRevision, ...(confirmation && { confirmation }), canReopen: canReopen(target),
      ...(others.length > 0 && { otherConfirmableTradeNos: others }),
    }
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
    if (held) stopTimer(held)
    for (const target of background) stopTimer(target)
    tracked = null
    held = null
    background.clear()
  }
  function live(target: Tracked): boolean {
    return !disposed && (tracked === target || held === target || background.has(target))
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

  function unread(target: Tracked) {
    return !target.payment.acknowledged && (target.stage === 'success' || mayBePaid(target.stage))
  }

  function record(target: Tracked): StoredPayment {
    const { payment, stage, confirmation } = target
    if (stage === 'success' || mayBePaid(stage)) return { ...payment, receipt: stage }
    return confirmation ? { ...payment, confirmation } : { ...payment }
  }

  /** 两笔放在一起写。上一笔已经到账时原跟单记录可能已删，仍要留住那条未读回执。 */
  function saveConfirmation(lease: BillingLease, next: Tracked, previous: Tracked | null) {
    const pending = previous ? [record(previous), record(next)] : [record(next)]
    return updateStore(lease, payments => [
      ...payments.filter(item => !pending.some(saved => saved.tradeNo === item.tradeNo)), ...pending,
    ])
  }

  function presentReceipt(target: Tracked, lease: BillingLease) {
    paidRevision += 1
    if (tracked === target || (tracked && unread(tracked))) return
    const current = tracked
    if (current && !settled(current.stage)) {
      // 前一笔已收款，不能还把新单的付款页留在最上面。恢复时只能让客户自己再打开。
      if (current.stage === 'waiting' || current.reopening) {
        delete current.reopening
        options.cancelWindow(lease, current.payment.tradeNo)
        if (current.stage === 'waiting') current.stage = 'confirming'
      }
      if (!held && payable(current.stage)) {
        held = current
        if (current.confirmation) setAcknowledged(current, lease, false)
      } else background.add(current)
    }
    background.delete(target)
    if (held === target) held = null
    tracked = target
  }

  function move(target: Tracked, stage: Stage, lease: BillingLease, refreshes = true) {
    if (!live(target) || target.stage === stage || settled(target.stage)) return
    if (stage === 'expired' && (target.checks || options.hasPendingQrCheck(target.payment.tradeNo))) {
      target.expiryPending = true
      return
    }
    const hadConfirmation = !!target.confirmation
    const removedFromList = !!target.reopen && background.has(target) && (stage === 'expired' || stage === 'failed')
    const received = mayBePaid(stage) || stage === 'success'
    if (received) {
      delete target.expiryPending
      presentReceipt(target, lease)
      // 收起「正在确认」不代表看过后来才到的成功回执。
      target.payment = { ...target.payment, acknowledged: false }
    } else if (mayBePaid(target.stage)) return // 说过钱可能已收到的，不往回改口。
    target.stage = stage
    target.statusRevision = ++statusRevision
    if (stage !== 'unconfirmed') delete target.confirmation
    if (settled(stage) || stage === 'review' || stage === 'waiting') stopTimer(target)
    if (settled(stage)) {
      target.reopen = null
      if (stage !== 'success') background.delete(target)
    }
    if (tracked === target && held && received) {
      void saveConfirmation(lease, held, target)
    } else if (settled(stage) && (stage !== 'success' || isBalancePurchase(target.payment))) {
      void updateStore(lease, payments => payments.filter(({ tradeNo }) => tradeNo !== target.payment.tradeNo))
    } else if (received || (hadConfirmation && !target.confirmation)) {
      const saved = record(target)
      void updateStore(lease, payments => [...payments.filter(item => item.tradeNo !== saved.tradeNo), saved])
    }
    // 当前单没变，最近订单里原来还能继续付的另一笔也要及时撤下。
    if (tracked === target || (removedFromList && tracked && !unread(tracked))) emit()
    if (stage === 'success' && refreshes) options.onPaid(lease)
  }

  function setAcknowledged(target: Tracked, lease: BillingLease, acknowledged: boolean) {
    if (target.payment.acknowledged === acknowledged) return
    target.payment = { ...target.payment, acknowledged }
    void updateStore(lease, payments => payments.map(item => item.tradeNo === target.payment.tradeNo ? { ...item, acknowledged } : item))
  }

  async function ask(target: Tracked, lease: BillingLease, reopening = false): Promise<boolean> {
    if (isBalancePurchase(target.payment)) {
      const opened = await options.hasBalancePurchase(lease, target.payment)
      scope.check(lease)
      // 没看到开通不等于没扣钱，一直留在「待核对」。
      if (opened) move(target, 'success', lease)
      return false
    }
    return checkOrder(target, lease, status => {
      if (reopening && status === 'unknown') rejectUnknownPayment()
      applyStatus(target, lease, status)
    })
  }
  /** 后台查询和客户从列表选回旧单共用计数。所有回话都处理过，才能把过期当成最终结果。 */
  async function checkOrder(target: Tracked, lease: BillingLease, receive: (status: PaymentOrderProgress) => void) {
    target.checks = (target.checks ?? 0) + 1
    try {
      const status = await options.readStatus(target.payment.tradeNo)
      scope.check(lease)
      receive(status)
      return status === 'pending'
    } finally {
      target.checks -= 1
      if (!target.checks && target.expiryPending && scope.active(lease)) {
        delete target.expiryPending
        move(target, 'expired', lease)
      }
    }
  }
  function applyStatus(target: Tracked, lease: BillingLease, status: PaymentOrderProgress) {
    if (status === 'processing') {
      move(target, 'crediting', lease)
      // 付款窗口自己跟的那一轮有时限，重新查、继续支付时才发现的更没有人在跟，这里接着问。
      if (live(target) && !target.timer) follow(target)
      return
    }
    if (status === 'review') {
      move(target, 'review', lease)
      return
    }
    if (status === 'success' || status === 'failed' || status === 'expired') move(target, status, lease)
  }
  function following({ stage, confirmation, payment }: Tracked): boolean {
    // 暂不支付的订单还没开过付款窗口，沿用关窗后的查询期限，原报价留给主动续付。
    return stage === 'confirming' || stage === 'crediting' || (stage === 'unconfirmed' && !!confirmation && payment.acknowledged)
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
    // 换人后马上切回来，先等上一次的回执写入或确认完毕。
    await storeTail
    if (disposed || !scope.active(lease)) return
    let payments: StoredPayment[]
    let review: string | undefined
    try {
      payments = await store.read(lease, (id, damage) => {
        review = id
        if (damage) options.onStoreError?.(new Error(`付款确认记录损坏（${damage}）`))
      })
    } catch (error) {
      // 文件暂时被占用时，里面可能有尚未看过的到账回执。下次核对必须重读。
      if (scope.active(lease)) loadedOwner = null
      options.onStoreError?.(error)
      rejectPaymentRead()
    }
    if (disposed || !scope.active(lease)) return
    historyReview = review
    loadedOwner = owner
    const followingOrders = new Map<string, Tracked>()
    for (const target of [...background, tracked, held]) {
      if (target) followingOrders.set(target.payment.tradeNo, target)
    }
    if (followingOrders.size && !review) return
    const cutoff = now() - storedPaymentLifetimeMs
    function keep({ createdAt, receipt, acknowledged }: StoredPayment) {
      return receipt !== 'success' || !acknowledged || Date.parse(createdAt) > cutoff
    }
    const retained = payments.filter(keep)
    if (retained.length !== payments.length) void updateStore(lease, current => current.filter(keep))
    const targets: Tracked[] = []
    for (const { receipt, confirmation, ...payment } of retained) {
      const known = followingOrders.get(payment.tradeNo)
      if (known) {
        // 同一单的未读收款不能因为内存里还有付款入口就被跳过。撤掉旧跟踪，让在途的旧查询失效。
        if (!receipt || payment.acknowledged || known.stage === 'success' || (unread(known) && receipt !== 'success')) continue
        stopTimer(known)
        background.delete(known)
        if (tracked === known) tracked = null
        if (held === known) held = null
        if (known.stage === 'waiting' || known.reopening) options.cancelWindow(lease, payment.tradeNo)
      }
      targets.push({
        owner, payment, confirmation,
        stage: receipt ?? (confirmation ? 'unconfirmed' : isBalancePurchase(payment) ? 'review' : 'confirming'),
        statusRevision: ++statusRevision, reopen: null, timer: null,
      })
    }
    const last = targets.at(-1)
    if (!last) return
    if (followingOrders.size) {
      for (const target of targets) {
        background.add(target)
        if (unread(target)) presentReceipt(target, lease)
        if (!settled(target.stage)) askThenFollow(target, lease)
      }
      if (targets.some(unread)) emit()
      return
    }
    // 重开旧单不会改变建单顺序，后来到账的回执也可能排在待核对的单子后面。
    const pending = [...targets].reverse().find(target => !target.payment.acknowledged && payable(target.stage))
    tracked = targets.find(unread) ?? pending ?? last
    if (unread(tracked)) held = pending ?? (unread(last) ? null : last)
    for (const target of targets) if (target !== tracked && target !== held) background.add(target)
    // 已看过的旧单不用弹出。若此时先发它的消息，界面会把同一次读取的核对提醒当作过期回话。
    if (!review || !tracked.payment.acknowledged) emit()
    for (const target of targets) {
      if (target !== held && !settled(target.stage)) askThenFollow(target, lease)
    }
  }
  async function ensureLoaded(lease: BillingLease, beforePayment = false) {
    const owner = ownerKey(lease)
    if (loadedOwner === owner && !beforePayment && !historyReview) return
    if (loading?.owner !== owner) loading = { owner, done: load(lease) }
    const entry = loading
    try {
      await entry.done
    } finally {
      if (loading === entry) loading = null
    }
    scope.check(lease)
  }

  /** 换成跟新的这一单，前一单还没有结果的转到后面接着查。 */
  function replaceTracked(next: Tracked, notify = true) {
    const previous = tracked
    tracked = next
    if (previous?.owner === next.owner && !settled(previous.stage) && previous.payment.tradeNo !== next.payment.tradeNo) {
      background.add(previous)
      // 窗口关了、新窗口又开了，前一单的结果只能在这里等。
      if (previous.stage === 'waiting') previous.stage = 'confirming'
      if (following(previous) && !previous.timer) follow(previous)
    }
    if (notify) emit()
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

  function readTradeNo(input: unknown, extra: readonly string[]) {
    return parseBilling(() => {
      if (!isRecord(input) || Object.keys(input).some(key => key !== 'tradeNo' && !extra.includes(key)) || typeof input.tradeNo !== 'string') throw new Error('invalid')
      return input.tradeNo
    })
  }

  function requireTracked(lease: BillingLease, input: unknown, extra: readonly string[] = []): Tracked {
    const tradeNo = readTradeNo(input, extra)
    if (!tracked || tracked.owner !== ownerKey(lease) || tracked.payment.tradeNo !== tradeNo) return rejectBilling('INVALID_INPUT')
    return tracked
  }

  /** 先查客户点的那一笔。查单期间来了收款结果、换了单或换了账号，都不能顶掉眼前的提示。 */
  async function selectQuote(lease: BillingLease, current: Tracked, tradeNo: string) {
    const target = [...background].find(item => item.owner === current.owner && item.payment.tradeNo === tradeNo && resumable(item))
    if (!target || !canSwitchQuote(current)) return rejectChangedPayment()
    const revision = current.statusRevision
    await checkOrder(target, lease, status => {
      if (tracked !== current || current.statusRevision !== revision || !canSwitchQuote(current)
        || !background.has(target) || !resumable(target)) {
        // 选回动作已经失效，但这次查到的到账结果仍算数。
        applyStatus(target, lease, status)
        if (tracked === target && unread(target)) return
        return rejectChangedPayment()
      }
      if (status === 'unknown') return rejectUnknownPayment()
      background.delete(target)
      target.statusRevision = ++statusRevision
      // 已经打开过的单不再展示首次报价。先让客户看清是哪一笔，再由本人重新打开。
      if (status === 'pending' && !target.confirmation) target.stage = 'confirming'
      // 已查到新结果时由 move 一次发出，不先发一份还能确认的旧报价。
      replaceTracked(target, status === 'pending')
      applyStatus(target, lease, status)
    })
    return snapshot(target)
  }

  function restoreDeferredQuote(lease: BillingLease) {
    const next = [...background].reverse().find(item => item.owner === ownerKey(lease) && resumable(item))
    if (!next) return
    background.delete(next)
    next.statusRevision = ++statusRevision
    tracked = next
  }

  return {
    /** 三种付款都在第一次读取前记下状态，到真正发送前再同步复核。 */
    async assertCanStart(lease: BillingLease): Promise<PaymentAttempt> {
      const owner = ownerKey(lease)
      const revision = paidRevision
      const arrived = tracked?.owner === owner && tracked.stage === 'success'
      await ensureLoaded(lease, true)
      if (spending.has(owner)) rejectUnfinishedPayment()
      function changed() {
        return arrived || paidRevision !== revision || (tracked?.owner === owner && tracked.stage === 'success')
      }
      function check() {
        scope.check(lease)
        if (historyReview) rejectUnreviewedHistory(historyReview)
        if (changed()) rejectChangedPayment()
        // 收起报价允许另下单。客户又点了确认时，查单到开窗之间仍须占住这次付款。
        if (held || [...background].some(checkingExpiry) || (tracked?.owner === owner && !settled(tracked.stage)
          && (checkingExpiry(tracked) || !tracked.payment.acknowledged || (tracked.confirmation && tracked.reopening?.revision === lease.sessionRevision)))) rejectUnfinishedPayment()
      }
      check()
      return { check, changed }
    },
    /** 站点已经建单。先记下来，再由调用方紧挨着开窗做最后一次核对。 */
    async prepare(lease: BillingLease, tradeNo: string, expiresAt: string | null, draft: PaymentDraft, reopen: (lease: BillingLease) => Promise<unknown>) {
      const payment: StoredPayment = {
        ...draft,
        // 太长的写得进去、读不回来，重启以后就找不到这一单了。
        methodName: draft.methodName.slice(0, storedMethodNameLength), planTitle: draft.planTitle?.slice(0, storedPlanTitleLength) || null,
        acknowledged: false, tradeNo, expiresAt, createdAt: new Date(now()).toISOString(),
      }
      await updateStore(lease, payments => [...payments.filter(item => item.tradeNo !== tradeNo), payment])
      return (attempt: PaymentAttempt, quoted: PaymentDraft['payable']) => {
        scope.check(lease)
        loadedOwner = ownerKey(lease)
        const next: Tracked = { owner: loadedOwner, payment, stage: 'waiting', statusRevision: ++statusRevision, reopen, timer: null }
        const changedPrice = quoted && (quoted.amount !== payment.payable?.amount || quoted.currency !== payment.payable.currency)
        const changedOrder = attempt.changed()
        if (changedPrice || changedOrder) {
          next.stage = 'unconfirmed'
          next.confirmation = { quoted: changedPrice ? quoted : null }
          if (tracked && !tracked.payment.acknowledged && (tracked.stage === 'success' || mayBePaid(tracked.stage))) {
            held = next
          } else replaceTracked(next)
          return saveConfirmation(lease, next, held === next ? tracked : null).then(() => {
            scope.check(lease)
            if (changedOrder) rejectChangedPayment()
            rejectUnconfirmedPrice(true)
          })
        }
        replaceTracked(next)
      }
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
            const target: Tracked = { owner, payment, stage: 'review', statusRevision: ++statusRevision, reopen: null, timer: null }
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
      const target = tracked?.payment.tradeNo === tradeNo ? tracked : [...background].find(item => item.payment.tradeNo === tradeNo)
      if (!tradeNo || !target || target.payment.tradeNo !== tradeNo || target.owner !== ownerKey(lease)) return
      delete target.reopening
      if (lease.siteId === 'api' && (status === 'failed' || status === 'unconfirmed')) {
        // 付款窗口分不出「没付成」「付了、入账出错」和「付了、还在入账」，自己再问一次才算数。
        move(target, 'confirming', lease)
        if (following(target)) askThenFollow(target, lease)
        return
      }
      // 付款窗口报上来的成功，账单那边已经重读过余额。
      move(target, status === 'closed' ? confirming ? 'confirming' : 'unconfirmed' : status, lease, false)
      // 付款窗口不分「还没付」和「付了、还在入账」，历史账号的关窗时自己问一次。
      if (confirming && lease.siteId === 'api') askThenFollow(target, lease)
    },
    onSessionChanged() {
      const lease = scope.current()
      if (lease && loadedOwner === ownerKey(lease)) return
      stopAll()
      loadedOwner = null
      historyReview = undefined
      loading = null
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
        // 认得出的未读回执仍要先看。核对历史只解除损坏这道拦截，不能替代原来的逐单确认。
        if (historyReview && (!tracked || tracked.payment.acknowledged)) rejectUnreviewedHistory(historyReview)
        return tracked && tracked.owner === ownerKey(lease) ? snapshot(tracked) : null
      }, true),
      check: (input: unknown) => scope.run(async lease => {
        const target = requireTracked(lease, input)
        if (!settled(target.stage)) await ask(target, lease)
        return snapshot(target)
      }, true),
      reopen: (input: unknown) => scope.run(async lease => {
        const tradeNo = readTradeNo(input, ['confirm'])
        if (!isRecord(input) || (input.confirm !== undefined && input.confirm !== true)) return rejectBilling('INVALID_INPUT')
        const target = tracked
        if (!target || target.owner !== ownerKey(lease)) return rejectBilling('INVALID_INPUT')
        if (tradeNo !== target.payment.tradeNo) {
          if (input.confirm) return rejectBilling('INVALID_INPUT')
          return selectQuote(lease, target, tradeNo)
        }
        if (settled(target.stage)) return snapshot(target)
        if (target.confirmation && !input.confirm) {
          await ask(target, lease, true)
          if (tracked !== target) return rejectChangedPayment()
          return snapshot(target)
        }
        // 在查单之前就合并连点，直到开窗结束。同一人重新登录后不能接上旧请求。
        if (target.reopening?.revision === lease.sessionRevision) return target.reopening.result
        const confirmedRevision = target.statusRevision
        const result: Promise<PaymentSnapshot> = Promise.resolve().then(async () => {
          scope.check(lease)
          if (settled(target.stage)) return snapshot(target)
          if (!await ask(target, lease, true) || !payable(target.stage)) return snapshot(target)
          if (tracked !== target || !target.reopen || !snapshot(target).canReopen) return rejectReopen()
          if (target.confirmation && confirmedRevision !== target.statusRevision) return rejectChangedPayment()
          // 查单期间点过“关闭”或“暂不支付”，即使随后又确认了同一单，这次旧请求也不能再开窗。
          if (target.reopening?.result !== result) return snapshot(target)
          await target.reopen(lease)
          scope.check(lease)
          if (tracked !== target || target.reopening?.result !== result || target.statusRevision !== confirmedRevision) return snapshot(target)
          // 又打开付款页了，客户看过的是上一次；这一次没有结果之前不能再下新的。
          setAcknowledged(target, lease, false)
          move(target, 'waiting', lease)
          await storeTail
          return snapshot(target)
        })
        target.reopening = { revision: lease.sessionRevision, result }
        try { return await result } finally {
          if (target.reopening?.result === result) delete target.reopening
        }
      }),
      acknowledge: (input: unknown) => scope.run(async lease => {
        if (isRecord(input) && 'historyReview' in input) {
          if (Object.keys(input).length !== 1 || !store.confirmHistory || typeof input.historyReview !== 'string') return rejectBilling('INVALID_INPUT')
          await storeTail
          scope.check(lease)
          if (loadedOwner !== ownerKey(lease) || historyReview !== input.historyReview) rejectChangedPayment()
          try {
            await store.confirmHistory(lease, input.historyReview)
          } catch {
            rejectPaymentRead()
          }
          scope.check(lease)
          if (historyReview === input.historyReview) historyReview = undefined
          return { acknowledged: true as const }
        }
        const target = requireTracked(lease, input, ['stage', 'statusRevision'])
        if (!isRecord(input) || target.stage !== input.stage || target.statusRevision !== input.statusRevision) rejectChangedPayment()
        const clearReceipt = target.stage === 'success'
        const unreadNext = [...background].find(unread)
        if (settled(target.stage)) {
          tracked = null
          if (!held && !unreadNext) restoreDeferredQuote(lease)
          if (clearReceipt) {
            void updateStore(lease, payments => payments.filter(item => item.tradeNo !== target.payment.tradeNo))
          }
        } else {
          if (target.reopening) {
            delete target.reopening
            options.cancelWindow(lease, target.payment.tradeNo)
          }
          setAcknowledged(target, lease, true)
          if (target.confirmation && !target.timer) follow(target)
        }
        const next = unreadNext ?? held
        if (next) {
          if (next === held) held = null
          background.delete(next)
          // 旧单的新结果已经展示过。即使回到同一笔新单，也要等这次显示以后再确认。
          next.statusRevision = ++statusRevision
          delete next.reopening
          replaceTracked(next)
          if (!settled(next.stage) && (!next.reopen || next.stage === 'confirming')) askThenFollow(next, lease)
        } else emit()
        if (next || clearReceipt) await storeTail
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
