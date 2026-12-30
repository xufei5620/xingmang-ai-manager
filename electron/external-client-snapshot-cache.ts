import path from 'node:path'
import { redactCommandText } from './command-runner'
import { externalClientOfficialDownloadUrls, externalToolIds, isExternalToolId, isRetiredExternalToolId, type externalClientProcessIds, type ExternalClientStatus } from './external-client-contract'
import type { ExternalToolId } from './external-tool-config'
import { isRecord } from './input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from './safe-local-data'
import type { OptionalKeys, Pin, RequiredFields, SameShape } from './system-snapshot-cache'

/**
 * 上一次检测 WorkBuddy、Claude Desktop 的结果留在本机，下次启动先拿它把首页那几行
 * 画出来（已知13）。真的那轮（Windows 上是一整段 PowerShell）照旧排在首屏扫描之后才跑
 * （见 useToolbox），以前开机那三行要空着等十几到二十几秒。
 *
 * 同 system-snapshot-cache.ts，这份文件只用来「先画个样子」：界面拿到它（带 cachedAt）时当作
 * 还在检测，那几行的按钮一律等真的结果，真的结果一回来就整份替换。主进程里要回答「装没装」
 * 「配给谁了」的地方（安装、打开、配置、连接自检、反馈报告）都不读它。
 */
export const EXTERNAL_CLIENT_SNAPSHOT_CACHE_VERSION = 1

export type ExternalClientSnapshotCacheWarningCode = 'external-client-cache-read-failed' | 'external-client-cache-write-failed'

export interface ExternalClientSnapshotCacheOptions {
  filePath: string
  onWarning?: (code: ExternalClientSnapshotCacheWarningCode, message: string) => void
  now?: () => Date
}

export interface ExternalClientSnapshotCache {
  /** 读一次就记住；文件不存在、坏了、格式版本对不上都是 null。永不 reject。 */
  load(): Promise<ExternalClientStatus[] | null>
  /** 按顺序落盘，后一次覆盖前一次；不是每家各一条的整份就不写。失败只报警告，永不 reject。 */
  save(statuses: readonly ExternalClientStatus[]): Promise<void>
}

const fileLabel = '上次客户端检测结果'
const maximumBytes = 512 * 1024
const maximumStringLength = 4096
// 赋给更宽的类型再按客户端查，不用断言：没有下载页的那家查出来是 undefined。
const officialDownloadUrls: Partial<Record<ExternalToolId, string>> = externalClientOfficialDownloadUrls
// 以前给过、现在下线了的下载页（WorkBuddy 那条，yoyo 2026-11-18「下线」）：更新前落盘的那份带着它，读的时候认、
// 交给界面前扔掉（cachedStatus），免得更新完第一次开机因为这一条整份作废、三行空着等真的检测。
const retiredDownloadUrls: Partial<Record<ExternalToolId, string>> = { workbuddy: 'https://www.workbuddy.ai/' }

function nullableString(value: unknown): boolean {
  return value === null || typeof value === 'string'
}

function isConfigurationSource(value: unknown): value is ExternalClientStatus['configurationSource'] {
  return value === 'xingmang' || value === 'other' || value === 'missing' || value === 'unknown'
}

/**
 * 首页拿到后直接读这些字段（presentExternalClients、首页的工具行），缺一个或换了类型就是白屏
 * 或说错话。别的版本写的文件也只过这一道，所以字段一变就要把格式版本号加一，见下面的
 * ExternalClientShapePins。下载页只认这家客户端白名单里的那一条（I12）：文件在用户自己能写的
 * 目录里，不能让它借首页塞一个网址进来。
 */
export function isCachedExternalClientStatus(value: unknown): value is ExternalClientStatus {
  if (!isRecord(value) || !isExternalToolId(value.tool)) return false
  const downloadUrl = value.officialDownloadUrl
  return typeof value.installed === 'boolean'
    && nullableString(value.version)
    && nullableString(value.path)
    && nullableString(value.installDirectory)
    && typeof value.running === 'boolean'
    && typeof value.installSupported === 'boolean'
    && typeof value.launchSupported === 'boolean'
    && nullableString(value.detectionError)
    && nullableString(value.installHint)
    && (downloadUrl === undefined || downloadUrl === null || downloadUrl === officialDownloadUrls[value.tool] || downloadUrl === retiredDownloadUrls[value.tool])
    && typeof value.configured === 'boolean'
    && (value.configurationReady === undefined || typeof value.configurationReady === 'boolean')
    && (value.officialAccount === undefined || typeof value.officialAccount === 'boolean')
    && nullableString(value.model)
    && isConfigurationSource(value.configurationSource)
    && nullableString(value.configurationError)
}

