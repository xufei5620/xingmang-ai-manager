import { paymentQrBackground } from './payment-qr-art'

export type PaymentQrMethod = 'alipay' | 'wechat'

/**
 * 扫码付款页上除了应付以外，另外写给客户看的几行。都由主进程从这一单自己算，不收界面传来的；
 * 只用来显示，哪个算不出、说不准就不给，那一行就不写。
 */
export interface PaymentQrReceipt {
  method?: PaymentQrMethod
  creditedUsd?: number
  bonusUsd?: number
}

export interface PaymentQrPageInput {
  /** qrcode 画好的 PNG，data: 地址。 */
  image: string
  /** 二维码在页面上的边长，见 choosePaymentQrSize。 */
  size: number
  /** 应付多少，已经写成字。null 是这一单没给准数。 */
  amount: string | null
  receipt: PaymentQrReceipt
  tradeNo: string | null
  deadline: string | null
}

const mostCreditedUsd = 10_000_000

// 二维码四周留 4 格白边（国际标准的最低要求），少了有的手机扫不出来。
export const paymentQrQuietZone = 4
// 深蓝跟页面的字一个颜色，跟白底的明暗差够大（约 15:1），扫起来跟纯黑没有区别。
export const paymentQrColor = Object.freeze({ dark: '#16243dff', light: '#ffffffff' })

const methods: Readonly<Record<PaymentQrMethod, { title: string; mark: string }>> = {
  wechat: {
    title: '微信扫码支付',
    mark: '<svg fill="#07C160" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213 0 .163.13.295.29.295a.326.326 0 0 0 .167-.054l1.903-1.114a.864.864 0 0 1 .717-.098 10.16 10.16 0 0 0 2.837.403c.276 0 .543-.027.811-.05-.857-2.578.157-4.972 1.932-6.446 1.703-1.415 3.882-1.98 5.853-1.838-.576-3.583-4.196-6.348-8.596-6.348zM5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178 1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18zm5.34 2.867c-1.797-.052-3.746.512-5.28 1.786-1.72 1.428-2.687 3.72-1.78 6.22.942 2.453 3.666 4.229 6.884 4.229.826 0 1.622-.12 2.361-.336a.722.722 0 0 1 .598.082l1.584.926a.272.272 0 0 0 .14.047c.134 0 .24-.111.24-.247 0-.06-.023-.12-.038-.177l-.327-1.233a.582.582 0 0 1-.023-.156.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088V8.89c-.135-.01-.27-.027-.407-.03zm-2.53 3.274c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.97-.982zm4.844 0c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982z"/></svg>',
  },
  alipay: {
    title: '支付宝扫码支付',
    mark: '<svg fill="#1677FF" viewBox="0 0 24 24" aria-hidden="true"><path d="M19.695 15.07c3.426 1.158 4.203 1.22 4.203 1.22V3.846c0-2.124-1.705-3.845-3.81-3.845H3.914C1.808.001.102 1.722.102 3.846v16.31c0 2.123 1.706 3.845 3.813 3.845h16.173c2.105 0 3.81-1.722 3.81-3.845v-.157s-6.19-2.602-9.315-4.119c-2.096 2.602-4.8 4.181-7.607 4.181-4.75 0-6.361-4.19-4.112-6.949.49-.602 1.324-1.175 2.617-1.497 2.025-.502 5.247.313 8.266 1.317a16.796 16.796 0 0 0 1.341-3.302H5.781v-.952h4.799V6.975H4.77v-.953h5.81V3.591s0-.409.411-.409h2.347v2.84h5.744v.951h-5.744v1.704h4.69a19.453 19.453 0 0 1-1.986 5.06c1.424.52 2.702 1.011 3.654 1.333m-13.81-2.032c-.596.06-1.71.325-2.321.869-1.83 1.608-.735 4.55 2.968 4.55 2.151 0 4.301-1.388 5.99-3.61-2.403-1.182-4.438-2.028-6.637-1.809"/></svg>',
  },
}

const methodsByType: ReadonlyMap<string, PaymentQrMethod> = new Map([
  ['alipay', 'alipay'], ['wxpay', 'wechat'], ['wechat', 'wechat'], ['wechatpay', 'wechat'],
])

