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

const initialState: PaymentState = { payment: null, open: false, placing: false, busy: false, previousBalance: null, newBalance: null }

export function isPaymentSettled(stage: PaymentStage): boolean {
  return stage === 'success' || stage === 'failed' || stage === 'expired'
}

/**
 * 充值和订阅共用的付款流程。规矩只有一条：客户点一次，最多下一单。
 * 上一单没有结果时先把它摆出来；客户看过、关掉，再点一次付款，才算同意另下一单。
 */
export function createPaymentController(options: PaymentControllerOptions) {
  const { payments, dismissed } = options
  const store = createObservable(initialState)
  let disposed = false
  let settledTradeNo: string | null = null
  let lastBalance: number | null = null

  function patch(change: Partial<PaymentState>) {
    if (!disposed) store.setState((current) => ({ ...current, ...change }))
  }

  function show(payment: PaymentSnapshot | null) {
    if (disposed) return
    const previous = store.getState().payment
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
    let changedByEvent = false
    const unsubscribe = payments.subscribe((event: PaymentDomainEvent) => {
      if (event.type !== 'payment-changed') return
      changedByEvent = true
      show(event.payment)
    })
    void settle(() => payments.getCurrent()).then((result) => {
      // 读的这一会儿来过新消息，以消息为准。
      if (connected && result.ok && !changedByEvent) show(result.data)
    })
    return () => {
      connected = false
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

  /** 上一单还没有结果、客户也没看过，就把它摆出来，不往下走。 */
  async function clearPrevious(): Promise<boolean> {
    const current = await settle(() => payments.getCurrent())
    if (disposed) return false
    if (!current.ok) {
      options.notify(current.error.customerMessage)
      return false
    }
    const unfinished = current.data
    if (!unfinished) return true
    if (!isPaymentSettled(unfinished.stage)) {
      if (unfinished.acknowledged) return true
      if (!dismissed.has(unfinished.tradeNo)) {
        show(unfinished)
        return false
      }
    }
    return await acknowledge(unfinished.tradeNo) && !disposed
  }

  async function place(order: PlaceOrder) {
    if (disposed || store.getState().placing) return
    patch({ placing: true })
    try {
      if (!await clearPrevious()) return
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
    } finally {
      patch({ placing: false })
    }
  }

  async function act(call: (input: { readonly tradeNo: string }) => Promise<UiResult<PaymentSnapshot, string>>) {
    const { payment, busy } = store.getState()
    if (!payment || busy) return
    patch({ busy: true })
    const result = await settle(() => call({ tradeNo: payment.tradeNo }))
    patch({ busy: false })
    if (result.ok) {
      if (store.getState().payment?.tradeNo === result.data.tradeNo) show(result.data)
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
    reopen: () => act(payments.reopen),
    checkAgain: () => act(payments.check),
    setBalance(balance: number | null) { lastBalance = balance },
  }
}

export type PaymentController = ReturnType<typeof createPaymentController>
