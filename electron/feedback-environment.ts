import { activeProviderIds, cliCatalog, type ProviderId } from './catalog'
import type { NativeConfigInspection } from './config-files'
import { externalClientNames, externalToolIds, type ExternalClientStatus } from './external-client-contract'
import type { ExternalToolId } from './external-tool-config'
import type { RelayEndpointId, RelayEndpointRoutingSnapshot } from './relay-sites'
import type { RouteFailureLabel } from './route-failure-classifier'
import type { CliStatus, DesktopAppStatus, NetworkRegion, SystemSnapshot, ToolStatus } from './system-service'
import type { ToolRouteCertificateFailure } from './tool-route-controller'
import {
  describeWindowsExecutionProbeFailure,
  type WindowsCliExecutionMode,
  type WindowsExecutionProbeFailureReason,
} from './windows-elevation'

/**
 * 反馈报告头部那段「工具与配置」的纯函数构造器。客服收到报告的第一句总是
 * 「你的 Claude Code 是什么版本、怎么装的、配置指向哪」——这三件事本机早就
 * 知道，没必要让用户再答一轮。
 *
 * 刻意不做的事：不触发任何扫描或网络探测（只读主进程已有的上一份快照），
 * 不写 Key、不写任何地址（base URL 也不写）、不写站点名。配置这一层只回答
 * 「是 / 否 / 未配置 / 未读到」，判断依据是 inspectProviderConfig 已经算好的
 * matchesRelay，不在这里重新拼地址。
 */

export type FeedbackCliStatus = Pick<
  CliStatus,
  'installed' | 'version' | 'installSource' | 'detectionFailed' | 'versionAdvice'
>

export type FeedbackCliConfig = Pick<
  NativeConfigInspection,
  'exists' | 'hasApiKey' | 'matchesRelay' | 'model' | 'codexProviderName' | 'codexProviderShadowed'
>

/**
 * 外部客户端（WorkBuddy / Claude Desktop；已下架的 OpenCode 不再写）在报告里要答的和四个
 * CLI 是同三件事：装没装、什么版本、配置指没指向当前账号。0.2.6 接进来之后这
 * 一段一直只有 CLI，用户反馈「桌面端连不上」时客服手里没有任何线索。
 */
export type FeedbackExternalClient = Pick<
  ExternalClientStatus,
  'tool' | 'installed' | 'version' | 'model' | 'configurationSource' | 'detectionError'
>

export interface FeedbackEnvironmentInput {
  /** 上一次扫描的缓存快照；还没扫过（或取不到）时传 null，整段写「未能读取」。 */
  clis: Readonly<Record<ProviderId, FeedbackCliStatus>> | null
  /** 读一个工具的本地配置。抛错或返回 null 都按「未读到」处理。 */
  readConfig: (provider: ProviderId) => FeedbackCliConfig | null
  /** 上一次客户端检测的缓存快照；没检测过传 null，三行都写「未能读取」。 */
  externalClients?: readonly FeedbackExternalClient[] | null
}

const unreadable = '未能读取'

function installSourceLabel(status: FeedbackCliStatus, provider: ProviderId): string | null {
  // Grok 的安装与更新本来就走原生通道，首页对它不做来源标注（见 #287），
  // 报告里同样不标，免得客服照着一句「其他来源」去指导用户重装。
  if (provider === 'grok') return null
  switch (status.installSource) {
    case 'npm':
      return '应用托管'
    case 'native':
      return '官方安装器'
    case 'path':
      return '其他来源'
    default:
      return null
  }
}

function installationText(status: FeedbackCliStatus, provider: ProviderId): string {
  if (status.detectionFailed === true) return '检测失败'
  if (!status.installed) return '未安装'
  const version = status.version?.trim()
  const source = installSourceLabel(status, provider)
  const head = version ? `已安装 ${version}` : '已安装（版本未知）'
  return source ? `${head}（${source}）` : head
}

function recommendationText(status: FeedbackCliStatus): string {
  const advice = status.versionAdvice
  if (!advice) return ''
  const parts: string[] = []
  if (advice.recommendedVersion) parts.push(`推荐 ${advice.recommendedVersion}`)
  if (advice.blockedReason) parts.push(`已知问题: ${advice.blockedReason}`)
  return parts.length ? `，${parts.join('，')}` : ''
}

