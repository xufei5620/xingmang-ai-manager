import type { BrowserWindow } from 'electron'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { openSubscriptionCheckout, openTopupCheckout, resolveTopupReceipt, type BillingPaymentWindow } from './billing-checkout'
import { PaymentCheckoutRejected, toCustomerPaymentError } from './payment-window'

vi.mock('electron', () => ({ BrowserWindow: vi.fn() }))

const parent = { id: 7 } as BrowserWindow
const form = {
  method: 'POST' as const, action: 'https://pay.example.com/start', allowedOrigin: 'https://pay.example.com',
  fields: [{ name: 'sign', value: 'signed' }], tradeNo: 'order-1',
}
const metadata = { tradeNo: form.tradeNo, expiresAt: '2027-01-02T03:04:05.000Z' }
const link = { ...metadata, kind: 'url' as const, url: 'https://PAY.example.com/session#opaque' }
const qr = { ...metadata, kind: 'qrcode' as const, code: 'weixin://wxpay/bizpayurl?pr=fake', amount: 19.9, currency: 'cny' }

function windowStub() {
  return {
    open: vi.fn(async () => undefined),
    openUrl: vi.fn(async () => undefined),
    openQrCode: vi.fn(async () => undefined),
  } satisfies BillingPaymentWindow
}

function expectNoWindow(window: BillingPaymentWindow): void {
  expect(window.open).not.toHaveBeenCalled()
  expect(window.openUrl).not.toHaveBeenCalled()
  expect(window.openQrCode).not.toHaveBeenCalled()
}

