import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
}))
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async () => 'data:image/png;base64,AA==') } }))

import fc from 'fast-check'
import QRCode from 'qrcode'
import { createPaymentController } from '../xingmang/panels/host/settings/billing/payment-controller'
import { createAccountWorkGate } from './account-work-gate'
import { createBillingAdapter } from './adapters/billing'
import type { BillingPaymentStore, StoredPayment } from './adapters/billing-payment-store'
import { openSubscriptionCheckout, openTopupCheckout } from './billing-checkout'
import { classifyNetworkFailure } from './network-failure'
import type { NewApiPaymentForm, NewApiTopupInfo, NewApiTopupOrderStatus } from './new-api-client'
import { createPaymentOrderStatusReader } from './payment-status-reader'
import { RealmAccountError } from './realm-account'
import type { RelayTopupCheckout } from './relay-backend'
import {
  PaymentCheckoutRejected,
  applyPageProxyMode,
  buildPaymentWindowTitle,
  createPaymentWindowController,
  detectPaymentWindowTerminalStatus,
  formatPaymentQrAmount,
  formatPaymentQrDeadline,
  isAllowedPaymentNavigationUrl,
  isPaymentWindowReady,
  paymentFollowUpDelayMs,
  paymentFollowUpMaxMs,
  paymentFormLimits,
  paymentPageOpenTimeoutMs,
  paymentWindowShowFallbackMs,
  resolvePaymentAccountOwner,
  resolvePaymentAppLaunchScheme,
  validatePaymentForm,
  validatePaymentUrl,
  waitForPaymentPage,
  type PaymentWindowControllerOptions,
  type PaymentWindowProxyMode,
} from './payment-window'

function paymentForm(overrides: Partial<NewApiPaymentForm> = {}): NewApiPaymentForm {
  return {
    action: 'https://pay.example.com/submit?channel=alipay',
    allowedOrigin: 'https://pay.example.com',
    method: 'POST',
    fields: [
      { name: 'out_trade_no', value: 'XM-20260815-1' },
      { name: 'subject', value: '星芒 AI & 会员 <充值>' },
      { name: 'empty', value: '' },
    ],
    tradeNo: 'XM-20260815-1',
    ...overrides,
  }
}

// 乐风码付收银台画完二维码后跳的那种地址（#1458），付款码那串换成了假的。
const alipayAppLaunchUrl = 'alipays://platformapi/startapp?saId=10000007&clientVersion=3.7.0.0718&qrcode=https%3A%2F%2Fqr.alipay.com%2Ffake'
const weixinAppLaunchUrl = 'weixin://wxpay/bizpayurl?pr=fake'

function createHarness(loadError?: Error, terminalSnapshot = '', options: Pick<PaymentWindowControllerOptions, 'createOrderStatusReader' | 'iconPath' | 'proxyMode' | 'packageSite'> = {}) {
  const windowEvents = new Map<string, (...args: any[]) => void>()
  const webContentsEvents = new Map<string, (...args: any[]) => void>()
  const sessionEvents = new Map<string, (...args: any[]) => void>()
  let destroyed = false
  let minimized = false
  const session = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setProxy: vi.fn(async (_config: { mode: string }) => undefined),
    on: vi.fn((name: string, handler: (...args: any[]) => void) => sessionEvents.set(name, handler)),
  }
  const webContents = {
    session,
    setWindowOpenHandler: vi.fn(),
    on: vi.fn((name: string, handler: (...args: any[]) => void) => webContentsEvents.set(name, handler)),
    executeJavaScript: vi.fn(async () => terminalSnapshot),
  }
  const window = {
    webContents,
    once: vi.fn((name: string, handler: (...args: any[]) => void) => windowEvents.set(name, handler)),
    on: vi.fn((name: string, handler: (...args: any[]) => void) => windowEvents.set(name, handler)),
    loadURL: vi.fn(async (_url: string, _options?: {
      extraHeaders?: string
      postData?: Array<{ bytes: Buffer }>
    }) => {
      if (loadError) throw loadError
      windowEvents.get('ready-to-show')?.()
    }),
    isDestroyed: vi.fn(() => destroyed),
    isMinimized: vi.fn(() => minimized),
    center: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(() => {
      destroyed = true
      windowEvents.get('closed')?.()
    }),
    destroy: vi.fn(() => {
      destroyed = true
      windowEvents.get('closed')?.()
    }),
    setTitle: vi.fn(),
  }
  const createWindow = vi.fn(() => window as never)
  const onBlockedNavigation = vi.fn()
  const onTerminalState = vi.fn()
  const controller = createPaymentWindowController({ createWindow, onBlockedNavigation, onTerminalState, ...options })
  return {
    controller,
    createWindow,
    onBlockedNavigation,
    onTerminalState,
    session,
    sessionEvents,
    webContents,
    webContentsEvents,
    window,
    windowEvents,
  }
}

const inWindow = { afterClose: false }
const afterClose = { afterClose: true }

beforeEach(() => vi.clearAllMocks())
afterEach(() => vi.useRealTimers())

describe('validatePaymentForm', () => {
  it('builds an encoded POST body and an exact-origin allowlist', () => {
    const result = validatePaymentForm(paymentForm())

    expect(result.action).toBe('https://pay.example.com/submit?channel=alipay')
    expect(result.encodedBody).toBe(
      'out_trade_no=XM-20260815-1&subject=%E6%98%9F%E8%8A%92+AI+%26+%E4%BC%9A%E5%91%98+%3C%E5%85%85%E5%80%BC%3E&empty=',
    )
    expect([...result.allowedOrigins]).toEqual([
      'https://xm.solov.cc',
      'https://pay.example.com',
    ])
    expect(result.allowedHostSuffixes).toEqual([])
  })

  it('grants Alipay cashier hosts only to a form posted to the official Alipay gateway', () => {
    const result = validatePaymentForm(paymentForm({
      action: 'https://openapi.alipay.com/gateway.do?charset=utf-8',
      allowedOrigin: 'https://openapi.alipay.com',
    }))
    expect([...result.allowedOrigins]).toEqual(['https://xm.solov.cc', 'https://openapi.alipay.com'])
    expect(result.allowedHostSuffixes).toEqual(['.alipay.com'])
  })

  it.each([
    ['plain HTTP', { action: 'http://pay.example.com/submit', allowedOrigin: 'http://pay.example.com' }],
    ['URL credentials', { action: 'https://user:pass@pay.example.com/submit' }],
    ['URL fragment', { action: 'https://pay.example.com/submit#callback' }],
    ['non-POST method', { method: 'GET' as never }],
    ['origin mismatch', { allowedOrigin: 'https://attacker.example' }],
    ['origin with a path', { allowedOrigin: 'https://pay.example.com/not-an-origin' }],
  ])('rejects %s', (_name, overrides) => {
    // 归成校验没过这一类，下单那两个 IPC 才认得出、换成给客户看的那句（#1100 第5条）。
    expect(() => validatePaymentForm(paymentForm(overrides))).toThrow(PaymentCheckoutRejected)
  })

  it('enforces field count, names, individual values, total payload and trade number limits', () => {
    expect(() => validatePaymentForm(paymentForm({ fields: [] }))).toThrow('字段数量')
    expect(() => validatePaymentForm(paymentForm({
      fields: Array.from({ length: paymentFormLimits.fieldCount + 1 }, (_, index) => ({
        name: `field${index}`,
        value: 'x',
      })),
    }))).toThrow('字段数量')
    expect(() => validatePaymentForm(paymentForm({
      fields: [{ name: 'bad[name]', value: 'x' }],
    }))).toThrow('字段名称')
    expect(() => validatePaymentForm(paymentForm({
      fields: [{ name: 'value', value: 'x'.repeat(paymentFormLimits.fieldValueLength + 1) }],
    }))).toThrow('字段内容')
    expect(() => validatePaymentForm(paymentForm({
      fields: Array.from({ length: 17 }, (_, index) => ({
        name: `field${index}`,
        value: 'x'.repeat(paymentFormLimits.fieldValueLength),
      })),
    }))).toThrow('安全上限')
    expect(() => validatePaymentForm(paymentForm({
      fields: Array.from({ length: 15 }, (_, index) => ({
        name: `field${index}`,
        value: '<'.repeat(paymentFormLimits.fieldValueLength),
      })),
    }))).toThrow('编码后内容超过安全上限')
    expect(() => validatePaymentForm(paymentForm({
      tradeNo: 'x'.repeat(paymentFormLimits.tradeNoLength + 1),
    }))).toThrow('订单号')
  })
})

describe('validatePaymentUrl', () => {
  it('accepts credential-free HTTPS checkout URLs and keeps an exact-origin allowlist', () => {
    const result = validatePaymentUrl('https://checkout.example.com/session#token=opaque')
    expect(result.url).toBe('https://checkout.example.com/session#token=opaque')
    expect([...result.allowedOrigins]).toEqual(['https://xm.solov.cc', 'https://checkout.example.com'])
    expect(result.allowedHostSuffixes).toEqual([])
  })

  it('lets an official Alipay gateway URL continue onto Alipay-owned cashier hosts only', () => {
    const result = validatePaymentUrl('https://openapi.alipay.com/gateway.do?charset=utf-8&method=alipay.trade.page.pay')
    expect([...result.allowedOrigins]).toEqual(['https://xm.solov.cc', 'https://openapi.alipay.com'])
    expect(result.allowedHostSuffixes).toEqual(['.alipay.com'])
  })

  it.each([
    'https://openapi.alipay.com.evil.test/gateway.do',
    'https://checkout.alipay.com.example.com/gateway.do',
    'https://evilalipay.com/gateway.do',
  ])('does not treat a look-alike gateway as Alipay: %s', (url) => {
    expect(validatePaymentUrl(url).allowedHostSuffixes).toEqual([])
  })

  it.each([
    'http://checkout.example.com/session',
    'https://user:pass@checkout.example.com/session',
    'javascript:alert(1)',
  ])('rejects an unsafe checkout URL: %s', (url) => {
    expect(() => validatePaymentUrl(url)).toThrow('支付地址')
    expect(() => validatePaymentUrl(url)).toThrow(PaymentCheckoutRejected)
  })
})

