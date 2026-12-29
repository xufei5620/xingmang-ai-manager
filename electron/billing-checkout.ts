import type { BrowserWindow } from 'electron'
import type { AccountSubscriptionPaymentResult, AccountTopupPaymentResult } from './ipc-contract'
import type { NewApiSubscriptionCheckout, NewApiTopupInfo } from './new-api-client'
import { resolvePaymentQrMethod, type PaymentQrReceipt } from './payment-qr-page'
import {
  PaymentCheckoutRejected,
  assertUntrackedQrActive,
  paymentFormLimits,
  paymentQrLimits,
  validatePaymentForm,
  validatePaymentQrCode,
  validatePaymentQrCurrency,
  validatePaymentUrl,
  type PaymentQrCodeInput,
  type PaymentWindowController,
} from './payment-window'
import type { RelayTopupCheckout } from './relay-backend'

export type BillingPaymentWindow = Pick<PaymentWindowController, 'open' | 'openUrl'>
  & Partial<Pick<PaymentWindowController, 'openQrCode'>>

/**
 * 这一单到账多少、其中送了多少，写在星芒自己画的扫码页上。amount 是下单时发出去的数，规则是下单前刚从
 * 账号服务读的那一份，都不经过界面。算不出、说不准的就不给。算法跟充值页一样
 * （panels/host/settings/billing/mapping.ts 的 resolveCreditedUsd、resolveTopupBonus），改一边要改两边。
 */
export function resolveTopupReceipt(
  amount: number,
  methodType: string,
  { discounts, creditMultiplier, creditUnknownFrom }: Pick<NewApiTopupInfo, 'discounts' | 'creditMultiplier' | 'creditUnknownFrom'>,
): PaymentQrReceipt {
  const method = resolvePaymentQrMethod(methodType)
  const known = method ? { method } : {}
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount >= (creditUnknownFrom ?? Infinity)) return known
  const creditedUsd = creditMultiplier === undefined ? amount : Math.round(amount * creditMultiplier * 100) / 100
  if (!Number.isFinite(creditedUsd) || creditedUsd <= 0) return known
  const ratio = discounts[String(amount)]
  if (creditMultiplier === undefined && !(ratio > 0 && ratio < 1)) return { ...known, creditedUsd }
  const extra = creditMultiplier === undefined ? 1 - ratio : creditMultiplier - 1
  const percent = Math.round((creditMultiplier === undefined ? extra / ratio : extra) * 100)
  const bonusUsd = Math.round(amount * extra * 100) / 100
  return { ...known, creditedUsd, ...(percent > 0 && bonusUsd > 0 ? { bonusUsd } : {}) }
}

// Both flows share the same isolated window. Snapshot the validated metadata
// before awaiting it. No raw backend payload belongs in the renderer receipt.
async function openCheckout(
  checkout: NewApiSubscriptionCheckout,
  paymentWindow: BillingPaymentWindow,
  parent?: BrowserWindow,
  receipt?: PaymentQrReceipt,
): Promise<AccountSubscriptionPaymentResult> {
  if (!checkout || typeof checkout !== 'object') throw new PaymentCheckoutRejected('支付结果格式异常')
  const { tradeNo, expiresAt } = checkout
  if (tradeNo !== null && (typeof tradeNo !== 'string' || tradeNo.length > paymentFormLimits.tradeNoLength)) {
    throw new PaymentCheckoutRejected('支付订单号格式异常')
  }
  if (expiresAt !== null && (typeof expiresAt !== 'string' || expiresAt.length > paymentQrLimits.expiresAtLength || Number.isNaN(Date.parse(expiresAt)))) {
    throw new PaymentCheckoutRejected('支付到期时间格式异常')
  }

  if (checkout.kind === 'form') {
    const form = validatePaymentForm(checkout.form)
    if (form.tradeNo !== tradeNo || form.fields.some((field) => field.name === 'out_trade_no' && field.value !== tradeNo)) {
      throw new PaymentCheckoutRejected('支付订单号与表单不匹配')
    }
    await paymentWindow.open({
      method: 'POST', action: form.action, allowedOrigin: form.actionOrigin, fields: [...form.fields], tradeNo,
    }, parent)
  } else if (checkout.kind === 'url') {
    const { url } = validatePaymentUrl(checkout.url)
    await paymentWindow.openUrl(url, parent, tradeNo)
  } else if (checkout.kind === 'qrcode') {
    const { code, payable } = checkout
    let validated: PaymentQrCodeInput
    if (checkout.priceUnknown === true) {
      // 缺价和有价是两种互斥的结果。不能靠加一个标记跳过已有价格的核对。
      if ('amount' in checkout || 'currency' in checkout || 'payable' in checkout) throw new PaymentCheckoutRejected('二维码金额信息冲突')
      validated = validatePaymentQrCode({ code, tradeNo, expiresAt, priceUnknown: true })
    } else {
      const { amount, currency } = checkout
      validated = validatePaymentQrCode({ code, amount, currency, tradeNo, expiresAt })
      if (payable !== undefined && (payable?.amount !== amount || validatePaymentQrCurrency(payable.currency) !== validated.currency)) {
        throw new PaymentCheckoutRejected('二维码金额与订单不匹配')
      }
    }
    if (!paymentWindow.openQrCode) throw new PaymentCheckoutRejected('当前版本不支持二维码支付')
    assertUntrackedQrActive(validated)
    await paymentWindow.openQrCode(receipt ? { ...validated, receipt } : validated, parent)
  } else {
    throw new PaymentCheckoutRejected('支付结果类型不支持')
  }
  return { opened: true, tradeNo, expiresAt }
}

export async function openTopupCheckout(
  checkout: RelayTopupCheckout,
  paymentWindow: BillingPaymentWindow,
  parent?: BrowserWindow,
  receipt?: PaymentQrReceipt,
): Promise<AccountTopupPaymentResult> {
  if (!checkout || typeof checkout !== 'object') throw new PaymentCheckoutRejected('支付结果格式异常')
  // new-api 充值直接返回表单；带 kind 的充值结果只允许历史站的链接或二维码。
  if ('kind' in checkout && checkout.kind !== 'url' && checkout.kind !== 'qrcode') {
    throw new PaymentCheckoutRejected('支付结果类型不支持')
  }
  const { tradeNo } = await openCheckout(
    'kind' in checkout ? checkout : { kind: 'form', form: checkout, tradeNo: checkout.tradeNo, expiresAt: null },
    paymentWindow,
    parent,
    receipt,
  )
  return { opened: true, tradeNo }
}

export function openSubscriptionCheckout(
  checkout: NewApiSubscriptionCheckout,
  paymentWindow: BillingPaymentWindow,
  parent?: BrowserWindow,
  receipt?: PaymentQrReceipt,
): Promise<AccountSubscriptionPaymentResult> {
  return openCheckout(checkout, paymentWindow, parent, receipt)
}
