import { useEffect, useMemo, useRef, useSyncExternalStore, type ReactElement } from 'react'
import { PaymentDialog } from '../../../pages/settings/purchase/PaymentDialog'
import { PayTwiceDialog } from '../../../pages/settings/purchase/PayTwiceDialog'
import { describeKeptOrder } from '../../../pages/settings/purchase/payment-view'
import type { OrderRecord } from '../../../pages/settings/orders/orders-view'
import type { PlanOption } from '../../../pages/settings/subscription/SubscriptionPage'
import type { Day } from '../../../pages/settings/records/calendar'
import type { PaymentSnapshot } from '../../../../core/payment-contract'
import type { HostSettingsProps } from '../define'
import { copyText } from './copy'
import { toPaymentRecord, type PaymentContext } from './mapping'
import { openTradeNos } from './orders-source'
import { createPaymentController, type PaymentController, type PaymentControllerOptions, type PaymentState, type PlaceOrder } from './payment-controller'

type Payments = PaymentControllerOptions['payments']
const dismissedPayments = new WeakMap<Payments, PaymentControllerOptions['dismissed']>()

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
  onSettled(payment: PaymentSnapshot): void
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

/** 充值页和订阅页共用：一条付款流程加上它的弹窗。 */
export function usePaymentFlow({ domains, billing, readyDomains, showToast, openSection }: HostSettingsProps<'payments'>, options: PaymentFlowOptions): PaymentFlow {
  const latest = useRef(options)
  latest.current = options
  const controller = useMemo(() => {
    const created: PaymentController = createPaymentController({
      payments: domains.payments,
      dismissed: dismissedFor(domains.payments),
      readBalance: () => latest.current.readBalance(),
      closePaymentWindow: () => billing.topup.closePaymentWindow(),
      notify: (text) => showToast({ text }),
      onKept: (payment) => showToast({ text: describeKeptOrder(minutesUntil(payment.expiresAt, Date.now())), actionLabel: '继续支付', onAction: () => created.resume(payment.tradeNo) }),
      onSettled: (payment) => latest.current.onSettled(payment),
    })
    return created
  }, [domains.payments, billing, showToast])
  useEffect(() => controller.connect(), [controller])
  useEffect(() => controller.setBalance(options.balance), [controller, options.balance])
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)

  function pay(order: PlaceOrder) {
    void controller.place(order)
  }

  const { payment } = state
  const { payTwice } = state
  const dialog = payTwice
    ? (
        <PayTwiceDialog
          payment={toPaymentRecord(payTwice, { siteId: options.siteId, methods: options.methods, newBalance: null, plan: options.findPlan?.(payTwice) ?? null, today: options.today })}
          onCopy={(text) => copyText(text, showToast)}
          onPayAnyway={() => controller.answerPayTwice(true, payTwice)}
          onCancel={() => controller.answerPayTwice(false, payTwice)}
        />
      )
    : payment && state.open
    ? (
        <PaymentDialog
          payment={toPaymentRecord(payment, { siteId: options.siteId, methods: options.methods, newBalance: state.newBalance, plan: options.findPlan?.(payment) ?? null, today: options.today })}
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
    openTradeNos: useMemo(() => openTradeNos(payment), [payment]),
    pay,
    resume({ number }) {
      controller.resume(number)
    },
  }
}
