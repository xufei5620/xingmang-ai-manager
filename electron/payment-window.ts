import {
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  type Session,
} from 'electron'
import { randomUUID } from 'node:crypto'
import type { NewApiPaymentForm, NewApiPaymentFormField } from './new-api-client'
import { networkFailureCode } from './network-failure'
import { accountSiteFor, type PackageSite } from './package-site'
import {
  buildPaymentQrPage,
  choosePaymentQrSize,
  cleanPaymentQrReceipt,
  paymentQrColor,
  paymentQrQuietZone,
  type PaymentQrReceipt,
} from './payment-qr-page'
import type { PaymentOrderStatusReader } from './payment-status-reader'
import { RealmAccountError } from './realm-account'
import { relayEndpointOrigin, relayRouteSiteIds, relaySiteKnownOrigins } from './relay-sites'

const paymentWindowTitle = '安全支付 - 星芒AI'
const paymentWindowMonitorIntervalMs = 1_000
const paymentOrderMonitorIntervalMs = 3_000
const paymentWindowMaxLifetimeMs = 10 * 60_000
// 付款页最多等这么久开始显示（见 waitForPaymentPage）；等不到就当打不开，「打开支付窗口」不再一直转。
export const paymentPageOpenTimeoutMs = 30_000
// 付款页已经到了、迟迟画不出第一屏（<head> 里一个脚本卡在半路）时，过这么久先把窗口亮出来。
export const paymentWindowShowFallbackMs = 1_500
const paymentPageSnapshotLimit = 8_192
// 窗口关了以后接着问这笔订单：前 2 分钟每 5 秒、之后每 30 秒，最多 15 分钟。
// 窗口开着时是每 3 秒一次，这里只会更稀。账号服务对查订单接口的限流没有核实过
// （推测不会比窗口开着时更紧），所以取比现有更保守的间隔。
const paymentFollowUpFastIntervalMs = 5_000
const paymentFollowUpFastWindowMs = 2 * 60_000
const paymentFollowUpSlowIntervalMs = 30_000
export const paymentFollowUpMaxMs = 15 * 60_000

export type PaymentWindowTerminalStatus = 'success' | 'expired' | 'failed' | 'closed' | 'unconfirmed'

type PaymentOrderQuery = ReturnType<PaymentOrderStatusReader>

export interface PaymentWindowTerminalEvent {
  status: PaymentWindowTerminalStatus
  tradeNo: string | null
  /** 只出现在 closed 上：窗口关了，主进程还在后台确认这笔订单。缺省 = 不再确认（旧行为）。 */
  confirming?: boolean
}

/**
 * 窗口自己关掉的原因：到了本地时限（或二维码的到期时间），付款页上显示了超时、关闭、失败，
 * 或者开始换账号时先关掉、最后账号没换成（account-switch，见 suspend / resume）。
 */
export type PaymentWindowAutoCloseReason = 'time-limit' | 'page-expired' | 'page-failed' | 'account-switch'

/** 换账号叫停时手里那一笔：窗口还开着的，或者窗口已经关了、只在后台确认的。owner 是调用方给的「谁的」。 */
type SuspendedPayment =
  | { owner: string; kind: 'window'; tradeNo: string | null }
  | { owner: string; kind: 'follow-up'; tradeNo: string; startedAt: number }

export interface PaymentWindowTerminalContext {
  /** 结果是窗口关掉以后在后台查到的；用户多半已经不在看付款这件事了。 */
  afterClose: boolean
  /** 只出现在 closed 上：窗口不是客户关的，是自己关的。只进运行日志，客服好分清。缺省 = 客户关的。 */
  autoClosed?: PaymentWindowAutoCloseReason
}

/**
 * 付款那一笔是谁的：站点加用户号，没登录 = null。换账号前后各算一次（suspend / resume），一样就是没换成。
 * 同一个人重新输密码登录也算一样：订单本来就是他的，接着确认不会替别人报到账。
 */
export function resolvePaymentAccountOwner(siteId: string, state: { authenticated: boolean; account: { userId: number } | null }): string | null {
  return state.authenticated && state.account ? `${siteId}:${state.account.userId}` : null
}

/** 关窗后第 elapsedMs 毫秒时，距离下一次查询还要等多久；null = 不再查。 */
export function paymentFollowUpDelayMs(elapsedMs: number): number | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs >= paymentFollowUpMaxMs) return null
  const elapsed = Math.max(0, elapsedMs)
  const interval = elapsed < paymentFollowUpFastWindowMs ? paymentFollowUpFastIntervalMs : paymentFollowUpSlowIntervalMs
  return Math.min(interval, paymentFollowUpMaxMs - elapsed)
}

export const paymentFormLimits = Object.freeze({
  actionLength: 2_048,
  fieldCount: 64,
  fieldNameLength: 80,
  fieldValueLength: 4_096,
  totalLength: 64 * 1_024,
  tradeNoLength: 255,
})

const paymentFieldNamePattern = /^[A-Za-z0-9_.:-]+$/

export interface ValidatedPaymentForm {
  action: string
  actionOrigin: string
  allowedOrigins: ReadonlySet<string>
  /** 除了上面这几个 origin，还放行哪些主机后缀（只有从支付宝官方网关起步时才有，见 resolvePaymentHostSuffixes）。 */
  allowedHostSuffixes: readonly string[]
  encodedBody: string
  fields: readonly Readonly<NewApiPaymentFormField>[]
  tradeNo: string | null
}

/** 付款窗口里的导航可以去哪：origin 全等的几个，加上（只有支付宝官方网关起步时才有的）主机后缀。 */
export interface PaymentNavigationAllowList {
  allowedOrigins: ReadonlySet<string>
  allowedHostSuffixes: readonly string[]
}

