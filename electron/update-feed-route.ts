import type { GenericServerOptions } from 'builder-util-runtime'
import { parseDocument } from 'yaml'
import { readBoundedUtf8FileSync } from './bounded-file'
import { networkFailureCode } from './network-failure'
import type { PackageSite } from './package-site'
import type { AccountRealmId } from './realm-account'
import { relayLineFailureReason, reportedRelayLineFailure } from './relay-line-fetch'
import type { RelayEndpointId } from './relay-sites'
import type { RouteStatus } from './route-status-file'
import type { ServiceStatus } from './service-status'

const primaryUpdateUrl = 'https://updatesnew.shenfengwl.fun/xingmang-manager/'
const directUpdateUrl = 'https://xm-direct.solov.cc/xingmang-manager/'
// 历史站那套包的更新目录（package-site.ts，打包那一侧是 scripts/update-release-utils.cjs 的 API_SITE_UPDATE_URL）。
// 只在线路1 那个域名上有：洛杉矶镜像只放行星芒站目录里的文件。
const historySiteUpdateUrl = 'https://updatesnew.shenfengwl.fun/xingmang-manager-api/'
const maxUpdateConfigBytes = 16 * 1024
const defaultConfigKeys = new Set(['provider', 'url', 'publisherName', 'updaterCacheDirName'])

export interface UpdateFeedRouteOptions {
  activeSolovEndpointId: RelayEndpointId
  platform: string
  isPackaged: boolean
  localBuild?: boolean
}

export interface DirectUpdateFeed {
  feed: GenericServerOptions
  serviceStatusUrl: string
}

function usesDirectUpdateFeed(options: UpdateFeedRouteOptions): boolean {
  return options.activeSolovEndpointId === 'direct'
    && options.platform === 'win32'
    && options.isPackaged
    && options.localBuild !== true
}

/**
 * The mirror serves the existing release bytes, manifests and withdrawal file.
 * It is a fixed transport for the standard Windows release only: custom feeds
 * (including build-time XINGMANG_UPDATE_URL), channels and provider options stay
 * authoritative. Do not derive this URL from an account URL or copy credentials.
 */
export function resolveDirectUpdateFeed(configText: string, options: UpdateFeedRouteOptions): DirectUpdateFeed | null {
  if (!usesDirectUpdateFeed(options) || !isStandardPackagedConfig(configText)) return null
  return {
    feed: { provider: 'generic', url: directUpdateUrl },
    serviceStatusUrl: new URL('service-status.json', directUpdateUrl).href,
  }
}

// 包里的 app-update.yml 是不是星芒站那个标准目录、一项别的设置都没加：只有这样的包才换得了更新地址。
// 打包时给了别的地址（XINGMANG_UPDATE_URL）、加了渠道或请求头的，一律照包里写的走。
function isStandardPackagedConfig(configText: string): boolean {
  if (Buffer.byteLength(configText, 'utf8') > maxUpdateConfigBytes) return false
  try {
    const document = parseDocument(configText, {
      schema: 'core',
      customTags: [],
      resolveKnownTags: false,
      merge: false,
      strict: true,
      uniqueKeys: true,
      logLevel: 'silent',
    })
    if (document.errors.length || document.warnings.length) return false
    const config: unknown = document.toJS({ maxAliasCount: 0 })
    if (typeof config !== 'object' || config === null || Array.isArray(config)) return false
    if (!('provider' in config) || config.provider !== 'generic' || !('url' in config) || config.url !== primaryUpdateUrl) return false
    return Object.keys(config).every((key) => defaultConfigKeys.has(key))
  } catch {
    return false
  }
}

export function locateDirectUpdateFeed(configPath: string, options: UpdateFeedRouteOptions): DirectUpdateFeed | null {
  if (!usesDirectUpdateFeed(options)) return null
  try {
    return resolveDirectUpdateFeed(readBoundedUtf8FileSync(configPath, maxUpdateConfigBytes, '更新配置'), options)
  } catch {
    return null
  }
}

/**
 * 包里写的那个标准更新目录。直连那份只在包里写的正是它时才会用上（resolveDirectUpdateFeed），
 * 所以从直连换回来时设回它，就是设回包里原来那份；别的包从不换地址，用不到它。
 */
export function packagedUpdateFeed(): DirectUpdateFeed {
  return {
    feed: { provider: 'generic', url: primaryUpdateUrl },
    serviceStatusUrl: new URL('service-status.json', primaryUpdateUrl).href,
  }
}

export interface HistorySiteBridgeOptions {
  packageSite: PackageSite
  platform: string
  isPackaged: boolean
  localBuild?: boolean
}

