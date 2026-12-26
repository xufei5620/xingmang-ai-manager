import { createHash } from 'node:crypto'
import type { MailPrivacyCategory } from '../ui-bridge/core/mail-contract'
import type { MailSender } from './mime-decode'
import { removeInvisibleCharacters } from './mime-decode'

/** 验证码与登录提醒没有开关，永远不发给 AI，内容也不留。 */
export type MailSensitivity = 'verification' | MailPrivacyCategory

/** 全角、繁体部首、零宽字都先换回平常的样子再比，不然“验·证·码”就漏过去了。 */
export function normalizeForRules(text: string): string {
  return removeInvisibleCharacters(text.normalize('NFKC')).toLowerCase().replace(/\s+/g, ' ')
}

/** 中文不靠空格分词，把空格和常见的隔断去掉，“验 证 码”“1 2 3 4 5 6”也认得出。 */
function compactText(normalized: string): string {
  return normalized.replace(/[\s·•・_*|~-]+/g, '')
}

interface CategoryRule {
  /** 命中一个就算。 */
  readonly strong: readonly RegExp[]
  /** 单独出现不说明问题，同时有两种才算。 */
  readonly weak: readonly RegExp[]
  readonly domains: readonly string[]
}

const codeWords = '验证码|驗證碼|校验码|动态码|动态密码|动态口令|安全码|安全代码|确认码|激活码|登录码|一次性密码|一次性代码|短信码|提取码'
const verificationSubject = [
  new RegExp(codeWords),
  /登录(?:提醒|通知|警告|异常|确认|保护|验证)|异地登录|异常登录|新设备登录|陌生设备|登录了您的|身份验证|两步验证|二次验证|双重验证|重置(?:您的)?密码|密码重置|密码(?:已)?(?:修改|更改|变更)|(?:修改|更改|找回)密码|忘记密码|(?:验证|激活|确认)(?:您的|你的)?(?:邮箱|账号|帐号|账户|电子邮件)|邮箱(?:验证|激活)|账号安全(?:提醒|通知)/,
]
const verificationSubjectEnglish = /\b(?:(?:verification|security|confirmation|login|log-in|sign-in|signin|access|authentication|one-time|single-use) (?:code|pin|passcode|password)|otp|2fa|mfa|two-factor|two-step|passcode|(?:new|unusual|suspicious) (?:sign-in|sign in|login|log-in|device)|(?:login|sign-in|security) (?:alert|attempt|notification)|reset (?:your |the )?password|password (?:reset|changed|was changed)|(?:verify|confirm|activate) your (?:email|e-mail|account|identity|address))\b/
const verificationBody = [
  // 光提到“验证码”三个字不算，旁边有一串码才算。
  new RegExp(`(?:${codeWords})[^0-9a-z]{0,40}(?:[a-z]{1,3})?[0-9][0-9a-z]{3,7}(?![0-9])`),
  new RegExp(`(?:${codeWords})[^0-9a-z]{0,40}(?=[a-z0-9]*[0-9])[a-z0-9]{4,8}(?![a-z0-9])`),
  new RegExp(`(?<![0-9])[0-9]{4,8}(?![0-9])[^0-9]{0,24}(?:${codeWords})`),
  /(?:检测到|发现|您的).{0,20}(?:在|从|于).{0,40}(?:新设备|陌生设备|异地|其他设备|新的设备).{0,20}登录/,
  /如(?:非|果不是)(?:您|你)?本人(?:操作|登录).{0,40}(?:修改|更改|重置)密码/,
]
const englishCodeWords = '(?:verification|security|confirmation|login|log-in|sign-in|access|authentication|one-time|single-use) (?:code|pin|passcode|password)|your code|otp|passcode'
const shortCode = '(?<![0-9])[0-9][0-9 -]{2,9}[0-9](?![0-9])'
const verificationBodyEnglish = [
  new RegExp(`\\b(?:${englishCodeWords})\\b[^0-9]{0,60}${shortCode}`),
  new RegExp(`${shortCode}[^0-9]{0,40}\\b(?:${englishCodeWords})\\b`),
  /\bnew (?:sign-in|sign in|login)\b.{0,60}\b(?:account|device)\b/,
  /\b(?:reset|change) your password\b.{0,120}\b(?:did not|didn't|ignore|expire)/,
]

const rules: Readonly<Record<MailPrivacyCategory, CategoryRule>> = {
  bank: {
    domains: [
      'icbc.com.cn', 'ccb.com', 'abchina.com', 'abchina.com.cn', 'boc.cn', 'bankofchina.com', 'cmbchina.com', 'bankcomm.com', 'spdb.com.cn', 'citicbank.com', 'cebbank.com', 'cib.com.cn', 'psbc.com', 'cmbc.com.cn', 'hxb.com.cn', 'pingan.com',
      'pingan.com.cn', 'gdb.com.cn', 'cgbchina.com.cn', 'mybank.cn', 'webank.com', 'alipay.com', 'alipay.cn', 'tenpay.com', 'unionpay.com', '95516.com', 'paypal.com', 'stripe.com', 'wise.com', 'payoneer.com', 'chase.com', 'citi.com', 'hsbc.com',
      'hsbc.com.cn', 'hsbc.com.hk', 'hangseng.com', 'bochk.com', 'americanexpress.com', 'visa.com', 'mastercard.com',
    ],
    strong: [
      /信用卡|借记卡|储蓄卡|银行卡|(?:电子|月度|本期)账单|对账单|账单(?:已出|提醒|通知|日)|动账|余额(?:变动|提醒|不足提醒)|账户变动|交易(?:提醒|通知|回执|流水)|消费提醒|(?:还款|扣款|入账|到账|收款|付款|支付|转账|汇款)(?:提醒|通知|成功|失败|回执|凭证|确认)|最低还款|尾号(?:为)?\d{3,4}|银行(?:账号|账户|流水|回单)|开户行|(?:贷款|理财|基金|证券)(?:账户|通知|到期|合同)|(?:电子|增值税)发票|发票(?:已)?开具/,
      /\b(?:bank statement|account statement|credit card|debit card|card ending (?:in|with)|account ending (?:in|with)|payment (?:received|confirmation|receipt|successful|failed|due)|transaction (?:alert|receipt|notification)|wire transfer|bank transfer|direct debit|autopay|iban|swift code|routing number|minimum payment|overdraft)\b/,
    ],
    weak: [/银行/, /账户/, /余额/, /转账/, /汇款/, /还款/, /扣款/, /账单/, /利息/, /贷款/, /\bbank\b/, /\baccount number\b/, /\bbalance\b/, /\bloan\b/, /\binvoice\b/, /\bstatement\b/, /\btransaction\b/],
  },
  medical: {
    domains: ['meinian.com', 'health-100.cn', 'ciming.com', 'guahao.com', 'haodf.com', 'jiankang.com', 'mychart.com'],
    strong: [
      /体检(?:报告|预约|结果|中心|套餐|通知|提醒)|(?:检验|化验|检查|影像|病理|核酸|基因检测)(?:报告|结果|单)|病历|病例|挂号|就诊|门诊|住院|出院|复诊|医嘱|处方|诊断(?:书|证明|结果|报告)|手术(?:通知|安排|同意)|疫苗|取药|孕检|产检|就医|确诊/,
      /\b(?:medical (?:report|record|records|results?|appointment|history)|lab results?|test results? (?:are|is) (?:ready|available)|diagnosis|diagnosed|prescription|your (?:doctor|dr\.?|clinic|physician)|appointment with dr|patient portal|vaccination|biopsy|mri|ct scan)\b/,
    ],
    weak: [/医院/, /医生/, /大夫/, /患者/, /诊所/, /体检/, /症状/, /治疗/, /药品/, /\bhospital\b/, /\bclinic\b/, /\bdoctor\b/, /\bpatient\b/, /\btreatment\b/, /\bsymptoms?\b/],
  },
  payroll: {
    domains: ['chinatax.gov.cn', 'mohrss.gov.cn'],
    strong: [
      /工资(?:条|单|明细|发放|表|到账|卡)|薪资|薪酬|薪水|年终奖|绩效(?:工资|奖金)|个税|个人所得税|纳税(?:记录|申报|证明|人识别号)|(?:税务|所得税|增值税)申报|汇算清缴|完税|社保|社会保险|公积金|五险一金|(?:医疗|养老|失业|工伤|生育)保险|医保(?!护)|缴费基数/,
      /\b(?:payslip|pay slip|payroll|pay ?stub|salary (?:slip|statement|details|review)|your salary|tax return|income tax|tax refund|withholding|form w-?2|social security|pension statement|401\(?k\)?)\b/,
    ],
    weak: [/工资/, /税务/, /奖金/, /津贴/, /补贴/, /报税/, /税额/, /\bsalary\b/, /\btax\b/, /\bbonus\b/, /\bcompensation\b/],
  },
}

export function isMailDomain(address: string, domains: readonly string[]): boolean {
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase()
  return domains.some((expected) => domain === expected || domain.endsWith(`.${expected}`))
}

/** 英文按单词比，中文去掉空格比，两份都给规则看。 */
function matches(patterns: readonly RegExp[], normalized: string, compact: string): number {
  return patterns.filter((pattern) => pattern.test(normalized) || pattern.test(compact)).length
}

/** `text` 必须是没裁过的全文：账单的字样常在最后一段。一封信可以同时算好几类，全都记下来。 */
export function classifyMail(subject: string, text: string, sender: MailSender): readonly MailSensitivity[] {
  const title = normalizeForRules(subject)
  const compactTitle = compactText(title)
  const whole = `${title} ${normalizeForRules(text)}`
  const compactWhole = compactText(whole)
  const found: MailSensitivity[] = []
  if (verificationSubjectEnglish.test(title) || verificationBodyEnglish.some((pattern) => pattern.test(whole))
    || matches(verificationSubject, title, compactTitle) > 0 || matches(verificationBody, whole, compactWhole) > 0) found.push('verification')
  for (const category of ['bank', 'medical', 'payroll'] as const) {
    const { strong, weak, domains } = rules[category]
    if (isMailDomain(sender.address, domains) || matches(strong, whole, compactWhole) > 0 || matches(weak, whole, compactWhole) >= 3) found.push(category)
  }
  return found
}

export function normalizeKeyword(keyword: string): string {
  return compactText(normalizeForRules(keyword))
}

export function matchesKeyword(subject: string, text: string, keywords: readonly string[]): boolean {
  const compact = compactText(normalizeForRules(`${subject} ${text}`))
  return keywords.some((keyword) => {
    const wanted = normalizeKeyword(keyword)
    return wanted !== '' && compact.includes(wanted)
  })
}

export interface MailRuleSettings {
  readonly filtered: Readonly<Record<MailPrivacyCategory, boolean>>
  readonly blockedKeywords: readonly string[]
  readonly isSenderBlocked: (address: string) => boolean
  /** 关键词和不发送的发件人是现在这一套的记号，见 describeCustomRules。 */
  readonly customRules: string
}

/** 客户自己定的规则没变，这个就不变：上次挡下来的不用重新下载。顺序不算。 */
export function describeCustomRules(keywords: readonly string[], blockedAddresses: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([[...keywords].sort(), [...blockedAddresses].sort()])).digest('hex').slice(0, 32)
}

