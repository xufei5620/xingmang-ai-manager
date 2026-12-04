import { accountSiteFor, type PackageSite } from '../../../../electron/package-site'
import type { AccountSiteId } from './api'
import { accountSources } from './state'

/**
 * 两套包各认一种账号，互不提对方、互不引导（yoyo 2026-12-04：「星芒站点不要再有历史站的任何信息，也不能引导客户去历史站」
 * 「历史站也不用引导星芒站」「后续两个软件分别只对应两个站点，相互之间不关联」）。这里只写这一套自己的账号。
 */
export interface PackageAccountCopy {
  /** 这套包认的那种账号。 */
  accountSite: AccountSiteId
  /** 这套包能不能注册：只有星芒站那套能（历史站那套只登录，yoyo 2026-12-04「那就历史站还是只有登录吧」）。 */
  registration: boolean
}

export function packageAccountCopy(site: PackageSite | undefined): PackageAccountCopy {
  const accountSite = accountSiteFor(site)
  return { accountSite, registration: accountSite === 'solov' }
}

/** 本机存着另一种账号时欢迎页那一屏的字：只说这一套认的账号，不说存着的是哪种、也不说去哪儿装。 */
export interface OtherPackageNotice {
  /** 标题分两行：「请登录」+ 这一套认的账号。 */
  title: [string, string]
  body: string
  signIn: string
  support: string
}

export function otherPackageNotice(site: PackageSite | undefined): OtherPackageNotice {
  const own = accountSources[accountSiteFor(site)].label
  return {
    title: ['请登录', own],
    body: `本机之前登录的账号无法在本软件中使用，请登录${own}后继续；如有疑问，请联系客服。`,
    signIn: `登录${own}`,
    support: '联系客服',
  }
}