/**
 * 星芒站那套包的「过桥」（yoyo 2026-12-03 选「两包」）：0.2.26 起历史站那套包另有自己的更新目录，可 0.2.25 及以前
 * 装的都是星芒站那套、都挂在星芒站目录上。电脑上只存了历史账号的，改读历史站那个目录，下一次更新装上的就是历史站
 * 那套，以后由那套自己读自己的目录；存了星芒账号、一个账号都没存的照旧读星芒站目录。
 *
 * 只有星芒站那套的标准正式包（Windows、Mac）才过桥：历史站那套本来就读自己的目录，打包时给了别的地址的、本地构建、
 * 开发环境照包里写的走；Linux 版只出星芒站那套，历史站目录里没有它的清单。状态文件跟着换（撤回、分批、最低版本、
 * 远程开关都按那个站的），见下面的 createUpdateFeedRouter。
 */
export function resolveHistorySiteBridgeFeed(configText: string, options: HistorySiteBridgeOptions): DirectUpdateFeed | null {
  if (!usesHistorySiteBridge(options) || !isStandardPackagedConfig(configText)) return null
  return {
    feed: { provider: 'generic', url: historySiteUpdateUrl },
    serviceStatusUrl: new URL('service-status.json', historySiteUpdateUrl).href,
  }
}

function usesHistorySiteBridge(options: HistorySiteBridgeOptions): boolean {
  return options.packageSite === 'xm'
    && (options.platform === 'win32' || options.platform === 'darwin')
    && options.isPackaged
    && options.localBuild !== true
}

export function locateHistorySiteBridgeFeed(configPath: string, options: HistorySiteBridgeOptions): DirectUpdateFeed | null {
  if (!usesHistorySiteBridge(options)) return null
  try {
    return resolveHistorySiteBridgeFeed(readBoundedUtf8FileSync(configPath, maxUpdateConfigBytes, '更新配置'), options)
  } catch {
    return null
  }
}

/** 电脑上存的账号是不是只有历史账号：至少存了一个，而且一个星芒账号都没有。读不到（null）、一个没存都不算。 */
export function storesOnlyHistoryAccounts(realms: readonly AccountRealmId[] | null): boolean {
  return realms !== null && realms.length > 0 && realms.every((realm) => realm === 'api-account')
}

/** 这一次检查读哪个目录：过桥那份，或者星芒站目录的某条线路（直连那份还是包里那份，见 updateFeedLineFor）。 */
export type UpdateFeedChoice = RelayEndpointId | 'history-site'

/** 读账号库最多等多久。它卡住时不能把检查更新一起卡在「正在检查」，等不到就当没存历史账号，照旧读星芒站目录。 */
export const storedAccountsReadTimeoutMs = 3_000

/**
 * 这一次检查读哪个目录。不过桥的包（bridge 为 false）不读账号库；读账号库出错、超时都照旧读星芒站目录：
 * 过桥只是让历史账号客户早点换上历史站那套，没过成也不会断更新。
 */
export async function resolveUpdateFeedChoice(input: {
  line: RelayEndpointId
  bridge: boolean
  storedAccountRealms: () => Promise<readonly AccountRealmId[] | null>
  timeoutMs?: number
}): Promise<UpdateFeedChoice> {
  if (!input.bridge) return input.line
  let timer: NodeJS.Timeout | null = null
  const realms = await Promise.race([
    Promise.resolve().then(input.storedAccountRealms).catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), input.timeoutMs ?? storedAccountsReadTimeoutMs)
      timer.unref?.()
    }),
  ])
  if (timer) clearTimeout(timer)
  return storesOnlyHistoryAccounts(realms) ? 'history-site' : input.line
}

const channelFileNotFoundCode = 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null
  return typeof error.code === 'string' ? error.code : null
}

/**
 * 在历史站目录上没查成、退回星芒站目录有可能查成时，说清是哪一种（只记日志用，不带地址）；换了也白换的返回 null。
 * 头一种是目录里还没有清单：electron-updater 把清单的 404 改报成 ERR_UPDATER_CHANNEL_FILE_NOT_FOUND，不带状态码。
 * 网关出错、连不上一类跟直连那份同一套（classifyDirectFeedFailure）：星芒站目录走直连时可能连得上。
 * 退回去以后可能装上星芒站的新版，那就是加过桥以前的样子，不会断更新。
 */
export function classifyHistorySiteFeedFailure(error: unknown): string | null {
  if (errorCode(error) === channelFileNotFoundCode) return 'manifest-404'
  return classifyDirectFeedFailure(error)?.reason ?? null
}