export interface PaymentWindowControllerOptions {
  /** 付款回跳和标题只认当前包的账号站，缺省是星芒站。 */
  packageSite?: PackageSite
  iconPath?: string
  createWindow?: (options: BrowserWindowConstructorOptions) => BrowserWindow
  onBlockedNavigation?: (url: string) => void
  onTerminalState?: (event: PaymentWindowTerminalEvent, context: PaymentWindowTerminalContext) => void
  createOrderStatusReader?: (tradeNo: string) => PaymentOrderStatusReader | undefined
  /**
   * 星芒这会儿怎么连网，每开一次付款页问一次：'direct' 是系统代理指着一个已经关掉的代理软件、星芒已经
   * 整个改了直连（proxy-bypass.ts 的 active()）。缺省 'system'。
   */
  proxyMode?: () => PaymentWindowProxyMode
}

export type PaymentWindowProxyMode = 'direct' | 'system'

/**
 * 打开一个外部网页窗口（付款窗口、开票窗口）之前，照星芒这会儿的连法给它的会话设一次代理。这两个窗口都用
 * 自己的分区，分区的代理各管各的：星芒替客户改直连（proxy-bypass.ts）只改了默认会话，别的分区照旧跟系统代理，
 * 又走回那个已经关掉的代理软件（代理 PX-2）。只换连法，别的一样不动。设不上也照旧打开（就是以前的样子）：
 * 真是代理的事，加载失败时日志里的错误码自己会说。
 */
export async function applyPageProxyMode(target: Pick<Session, 'setProxy'>, mode: PaymentWindowProxyMode): Promise<void> {
  try {
    await target.setProxy({ mode })
  } catch {
    // Opening the page the old way is the fallback; a real proxy failure surfaces as the load error.
  }
}

export interface PaymentWindowController {
  open(form: NewApiPaymentForm, parent?: BrowserWindow): Promise<void>
  openUrl(url: string, parent?: BrowserWindow, tradeNo?: string | null): Promise<void>
  openQrCode(input: PaymentQrCodeInput, parent?: BrowserWindow): Promise<void>
  close(): void
  destroy(): void
  /**
   * 换账号（登录、切换、退出）开始时叫停：跟 destroy() 一样关窗、停掉后台确认，但记下手里那一笔和它是谁的
   * （owner 由调用方给，同一个人给同一个值）。做完以后调 resume。
   */
  suspend(owner: string | null): void
  /**
   * 换账号做完了（成没成都调）。owner 跟 suspend 时一样 = 账号没换成（输错密码、两步验证、切换失败、
   * 点的就是当前账号）：照客户自己关窗那样补报一次「支付窗口已关闭」，能确认的接着在后台确认；
   * 叫停时窗口已经关了、只在后台确认的，悄悄接着确认。换了人或退出了：什么也不报（同 destroy()）。
   */
  resume(owner: string | null): void
  isOpen(): boolean
  /** 付款码已收起，但到期前发出的那次查单还没有回话。 */
  hasPendingQrCheck(): boolean
}

interface PaymentQrOrder {
  code: string
  tradeNo: string | null
  expiresAt: string | null
  /** 付款方式、到账和赠送，只用来显示。缺省 = 不写这几行。 */
  receipt?: PaymentQrReceipt
}

export type PaymentQrCodeInput = PaymentQrOrder & (
  | { amount: number; currency: string; priceUnknown?: never }
  | { priceUnknown: true; amount?: never; currency?: never }
)

export const paymentQrLimits = Object.freeze({
  codeLength: 4_096,
  currencyLength: 8,
  expiresAtLength: 64,
  amount: 1_000_000,
})

/**
 * 服务端给的付款信息没过下面这道校验（地址、表单、二维码的格式不对）。这些原话对客户没用，还会让人
 * 以为钱扣了；下单那两个 IPC 统一换成 paymentCheckoutRejectedMessage，原话挂在 cause 上进运行日志
 * （#1100 第5条）。只有校验没过归这一类：网络打不开支付页、账号中途变了照旧各说各的。校验本身不变。
 */
export class PaymentCheckoutRejected extends Error {}

export const paymentCheckoutRejectedMessage = '支付通道暂时异常，未产生扣款，请联系客服。'

// 走到这句时订单已经下了、付款页没打开，客户付不了钱。账号服务没有给用户取消充值单的接口，
// 「我的订单」里会多出一笔待支付，所以顺口告诉客户没扣钱、那笔放着就行（#1458）。
export const paymentPageOpenFailedMessage = '支付页面打开失败，请稍后重试。本次未产生扣款，「我的订单」中新增的订单无需处理。'

export function toCustomerPaymentError(error: unknown): unknown {
  return error instanceof PaymentCheckoutRejected ? new Error(paymentCheckoutRejectedMessage, { cause: error }) : error
}

export function validatePaymentQrCurrency(currency: string): string {
  if (typeof currency !== 'string' || !/^[A-Za-z]{1,8}$/u.test(currency) || currency.length > paymentQrLimits.currencyLength) {
    throw new PaymentCheckoutRejected('二维码币种格式异常')
  }
  return currency.toUpperCase()
}

// 有单号的码到期后仍要交给窗口继续查单。没单号就不能把收码当成开窗成功，也不能断言没有扣款。
export function assertUntrackedQrActive({ tradeNo, expiresAt }: PaymentQrCodeInput): void {
  if (!tradeNo?.trim() && expiresAt && Date.parse(expiresAt) <= Date.now()) {
    throw new Error('付款码已过期，请先核对订单状态，避免重复付款。')
  }
}