/**
 * 别的版本写的文件也认（更新完第一次打开最想看到自己的客户端），前提是结构没变。下面照抄了
 * 一份必填字段连同类型、一份可选字段名：有人加、删、改了其中一个（必填改可选、可选改必填也算），
 * 这里就过不了类型检查。必填字段变了，改清单的同时把 EXTERNAL_CLIENT_SNAPSHOT_CACHE_VERSION
 * 加一，不然新版本会把上一版写的、缺了新字段的文件当成完整的结果交给首页；字段没变、意思变了
 * 也要加一。可选字段变了，先想清楚它该不该落盘，再改 cachedStatus 和这份清单。
 */
type ExternalClientShapePins = [
  Pin<SameShape<RequiredFields<ExternalClientStatus>, PinnedExternalClientStatus>>,
  Pin<SameShape<OptionalKeys<ExternalClientStatus>, ExternalClientOptionalFields>>,
]

interface PinnedExternalClientStatus {
  tool: ExternalToolId
  installed: boolean
  version: string | null
  path: string | null
  installDirectory: string | null
  running: boolean
  installSupported: boolean
  launchSupported: boolean
  detectionError: string | null
  installHint: string | null
  configured: boolean
  model: string | null
  configurationSource: 'xingmang' | 'other' | 'missing' | 'unknown'
  configurationError: string | null
}

type ExternalClientOptionalFields = 'officialDownloadUrl' | 'latestVersion' | 'updateAvailable' | 'workBuddyEditions' | 'configurationReady' | 'routePending' | 'routeRecheck' | 'keyPending' | 'officialAccount' | 'ccSwitchProfile' | 'modelsOutdated' | 'pristine' | 'cachedAt' | 'usesAnotherAccount'
  | typeof externalClientProcessIds // 跟 running 一样只认现查的，不写进快照。

function scrub(value: string | null): string | null {
  return value === null ? null : redactCommandText(value).slice(0, maximumStringLength)
}

/**
 * 落盘和读回来都只过这一道，只留上面清单里的字段：读回来时文件里多出来的东西不往界面送。
 * 「运行中」不留：上次开着不代表这次还开着，真的结果回来再说。routePending（开着所以线路没换）、
 * keyPending（开着所以 Key 没换）同理不留，界面也只在开着时才说它们。
 * 「可更新到 v…」（latestVersion、updateAvailable）也不留：上次以后客户可能自己升级过，点了才发现不用更新。
 * 「从没配置过」（pristine）也不留：自动连（决定单 D7）只认这一刻现看的，上次没配置不代表现在还没有。
 * 「被 CC Switch 接管」（ccSwitchProfile）也不留：同命令行工具，开机先摆的上次结果不下这个结论，真的检测回来再说。
 * 「型号菜单该重新保存」（modelsOutdated）也不留：它本来就只在这次运行的内存里，每次开机重核。
 * 「正在使用另一个账号」也不留：重新登录以后，原来那份配置可能正好属于当前账号。
 * WorkBuddy 装的是哪几版（workBuddyEditions）也不留：只有写配置要用，写配置从不拿上次的结果。报错里可能夹着命令输出，统一过一遍脱敏（这几行本来就
 * 不含 Key，Key 只在主进程现读）。
 */
