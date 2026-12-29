// 主窗口业务通道的处理器：余额、充值、兑换码、邀请额度、订阅购买，付款页交给独立的支付窗口。
// #1070 第 7 步从 ipc.ts 原样搬来：按域一个文件，ipc.ts 只管组装，各域共用的东西在 context.ts。
import { BrowserWindow, dialog } from 'electron'
import { checkoutPayable } from '../../adapters/billing'
import { openSubscriptionCheckout, openTopupCheckout } from '../../billing-checkout'
import { buildUnidentifiedOrderMessage } from '../../billing-rejection'
import { formatPaymentQrAmount, PaymentCheckoutRejected, toCustomerPaymentError } from '../../payment-window'
import type { RelayTopupCheckout } from '../../relay-backend'
import { invoicePortalOpenFailedMessage } from '../../invoice-portal-window'
import { assertPaymentMethodShown, subscriptionPaymentType, withoutHiddenPaymentMethods } from '../../payment-methods-off'
import { requiredString } from '../parsers/common'
import {
  parseAccountAffiliateTransferInput,
  parseAccountBillingPreference,
  parseAccountSubscriptionPaymentInput,
  parseAccountTopupAmountInput,
  parseAccountTopupCheckoutInput,
  parseAccountTopupOrdersQuery,
  parsePositiveSafeInteger,
} from '../parsers/account-billing'
import type { IpcHandlerContext } from './context'

/** null 表示不用再问。订单没写金额时不沿用报价，等付款页面给准数。 */
function changedTopupPrice(checkout: RelayTopupCheckout, shownPayable: number | null): string | null {
  if (shownPayable === null) return null
  const price = checkoutPayable(checkout)
    ?? ('kind' in checkout && checkout.kind === 'qrcode' && !checkout.priceUnknown ? checkout : null)
  if (!price) return '—'
  const { amount, currency } = price
  if (!Number.isFinite(amount) || amount <= 0 || amount > Number.MAX_SAFE_INTEGER / 100
    || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new PaymentCheckoutRejected('订单实付金额或币种异常')
  }
  if (currency === 'CNY' && amount === shownPayable) return null
  // 易支付的 money 最多有四位小数，不能把变动的零头舍掉，显示成两个相同的价格。
  return Number(amount.toFixed(2)) === amount ? formatPaymentQrAmount(amount, currency) : `${amount} ${currency}`
}

async function confirmTopupPrice(parent: BrowserWindow, shownPayable: number, price: string): Promise<boolean> {
  const actual = price === '—' ? '订单未提供完整的实付金额和币种，请在支付页面核对。' : `订单实付 ${price}。`
  try {
    const answer = await dialog.showMessageBox(parent, {
      type: 'warning',
      title: '确认充值金额',
      message: '请核对这笔订单的实付金额',
      detail: `原报价 ¥${shownPayable.toFixed(2)}，${actual}\n继续将打开这笔订单的支付窗口。`,
      buttons: ['暂不支付', '打开支付窗口'],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
    })
    return answer.response === 1
  } catch {
    throw new PaymentCheckoutRejected('无法确认订单实付金额')
  }
}