/** 安装包在历史站目录上没下成（文件不在、下不动、半路断了）：同上，退回星芒站目录再查一次、再下一次。 */
export function classifyHistorySiteDownloadFailure(error: unknown, stalled: boolean): string | null {
  return classifyDirectFeedDownloadFailure(error, stalled)?.reason ?? null
}

export interface UpdateFeedRouterOptions {
  /** 直连那份（只有标准 Windows 正式包有）。 */
  direct: DirectUpdateFeed | null
  /** 过桥那份（只有星芒站那套的标准 Windows、Mac 正式包有）。 */
  historySite: DirectUpdateFeed | null
  /** 真换地址时才调：宿主交给 electron-updater 的 setFeedURL。不许改它的 channel，那个 setter 会顺手打开降级。 */
  setFeed(feed: GenericServerOptions): void
  /** 星芒站目录这会儿走哪条线路（已经过 updateFeedLineFor）。 */
  line(): RelayEndpointId
  /** 一次运行里第一次过桥（entered）、每次退回星芒站目录（left）时调，宿主记日志，客服看得出这台电脑读的是哪个目录。 */
  noteHistorySite?(event: 'entered' | 'left', reason?: string): void
}

export interface UpdateFeedRouter {
  /** 这会儿读的是哪一份。 */
  current(): UpdateFeedChoice
  /**
   * 换到这一份。这个包没有的那份（Mac 没有直连那份，历史站那套、非标准包没有过桥那份）就是包里那份；跟这会儿一样就
   * 不调 setFeed。所以包里写的不是标准目录时从不换地址：只有换走过才会换回包里那份，而换得走的两份都要求标准目录。
   */
  use(choice: UpdateFeedChoice): void
  /** 每次检查前：按这会儿的线路和账号库选一份。 */
  prepare(storedAccountRealms: () => Promise<readonly AccountRealmId[] | null>): Promise<void>
  /** 过桥那份上检查没走通、退回星芒站目录有用时退回去，返回 true（updater 当场在那边再查一次）。 */
  leaveHistorySiteAfterCheck(error: unknown): boolean
  /** 过桥那份上安装包没下成、退回星芒站目录有用时退回去，返回 true（updater 在那边重查一次、再下一次）。 */
  leaveHistorySiteAfterDownload(error: unknown, stalled: boolean): boolean
  /**
   * 读这会儿那份目录里的状态文件（状态文件和清单在同一个目录：撤回、分批、最低版本都要跟着清单是哪个站的）。
   * 过桥那份目录里没有状态文件（404）就算历史站目录还没备好：清单也一起退回星芒站目录，改读那边的，免得拿一个站的
   * 最低版本去拦另一个站的清单。packagedUrl 是包里那份目录的状态文件。
   */
  readServiceStatus(
    read: (url: string, notFound?: () => void) => Promise<ServiceStatus | null>,
    packagedUrl: string,
  ): Promise<ServiceStatus | null>
}

/**
 * 主程序更新这一次读哪份目录：星芒站目录的两条线路（包里那份、直连那份）和过桥那份。开机时是包里那份；
 * 过桥那份没走通（目录里还没有清单或状态文件、连不上、安装包下不成）只退回这一次，下一次检查再试。
 */
export function createUpdateFeedRouter(options: UpdateFeedRouterOptions): UpdateFeedRouter {
  let current: UpdateFeedChoice = 'primary'
  let entered = false

  function use(choice: UpdateFeedChoice): void {
    const target = choice === 'history-site' ? options.historySite : choice === 'direct' ? options.direct : null
    const next: UpdateFeedChoice = target ? choice : 'primary'
    if (next === current) return
    options.setFeed((target ?? packagedUpdateFeed()).feed)
    current = next
  }

  function leaveHistorySite(reason: string): boolean {
    if (current !== 'history-site') return false
    use(options.line())
    options.noteHistorySite?.('left', reason)
    return true
  }

  function serviceStatusUrl(packagedUrl: string): string {
    if (current === 'history-site' && options.historySite) return options.historySite.serviceStatusUrl
    if (current === 'direct' && options.direct) return options.direct.serviceStatusUrl
    return packagedUrl
  }

  // 读这会儿那份目录的状态文件，交回读到的和最后读的是哪个地址。
  async function readStatusOnce(
    read: (url: string, notFound?: () => void) => Promise<ServiceStatus | null>,
    packagedUrl: string,
  ): Promise<{ status: ServiceStatus | null; url: string }> {
    const url = serviceStatusUrl(packagedUrl)
    if (current !== 'history-site') return { status: await read(url), url }
    let missing = false
    const status = await read(url, () => { missing = true })
    if (!missing) return { status, url }
    leaveHistorySite('status-404')
    const fallbackUrl = serviceStatusUrl(packagedUrl)
    return { status: await read(fallbackUrl), url: fallbackUrl }
  }

  return {
    current: () => current,
    use,
    async prepare(storedAccountRealms) {
      use(await resolveUpdateFeedChoice({ line: options.line(), bridge: options.historySite !== null, storedAccountRealms }))
      if (current !== 'history-site' || entered) return
      entered = true
      options.noteHistorySite?.('entered')
    },
    leaveHistorySiteAfterCheck(error) {
      if (current !== 'history-site') return false
      const reason = classifyHistorySiteFeedFailure(error)
      return reason !== null && leaveHistorySite(reason)
    },
    leaveHistorySiteAfterDownload(error, stalled) {
      if (current !== 'history-site') return false
      const reason = classifyHistorySiteDownloadFailure(error, stalled)
      return reason !== null && leaveHistorySite(reason)
    },
    async readServiceStatus(read, packagedUrl) {
      const first = await readStatusOnce(read, packagedUrl)
      // 读的这一阵子换了目录：状态文件监视器同一时间只有一个读在路上，检查前选好目录以后要的那一次，可能搭的是
      // 开机时按包里那份发出去的便车。读到的是上一个目录的，就按这会儿的目录再读一次；只补一次。
      if (first.url === serviceStatusUrl(packagedUrl)) return first.status
      return (await readStatusOnce(read, packagedUrl)).status
    },
  }
}

