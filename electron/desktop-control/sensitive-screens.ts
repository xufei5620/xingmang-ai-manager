import type { DesktopBlockedAppKind } from '../ui-bridge/core/desktop-control-contract'
import { compactScreenText, normalizeScreenText } from './screen-text'

/**
 * 第二层：软件本身没问题，正开着的这一页有问题。按窗口标题和网址认（docs/1.0/06 第 3.4 节）。
 */

type ScreenKind = Extract<DesktopBlockedAppKind, 'payment' | 'sign-in'>

const chineseWords: ReadonlyArray<{ readonly kind: ScreenKind, readonly words: readonly string[] }> = [
  { kind: 'payment', words: ['支付', '收银台', '网银', '转账', '转帐', '银行卡', '付款码', '提现', '数字人民币'] },
  { kind: 'sign-in', words: ['登录', '登入', '密码', '验证码', '口令', '动态码', '安全码', '识别码', '通行码', '助记词', '私钥', '恢复短语', '人脸识别', '实名认证'] },
]

/** 英文按整个词认：designing 里有 signin，不能算。 */
const englishWords: ReadonlyArray<{ readonly kind: ScreenKind, readonly pattern: RegExp }> = [
  { kind: 'payment', pattern: /\b(?:check[ -]?out|payments?|pay ?pal|(?:e|online )?banking|bank account|wallets?|cvv2?|cvc2?|wire transfer|credit card|debit card)\b/ },
  {
    kind: 'sign-in',
    pattern: /\b(?:pass ?words?|pass ?codes?|pass ?phrases?|log[ -]?[io]n|sign[ -]?in|sign[ -]?on|authenticat(?:e|ion|or)|verification code|one[ -]time code|2fa|mfa|otp|seed phrase|recovery phrase|private key|secret key)\b/,
  },
]

const wordBreaks = /[_\-.+/=&?#:%]+/g

export function findSensitiveScreenText(value: string): ScreenKind | null {
  const compact = compactScreenText(value)
  const chinese = chineseWords.find(({ words }) => words.some((word) => compact.includes(word)))
  if (chinese) return chinese.kind
  // 网址里的 _ 和 - 也是分隔，换成空格再按整个词认。
  const spaced = normalizeScreenText(value).replace(wordBreaks, ' ')
  return englishWords.find(({ pattern }) => pattern.test(spaced))?.kind ?? null
}

/** 助手照同样的词表再核一遍，见 agent-rules.test-support.ts。网址不用：助手看到网页就停，不分是哪一页。 */
export const sensitiveScreenRules = {
  chinese: chineseWords, english: englishWords.map(({ kind, pattern }) => ({ kind, pattern: pattern.source })), wordBreaks: wordBreaks.source,
}

const sensitiveHosts: ReadonlyArray<{ readonly kind: ScreenKind, readonly hosts: readonly string[] }> = [
  {
    kind: 'payment',
    hosts: [
      'alipay.com', 'alipay.cn', 'pay.weixin.qq.com', 'wx.tenpay.com', 'tenpay.com', '95516.com', 'unionpay.com', 'paypal.com', 'checkout.stripe.com', 'buy.stripe.com',
      'icbc.com.cn', 'ccb.com', 'abchina.com', 'boc.cn', 'bankcomm.com', 'cmbchina.com', 'psbc.com', 'citicbank.com', 'spdb.com.cn', 'cib.com.cn', 'cebbank.com',
      'cmbc.com.cn', 'pingan.com', 'hxb.com.cn', 'cgbchina.com.cn', 'nbcb.com.cn', 'jsbchina.cn', 'binance.com', 'okx.com', 'coinbase.com',
    ],
  },
  { kind: 'sign-in', hosts: ['accounts.google.com', 'login.microsoftonline.com', 'login.live.com', 'appleid.apple.com', 'passport.jd.com', 'login.taobao.com', 'vault.bitwarden.com', 'my.1password.com'] },
]

/**
 * 窗口里是网页时按网址认。只有正经网页给过：浏览器自己的设置页、密码页、本机文件、
 * 脚本地址一律算系统设置；地址读不出来的也算，看不清就不动。
 */
export function classifyWebAddress(address: string): DesktopBlockedAppKind | null {
  // 浏览器地址栏常把 https:// 省掉不显示。
  const complete = /^[a-z][a-z0-9+.-]*:/i.test(address) && !/^[a-z0-9.-]+:\d+(?:\/|$)/i.test(address) ? address : `https://${address}`
  let url: URL
  try {
    url = new URL(complete)
  } catch {
    return 'system'
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || !url.hostname) return 'system'
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  const known = sensitiveHosts.find(({ hosts }) => hosts.some((name) => host === name || host.endsWith(`.${name}`)))
  if (known) return known.kind
  let readable = `${url.hostname}${url.pathname}${url.search}${url.hash}`
  try {
    readable = decodeURIComponent(readable)
  } catch {
    // 编码不完整的照原样比。
  }
  return findSensitiveScreenText(readable)
}