export function validatePaymentQrCode(input: PaymentQrCodeInput): PaymentQrCodeInput {
  if (!input || typeof input !== 'object') throw new PaymentCheckoutRejected('二维码支付信息格式异常')
  if (typeof input.code !== 'string' || input.code.length === 0 || input.code.length > paymentQrLimits.codeLength) {
    throw new PaymentCheckoutRejected('二维码内容格式异常')
  }
  let parsed: URL
  try { parsed = new URL(input.code) } catch { throw new PaymentCheckoutRejected('二维码内容格式异常') }
  if (!((parsed.protocol === 'https:' || parsed.protocol === 'weixin:') && !parsed.username && !parsed.password)) {
    throw new PaymentCheckoutRejected('二维码仅允许 HTTPS 或 weixin 地址')
  }
  if (input.tradeNo !== null && (typeof input.tradeNo !== 'string' || input.tradeNo.length > paymentFormLimits.tradeNoLength)) throw new PaymentCheckoutRejected('支付订单号格式异常')
  if (input.expiresAt !== null && (typeof input.expiresAt !== 'string' || input.expiresAt.length > paymentQrLimits.expiresAtLength || Number.isNaN(Date.parse(input.expiresAt)))) throw new PaymentCheckoutRejected('二维码到期时间格式异常')
  const order = {
    code: parsed.href, tradeNo: input.tradeNo, expiresAt: input.expiresAt,
    ...(input.receipt ? { receipt: cleanPaymentQrReceipt(input.receipt) } : {}),
  }
  if (input.priceUnknown === true) {
    if ('amount' in input || 'currency' in input) throw new PaymentCheckoutRejected('二维码金额信息冲突')
    return Object.freeze({ ...order, priceUnknown: true })
  }
  if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount <= 0 || input.amount > paymentQrLimits.amount) {
    throw new PaymentCheckoutRejected('二维码金额格式异常')
  }
  return Object.freeze({ ...order, amount: input.amount, currency: validatePaymentQrCurrency(input.currency) })
}

function padClock(value: number): string { return String(value).padStart(2, '0') }

/**
 * 扫码付款页上的金额，跟 1.0 界面里付出去的钱一个写法：人民币写「¥12.00」，美元写「$10.20」，别的币种写代码。
 */
export function formatPaymentQrAmount(amount: number, currency: string): string {
  const text = amount.toFixed(2)
  return currency === 'CNY' ? `¥${text}` : currency === 'USD' ? `$${text}` : `${text} ${currency}`
}

/**
 * 扫码付款页上的到期时间，按本机时间写（D51）：当天写「今天 14:35」，别的日子写「11月10日 00:20」，
 * 跨年带上年份。跟渲染层 calendar-time.ts 的 formatClockTime 是同一套写法，主进程碰不到那个文件，
 * 这里另写一份。不能照抄那边「不早于今天都算今天」：那边写的是过去的时间，这里是将来的，
 * 23:50 下单、0:20 到期会被写成「今天 00:20」。秒数舍掉不进位，宁可说早一点也不说晚。
 * 读不出时间返回 null，那一行就不写。
 */
export function formatPaymentQrDeadline(expiresAt: string, now: number): string | null {
  const date = new Date(expiresAt)
  if (!Number.isFinite(date.getTime())) return null
  const today = new Date(now)
  const clock = `${padClock(date.getHours())}:${padClock(date.getMinutes())}`
  const sameYear = date.getFullYear() === today.getFullYear()
  if (sameYear && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()) return `今天 ${clock}`
  if (sameYear) return `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${clock}`
}

const terminalPaymentPatterns: ReadonlyArray<readonly [PaymentWindowTerminalStatus, RegExp]> = [
  ['expired', /^(?:订单|支付|二维码)(?:已)?(?:超时|过期|失效)(?=$|[，。!！:：])/u],
  ['expired', /^(?:交易|订单)(?:已)?关闭(?=$|[，。!！:：])/u],
  ['failed', /^(?:支付|交易|订单)(?:已)?失败(?=$|[，。!！:：])/u],
]

export function detectPaymentWindowTerminalStatus(value: unknown): PaymentWindowTerminalStatus | null {
  if (typeof value !== 'string') return null
  const lines = value
    .slice(0, paymentPageSnapshotLimit)
    .split(/\r?\n/gu)
    .map((line) => line.replace(/\s+/gu, ''))
    .filter(Boolean)
  if (lines.some((line) => /^0{1,3}:00$/u.test(line))) return 'expired'
  for (const line of lines) {
    const status = terminalPaymentPatterns.find(([, pattern]) => pattern.test(line))?.[0]
    if (status) return status
  }
  return null
}

export function isPaymentWindowReady(value: unknown): boolean {
  if (typeof value !== 'string' || /Na\s*:\s*Na/iu.test(value)) return false
  return /(?:^|\D)\d{1,3}:\d{2}(?:\D|$)/u.test(value)
    || /\d{1,3}\s*分\s*\d{1,2}\s*秒/u.test(value)
}

function parseCredentialFreeHttpsUrl(value: unknown, label: string, allowFragment = false): URL {
  if (typeof value !== 'string' || value.length === 0 || value.length > paymentFormLimits.actionLength) {
    throw new PaymentCheckoutRejected(`${label}格式异常`)
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new PaymentCheckoutRejected(`${label}格式异常`)
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username !== ''
    || parsed.password !== ''
    || (!allowFragment && parsed.hash !== '')
  ) {
    throw new PaymentCheckoutRejected(`${label}必须是不含账号密码和片段的 HTTPS 地址`)
  }
  return parsed
}

export interface ValidatedPaymentUrl {
  url: string
  allowedOrigins: ReadonlySet<string>
  allowedHostSuffixes: readonly string[]
}

// 支付宝官方「电脑网站支付」：账号服务给的付款地址落在支付宝开放平台的网关上，网关一打开就 302 到支付宝
// 自己的收银台（unitradeprod、excashier 等，都是 alipay.com 的子域）。只放行付款地址那一个 origin 时，
// 这一跳被 will-redirect 拦下，窗口停在一张白页上，客户付不了钱。所以只在付款从这个网关起步时，额外放行
// alipay.com 的 HTTPS 子域；别的付款地址照旧只认 origin 全等。
const officialAlipayGatewayOrigins: ReadonlySet<string> = new Set(['https://openapi.alipay.com'])
const officialAlipayCashierHostSuffix = '.alipay.com'