describe('payment navigation policy', () => {
  const origins = new Set(['https://xm.solov.cc', 'https://pay.example.com'])

  it('allows only credential-free HTTPS URLs on exact origins', () => {
    expect(isAllowedPaymentNavigationUrl('https://xm.solov.cc/console/topup', origins)).toBe(true)
    expect(isAllowedPaymentNavigationUrl('https://pay.example.com/result?id=1', origins)).toBe(true)
    expect(isAllowedPaymentNavigationUrl('https://user@pay.example.com/result', origins)).toBe(false)
    expect(isAllowedPaymentNavigationUrl('http://pay.example.com/result', origins)).toBe(false)
    expect(isAllowedPaymentNavigationUrl('https://pay.example.com.evil.test/', origins)).toBe(false)
    expect(isAllowedPaymentNavigationUrl('javascript:alert(1)', origins)).toBe(false)
  })

  it('never lets the Alipay or WeChat app-launch links through', () => {
    expect(isAllowedPaymentNavigationUrl(alipayAppLaunchUrl, origins)).toBe(false)
    expect(isAllowedPaymentNavigationUrl(weixinAppLaunchUrl, origins)).toBe(false)
    expect(isAllowedPaymentNavigationUrl(alipayAppLaunchUrl, origins, ['.alipay.com'])).toBe(false)
  })

  it('keeps Alipay cashier hosts blocked unless the window started on the official gateway', () => {
    expect(isAllowedPaymentNavigationUrl('https://unitradeprod.alipay.com/acq/cashierReturn.htm', origins)).toBe(false)
    expect(isAllowedPaymentNavigationUrl('https://excashier.alipay.com/standard/auth.htm', origins)).toBe(false)
  })

  it('allows Alipay-owned HTTPS hosts on the default port when the gateway suffix is granted', () => {
    const suffixes = ['.alipay.com']
    expect(isAllowedPaymentNavigationUrl('https://unitradeprod.alipay.com/acq/cashierReturn.htm', origins, suffixes)).toBe(true)
    expect(isAllowedPaymentNavigationUrl('https://excashier.alipay.com/standard/auth.htm?payOrderId=1', origins, suffixes)).toBe(true)
    expect(isAllowedPaymentNavigationUrl('https://EXCASHIER.ALIPAY.COM/standard/auth.htm', origins, suffixes)).toBe(true)
    expect(isAllowedPaymentNavigationUrl('http://excashier.alipay.com/standard/auth.htm', origins, suffixes)).toBe(false)
    expect(isAllowedPaymentNavigationUrl('https://excashier.alipay.com:8443/standard/auth.htm', origins, suffixes)).toBe(false)
    expect(isAllowedPaymentNavigationUrl('https://user:pass@excashier.alipay.com/', origins, suffixes)).toBe(false)
    expect(isAllowedPaymentNavigationUrl('https://evilalipay.com/', origins, suffixes)).toBe(false)
    expect(isAllowedPaymentNavigationUrl('https://excashier.alipay.com.evil.test/', origins, suffixes)).toBe(false)
    expect(isAllowedPaymentNavigationUrl('https://attacker.example/', origins, suffixes)).toBe(false)
  })

  it('never allows a host outside the granted suffix with random inputs', () => {
    fc.assert(fc.property(fc.domain(), (host) => {
      const lower = host.toLowerCase()
      fc.pre(lower !== 'alipay.com' && !lower.endsWith('.alipay.com'))
      return !isAllowedPaymentNavigationUrl(`https://${host}/pay`, new Set<string>(), ['.alipay.com'])
    }))
  })

  it('names only the scheme of an Alipay or WeChat app-launch link', () => {
    expect(resolvePaymentAppLaunchScheme(alipayAppLaunchUrl)).toBe('alipays')
    expect(resolvePaymentAppLaunchScheme('alipay://platformapi/startapp?saId=10000007')).toBe('alipay')
    expect(resolvePaymentAppLaunchScheme(weixinAppLaunchUrl)).toBe('weixin')
    expect(resolvePaymentAppLaunchScheme('ALIPAYS://platformapi/startapp')).toBe('alipays')
  })

  it('treats every other blocked address as an unexpected navigation', () => {
    expect(resolvePaymentAppLaunchScheme('https://attacker.example/')).toBeNull()
    expect(resolvePaymentAppLaunchScheme('https://qr.alipay.com/abc')).toBeNull()
    expect(resolvePaymentAppLaunchScheme('alipays.evil.test://x')).toBeNull()
    expect(resolvePaymentAppLaunchScheme('javascript:alert(1)')).toBeNull()
    expect(resolvePaymentAppLaunchScheme('file:///C:/Windows/System32/calc.exe')).toBeNull()
    expect(resolvePaymentAppLaunchScheme('not a url')).toBeNull()
  })
})

describe('payment window title', () => {
  // #1069 第4条：付款地址是后端给的，标题带上实际所在的域名，客户才看得出在哪个网站上付钱。
  it('names the host of a third-party payment page, port included', () => {
    expect(buildPaymentWindowTitle('https://pay.example.com/submit?channel=alipay&sign=private'))
      .toBe('安全支付 - 星芒AI（当前网页：pay.example.com）')
    expect(buildPaymentWindowTitle('https://pay.example.com:8443/submit'))
      .toBe('安全支付 - 星芒AI（当前网页：pay.example.com:8443）')
  })

  it('shows look-alike international domains in their punycode form', () => {
    expect(buildPaymentWindowTitle('https://例子.测试/pay'))
      .toBe('安全支付 - 星芒AI（当前网页：xn--fsqu00a.xn--0zwm56d）')
  })

  it('keeps the plain title for the package site, the drawn QR page and unparsable addresses', () => {
    expect(buildPaymentWindowTitle('https://api.solov.cc/payment/return', 'api')).toBe('安全支付 - 星芒AI')
    for (const url of [
      'https://xm.solov.cc/console/topup',
      'data:text/html;charset=utf-8,%3Ctitle%3E',
      'not a url',
    ]) expect(buildPaymentWindowTitle(url)).toBe('安全支付 - 星芒AI')
  })
})

describe.each([
  [undefined, 'xm', 'api'],
  ['xm', 'xm', 'api'],
  ['api', 'api', 'xm'],
] as const)('payment isolation for package %s', (packageSite, own, other) => {
  const account = `https://${own}.solov.cc`
  const foreign = `https://${other}.solov.cc`

  it('only hides the host of the exact package origin', () => {
    expect(buildPaymentWindowTitle(`${account}/return`, packageSite)).toBe('安全支付 - 星芒AI')
    for (const origin of [foreign, `${account}:8443`]) {
      expect(buildPaymentWindowTitle(origin, packageSite)).toBe(`安全支付 - 星芒AI（当前网页：${new URL(origin).host}）`)
    }
  })

  it('only grants the package origin and the provider for GET and POST with random return paths', () => {
    const provider = 'https://pay.example.com'
    const url = validatePaymentUrl(`${provider}/checkout`, packageSite)
    const form = validatePaymentForm(paymentForm(), packageSite)
    for (const checkout of [url, form]) {
      expect([...checkout.allowedOrigins]).toEqual([account, provider])
      fc.assert(fc.property(fc.string(), (path) => {
        const suffix = `/payment/return?q=${encodeURIComponent(path)}`
        return isAllowedPaymentNavigationUrl(account + suffix, checkout.allowedOrigins)
          && !isAllowedPaymentNavigationUrl(foreign + suffix, checkout.allowedOrigins)
      }))
    }
  })

  it.each(['form', 'url', 'qr'])('isolates %s callbacks, redirects, popups and committed titles', async (kind) => {
    const harness = createHarness(undefined, '', { packageSite })
    if (kind === 'form') await harness.controller.open(paymentForm())
    else if (kind === 'url') await harness.controller.openUrl('https://openapi.alipay.com/gateway.do')
    else await harness.controller.openQrCode(qrPayment())

    for (const name of ['will-navigate', 'will-redirect']) {
      const navigate = harness.webContentsEvents.get(name)!
      const allowed = { preventDefault: vi.fn() }
      navigate(allowed, `${account}/payment/return`)
      if (kind === 'form') navigate(allowed, 'https://pay.example.com/result')
      if (kind === 'url') navigate(allowed, 'https://excashier.alipay.com/result')
      expect(allowed.preventDefault).not.toHaveBeenCalled()
      const blocked = { preventDefault: vi.fn() }
      navigate(blocked, `${foreign}/payment/return`)
      expect(blocked.preventDefault).toHaveBeenCalledOnce()
    }
    const popup = harness.webContents.setWindowOpenHandler.mock.calls[0]![0]
    expect(popup({ url: account })).toEqual({ action: 'deny' })
    expect(popup({ url: foreign })).toEqual({ action: 'deny' })
    expect(harness.onBlockedNavigation).toHaveBeenCalledTimes(3)
    expect(harness.onBlockedNavigation).toHaveBeenLastCalledWith(foreign)
    harness.webContentsEvents.get('did-navigate')!({}, account)
    expect(harness.window.setTitle).toHaveBeenLastCalledWith('安全支付 - 星芒AI')
    harness.webContentsEvents.get('did-navigate')!({}, foreign)
    expect(harness.window.setTitle).toHaveBeenLastCalledWith(`安全支付 - 星芒AI（当前网页：${other}.solov.cc）`)
    harness.controller.destroy()
  })

  it('keeps checkouts on the package site working through billing prevalidation', async () => {
    const target = `${account}/payment/checkout`
    const link = createHarness(undefined, '', { packageSite })
    await openSubscriptionCheckout({ kind: 'url', url: target, tradeNo: null, expiresAt: null }, link.controller)
    expect(link.window.loadURL).toHaveBeenCalledWith(target, undefined)
    expect(link.createWindow).toHaveBeenCalledWith(expect.objectContaining({ title: '安全支付 - 星芒AI' }))
    link.controller.destroy()
    const form = createHarness(undefined, '', { packageSite })
    await openTopupCheckout(paymentForm({ action: target, allowedOrigin: account }), form.controller)
    expect(form.window.loadURL).toHaveBeenCalledWith(target, expect.objectContaining({ postData: expect.any(Array) }))
    form.controller.destroy()
  })

  it('never treats the other account site as a checkout provider', async () => {
    const harness = createHarness(undefined, '', { packageSite })
    for (const origin of [foreign, `https://${other}-direct.solov.cc`, `${foreign}.:8443`]) {
      const action = `${origin}/checkout`
      await expect(harness.controller.openUrl(action)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
      await expect(harness.controller.open(paymentForm({ action, allowedOrigin: origin }))).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    }
    expect(harness.createWindow).not.toHaveBeenCalled()
  })
})

describe('payment terminal-state detection', () => {
  it.each([
    ['订单已超时', 'expired'],
    ['二维码过期\n请重新下单', 'expired'],
    ['交易已关闭', 'expired'],
    ['支付失败', 'failed'],
  ] as const)('maps %s to %s', (snapshot, status) => {
    expect(detectPaymentWindowTerminalStatus(snapshot)).toBe(status)
  })

  it('does not treat countdown guidance as a terminal state', () => {
    expect(detectPaymentWindowTerminalStatus('请在 5 分钟内支付，超时后订单将关闭')).toBeNull()
    expect(detectPaymentWindowTerminalStatus([
      '支付剩余时间',
      '04:59',
      '超时订单将自动关闭',
      '支付超时后，请重新创建订单',
    ].join('\n'))).toBeNull()
    expect(detectPaymentWindowTerminalStatus(null)).toBeNull()
  })

  it('treats a real zero countdown as expired even when the page only shows guidance', () => {
    expect(detectPaymentWindowTerminalStatus([
      '支付剩余时间',
      '00:00',
      '支付超时后，请重新创建订单',
    ].join('\n'))).toBe('expired')
  })

  it('arms terminal detection only after a real countdown replaces the loading placeholder', () => {
    expect(isPaymentWindowReady('支付剩余时间 Na:Na')).toBe(false)
    expect(isPaymentWindowReady('支付剩余时间 04:59')).toBe(true)
    expect(isPaymentWindowReady('剩余 4 分 59 秒')).toBe(true)
  })
})

// D51：历史账号微信扫码那一页由星芒自己画，到期时间按本机时间写，币种不写代码。
describe('drawn QR payment page wording', () => {
  const now = new Date(2026, 10, 9, 14, 5).getTime()

  it('writes the deadline in local time with the same day words as the rest of the app', () => {
    expect(formatPaymentQrDeadline(new Date(2026, 10, 9, 14, 35).toISOString(), now)).toBe('今天 14:35')
    // 秒数舍掉：14:35:59 到期也写 14:35，不把时间说晚。
    expect(formatPaymentQrDeadline(new Date(2026, 10, 9, 14, 35, 59).toISOString(), now)).toBe('今天 14:35')
    expect(formatPaymentQrDeadline(new Date(2026, 10, 9, 9, 3).toISOString(), now)).toBe('今天 09:03')
  })

  it('names the date when the deadline falls on another day instead of calling it today', () => {
    const lateEvening = new Date(2026, 10, 9, 23, 50).getTime()
    expect(formatPaymentQrDeadline(new Date(2026, 10, 10, 0, 20).toISOString(), lateEvening)).toBe('11月10日 00:20')
    const newYearsEve = new Date(2026, 11, 31, 23, 50).getTime()
    expect(formatPaymentQrDeadline(new Date(2027, 0, 1, 0, 20).toISOString(), newYearsEve)).toBe('2027年1月1日 00:20')
  })

  it('leaves the deadline out when the time cannot be read', () => {
    expect(formatPaymentQrDeadline('not a time', now)).toBeNull()
  })

  it('writes yuan for CNY and keeps any other currency code as it is', () => {
    expect(formatPaymentQrAmount(12, 'CNY')).toBe('¥12.00')
    expect(formatPaymentQrAmount(10.2, 'USD')).toBe('$10.20')
    expect(formatPaymentQrAmount(10.2, 'EUR')).toBe('10.20 EUR')
  })

  it('draws the amount in yuan and the local deadline instead of the raw UTC timestamp', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const harness = createHarness()
    const expiresAt = new Date(2026, 10, 9, 14, 35).toISOString()
    await harness.controller.openQrCode({ ...qrPayment(), amount: 12, expiresAt })
    const loaded = harness.window.loadURL.mock.calls[0]![0]
    const html = decodeURIComponent(loaded.slice(loaded.indexOf(',') + 1))
    expect(html).toContain('<strong>¥12.00</strong>')
    expect(html).toContain('<span>订单号</span><span>sub2-qr-1</span>')
    expect(html).toContain('请在 <b>今天 14:35</b> 前完成付款')
    expect(html).not.toContain('有效期至')
    expect(html).not.toContain('CNY')
    expect(html).not.toContain(expiresAt)
    harness.controller.destroy()
  })

  it('draws no deadline line when the order carries no expiry', async () => {
    const harness = createHarness()
    await harness.controller.openQrCode(qrPayment())
    const loaded = harness.window.loadURL.mock.calls[0]![0]
    const html = decodeURIComponent(loaded.slice(loaded.indexOf(',') + 1))
    expect(html).toContain('<strong>¥1.00</strong>')
    expect(html).not.toContain('前完成付款')
    harness.controller.destroy()
  })

  it('keeps the QR code and order number but shows no guessed amount or currency for an unpriced order', async () => {
    const harness = createHarness()
    const { code, tradeNo, expiresAt } = qrPayment()
    await harness.controller.openQrCode({ code, tradeNo, expiresAt, priceUnknown: true })
    const loaded = harness.window.loadURL.mock.calls[0]![0]
    const html = decodeURIComponent(loaded.slice(loaded.indexOf(',') + 1))
    expect(html).toContain('>以付款页为准</strong>')
    expect(html).toContain('<span>订单号</span><span>sub2-qr-1</span>')
    expect(html).toContain('alt="支付二维码" src="data:image/png;base64,AA=="')
    expect(html).not.toMatch(/0\.00|CNY|¥|到账/)
    expect(html).not.toContain(code)
    harness.controller.destroy()
  })

  it('writes the channel, the credit and the bonus of this order, and draws the code with a full quiet zone', async () => {
    const harness = createHarness()
    vi.mocked(QRCode.toDataURL).mockClear()
    await harness.controller.openQrCode({ ...qrPayment(), amount: 200, receipt: { method: 'wechat', creditedUsd: 220, bonusUsd: 20 } })
    const loaded = harness.window.loadURL.mock.calls[0]![0]
    const html = decodeURIComponent(loaded.slice(loaded.indexOf(',') + 1))
    expect(html).toContain('微信扫码支付')
    expect(html).toContain('预计到账 $220.00，含赠送 $20.00')
    expect(vi.mocked(QRCode.toDataURL).mock.calls[0]?.[1]).toMatchObject({ margin: 4, errorCorrectionLevel: 'M' })
    harness.controller.destroy()
  })

  it('does not accept prices mixed with the missing-price flag or an unsafe unpriced QR code', async () => {
    const harness = createHarness()
    const { code, tradeNo, expiresAt } = qrPayment()
    const unknown = { code, tradeNo, expiresAt, priceUnknown: true }
    for (const invalid of [
      { ...unknown, amount: 0 },
      { ...unknown, currency: 'USD' },
      { ...qrPayment(), priceUnknown: true },
      { ...unknown, code: 'file:///payment.html' },
      { ...unknown, tradeNo: 'x'.repeat(256) },
      { ...unknown, expiresAt: 'bad-date' },
    ]) {
      await expect(harness.controller.openQrCode(invalid as never)).rejects.toBeInstanceOf(PaymentCheckoutRejected)
    }
    expect(harness.createWindow).not.toHaveBeenCalled()
  })

  it('does not mistake a midnight deadline line for a finished countdown', () => {
    const page = ['安全支付 - 星芒AI', '扫码支付', '金额：12.00 元', '订单号：sub2-qr-1', '请在今天 00:00 前完成付款'].join('\n')
    expect(detectPaymentWindowTerminalStatus(page)).toBeNull()
  })
})