export function registerAccountBillingHandlers(ctx: IpcHandlerContext): void {
  const { options, registerTrustedHandler, accountService } = ctx
  // 状态文件读不到只是不藏，充值照常。
  async function hiddenPaymentMethods(): Promise<readonly string[]> {
    try {
      return await options.hiddenPaymentMethods?.() ?? []
    } catch {
      return []
    }
  }
  // 查渠道、下单和开窗期间都可能换账号。不能替新账号下单、替旧账号弹窗或把旧订单交给新账号。
  async function createAndOpenPayment<Checkout, Receipt>(
    method: string,
    createOrder: () => Promise<Checkout>,
    open: (checkout: Checkout, assertCurrentAccount: () => void) => Promise<Receipt>,
  ): Promise<Receipt> {
    const revision = accountService.getSessionRevision?.()
    function assertCurrentAccount(): void {
      if (accountService.getSessionRevision?.() !== revision) throw new Error('账号刚刚切换，请重试')
    }
    try {
      const hidden = await hiddenPaymentMethods()
      assertCurrentAccount()
      assertPaymentMethodShown(method, hidden)
      const checkout = await createOrder()
      assertCurrentAccount()
      const receipt = await open(checkout, assertCurrentAccount)
      assertCurrentAccount()
      return receipt
    } catch (error) {
      throw toCustomerPaymentError(error)
    }
  }
  registerTrustedHandler('account:get-balance', async () => {
    const balance = await accountService.getBalance()
    options.onAccountBalance?.(balance)
    return balance
  })
  registerTrustedHandler('account:get-topup-info', async () => {
    const [info, hidden] = await Promise.all([accountService.getTopupInfo(), hiddenPaymentMethods()])
    return withoutHiddenPaymentMethods(info, hidden)
  })
  registerTrustedHandler('account:quote-topup', (_event, input: unknown) => (
    accountService.quoteTopupAmount(parseAccountTopupAmountInput(input))
  ))
  // 订单和支付凭据只活在这次调用里。等待客户确认期间，重复点击也不能再下一单。
  let creatingTopup = false
  registerTrustedHandler('account:create-topup-payment', (event, input: unknown) => {
    const { order, shownPayable } = parseAccountTopupCheckoutInput(input)
    if (creatingTopup) return Promise.reject(new Error('正在处理上一笔充值，请勿重复提交。'))
    const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined
    creatingTopup = true
    return createAndOpenPayment(
      order.paymentMethod,
      () => accountService.createTopupPayment(order),
      async (checkout, assertCurrentAccount) => {
        // 只有星芒站的 Stripe 没有可用报价。历史站的渠道名称不能决定它是否展示过价格。
        const stripe = order.paymentMethod === 'stripe'
        const byStripe = stripe && (accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId()) !== 'solov-api'
        const changed = byStripe ? null : changedTopupPrice(checkout, shownPayable)
        // 没有单号就查不了到没到账，打开了客户可能付两次。
        if ((stripe || changed !== null) && !checkout.tradeNo) throw new Error(buildUnidentifiedOrderMessage('我的订单'))
        if (changed !== null && shownPayable !== null) {
          const cancelled = { opened: false, tradeNo: null } as const
          if (!parent || parent.isDestroyed() || event.sender.isDestroyed()) return cancelled
          const confirmed = await confirmTopupPrice(parent, shownPayable, changed)
          assertCurrentAccount()
          if (!confirmed || parent.isDestroyed() || event.sender.isDestroyed()) return cancelled
          if ('kind' in checkout && checkout.expiresAt && Date.parse(checkout.expiresAt) <= Date.now()) {
            throw new Error('这笔订单已过期，请在「我的订单」中核对。')
          }
          const receipt = await openTopupCheckout(checkout, options.paymentWindow, parent)
          return { ...receipt, confirmedPayableText: changed }
        }
        return openTopupCheckout(checkout, options.paymentWindow, parent)
      },
    ).finally(() => { creatingTopup = false })
  })
  registerTrustedHandler('account:close-payment-window', () => {
    // 和点支付窗口右上角的 × 一样：付过款的订单在后台接着确认到账。
    // destroy() 会把这份确认一起停掉，只留给换账号、退出这类场合。
    options.paymentWindow.close()
  })
  registerTrustedHandler('account:open-invoice-portal', async () => {
    // 开哪个账号的开票中心只由主进程定：渲染层不给地址也不给账号，免得被引去别处或别人的登录记录。
    const state = accountService.getSessionState()
    const userId = state.authenticated ? state.account?.userId : undefined
    if (!options.invoicePortalWindow || !userId) throw new Error(invoicePortalOpenFailedMessage)
    const siteId = accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov'
    await options.invoicePortalWindow.open({ siteId, userId })
  })
  registerTrustedHandler('account:list-topup-orders', (_event, input: unknown) => (
    accountService.listTopupOrders(parseAccountTopupOrdersQuery(input))
  ))
  registerTrustedHandler('account:redeem-topup-code', (_event, code: unknown) => (
    accountService.redeemTopupCode(requiredString(code, '兑换码', 256))
  ))
  registerTrustedHandler('account:transfer-affiliate-quota', (_event, input: unknown) => (
    accountService.transferAffiliateQuota(parseAccountAffiliateTransferInput(input, accountService.getActiveSiteId?.() === 'solov-api'))
  ))
  registerTrustedHandler('account:list-subscription-plans', () => accountService.listSubscriptionPlans())
  registerTrustedHandler('account:get-subscription-self', async () => {
    const subscription = await accountService.getSubscriptionSelf()
    options.onAccountSubscription?.(subscription)
    return subscription
  })
  registerTrustedHandler('account:update-subscription-preference', (_event, preference: unknown) => (
    accountService.updateSubscriptionPreference(parseAccountBillingPreference(preference))
  ))
  registerTrustedHandler('account:create-subscription-payment', (event, input: unknown) => {
    const parsed = parseAccountSubscriptionPaymentInput(input)
    const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined
    return createAndOpenPayment(
      subscriptionPaymentType(parsed),
      () => accountService.createSubscriptionPayment(parsed),
      (checkout) => openSubscriptionCheckout(checkout, options.paymentWindow, parent),
    )
  })
  registerTrustedHandler('account:purchase-subscription-balance', (_event, planId: unknown) => (
    accountService.purchaseSubscriptionWithBalance(parsePositiveSafeInteger(planId, '订阅方案 ID'))
  ))
}