describe('billing checkout', () => {
  it.each(['topup', 'subscription'])('passes only validated %s form data to the isolated window', async (flow) => {
    const window = windowStub()
    const raw = { ...form, accessToken: 'ignored', fields: [{ ...form.fields[0], cookie: 'ignored' }] }
    const result = flow === 'topup'
      ? await openTopupCheckout(raw, window, parent)
      : await openSubscriptionCheckout({ kind: 'form', form: raw, ...metadata }, window, parent)

    expect(window.open).toHaveBeenCalledExactlyOnceWith(form, parent)
    expect(window.openUrl).not.toHaveBeenCalled()
    expect(window.openQrCode).not.toHaveBeenCalled()
    expect(result).toStrictEqual(flow === 'topup' ? { opened: true, tradeNo: form.tradeNo } : { opened: true, ...metadata })
  })

  it.each(['topup', 'subscription'])('keeps the %s URL and QR payload out of the receipt', async (flow) => {
    const open = flow === 'topup' ? openTopupCheckout : openSubscriptionCheckout
    const window = windowStub()
    const expected = flow === 'topup' ? { opened: true, tradeNo: form.tradeNo } : { opened: true, ...metadata }
    await expect(open(link, window, parent)).resolves.toStrictEqual(expected)
    expect(window.openUrl).toHaveBeenCalledExactlyOnceWith('https://pay.example.com/session#opaque', parent, form.tradeNo)
    const raw = { ...qr, accessToken: 'ignored' }
    await expect(open(raw, window, parent)).resolves.toStrictEqual(expected)
    expect(window.openQrCode).toHaveBeenCalledExactlyOnceWith({
      ...metadata, code: qr.code, amount: qr.amount, currency: 'CNY',
    }, parent)
    expect(window.open).not.toHaveBeenCalled()
  })

  it.each(['topup', 'subscription'])('keeps a %s unknown price absent all the way to the QR window', async (flow) => {
    const open = flow === 'topup' ? openTopupCheckout : openSubscriptionCheckout
    const window = windowStub()
    const checkout = { ...metadata, kind: 'qrcode' as const, code: qr.code, priceUnknown: true as const, extra: 'ignored' }
    await expect(open(checkout, window, parent)).resolves.toStrictEqual(
      flow === 'topup' ? { opened: true, tradeNo: form.tradeNo } : { opened: true, ...metadata },
    )
    expect(window.openQrCode).toHaveBeenCalledExactlyOnceWith({ ...metadata, code: qr.code, priceUnknown: true }, parent)
  })

  it.each(['topup', 'subscription'])('rejects an expired %s QR without an order to confirm before opening a window', async (flow) => {
    const open = flow === 'topup' ? openTopupCheckout : openSubscriptionCheckout
    const window = windowStub()
    const expiresAt = new Date(0).toISOString()
    for (const tradeNo of [null, '', '   ']) {
      const result = open({ ...qr, expiresAt, tradeNo }, window).catch(error => { throw toCustomerPaymentError(error) })
      await expect(result).rejects.toThrow(/付款码已过期.*核对.*订单/)
    }
    expectNoWindow(window)
    await expect(open({ ...qr, tradeNo: null, expiresAt: null }, window)).resolves.toMatchObject({ opened: true, tradeNo: null })
    await expect(open({ ...qr, expiresAt }, window)).resolves.toMatchObject({ opened: true, tradeNo: qr.tradeNo })
    expect(window.openQrCode).toHaveBeenCalledTimes(2)
  })

  it('shows only the credit worked out here, never one the backend put into the checkout', async () => {
    const window = windowStub()
    const claimed = { ...qr, receipt: { creditedUsd: 9999 }, creditedUsd: 9999 }
    await openTopupCheckout(claimed, window, parent, { method: 'wechat', creditedUsd: 24, bonusUsd: 4 })
    await openTopupCheckout(claimed, window, parent)
    const validated = { ...metadata, code: qr.code, amount: qr.amount, currency: 'CNY' }
    expect(window.openQrCode).toHaveBeenNthCalledWith(1, { ...validated, receipt: { method: 'wechat', creditedUsd: 24, bonusUsd: 4 } }, parent)
    expect(window.openQrCode).toHaveBeenNthCalledWith(2, validated, parent)
  })

  it('only normalizes valid currency letters when matching the QR price with the order', async () => {
    const window = windowStub()
    const checkout = { ...qr, currency: 'usd', payable: { amount: qr.amount, currency: 'USD' } }
    await openTopupCheckout(checkout, window, parent)
    expect(window.openQrCode).toHaveBeenCalledExactlyOnceWith({
      ...metadata, code: qr.code, amount: qr.amount, currency: 'USD',
    }, parent)
    // The long s also uppercases to S but is not a valid currency letter.
    const invalid = { ...checkout, payable: { ...checkout.payable, currency: 'uſd' } }
    await expect(openSubscriptionCheckout(invalid, window)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    expect(window.openQrCode).toHaveBeenCalledOnce()
  })

  it.each(['topup', 'subscription'])('rejects contradictory or malformed %s QR prices even with a missing-price flag', async (flow) => {
    const open = flow === 'topup' ? openTopupCheckout : openSubscriptionCheckout
    const window = windowStub()
    const unknown = { ...metadata, kind: 'qrcode' as const, code: qr.code, priceUnknown: true as const }
    const payable = { amount: qr.amount, currency: 'CNY' }
    for (const checkout of [
      { ...qr, amount: 0, currency: '' },
      { ...qr, priceUnknown: true as const },
      { ...unknown, amount: 0, currency: '' },
      { ...unknown, amount: Number.NaN },
      { ...unknown, amount: -1 },
      { ...unknown, currency: 'USD' },
      { ...unknown, code: 'file:///payment.html' },
      { ...unknown, payable },
      { ...qr, payable: { ...payable, currency: 'USD' } },
      { ...qr, payable: { ...payable, amount: qr.amount + 1 } },
    ]) {
      await expect(open(checkout as never, window)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    }
    expectNoWindow(window)
  })

  it('rejects different form origins and inconsistent subscription order numbers', async () => {
    const window = windowStub()
    const invalid = { ...form, allowedOrigin: 'https://pay.example.com.evil.example' }
    await expect(openTopupCheckout(invalid, window)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    for (const checkout of [
      { form: invalid, ...metadata },
      { form, ...metadata, tradeNo: 'other' },
      { form, ...metadata, expiresAt: 'bad-date' },
    ]) {
      await expect(openSubscriptionCheckout({ kind: 'form', ...checkout }, window)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    }
    expectNoWindow(window)
  })

  it('does not submit a different order from the one being tracked, even in a duplicate form field', async () => {
    const window = windowStub()
    const conflicting = { ...form, fields: [
      { name: 'out_trade_no', value: form.tradeNo },
      { name: 'out_trade_no', value: 'other-order' },
    ] }
    await expect(openTopupCheckout(conflicting, window)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    await expect(openSubscriptionCheckout({ kind: 'form', ...metadata, form: conflicting }, window)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    expectNoWindow(window)
  })

  it.each(['topup', 'subscription'])('rejects unsafe %s inputs before invoking any window method', async (flow) => {
    const open = flow === 'topup' ? openTopupCheckout : openSubscriptionCheckout
    const window = windowStub()
    for (const checkout of [
      { ...link, url: 'https://user:pass@pay.example.com/start' },
      { ...link, url: 'http://pay.example.com/start' },
      { ...link, tradeNo: 'x'.repeat(256) },
      { ...link, expiresAt: 'bad-date' },
      { ...qr, code: 'file:///payment.html' },
      { ...qr, code: 'https://user:pass@pay.example.com/start' },
      { ...qr, amount: Number.NaN },
      { ...qr, tradeNo: 'x'.repeat(256) },
      { ...qr, expiresAt: 'bad-date' },
    ]) {
      await expect(open(checkout, window)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    }
    // A malformed backend result must never fall back to the URL branch.
    for (const invalid of [null, { ...link, kind: 'other' }, { ...link, kind: 'form' }]) {
      await expect(open(invalid as never, window)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    }
    expectNoWindow(window)
  })

  it('never falls back to a different checkout when QR is unavailable or a window fails', async () => {
    const window = windowStub()
    await expect(openTopupCheckout(qr, { ...window, openQrCode: undefined })).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    expectNoWindow(window)
    const failure = new Error('支付页面打开失败')
    window.openUrl.mockRejectedValueOnce(failure)
    await expect(openSubscriptionCheckout(link, window)).rejects.toBe(failure)
    expect(window.openUrl).toHaveBeenCalledOnce()
    expect(window.open).not.toHaveBeenCalled()
    expect(window.openQrCode).not.toHaveBeenCalled()
  })

  it('never re-reads receipt fields from a mutable backend result after opening the window', async () => {
    const checkout = { ...link }
    const window = windowStub()
    window.openUrl.mockImplementationOnce(async () => {
      checkout.tradeNo = 'changed'
      checkout.expiresAt = 'bad-date'
      return undefined
    })
    await expect(openSubscriptionCheckout(checkout, window)).resolves.toStrictEqual({ opened: true, ...metadata })
  })

  it('keeps random extra backend fields out of both QR receipts and window inputs', async () => {
    await fc.assert(fc.asyncProperty(fc.jsonValue(), async (extra) => {
      const window = windowStub()
      const raw = { ...qr, extra }
      await expect(openTopupCheckout(raw, window)).resolves.toStrictEqual({ opened: true, tradeNo: form.tradeNo })
      await expect(openSubscriptionCheckout(raw, window)).resolves.toStrictEqual({ opened: true, ...metadata })
      expect(window.openQrCode).toHaveBeenCalledTimes(2)
      for (const position of [1, 2]) {
        expect(window.openQrCode).toHaveBeenNthCalledWith(position, { ...metadata, code: qr.code, amount: qr.amount, currency: 'CNY' }, undefined)
      }
    }))
  })
})

// 跟充值页同一套算法（panels/host/settings/billing/mapping.ts），两边的数要一样。
describe('what a top-up brings', () => {
  it.each([
    ['a price below the tier', 200, { discounts: { 200: 0.9 } }, { creditedUsd: 200, bonusUsd: 20 }],
    ['no offer', 50, { discounts: { 200: 0.9 } }, { creditedUsd: 50 }],
    ['a multiplier', 20, { discounts: {}, creditMultiplier: 1.2 }, { creditedUsd: 24, bonusUsd: 4 }],
    ['a multiplier that gives nothing extra', 100, { discounts: {}, creditMultiplier: 0.14 }, { creditedUsd: 14 }],
    ['a tier the site may still change', 60, { discounts: {}, creditMultiplier: 1.2, creditUnknownFrom: 60 }, {}],
    ['an amount that is not a tier', 1.5, { discounts: {} }, {}],
    ['a broken multiplier', 20, { discounts: {}, creditMultiplier: Number.NaN }, {}],
    ['a gift too small to count', 100, { discounts: { 100: 0.999 } }, { creditedUsd: 100 }],
  ])('works out %s', (_name, amount, offer, expected) => {
    expect(resolveTopupReceipt(amount, 'unlisted', offer)).toEqual(expected)
    expect(resolveTopupReceipt(amount, 'wxpay', offer)).toEqual({ method: 'wechat', ...expected })
  })
})
