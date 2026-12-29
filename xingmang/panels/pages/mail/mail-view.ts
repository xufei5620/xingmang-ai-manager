import type { MAIL_DOMAINS, MAIL_REGIONAL_DOMAINS, MailBucket, MailDomain, MailItem, MailProviderId, MailReport, MailReportSummary, MailWebPage } from '../../../core/mail-contract'

export const mailProviderIds: ReadonlyArray<MailProviderId> = ['qq', 'netease', 'icloud', 'gmail']

export const mailProviderNames: Readonly<Record<MailProviderId, string>> = { qq: 'QQ 邮箱', netease: '163 邮箱', icloud: 'iCloud', gmail: 'Gmail' }

interface CredentialGuide {
  host: string
  credentialName: string
  addressPlaceholder: string
  steps: ReadonlyArray<{ title: string; note?: string }>
  picture: { title: string; subtitle: string; rows: readonly [string, string]; target: 0 | 1; action: string }
}

/** 不同版本菜单位置会变，用各家帮助页里的服务名称指路。窄窗口没有右边的示意图。 */
export const credentialGuides: Readonly<Record<MailProviderId, CredentialGuide>> = {
  qq: {
    host: 'mail.qq.com', credentialName: '授权码', addressPlaceholder: 'QQ 号@qq.com',
    steps: [
      { title: '登录网页版 QQ 邮箱' },
      { title: '在设置中找到 IMAP/SMTP 服务', note: '部分版本在“账户”里。' },
      { title: '开启服务，按提示验证', note: '已经开启过？选择“生成授权码”。' },
      { title: '复制 16 位授权码，回到这里粘贴' },
    ],
    picture: { title: '设置', subtitle: '邮箱服务', rows: ['POP3/SMTP 服务', 'IMAP/SMTP 服务'], target: 1, action: '开启' },
  },
  netease: {
    host: 'mail.163.com', credentialName: '授权码', addressPlaceholder: '名字@163.com',
    steps: [
      { title: '按邮箱后缀登录网易邮箱网页版' },
      { title: '在设置中选择“POP/SMTP/IMAP”', note: '也可能显示为“POP3/SMTP/IMAP”。' },
      { title: '开启 IMAP，按提示验证', note: '已经开启过？选择“新增授权密码”。' },
      { title: '复制 16 位授权码', note: '只显示一次，请先粘贴再关闭网页。' },
    ],
    picture: { title: '设置', subtitle: 'POP/SMTP/IMAP', rows: ['POP3', 'IMAP'], target: 1, action: '开启' },
  },
  icloud: {
    host: 'account.apple.com', credentialName: 'App 专用密码', addressPlaceholder: '名字@icloud.com',
    steps: [
      { title: '先为 Apple 账户开启双重认证' },
      { title: '在“登录和安全”中选择“App 专用密码”' },
      { title: '选择“生成 App 专用密码”，按提示操作' },
      { title: '填写 @icloud.com 邮箱地址，粘贴生成的密码', note: '请用实际收信地址，别填登录 Apple 账户的手机号或其他邮箱。密码里的横线可以保留。' },
    ],
    picture: { title: '登录和安全', subtitle: 'Apple 账户', rows: ['双重认证', 'App 专用密码'], target: 1, action: '生成' },
  },
  gmail: {
    host: 'myaccount.google.com', credentialName: '应用专用密码', addressPlaceholder: '名字@gmail.com',
    steps: [
      { title: '先为 Google 账号开启两步验证', note: '在“安全性与登录”中开启。已开启可直接做下一步。' },
      { title: '打开应用专用密码页面', note: '工作或学校账号找不到此选项时，请联系管理员。' },
      { title: '为星芒创建应用专用密码' },
      { title: '复制 16 位应用专用密码，回到这里粘贴' },
    ],
    picture: { title: 'Google 账号', subtitle: '登录前准备', rows: ['两步验证', '应用专用密码'], target: 1, action: '创建' },
  },
}