/**
 * 付款从这个 origin 起步时，导航还额外放行哪些主机后缀。只有支付宝官方网关有（`.alipay.com`），
 * 别的一律是空的。后缀带前导点，`evilalipay.com` 这类长得像的配不上。
 *
 * 为什么放宽这一步不多给攻击面（AGENTS.md I15 那一问：付款页被换掉以后，这个能力能干什么）：
 * 付款地址本来就由后端决定、它自己的 origin 本来就放行，后端被冒充时冒充者直接给自己的域名就行，
 * 用不着这条；这条只在起点恰好是支付宝官方网关时生效，多放行的也只有支付宝自己的子域。窗口照旧
 * 不挂 preload、sandbox、每次随机分区、权限与下载全拒，标题照旧写出当前所在的域名。
 */
export function resolvePaymentHostSuffixes(origin: string): readonly string[] {
  return officialAlipayGatewayOrigins.has(origin) ? Object.freeze([officialAlipayCashierHostSuffix]) : Object.freeze([])
}

function paymentAccountOrigin(packageSite?: PackageSite): string {
  const origin = relayEndpointOrigin(accountSiteFor(packageSite), 'primary')
  if (!origin) throw new PaymentCheckoutRejected('支付来源异常')
  return origin
}

function paymentAllowedOrigins(checkout: URL, packageSite?: PackageSite): ReadonlySet<string> {
  const origins = new Set([paymentAccountOrigin(packageSite)])
  // The server chooses the provider, but another account site's hosts must
  // never become payment providers. Line aliases are for recognition only.
  const host = checkout.hostname.replace(/\.+$/u, '')
  const otherSite = relayRouteSiteIds.some((site) => site !== accountSiteFor(packageSite)
    && relaySiteKnownOrigins(site).some((origin) => new URL(origin).hostname === host))
  if (!otherSite) origins.add(checkout.origin)
  return origins
}

export function validatePaymentUrl(value: string, packageSite?: PackageSite): ValidatedPaymentUrl {
  const parsed = parseCredentialFreeHttpsUrl(value, '支付地址', true)
  return Object.freeze({
    url: parsed.href,
    allowedOrigins: paymentAllowedOrigins(parsed, packageSite),
    allowedHostSuffixes: resolvePaymentHostSuffixes(parsed.origin),
  })
}

function validateFields(value: unknown): readonly Readonly<NewApiPaymentFormField>[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > paymentFormLimits.fieldCount) {
    throw new PaymentCheckoutRejected('支付表单字段数量异常')
  }

  let totalLength = 0
  return value.map((candidate) => {
    if (!candidate || typeof candidate !== 'object') throw new PaymentCheckoutRejected('支付表单字段格式异常')
    const field = candidate as { name?: unknown; value?: unknown }
    if (
      typeof field.name !== 'string'
      || field.name.length === 0
      || field.name.length > paymentFormLimits.fieldNameLength
      || !paymentFieldNamePattern.test(field.name)
    ) {
      throw new PaymentCheckoutRejected('支付表单字段名称异常')
    }
    if (typeof field.value !== 'string' || field.value.length > paymentFormLimits.fieldValueLength) {
      throw new PaymentCheckoutRejected('支付表单字段内容异常')
    }
    totalLength += Buffer.byteLength(field.name, 'utf8') + Buffer.byteLength(field.value, 'utf8')
    if (totalLength > paymentFormLimits.totalLength) throw new PaymentCheckoutRejected('支付表单内容超过安全上限')
    return Object.freeze({ name: field.name, value: field.value })
  })
}

/**
 * Revalidates the server-returned form at the BrowserWindow trust boundary.
 * The renderer never builds payment HTML or receives a scriptable payload.
 */
export function validatePaymentForm(form: NewApiPaymentForm, packageSite?: PackageSite): ValidatedPaymentForm {
  if (!form || typeof form !== 'object') throw new PaymentCheckoutRejected('支付表单格式异常')
  if (form.method !== 'POST') throw new PaymentCheckoutRejected('支付表单仅允许 POST 提交')

  const action = parseCredentialFreeHttpsUrl(form.action, '支付地址')
  const declaredOrigin = parseCredentialFreeHttpsUrl(form.allowedOrigin, '支付来源')
  if (
    declaredOrigin.origin !== action.origin
    || declaredOrigin.pathname !== '/'
    || declaredOrigin.search !== ''
    || declaredOrigin.hash !== ''
  ) {
    throw new PaymentCheckoutRejected('支付来源与支付地址不匹配')
  }

  const fields = validateFields(form.fields)
  const tradeNo = form.tradeNo === null
    ? null
    : typeof form.tradeNo === 'string' && form.tradeNo.length <= paymentFormLimits.tradeNoLength
      ? form.tradeNo
      : (() => { throw new PaymentCheckoutRejected('支付订单号格式异常') })()
  const encodedBody = new URLSearchParams(fields.map((field) => [field.name, field.value])).toString()
  if (Buffer.byteLength(encodedBody, 'utf8') > paymentFormLimits.totalLength) {
    throw new PaymentCheckoutRejected('支付表单编码后内容超过安全上限')
  }

  return Object.freeze({
    action: action.href,
    actionOrigin: action.origin,
    allowedOrigins: paymentAllowedOrigins(action, packageSite),
    allowedHostSuffixes: resolvePaymentHostSuffixes(action.origin),
    encodedBody,
    fields: Object.freeze(fields),
    tradeNo,
  })
}

/**
 * 付款地址是后端给的，后端被冒充时，标题写着「安全支付 - 星芒AI」的窗口就能用来钓鱼。
 * 所以标题后面带上付款页实际所在的域名，客户能看出自己在哪个网站上付钱（#1069 第4条）。
 * 域名照 URL 解析后的写法：中文域名显示成 xn-- 开头的那种，长得像的字混不过去。
 * 星芒自己画的扫码页是 data: 地址，没有域名，照旧只写「安全支付 - 星芒AI」。
 */
export function buildPaymentWindowTitle(url: string, packageSite?: PackageSite): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return paymentWindowTitle
  }
  if (parsed.host === '' || parsed.origin === paymentAccountOrigin(packageSite)) return paymentWindowTitle
  return `${paymentWindowTitle}（当前网页：${parsed.host}）`
}