export type MailBlockReason = MailSensitivity | 'custom'

/** 命中多类按最严的算：只要有一类不许发，就不发。 */
export function findBlockReason(mail: { readonly subject: string; readonly text: string; readonly sender: MailSender; readonly matched: readonly MailSensitivity[] }, settings: MailRuleSettings): MailBlockReason | null {
  if (mail.matched.includes('verification')) return 'verification'
  if (settings.isSenderBlocked(mail.sender.address)) return 'custom'
  const category = (['bank', 'medical', 'payroll'] as const).find((name) => mail.matched.includes(name) && settings.filtered[name])
  if (category) return category
  return matchesKeyword(mail.subject, mail.text, settings.blockedKeywords) ? 'custom' : null
}

interface OfficialIdentity {
  readonly label: string
  readonly names: readonly string[]
  readonly domains: readonly string[]
}

const officialIdentities: readonly OfficialIdentity[] = [
  { label: 'QQ 邮箱', names: ['qq邮箱', 'qqmail', 'qq安全中心', '腾讯', 'tencent'], domains: ['qq.com', 'tencent.com', 'foxmail.com', 'qcloud.com', 'exmail.weixin.qq.com'] },
  { label: '微信', names: ['微信', 'wechat', '微信支付', '微信安全中心'], domains: ['qq.com', 'tencent.com', 'wechat.com', 'weixin.com'] },
  { label: '网易邮箱', names: ['网易', '网易邮箱', '163邮箱', '126邮箱', 'netease'], domains: ['163.com', '126.com', 'yeah.net', 'netease.com', '188.com', '163yun.com', 'service.netease.com'] },
  { label: '支付宝', names: ['支付宝', 'alipay'], domains: ['alipay.com', 'alipay.cn', 'alibaba-inc.com', 'antgroup.com'] },
  { label: '淘宝', names: ['淘宝', '天猫', '淘宝网', 'taobao'], domains: ['taobao.com', 'tmall.com', 'alibaba.com', 'alibaba-inc.com', 'aliexpress.com'] },
  { label: '京东', names: ['京东', '京东商城'], domains: ['jd.com', 'jdcloud.com', '360buy.com'] },
  { label: 'Apple', names: ['apple', '苹果', 'icloud', 'app store', 'appstore'], domains: ['apple.com', 'icloud.com', 'itunes.com', 'me.com'] },
  { label: 'Google', names: ['google', '谷歌', 'gmail'], domains: ['google.com', 'gmail.com', 'youtube.com', 'googlemail.com', 'withgoogle.com'] },
  { label: '微软', names: ['microsoft', '微软', 'outlook', 'office365', 'office 365'], domains: ['microsoft.com', 'outlook.com', 'live.com', 'office.com', 'microsoftonline.com', 'hotmail.com', 'office365.com'] },
  { label: 'PayPal', names: ['paypal'], domains: ['paypal.com', 'paypal.cn', 'paypal-communication.com'] },
  { label: '亚马逊', names: ['amazon', '亚马逊'], domains: ['amazon.com', 'amazon.cn', 'amazon.co.jp', 'amazon.co.uk', 'amazon.de', 'amazonses.com', 'amazonaws.com'] },
  { label: '中国工商银行', names: ['工商银行', '中国工商银行', 'icbc'], domains: ['icbc.com.cn'] },
  { label: '中国建设银行', names: ['建设银行', '中国建设银行', '建行'], domains: ['ccb.com', 'ccb.com.cn'] },
  { label: '中国农业银行', names: ['农业银行', '中国农业银行', '农行'], domains: ['abchina.com', 'abchina.com.cn', '95599.cn'] },
  { label: '中国银行', names: ['中国银行', '中行'], domains: ['boc.cn', 'bankofchina.com', 'bochk.com'] },
  { label: '招商银行', names: ['招商银行', '招行'], domains: ['cmbchina.com'] },
  { label: '交通银行', names: ['交通银行', '交行'], domains: ['bankcomm.com', '95559.com.cn'] },
  { label: '税务机关', names: ['税务局', '国家税务总局', '税务总局', '个人所得税'], domains: ['gov.cn'] },
  { label: '公安机关', names: ['公安局', '公安部', '反诈中心', '网警'], domains: ['gov.cn'] },
  { label: '人民法院', names: ['人民法院', '法院', '最高人民法院'], domains: ['gov.cn', 'court.gov.cn'] },
  { label: '社保机构', names: ['社保局', '人社局', '社会保障局', '医保局'], domains: ['gov.cn'] },
]

