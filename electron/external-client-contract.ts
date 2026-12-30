import type { ProviderId } from './catalog'
import { claudeDesktopDownloadPageUrl } from './claude-desktop-install-failure'
import type { ExternalClientCheckResult } from './external-client-connection'
import type { ExternalToolId, WorkBuddyEdition } from './external-tool-config'

// Only compare processes in the main process. Symbol keys survive object spreads but
// are omitted from both structured clones (IPC) and the JSON snapshot cache.
export const externalClientProcessIds = Symbol('externalClientProcessIds')

export interface ExternalClientRuntimeStatus {
  tool: ExternalToolId
  installed: boolean
  version: string | null
  path: string | null
  installDirectory: string | null
  running: boolean
  readonly [externalClientProcessIds]?: readonly number[]
  installSupported: boolean
  launchSupported: boolean
  detectionError: string | null
  installHint: string | null
  /**
   * 一键安装用不了、但官网有 Windows 安装包时给出的下载页；缺省 = 没有可打开的
   * 下载页（旧行为）。只会是 externalClientOfficialDownloadUrls 里的一条。
   */
  officialDownloadUrl?: string | null
  /**
   * Mac 上星芒存储桶里这一家的最新版（yoyo 2026-10-27「桌面端更新改」，见 macos-desktop-app-update.ts）。
   * 缺省 = 没查（Windows、没装、桶里没有这一家），null = 这一轮没读到。
   */
  latestVersion?: string | null
  /** 装着的比 latestVersion 旧、而且在「应用程序」里，星芒换得了它：首页出「可更新到 v…」。缺省 = 不提醒（旧行为）。 */
  updateAvailable?: boolean
  /**
   * 只有 WorkBuddy 有：认出来的是国内版、海外版（WorkBuddy AI）还是两版都有，国内版在前。path、version 是排第一的那一版的；
   * 写配置每一版各写各的 models.json。缺省 = 没装，或者是不分版本的旧结果（当国内版）。
   */
  workBuddyEditions?: WorkBuddyEdition[]
}

/**
 * 首页卡片上「可更新到 v…」那一下（Mac 上的 Claude Desktop、Codex 桌面端）：换掉装着的那一份。
 * closeRunning = 客户在「还开着」那个框里点了「关掉并更新」；没点过时它开着就不换。缺省（不传）= 安装，旧行为。
 */
export interface DesktopAppUpdateRequest {
  update: true
  closeRunning: boolean
}

export function parseDesktopAppUpdateRequest(value: unknown): DesktopAppUpdateRequest | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('更新参数格式错误')
  const request = value as Record<string, unknown>
  if (Object.keys(request).some((key) => key !== 'update' && key !== 'closeRunning')
    || request.update !== true || typeof request.closeRunning !== 'boolean') throw new Error('更新参数格式错误')
  return { update: true, closeRunning: request.closeRunning }
}

/**
 * 首页「去官网下载」打开的页面：Claude Desktop 缺少系统 winget 时给。主进程外链白名单逐条收录
 * 这几条（I12 全等匹配），所以这里只放完整网址，不拼接。WorkBuddy 不再给下载（yoyo 2026-11-18「下线」）：
 * 原来那条 workbuddy.ai 是海外版的官网，客户照着装的海外版星芒又认不出来。OpenCode 那条随它下架一起拿掉
 * （yoyo 2026-12-06「整个下架」），白名单跟着少一条。
 */
export const externalClientOfficialDownloadUrls = {
  claudeDesktop: claudeDesktopDownloadPageUrl,
} as const satisfies Partial<Record<ExternalToolId, string>>