export function isAllowedPaymentNavigationUrl(
  value: string,
  allowedOrigins: ReadonlySet<string>,
  allowedHostSuffixes: readonly string[] = [],
): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:'
      && parsed.username === ''
      && parsed.password === ''
      && (
        allowedOrigins.has(parsed.origin)
        // Suffix grants are host-only: an explicit port would let a different
        // service on the same host through, so only the default HTTPS port counts.
        || (parsed.port === '' && allowedHostSuffixes.some((suffix) => suffix.startsWith('.') && parsed.hostname.endsWith(suffix)))
      )
  } catch {
    return false
  }
}

// 收银台在手机上用这几种地址拉起支付宝、微信 App。有的收银台在电脑上画完二维码也照跳一次（乐风码付，#1458）。
// 支付窗口照旧拦下它（放行规则不变），这里只用来认出它：日志里不再当成可疑跳转报警，客服看了不会被带偏。
const paymentAppLaunchSchemes: ReadonlySet<string> = new Set(['alipays:', 'alipay:', 'weixin:'])

/** 被拦下的地址是拉起支付宝、微信 App 的，返回协议名（不带冒号、不带后面的内容）；别的地址返回 null。 */
export function resolvePaymentAppLaunchScheme(value: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  return paymentAppLaunchSchemes.has(parsed.protocol) ? parsed.protocol.slice(0, -1) : null
}

/**
 * 付款页算「打开了」以主框架第一次提交为准（committed：did-navigate），不等 loadURL。loadURL 要等页面上
 * 每个资源都加载完才算完：付款页一张图、一个统计脚本卡在半路，「打开支付窗口」就一直转，窗口里的查单
 * 也一直不开始。易支付这类先给一张自动跳转页的，这张页没加载完就跳去收银台时，loadURL 还会报 ERR_ABORTED，
 * 收银台明明打开了却被当成失败关掉（两件都在 Electron 43 里实测过）。
 * 提交之前就失败的（地址解析不了、证书不对、被拦下的重定向）照旧报打不开；timeoutMs 内一直没提交也算打不开。
 * 提交以后 loadURL 再失败不再算数：窗口已经交给客户，后面由页面巡检和查单管。
 */
export function waitForPaymentPage(
  load: Promise<void>,
  committed: Promise<void>,
  timeoutMs = paymentPageOpenTimeoutMs,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error('payment page did not start within the time limit (ERR_TIMED_OUT)'), { code: 'ERR_TIMED_OUT' }))
    }, timeoutMs)
    timer.unref?.()
    function settle(): void {
      clearTimeout(timer)
    }
    void committed.then(() => {
      settle()
      resolve()
    })
    load.then(() => {
      settle()
      resolve()
    }, (error: unknown) => {
      settle()
      reject(error)
    })
  })
}

