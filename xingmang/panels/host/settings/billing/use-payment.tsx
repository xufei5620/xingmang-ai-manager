import { useEffect, useMemo, useRef, useSyncExternalStore, type ReactElement } from 'react'
import { PaymentDialog } from '../../../pages/settings/purchase/PaymentDialog'
import { PayTwiceDialog } from '../../../pages/settings/purchase/PayTwiceDialog'
import { describeKeptOrder } from '../../../pages/settings/purchase/payment-view'
import type { OrderRecord } from '../../../pages/settings/orders/orders-view'
import type { PlanOption } from '../../../pages/settings/subscription/SubscriptionPage'
import type { Day } from '../../../pages/settings/records/calendar'
import type { PaymentSnapshot } from '../../../../core/payment-contract'
import type { HostSettingsProps } from '../define'
import { settle } from '../use-loaded'
import { copyText } from './copy'
import { toPaymentRecord, type PaymentContext } from './mapping'
import { openTradeNos } from './orders-source'
import { createPaymentController, type PaymentController, type PaymentControllerOptions, type PaymentState, type PlaceOrder } from './payment-controller'

type Payments = PaymentControllerOptions['payments']
const dismissedPayments = new WeakMap<Payments, PaymentControllerOptions['dismissed']>()

// 跟弹窗一样按本次登录隔离。只记能认出单号的那次选择，切页能接回，重登后不猜序号。
const checkoutMethods = new WeakMap<Payments, Map<string, PaymentContext['methods']>>()

function rememberMethods(payments: Payments, tradeNo: string, methods: PaymentContext['methods']) {
  let orders = checkoutMethods.get(payments)
  if (!orders) {
    orders = new Map()
    checkoutMethods.set(payments, orders)
  }
  orders.set(tradeNo, methods)
  // 主程序只保留最近 20 笔付款。
  if (orders.size > 20) orders.delete(orders.keys().next().value!)
}

function dismissedFor(payments: Payments) {
  let dismissed = dismissedPayments.get(payments)
  if (!dismissed) {
    dismissed = new Map()
    dismissedPayments.set(payments, dismissed)
  }
  return dismissed
}

/** 从别的页回到这一单：充值页、订阅页打开时要把它摆出来，没有结果之前也不能另下一单。 */
export function revealPayment(payments: Payments, tradeNo: string): void {
  dismissedFor(payments).set(tradeNo, 'reveal')
}

interface PaymentFlowOptions {
  readonly siteId: PaymentContext['siteId']
  readonly methods: PaymentContext['methods']
  readonly balance: number | null
  readonly today: Day
  readBalance(): Promise<number | null>
  findPlan?(payment: PaymentSnapshot): PlanOption | null
  /** 认得订单也要再核对当前选项。对不上时只能帮客户填回原来的选择。 */
  onPayAgainFrom(payment: PaymentSnapshot, canRetry: boolean): void
  refreshOrders(): void
  onSettled?(payment: PaymentSnapshot): void
}

export interface PaymentFlow {
  readonly state: PaymentState
  readonly controller: PaymentController
  readonly dialog: ReactElement | null
  readonly openTradeNos: ReadonlySet<string>
  pay(order: PlaceOrder): void
  resume(order: Pick<OrderRecord, 'number'>): void
}

export function minutesUntil(expiresAt: string | null, now: number): number | null {
  if (!expiresAt) return null
  const minutes = (Date.parse(expiresAt) - now) / 60_000
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null
}

export function useResumableOrders(payment: PaymentSnapshot | null, refreshOrders: () => void): ReadonlySet<string> {
  const previous = useRef<PaymentSnapshot | null>(null)
  useEffect(() => {
    const last = previous.current
    previous.current = payment
    // 后台旧单过期或失败时，眼前这笔的状态没变，只有可继续的单号少了。具体结果从订单列表读。
    if (payment && last?.tradeNo === payment.tradeNo && last.statusRevision === payment.statusRevision
      && last.otherConfirmableTradeNos?.some(number => !payment.otherConfirmableTradeNos?.includes(number))) refreshOrders()
  }, [payment, refreshOrders])
  return useMemo(() => openTradeNos(payment), [payment])
}

