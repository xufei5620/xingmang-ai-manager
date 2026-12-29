// 主窗口业务通道的处理器：余额、充值、兑换码、邀请额度、订阅购买，付款页交给独立的支付窗口。
// #1070 第 7 步从 ipc.ts 原样搬来：按域一个文件，ipc.ts 只管组装，各域共用的东西在 context.ts。
import { BrowserWindow } from 'electron'
import { openSubscriptionCheckout, openTopupCheckout } from '../../billing-checkout'
import { buildUnidentifiedOrderMessage } from '../../billing-rejection'
import { toCustomerPaymentError } from '../../payment-window'
import { invoicePortalOpenFailedMessage } from '../../invoice-portal-window'
import { assertPaymentMethodShown, subscriptionPaymentType, withoutHiddenPaymentMethods } from '../../payment-methods-off'
import { requiredString } from '../parsers/common'
import {
  parseAccountAffiliateTransferInput,
  parseAccountBillingPreference,
  parseAccountSubscriptionPaymentInput,
  parseAccountTopupAmountInput,
  parseAccountTopupOrdersQuery,
  parseAccountTopupPaymentInput,
  parsePositiveSafeInteger,
} from '../parsers/account-billing'
import type { IpcHandlerContext } from './context'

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
    open: (checkout: Checkout) => Promise<Receipt>,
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
      const receipt = await open(checkout)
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
  registerTrustedHandler('account:create-topup-payment', (event, input: unknown) => {
    const parsed = parseAccountTopupPaymentInput(input)
    const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined
    return createAndOpenPayment(
      parsed.paymentMethod,
      () => accountService.createTopupPayment(parsed),
      async (checkout) => {
        // 没有单号就查不了到没到账，打开了客户可能付两次。
        if (parsed.paymentMethod === 'stripe' && !checkout.tradeNo) throw new Error(buildUnidentifiedOrderMessage('我的订单'))
        return openTopupCheckout(checkout, options.paymentWindow, parent)
      },
    )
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