export interface ExternalClientConnectionStatus {
  /** Valid configuration explicitly associated with the current toolbox account. */
  configured: boolean
  /** Local configuration is complete; does not verify account ownership or live requests. */
  configurationReady?: boolean
  model: string | null
  configurationSource: 'xingmang' | 'other' | 'missing' | 'unknown'
  configurationError: string | null
  /**
   * 用户换了线路以后，星芒替当前账号写的那份还在这个站的另一条线路上，客户端开着所以这次没换
   * （第四十三批 A）。缺省 = 没有要换的。
   */
  routePending?: boolean
  /**
   * routePending 的这一行不用客户回来点「重新检测」：星芒每 5 分钟、回到星芒窗口时看一眼它关没关，
   * 关了就自动换（星芒账号、历史账号都适用）。缺省 = 照旧要点「重新检测」。
   */
  routeRecheck?: boolean
  /**
   * 星芒替它借的那个工具换了 Key，这一份要跟着换，客户端开着所以这次没换（#1113）。星芒每 5 分钟、回到星芒窗口时
   * 看一眼它关没关，关了就自动换，两个站都这样。缺省 = 没有要换的。
   */
  keyPending?: boolean
  /**
   * Claude Desktop 选的是官方登录（用客户自己的 Claude 账号），第三方配置留着也不读。缺省 = 不是
   * （旧行为）。只有 Claude Desktop 会有。
   */
  officialAccount?: boolean
  /**
   * Claude Desktop 正在用的是 CC Switch 加的那份（它固定的编号，见 cc-switch-leftover.ts），不是当前账号的：
   * 首页据此写「已被接管」、给「一键恢复」（yoyo 2026-12-13「桌面端接管」）。缺省 = 不是。只有 Claude Desktop 会有。
   */
  ccSwitchProfile?: boolean
  /**
   * Claude Desktop 用着当前账号那份，开机只读型号列表核出账号上了今天保存会放进菜单的新型号，或者菜单里的一个都对不上了：
   * 首页提示客户保存一次（0.2.27 复查 L1）。只在这次运行的内存里，客户保存一次就没有了。缺省 = 不用。只有 Claude Desktop 会有。
   */
  modelsOutdated?: boolean
  /**
   * 这个客户端从没配置过：星芒和客户都没给它写过配置，也没登过别家（决定单 D7）。装好或登录以后只有这样的
   * 才替客户自动连一次。WorkBuddy 是每一版的 models.json 里都没有指向星芒的模型、星芒也没替当前账号配过它
   * （2026-11-18 起：客户自己加的别家模型不算配置过，自动连只加一条、不碰他的）；OpenCode 是全局配置文件一个都
   * 没有、也没在它里面登过别家（auth.json）；Claude Desktop 是官方和第三方两个数据目录都还不在（一次都没打开过，
   * 自己的 Claude 账号也就没登过）。缺省 = 不是，或者说不准（旧行为：不自动连）。
   */
  pristine?: boolean
}

export interface ExternalClientStatus extends ExternalClientRuntimeStatus, ExternalClientConnectionStatus {
  /** 1.0 本次检测确认正在用另一账号的托管配置。缺省表示没有确凿证据，不能据此判成当前账号。 */
  usesAnotherAccount?: true
  /**
   * 只有开机先摆出来的「上次的检测结果」才有：落盘的时间（已知13）。界面见到它就当作还在检测，
   * 真的检测结果回来会整份替换（见 external-client-snapshot-cache.ts）。缺省 = 这次真检测的结果。
   */
  cachedAt?: string
}

/** 首页开机那一次可以只要上次落盘的结果（见 SystemService.cachedExternalClients）；其余调用方不传。 */
export interface ExternalClientScanOptions {
  cachedOnly?: boolean
  /**
   * 只看 WorkBuddy 这一家（见 SystemService.scanExternalClient）：客户自己装好以后回到星芒窗口，首页那一行还写着
   * 「未安装」时悄悄看一眼（yoyo 2026-11-18「改」）。回的列表里只有这一条，不起整轮盘点。
   */
  only?: 'workbuddy'
}