/** 跟契约里的 `MAIL_DOMAINS` 是同一份：页面只能引契约的类型，抄在这里，差一个字就编译不过。 */
export const mailDomains: typeof MAIL_DOMAINS = {
  'qq.com': { providerId: 'qq', name: 'QQ 邮箱' },
  'vip.qq.com': { providerId: 'qq', name: 'QQ 邮箱' },
  'foxmail.com': { providerId: 'qq', name: 'Foxmail 邮箱' },
  '163.com': { providerId: 'netease', name: '163 邮箱' },
  '126.com': { providerId: 'netease', name: '126 邮箱' },
  'yeah.net': { providerId: 'netease', name: 'yeah.net 邮箱' },
  'icloud.com': { providerId: 'icloud', name: 'iCloud' },
  'me.com': { providerId: 'icloud', name: 'iCloud' },
  'mac.com': { providerId: 'icloud', name: 'iCloud' },
  'gmail.com': { providerId: 'gmail', name: 'Gmail' },
  'googlemail.com': { providerId: 'gmail', name: 'Gmail' },
  'outlook.com': { providerId: null, name: 'Outlook 邮箱' },
  'hotmail.com': { providerId: null, name: 'Outlook 邮箱' },
  'live.com': { providerId: null, name: 'Outlook 邮箱' },
  'msn.com': { providerId: null, name: 'Outlook 邮箱' },
  'windowslive.com': { providerId: null, name: 'Outlook 邮箱' },
  'vip.163.com': { providerId: null, name: '163 VIP 邮箱' },
  'vip.126.com': { providerId: null, name: '126 VIP 邮箱' },
  '188.com': { providerId: null, name: '188 邮箱' },
  'vip.188.com': { providerId: null, name: '188 VIP 邮箱' },
  'sina.com': { providerId: null, name: '新浪邮箱' }, 'sina.cn': { providerId: null, name: '新浪邮箱' }, 'sina.com.cn': { providerId: null, name: '新浪邮箱' }, 'vip.sina.com': { providerId: null, name: '新浪邮箱' }, 'vip.sina.cn': { providerId: null, name: '新浪邮箱' },
  'sohu.com': { providerId: null, name: '搜狐邮箱' }, 'vip.sohu.com': { providerId: null, name: '搜狐邮箱' },
  'aliyun.com': { providerId: null, name: '阿里云邮箱' },
  '139.com': { providerId: null, name: '139 邮箱' },
  '189.cn': { providerId: null, name: '189 邮箱' },
  'wo.cn': { providerId: null, name: '沃邮箱' }, 'wo.com.cn': { providerId: null, name: '沃邮箱' },
  '21cn.com': { providerId: null, name: '21CN 邮箱' },
  'tom.com': { providerId: null, name: 'TOM 邮箱' }, 'vip.tom.com': { providerId: null, name: 'TOM 邮箱' },
  '163.net': { providerId: null, name: '163.net 邮箱' },
  '263.net': { providerId: null, name: '263 邮箱' },
  '2980.com': { providerId: null, name: '2980 邮箱' },
  '88.com': { providerId: null, name: '88 邮箱' },
  'dingtalk.com': { providerId: null, name: '钉钉邮箱' },
  'petalmail.com': { providerId: null, name: '花瓣邮箱' },
  'sogou.com': { providerId: null, name: '搜狗邮箱' },
  'eyou.com': { providerId: null, name: '亿邮邮箱' },
  'yahoo.com': { providerId: null, name: 'Yahoo 邮箱' }, 'ymail.com': { providerId: null, name: 'Yahoo 邮箱' }, 'rocketmail.com': { providerId: null, name: 'Yahoo 邮箱' },
  'aol.com': { providerId: null, name: 'AOL 邮箱' }, 'aim.com': { providerId: null, name: 'AOL 邮箱' }, 'aol.co.uk': { providerId: null, name: 'AOL 邮箱' }, 'aol.de': { providerId: null, name: 'AOL 邮箱' }, 'aol.fr': { providerId: null, name: 'AOL 邮箱' },
  'proton.me': { providerId: null, name: 'Proton 邮箱' }, 'protonmail.com': { providerId: null, name: 'Proton 邮箱' }, 'protonmail.ch': { providerId: null, name: 'Proton 邮箱' }, 'pm.me': { providerId: null, name: 'Proton 邮箱' },
  'tutanota.com': { providerId: null, name: 'Tuta 邮箱' }, 'tuta.com': { providerId: null, name: 'Tuta 邮箱' }, 'tuta.io': { providerId: null, name: 'Tuta 邮箱' }, 'tutamail.com': { providerId: null, name: 'Tuta 邮箱' },
  'gmx.com': { providerId: null, name: 'GMX 邮箱' }, 'gmx.net': { providerId: null, name: 'GMX 邮箱' }, 'gmx.de': { providerId: null, name: 'GMX 邮箱' }, 'gmx.at': { providerId: null, name: 'GMX 邮箱' }, 'gmx.ch': { providerId: null, name: 'GMX 邮箱' }, 'gmx.fr': { providerId: null, name: 'GMX 邮箱' }, 'gmx.co.uk': { providerId: null, name: 'GMX 邮箱' }, 'gmx.info': { providerId: null, name: 'GMX 邮箱' },
  'yandex.com': { providerId: null, name: 'Yandex 邮箱' }, 'yandex.ru': { providerId: null, name: 'Yandex 邮箱' }, 'yandex.by': { providerId: null, name: 'Yandex 邮箱' }, 'yandex.kz': { providerId: null, name: 'Yandex 邮箱' }, 'yandex.com.tr': { providerId: null, name: 'Yandex 邮箱' }, 'ya.ru': { providerId: null, name: 'Yandex 邮箱' },
  'mail.ru': { providerId: null, name: 'Mail.ru 邮箱' }, 'bk.ru': { providerId: null, name: 'Mail.ru 邮箱' }, 'inbox.ru': { providerId: null, name: 'Mail.ru 邮箱' }, 'list.ru': { providerId: null, name: 'Mail.ru 邮箱' }, 'internet.ru': { providerId: null, name: 'Mail.ru 邮箱' },
  'zoho.com': { providerId: null, name: 'Zoho 邮箱' }, 'zohomail.com': { providerId: null, name: 'Zoho 邮箱' },
  'mail.com': { providerId: null, name: 'Mail.com 邮箱' },
  'fastmail.com': { providerId: null, name: 'Fastmail 邮箱' }, 'fastmail.fm': { providerId: null, name: 'Fastmail 邮箱' },
  'naver.com': { providerId: null, name: 'Naver 邮箱' },
  'daum.net': { providerId: null, name: 'Daum 邮箱' }, 'hanmail.net': { providerId: null, name: 'Daum 邮箱' },
  'web.de': { providerId: null, name: 'WEB.DE 邮箱' },
  't-online.de': { providerId: null, name: 'T-Online 邮箱' },
  'orange.fr': { providerId: null, name: 'Orange 邮箱' },
  'comcast.net': { providerId: null, name: 'Comcast 邮箱' },
  'kakao.com': { providerId: null, name: 'Kakao 邮箱' },
  'hinet.net': { providerId: null, name: 'HiNet 邮箱' },
}