/** 充值页和订阅页共用：一条付款流程加上它的弹窗。 */
export function usePaymentFlow({ domains, billing, account, readyDomains, showToast, openSection }: HostSettingsProps<'payments'>, options: PaymentFlowOptions): PaymentFlow {
  const latest = useRef({ ...options, openSection })
  latest.current = { ...options, openSection }
  const reviewToast = useRef<AbortController | null>(null)
  const keptToast = useRef<AbortController | null>(null)
  const controller = useMemo(() => {
    function untilLogout(remove: () => void) {
      return account.subscribe((event) => {
        if (event.type === 'account-scope-reset' || event.type === 'session-expired' || (event.type === 'session-changed' && !event.session.authenticated)) remove()
      })
    }

    // 提示比付款页活得久。离页以后沿用这次登录的接口，只能核对原单，不能确认新报价或另下单。
    async function resumeKept(tradeNo: string) {
      if (created.isConnected()) return created.resume(tradeNo)
      let current = true
      const stop = untilLogout(() => { current = false })
      const result = await settle(() => domains.payments.reopen({ tradeNo }))
      stop()
      if (!current) return
      if (!result.ok) return showToast({ text: result.error.customerMessage })
      if (result.data.tradeNo !== tradeNo) return showToast({ text: '订单已变化，请到订单发票查看。' })
      revealPayment(domains.payments, tradeNo)
      latest.current.openSection(result.data.kind === 'subscription' ? 'subscription' : 'recharge')
    }

    const created: PaymentController = createPaymentController({
      payments: domains.payments,
      dismissed: dismissedFor(domains.payments),
      readBalance: () => latest.current.readBalance(),
      closePaymentWindow: () => billing.topup.closePaymentWindow(),
      notify(text, action) {
        reviewToast.current?.abort()
        if (action !== 'orders') return showToast({ text })
        const { signal } = reviewToast.current = new AbortController()
        showToast({ text, important: true, signal, actionLabel: '查看订单', onAction: () => {
          if (!signal.aborted) latest.current.openSection('orders')
        } })
      },
      onKept({ tradeNo, expiresAt }) {
        // 又留下一单时只提最新这单，免得「继续支付」点开的是前一单。前一单在最近订单里照样能接着付。
        keptToast.current?.abort()
        const { signal } = keptToast.current = new AbortController()
        let used = false
        showToast({
          signal,
          text: describeKeptOrder(minutesUntil(expiresAt, Date.now())),
          actionLabel: '继续支付',
          until: untilLogout,
          onAction() {
            if (used || signal.aborted) return
            used = true
            void resumeKept(tradeNo)
          },
        })
      },
      onSettled(payment) {
        latest.current.onSettled?.(payment)
        latest.current.refreshOrders()
      },
    })
    return created
  }, [domains.payments, billing, account, showToast])
  useEffect(() => {
    const disconnect = controller.connect()
    return () => {
      reviewToast.current?.abort()
      disconnect()
    }
  }, [controller])
  useEffect(() => controller.setBalance(options.balance), [controller, options.balance])
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
  useEffect(() => {
    if (state.open) reviewToast.current?.abort()
  }, [state.open])

  function pay(order: PlaceOrder) {
    void controller.place(order, (tradeNo) => rememberMethods(domains.payments, tradeNo, options.methods))
  }

  function record(snapshot: PaymentSnapshot, newBalance: number | null) {
    const methods = checkoutMethods.get(domains.payments)?.get(snapshot.tradeNo) ?? []
    return toPaymentRecord(snapshot, { siteId: options.siteId, methods, newBalance, plan: options.findPlan?.(snapshot) ?? null, today: options.today })
  }

  const { payment } = state
  const { payTwice } = state
  const dialog = payTwice
    ? (
        <PayTwiceDialog
          payment={record(payTwice, null)}
          onCopy={(text) => copyText(text, showToast)}
          onPayAnyway={() => controller.answerPayTwice(true, payTwice)}
          onCancel={() => controller.answerPayTwice(false, payTwice)}
        />
      )
    : payment && state.open
    ? (
        <PaymentDialog
          payment={record(payment, state.newBalance)}
          previousBalance={state.previousBalance}
          canReopen={payment.canReopen}
          busy={state.busy || state.placing}
          onOpenInvoice={payment.stage === 'success' && readyDomains.includes('invoice') ? () => { controller.close(payment); openSection('orders', { kind: 'invoice-order', tradeNo: payment.tradeNo }) } : undefined}
          onReopen={() => void controller.reopen()}
          onConfirm={() => void controller.confirm(payment)}
          onCheckAgain={() => void controller.checkAgain()}
          onPayAgain={() => {
            if (controller.getState().payment !== payment) return
            const canRetry = controller.canRetry(payment)
            controller.close(payment)
            options.onPayAgainFrom(payment, canRetry)
          }}
          onShowOrders={() => {
            // 切到订单页后从订单行继续，不能留下指向已卸载弹窗的提示按钮。
            controller.close(payment, { showReminder: false })
            openSection('orders', { kind: 'show-order', tradeNo: payment.tradeNo })
          }}
          onCopy={(text) => copyText(text, showToast)}
          onClose={() => controller.close(payment)}
        />
      )
    : null
  return {
    state,
    controller,
    dialog,
    openTradeNos: useResumableOrders(payment, options.refreshOrders),
    pay,
    resume({ number }) {
      controller.resume(number)
    },
  }
}