describe('createPaymentWindowController', () => {
  it('opens a validated GET checkout URL without a POST body', async () => {
    const harness = createHarness()
    await harness.controller.openUrl('https://checkout.example.com/session#token=opaque')

    expect(harness.window.loadURL).toHaveBeenCalledWith(
      'https://checkout.example.com/session#token=opaque',
      undefined,
    )
    const navigationHandler = harness.webContentsEvents.get('will-navigate')!
    const allowedEvent = { preventDefault: vi.fn() }
    navigationHandler(allowedEvent, 'https://checkout.example.com/complete')
    expect(allowedEvent.preventDefault).not.toHaveBeenCalled()
  })

  it('submits the form without generating executable HTML or JavaScript', async () => {
    const harness = createHarness(undefined, '', { iconPath: '/app/assets/brand/v3/app-icon.png' })
    const parent = {} as never

    await harness.controller.open(paymentForm(), parent)

    expect(harness.createWindow).toHaveBeenCalledWith(expect.objectContaining({
      parent,
      show: false,
      title: '安全支付 - 星芒AI（当前网页：pay.example.com）',
      icon: '/app/assets/brand/v3/app-icon.png',
      webPreferences: expect.objectContaining({
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
      }),
    }))
    // Modal would disable the main window on Windows and turn the window into a
    // close-button-less sheet on macOS; the in-app close button must stay usable.
    expect(harness.createWindow).toHaveBeenCalledWith(expect.not.objectContaining({ modal: expect.anything() }))
    expect(harness.window.loadURL).toHaveBeenCalledOnce()
    const [target, options] = harness.window.loadURL.mock.calls[0]!
    if (!options?.postData) throw new Error('expected POST load options')
    expect(target).toBe('https://pay.example.com/submit?channel=alipay')
    expect(options.extraHeaders).toContain('application/x-www-form-urlencoded')
    expect(options.postData).toHaveLength(1)
    expect(options.postData[0].bytes.toString('utf8')).toContain('subject=%E6%98%9F%E8%8A%92')
    expect(harness.window.center).toHaveBeenCalledOnce()
    expect(harness.window.show).toHaveBeenCalledOnce()
    expect(harness.window.focus).toHaveBeenCalledOnce()
    const pageTitleEvent = { preventDefault: vi.fn() }
    harness.windowEvents.get('page-title-updated')?.(pageTitleEvent)
    expect(pageTitleEvent.preventDefault).toHaveBeenCalledOnce()
    expect(harness.window.setTitle).toHaveBeenCalledWith('安全支付 - 星芒AI（当前网页：pay.example.com）')
    expect(harness.controller.isOpen()).toBe(true)
  })

  it('retitles the window with the committed host after every navigation and keeps page titles out', async () => {
    const harness = createHarness()
    await harness.controller.openUrl('https://checkout.example.com/session')
    expect(harness.createWindow).toHaveBeenCalledWith(expect.objectContaining({
      title: '安全支付 - 星芒AI（当前网页：checkout.example.com）',
    }))
    const navigated = harness.webContentsEvents.get('did-navigate')!
    const pageTitleUpdated = harness.windowEvents.get('page-title-updated')!

    navigated({}, 'https://xm.solov.cc/console/topup')
    expect(harness.window.setTitle).toHaveBeenLastCalledWith('安全支付 - 星芒AI')
    pageTitleUpdated({ preventDefault: vi.fn() })
    expect(harness.window.setTitle).toHaveBeenLastCalledWith('安全支付 - 星芒AI')

    navigated({}, 'https://checkout.example.com/complete?id=1')
    expect(harness.window.setTitle).toHaveBeenLastCalledWith('安全支付 - 星芒AI（当前网页：checkout.example.com）')
    const pageTitleEvent = { preventDefault: vi.fn() }
    pageTitleUpdated(pageTitleEvent)
    expect(pageTitleEvent.preventDefault).toHaveBeenCalledOnce()
    expect(harness.window.setTitle).toHaveBeenLastCalledWith('安全支付 - 星芒AI（当前网页：checkout.example.com）')
  })

  it('keeps the drawn QR page title free of any host', async () => {
    const harness = createHarness()
    await harness.controller.openQrCode(qrPayment())
    expect(harness.createWindow).toHaveBeenCalledWith(expect.objectContaining({ title: '安全支付 - 星芒AI' }))
    harness.webContentsEvents.get('did-navigate')!({}, harness.window.loadURL.mock.calls[0]![0])
    harness.windowEvents.get('page-title-updated')!({ preventDefault: vi.fn() })
    expect(harness.window.setTitle.mock.calls.every(([title]) => title === '安全支付 - 星芒AI')).toBe(true)
  })

  // 付款页上的字只说明这个窗口用不着了，不说明钱没扣：报「窗口已关闭」，不报「支付已超时」（那句说不会再扣钱）。
  it('closes the window when the provider page expires, reporting it as closed rather than expired', async () => {
    const harness = createHarness(undefined, '支付剩余时间\n00:00\n支付超时后，请重新创建订单')

    await harness.controller.open(paymentForm())
    await vi.waitFor(() => expect(harness.onTerminalState).toHaveBeenCalledWith({
      status: 'closed',
      tradeNo: 'XM-20260815-1',
    }, { afterClose: false, autoClosed: 'page-expired' }))
    expect(harness.onTerminalState).toHaveBeenCalledOnce()
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.window.close).not.toHaveBeenCalled()
    expect(harness.window.destroy.mock.invocationCallOrder[0]).toBeLessThan(
      harness.onTerminalState.mock.invocationCallOrder[0]!,
    )
    expect(harness.controller.isOpen()).toBe(false)
  })

  it('keeps a newly opened payment page alive while its countdown is still Na:Na', async () => {
    const harness = createHarness(undefined, 'Na:Na 支付超时')

    await harness.controller.open(paymentForm())
    await vi.waitFor(() => expect(harness.webContents.executeJavaScript).toHaveBeenCalled())
    expect(harness.onTerminalState).not.toHaveBeenCalled()
    expect(harness.window.destroy).not.toHaveBeenCalled()
    expect(harness.controller.isOpen()).toBe(true)
  })

  it('reports a user-closed payment window with its matching trade number', async () => {
    const harness = createHarness()

    await harness.controller.open(paymentForm())
    harness.window.close()

    expect(harness.onTerminalState).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).toHaveBeenCalledWith({
      status: 'closed',
      tradeNo: 'XM-20260815-1',
    }, inWindow)
    expect(harness.controller.isOpen()).toBe(false)
  })

  it('denies permissions, device access, downloads and every popup', async () => {
    const harness = createHarness()
    await harness.controller.open(paymentForm())

    const callback = vi.fn()
    harness.session.setPermissionRequestHandler.mock.calls[0]?.[0]({}, 'notifications', callback)
    expect(callback).toHaveBeenCalledWith(false)
    expect(harness.session.setPermissionCheckHandler.mock.calls[0]?.[0]()).toBe(false)
    expect(harness.session.setDevicePermissionHandler.mock.calls[0]?.[0]()).toBe(false)

    const downloadEvent = { preventDefault: vi.fn() }
    harness.sessionEvents.get('will-download')?.(downloadEvent)
    expect(downloadEvent.preventDefault).toHaveBeenCalledOnce()

    const popupHandler = harness.webContents.setWindowOpenHandler.mock.calls[0]?.[0]
    expect(popupHandler({ url: 'https://pay.example.com/next' })).toEqual({ action: 'deny' })
    expect(popupHandler({ url: 'https://attacker.example/' })).toEqual({ action: 'deny' })
    expect(harness.onBlockedNavigation).toHaveBeenCalledWith('https://attacker.example/')
  })

  // 代理 PX-2：星芒替客户改了直连只改默认会话，付款窗口的新分区要自己照着改，不然走回关掉的代理。
  it('connects the payment session directly before loading when the app has bypassed a dead proxy', async () => {
    const harness = createHarness(undefined, '', { proxyMode: () => 'direct' })
    await harness.controller.open(paymentForm())

    expect(harness.session.setProxy).toHaveBeenCalledExactlyOnceWith({ mode: 'direct' })
    expect(harness.window.loadURL).toHaveBeenCalledOnce()
    expect(harness.session.setProxy.mock.invocationCallOrder[0]).toBeLessThan(
      harness.window.loadURL.mock.invocationCallOrder[0]!,
    )
    // Only the connection mode changes; the window keeps denying everything else.
    const callback = vi.fn()
    harness.session.setPermissionRequestHandler.mock.calls[0]?.[0]({}, 'notifications', callback)
    expect(callback).toHaveBeenCalledWith(false)
    const blockedEvent = { preventDefault: vi.fn() }
    harness.webContentsEvents.get('will-navigate')!(blockedEvent, 'https://attacker.example/')
    expect(blockedEvent.preventDefault).toHaveBeenCalledOnce()
  })

  it('follows the system proxy by default and re-reads the connection mode for every payment window', async () => {
    const fallback = createHarness()
    await fallback.controller.openUrl('https://checkout.example.com/session')
    expect(fallback.session.setProxy).toHaveBeenCalledExactlyOnceWith({ mode: 'system' })

    const first = createHarness()
    const second = createHarness()
    let mode: PaymentWindowProxyMode = 'direct'
    const controller = createPaymentWindowController({
      createWindow: vi.fn().mockReturnValueOnce(first.window).mockReturnValueOnce(second.window),
      proxyMode: () => mode,
    })
    await controller.openUrl('https://pay.example.com/first')
    // The proxy software came back and the app returned to the system proxy.
    mode = 'system'
    await controller.openUrl('https://pay.example.com/second')
    expect(first.session.setProxy).toHaveBeenCalledExactlyOnceWith({ mode: 'direct' })
    expect(second.session.setProxy).toHaveBeenCalledExactlyOnceWith({ mode: 'system' })
    controller.destroy()
  })

  it('applies a page connection mode without ever failing the open', async () => {
    const target = { setProxy: vi.fn(async (_config: Electron.ProxyConfig) => undefined) }
    await applyPageProxyMode(target, 'direct')
    expect(target.setProxy).toHaveBeenCalledExactlyOnceWith({ mode: 'direct' })

    target.setProxy.mockRejectedValueOnce(new Error('setProxy failed'))
    await expect(applyPageProxyMode(target, 'system')).resolves.toBeUndefined()
    target.setProxy.mockImplementationOnce(() => { throw new Error('session gone') })
    await expect(applyPageProxyMode(target, 'system')).resolves.toBeUndefined()
  })

  it('still opens the payment page when the connection mode cannot be applied', async () => {
    const harness = createHarness(undefined, '', { proxyMode: () => 'direct' })
    harness.session.setProxy.mockRejectedValueOnce(new Error('setProxy failed'))

    await harness.controller.open(paymentForm())

    expect(harness.window.loadURL).toHaveBeenCalledOnce()
    expect(harness.controller.isOpen()).toBe(true)
  })

  it('never loads a window that was replaced or destroyed while its connection mode was being applied', async () => {
    const pendingProxy = deferred<undefined>()
    const first = createHarness()
    const second = createHarness()
    first.session.setProxy.mockReturnValueOnce(pendingProxy.promise)
    const controller = createPaymentWindowController({
      createWindow: vi.fn().mockReturnValueOnce(first.window).mockReturnValueOnce(second.window),
      proxyMode: () => 'direct',
    })
    const firstOpening = controller.openUrl('https://pay.example.com/old', undefined, 'old')
    await controller.openUrl('https://pay.example.com/new', undefined, 'new')
    pendingProxy.resolve(undefined)
    await expect(firstOpening).resolves.toBeUndefined()

    expect(first.window.loadURL).not.toHaveBeenCalled()
    expect(first.window.destroy).toHaveBeenCalledOnce()
    expect(second.window.loadURL).toHaveBeenCalledOnce()
    expect(controller.isOpen()).toBe(true)

    const destroyedProxy = deferred<undefined>()
    const third = createHarness(undefined, '', { proxyMode: () => 'direct' })
    third.session.setProxy.mockReturnValueOnce(destroyedProxy.promise)
    const opening = third.controller.open(paymentForm())
    // Switching accounts or quitting destroys the window before the page starts.
    third.controller.destroy()
    destroyedProxy.resolve(undefined)
    await expect(opening).resolves.toBeUndefined()
    expect(third.window.loadURL).not.toHaveBeenCalled()
    expect(third.controller.isOpen()).toBe(false)
  })

  it('blocks cross-origin navigation and redirects while allowing both exact origins', async () => {
    const harness = createHarness()
    await harness.controller.open(paymentForm())
    const navigationHandler = harness.webContentsEvents.get('will-navigate')!
    const redirectHandler = harness.webContentsEvents.get('will-redirect')!

    const allowedEvent = { preventDefault: vi.fn() }
    navigationHandler(allowedEvent, 'https://pay.example.com/result')
    navigationHandler(allowedEvent, 'https://xm.solov.cc/console/topup')
    expect(allowedEvent.preventDefault).not.toHaveBeenCalled()

    const blockedNavigation = { preventDefault: vi.fn() }
    navigationHandler(blockedNavigation, 'https://attacker.example/')
    expect(blockedNavigation.preventDefault).toHaveBeenCalledOnce()

    const blockedRedirect = { preventDefault: vi.fn() }
    redirectHandler(blockedRedirect, 'https://pay.example.com.evil.test/')
    expect(blockedRedirect.preventDefault).toHaveBeenCalledOnce()
    expect(harness.onBlockedNavigation).toHaveBeenCalledTimes(2)
  })

  it('follows the official Alipay gateway redirect to its own cashier and still blocks other hosts', async () => {
    const harness = createHarness()
    await harness.controller.openUrl('https://openapi.alipay.com/gateway.do?method=alipay.trade.page.pay', undefined, 'USR1')
    const navigationHandler = harness.webContentsEvents.get('will-navigate')!
    const redirectHandler = harness.webContentsEvents.get('will-redirect')!

    const cashier = { preventDefault: vi.fn() }
    redirectHandler(cashier, 'https://unitradeprod.alipay.com/acq/cashierReturn.htm?sign=opaque')
    navigationHandler(cashier, 'https://excashier.alipay.com/standard/auth.htm?payOrderId=opaque')
    expect(cashier.preventDefault).not.toHaveBeenCalled()

    const blocked = { preventDefault: vi.fn() }
    redirectHandler(blocked, 'https://attacker.example/')
    redirectHandler(blocked, 'https://excashier.alipay.com.evil.test/')
    expect(blocked.preventDefault).toHaveBeenCalledTimes(2)
    expect(harness.onBlockedNavigation).toHaveBeenCalledTimes(2)
  })

  it('keeps blocking Alipay cashier hosts when the payment did not start on the official gateway', async () => {
    const harness = createHarness()
    await harness.controller.openUrl('https://pay.example.com/cashier', undefined, 'USR2')
    const redirectHandler = harness.webContentsEvents.get('will-redirect')!

    const event = { preventDefault: vi.fn() }
    redirectHandler(event, 'https://excashier.alipay.com/standard/auth.htm')
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(harness.onBlockedNavigation).toHaveBeenCalledOnce()
  })

  it('closes for the in-app button and force destroys', async () => {
    const graceful = createHarness()
    await graceful.controller.open(paymentForm())
    graceful.controller.close()
    expect(graceful.window.destroy).toHaveBeenCalledOnce()
    expect(graceful.onTerminalState).not.toHaveBeenCalled()
    expect(graceful.controller.isOpen()).toBe(false)

    const forced = createHarness()
    await forced.controller.open(paymentForm())
    forced.controller.destroy()
    expect(forced.window.destroy).toHaveBeenCalledOnce()
    expect(forced.onTerminalState).not.toHaveBeenCalled()
    expect(forced.controller.isOpen()).toBe(false)
  })

  it('destroys a failed window and returns a stable user-facing error', async () => {
    const harness = createHarness(new Error('network down'))

    await expect(harness.controller.open(paymentForm())).rejects.toThrow(
      '支付页面打开失败，请稍后重试。本次未产生扣款，「我的订单」中新增的订单无需处理。',
    )
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.controller.isOpen()).toBe(false)
  })

  // The runtime log records the cause; the address carries the order number and the signature.
  it('keeps only the error code of a failed load as the cause, never the payment address', async () => {
    const address = 'https://pay.example.com/submit?channel=alipay&out_trade_no=XM-20260815-1&sign=private-signature'
    const harness = createHarness(Object.assign(new Error(`ERR_CONNECTION_RESET (-101) loading '${address}'`), {
      errno: -101,
      code: 'ERR_CONNECTION_RESET',
      url: address,
    }))

    const failure: unknown = await harness.controller.open(paymentForm()).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(failure instanceof Error && failure.message).toBe('支付页面打开失败，请稍后重试。本次未产生扣款，「我的订单」中新增的订单无需处理。')
    expect(failure instanceof Error && failure.cause).toEqual({ code: 'ERR_CONNECTION_RESET' })
    // The failure log still tells a cut connection apart from a certificate or a lookup.
    expect(classifyNetworkFailure(failure)).toBe('refused')
  })
})