function cachedStatus(status: ExternalClientStatus): ExternalClientStatus {
  const downloadUrl = status.officialDownloadUrl === null || status.officialDownloadUrl === officialDownloadUrls[status.tool] ? status.officialDownloadUrl : undefined
  return {
    tool: status.tool,
    installed: status.installed,
    version: scrub(status.version),
    path: scrub(status.path),
    installDirectory: scrub(status.installDirectory),
    running: false,
    installSupported: status.installSupported,
    launchSupported: status.launchSupported,
    detectionError: scrub(status.detectionError),
    installHint: scrub(status.installHint),
    ...(downloadUrl === undefined ? {} : { officialDownloadUrl: downloadUrl }),
    configured: status.configured,
    ...(status.configurationReady === undefined ? {} : { configurationReady: status.configurationReady }),
    // Claude Desktop 选了官方登录要留：不然开机先画出来的那一下会把它说成「待连接」。
    ...(status.officialAccount ? { officialAccount: true } : {}),
    model: scrub(status.model),
    configurationSource: status.configurationSource,
    configurationError: scrub(status.configurationError),
  }
}

/** 每家各一条才算整份：装好一家以后那份只更新了一行的，不拿来当「上次的结果」。 */
function completeList(statuses: readonly ExternalClientStatus[]): boolean {
  return statuses.length === externalToolIds.length
    && externalToolIds.every((tool) => statuses.filter((status) => status.tool === tool).length === 1)
}

export function serializeExternalClientSnapshotCache(statuses: readonly ExternalClientStatus[], savedAt: Date): string | null {
  if (!completeList(statuses)) return null
  const content = `${JSON.stringify({
    version: EXTERNAL_CLIENT_SNAPSHOT_CACHE_VERSION,
    savedAt: savedAt.toISOString(),
    clients: statuses.map(cachedStatus),
  })}\n`
  return Buffer.byteLength(content, 'utf8') > maximumBytes ? null : content
}

/** 读出来的每一条都带上 `cachedAt`（落盘时间），界面据此知道这是上次的结果。 */
export function parseExternalClientSnapshotCache(content: string): ExternalClientStatus[] | null {
  let document: unknown
  try {
    document = JSON.parse(content) as unknown
  } catch {
    return null
  }
  if (!isRecord(document) || document.version !== EXTERNAL_CLIENT_SNAPSHOT_CACHE_VERSION) return null
  const savedAt = typeof document.savedAt === 'string' ? Date.parse(document.savedAt) : Number.NaN
  if (!Number.isFinite(savedAt) || !Array.isArray(document.clients)) return null
  // 下架了的 OpenCode（yoyo 2026-12-06）那一行是更新前落的盘：读的时候先扔掉，剩下两家照样是整份，
  // 免得更新完第一次开机因为它整份作废、首页那几行空着等真的检测。
  const clients: unknown[] = document.clients.filter((entry: unknown) => !(isRecord(entry) && isRetiredExternalToolId(entry.tool)))
  if (!clients.every(isCachedExternalClientStatus) || !completeList(clients)) return null
  const cachedAt = new Date(savedAt).toISOString()
  return clients.map((status) => ({ ...cachedStatus(status), cachedAt }))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createExternalClientSnapshotCache(options: ExternalClientSnapshotCacheOptions): ExternalClientSnapshotCache {
  const filePath = path.resolve(options.filePath)
  const warn = options.onWarning ?? (() => undefined)
  const now = options.now ?? (() => new Date())
  let loading: Promise<ExternalClientStatus[] | null> | null = null
  let writing: Promise<void> = Promise.resolve()
  async function read(): Promise<ExternalClientStatus[] | null> {
    try {
      const content = await readSafeUtf8File(filePath, fileLabel, maximumBytes)
      return content === null ? null : parseExternalClientSnapshotCache(content)
    } catch (error) {
      warn('external-client-cache-read-failed', errorText(error))
      return null
    }
  }
  async function write(statuses: readonly ExternalClientStatus[]): Promise<void> {
    try {
      const content = serializeExternalClientSnapshotCache(statuses, now())
      if (content === null) return
      ensureSafeDataDirectory(path.dirname(filePath), fileLabel)
      await writeAtomicSafeUtf8File(filePath, content, fileLabel)
    } catch (error) {
      warn('external-client-cache-write-failed', errorText(error))
    }
  }
  return {
    load() {
      if (!loading) loading = read()
      return loading
    },
    save(statuses) {
      writing = writing.then(() => write(statuses))
      return writing
    },
  }
}