function configText(config: FeedbackCliConfig | null): string {
  if (!config) return `配置：${unreadable}`
  if (!config.exists) return '配置：未配置'
  const account = config.matchesRelay ? '指向当前账号' : '未指向当前账号'
  const model = config.model.trim()
  const head = model ? `配置：${account}，模型 ${model}` : `配置：${account}`
  return `${head}${codexProviderText(config)}`
}

/**
 * Codex 的连接名单独写一句：写在 openai 这类内置名下的老配置首页看着「指向当前
 * 账号」，Codex 却不认那张表，客服只看上一行会被带偏。名字是用户能改的配置项，
 * 只留字母数字与 ._- 并截短，免得一份报告里混进换行或长串。
 */
function codexProviderText(config: FeedbackCliConfig): string {
  const name = config.codexProviderName?.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40)
  if (!name) return ''
  return config.codexProviderShadowed === true ? `，连接名 ${name}（Codex 不认，要修）` : `，连接名 ${name}`
}

function readConfigQuietly(
  provider: ProviderId,
  readConfig: FeedbackEnvironmentInput['readConfig'],
): FeedbackCliConfig | null {
  try {
    return readConfig(provider)
  } catch {
    // 一个工具的配置读不出来（权限、目录被替换成链接）不该让整份报告失败。
    return null
  }
}

/**
 * 客户端的配置这一层只答「是 / 否 / 未配置 / 未读到」，判断依据是检测时已经算
 * 好的 configurationSource，不在这里重新读配置文件，也不写地址、不写站点名。
 */
function externalConfigText(client: FeedbackExternalClient): string {
  if (client.configurationSource === 'unknown') return `配置：${unreadable}`
  if (client.configurationSource === 'missing') return '配置：未配置'
  const account = client.configurationSource === 'xingmang' ? '指向当前账号' : '未指向当前账号'
  const model = client.model?.trim()
  return model ? `配置：${account}，模型 ${model}` : `配置：${account}`
}

function externalInstallationText(client: FeedbackExternalClient): string {
  if (client.detectionError) return '检测失败'
  if (!client.installed) return '未安装'
  const version = client.version?.trim()
  // 客服问的第一句就是版本号，所以装了但读不出版本也要说清楚是哪一种。
  return version ? `已安装 ${version}` : '已安装（版本未知）'
}

function externalClientLine(tool: ExternalToolId, clients: readonly FeedbackExternalClient[] | null | undefined): string {
  const name = externalClientNames[tool]
  const client = clients?.find((entry) => entry.tool === tool)
  if (!client) return `${name}: ${unreadable}`
  return `${name}: ${externalInstallationText(client)}；${externalConfigText(client)}`
}

export function buildFeedbackEnvironmentLines(input: FeedbackEnvironmentInput): string[] {
  // 下线的工具（Gemini CLI）星芒不再查它装没装，写进报告只会是一行不准的「未安装」。
  const clis = activeProviderIds.map((provider) => {
    const name = cliCatalog[provider].name
    const status = input.clis?.[provider]
    if (!status) return `${name}: ${unreadable}`
    const installation = `${installationText(status, provider)}${recommendationText(status)}`
    return `${name}: ${installation}；${configText(readConfigQuietly(provider, input.readConfig))}`
  })
  return [...clis, ...externalToolIds.map((tool) => externalClientLine(tool, input.externalClients))]
}

export type FeedbackRuntimeTool = Pick<ToolStatus, 'installed' | 'version' | 'path' | 'tooOld' | 'detectionFailed'>

export type FeedbackCodexDesktop = FeedbackRuntimeTool & Pick<DesktopAppStatus, 'appVersion' | 'running'>

export interface FeedbackRuntimeSnapshot {
  checkedAt: SystemSnapshot['checkedAt']
  runtime: Readonly<Record<keyof SystemSnapshot['runtime'], FeedbackRuntimeTool>>
  codexDesktop: FeedbackCodexDesktop
  region: NetworkRegion
}

