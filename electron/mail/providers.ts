import type { ConnectionOptions } from 'node:tls'
import { MAIL_DOMAINS, MAIL_REGIONAL_DOMAINS, type MailDomain, type MailProviderId, type MailWebPage } from '../ui-bridge/core/mail-contract'

interface MailProvider {
  readonly name: string
  /** 地址写死，客户和信里的内容都改不了（I10、I12）。 */
  readonly inboxUrl: string
  readonly credentialUrl: string
  readonly defaultHost: string
  /** 同一家里不走 `defaultHost` 的后缀。哪些后缀归哪一家只看契约里的那张表。 */
  readonly otherHosts?: Readonly<Record<string, string>>
  /** 那家网页上管它叫什么，跟引导页写的一样（mail-view.ts）。 */
  readonly credentialName: string
  /** 要客户先打开才能收信的那个开关，网页上的名字；没有这个开关的是 null。 */
  readonly serviceName: string | null
  /** 登录以后不先报上客户端名字，打开收件箱会被拒，写着“Unsafe Login”。 */
  readonly needsClientId: boolean
}

export const mailProviders: Readonly<Record<MailProviderId, MailProvider>> = {
  qq: {
    name: 'QQ 邮箱', inboxUrl: 'https://mail.qq.com/', credentialUrl: 'https://mail.qq.com/', defaultHost: 'imap.qq.com', needsClientId: false, credentialName: '授权码', serviceName: 'IMAP/SMTP',
  },
  netease: {
    name: '163 邮箱', inboxUrl: 'https://mail.163.com/', credentialUrl: 'https://mail.163.com/', defaultHost: 'imap.163.com', needsClientId: true, credentialName: '授权码', serviceName: 'IMAP/SMTP',
    otherHosts: { '126.com': 'imap.126.com', 'yeah.net': 'imap.yeah.net' },
  },
  icloud: {
    name: 'iCloud', inboxUrl: 'https://www.icloud.com/mail/', credentialUrl: 'https://account.apple.com/', defaultHost: 'imap.mail.me.com', needsClientId: false, credentialName: 'App 专用密码', serviceName: null,
  },
  gmail: {
    name: 'Gmail', inboxUrl: 'https://mail.google.com/', credentialUrl: 'https://myaccount.google.com/apppasswords', defaultHost: 'imap.gmail.com', needsClientId: false, credentialName: '应用专用密码', serviceName: null,
  },
}

/** 登录被拒时跟客户说什么。QQ、网易分不出是授权码错还是服务没开，两样都说；苹果没有这个开关。 */
export function describeRefusal(providerId: MailProviderId, failure: 'credential' | 'service-off'): string {
  const { serviceName, credentialName } = mailProviders[providerId]
  if (serviceName !== null) return `${failure === 'credential' ? '授权码不正确，或' : ''}邮箱未开启 ${serviceName} 服务。请按页面步骤开启服务，再粘贴新的授权码。`
  if (providerId === 'gmail' && failure === 'service-off') return '这个 Google 账号不允许通过 IMAP 收信。工作或学校账号请联系管理员。'
  if (failure === 'service-off') return '邮箱未开启 IMAP 服务。请在邮箱网页的设置中开启，然后重试。'
  return `${credentialName}不正确，请重新生成并粘贴`
}

const mail126 = 'https://mail.126.com/'
const mailYeah = 'https://mail.yeah.net/'
const googleSecurity = 'https://myaccount.google.com/security'

/** 给外链白名单用，全等匹配（I12）。 */
export const mailWebUrls: readonly string[] = [...new Set([
  ...Object.values(mailProviders).flatMap(({ inboxUrl, credentialUrl }) => [inboxUrl, credentialUrl]),
  mail126, mailYeah, googleSecurity,
])]

/** 同一账号最多连接一个网易邮箱，复制回信时沿用它的后缀，不从来信里取网址。 */
export function resolveMailWebUrl(providerId: MailProviderId, page: MailWebPage, connectedAddress?: string): string | null {
  switch (page) {
    case 'two-step': return providerId === 'gmail' ? googleSecurity : null
    case 'credential-126': return providerId === 'netease' ? mail126 : null
    case 'credential-yeah': return providerId === 'netease' ? mailYeah : null
    case 'credential': return mailProviders[providerId].credentialUrl
    case 'inbox':
      if (providerId === 'netease' && connectedAddress) {
        const domain = readDomain(connectedAddress)
        if (domain === '126.com') return mail126
        if (domain === 'yeah.net') return mailYeah
      }
      return mailProviders[providerId].inboxUrl
  }
}