// OpenCode 下架（yoyo 2026-12-06「整个下架」）：星芒不再显示、检测、安装、打开、连接它，换线路、换 Key 也不再改它的
// 配置；客户电脑上已经装好的 OpenCode 和它的配置原样留着，不卸不删。它仍留在 ExternalToolId 里，因为本机已经存着
// 按它认的数据（替它写配置的归属记录、上次检测结果），同 Gemini CLI 留在 ProviderId 里的理由（catalog.ts）。
// 「替每个客户端做点什么」的地方一律走 externalToolIds / isActiveExternalToolId；只有读老数据才认退役的那个。
export const retiredExternalToolIds = ['opencode'] as const satisfies readonly ExternalToolId[]

export type RetiredExternalToolId = (typeof retiredExternalToolIds)[number]

export type ActiveExternalToolId = Exclude<ExternalToolId, RetiredExternalToolId>

export function isRetiredExternalToolId(value: unknown): value is RetiredExternalToolId {
  return typeof value === 'string' && (retiredExternalToolIds as readonly string[]).includes(value)
}

/**
 * 展示与遍历顺序。首页、反馈报告、检查页和每一轮检测都按这一份走，各处不再自写字面量数组
 * （同 registry/tools.ts 收口展示顺序的理由，AGENTS.md T2）。只有还在管的客户端。
 */
export const externalToolIds: readonly ActiveExternalToolId[] = ['workbuddy', 'claudeDesktop']

/**
 * 客户端显示名，只用来拼主进程给出的中文结论。渲染层 registry/clients.ts 另有
 * 一份有意重复的字面量：那份是界面上的展示，这份进的是自检与反馈报告的文字，
 * 两边不互相 import（同 connectionLayerLabels 的理由，I6）。
 */
export const externalClientNames: Readonly<Record<ExternalToolId, string>> = {
  workbuddy: 'WorkBuddy',
  claudeDesktop: 'Claude Desktop',
  opencode: 'OpenCode',
}

/** 认得这个名字（含已下架的），读本机存着的老数据用。要替它做事（装、打开、连接、自检）用 isActiveExternalToolId。 */
export function isExternalToolId(value: unknown): value is ExternalToolId {
  return value === 'workbuddy' || value === 'claudeDesktop' || value === 'opencode'
}

export function isActiveExternalToolId(value: unknown): value is ActiveExternalToolId {
  return isExternalToolId(value) && !isRetiredExternalToolId(value)
}

export interface ExternalClientInstallProgress {
  tool: ExternalToolId
  /** 同样在下载，系统安装程序接手时不能取消，换回应用自己下载时又可以。 */
  cancellable?: boolean
  /** 先前安装方式未成功，已收到官网下载的实际进度。 */
  switchedToOfficial?: true
  phase: 'queued' | 'checking' | 'downloading' | 'installing' | 'completed' | 'error'
  message: string
  percent: number | null
}

/**
 * 点「打开」以后、真正打开之前替它准备的那一段（现在只有 Windows 上的 Claude Desktop：先从国内
 * npm 镜像替它放好 Claude Code 程序，见 claude-desktop-code-seed.ts）。只带阶段和百分比，
 * 工具行上那句话由界面拼（字是 yoyo 11-04 回「放程序字改」批的）。
 */
export interface ExternalClientLaunchProgress {
  tool: ExternalToolId
  phase: 'downloading' | 'placing'
  /** 下载到百分之几；服务器没说包多大、或者已经在解包时为 null。 */
  percent: number | null
}

/**
 * 点「打开」以后、客户端已经交出去时，还要客户知道的事。现在只有一件：Windows 上星芒是开着 UAC 时右键
 * 「以管理员身份运行」的（trusted-only），打开 Claude Desktop 前那一步不往它的文件夹里写程序
 * （claude-desktop-code-seed.ts 的 not-same-user：普通权限的程序也能改那个文件夹，有意不写，见 AGENTS.md I8），
 * 客户要正常打开星芒再点一次。
 * 只回原因，那句话由界面拼（字是 yoyo 2026-11-19 回「提示改」批的）。缺省 = 没什么要说的（旧行为）。
 */