/**
 * Mac 的系统版本和芯片。报告头那行「系统」只有内核号和本进程的架构：Apple 芯片上装了 Intel 版时
 * 那里也写 x64，客服分不出是 Intel 机器还是装错了包（#1155）。
 */
export interface FeedbackMacHardware {
  /** process.getSystemVersion()，如 13.6.1；读不到传 null。 */
  systemVersion: string | null
  /** process.arch：装的是哪一版。 */
  appArch: string
  /** 本进程是不是经 Rosetta 转换运行（app.runningUnderARM64Translation）。 */
  translated: boolean
}

/**
 * 「错误报告」「匿名使用统计」这次运行到底发不发（D61）。写的是两个上报器每次发之前问的那个结论，
 * 不只是设置里的勾：开发版、测试包、客服让设了关闭变量的，设置里开着也写「关」。客服在 Sentry
 * 里查不到时，靠这一行分清是没报出来，还是这台电脑本来就不发。
 */
export interface FeedbackPrivacySwitches {
  crashReporting: boolean
  anonymousUsage: boolean
}

export interface FeedbackRuntimeInput {
  /** 上一次扫描的快照；还没扫过时传 null，工具与网络几行都写「未能读取」。 */
  snapshot: FeedbackRuntimeSnapshot | null
  platform: NodeJS.Platform
  /** 只有 Mac 传；缺省时 macOS 版本、Mac 芯片两行不出。 */
  mac?: FeedbackMacHardware | null
  /** 只有 Windows 有意义；其他平台传 null，这一行不出。 */
  executionMode: WindowsCliExecutionMode | null
  /**
   * 启动时那次「是不是管理员」探测的结果：null 或缺省 = 探测成功，原因 = 探测失败
   * （这时按哪种方式处理看 executionMode）。
   */
  executionProbeFailure?: WindowsExecutionProbeFailureReason | null
  /**
   * 「检查」页最近一次「安全证书」那一项的结论（没检查过、或这台电脑没装 Node.js
   * 没出这一项时缺省）。只读已有结果，生成报告不为它起进程。
   */
  certificateTrust?: string | null
  /**
   * 当前账号那个站这次运行生效的线路选项（「自动」再写明这会儿用的是哪条），由
   * resolveFeedbackRelayRoute 给出；不写地址。缺省时这一行不出。
   */
  relayRoute?: string | null
  /**
   * 星芒账号写进 AI 工具配置的那条线路（xm 三线路的工具线路），由 resolveFeedbackToolRoute 给出；
   * 历史账号没有这一行。
   */
  toolRoute?: string | null
  /**
   * 工具线路这次运行最近一次证书没过时对面给的证书（tool-route-controller.ts 的 certificateFailure），
   * 只有星芒账号有。这里写连的 IP：这是星芒线路解析出来的服务器地址，不是客户自己的 IP，
   * 排查是不是路上换了证书要用（需求 5.1.9：具体解析出的 IP 只进本机诊断包）。
   */
  toolRouteCertificate?: ToolRouteCertificateFailure | null
  /** 缺省时这两行不出。 */
  privacy?: FeedbackPrivacySwitches | null
  /** 软件主程序所在目录。 */
  appDirectory: string | null
  dataDirectory: string | null
  /** 本软件替用户装 CLI 的托管目录；算不出来传 null。 */
  managedDirectory: string | null
  locale: string | null
  timeZone: string | null
}

const runtimeToolNames: Readonly<Record<keyof SystemSnapshot['runtime'], string>> = {
  node: '系统 Node.js',
  npm: 'npm',
  python: 'Python',
  git: 'Git',
}

// 网络位置只写粗粒度的地区，公网 IP 和国家代码刻意不进报告：这份报告要发到
// 客服群里，而客服排障只需要知道该走国内还是海外的下载源。
const regionLabels: Readonly<Record<NetworkRegion, string>> = {
  'mainland-china': '中国大陆',
  'outside-mainland-china': '中国大陆以外',
  unknown: '未知',
}

