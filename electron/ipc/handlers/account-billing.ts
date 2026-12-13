// 主窗口业务通道的处理器：余额、充值、兑换码、邀请额度、订阅购买，付款页交给独立的支付窗口。
// #1070 第 7 步从 ipc.ts 原样搬来：按域一个文件，ipc.ts 只管组装，各域共用的东西在 context.ts。
import { BrowserWindow } from 'electron'
import {
  PaymentCheckoutRejected,
  toCustomerPaymentError,
  validatePaymentForm,
  validatePaymentQrCode,
  validatePaymentUrl,
} from '../../payment-window'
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
    const revision = accountService.getSessionRevision?.()
    return hiddenPaymentMethods().then((hidden) => {
      if (accountService.getSessionRevision?.() !== revision) throw new Error('账号刚刚切换，请重试')
      assertPaymentMethodShown(parsed.paymentMethod, hidden)
      return accountService.createTopupPayment(parsed)
    }).then(async (checkout) => {
      if (accountService.getSessionRevision?.() !== revision) throw new Error('账号刚刚切换，请重试')
      // Validate the service result before handing it to the window and before
      // exposing the order number. This keeps the IPC result a strict,
      // renderer-safe DTO even if a backend adapter returns malformed data.
      if (checkout && typeof checkout === 'object' && 'kind' in checkout) {
        if (checkout.kind === 'url') {
          const validated = validatePaymentUrl(checkout.url)
          if (typeof checkout.tradeNo !== 'string' && checkout.tradeNo !== null) throw new PaymentCheckoutRejected('支付订单号格式异常')
          if (checkout.tradeNo && checkout.tradeNo.length > 255) throw new PaymentCheckoutRejected('支付订单号格式异常')
          if (checkout.expiresAt !== null && (typeof checkout.expiresAt !== 'string' || checkout.expiresAt.length > 64 || Number.isNaN(Date.parse(checkout.expiresAt)))) throw new PaymentCheckoutRejected('支付到期时间格式异常')
          await options.paymentWindow.openUrl(validated.url, parent, checkout.tradeNo)
          return { opened: true as const, tradeNo: checkout.tradeNo }
        }
        if (checkout.kind === 'qrcode') {
          const validated = validatePaymentQrCode(checkout)
          if (!options.paymentWindow.openQrCode) throw new PaymentCheckoutRejected('当前版本不支持二维码支付')
          await options.paymentWindow.openQrCode(validated, parent)
          return { opened: true as const, tradeNo: validated.tradeNo }
        }
        throw new PaymentCheckoutRejected('支付结果类型不支持')
      }
      const validated = validatePaymentForm(checkout)
      await options.paymentWindow.open(checkout, parent)
      return { opened: true as const, tradeNo: validated.tradeNo }
    }).catch((error: unknown) => { throw toCustomerPaymentError(error) })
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
    const revision = accountService.getSessionRevision?.()
    return hiddenPaymentMethods().then((hidden) => {
      if (accountService.getSessionRevision?.() !== revision) throw new Error('账号刚刚切换，请重试')
      assertPaymentMethodShown(subscriptionPaymentType(parsed), hidden)
      return accountService.createSubscriptionPayment(parsed)
    }).then(async (checkout) => {
      // 同充值那条：下单期间换了账号，这张订单是上一个账号的，不弹付款页，免得客户替别的账号付钱。
      if (accountService.getSessionRevision?.() !== revision) throw new Error('账号刚刚切换，请重试')
      if (checkout.kind === 'form') await options.paymentWindow.open(checkout.form, parent)
      else if (checkout.kind === 'qrcode') {
        // 同充值那条：二维码内容先按白名单校验，再交给支付窗口。
        const validated = validatePaymentQrCode(checkout)
        if (!options.paymentWindow.openQrCode) throw new PaymentCheckoutRejected('当前版本不支持二维码支付')
        await options.paymentWindow.openQrCode(validated, parent)
      } else await options.paymentWindow.openUrl(checkout.url, parent, checkout.tradeNo)
      return {
        opened: true as const,
        tradeNo: checkout.tradeNo,
        expiresAt: checkout.expiresAt,
      }
    }).catch((error: unknown) => { throw toCustomerPaymentError(error) })
  })
  registerTrustedHandler('account:purchase-subscription-balance', (_event, planId: unknown) => (
    accountService.purchaseSubscriptionWithBalance(parsePositiveSafeInteger(planId, '订阅方案 ID'))
  ))
}
