import type { BillingErrorCode, UiDomainError, UiResult } from '../../../../core/index'
import type { PaymentDomainEvent, PaymentSnapshot, PaymentStage } from '../../../../core/payment-contract'
import type { UiDomainApis } from '../../bridge'
import { createLatestRequest } from '../../latest-request'
import { createObservable } from '../../observable'
import { settle } from '../use-loaded'
import type {} from './domains'

export type PlaceOrder = () => Promise<UiResult<{ readonly opened: true; readonly tradeNo: string | null }, BillingErrorCode>>

export interface PaymentState {
  readonly payment: PaymentSnapshot | null
  /** 弹窗开着没有。关掉弹窗不等于这一单没了。 */
  readonly open: boolean
  /** 正在下单。 */
  readonly placing: boolean
  /** 正在重新查询、重新打开付款窗口。 */
  readonly busy: boolean
  readonly previousBalance: number | null
  /** 到账以后重新读到的余额。 */
  readonly newBalance: number | null
  /** 上一笔的钱可能已经收到，客户又点了付款，等客户说要不要再付。 */
  readonly payTwice: PaymentSnapshot | null
}

export interface PaymentControllerOptions {
  readonly payments: UiDomainApis['payments']
  /** 重新读余额，读不到回 null。 */
  readBalance(): Promise<number | null>
  closePaymentWindow(): Promise<unknown>
  /** 客户看过、自己关掉的那几单。关掉设置再打开也还记得，所以由外面给。 */
  readonly dismissed: Map<string, Pick<PaymentSnapshot, 'stage' | 'statusRevision'> | 'reveal'>
  notify(message: string, action?: 'orders'): void
  /** 还没付就关了弹窗：告诉客户订单还在，给一个接着付的按钮。 */
  onKept(payment: PaymentSnapshot): void
  /** 服务器给了结果，订单、订阅要重新读。 */
  onSettled(payment: PaymentSnapshot): void
}

const initialState: PaymentState = { payment: null, open: false, placing: false, busy: false, previousBalance: null, newBalance: null, payTwice: null }

export function isPaymentSettled(stage: PaymentStage): boolean {
  return stage === 'success' || stage === 'failed' || stage === 'expired'
}

/** 同一个错误码还用于报价变化和暂时读不到。只有本机留好了原件，才有本次核对的凭据。 */
export function paymentHistoryReview(error: UiDomainError): string | null {
  return error.code === 'BACKEND_GUARD_BLOCKED' && !error.retryable
    && 'historyReview' in error && typeof error.historyReview === 'string' && error.historyReview.trim()
    ? error.historyReview : null
}

/** 站点说钱已经收到，或者分不清收没收到。关掉弹窗不算同意再付一次。 */
function mayBePaid(stage: PaymentStage): boolean {
  return stage === 'crediting' || stage === 'review'
}

function sameStatus(a: PaymentSnapshot, b: PaymentSnapshot): boolean {
  return a.tradeNo === b.tradeNo && a.stage === b.stage && a.statusRevision === b.statusRevision
}

function seenStatus({ tradeNo, stage, statusRevision }: PaymentSnapshot) {
  return { tradeNo, stage, statusRevision }
}

function hasQuote(payment: PaymentSnapshot): boolean {
  return payment.stage === 'unconfirmed' && !!payment.confirmation
}

function awaitingPayment(payment: PaymentSnapshot): boolean {
  // 重启后不能再开窗，原来那笔未付订单的收起通知仍可能晚到。
  return payment.stage === 'waiting' || payment.stage === 'confirming' || payment.stage === 'unconfirmed'
}

function endedWithoutPayment(stage: PaymentStage): boolean {
  return stage === 'failed' || stage === 'expired'
}

// 切走设置页会销毁付款弹窗，但已经交出去的余额购买不会随它取消。
// 同一次登录共用一份占位。回执只记套餐和买之前的订阅编号，不保存账号或付款内容。
interface BalancePurchases {
  readonly placing: boolean
  readonly receipts: ReadonlyMap<string, number>
}