function runtimeToolText(status: FeedbackRuntimeTool): string {
  if (status.detectionFailed === true) return '检测失败'
  if (!status.installed) return '未安装'
  const version = status.version?.trim()
  const head = version ? `已安装 ${version}` : '已安装（版本未知）'
  const tooOld = status.tooOld === true ? '，版本过低' : ''
  const location = status.path?.trim() ? `，位置 ${status.path.trim()}` : ''
  return `${head}${tooOld}${location}`
}

function codexDesktopText(status: FeedbackCodexDesktop): string {
  if (status.detectionFailed === true) return '检测失败'
  if (!status.installed) return '未安装'
  // 渲染层展示的也是 appVersion 优先（features/tools/model.ts），两边说同一个号。
  const version = status.appVersion?.trim() || status.version?.trim()
  const head = version ? `已安装 ${version}` : '已安装（版本未知）'
  return status.running ? `${head}，正在运行` : head
}

function macChipText(mac: FeedbackMacHardware): string {
  // Intel 版只有在 Apple 芯片上才需要 Rosetta，经 Rosetta 跑本身就说明这台是 Apple 芯片。
  if (mac.translated) return 'Apple 芯片，装的是 Intel 版（经 Rosetta 转换运行）'
  if (mac.appArch === 'arm64') return 'Apple 芯片，装的是 M 系列芯片版'
  if (mac.appArch === 'x64') return 'Intel 处理器，装的是 Intel 版'
  return mac.appArch
}

function executionModeText(
  mode: WindowsCliExecutionMode,
  probeFailure: WindowsExecutionProbeFailureReason | null | undefined,
): string {
  // 探测失败时两种处理都可能：看出是高权限的按管理员，什么都没看出来的按普通用户
  // （resolveWindowsCliExecutionModeDetailed）。把原因带上，客服才分得清。
  if (mode === 'same-user') {
    return probeFailure
      ? `普通用户（没能确认是不是管理员：${describeWindowsExecutionProbeFailure(probeFailure)}，已按普通用户处理）`
      : '普通用户'
  }
  if (probeFailure) return `以管理员身份运行（细节没能确认：${describeWindowsExecutionProbeFailure(probeFailure)}，已按管理员处理）`
  return '以管理员身份运行'
}

/**
 * 从扫描快照里只挑报告要用的字段。网络位置在这一步就只剩 region：公网 IP 与
 * 国家代码不进入报告构造器，后面怎么改排版都漏不出去。
 */
export function pickFeedbackRuntimeSnapshot(snapshot: SystemSnapshot | null): FeedbackRuntimeSnapshot | null {
  if (!snapshot) return null
  return {
    checkedAt: snapshot.checkedAt,
    runtime: snapshot.runtime,
    codexDesktop: snapshot.desktopApps.codex,
    region: snapshot.network.region,
  }
}

/**
 * 「连接线路」那一行写什么：当前账号那个站这次运行生效的选项，「自动」再写明这会儿用的是
 * 哪条。选项开机时按设置定下（routing 就是那一份），设置里刚改、还没重启的不算，所以不读
 * 设置里的选择。
 */
export function resolveFeedbackRelayRoute(routing: RelayEndpointRoutingSnapshot, siteId: string | null | undefined): string | null {
  const site = routing.resolve(siteId)
  if (site.id !== 'solov' && site.id !== 'solov-api') return null
  const preference = routing.preferences[site.id]
  if (preference !== 'auto') return `只用${feedbackLineNames[preference]}`
  return `自动（这次用的是${feedbackLineNames[routing.lines()[site.id].line]}）`
}

// 和设置里的选项一个叫法：只说线路1、线路2，不说在哪（yoyo 10-14）。两个账号按入口对应，默认那条（CF）
// 是线路1，直连是线路2。
const feedbackLineNames: Readonly<Record<RelayEndpointId, string>> = { primary: '线路1', direct: '线路2' }

const routeFailureLabelTexts: Readonly<Record<RouteFailureLabel, string>> = {
  normal: '解析到的是星芒的地址',
  hijack: '解析到的不是星芒的地址',
  proxy: '解析被本机代理软件接管',
  unknown: '解析到的地址认不出',
}

/**
 * 「工具线路证书没过」那几行：哪条线路、什么时候、失败标签，再一张证书一行。客服拿颁发者和
 * SHA-256 指纹跟正版证书一比，对不上就是路上有设备换了证书。
 */