/** 也是跟契约里的同一份。 */
export const mailRegionalDomains: typeof MAIL_REGIONAL_DOMAINS = {
  names: { outlook: 'Outlook 邮箱', hotmail: 'Outlook 邮箱', live: 'Outlook 邮箱', msn: 'Outlook 邮箱', yahoo: 'Yahoo 邮箱' },
  genericCodes: ['ai', 'cc', 'co', 'fm', 'gg', 'im', 'io', 'la', 'ly', 'me', 'sh', 'so', 'to', 'tv', 'vc', 'ws'],
}

function mailSuffix(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase()
}

export const outlookNotice = '暂不支持 Outlook、Hotmail、Live 和 MSN 邮箱'

export function supportedMailSuffixes(providerId: MailProviderId): string {
  return Object.entries(mailDomains).filter(([, owner]) => owner.providerId === providerId).map(([domain]) => `@${domain}`).join(' ')
}

export function mailboxName(providerId: MailProviderId, address: string): string {
  if (providerId !== 'netease') return mailProviderNames[providerId]
  const found = findDomain(address)
  return found?.providerId === 'netease' ? found.name : '网易邮箱'
}

interface GuideLink {
  readonly page: MailWebPage
  readonly host: string
}

const neteaseLinks: readonly GuideLink[] = [
  { page: 'credential', host: credentialGuides.netease.host },
  { page: 'credential-126', host: 'mail.126.com' },
  { page: 'credential-yeah', host: 'mail.yeah.net' },
]

/** 还没填地址时给出三家入口。只把固定的网页编号交给主进程。 */
export function credentialLinks(providerId: MailProviderId, address: string): readonly GuideLink[] {
  if (providerId !== 'netease') return [{ page: 'credential', host: credentialGuides[providerId].host }]
  const suffix = mailSuffix(address)
  const selected = neteaseLinks.find(({ host }) => host === `mail.${suffix}`)
  return selected ? [selected] : neteaseLinks
}

