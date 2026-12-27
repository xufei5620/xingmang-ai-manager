import type { ConnectionOptions } from 'node:tls'
import type { MailProviderId } from '../ui-bridge/core/mail-contract'

interface MailProvider {
  readonly name: string
  /** 地址写死，客户和信里的内容都改不了（I10、I12）。 */
  readonly inboxUrl: string
  readonly credentialUrl: string
  /** 只认这几个域名；null 是不限，公司用自己域名的 Gmail 也能接。 */
  readonly hosts: Readonly<Record<string, string>> | null
  readonly defaultHost: string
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
    hosts: { 'qq.com': 'imap.qq.com', 'vip.qq.com': 'imap.qq.com', 'foxmail.com': 'imap.qq.com' },
  },
  netease: {
    name: '163 邮箱', inboxUrl: 'https://mail.163.com/', credentialUrl: 'https://mail.163.com/', defaultHost: 'imap.163.com', needsClientId: true, credentialName: '授权码', serviceName: 'IMAP/SMTP',
    hosts: { '163.com': 'imap.163.com', '126.com': 'imap.126.com', 'yeah.net': 'imap.yeah.net' },
  },
  icloud: {
    name: 'iCloud', inboxUrl: 'https://www.icloud.com/mail/', credentialUrl: 'https://account.apple.com/', defaultHost: 'imap.mail.me.com', needsClientId: false, credentialName: 'App 专用密码', serviceName: null,
    hosts: { 'icloud.com': 'imap.mail.me.com', 'me.com': 'imap.mail.me.com', 'mac.com': 'imap.mail.me.com' },
  },
  gmail: {
    name: 'Gmail', inboxUrl: 'https://mail.google.com/', credentialUrl: 'https://myaccount.google.com/apppasswords', defaultHost: 'imap.gmail.com', needsClientId: false, credentialName: '应用专用密码', serviceName: null, hosts: null,
  },
}

/** 登录被拒时跟客户说什么。QQ、网易分不出是授权码错还是服务没开，两样都说；苹果没有这个开关。 */
export function describeRefusal(providerId: MailProviderId, failure: 'credential' | 'service-off'): string {
  const { serviceName, credentialName } = mailProviders[providerId]
  if (serviceName !== null) return `${failure === 'credential' ? '授权码不正确，或' : ''}邮箱未开启 ${serviceName} 服务。请按页面步骤开启服务，再粘贴新的授权码。`
  if (failure === 'service-off') return '邮箱未开启 IMAP 服务。请在邮箱网页的设置中开启，然后重试。'
  return `${credentialName}不正确，请重新生成并粘贴`
}

/** 给外链白名单用，全等匹配（I12）。 */
export const mailWebUrls: readonly string[] = [...new Set(Object.values(mailProviders).flatMap(({ inboxUrl, credentialUrl }) => [inboxUrl, credentialUrl]))]

export function isMailProviderId(value: unknown): value is MailProviderId {
  return typeof value === 'string' && Object.hasOwn(mailProviders, value)
}

export function normalizeMailAddress(value: string): string | null {
  const address = value.trim().toLowerCase()
  return address.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(address) ? address : null
}

export function resolveMailHost(providerId: MailProviderId, address: string): string | null {
  const { hosts, defaultHost } = mailProviders[providerId]
  const domain = address.slice(address.lastIndexOf('@') + 1)
  if (!hosts) return defaultHost
  return Object.hasOwn(hosts, domain) ? hosts[domain] : null
}

/** 苹果写的是用 @ 前面那段登录，不行再用整个地址；别家都用整个地址。 */
export function mailLoginNames(providerId: MailProviderId, address: string): readonly string[] {
  return providerId === 'icloud' ? [address.slice(0, address.lastIndexOf('@')), address] : [address]
}

/** 谷歌、苹果显示时带空格或横线，粘贴进来照样能用。 */
export function normalizeMailCredential(providerId: MailProviderId, value: string): string | null {
  const credential = providerId === 'gmail' ? value.replace(/\s/g, '') : value.trim()
  return /^[\x21-\x7e]{6,64}$/.test(credential) ? credential : null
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