function qrPayment(tradeNo = 'sub2-qr-1') {
  return { code: 'https://qr.alipay.com/example', tradeNo, expiresAt: null, amount: 1, currency: 'CNY' }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('authenticated payment order monitoring', () => {
  beforeEach(() => vi.useFakeTimers())

  function expiringQrCheckout(store: BillingPaymentStore) {
    const pending = deferred<NewApiTopupOrderStatus>()
    const qr = { ...qrPayment(), expiresAt: new Date(Date.now() + 3_350).toISOString() }
    const assertReady = () => undefined
    const client = {
      capabilities: { supportsBilling: true, supportsSubscriptions: false },
      getActiveSiteId: () => 'solov-api' as const,
      getSessionState: () => ({ authenticated: true, account: { userId: 7, username: 'demo', group: null, role: null, quota: null, usedQuota: null } }),
      getSessionRevision: () => 1,
      getTopupInfo: async (): Promise<NewApiTopupInfo> => ({
        onlineTopupEnabled: true, stripeTopupEnabled: false, creemTopupEnabled: false, waffoPancakeTopupEnabled: false,
        redemptionEnabled: false, paymentComplianceConfirmed: true, paymentComplianceTermsVersion: null,
        minTopup: 1, amountOptions: [1], discounts: {}, topupLink: null, creditMultiplier: 1, rechargeFeeRate: 0,
        paymentMethods: [{ name: '支付宝', type: 'alipay', provider: 'epay', currency: 'CNY', color: null, icon: null, minTopup: 1 }],
      }),
      createTopupPayment: vi.fn(async (): Promise<RelayTopupCheckout> => ({ kind: 'qrcode', ...qr })),
      getTopupOrderStatus: vi.fn<() => Promise<NewApiTopupOrderStatus>>()
        .mockReturnValueOnce(pending.promise).mockRejectedValue(new Error('offline')),
      getBalance: vi.fn(async () => ({ quota: 2, usedQuota: 0, quotaPerUnit: 1, quotaDisplayType: 'USD', usdExchangeRate: 7, displayAmount: 2 })),
      quoteTopupAmount: vi.fn(), listTopupOrders: vi.fn(), redeemTopupCode: vi.fn(),
      transferAffiliateQuota: vi.fn(), listSubscriptionPlans: vi.fn(), getSubscriptionSelf: vi.fn(),
      updateSubscriptionPreference: vi.fn(), createSubscriptionPayment: vi.fn(), purchaseSubscriptionWithBalance: vi.fn(),
    }
    const harness = createHarness(undefined, '', {
      createOrderStatusReader: tradeNo => createPaymentOrderStatusReader({ client, getSiteId: client.getActiveSiteId, assertReady }, tradeNo),
    })
    const readStatus = vi.fn().mockRejectedValue(new Error('offline'))
    const billing = createBillingAdapter({
      client, assertReady, accountWork: createAccountWorkGate({ assertReady, revision: client.getSessionRevision }),
      paymentWindow: harness.controller,
      payments: { store, readStatus },
    })
    harness.onTerminalState.mockImplementation(event => billing.onPaymentTerminal(event))
    if (!billing.paymentService) throw new Error('payments are off')
    const onSettled = vi.fn()
    const notify = vi.fn()
    const page = createPaymentController({
      payments: billing.paymentService, dismissed: new Map(), readBalance: async () => 2,
      closePaymentWindow: billing.service.topup.closePaymentWindow, notify, onKept: vi.fn(), onSettled,
    })
    const disconnect = page.connect()
    const pay = () => page.place(() => billing.service.topup.createTopupPayment({ amount: 1, paymentMethod: 'alipay' }))
    return { client, harness, billing, page, disconnect, pay, onSettled, notify, readStatus, qr, pending }
  }

  it('asks the customer to check the order instead of reporting an expired unnumbered QR as open', async () => {
    const { client, harness, billing, page, disconnect, pay, notify, readStatus, qr } =
      expiringQrCheckout({ read: async () => [], write: async () => undefined })
    try {
      client.createTopupPayment.mockResolvedValueOnce({ kind: 'qrcode', ...qr, tradeNo: null, expiresAt: new Date().toISOString() })
      await pay()
      expect(notify).toHaveBeenCalledExactlyOnceWith('无法打开付款页面，请先查看订单状态。')
      expect(harness.createWindow).not.toHaveBeenCalled()
      expect(harness.onTerminalState).not.toHaveBeenCalled()
      expect(readStatus).not.toHaveBeenCalled()
      expect(page.getState()).toMatchObject({ placing: false, open: false, payment: null })
    } finally {
      disconnect()
      billing.dispose()
      harness.controller.destroy()
    }
  })

  it.each(['before', 'after'])('shows the authenticated receipt once when the customer retries %s the reply that crossed QR expiry', async retry => {
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'))
    const { client, harness, billing, page, disconnect, pay, onSettled, readStatus, qr, pending } =
      expiringQrCheckout({ read: async () => [], write: async () => undefined })
    try {
      await pay()
      await vi.advanceTimersByTimeAsync(3_349)
      expect(client.getTopupOrderStatus).toHaveBeenCalledExactlyOnceWith(qr.tradeNo)
      expect(harness.controller.isOpen()).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(harness.controller.isOpen()).toBe(false)
      expect(readStatus).toHaveBeenCalledWith(qr.tradeNo)
      expect(page.getState()).toMatchObject({ open: true, payment: { stage: 'confirming', tradeNo: qr.tradeNo } })
      page.close()
      await vi.advanceTimersByTimeAsync(0)
      expect(page.getState().open).toBe(false)
      if (retry === 'before') {
        await pay()
        expect(client.createTopupPayment).toHaveBeenCalledOnce()
      }
      await vi.advanceTimersByTimeAsync(310)
      pending.resolve('success')
      await vi.advanceTimersByTimeAsync(0)
      expect(page.getState()).toMatchObject({ open: true, payment: { stage: 'success', tradeNo: qr.tradeNo } })
      await pay()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(onSettled).toHaveBeenCalledOnce()
      expect(client.getTopupOrderStatus).toHaveBeenCalledOnce()
      expect(client.createTopupPayment).toHaveBeenCalledOnce()
      expect(harness.createWindow).toHaveBeenCalledOnce()
      expect(harness.onTerminalState).toHaveBeenCalledTimes(2)
      expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: qr.tradeNo }, afterClose)
    } finally {
      disconnect()
      billing.dispose()
      harness.controller.destroy()
    }
  })

  it('restores a late QR success after leaving settings and restarting, until that success is dismissed', async () => {
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'))
    let saved: StoredPayment[] = []
    const store: BillingPaymentStore = {
      read: async () => structuredClone(saved),
      write: async (_, payments) => { saved = structuredClone([...payments]) },
    }
    const before = expiringQrCheckout(store)
    const { tradeNo } = before.qr
    try {
      await before.pay()
      await vi.advanceTimersByTimeAsync(3_350)
      expect(before.page.getState()).toMatchObject({ open: true, payment: { tradeNo, stage: 'confirming' } })
      before.page.close()
      before.disconnect()
      await vi.advanceTimersByTimeAsync(0)
      expect(saved).toMatchObject([{ tradeNo, acknowledged: true }])
      before.pending.resolve('success')
      await vi.advanceTimersByTimeAsync(0)
      expect(before.harness.onTerminalState).toHaveBeenLastCalledWith({ tradeNo, status: 'success' }, afterClose)
      expect(before.onSettled).not.toHaveBeenCalled()
      expect(before.client.createTopupPayment).toHaveBeenCalledOnce()
    } finally {
      before.billing.dispose()
      before.harness.controller.destroy()
    }

    // 付款窗口和页面都重建，离线时也只有上一次写下的那份结果可用。
    const after = expiringQrCheckout(store)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(after.page.getState()).toMatchObject({ open: true, payment: { tradeNo, stage: 'success', acknowledged: false, canReopen: false } })
      await after.pay()
      expect(after.onSettled).toHaveBeenCalledOnce()
      expect(after.client.createTopupPayment).not.toHaveBeenCalled()
      expect(after.harness.createWindow).not.toHaveBeenCalled()
      expect(after.readStatus).not.toHaveBeenCalled()
      expect(saved).toMatchObject([{ tradeNo, receipt: 'success', acknowledged: false }])
      after.page.close()
      await vi.advanceTimersByTimeAsync(0)
      expect(saved).toEqual([])
      expect(after.page.getState()).toMatchObject({ open: false, payment: null })
    } finally {
      after.disconnect()
      after.billing.dispose()
      after.harness.controller.destroy()
    }
  })

  it.each(['network', 'pending', 'stale'])('releases the QR checkout guard after a late %s result', async result => {
    const pending = deferred<NewApiTopupOrderStatus>()
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockReturnValueOnce(pending.promise).mockResolvedValue('success')
    const { controller, onTerminalState } = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await controller.openQrCode({ ...qrPayment(), expiresAt: new Date(Date.now() + 3_350).toISOString() })
    await vi.advanceTimersByTimeAsync(9_000)
    expect(controller.hasPendingQrCheck()).toBe(true)
    expect(reader).toHaveBeenCalledOnce()
    if (result === 'pending') pending.resolve('pending')
    else pending.reject(result === 'stale' ? new RealmAccountError('STALE') : new Error('offline'))
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.hasPendingQrCheck()).toBe(false)
    expect(onTerminalState).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(5_000)
    if (result === 'stale') {
      expect(reader).toHaveBeenCalledOnce()
      expect(onTerminalState).toHaveBeenCalledOnce()
    } else {
      expect(reader).toHaveBeenCalledTimes(2)
      expect(onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'sub2-qr-1' }, afterClose)
    }
  })

  it('keeps the original follow-up limit even if the pre-expiry query never finishes', async () => {
    const pending = deferred<NewApiTopupOrderStatus>()
    const { controller, onTerminalState } = createHarness(undefined, '', { createOrderStatusReader: () => () => pending.promise })
    await controller.openQrCode({ ...qrPayment(), expiresAt: new Date(Date.now() + 3_350).toISOString() })
    await vi.advanceTimersByTimeAsync(3_350 + paymentFollowUpMaxMs)
    expect(controller.hasPendingQrCheck()).toBe(false)
    expect(onTerminalState).toHaveBeenLastCalledWith({ status: 'unconfirmed', tradeNo: 'sub2-qr-1' }, afterClose)
    pending.resolve('success')
    await vi.advanceTimersByTimeAsync(0)
    expect(onTerminalState).toHaveBeenCalledTimes(2)
  })

  it.each(['replace', 'switch', 'resume', 'destroy'] as const)('drops the pending QR receipt after expiry on %s', async action => {
    const pending = deferred<NewApiTopupOrderStatus>()
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockReturnValueOnce(pending.promise).mockResolvedValue('pending')
    const first = createHarness()
    const second = createHarness()
    const onTerminalState = vi.fn()
    const controller = createPaymentWindowController({
      createWindow: vi.fn().mockReturnValueOnce(first.window).mockReturnValueOnce(second.window),
      createOrderStatusReader: () => reader, onTerminalState,
    })
    await controller.openQrCode({ ...qrPayment(), expiresAt: new Date(Date.now() + 3_350).toISOString() })
    await vi.advanceTimersByTimeAsync(3_350)
    expect(reader).toHaveBeenCalledOnce()
    expect(first.window.destroy).toHaveBeenCalledOnce()
    if (action === 'replace') await controller.openQrCode(qrPayment('next'))
    else if (action === 'destroy') controller.destroy()
    else {
      controller.suspend('solov-api:7')
      controller.resume(action === 'switch' ? 'solov-api:8' : 'solov-api:7')
    }
    expect(controller.hasPendingQrCheck()).toBe(false)
    pending.resolve('success')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'sub2-qr-1', confirming: true }, { afterClose: false, autoClosed: 'time-limit' },
    )
    expect(second.window.destroy).not.toHaveBeenCalled()
    controller.destroy()
  })

  it('closes a static QR window only when the account backend confirms this order settled', async () => {
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>()
      .mockResolvedValueOnce('pending').mockResolvedValue('success')
    const createOrderStatusReader = vi.fn(() => reader)
    const harness = createHarness(undefined, '扫码支付\n金额 1.00 CNY', { createOrderStatusReader })
    await harness.controller.openQrCode(qrPayment())

    expect(createOrderStatusReader).toHaveBeenCalledWith('sub2-qr-1')
    expect(reader).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(reader).toHaveBeenCalledOnce()
    expect(harness.window.destroy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3_000)

    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'success', tradeNo: 'sub2-qr-1' }, inWindow)
    expect(harness.window.destroy.mock.invocationCallOrder[0]).toBeLessThan(harness.onTerminalState.mock.invocationCallOrder[0]!)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(reader).toHaveBeenCalledTimes(2)
  })

  it.each(['failed', 'expired'] as const)('closes a static QR window when the server returns %s', async (status) => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => status })
    await harness.controller.openQrCode(qrPayment())
    await vi.advanceTimersByTimeAsync(3_000)
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status, tradeNo: 'sub2-qr-1' }, inWindow)
    expect(harness.window.destroy).toHaveBeenCalledOnce()
  })

  it('retries network failures and unknown states without prematurely closing the window', async () => {
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>()
      .mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce('unknown').mockResolvedValue('success')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    await vi.advanceTimersByTimeAsync(6_000)
    expect(harness.window.destroy).not.toHaveBeenCalled()
    expect(harness.onTerminalState).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'success', tradeNo: 'sub2-qr-1' }, inWindow)
  })

  it('does not overlap queries while an earlier order request is unresolved', async () => {
    const pending = deferred<NewApiTopupOrderStatus>()
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockReturnValueOnce(pending.promise).mockResolvedValue('success')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    await vi.advanceTimersByTimeAsync(15_000)
    expect(reader).toHaveBeenCalledOnce()
    pending.resolve('pending')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(reader).toHaveBeenCalledTimes(2)
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'success', tradeNo: 'sub2-qr-1' }, inWindow)
  })

  it('ignores an older order response after a replacement window has opened', async () => {
    const oldStatus = deferred<NewApiTopupOrderStatus>()
    const first = createHarness()
    const second = createHarness()
    const onTerminalState = vi.fn()
    const secondReader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockResolvedValue('pending')
    const controller = createPaymentWindowController({
      createWindow: vi.fn().mockReturnValueOnce(first.window).mockReturnValueOnce(second.window),
      createOrderStatusReader: (tradeNo) => tradeNo === 'old' ? () => oldStatus.promise : secondReader,
      onTerminalState,
    })
    await controller.openQrCode(qrPayment('old'))
    await vi.advanceTimersByTimeAsync(3_000)
    await controller.openQrCode(qrPayment('new'))
    oldStatus.resolve('success')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(first.window.destroy).toHaveBeenCalledOnce()
    expect(second.window.destroy).not.toHaveBeenCalled()
    expect(secondReader).toHaveBeenCalledOnce()
    expect(onTerminalState).not.toHaveBeenCalled()
    controller.destroy()
  })

  it.each(['close', 'destroy'] as const)('ignores the in-window order response after controller.%s()', async (action) => {
    const pending = deferred<NewApiTopupOrderStatus>()
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockReturnValueOnce(pending.promise).mockResolvedValue('pending')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    await vi.advanceTimersByTimeAsync(3_000)
    harness.controller[action]()
    pending.resolve('success')
    await vi.advanceTimersByTimeAsync(6_000)
    expect(harness.onTerminalState).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }), expect.anything())
  })

  it('keeps confirming in the background after the in-app close button, but not after destroy()', async () => {
    const closed = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'pending' })
    await closed.controller.openQrCode(qrPayment())
    closed.controller.close()
    expect(closed.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'closed', tradeNo: 'sub2-qr-1', confirming: true }, inWindow)

    const destroyed = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'success' })
    await destroyed.controller.openQrCode(qrPayment())
    destroyed.controller.destroy()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(destroyed.onTerminalState).not.toHaveBeenCalled()
  })

  it('does not turn a late in-window response into success, but a fresh background query may confirm it', async () => {
    const pending = deferred<NewApiTopupOrderStatus>()
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockReturnValueOnce(pending.promise).mockResolvedValue('pending')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    await vi.advanceTimersByTimeAsync(3_000)
    harness.window.close()
    pending.resolve('success')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'closed', tradeNo: 'sub2-qr-1', confirming: true }, inWindow)
    reader.mockResolvedValue('success')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(reader).toHaveBeenCalledTimes(2)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'sub2-qr-1' }, afterClose)
  })

  it('silently destroys the old payment window and stops polling when account ownership becomes stale', async () => {
    const reader = vi.fn().mockRejectedValue(new RealmAccountError('STALE'))
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    await vi.advanceTimersByTimeAsync(9_000)
    expect(reader).toHaveBeenCalledOnce()
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).not.toHaveBeenCalled()
  })

  it('cannot be tricked into success by third-party page text', async () => {
    const harness = createHarness(undefined, '支付剩余时间 04:59\n充值成功\n支付成功', {
      createOrderStatusReader: () => async () => 'pending',
    })
    await harness.controller.open(paymentForm())
    await vi.advanceTimersByTimeAsync(9_000)
    expect(harness.window.destroy).not.toHaveBeenCalled()
    expect(harness.onTerminalState).not.toHaveBeenCalled()
    harness.controller.destroy()
  })

  it('closes a QR window at its server deadline even when page inspection never completes, and keeps confirming', async () => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'pending' })
    harness.webContents.executeJavaScript.mockReturnValue(new Promise(() => undefined))
    await harness.controller.openQrCode({ ...qrPayment(), expiresAt: new Date(Date.now() + 5_000).toISOString() })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'sub2-qr-1', confirming: true },
      { afterClose: false, autoClosed: 'time-limit' },
    )
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    harness.controller.destroy()
  })

  it('never opens an already expired QR page and still accepts a late settlement', async () => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'success' })
    await harness.controller.openQrCode({ ...qrPayment(), expiresAt: new Date(Date.now()).toISOString() })
    expect(harness.createWindow).not.toHaveBeenCalled()
    expect(harness.controller.isOpen()).toBe(false)
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'sub2-qr-1', confirming: true },
      { afterClose: false, autoClosed: 'time-limit' },
    )
    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'sub2-qr-1' }, afterClose)
  })

  it.each(['image', 'proxy', 'load'])('does not claim an unnumbered QR opened when it expires during %s preparation', async step => {
    const reader = vi.fn()
    const harness = createHarness(undefined, '', { createOrderStatusReader: reader })
    const started = deferred<void>()
    const pending = deferred<undefined>()
    const pause = () => {
      started.resolve()
      return pending.promise
    }
    if (step === 'image') vi.mocked(QRCode.toDataURL).mockImplementationOnce(async () => {
      await pause()
      return 'data:image/png;base64,AA=='
    })
    else if (step === 'proxy') harness.session.setProxy.mockImplementationOnce(pause)
    else harness.window.loadURL.mockImplementationOnce(pause)
    const expiresAt = new Date(Date.now() + 200).toISOString()
    const opening = harness.controller.openQrCode({ ...qrPayment(), tradeNo: null, expiresAt })
    const result = opening.catch((error: unknown) => error)
    await started.promise
    await vi.advanceTimersByTimeAsync(200)
    pending.resolve(undefined)
    const error = await result
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ message: expect.stringMatching(/付款码已过期.*核对.*订单/) })
    expect(reader).not.toHaveBeenCalled()
    expect(harness.controller.isOpen()).toBe(false)
    expect(harness.window.show).not.toHaveBeenCalled()
    if (step === 'image') expect(harness.createWindow).not.toHaveBeenCalled()
    if (step !== 'load') expect(harness.window.loadURL).not.toHaveBeenCalled()
  })

  it('does not load a QR page that expired during proxy setup', async () => {
    const harness = createHarness()
    const expiry = Date.now() + 125
    harness.session.setProxy.mockImplementationOnce(async () => {
      vi.setSystemTime(expiry)
      return undefined
    })
    await harness.controller.openQrCode({ ...qrPayment(), expiresAt: new Date(expiry).toISOString() })
    expect(harness.window.loadURL).not.toHaveBeenCalled()
    expect(harness.window.show).not.toHaveBeenCalled()
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'sub2-qr-1' }, { afterClose: false, autoClosed: 'time-limit' },
    )
  })

  it('does not leave an expired QR order waiting on a stalled proxy setup', async () => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'success' })
    const started = deferred<void>()
    const proxy = deferred<undefined>()
    harness.session.setProxy.mockImplementationOnce(() => {
      started.resolve()
      return proxy.promise
    })
    const settled = vi.fn()
    const opening = harness.controller.openQrCode({ ...qrPayment(), expiresAt: new Date(Date.now() + 200).toISOString() }).then(settled)
    await started.promise
    await vi.advanceTimersByTimeAsync(200)
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(settled).toHaveBeenCalledOnce()
    proxy.resolve(undefined)
    await opening
    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.window.loadURL).not.toHaveBeenCalled()
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'sub2-qr-1' }, afterClose)
  })

  it.each(['ready-to-show', 'fallback'])('rechecks QR expiry at %s even if the clock jumped past a pending timer', async (signal) => {
    const harness = createHarness()
    const expiry = Date.now() + 60_000
    harness.window.loadURL.mockImplementationOnce(async () => {
      if (signal === 'ready-to-show') {
        vi.setSystemTime(expiry)
        harness.windowEvents.get('ready-to-show')!()
      }
    })
    await harness.controller.openQrCode({ ...qrPayment(), expiresAt: new Date(expiry).toISOString() })
    if (signal === 'fallback') {
      await vi.advanceTimersByTimeAsync(paymentWindowShowFallbackMs - 1)
      vi.setSystemTime(expiry)
      await vi.advanceTimersByTimeAsync(1)
    }
    expect(harness.window.show).not.toHaveBeenCalled()
    expect(harness.window.focus).not.toHaveBeenCalled()
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'sub2-qr-1' }, { afterClose: false, autoClosed: 'time-limit' },
    )
  })

  it('closes a visible QR page between inspection ticks and keeps confirming the same order', async () => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'success' })
    const expiry = Date.now() + 1_375
    await harness.controller.openQrCode({ ...qrPayment(), expiresAt: new Date(expiry).toISOString() })
    expect(harness.window.show).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1_374)
    expect(harness.window.destroy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'sub2-qr-1', confirming: true },
      { afterClose: false, autoClosed: 'time-limit' },
    )
    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'sub2-qr-1' }, afterClose)
    expect(harness.onTerminalState).toHaveBeenCalledTimes(2)
  })

  it('finishes opening at QR expiry even if the first navigation is still waiting', async () => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'pending' })
    const load = deferred<void>()
    const started = deferred<void>()
    harness.window.loadURL.mockImplementationOnce(() => {
      started.resolve()
      return load.promise
    })
    const opening = harness.controller.openQrCode({ ...qrPayment(), expiresAt: new Date(Date.now() + 300).toISOString() })
    await started.promise
    await vi.advanceTimersByTimeAsync(300)
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.window.show).not.toHaveBeenCalled()
    load.reject(new Error('ERR_ABORTED'))
    await expect(opening).resolves.toBeUndefined()
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'sub2-qr-1', confirming: true },
      { afterClose: false, autoClosed: 'time-limit' },
    )
    harness.controller.destroy()
  })

  it('does not resurrect a QR window if destroyed while its image is being prepared', async () => {
    const image = deferred<string>()
    vi.mocked(QRCode.toDataURL).mockReturnValueOnce(image.promise as never)
    const harness = createHarness()
    const opening = harness.controller.openQrCode(qrPayment())
    harness.controller.destroy()
    image.resolve('data:image/png;base64,AA==')
    await opening
    expect(harness.createWindow).not.toHaveBeenCalled()
  })

  it('keeps the replacement monitor running if an older page load fails late', async () => {
    const oldLoad = deferred<void>()
    const first = createHarness()
    const second = createHarness()
    first.window.loadURL.mockReturnValueOnce(oldLoad.promise)
    const onTerminalState = vi.fn()
    const controller = createPaymentWindowController({
      createWindow: vi.fn().mockReturnValueOnce(first.window).mockReturnValueOnce(second.window),
      createOrderStatusReader: () => async () => 'success',
      onTerminalState,
    })
    const firstOpening = controller.openUrl('https://pay.example.com/old', undefined, 'old')
    const rejected = expect(firstOpening).rejects.toThrow('支付页面打开失败')
    // The old page must already be loading (past the proxy setup) for its load to fail late.
    await vi.waitFor(() => expect(first.window.loadURL).toHaveBeenCalledOnce())
    await controller.openUrl('https://pay.example.com/new', undefined, 'new')
    oldLoad.reject(new Error('old page load failed'))
    await rejected
    await vi.advanceTimersByTimeAsync(3_000)
    expect(second.window.destroy).toHaveBeenCalledOnce()
    expect(onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'success', tradeNo: 'new' }, inWindow)
  })
})