/** 看地址的后缀认，认不出的是 null。跟主进程的是同一套（electron/mail/providers.ts）。 */
function findDomain(address: string): MailDomain | null {
  const domain = mailSuffix(address)
  const known = new Map<string, MailDomain>(Object.entries(mailDomains)).get(domain)
  if (known !== undefined) return known
  const { names, genericCodes } = mailRegionalDomains
  const [, brand = '', second, country] = /^([a-z]+)\.(com?\.)?([a-z]{2})$/.exec(domain) ?? []
  const name = new Map<string, string>(Object.entries(names)).get(brand)
  if (name === undefined || (second === undefined && genericCodes.some((code) => code === country))) return null
  return { providerId: null, name }
}

/** 看后缀认得出是哪一家的；认不出、现在接不了的是 null。 */
export function findMailOwner(address: string): MailProviderId | null {
  return findDomain(address)?.providerId ?? null
}

function isCompleteAddress(address: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address.trim())
}

/** 包括认得但不能连接的邮箱，换掉它们时也要清空原来填的密码。 */
export function isKnownMailAddress(address: string): boolean {
  return isCompleteAddress(address) && findDomain(address) !== null
}

/** 公司域名可能由 Google 托管。已知但不支持的邮箱也没有 owner，仍要按原规则拒绝。 */
export function needsGoogleConfirmation(providerId: MailProviderId, address: string, phase: 'typing' | 'finished' = 'finished'): boolean {
  if (providerId !== 'gmail' || !isCompleteAddress(address) || findDomain(address) !== null) return false
  // gmail.co 既可能还差一个 m，也可能就是客户填的完整后缀。离开输入框和提交时必须按完整地址核对。
  const suffix = mailSuffix(address)
  return phase === 'finished' || !Object.keys(mailDomains).some((domain) => domain.startsWith(suffix))
}

function nameAddress(name: string): string {
  return `${name}${name.endsWith('箱') ? '' : ' '}的地址`
}

function unsupportedMessage(name: string): string {
  return `暂不支持${/^[A-Za-z0-9]/.test(name) ? ' ' : ''}${name}`
}

/** 换一家在哪里选：第一次设置时就在左侧，从设置里添加的要先返回；没有别处可选的是 null。 */
export type SwitchPlace = 'left' | 'back' | null

/** 地址不是选的这一家的，怎么说；是就回 null。Gmail 认不出的后缀放行：公司可以把自己的域名放在谷歌那里。 */
function describeAddressProblem(providerId: MailProviderId, address: string, place: SwitchPlace): string | null {
  const found = findDomain(address)
  const wanted = nameAddress(mailProviderNames[providerId])
  if (found === null) return providerId === 'gmail' ? null : `请输入 ${wanted}，例如 ${credentialGuides[providerId].addressPlaceholder}`
  const { providerId: owner, name } = found
  if (owner === null) return unsupportedMessage(name)
  if (owner === providerId) return null
  const advice = place === null ? `请输入 ${wanted}` : `${place === 'left' ? '请在左侧选择' : '请返回后选择'} ${mailProviderNames[owner]}`
  return `这是 ${nameAddress(name)}，${advice}`
}

/** 已经确定不能用的后缀在离开地址框时说明，不等客户找来授权码。 */
export function unsupportedMailAddress(address: string): string | undefined {
  if (!isCompleteAddress(address)) return undefined
  const found = findDomain(address)
  return found?.providerId === null ? unsupportedMessage(found.name) : undefined
}

/** 两格各自错在哪，没错的不写。 */
export interface CredentialProblems {
  readonly address?: string
  readonly credential?: string
}

/** 和主进程 normalizeMailCredential 一样，校验和提交都用去掉分隔符的值。 */
export function compactMailCredential(value: string): string {
  return value.replace(/[\s\p{Cc}\p{Cf}-]/gu, '')
}

/** 填的像不像授权码，最常见的错是填成了登录密码。 */
function describeCredentialProblem(providerId: MailProviderId, credential: string): string | null {
  const { credentialName } = credentialGuides[providerId]
  const compact = compactMailCredential(credential)
  if (compact === '') return `请输入${credentialName}`
  if (providerId !== 'netease' && /[^a-z]/i.test(compact)) return `这可能是登录密码，请输入 16 位${credentialName}`
  if (compact.length !== 16) return `${credentialName}应为 16 位，当前 ${compact.length} 位`
  return null
}

/**
 * 按“连接”时先在本机看一眼，有一样不对就不连。
 * 填的是另一家的地址时，授权码多半也是那一家的，不挑它的错。
 */