function createBalancePurchases() {
  const store = createObservable<BalancePurchases>({ placing: false, receipts: new Map() })
  async function run(checked: BalancePurchases['receipts'], planId: string, previousId: number, submit: () => Promise<boolean>) {
    const state = store.getState()
    // 刚买成时即便旧页面还没来得及重画，也不能再用买之前的列表提交。
    if (state.placing || state.receipts !== checked) return
    store.setState(() => ({ ...state, placing: true }))
    let receipts = checked
    try {
      if (await submit()) receipts = new Map(checked).set(planId, previousId)
    } finally {
      store.setState(() => ({ placing: false, receipts }))
    }
  }
  return { getState: store.getState, subscribe: store.subscribe, run }
}

const balancePurchases = new WeakMap<UiDomainApis['payments'], ReturnType<typeof createBalancePurchases>>()

export function balancePurchasesFor(payments: UiDomainApis['payments']) {
  let purchases = balancePurchases.get(payments)
  if (!purchases) {
    purchases = createBalancePurchases()
    balancePurchases.set(payments, purchases)
  }
  return purchases
}

/**
 * 充值和订阅共用的付款流程。规矩只有一条：客户点一次，最多下一单。
 * 上一单没有结果时先把它摆出来；客户看过、关掉，再点一次付款，才算同意另下一单。
 * 钱可能已经收到的，还要再问一句，客户点了「仍要付款」才下。
 */