describe('payment page opening', () => {
  beforeEach(() => vi.useFakeTimers())

  it.each(['proxy', 'load'])('returns on close during a stalled %s and keeps following the same order once', async step => {
    const reader = vi.fn(async (): Promise<NewApiTopupOrderStatus> => 'success')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    const started = deferred<void>()
    const pending = deferred<undefined>()
    const pause = () => {
      started.resolve()
      return pending.promise
    }
    if (step === 'proxy') harness.session.setProxy.mockImplementationOnce(pause)
    else harness.window.loadURL.mockImplementationOnce(pause)
    const settled = vi.fn()
    const opening = harness.controller.open(paymentForm()).then(settled)
    await started.promise
    harness.controller.close()
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'XM-20260815-1', confirming: true }, inWindow,
    )
    pending.reject(new Error('ERR_ABORTED'))
    await opening
    await vi.advanceTimersByTimeAsync(5_000)
    if (step === 'proxy') expect(harness.window.loadURL).not.toHaveBeenCalled()
    expect(harness.window.show).not.toHaveBeenCalled()
    expect(reader).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).toHaveBeenCalledTimes(2)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'XM-20260815-1' }, afterClose)
  })

  it('keeps a close with confirmation authoritative when navigation aborts in the same turn', async () => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'success' })
    const load = deferred<void>()
    harness.window.loadURL.mockReturnValueOnce(load.promise)
    const opening = harness.controller.open(paymentForm())
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.window.loadURL).toHaveBeenCalledOnce()
    load.reject(new Error('ERR_ABORTED'))
    harness.window.close()
    await expect(opening).resolves.toBeUndefined()
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'XM-20260815-1', confirming: true }, inWindow,
    )
    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'XM-20260815-1' }, afterClose)
  })

  it('counts the page as opened once the main frame commits, ignoring a late load failure', async () => {
    const load = deferred<void>()
    const committed = deferred<void>()
    let outcome = 'pending'
    void waitForPaymentPage(load.promise, committed.promise).then(() => { outcome = 'opened' }, () => { outcome = 'failed' })
    committed.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toBe('opened')
    // The redirect page navigating to the cashier before its own load event
    // makes Electron reject loadURL with ERR_ABORTED.
    load.reject(Object.assign(new Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED' }))
    await vi.advanceTimersByTimeAsync(paymentPageOpenTimeoutMs)
    expect(outcome).toBe('opened')
  })

  it('still fails a page that could not load before anything committed', async () => {
    const failure = Object.assign(new Error('ERR_NAME_NOT_RESOLVED (-105)'), { code: 'ERR_NAME_NOT_RESOLVED' })
    await expect(waitForPaymentPage(Promise.reject(failure), new Promise(() => undefined))).rejects.toBe(failure)
  })

  it('gives up on a page that never starts, as a timeout', async () => {
    const opening = waitForPaymentPage(new Promise(() => undefined), new Promise(() => undefined))
    const rejected = expect(opening).rejects.toMatchObject({ code: 'ERR_TIMED_OUT' })
    await vi.advanceTimersByTimeAsync(paymentPageOpenTimeoutMs - 1)
    let settled = false
    void opening.then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await rejected
  })

  it('opens and starts confirming the order while a page resource still hangs', async () => {
    const reader = vi.fn(async (): Promise<NewApiTopupOrderStatus> => 'pending')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    harness.window.loadURL.mockReturnValueOnce(new Promise(() => undefined))
    let opened = false
    const opening = harness.controller.openUrl('https://pay.example.com/cashier', undefined, 'XM-1').then(() => { opened = true })

    harness.webContentsEvents.get('did-navigate')!({}, 'https://pay.example.com/cashier')
    await opening
    expect(opened).toBe(true)
    // The first paint is stuck behind a hanging <head> script: show the window anyway.
    expect(harness.window.show).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(paymentWindowShowFallbackMs)
    expect(harness.window.center).toHaveBeenCalledOnce()
    expect(harness.window.show).toHaveBeenCalledOnce()
    expect(harness.window.focus).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(reader).toHaveBeenCalled()
    expect(harness.controller.isOpen()).toBe(true)
  })

  it('keeps a committed payment page open when its redirect page reports ERR_ABORTED', async () => {
    const load = deferred<void>()
    const harness = createHarness()
    harness.window.loadURL.mockReturnValueOnce(load.promise)
    const opening = harness.controller.open(paymentForm())
    harness.webContentsEvents.get('did-navigate')!({}, 'https://pay.example.com/submit?channel=alipay')
    await opening
    load.reject(Object.assign(new Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED' }))
    harness.windowEvents.get('ready-to-show')!()
    await vi.advanceTimersByTimeAsync(paymentWindowShowFallbackMs)
    expect(harness.window.destroy).not.toHaveBeenCalled()
    expect(harness.window.show).toHaveBeenCalledOnce()
    expect(harness.controller.isOpen()).toBe(true)
    expect(harness.onTerminalState).not.toHaveBeenCalled()
  })

  // #1458：乐风码付的收银台 302 落地、画完二维码以后，还会把页面跳去 alipays:// 拉起支付宝 App。
  // 这一跳照旧被拦下，原来那次加载随之报 ERR_ABORTED；收银台已经提交了，不能因此报打不开、关掉窗口。
  it.each([
    ['alipays', alipayAppLaunchUrl],
    ['weixin', weixinAppLaunchUrl],
  ])('keeps the cashier open after it tries to launch the %s app and its load is aborted', async (_scheme, launchUrl) => {
    const reader = vi.fn(async (): Promise<NewApiTopupOrderStatus> => 'pending')
    const load = deferred<void>()
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    harness.window.loadURL.mockReturnValueOnce(load.promise)
    const opening = harness.controller.open(paymentForm())

    const landing = { preventDefault: vi.fn() }
    harness.webContentsEvents.get('will-redirect')!(landing, 'https://pay.example.com/pay/USR1')
    expect(landing.preventDefault).not.toHaveBeenCalled()
    harness.webContentsEvents.get('did-navigate')!({}, 'https://pay.example.com/pay/USR1')
    await expect(opening).resolves.toBeUndefined()

    const launch = { preventDefault: vi.fn() }
    harness.webContentsEvents.get('will-navigate')!(launch, launchUrl)
    expect(launch.preventDefault).toHaveBeenCalledOnce()
    expect(harness.onBlockedNavigation).toHaveBeenCalledExactlyOnceWith(launchUrl)
    load.reject(Object.assign(new Error('ERR_ABORTED (-3) loading \'https://pay.example.com/submit?channel=alipay\''), { code: 'ERR_ABORTED', errno: -3 }))

    await vi.advanceTimersByTimeAsync(paymentWindowShowFallbackMs)
    expect(harness.window.show).toHaveBeenCalledOnce()
    expect(harness.window.destroy).not.toHaveBeenCalled()
    expect(harness.window.close).not.toHaveBeenCalled()
    expect(harness.controller.isOpen()).toBe(true)
    expect(harness.onTerminalState).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(reader).toHaveBeenCalled()
  })

  it('closes a page that never starts and reports it as a timeout', async () => {
    const harness = createHarness()
    harness.window.loadURL.mockReturnValueOnce(new Promise(() => undefined))
    const failure = harness.controller.openUrl('https://pay.example.com/cashier').catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(paymentPageOpenTimeoutMs)
    const error = await failure
    expect(error instanceof Error && error.message).toBe('支付页面打开失败，请稍后重试。本次未产生扣款，「我的订单」中新增的订单无需处理。')
    expect(error instanceof Error && error.cause).toEqual({ code: 'ERR_TIMED_OUT' })
    expect(classifyNetworkFailure(error)).toBe('timeout')
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.window.show).not.toHaveBeenCalled()
    expect(harness.controller.isOpen()).toBe(false)
  })

  it('does not show a window that closed before its fallback came due', async () => {
    const harness = createHarness()
    harness.window.loadURL.mockReturnValueOnce(new Promise(() => undefined))
    const opening = harness.controller.openUrl('https://pay.example.com/cashier')
    harness.webContentsEvents.get('did-navigate')!({}, 'https://pay.example.com/cashier')
    await opening
    harness.controller.close()
    await vi.advanceTimersByTimeAsync(paymentWindowShowFallbackMs)
    expect(harness.window.show).not.toHaveBeenCalled()
  })
})

describe('background order confirmation after the payment window closes', () => {
  beforeEach(() => vi.useFakeTimers())

  it('asks every 5 seconds for 2 minutes, then every 30 seconds, and never after 15 minutes', () => {
    expect(paymentFollowUpDelayMs(0)).toBe(5_000)
    expect(paymentFollowUpDelayMs(119_999)).toBe(5_000)
    expect(paymentFollowUpDelayMs(120_000)).toBe(30_000)
    expect(paymentFollowUpDelayMs(paymentFollowUpMaxMs - 10_000)).toBe(10_000)
    expect(paymentFollowUpDelayMs(paymentFollowUpMaxMs)).toBeNull()
    expect(paymentFollowUpDelayMs(Number.NaN)).toBeNull()
  })

  it('keeps asking at the slower cadence and reports settlement after the window is gone', async () => {
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockResolvedValue('pending')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    harness.window.close()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(reader).toHaveBeenCalledTimes(24)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(reader).toHaveBeenCalledTimes(24)
    reader.mockResolvedValue('success')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(reader).toHaveBeenCalledTimes(25)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'sub2-qr-1' }, afterClose)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(reader).toHaveBeenCalledTimes(25)
  })

  it.each(['failed', 'expired'] as const)('stops and reports %s from the account backend', async (status) => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => status })
    await harness.controller.openQrCode(qrPayment())
    harness.window.close()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status, tradeNo: 'sub2-qr-1' }, afterClose)
    expect(harness.onTerminalState).toHaveBeenCalledTimes(2)
  })

  it('gives up after 15 minutes with an unconfirmed result and never treats errors as payment', async () => {
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>()
      .mockRejectedValueOnce(new Error('network down')).mockResolvedValue('unknown')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    harness.window.close()
    await vi.advanceTimersByTimeAsync(paymentFollowUpMaxMs - 1)
    expect(harness.onTerminalState).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'unconfirmed', tradeNo: 'sub2-qr-1' }, afterClose)
    const calls = reader.mock.calls.length
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(reader).toHaveBeenCalledTimes(calls)
  })

  it('stops silently when the account changed', async () => {
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockRejectedValue(new RealmAccountError('STALE'))
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    harness.window.close()
    await vi.advanceTimersByTimeAsync(paymentFollowUpMaxMs)
    expect(reader).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).toHaveBeenCalledOnce()
  })

  it('does not overlap queries while a background request is unresolved', async () => {
    const pending = deferred<NewApiTopupOrderStatus>()
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockReturnValueOnce(pending.promise).mockResolvedValue('pending')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    harness.window.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reader).toHaveBeenCalledOnce()
    pending.resolve('pending')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reader).toHaveBeenCalledTimes(2)
  })

  it('stops following the old order once a new payment opens', async () => {
    const first = createHarness()
    const second = createHarness()
    const onTerminalState = vi.fn()
    const oldReader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockResolvedValue('pending')
    const controller = createPaymentWindowController({
      createWindow: vi.fn().mockReturnValueOnce(first.window).mockReturnValueOnce(second.window),
      createOrderStatusReader: (tradeNo) => tradeNo === 'old' ? oldReader : async () => 'pending',
      onTerminalState,
    })
    await controller.openQrCode(qrPayment('old'))
    first.window.close()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(oldReader).toHaveBeenCalledOnce()
    await controller.openQrCode(qrPayment('new'))
    oldReader.mockResolvedValue('success')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(oldReader).toHaveBeenCalledOnce()
    expect(onTerminalState).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }), expect.anything())
    controller.destroy()
  })

  // 客户第 9 分钟扫了码、第 10 分钟以后才在手机上付完：窗口到点关了，钱照样要到账。
  it('keeps confirming for 15 minutes after the 10-minute limit closes the window, so a late payment still arrives', async () => {
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockResolvedValue('pending')
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => reader })
    await harness.controller.openQrCode(qrPayment())
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1_000)
    expect(harness.window.destroy).not.toHaveBeenCalled()
    expect(harness.onTerminalState).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.controller.isOpen()).toBe(false)
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'sub2-qr-1', confirming: true },
      { afterClose: false, autoClosed: 'time-limit' },
    )

    const asked = reader.mock.calls.length
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(reader.mock.calls.length).toBeGreaterThan(asked)
    expect(harness.onTerminalState).toHaveBeenCalledOnce()
    reader.mockResolvedValue('success')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'sub2-qr-1' }, afterClose)
    expect(harness.onTerminalState).toHaveBeenCalledTimes(2)
  })

  // 付款页先显示「交易已关闭」、支付商的到账通知晚一步到，也是同一回事：只有账号后端能说这笔没付成。
  it.each([
    ['支付剩余时间 04:59\n交易已关闭', 'page-expired'],
    ['支付剩余时间\n00:00\n支付超时后，请重新创建订单', 'page-expired'],
    ['支付剩余时间 04:59\n支付失败', 'page-failed'],
  ] as const)('keeps confirming the order after the provider page shows %j', async (snapshot, reason) => {
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockResolvedValue('pending')
    const harness = createHarness(undefined, snapshot, { createOrderStatusReader: () => reader })
    await harness.controller.open(paymentForm())
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'XM-20260815-1', confirming: true },
      { afterClose: false, autoClosed: reason },
    )

    await vi.advanceTimersByTimeAsync(5_000)
    expect(reader).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(paymentFollowUpMaxMs)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'unconfirmed', tradeNo: 'XM-20260815-1' }, afterClose)
    expect(harness.onTerminalState).toHaveBeenCalledTimes(2)
  })

  it('still lets the account backend report expired after the window closed itself', async () => {
    const harness = createHarness(undefined, '支付剩余时间 04:59\n交易已关闭', { createOrderStatusReader: () => async () => 'expired' })
    await harness.controller.open(paymentForm())
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith(
      { status: 'closed', tradeNo: 'XM-20260815-1', confirming: true },
      { afterClose: false, autoClosed: 'page-expired' },
    )
    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'expired', tradeNo: 'XM-20260815-1' }, afterClose)
    expect(harness.onTerminalState).toHaveBeenCalledTimes(2)
  })

  // #1157 第 15 条：付款页的 beforeunload 能让 close() 不了了之，界面上却已经说关了。
  it('really closes the window for the in-app button even when the payment page refuses to unload', async () => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'pending' })
    await harness.controller.openQrCode(qrPayment())
    harness.window.close.mockImplementation(() => undefined)

    harness.controller.close()

    expect(harness.window.close).not.toHaveBeenCalled()
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.window.isDestroyed()).toBe(true)
    expect(harness.controller.isOpen()).toBe(false)
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'closed', tradeNo: 'sub2-qr-1', confirming: true }, inWindow)
  })

  it('says nothing about background confirmation when there is no order to ask about', async () => {
    const harness = createHarness()
    await harness.controller.open(paymentForm())
    harness.controller.close()
    harness.window.close()
    expect(harness.onTerminalState).not.toHaveBeenCalled()
  })
})