/**
 * 更新这次走哪份目录（xm 三线路 C15）：应用线路在洛杉矶时走洛杉矶那份镜像；但线路状态文件说洛杉矶那个域名
 * 这会儿指向香港入口（target 为 hkg）时改用包里那份——管理工具自己的流量不走香港。状态文件读不到、
 * 没读过照旧。换的只是下载地址：包里那份和镜像是同一批文件、同一份清单，验签照旧（#944）。
 */
export function updateFeedLineFor(appLine: RelayEndpointId, routeStatus: RouteStatus | null): RelayEndpointId {
  if (appLine === 'direct' && routeStatus?.lines.direct?.target === 'hkg') return 'primary'
  return appLine
}

const directFeedFallbackStatuses: ReadonlySet<number> = new Set([404, 502, 503, 504])

function httpStatusCode(error: unknown): number | null {
  let current: unknown = error
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    const record = current as { statusCode?: unknown; cause?: unknown }
    if (typeof record.statusCode === 'number') return record.statusCode
    current = record.cause
  }
  return null
}

/**
 * 在直连那份更新地址上没查通、换回包里那份有可能查得通时，说清是哪一种（只记日志用，不带地址）；
 * 换了也白换的返回 null。lineFailure：要报给线路那边查一轮健康检查的，只有网络层连不上一类和
 * 502 / 503 / 504（直连那边的网关出错）。直连回的 404 是白名单没放行那一个文件；下得太慢超时是慢，
 * 不是直连坏了（#941 第 3 节）。这两种都只这一次换回来查。
 */
export function classifyDirectFeedFailure(error: unknown): { reason: string; lineFailure: boolean } | null {
  const status = httpStatusCode(error)
  if (status !== null) return directFeedFallbackStatuses.has(status) ? { reason: `http-${status}`, lineFailure: status !== 404 } : null
  const reason = relayLineFailureReason(error)
  return reason ? { reason: networkFailureCode(error) ?? reason, lineFailure: reportedRelayLineFailure(error) !== null } : null
}

// 下到一半连接断了：Chromium 报这两个码。network-failure.ts 的归类表还不认它们（深查 W-7，那边要连带
// 登录、聊天一起改），这里只为下安装包认一下。
const cutShortTransferCode = /\bERR_(?:CONTENT_LENGTH_MISMATCH|INCOMPLETE_CHUNKED_ENCODING)\b/

/**
 * 安装包在直连那份更新地址上没下成、换回包里那份再下一次有可能下成时，说清是哪一种（只记日志用，不带地址）；
 * 换了也白换的（盘满了、文件被占着、下完核对不过）返回 null（D84）。stalled＝看门狗停掉的那一次。
 * 连不上一类和网关出错跟检查同一套（classifyDirectFeedFailure）；下不动、下到一半断了不报给线路那边：
 * 那条线路查账号、发聊天这些小请求可能照样好好的，下得慢不是直连坏了（#941 第 3 节）。
 */
export function classifyDirectFeedDownloadFailure(error: unknown, stalled: boolean): { reason: string; lineFailure: boolean } | null {
  if (stalled) return { reason: 'stalled', lineFailure: false }
  const failure = classifyDirectFeedFailure(error)
  if (failure) return failure
  const code = networkFailureCode(error)
  return code && cutShortTransferCode.test(code) ? { reason: code, lineFailure: false } : null
}
