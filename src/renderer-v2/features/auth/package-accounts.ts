import { accountSiteFor, type PackageSite } from '../../../../electron/package-site'
import type { AccountSiteId } from './api'

/**
 * 两套包各认一种账号，互不提对方、互不引导（yoyo 2026-12-04：「星芒站点不要再有历史站的任何信息，也不能引导客户去历史站」
 * 「历史站也不用引导星芒站」「后续两个软件分别只对应两个站点，相互之间不关联」）。这里只写这一套自己的账号。
 */
export interface PackageAccountCopy {
  /** 这套包认的那种账号。 */
  accountSite: AccountSiteId
  /** 这套包能不能注册：只有星芒站那套能（历史站那套只登录，yoyo 2026-12-04「那就历史站还是只有登录吧」）。 */
  registration: boolean
  /**
   * 这套包的账号能不能做视频剪辑：历史账号没有视频模型（创作页对它是 unsupported），欢迎页就不提视频剪辑
   * （C4-39「历史欢迎去视频」，yoyo 12-14「这些都要放进0.2.27」）。
   */
  video: boolean
}

export function packageAccountCopy(site: PackageSite | undefined): PackageAccountCopy {
  const accountSite = accountSiteFor(site)
  return { accountSite, registration: accountSite === 'solov', video: accountSite === 'solov' }
}