describe('payment window across an account switch that may not happen', () => {
  beforeEach(() => vi.useFakeTimers())
  const accountSwitch = { afterClose: false, autoClosed: 'account-switch' }

  it('names the owner by site and user, and nobody when signed out', () => {
    expect(resolvePaymentAccountOwner('solov', { authenticated: true, account: { userId: 7 } })).toBe('solov:7')
    expect(resolvePaymentAccountOwner('solov-api', { authenticated: true, account: { userId: 7 } })).toBe('solov-api:7')
    expect(resolvePaymentAccountOwner('solov', { authenticated: false, account: { userId: 7 } })).toBeNull()
    expect(resolvePaymentAccountOwner('solov', { authenticated: true, account: null })).toBeNull()
  })

  it('reports an open window as closed and keeps confirming with a fresh reader when the account stayed the same', async () => {
    const windowReader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockResolvedValue('pending')
    const freshReader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockResolvedValue('pending')
    const createOrderStatusReader = vi.fn().mockReturnValueOnce(windowReader).mockReturnValue(freshReader)
    const harness = createHarness(undefined, '', { createOrderStatusReader })
    await harness.controller.openQrCode(qrPayment())
    harness.controller.suspend('solov:7')
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.controller.isOpen()).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(harness.onTerminalState).not.toHaveBeenCalled()
    expect(windowReader).not.toHaveBeenCalled()

    harness.controller.resume('solov:7')
    expect(createOrderStatusReader).toHaveBeenLastCalledWith('sub2-qr-1')
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'closed', tradeNo: 'sub2-qr-1', confirming: true }, accountSwitch)
    freshReader.mockResolvedValue('success')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(windowReader).not.toHaveBeenCalled()
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'success', tradeNo: 'sub2-qr-1' }, afterClose)
  })

  it('reports a window without a confirmable order as closed only', async () => {
    const harness = createHarness()
    await harness.controller.open(paymentForm())
    harness.controller.suspend('solov:7')
    harness.controller.resume('solov:7')
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'closed', tradeNo: 'XM-20260815-1' }, accountSwitch)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(harness.onTerminalState).toHaveBeenCalledOnce()
  })

  it.each([['another account', 'solov:8'], ['the other site', 'solov-api:7'], ['nobody', null]] as const)(
    'stays silent and confirms nothing when %s is signed in afterwards', async (_label, owner) => {
      const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockResolvedValue('success')
      const createOrderStatusReader = vi.fn(() => reader)
      const harness = createHarness(undefined, '', { createOrderStatusReader })
      await harness.controller.openQrCode(qrPayment())
      harness.controller.suspend('solov:7')
      harness.controller.resume(owner)
      await vi.advanceTimersByTimeAsync(paymentFollowUpMaxMs)
      expect(createOrderStatusReader).toHaveBeenCalledOnce()
      expect(reader).not.toHaveBeenCalled()
      expect(harness.onTerminalState).not.toHaveBeenCalled()
    })

  it('quietly resumes a background confirmation on its original 15-minute clock', async () => {
    const reader = vi.fn<() => Promise<NewApiTopupOrderStatus>>().mockResolvedValue('pending')
    const createOrderStatusReader = vi.fn(() => reader)
    const harness = createHarness(undefined, '', { createOrderStatusReader })
    await harness.controller.openQrCode(qrPayment())
    harness.window.close()
    expect(harness.onTerminalState).toHaveBeenCalledExactlyOnceWith({ status: 'closed', tradeNo: 'sub2-qr-1', confirming: true }, inWindow)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    harness.controller.suspend('solov:7')
    const asked = reader.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reader).toHaveBeenCalledTimes(asked)
    harness.controller.resume('solov:7')
    expect(createOrderStatusReader).toHaveBeenCalledTimes(2)
    expect(harness.onTerminalState).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(4 * 60_000 - 1)
    expect(reader.mock.calls.length).toBeGreaterThan(asked)
    expect(harness.onTerminalState).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(harness.onTerminalState).toHaveBeenLastCalledWith({ status: 'unconfirmed', tradeNo: 'sub2-qr-1' }, afterClose)
  })

  it('forgets a suspended order once the controller is destroyed or a new payment opens', async () => {
    const destroyed = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'success' })
    await destroyed.controller.openQrCode(qrPayment())
    destroyed.controller.suspend('solov:7')
    destroyed.controller.destroy()
    destroyed.controller.resume('solov:7')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(destroyed.onTerminalState).not.toHaveBeenCalled()

    const replaced = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'pending' })
    await replaced.controller.openQrCode(qrPayment())
    replaced.controller.suspend('solov:7')
    await replaced.controller.open(paymentForm())
    replaced.controller.resume('solov:7')
    expect(replaced.createWindow).toHaveBeenCalledTimes(2)
    expect(replaced.onTerminalState).not.toHaveBeenCalled()
    replaced.controller.destroy()
  })

  it('does not remember anything for a signed-out owner', async () => {
    const harness = createHarness(undefined, '', { createOrderStatusReader: () => async () => 'pending' })
    await harness.controller.openQrCode(qrPayment())
    harness.controller.suspend(null)
    harness.controller.resume(null)
    expect(harness.window.destroy).toHaveBeenCalledOnce()
    expect(harness.onTerminalState).not.toHaveBeenCalled()
  })
})