export function checkCredential(providerId: MailProviderId, address: string, credential: string, place: SwitchPlace = 'left'): CredentialProblems {
  const isComplete = isCompleteAddress(address)
  const misplaced = isComplete ? describeAddressProblem(providerId, address, place) : null
  if (misplaced !== null) return { address: misplaced }
  const refused = describeCredentialProblem(providerId, credential)
  return { ...(isComplete ? {} : { address: '请输入完整的邮箱地址' }), ...(refused === null ? {} : { credential: refused }) }
}

const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** `YYYY-MM-DD` 是客户当地的日子。用 UTC 算，换时区、夏令时都不会差一天。 */
export function parseDay(date: string): number {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number)
  return Date.UTC(year, month - 1, day) / 86_400_000
}

export function localDate(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

export function describeDay(date: string): { day: number; monthDay: string; weekday: string } {
  const value = new Date(parseDay(date) * 86_400_000)
  return { day: value.getUTCDate(), monthDay: `${value.getUTCMonth() + 1} 月 ${value.getUTCDate()} 日`, weekday: weekdayNames[value.getUTCDay()] ?? '' }
}

/** 左栏和标题里怎么叫这一天。 */
export function nameDay(date: string, today: string): string {
  const age = parseDay(today) - parseDay(date)
  const { monthDay, weekday } = describeDay(date)
  if (age === 0) return '今天'
  if (age === 1) return '昨天'
  return age > 1 && age < 7 ? weekday : monthDay
}

export function reportTitle(date: string, today: string): string {
  const name = nameDay(date, today)
  return name === '今天' ? '今日汇报' : name === '昨天' ? '昨日汇报' : `${describeDay(date).monthDay}汇报`
}

export function formatReceivedAt(receivedAt: string, now: Date): string {
  const received = new Date(receivedAt)
  if (Number.isNaN(received.getTime())) return ''
  const date = localDate(received)
  const age = parseDay(localDate(now)) - parseDay(date)
  const day = age === 0 ? '今天' : age === 1 ? '昨天' : describeDay(date).monthDay
  return `${day} ${received.getHours()}:${String(received.getMinutes()).padStart(2, '0')}`
}

export interface DeadlineLabel {
  text: string
  urgent: boolean
}

export function describeDeadline(mail: Pick<MailItem, 'bucket' | 'deadline'>, today: string): DeadlineLabel | null {
  const { deadline } = mail
  if (!deadline) return null
  if (deadline.date === null) return { text: deadline.text, urgent: false }
  const days = parseDay(deadline.date) - parseDay(today)
  if (days < 0) return { text: '已过期', urgent: true }
  if (mail.bucket === 'due') return { text: days === 0 ? '今天到期' : days === 1 ? '明天到期' : `还有 ${days} 天`, urgent: days <= 1 }
  const beforeOffWork = deadline.text.includes('下班前') ? '下班前' : ''
  if (days <= 1) return { text: `${days === 0 ? '今天' : '明天'}${beforeOffWork}`, urgent: true }
  return { text: `${describeDay(deadline.date).monthDay}${beforeOffWork || '前'}`, urgent: false }
}

export interface MailGroups {
  reply: ReadonlyArray<MailItem>
  due: ReadonlyArray<MailItem>
  other: ReadonlyArray<MailItem>
}

function byDeadline(left: MailItem, right: MailItem): number {
  const day = (mail: MailItem) => mail.deadline?.date ? parseDay(mail.deadline.date) : Number.POSITIVE_INFINITY
  if (left.done !== right.done) return left.done ? 1 : -1
  const [leftDay, rightDay] = [day(left), day(right)]
  return leftDay === rightDay ? right.receivedAt.localeCompare(left.receivedAt) : leftDay - rightDay
}

/** 可疑的和 AI 没说清楚的排在其他邮件最前面，别的照收信的先后。 */
function byAttention(left: MailItem, right: MailItem): number {
  const weight = (mail: MailItem) => mail.suspicious ? 0 : mail.needsLook ? 1 : 2
  return weight(left) - weight(right) || right.receivedAt.localeCompare(left.receivedAt)
}

export function groupMails(items: ReadonlyArray<MailItem>): MailGroups {
  const pick = (bucket: MailBucket) => items.filter((mail) => mail.bucket === bucket)
  return { reply: pick('reply').sort(byDeadline), due: pick('due').sort(byDeadline), other: pick('other').sort(byAttention) }
}

export function countUnanalyzed({ verification, bank, medical, payroll, custom }: MailReport['filtered']): number {
  return verification + bank + medical + payroll + custom
}

/** 有没有已经分析好的：白天更新了几次，后面那次没做成，前面做好的照样看得到。 */
export function hasAnalyzedMail({ items }: MailReport): boolean {
  return items.some(({ summary }) => summary !== null)
}

export function reportHeadline(report: MailReport): string {
  if (report.status === 'running') {
    return report.phase === 'filtering' ? '正在过滤隐私邮件' : report.phase === 'analyzing' ? '正在分析邮件' : '正在收取邮件'
  }
  if (report.status === 'mailbox-failed') return '未能收取邮件'
  if (report.status !== 'ready') {
    if (!hasAnalyzedMail(report)) return `已收取 ${report.receivedCount} 封，尚未分析`
    return `${report.receivedCount} 封新邮件，${report.items.filter(({ summary }) => summary === null).length} 封尚无分析结果`
  }
  if (report.receivedCount === 0) return '没有新邮件'
  const { reply, due } = groupMails(report.items)
  const open = report.items.filter(({ done }) => !done)
  const pending = open.filter(({ bucket }) => bucket === 'reply').length
  const expiring = open.filter(({ bucket }) => bucket === 'due').length
  const unclear = open.filter(({ needsLook, suspicious }) => needsLook && !suspicious).length
  const suspicious = open.filter((mail) => mail.suspicious).length
  const count = `${report.receivedCount} 封新邮件`
  // 客户常常只看这一句就走：AI 没看明白的、可疑的都不能说成“无需处理”。
  const rest = unclear > 0 ? `，${unclear} 封请查看原文` : ''
  if (pending > 0) return `${count}，${pending} 封待回复${rest}`
  if (expiring > 0) return `${count}，${expiring} 项即将到期${rest}`
  if (unclear > 0) return `${count}，其中 ${unclear} 封请查看原文`
  if (suspicious > 0) return `${count}，其中 ${suspicious} 封疑似诈骗`
  return reply.length + due.length > 0 ? '待回复邮件已全部处理' : `${count}，无需处理`
}

const avatarColors = ['#fbead0', '#dfeaf7', '#e6e2f4', '#dcefea', '#f6e0dc'] as const

/** 同一个人每天都是同一种底色。 */
export function avatarColor(name: string): string {
  let hash = 0
  for (const character of name) hash = (Math.imul(hash, 112_839) + (character.codePointAt(0) ?? 0)) >>> 0
  return avatarColors[hash % avatarColors.length] ?? avatarColors[0]
}

export function avatarLetter(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? '?'
}

export function stepDailyTime(time: string, minutes: number): string {
  const [hour = 0, minute = 0] = time.split(':').map(Number)
  const total = (hour * 60 + minute + minutes + 1440) % 1440
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/** `08:00` 写成 `8:00`。 */
export function showTime(time: string): string {
  return time.replace(/^0(?=\d:)/, '')
}

/** 按日期从新到旧，一天只留最新的一份；`reports` 已经是新的在前。 */
export function listReportDays(reports: ReadonlyArray<MailReportSummary>): ReadonlyArray<MailReportSummary> {
  const seen = new Set<string>()
  return reports.filter(({ date }) => !seen.has(date) && Boolean(seen.add(date))).slice(0, 7)
}

/** 去掉客户那句话里的重复空白，跟主进程认“同一句话”的办法一样。 */
export function draftKey(source: { optionId: string } | { instruction: string }): string {
  return 'optionId' in source ? `option:${source.optionId}` : `custom:${source.instruction.trim().replace(/\s+/g, ' ')}`
}

/** 同意之前要看的说明。2026-12-27 原文已同意，一个字都不改；要改先问 Alex。 */
export function describeDisclosure(modelName: string): string {
  const gap = (side: 'left' | 'right') => /^[a-z0-9]$/i.test((side === 'left' ? modelName[0] : modelName.at(-1)) ?? '') ? ' ' : ''
  return `未过滤的邮件，标题和正文将经星芒服务器发送给${gap('left')}${modelName}${gap('right')}分析。发件人和收件时间不会发送。生成回信草稿或翻译时，会再发送一次该邮件。自动过滤无法保证识别全部隐私邮件。可以随时关闭并删除本机的汇报。`
}