const genericWords = /官方|客服|服务|中心|团队|通知|安全|系统|平台|账号|账户|帐号|支持|小助手|助手|邮箱|集团|公司|有限|管理员|运营|(?<![a-z])(?:service|services|support|team|security|account|accounts|center|centre|notice|notification|notifications|noreply|no-reply|admin|mail|email|inc|official|help|desk|customer|care|alert|alerts|store|id|the|com)(?![a-z])|[\s()[\]{}<>（）【】《》“”"'·.,，。、:：_/|&+*!！-]/g
const mailAdministrator = /^(?:邮箱|邮件|邮局|系统|企业邮箱|webmail|mail|email|mailbox|postmaster|it)?(?:系统|服务|安全)?(?:管理员|管理中心|管理部|运维|administrator|admin|support|helpdesk|help desk|postmaster)$/
const pressure = /停用|停止使用|冻结|封停|注销|失效|过期|容量(?:不足|已满|异常)|空间(?:不足|已满)|升级|验证|核实|密码|解锁|立即|24小时|suspend|deactivat|expire|verify|unlock|quota|password|immediately|within 24/

/**
 * 名字写着官方，地址却不是官方的，在本机就认出来。名字去掉“客服”“安全中心”这些字以后必须正好是那家，
 * “腾讯云代理商小王”不算冒充：误标的后果是客户没法用这封信写回信。
 */
export function detectImpersonation(sender: MailSender, subject: string, text: string): string | null {
  const { address } = sender
  if (!address.includes('@')) return null
  const name = normalizeForRules(sender.name).trim()
  const claimed = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/.exec(name)
  if (claimed && name !== address && !isMailDomain(address, [claimed[1]]) && !isMailDomain(name, [address.slice(address.lastIndexOf('@') + 1)])) {
    return '显示的发件地址跟实际地址不一致，请勿点击链接或填写密码。'
  }
  const isPushy = pressure.test(normalizeForRules(`${subject} ${text.slice(0, 2_000)}`))
  for (const { label, names, domains } of officialIdentities) {
    // Apple 也是常见的英文名：名字只有这一个词时，还要看信里有没有催客户做什么。
    const claims = names.some((official) => name.includes(official) && name.replaceAll(official, ' ').replace(genericWords, '') === '' && (isPushy || !/^[a-z ]+$/.test(name) || name !== official))
    if (claims && !isMailDomain(address, domains)) return `发件地址不是${/^[A-Za-z]/.test(label) ? ' ' : ''}${label}${/[A-Za-z]$/.test(label) ? ' ' : ''}官方的，请勿点击链接或填写密码。`
  }
  const isAdministrator = mailAdministrator.test(name.replace(/\s+/g, '')) || mailAdministrator.test(name)
  if (isAdministrator && isPushy) return '发件人自称邮箱管理员，且催促您操作。请勿点击链接或填写密码。'
  return null
}