export interface ExternalClientLaunchResult {
  preparationSkipped?: 'elevated'
}

export type ExternalClientCredential =
  | { kind: 'configured'; provider: ProviderId }
  | { kind: 'account'; keyId: number }
  | { kind: 'manual'; apiKey: string }

export interface ExternalClientConfigRequest {
  credential: ExternalClientCredential
  model: string
  protocol?: 'responses' | 'chat-completions'
  /**
   * 装好或登录以后星芒替客户自动连的那一次（决定单 D7），不是客户在配置窗口里点的。主进程在写之前、
   * 排在同一个写配置的队里再看一眼：这个客户端还是从没配置过（pristine）、也没开着，才写；不是就一个字
   * 不写、报错，免得盖掉客户这几秒里自己刚保存的那份。缺省 = 客户自己点的保存（旧行为）。
   */
  automatic?: true
}

/** 仅主进程内确认换号时使用。核过的清单和本机配置一起决定替代型号。 */
export interface ExternalAccountModelFallback {
  model: string
  unavailable: ReadonlySet<string>
}

export interface ExternalClientConfigResult {
  tool: ExternalToolId
  model: string
  path: string
  files: string[]
  backups: string[]
  outcome: 'configured'
  message: string
  restartRequired: boolean
  /**
   * 保存之后那一次自检的结论。0.2.6~0.2.8 这里恒为 false、成功文案里写着
   * 「未验证实际模型调用」——用户看到「已配好」却在客户端里得不到回话时，
   * 本机没有任何线索可查。现在保存完会把配置回读一遍再用它里面的密钥核对
   * 一次当前账号的模型清单，通不过就在同一张 Notice 上说明卡在哪一层。
   */
  connectionVerified: boolean
  /** 自检结果本身；客户端没装或配置回读不出来时为 null。永不含 Key。 */
  connection: ExternalClientCheckResult | null
}

/**
 * 首页 Claude Desktop 卡上「切回官方账号 / 改用当前账号」的结果。reconnect 是星芒那份配置用不上了
 * （不在了、被换掉了、不是当前账号的密钥），一个字没写，界面接着打开「连接 Claude Desktop」。
 */
export type ExternalClientSourceSwitchResult =
  | { tool: ExternalToolId; target: 'account' | 'official'; outcome: 'switched'; backups: string[]; message: string }
  | { tool: ExternalToolId; target: 'account'; outcome: 'reconnect' }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('客户端配置参数无效')
  return value as Record<string, unknown>
}

function text(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label}格式无效`)
  }
  return value.trim()
}

export function parseExternalClientConfigRequest(input: unknown): ExternalClientConfigRequest {
  const value = record(input)
  const source = record(value.credential)
  let credential: ExternalClientCredential
  if (source.kind === 'configured') {
    // 下线的 Gemini CLI 不再当密钥来源：星芒不再管它的 Key，换了账号它也不跟着换。
    if (source.provider !== 'claude' && source.provider !== 'codex' && source.provider !== 'grok') {
      throw new Error('密钥来源无效')
    }
    credential = { kind: 'configured', provider: source.provider }
  } else if (source.kind === 'account') {
    if (typeof source.keyId !== 'number' || !Number.isSafeInteger(source.keyId) || source.keyId <= 0) throw new Error('密钥 ID 无效')
    credential = { kind: 'account', keyId: source.keyId }
  } else if (source.kind === 'manual') {
    credential = { kind: 'manual', apiKey: text(source.apiKey, '访问密钥', 4096) }
  } else throw new Error('请选择密钥来源')
  if (value.protocol !== undefined && value.protocol !== 'responses' && value.protocol !== 'chat-completions') throw new Error('客户端接口类型无效')
  if (value.automatic !== undefined && value.automatic !== true) throw new Error('客户端配置参数无效')
  return { credential, model: text(value.model, '模型名称', 256), ...(value.protocol ? { protocol: value.protocol } : {}),
    ...(value.automatic === true ? { automatic: true as const } : {}) }
}