export function buildFeedbackToolRouteCertificateLines(failure: ToolRouteCertificateFailure | null | undefined): string[] {
  if (!failure?.certificates.length) return []
  const label = failure.label ? `，标签 ${failure.label}（${routeFailureLabelTexts[failure.label]}）` : ''
  return [
    `工具线路证书没过: ${feedbackLineNames[failure.line]}，${new Date(failure.at).toISOString()}${label}`,
    ...failure.certificates.map((certificate, index) => [
      `收到的证书 ${index + 1}: 连 ${certificate.address}`,
      `颁发者 ${certificate.issuer || '（空）'}`,
      `证书名 ${certificate.subject || '（空）'}`,
      `SHA-256 ${certificate.fingerprint256}`,
      `Node 校验 ${certificate.verifyError ?? '通过'}`,
    ].join('，')),
  ]
}

/** 「工具线路」那一行：只有星芒账号有，写的是工具配置这会儿该用的那条（不写地址）。 */
export function resolveFeedbackToolRoute(toolRouting: RelayEndpointRoutingSnapshot, siteId: string | null | undefined): string | null {
  if (toolRouting.resolve(siteId).id !== 'solov') return null
  return feedbackLineNames[toolRouting.lines().solov.line]
}

/**
 * 客服排障最先问的是「你 Node 几、装在哪」「是不是管理员模式」「国内还是海外
 * 网络」。这些主进程早就知道，这里只把上一次扫描的快照排成几行，不为生成报告
 * 再发任何探测。路径原样给出，家目录由 runtime-log 统一换成占位符（I13）。
 */
export function buildFeedbackRuntimeLines(input: FeedbackRuntimeInput): string[] {
  const lines: string[] = []
  const snapshot = input.snapshot
  if (input.platform === 'darwin' && input.mac) {
    lines.push(`macOS 版本: ${input.mac.systemVersion?.trim() || unreadable}`)
    lines.push(`Mac 芯片: ${macChipText(input.mac)}`)
  }
  for (const key of Object.keys(runtimeToolNames) as Array<keyof SystemSnapshot['runtime']>) {
    const status = snapshot?.runtime[key]
    lines.push(`${runtimeToolNames[key]}: ${status ? runtimeToolText(status) : unreadable}`)
  }
  lines.push(`Codex 桌面端: ${snapshot ? codexDesktopText(snapshot.codexDesktop) : unreadable}`)
  lines.push(`网络位置: ${snapshot ? regionLabels[snapshot.region] : unreadable}`)
  if (input.relayRoute?.trim()) lines.push(`连接线路: ${input.relayRoute.trim()}`)
  if (input.toolRoute?.trim()) lines.push(`工具线路: ${input.toolRoute.trim()}`)
  lines.push(...buildFeedbackToolRouteCertificateLines(input.toolRouteCertificate))
  if (input.certificateTrust?.trim()) lines.push(`安全证书: ${input.certificateTrust.trim()}`)
  if (input.platform === 'win32' && input.executionMode) {
    lines.push(`运行权限: ${executionModeText(input.executionMode, input.executionProbeFailure)}`)
  }
  if (input.privacy) {
    // 字照 D61 逐字，冒号用的是单子上的中文冒号。
    lines.push(`错误报告：${input.privacy.crashReporting ? '开' : '关'}`)
    lines.push(`匿名使用统计：${input.privacy.anonymousUsage ? '开' : '关'}`)
  }
  lines.push(`软件位置: ${input.appDirectory?.trim() || unreadable}`)
  lines.push(`数据目录: ${input.dataDirectory?.trim() || unreadable}`)
  if (input.managedDirectory?.trim()) lines.push(`托管目录: ${input.managedDirectory.trim()}`)
  const locale = input.locale?.trim()
  const timeZone = input.timeZone?.trim()
  if (locale || timeZone) lines.push(`系统语言与时区: ${locale || '未知'}，${timeZone || '未知'}`)
  if (snapshot?.checkedAt) lines.push(`以上来自 ${snapshot.checkedAt} 的扫描`)
  return lines
}