export function isMailProviderId(value: unknown): value is MailProviderId {
  return typeof value === 'string' && Object.hasOwn(mailProviders, value)
}

export function normalizeMailAddress(value: string): string | null {
  const address = value.replace(/\p{Cf}/gu, '').trim().toLowerCase()
  return address.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(address) ? address : null
}

function readDomain(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase()
}

/** 认不出的是 null。跟页面上的是同一套（mail-view.ts）。 */
function findDomain(domain: string): MailDomain | null {
  const known = new Map<string, MailDomain>(Object.entries(MAIL_DOMAINS)).get(domain)
  if (known !== undefined) return known
  const { names, genericCodes } = MAIL_REGIONAL_DOMAINS
  const [, brand = '', second, country] = /^([a-z]+)\.(com?\.)?([a-z]{2})$/.exec(domain) ?? []
  const name = new Map<string, string>(Object.entries(names)).get(brand)
  if (name === undefined || (second === undefined && genericCodes.some((code) => code === country))) return null
  return { providerId: null, name }
}

function nameAddress(name: string): string {
  return `${name}${name.endsWith('箱') ? '' : ' '}的地址`
}

/**
 * 地址不是选的这一家的，怎么说；是就回 null。页面在连接之前已经拦过一次（mail-view.ts），没拦住的这里照样拦。
 * Gmail 认不出的后缀放行：公司可以把自己的域名放在谷歌那里。
 */
export function describeAddressProblem(providerId: MailProviderId, address: string): string | null {
  const found = findDomain(readDomain(address))
  if (found === null) return providerId === 'gmail' ? null : `请输入 ${nameAddress(mailProviders[providerId].name)}`
  const { providerId: owner, name } = found
  if (owner === null) return `暂不支持${/^[A-Za-z0-9]/.test(name) ? ' ' : ''}${name}`
  return owner === providerId ? null : `这是 ${nameAddress(name)}，请选择 ${mailProviders[owner].name}`
}

/** 地址不是这一家的就没有服务器可连，授权码也就不会交给别家。 */
export function resolveMailHost(providerId: MailProviderId, address: string): string | null {
  if (describeAddressProblem(providerId, address) !== null) return null
  const { defaultHost, otherHosts = {} } = mailProviders[providerId]
  const domain = readDomain(address)
  return Object.hasOwn(otherHosts, domain) ? otherHosts[domain] : defaultHost
}

/** 苹果写的是用 @ 前面那段登录，不行再用整个地址；别家都用整个地址。 */
export function mailLoginNames(providerId: MailProviderId, address: string): readonly string[] {
  return providerId === 'icloud' ? [address.slice(0, address.lastIndexOf('@')), address] : [address]
}

/**
 * 和界面一样，先去掉分组横线、空格和复制时夹进的不可见字符。
 * 苹果给的 App 专用密码就是四组中间带横线的样子，不带横线行不行没有官方说法，所以交回那个样子。
 */
export function normalizeMailCredential(value: string, providerId?: MailProviderId): string | null {
  const credential = value.replace(/[\s\p{Cc}\p{Cf}-]/gu, '')
  if (!/^[\x21-\x7e]{6,64}$/.test(credential)) return null
  return providerId === 'icloud' && credential.length === 16 ? credential.replace(/(.{4})(?!$)/g, '$1-') : credential
}

export function maskMailAddress(address: string): string {
  const at = address.lastIndexOf('@')
  const name = address.slice(0, at)
  return `${name.slice(0, 1)}***${name.length > 2 ? name.slice(-1) : ''}${address.slice(at)}`
}

export const MAIL_PORT = 993

export function buildMailTlsOptions(host: string): ConnectionOptions {
  return { host, port: MAIL_PORT, servername: host, minVersion: 'TLSv1.2', rejectUnauthorized: true }
}