export function createPaymentController(options: PaymentControllerOptions) {
  const { payments, dismissed } = options
  const store = createObservable(initialState)
  let disposed = false
  let lastSettlement: PaymentSnapshot | null = null
  const action = createLatestRequest()
  let placedTradeNo: string | null = null
  let resumingTradeNo: string | null = null
  let lastBalance: number | null = null
  /** 从核对旧单到交出下一笔，有新收款、换单、换人都要停。已关旧单自己的未付回执除外。 */
  let changes = 0
  /** 付款前又读过同一单时，初读只补回比它更新的结果。 */
  let latestRead: PaymentSnapshot | null = null
  let checkedBeforePayment = false
  let acknowledging: PaymentSnapshot | null = null
  let removing: PaymentSnapshot | null = null
  let removed: { payment: PaymentSnapshot; result: Promise<boolean> } | null = null
  let checkout: { quiet: PaymentSnapshot | null } | null = null
  let refreshAfterPurchase: PaymentSnapshot | null = null
  let sessionRevision: number | null = null
  let answerPayTwice: ((payAnyway: boolean) => void) | null = null

  function patch(change: Partial<PaymentState>) {
    if (!disposed) store.setState((current) => ({ ...current, ...change }))
  }

  function notifyFailure(error: UiDomainError, initial = false) {
    if (disposed) return
    if (paymentHistoryReview(error)) options.notify(error.customerMessage, 'orders')
    else if (!initial || error.retryable) options.notify(error.customerMessage)
  }

  function cancelAction() {
    action.invalidate()
    resumingTradeNo = null
  }

  function wasDismissed(payment: PaymentSnapshot): boolean {
    const last = dismissed.get(payment.tradeNo)
    if (!last || last === 'reveal') return false
    // 没付时关掉的弹窗，随后关窗查询可以保持安静。新收到的收款结果必须单独看过。
    if (!mayBePaid(payment.stage) && !payment.confirmation) return true
    return last.stage === payment.stage && last.statusRevision === payment.statusRevision
  }

  /** 失败或过期的旧单只收起一次。查单回话和空通知谁先回来，都复用这一次确认。 */
  function removeFailed(payment: PaymentSnapshot) {
    removing = payment
    const result = settle(() => payments.acknowledge(seenStatus(payment))).then((reply) => {
      if (!reply.ok) {
        if (removing === payment) {
          removing = null
          if (store.getState().placing) notifyFailure(reply.error)
        }
        if (removed?.payment === payment) removed = null
      }
      return reply.ok
    })
    removed = { payment, result }
  }

  function alreadyRemoved(payment: PaymentSnapshot): Promise<boolean> | undefined {
    if (!removed || removed.payment.tradeNo !== payment.tradeNo) return
    if (sameStatus(removed.payment, payment) || (awaitingPayment(payment) && payment.statusRevision < removed.payment.statusRevision)) return removed.result
  }

  function show(payment: PaymentSnapshot | null, reveal = false) {
    if (disposed) return
    const previous = store.getState().payment
    // 问着的这一会儿有了结果，或者换了一单，就不用再问了。
    const asked = store.getState().payTwice
    if (asked && (!payment || !sameStatus(asked, payment))) answerPayTwice?.(false)
    if (!payment) {
      cancelAction()
      return patch({ payment: null, open: false, busy: false })
    }
    const isNew = previous?.tradeNo !== payment.tradeNo
    const settled = isPaymentSettled(payment.stage)
    // 主程序可能先通知这笔已经过期，再回答“继续支付”。客户正在查的结果不能按旧的关闭操作收掉。
    const requested = reveal || dismissed.get(payment.tradeNo) === 'reveal' || (settled && payment.tradeNo === resumingTradeNo)
    // 前一笔的收款结果可以先于开窗回话送到。新回执上的查询不必等原来的操作结束。
    const superseded = (settled || mayBePaid(payment.stage)) && (!previous || !sameStatus(previous, payment))
    if (superseded) cancelAction()
    const closed = wasDismissed(payment)
    if (requested || !closed) dismissed.delete(payment.tradeNo)
    const seen = !requested && (payment.acknowledged || closed)
    const wasOpen = !isNew && store.getState().open
    // 关掉弹窗以后到账的，重新摆出来：客户等的就是它。没付、过期的不再打扰，直接收起。
    if (settled && seen && !wasOpen && payment.stage !== 'success') {
      dismissed.delete(payment.tradeNo)
      patch({ payment: null, open: false, busy: false })
      // 订阅页刷新会让正在购买的余额回执过期。旧单照常收起，只把列表刷新留到购买回话后。
      if (store.getState().placing) refreshAfterPurchase = payment
      else options.onSettled(payment)
      removeFailed(payment)
      return
    }
    if (settled) dismissed.delete(payment.tradeNo)
    patch({
      payment,
      open: settled || !seen || wasOpen,
      ...(superseded && { busy: false }),
      ...(isNew ? { previousBalance: lastBalance, newBalance: null } : {}),
    })
    // 同一笔可能先报过期，随后才查到到账。余额和列表都要按后来的回执重读。
    if (!settled || (lastSettlement && sameStatus(lastSettlement, payment))) return
    lastSettlement = payment
    options.onSettled(payment)
    if (payment.stage !== 'success' || payment.kind !== 'topup') return
    void options.readBalance().then((newBalance) => {
      if (store.getState().payment?.tradeNo === payment.tradeNo) patch({ newBalance })
    })
  }

  function receive(payment: PaymentSnapshot | null) {
    const { payment: visible, open, placing } = store.getState()
    const previous = checkout?.quiet ?? visible ?? (placing && !removed ? latestRead : null)
    if (payment && previous?.tradeNo === payment.tradeNo && payment.statusRevision < previous.statusRevision) return
    if (!payment && removing && !visible) {
      removing = null
      return
    }
    // 收起失败或过期的订单后，主程序可能直接恢复另一笔已收起的未付单。它和空通知一样，
    // 不撤回客户这次点击。新的报价、收款回执或主动选回的订单仍须先展示。
    const clearing = removing ?? (acknowledging && endedWithoutPayment(acknowledging.stage) ? acknowledging : null)
    if (clearing && !open && (!visible || visible.tradeNo === clearing.tradeNo)
      && payment?.acknowledged && payment.canReopen && payment.tradeNo !== clearing.tradeNo
      && (payment.stage === 'unconfirmed' || payment.stage === 'confirming') && dismissed.get(payment.tradeNo) !== 'reveal') {
      removing = null
      if (checkout) checkout.quiet = payment
      else show(payment)
      return
    }
    if (payment && previous?.tradeNo === payment.tradeNo && !open && awaitingPayment(previous)
      && (previous.acknowledged || wasDismissed(previous))) {
      const ended = endedWithoutPayment(payment.stage)
      if (ended || (sameStatus(previous, payment) && payment.acknowledged)
        || (!payment.confirmation && ((previous.stage === 'waiting' && payment.stage === 'confirming')
        || (previous.stage !== 'unconfirmed' && payment.stage === 'unconfirmed')))) {
        if (ended) dismissed.set(payment.tradeNo, seenStatus(previous))
        // 充值最后一次核价会核对付款对象本身。只把同一笔未付单的关窗消息留到核价后再显示。
        if (checkout) checkout.quiet = payment
        else show(payment)
        return
      }
    }
    if (acknowledging) {
      // 确认回话和通知两种顺序都有。核价期间迟到的同一份回执也不能替换正在核对的那份。
      if (payment?.acknowledged && sameStatus(payment, acknowledging)) return
      if (!payment && isPaymentSettled(acknowledging.stage)) return show(null)
    }
    removing = null
    removed = null
    if (checkout) checkout.quiet = null
    changes += 1
    show(payment)
  }

  function connect(): () => void {
    disposed = false
    let connected = true
    latestRead = null
    checkedBeforePayment = false
    const before = changes
    const unsubscribe = payments.subscribe((event: PaymentDomainEvent) => {
      if (event.type !== 'payment-changed') return
      if (sessionRevision !== null && event.sessionRevision !== sessionRevision) {
        placedTradeNo = null
        refreshAfterPurchase = null
        removing = null
        removed = null
        changes += 1
        return show(null)
      }
      sessionRevision = event.sessionRevision
      receive(event.payment)
    })
    void settle(() => payments.getCurrent()).then((result) => {
      if (!connected || before !== changes) return
      if (!result.ok) {
        // 已点付款时由付款前的核对提示，避免同一次读盘失败报两遍。
        if (!checkedBeforePayment) notifyFailure(result.error, true)
        return
      }
      if (!result.data) return
      if (latestRead && (latestRead.tradeNo !== result.data.tradeNo || latestRead.statusRevision >= result.data.statusRevision)) return
      receive(result.data)
    })
    return () => {
      connected = false
      cancelAction()
      answerPayTwice?.(false)
      disposed = true
      unsubscribe()
    }
  }

  /** 有没有结果都算看过了。成功以后才能另下一单。 */
  async function acknowledge(payment: PaymentSnapshot): Promise<boolean> {
    acknowledging = payment
    const before = changes
    const result = await settle(() => payments.acknowledge(seenStatus(payment)))
    if (!result.ok && before === changes) notifyFailure(result.error)
    return result.ok
  }

  function askPayTwice(payment: PaymentSnapshot): Promise<boolean> {
    return new Promise((resolve) => {
      answerPayTwice = (payAnyway) => {
        answerPayTwice = null
        patch({ payTwice: null })
        resolve(payAnyway)
      }
      patch({ payTwice: payment })
    })
  }

  /** 上一单还没有结果、客户也没看过，就把它摆出来，不往下走。 */
  async function checkPrevious(): Promise<boolean> {
    const before = changes
    checkedBeforePayment = true
    const current = await settle(() => payments.getCurrent())
    if (disposed || before !== changes) return false
    if (!current.ok) {
      notifyFailure(current.error)
      return false
    }
    latestRead = current.data
    let unfinished = current.data
    if (!unfinished) return true
    const closed = alreadyRemoved(unfinished)
    if (closed) return closed
    if (unfinished.stage === 'success') {
      show(unfinished, true)
      return false
    }
    if (!isPaymentSettled(unfinished.stage)) {
      const { tradeNo } = unfinished
      if (!unfinished.acknowledged && !wasDismissed(unfinished)) {
        show(unfinished)
        return false
      }
      // 客户关掉以后可能刚好付成了，另下一单之前再问一次站点。问不到就照手上的来。
      const latest = await settle(() => payments.check({ tradeNo }))
      // 主进程已推送新结果，查询的旧回话不能代替客户确认这一笔。
      if (disposed || before !== changes) return false
      if (latest.ok) latestRead = latest.data
      // 关掉报价只表示可以另下单。重新核对时出现另一份报价或收款结果，仍须先让客户看。
      if (latest.ok && (latest.data.tradeNo !== tradeNo
        || (hasQuote(latest.data) && (!hasQuote(unfinished) || !sameStatus(latest.data, unfinished)))
        || latest.data.stage === 'success' || (mayBePaid(latest.data.stage) && !sameStatus(latest.data, unfinished)))) {
        show(latest.data, true)
        return false
      }
      if (latest.ok) unfinished = latest.data
      const cleared = alreadyRemoved(unfinished)
      if (cleared) return cleared
      // 上次说过「仍要付款」也只算那一次。
      if (mayBePaid(unfinished.stage)) {
        if (!await askPayTwice(unfinished) || disposed || before !== changes) return false
      } else if (unfinished.acknowledged && !isPaymentSettled(unfinished.stage)) return true
    }
    return acknowledge(unfinished)
  }

  // 余额购买和在线付款共用同一次占位，从查上一单一直到这次提交结束。
  // 不让第二次点击替换确认框的回答，也不把第一笔的同意交给两个调用者。
  async function clearPrevious(proceed?: () => Promise<void>): Promise<boolean> {
    // 切回旧单时要先等查单。已点“暂不支付”的确认查询仍可能在路上，它不能再拦着另选一档。
    if (disposed || store.getState().placing || resumingTradeNo !== null) return false
    patch({ placing: true })
    const before = changes
    try {
      const checked = await checkPrevious()
      if (disposed) return false
      if (before !== changes) {
        const { payment, open } = store.getState()
        if (payment && !open) options.notify('订单状态已变化，请先核对上一笔付款。')
        return false
      }
      if (!checked) return false
      checkout = { quiet: null }
      await proceed?.()
      return true
    } finally {
      const quiet = checkout?.quiet
      checkout = null
      if (quiet && before === changes) show(quiet)
      acknowledging = null
      const settled = refreshAfterPurchase
      refreshAfterPurchase = null
      patch({ placing: false })
      if (settled && !disposed) options.onSettled(settled)
    }
  }

  async function place(order: PlaceOrder, onPlaced?: (tradeNo: string) => void) {
    await clearPrevious(async () => {
      const before = changes
      const previousTradeNo = store.getState().payment?.tradeNo
      const result = await settle(order)
      if (disposed) return
      if (!result.ok) {
        // 下单前发现损坏时根本没有新单，不能把同时到达的其他报价算作这次下单。
        if (paymentHistoryReview(result.error)) {
          if (before === changes) options.notify(result.error.customerMessage, 'orders')
          return
        }
        // 订单已经建好、只是付款窗口没打开的，主进程会报「未确认」，弹窗已经出来了，不再说一遍。
        const { payment, open } = store.getState()
        // 实付变动时没有成功回话，只有新单的核价提示。另一档核价失败不能接管旧单的重试。
        if (open && payment?.confirmation && payment.tradeNo !== previousTradeNo && result.error.code === 'BACKEND_GUARD_BLOCKED') {
          placedTradeNo = payment.tradeNo
          onPlaced?.(placedTradeNo)
        }
        if (!open || payment?.tradeNo === previousTradeNo) options.notify(result.error.customerMessage)
        return
      }
      placedTradeNo = result.data.tradeNo
      if (placedTradeNo) onPlaced?.(placedTradeNo)
      if (result.data.tradeNo === null) options.notify('付款页面已打开，完成付款后将自动到账')
    })
  }

  async function resumeQuote(tradeNo: string) {
    const before = changes
    const active = action.begin()
    resumingTradeNo = tradeNo
    patch({ busy: true })
    const result = await settle(() => payments.reopen({ tradeNo }))
    if (!active()) return
    resumingTradeNo = null
    if (disposed) return
    patch({ busy: false })
    if (!result.ok) {
      if (before === changes) notifyFailure(result.error)
      return
    }
    const current = store.getState().payment
    if (result.data.tradeNo !== tradeNo || (before !== changes && (!current || !sameStatus(current, result.data) || isPaymentSettled(current.stage)))) return
    show(result.data, true)
  }

  async function act(call: (input: { readonly tradeNo: string }) => Promise<UiResult<PaymentSnapshot, string>>) {
    const { payment, busy } = store.getState()
    if (!payment || busy || disposed) return
    const active = action.begin()
    patch({ busy: true })
    const before = changes
    const result = await settle(() => call({ tradeNo: payment.tradeNo }))
    if (!active()) return
    patch({ busy: false })
    if (disposed || before !== changes || store.getState().payment?.tradeNo !== payment.tradeNo) return
    if (result.ok) {
      if (result.data.tradeNo === payment.tradeNo && result.data.statusRevision >= payment.statusRevision) show(result.data)
    } else notifyFailure(result.error)
  }

  function close(visible?: PaymentSnapshot, { showReminder = true } = {}) {
    const { payment } = store.getState()
    if (disposed || (visible && visible !== payment)) return
    // 客户撤回后可立即重新确认。上一次查单晚回来，不能清掉新操作的忙碌状态或弹出旧错误。
    cancelAction()
    patch({ open: false, busy: false })
    if (!payment) return
    if (isPaymentSettled(payment.stage)) {
      patch({ payment: null })
      if (endedWithoutPayment(payment.stage)) removeFailed(payment)
      else void settle(() => payments.acknowledge(seenStatus(payment)))
      return
    }
    dismissed.set(payment.tradeNo, { stage: payment.stage, statusRevision: payment.statusRevision })
    if (mayBePaid(payment.stage)) return
    void settle(() => payments.acknowledge(seenStatus(payment)))
    if (hasQuote(payment) && payment.canReopen && showReminder) return options.onKept(payment)
    if (payment.stage !== 'waiting') return
    void options.closePaymentWindow().catch(() => undefined)
    options.onKept(payment)
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    /** 开始听主进程的消息，并读一次还没看完结果的那一单。返回的函数用来停。 */
    connect,
    isConnected: () => !disposed,
    place,
    notifyFailure,
    canRetry(payment: PaymentSnapshot) {
      return !disposed && payment === store.getState().payment && endedWithoutPayment(payment.stage) && payment.tradeNo === placedTradeNo
    },
    clearPrevious,
    close,
    /** 从提示、订单里点“继续支付”：回到同一单，不能回去就只把它摆出来。 */
    resume(tradeNo?: string) {
      const { payment, placing, busy } = store.getState()
      if (disposed || placing || busy) return
      if (tradeNo !== undefined && tradeNo !== payment?.tradeNo) {
        if (payment?.otherConfirmableTradeNos?.includes(tradeNo)) void resumeQuote(tradeNo)
        else options.notify('订单已变化，请到订单发票查看。')
        return
      }
      if (!payment) return
      if (hasQuote(payment) && payment.canReopen) return void resumeQuote(payment.tradeNo)
      dismissed.delete(payment.tradeNo)
      patch({ open: true })
      if (payment.canReopen) void act(payments.reopen)
    },
    answerPayTwice(payAnyway: boolean, visible?: PaymentSnapshot) {
      if (!visible || visible === store.getState().payTwice) answerPayTwice?.(payAnyway)
    },
    async confirm(visible: PaymentSnapshot) {
      const { open, placing, payment } = store.getState()
      if (!open || placing || visible !== payment || !hasQuote(visible) || !visible.canReopen) return
      await act(({ tradeNo }) => payments.reopen({ tradeNo, confirm: true }))
    },
    reopen: () => act(payments.reopen),
    checkAgain: () => act(payments.check),
    setBalance(balance: number | null) { lastBalance = balance },
  }
}

export type PaymentController = ReturnType<typeof createPaymentController>
