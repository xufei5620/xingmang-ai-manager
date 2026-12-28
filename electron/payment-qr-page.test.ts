import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  buildPaymentQrPage,
  choosePaymentQrSize,
  cleanPaymentQrReceipt,
  resolvePaymentQrMethod,
  type PaymentQrPageInput,
} from './payment-qr-page'

const page: PaymentQrPageInput = {
  image: 'data:image/png;base64,AA==', size: 264, amount: '¥200.00', tradeNo: 'ORDER1', deadline: '今天 14:35',
  receipt: { method: 'wechat', creditedUsd: 220, bonusUsd: 20 },
}

/** 页面上看得见的字，标签、样式都去掉。 */
function readText(html: string): string {
  return html.slice(html.indexOf('<body>')).replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').trim()
}

describe('scan-to-pay page', () => {
  it('says how to pay, how much, what arrives and until when', () => {
    expect(readText(buildPaymentQrPage(page))).toBe('微信扫码支付 ¥200.00 预计到账 $220.00，含赠送 $20.00 请在 今天 14:35 前完成付款 订单号 ORDER1')
  })

  it('leaves out every line it has no certain number for', () => {
    expect(readText(buildPaymentQrPage({ ...page, amount: null, tradeNo: null, deadline: null, receipt: {} }))).toBe('扫码支付 以付款页为准')
    expect(readText(buildPaymentQrPage({ ...page, receipt: { method: 'alipay', creditedUsd: 1200 } }))).toContain('支付宝扫码支付 ¥200.00 预计到账 $1,200.00 请在')
  })

  it('keeps the policy closed and carries no script, link, form or outside address', () => {
    const html = buildPaymentQrPage(page)
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`)
    expect(html).not.toMatch(/<(?:script|a|form|iframe|object|embed|link|base)\b|\son\w+=|javascript:|https?:/iu)
    // Everything loaded by the page is inlined: Chromium refuses data: navigations over 2 MB.
    expect(encodeURIComponent(html).length).toBeLessThan(100_000)
  })

  it('drops a receipt it cannot trust instead of refusing the payment', () => {
    expect(cleanPaymentQrReceipt(undefined)).toEqual({})
    expect(cleanPaymentQrReceipt({ method: 'paypal', creditedUsd: Number.NaN, bonusUsd: 5 } as never)).toEqual({})
    expect(cleanPaymentQrReceipt({ creditedUsd: '220', bonusUsd: 20 } as never)).toEqual({})
    // 送的不可能比到账的多，也不可能是负的。
    expect(cleanPaymentQrReceipt({ creditedUsd: 20, bonusUsd: 20 })).toEqual({ creditedUsd: 20 })
    expect(cleanPaymentQrReceipt({ creditedUsd: 20, bonusUsd: -1 })).toEqual({ creditedUsd: 20 })
    expect(cleanPaymentQrReceipt({ creditedUsd: Number.POSITIVE_INFINITY })).toEqual({})
  })

  it.each([['wxpay', 'wechat'], ['WeChat Pay', 'wechat'], ['alipay', 'alipay'], ['constructor', undefined], ['', undefined]] as const)('reads the channel %s as %s', (type, method) => {
    expect(resolvePaymentQrMethod(type)).toBe(method)
  })

  it('draws a long payload larger so that its squares stay readable', () => {
    expect(choosePaymentQrSize('weixin://wxpay/bizpayurl?pr=AbCdEfG')).toBe(264)
    expect(choosePaymentQrSize(`https://pay.example.com/?order=${'x'.repeat(200)}`)).toBe(360)
  })

  it.each([264, 360])('balances long order numbers without splitting the selectable text on the %dpx page', (size) => {
    const tradeNo = '2026122812345678901234567890123456789'
    const html = buildPaymentQrPage({ ...page, size, tradeNo })
    expect(html).toContain(`<span>订单号</span><span>${tradeNo}</span>`)
    const numberStyle = html.match(/footer span:last-child\{([^}]*)\}/u)?.[1]
    expect(numberStyle).toContain('user-select:text')
    expect(numberStyle).toContain('word-break:break-all')
    expect(numberStyle).toContain('text-wrap:balance')
  })
})

describe('scan-to-pay page with random inputs', () => {
  it('shows order fields only as text, whatever they contain', () => {
    const tags = (html: string) => html.match(/<[a-z/!][^>]*>/giu)
    const expected = tags(buildPaymentQrPage(page))
    const hostile = fc.oneof(fc.string({ minLength: 1 }), fc.constantFrom('</span><script>alert(1)</script>', '" onerror="x', "'><img src=x>", '<style>*{display:none}</style>'))
    fc.assert(fc.property(hostile, hostile, hostile, (tradeNo, deadline, amount) => {
      // 不管订单号、时间、金额里有什么，标签一个不多一个不少，属性也一个不变。
      expect(tags(buildPaymentQrPage({ ...page, tradeNo, deadline, amount }))).toEqual(expected)
    }))
  })
})