/** 站点给的渠道代码是哪一家。认不得的不猜，页面上只写「扫码支付」。 */
export function resolvePaymentQrMethod(type: string): PaymentQrMethod | undefined {
  return methodsByType.get(type.trim().toLowerCase().replace(/[\s_-]/gu, ''))
}

function isMoney(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= mostCreditedUsd
}

/** 只留得住的才留。这几行说错了误导人，但不该因为它们不对就不让客户付款，所以丢掉，不抛错。 */
export function cleanPaymentQrReceipt(receipt: PaymentQrReceipt | undefined): PaymentQrReceipt {
  const method = receipt?.method === 'alipay' || receipt?.method === 'wechat' ? receipt.method : undefined
  const creditedUsd = isMoney(receipt?.creditedUsd) ? receipt.creditedUsd : undefined
  const bonusUsd = creditedUsd !== undefined && isMoney(receipt?.bonusUsd) && receipt.bonusUsd < creditedUsd ? receipt.bonusUsd : undefined
  return Object.freeze({
    ...(method ? { method } : {}),
    ...(creditedUsd === undefined ? {} : { creditedUsd }),
    ...(bonusUsd === undefined ? {} : { bonusUsd }),
  })
}

/** 微信、支付宝自己的付款码都很短，264 像素一格有 6 像素上下；内容长的格子多，画大一些才扫得动。 */
export function choosePaymentQrSize(code: string): number {
  return Buffer.byteLength(code, 'utf8') > 84 ? 360 : 264
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
}

function formatUsd(value: number): string {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/**
 * Static, script-free document. Nothing here comes from the renderer, every value is escaped, and the
 * policy stays at images from data: plus inline styles, so a hostile order field can at most be read as text.
 */
export function buildPaymentQrPage({ image, size, amount, receipt, tradeNo, deadline }: PaymentQrPageInput): string {
  const { method, creditedUsd, bonusUsd } = cleanPaymentQrReceipt(receipt)
  const { title, mark } = method ? methods[method] : { title: '扫码支付', mark: '' }
  const credited = creditedUsd === undefined ? '' : `预计到账 ${formatUsd(creditedUsd)}${bonusUsd === undefined ? '' : `，含赠送 ${formatUsd(bonusUsd)}`}`
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>安全支付 - 星芒AI</title><style>
*{box-sizing:border-box;margin:0}
body{min-height:100vh;display:grid;place-items:center;padding:24px;font:15px/1.6 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;color:#16243d;background:#8fa9bd url("${paymentQrBackground}") 50% 50%/cover fixed;font-variant-numeric:tabular-nums}
main{width:${size + 136}px;max-width:100%;padding:30px 36px 24px;border-radius:26px;background:#fff;text-align:center;box-shadow:0 0 0 1px #14284a14,0 26px 70px #0b1a3352}
h1{display:flex;align-items:center;justify-content:center;gap:9px;font-size:16px;font-weight:500}
h1 svg{width:22px;height:22px}
strong{display:block;margin-top:6px;font-size:42px;line-height:1.25;font-weight:600;letter-spacing:-.5px;overflow-wrap:anywhere}
strong.unsure{font-size:24px;letter-spacing:0;line-height:1.6}
.credited{color:#51627e;font-size:14px}
.code{display:block;width:${size}px;height:${size}px;max-width:100%;margin:20px auto 0;border-radius:20px;background:#fff;box-shadow:0 0 0 1px #14284a1f,0 8px 24px #12294d14}
.until{margin-top:18px}
.until b{font-weight:600}
footer{display:flex;justify-content:space-between;gap:16px;margin-top:20px;padding-top:14px;border-top:1px solid #14284a17;font-size:13px;color:#5d6d87;text-align:right}
footer span:first-child{flex:none}
footer span:last-child{min-width:0;word-break:break-all;overflow-wrap:anywhere;text-wrap:balance;user-select:text}
</style></head><body><main><h1>${mark}${title}</h1>${amount === null ? '<strong class="unsure">以付款页为准</strong>' : `<strong>${escapeHtml(amount)}</strong>`}${credited ? `<p class="credited">${escapeHtml(credited)}</p>` : ''}<img class="code" alt="支付二维码" src="${escapeHtml(image)}">${deadline ? `<p class="until">请在 <b>${escapeHtml(deadline)}</b> 前完成付款</p>` : ''}${tradeNo ? `<footer><span>订单号</span><span>${escapeHtml(tradeNo)}</span></footer>` : ''}</main></body></html>`
}