export function createPaymentWindowController(
  options: PaymentWindowControllerOptions = {},
): PaymentWindowController {
  const { packageSite } = options
  const createWindow = options.createWindow ?? ((windowOptions) => new BrowserWindow(windowOptions))
  let paymentWindow: BrowserWindow | null = null
  let monitorTimer: NodeJS.Timeout | null = null
  let orderMonitorTimer: NodeJS.Timeout | null = null
  let showFallbackTimer: NodeJS.Timeout | null = null
  let qrExpiryTimer: NodeJS.Timeout | null = null
  let monitorGeneration = 0
  let openRequestGeneration = 0
  let followUpTimer: NodeJS.Timeout | null = null
  let followUpGeneration = 0
  // 后台正在确认的那一笔。换账号叫停时记下来，没换成就从原来的起点接着算时限。
  let followUpOrder: { tradeNo: string; startedAt: number; pendingQrCheck: boolean } | null = null
  // 当前窗口的订单号。没有查询器的也记着：换账号没换成时补报「已关闭」要带上它。
  let paymentTradeNo: string | null = null
  let suspended: SuspendedPayment | null = null
  // 当前窗口对应的订单与查询器；窗口被用户关掉时拿它接着在后台问。
  let activeOrder: { window: BrowserWindow; tradeNo: string; reader: PaymentOrderStatusReader } | null = null
  const silentClosures = new WeakSet<BrowserWindow>()

  // 换账号、退出、关主窗口都走这里：后台确认跟着停，不替别的账号报到账。
  function stopAll(): void {
    openRequestGeneration += 1
    stopFollowUp()
    const window = paymentWindow
    if (window && !window.isDestroyed()) destroySilently(window)
    if (window) release(window)
  }

  function emit(event: PaymentWindowTerminalEvent, afterClose = false, autoClosed?: PaymentWindowAutoCloseReason): void {
    options.onTerminalState?.(event, autoClosed ? { afterClose, autoClosed } : { afterClose })
  }

  function stopFollowUp(): void {
    if (followUpTimer) clearTimeout(followUpTimer)
    followUpTimer = null
    followUpGeneration += 1
    followUpOrder = null
  }

  /** Keeps asking the authenticated account backend after the window is gone.
   * Same trust rule as the in-window monitor: only the backend's order status
   * may report success, and STALE ownership ends the follow-up silently. */
  function startFollowUp(tradeNo: string, reader: PaymentOrderStatusReader, startedAt: number, qrCheck?: PaymentOrderQuery): void {
    stopFollowUp()
    const generation = followUpGeneration
    const order = followUpOrder = { tradeNo, startedAt, pendingQrCheck: !!qrCheck }
    const isCurrent = () => generation === followUpGeneration
    const finish = (status: PaymentWindowTerminalStatus | null) => {
      stopFollowUp()
      if (status) emit({ status, tradeNo }, true)
    }
    const schedule = () => {
      if (followUpTimer) clearTimeout(followUpTimer)
      const delay = paymentFollowUpDelayMs(Date.now() - startedAt)
      if (delay === null) {
        finish('unconfirmed')
        return
      }
      followUpTimer = setTimeout(() => void check(), delay)
      followUpTimer.unref?.()
    }
    const check = async (inFlight?: PaymentOrderQuery) => {
      if (!isCurrent()) return
      try {
        const status = await (inFlight ?? reader())
        if (!isCurrent()) return
        if (status === 'success' || status === 'failed' || status === 'expired') {
          finish(status)
          return
        }
      } catch (error) {
        if (!isCurrent()) return
        if (error instanceof RealmAccountError && error.code === 'STALE') {
          finish(null)
          return
        }
        // 断网、服务端一时出错：下一轮再问，绝不当成到账。
      }
      order.pendingQrCheck = false
      schedule()
    }
    // 到期只让二维码失效。接过这次已绑定登录和单号的查询，仍由同一轮后台确认决定是否接收结果。
    if (qrCheck) {
      // 原查询一直不返回也不能无限期挡住下一单。
      followUpTimer = setTimeout(() => finish('unconfirmed'), paymentFollowUpMaxMs)
      followUpTimer.unref?.()
      void check(qrCheck)
    } else schedule()
  }

  /** 窗口关了，账号后端却还没说这笔订单的结果：订单还在，能确认就接着确认。
   * 客户自己关窗走这里；到了时限、付款页显示结束而自己关窗的也走这里（带 autoClosed）。 */
  function reportClosed(order: { tradeNo: string; reader: PaymentOrderStatusReader } | null, tradeNo: string | null,
    autoClosed?: PaymentWindowAutoCloseReason, qrCheck?: PaymentOrderQuery): void {
    if (order) {
      startFollowUp(order.tradeNo, order.reader, Date.now(), qrCheck)
      emit({ status: 'closed', tradeNo, confirming: true }, false, autoClosed)
    } else {
      emit({ status: 'closed', tradeNo }, false, autoClosed)
    }
  }

  function stopMonitoring(): void {
    if (monitorTimer) clearInterval(monitorTimer)
    if (orderMonitorTimer) clearInterval(orderMonitorTimer)
    if (showFallbackTimer) clearTimeout(showFallbackTimer)
    if (qrExpiryTimer) clearTimeout(qrExpiryTimer)
    monitorTimer = null
    orderMonitorTimer = null
    showFallbackTimer = null
    qrExpiryTimer = null
    monitorGeneration += 1
  }

  function release(window: BrowserWindow): void {
    if (paymentWindow !== window) return
    stopMonitoring()
    paymentWindow = null
    paymentTradeNo = null
    if (activeOrder?.window === window) activeOrder = null
  }

  function destroySilently(window: BrowserWindow): void {
    if (window.isDestroyed()) return
    silentClosures.add(window)
    window.destroy()
  }

  async function openTarget(
    targetUrl: string,
    navigation: PaymentNavigationAllowList | 'qr',
    parent?: BrowserWindow,
    loadOptions?: Electron.LoadURLOptions,
    tradeNo: string | null = null,
    expiresAt: string | null = null,
  ): Promise<void> {
    // billing-checkout prevalidates the payload without knowing the package.
    // Enforce the package's own list here, before loadURL or replacing an order.
    // Only the locally drawn QR page starts outside the HTTPS allowlist.
    const { allowedOrigins, allowedHostSuffixes } = navigation === 'qr'
      ? { allowedOrigins: new Set([paymentAccountOrigin(packageSite)]), allowedHostSuffixes: [] }
      : navigation
    if (navigation !== 'qr' && !allowedOrigins.has(new URL(targetUrl).origin)) {
      throw new PaymentCheckoutRejected('支付地址与当前账号不匹配')
    }
    stopMonitoring()
    // 一次只跟一笔订单：开了新的付款，上一笔关窗后的后台确认就交给「我的订单」。
    stopFollowUp()
    suspended = null
    if (paymentWindow && !paymentWindow.isDestroyed()) destroySilently(paymentWindow)
    const orderStatusReader = tradeNo ? options.createOrderStatusReader?.(tradeNo) : undefined
    const qrDeadline = expiresAt ? Date.parse(expiresAt) : Infinity
    // 生成二维码也要时间。到这里已经过期的单子不再建窗口，照常等账号后端确认。
    if (Date.now() >= qrDeadline) {
      reportClosed(tradeNo && orderStatusReader ? { tradeNo, reader: orderStatusReader } : null, tradeNo, 'time-limit')
      return
    }
    const generation = monitorGeneration
    let windowTitle = buildPaymentWindowTitle(targetUrl, packageSite)
    const window = createWindow({
      // 挂在主窗口上（总在主窗口前面），但不做模态：模态在 Windows 上把主窗口整个禁掉，在 Mac 上变成
      // 贴在主窗口顶上、没有关闭按钮的面板。付款页卡住时客户关不掉它，主窗口里「关闭支付窗口」也点不到，
      // 看上去就是星芒卡死了。
      parent,
      width: 760,
      height: 820,
      minWidth: 560,
      minHeight: 640,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#f5f6f7',
      title: windowTitle,
      ...(options.iconPath ? { icon: options.iconPath } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        partition: `xingmang-payment-${randomUUID()}`,
        spellcheck: false,
        safeDialogs: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    })
    paymentWindow = window
    paymentTradeNo = tradeNo
    activeOrder = tradeNo && orderStatusReader ? { window, tradeNo, reader: orderStatusReader } : null
    const isCurrent = () => !window.isDestroyed() && paymentWindow === window && monitorGeneration === generation

    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    window.webContents.session.setPermissionCheckHandler(() => false)
    window.webContents.session.setDevicePermissionHandler(() => false)
    window.webContents.session.on('will-download', (event) => event.preventDefault())

    const closeWindow = (): boolean => {
      if (!isCurrent()) return false
      stopMonitoring()
      // BrowserWindow.close() can be cancelled by a third-party beforeunload
      // handler. Destroy first so the UI never reports a window still open.
      destroySilently(window)
      release(window)
      return true
    }
    // 到了时限、付款页上显示超时、关闭或失败，只说明这个窗口用不着了，不说明钱没扣：客户第 9 分钟扫了码、
    // 第 10 分钟以后才在手机上输完密码，或者付款页先显示「交易已关闭」、支付商的到账通知晚一步到，
    // 钱都已经扣了。以前这里直接报「支付已超时，不会再扣钱」并且不再查，晚到的钱就没人管。
    // 现在照客户自己关窗那样处理：关窗，接着在后台确认这笔订单。
    let orderQueryInFlight: PaymentOrderQuery | undefined
    const closeAndKeepConfirming = (reason: PaymentWindowAutoCloseReason) => {
      const order = activeOrder?.window === window ? activeOrder : null
      const qrCheck = reason === 'time-limit' && Date.now() >= qrDeadline ? orderQueryInFlight : undefined
      if (closeWindow()) reportClosed(order, tradeNo, reason, qrCheck)
    }
    let endPageWait = () => {}
    const committedOrClosed = new Promise<void>((resolve) => { endPageWait = resolve })
    const closeIfQrExpired = () => {
      if (Date.now() < qrDeadline) return false
      // 首次导航还在等时，先结束等待。销毁窗口引起的 ERR_ABORTED 不能再报一次「打开失败」。
      endPageWait()
      closeAndKeepConfirming('time-limit')
      return true
    }
    // 整秒巡检可能晚近一秒。按到期时间单独定时，休眠恢复或时钟调整后，亮窗前也再看一眼。
    const scheduleQrExpiry = () => {
      if (!isCurrent() || closeIfQrExpired()) return
      qrExpiryTimer = setTimeout(scheduleQrExpiry, Math.min(qrDeadline - Date.now(), paymentWindowMaxLifetimeMs))
      qrExpiryTimer.unref?.()
    }
    let shown = false
    const reveal = () => {
      if (shown || !isCurrent() || closeIfQrExpired()) return
      shown = true
      window.center()
      window.show()
      window.focus()
    }
    window.once('ready-to-show', reveal)
    let endProxyWait = () => {}
    const closed = new Promise<void>((resolve) => { endProxyWait = resolve })
    window.on('closed', () => {
      endProxyWait()
      endPageWait()
      const wasActive = paymentWindow === window
      const wasSilent = silentClosures.delete(window)
      const order = activeOrder?.window === window ? activeOrder : null
      release(window)
      if (wasActive && !wasSilent) reportClosed(order, tradeNo)
    })
    window.on('page-title-updated', (event) => {
      event.preventDefault()
      if (!window.isDestroyed()) window.setTitle(windowTitle)
    })
    // 跳转、重定向落地以后按实际地址换标题。同一个网页里改地址（did-navigate-in-page）换不了域名，不用听。
    window.webContents.on('did-navigate', (_event, url) => {
      endPageWait()
      windowTitle = buildPaymentWindowTitle(url, packageSite)
      if (!window.isDestroyed()) window.setTitle(windowTitle)
    })
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (!isAllowedPaymentNavigationUrl(url, allowedOrigins, allowedHostSuffixes)) options.onBlockedNavigation?.(url)
      return { action: 'deny' }
    })
    const guardNavigation = (event: Electron.Event, url: string) => {
      if (isAllowedPaymentNavigationUrl(url, allowedOrigins, allowedHostSuffixes)) return
      event.preventDefault()
      options.onBlockedNavigation?.(url)
    }
    window.webContents.on('will-navigate', guardNavigation)
    window.webContents.on('will-redirect', guardNavigation)

    try {
      // 付款窗口每次一个新分区，不照着设就跟系统代理走：下单成功、付款页打不开（代理 PX-2）。
      // 只换连法，导航白名单、权限、下载照旧全拦。
      const proxySetup = applyPageProxyMode(window.webContents.session, options.proxyMode?.() ?? 'system')
      // 关窗就结束这次等待，不能让没返回的代理设置或首次导航一直占住付款操作。
      if (expiresAt) scheduleQrExpiry()
      await Promise.race([proxySetup, closed])
      // 设连法这一下里客户又点了一次付款、或者换了账号：这个窗口已经作废，交给新的那次。
      if (!isCurrent() || closeIfQrExpired()) return
      await waitForPaymentPage(window.loadURL(targetUrl, loadOptions), committedOrClosed)
      // 旧页面还没交给客户就被另一单替换，不能把新窗口当成旧页面打开成功。
      if (paymentWindow && paymentWindow !== window) throw new Error('付款窗口已替换')
      if (!isCurrent() || closeIfQrExpired()) return
      showFallbackTimer = setTimeout(reveal, paymentWindowShowFallbackMs)
      showFallbackTimer.unref?.()

      const openedAt = Date.now()
      const deadline = Math.min(openedAt + paymentWindowMaxLifetimeMs, qrDeadline)
      let inspectionInFlight = false
      let terminalDetectionArmed = false
      // 只有账号后端查到的订单结果走这里：到账、失败、过期都由它说了算。
      const finish = (status: PaymentWindowTerminalStatus) => {
        if (closeWindow()) emit({ status, tradeNo })
      }
      const inspect = async () => {
        if (!isCurrent()) return
        if (Date.now() >= deadline) {
          closeAndKeepConfirming('time-limit')
          return
        }
        if (inspectionInFlight) return
        inspectionInFlight = true
        try {
          const snapshot = await window.webContents.executeJavaScript(`(() => {
            const title = typeof document.title === 'string' ? document.title : '';
            const body = typeof document.body?.innerText === 'string' ? document.body.innerText : '';
            return (title + '\\n' + body).slice(0, ${paymentPageSnapshotLimit});
          })()`, true)
          if (!isCurrent()) return
          if (!terminalDetectionArmed) {
            terminalDetectionArmed = isPaymentWindowReady(snapshot)
            if (!terminalDetectionArmed) return
          }
          const status = detectPaymentWindowTerminalStatus(snapshot)
          if (status) closeAndKeepConfirming(status === 'failed' ? 'page-failed' : 'page-expired')
        } catch {
          // Third-party pages may block inspection while navigating; the next bounded tick retries.
        } finally {
          inspectionInFlight = false
        }
      }
      const inspectOrder = async () => {
        if (!isCurrent() || orderQueryInFlight || !orderStatusReader) return
        try {
          orderQueryInFlight = orderStatusReader()
          const status = await orderQueryInFlight
          if (!isCurrent()) return
          // A provider page cannot establish payment success. Only the
          // authenticated account backend may report that this order settled.
          if (status === 'success' || status === 'failed' || status === 'expired') finish(status)
        } catch (error) {
          if (!isCurrent()) return
          if (error instanceof RealmAccountError && error.code === 'STALE') {
            destroySilently(window)
            release(window)
          }
          // A transient account/network error leaves the next bounded tick
          // free to retry; it must never be translated into payment success.
        } finally {
          orderQueryInFlight = undefined
        }
      }
      monitorTimer = setInterval(() => void inspect(), paymentWindowMonitorIntervalMs)
      monitorTimer.unref?.()
      if (orderStatusReader) {
        orderMonitorTimer = setInterval(() => void inspectOrder(), paymentOrderMonitorIntervalMs)
        orderMonitorTimer.unref?.()
      }
      void inspect()
    } catch (error) {
      // 销毁时首次导航的 ERR_ABORTED 可能比 closed 先入队。关窗已经接手查单，不能再用「打开失败」盖掉它。
      if (tradeNo && !paymentWindow) return
      if (isCurrent()) stopMonitoring()
      if (!window.isDestroyed()) destroySilently(window)
      release(window)
      // 运行日志会记下 cause。Electron 加载失败的原错误把整个付款地址写在 message 和 url 上，
      // 订单号、签名都在里面（二维码那一页连付款码图片也在），而付款这边的日志一向只记 origin。
      // 所以原因只留错误码：证书、解析、被重置照样分得清，ipc 记失败时的 networkFailure 也还认得出。
      throw new Error(paymentPageOpenFailedMessage, { cause: { code: networkFailureCode(error) } })
    }
  }

  return {
    async open(form, parent) {
      openRequestGeneration += 1
      const validated = validatePaymentForm(form, packageSite)
      await openTarget(validated.action, validated, parent, {
          extraHeaders: 'Content-Type: application/x-www-form-urlencoded\r\nCache-Control: no-store\r\n',
          postData: [{
            type: 'rawData',
            bytes: Buffer.from(validated.encodedBody, 'utf8'),
          }],
      }, validated.tradeNo)
    },
    async openUrl(url, parent, tradeNo = null) {
      openRequestGeneration += 1
      const validated = validatePaymentUrl(url, packageSite)
      await openTarget(validated.url, validated, parent, undefined, tradeNo)
    },
    async openQrCode(input, parent) {
      const requestGeneration = ++openRequestGeneration
      const validated = validatePaymentQrCode(input)
      // 二维码库连带它的 PNG 编码有五十多个文件，只有扫码付款用得到，点到这一步才加载，不拖慢开机。
      const QRCode = (await import('qrcode')).default
      const size = choosePaymentQrSize(validated.code)
      const image = await QRCode.toDataURL(validated.code, {
        errorCorrectionLevel: 'M', margin: paymentQrQuietZone, width: size * 2, color: paymentQrColor,
      })
      if (requestGeneration !== openRequestGeneration) return
      const deadline = validated.expiresAt ? formatPaymentQrDeadline(validated.expiresAt, Date.now()) : null
      // The QR payload is encoded into the image only; the window never
      // navigates to weixin:// or any QR URL.
      const html = buildPaymentQrPage({
        image, size, deadline, tradeNo: validated.tradeNo, receipt: validated.receipt ?? {},
        amount: validated.priceUnknown ? null : formatPaymentQrAmount(validated.amount, validated.currency),
      })
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
      await openTarget(dataUrl, 'qr', parent, undefined, validated.tradeNo, validated.expiresAt)
      // 生成图片、设置代理或首次导航期间码都可能到期。
      assertUntrackedQrActive(validated)
    },
    close() {
      openRequestGeneration += 1
      const window = paymentWindow
      const order = activeOrder
      stopMonitoring()
      if (window && !window.isDestroyed()) {
        // 同 finish：close() 会被付款页的 beforeunload 拦下，界面说关了、窗口却还开着（#1157 第 15 条）。
        destroySilently(window)
        release(window)
        // 点界面上的「关闭支付窗口」和点窗口右上角的 × 是一回事：付过款的照样等到账。
        // 没有能查的订单时仍旧不出声（旧行为），界面自己收起提示。
        if (order?.window === window) reportClosed(order, order.tradeNo)
      }
    },
    destroy() {
      suspended = null
      stopAll()
    },
    suspend(owner) {
      const window = paymentWindow && !paymentWindow.isDestroyed() ? paymentWindow : null
      suspended = owner === null ? null
        : window ? { owner, kind: 'window', tradeNo: paymentTradeNo }
        : followUpOrder ? { owner, kind: 'follow-up', ...followUpOrder }
        : null
      stopAll()
    },
    resume(owner) {
      const held = suspended
      suspended = null
      // 换了人、退出了：上一个人的订单不替新的人确认，也不报（同 destroy()）。
      if (!held || owner === null || held.owner !== owner) return
      // 换账号那一下已经让原来的查询器作废（它认的是当时那一次登录），同一个人重新建一个。
      let reader: PaymentOrderStatusReader | undefined
      try { reader = held.tradeNo ? options.createOrderStatusReader?.(held.tradeNo) : undefined } catch { reader = undefined }
      if (held.kind === 'window') {
        // 界面还停在「等待支付结果」：照客户自己关窗那样补报一次，付过款的照样等到账（0.2.27 发版前复查第 2 块第 7 条）。
        reportClosed(reader && held.tradeNo ? { tradeNo: held.tradeNo, reader } : null, held.tradeNo, 'account-switch')
      } else if (reader) {
        // 界面已经说过「已关闭」、正等着后台的结果：悄悄接着确认，不再报一次。
        startFollowUp(held.tradeNo, reader, held.startedAt)
      }
    },
    isOpen() {
      return Boolean(paymentWindow && !paymentWindow.isDestroyed())
    },
    hasPendingQrCheck() {
      return followUpOrder?.pendingQrCheck === true
    },
  }
}
