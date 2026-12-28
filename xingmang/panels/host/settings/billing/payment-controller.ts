import type { BillingErrorCode, UiResult } from '../../../../core/index'
import type { PaymentDomainEvent, PaymentSnapshot, PaymentStage } from '../../../../core/payment-contract'
import type { UiDomainApis } from '../../bridge'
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
  readonly dismissed: Set<string>
  notify(message: string): void
  /** 还没付就关了弹窗：告诉客户订单还在，给一个接着付的按钮。 */
  onKept(payment: PaymentSnapshot): void
  /** 服务器给了结果，订单、订阅要重新读。 */
  onSettled(payment: PaymentSnapshot): void
}

const initialState: PaymentState = { payment: null, open: false, placing: false, busy: false, previousBalance: null, newBalance: null, payTwice: null }

export function isPaymentSettled(stage: PaymentStage): boolean {
  return stage === 'success' || stage === 'failed' || stage === 'expired'
}

/** 站点说钱已经收到，或者分不清收没收到。关掉弹窗不算同意再付一次。 */
function mayBePaid(stage: PaymentStage): boolean {
  return stage === 'crediting' || stage === 'review'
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
  let settledTradeNo: string | null = null
  let lastBalance: number | null = null
  /** 主进程报过几次变动。一次查询发出去以后又报过的，以报的为准，晚回来的结果不能把它盖回去。 */
  let changes = 0
  let answerPayTwice: ((payAnyway: boolean) => void) | null = null

  function patch(change: Partial<PaymentState>) {
    if (!disposed) store.setState((current) => ({ ...current, ...change }))
  }

  function show(payment: PaymentSnapshot | null) {
    if (disposed) return
    const previous = store.getState().payment
    // 问着的这一会儿有了结果，或者换了一单，就不用再问了。
    if (answerPayTwice && (payment?.tradeNo !== store.getState().payTwice?.tradeNo || (payment && isPaymentSettled(payment.stage)))) answerPayTwice(false)
    if (!payment) return patch({ payment: null, open: false, busy: false })
    const isNew = previous?.tradeNo !== payment.tradeNo
    const settled = isPaymentSettled(payment.stage)
    const seen = payment.acknowledged || dismissed.has(payment.tradeNo)
    const wasOpen = !isNew && store.getState().open
    // 关掉弹窗以后到账的，重新摆出来：客户等的就是它。没付、过期的不再打扰，直接收起。
    if (settled && seen && !wasOpen && payment.stage !== 'success') {
      dismissed.delete(payment.tradeNo)
      patch({ payment: null, open: false, busy: false })
      options.onSettled(payment)
      void settle(() => payments.acknowledge({ tradeNo: payment.tradeNo }))
      return
    }
    if (settled) dismissed.delete(payment.tradeNo)
    patch({
      payment,
      open: settled || !seen || wasOpen,
      ...(isNew ? { previousBalance: lastBalance, newBalance: null } : {}),
    })
    if (!settled || settledTradeNo === payment.tradeNo) return
    settledTradeNo = payment.tradeNo
    options.onSettled(payment)
    if (payment.stage !== 'success' || payment.kind !== 'topup') return
    void options.readBalance().then((newBalance) => {
      if (store.getState().payment?.tradeNo === payment.tradeNo) patch({ newBalance })
    })
  }

  function connect(): () => void {
    disposed = false
    let connected = true
    const unsubscribe = payments.subscribe((event: PaymentDomainEvent) => {
      if (event.type !== 'payment-changed') return
      changes += 1
      show(event.payment)
    })
    const before = changes
    void settle(() => payments.getCurrent()).then((result) => {
      if (connected && result.ok && before === changes) show(result.data)
    })
    return () => {
      connected = false
      answerPayTwice?.(false)
      disposed = true
      unsubscribe()
    }
  }

  /** 有没有结果都算看过了。成功以后才能另下一单。 */
  async function acknowledge(tradeNo: string): Promise<boolean> {
    const result = await settle(() => payments.acknowledge({ tradeNo }))
    if (!result.ok) options.notify(result.error.customerMessage)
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
    const current = await settle(() => payments.getCurrent())
    if (disposed) return false
    if (!current.ok) {
      options.notify(current.error.customerMessage)
      return false
    }
    let unfinished = current.data
    if (!unfinished) return true
    if (!isPaymentSettled(unfinished.stage)) {
      const { tradeNo } = unfinished
      if (!unfinished.acknowledged && !dismissed.has(tradeNo)) {
        show(unfinished)
        return false
      }
      // 客户关掉以后可能刚好付成了，另下一单之前再问一次站点。问不到就照手上的来。
      const latest = await settle(() => payments.check({ tradeNo }))
      if (disposed) return false
      // 问的这一会儿已经报了到账，晚回来的旧结果不能当成还没付，再往下下一单。
      const shown = store.getState().payment
      if (shown?.tradeNo === tradeNo && shown.stage === 'success') return false
      if (latest.ok) unfinished = latest.data
      if (unfinished.stage === 'success') {
        show(unfinished)
        return false
      }
      if (isPaymentSettled(unfinished.stage)) {
        // 没付成的那一单，消息那边多半已经收起了，再说一遍也没关系。
        await settle(() => payments.acknowledge({ tradeNo }))
        return !disposed
      }
      // 上次说过「仍要付款」也只算那一次。
      if (mayBePaid(unfinished.stage)) {
        if (!await askPayTwice(unfinished)) return false
      } else if (unfinished.acknowledged) return true
    }
    return await acknowledge(unfinished.tradeNo) && !disposed
  }

  // 余额购买和在线付款共用同一次占位，从查上一单一直到这次提交结束。
  // 不让第二次点击替换确认框的回答，也不把第一笔的同意交给两个调用者。
  async function clearPrevious(proceed?: () => Promise<void>): Promise<boolean> {
    if (disposed || store.getState().placing) return false
    patch({ placing: true })
    try {
      if (!await checkPrevious() || disposed) return false
      await proceed?.()
      return true
    } finally {
      patch({ placing: false })
    }
  }

  async function place(order: PlaceOrder) {
    await clearPrevious(async () => {
      const previousTradeNo = store.getState().payment?.tradeNo
      const result = await settle(order)
      if (disposed) return
      if (!result.ok) {
        // 订单已经建好、只是付款窗口没打开的，主进程会报「未确认」，弹窗已经出来了，不再说一遍。
        const { payment, open } = store.getState()
        if (!open || payment?.tradeNo === previousTradeNo) options.notify(result.error.customerMessage)
        return
      }
      if (result.data.tradeNo === null) options.notify('付款页面已打开，完成付款后将自动到账')
    })
  }

  async function act(call: (input: { readonly tradeNo: string }) => Promise<UiResult<PaymentSnapshot, string>>) {
    const { payment, busy } = store.getState()
    if (!payment || busy) return
    patch({ busy: true })
    const before = changes
    const result = await settle(() => call({ tradeNo: payment.tradeNo }))
    patch({ busy: false })
    if (result.ok) {
      if (before === changes && store.getState().payment?.tradeNo === result.data.tradeNo) show(result.data)
    } else options.notify(result.error.customerMessage)
  }

  function close() {
    const { payment } = store.getState()
    patch({ open: false })
    if (!payment) return
    if (isPaymentSettled(payment.stage)) {
      patch({ payment: null })
      void settle(() => payments.acknowledge({ tradeNo: payment.tradeNo }))
      return
    }
    dismissed.add(payment.tradeNo)
    if (mayBePaid(payment.stage)) return
    void settle(() => payments.acknowledge({ tradeNo: payment.tradeNo }))
    if (payment.stage !== 'waiting') return
    void options.closePaymentWindow().catch(() => undefined)
    options.onKept(payment)
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    /** 开始听主进程的消息，并读一次还没看完结果的那一单。返回的函数用来停。 */
    connect,
    place,
    clearPrevious,
    close,
    /** 从提示、订单里点“继续支付”：回到同一单，不能回去就只把它摆出来。 */
    resume() {
      const { payment } = store.getState()
      if (!payment) return
      dismissed.delete(payment.tradeNo)
      patch({ open: true })
      if (payment.canReopen) void act(payments.reopen)
    },
    answerPayTwice: (payAnyway: boolean) => answerPayTwice?.(payAnyway),
    reopen: () => act(payments.reopen),
    checkAgain: () => act(payments.check),
    setBalance(balance: number | null) { lastBalance = balance },
  }
}

export type PaymentController = ReturnType<typeof createPaymentController>
