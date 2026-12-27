import { discardResponseBody, raceAbort, readBoundedResponseText, requestWithAbort } from './bounded-response'
import { workbenchBucketPreflight } from './workbench-download'
import { compareWindowsPackageVersions } from './codex-desktop'
import { downloadWithResume, DownloadStalledError, verifyDownloadedFile, type ResumableDownloadOptions } from './download-retry'
import { isRecord } from './input-guards'

/**
 * 星芒自己的腾讯云存储桶里放着 Codex、Claude 桌面端和 Antigravity 桌面端的官方离线包（Mac 版 OpenCode 2026-12-06 下架，
 * 它的同步脚本删了，桶里留下的旧包没人再读）：
 * scripts/sync-chatgpt-official-cos.cjs、sync-claude-official-cos.cjs、sync-antigravity-desktop-cos.cjs 定时从官方下载、
 * 在 GitHub 的 Windows / Mac 机器上核过签名才传上去，清单里写着每个包的大小和 SHA-256。装桌面端时先从这里下：国内快，也用不着加速（yoyo 2026-10-10
 * 「需要从存储桶下载，因为后期我打算去掉游戏加速这个功能」）。桶里没有、读不到、对不上，都悄悄换回
 * 原来那几路，客户看不出来。
 *
 * Trust: the bucket origin below is a constant. Nothing in settings, the environment or a
 * response can point this module at another host. The index names an object key; the key
 * must have exactly the shape the sync script writes for that platform, and the file URL
 * must be exactly origin + key. Redirects are refused outright, because the bucket serves
 * its objects directly (I10). The index's size and SHA-256 bind the download, and every
 * caller still runs the same package identity and signature checks it runs on the vendor's
 * own package. A wrong or tampered bucket can therefore cost one download before the old
 * route takes over, but it cannot get a package installed.
 */

export const desktopPackageBucketOrigin = 'https://xingmang-downloads-1342302199.cos.ap-shanghai.myqcloud.com'
const desktopPackageBucketHost = new URL(desktopPackageBucketOrigin).hostname
const codexIndexKey = 'chatgpt/latest.json'
const filesIndexes = {
  claude: { key: 'xingmang/offline/claude/latest.json', prefix: 'xingmang/offline/claude', product: 'claude-desktop' },
  opencode: { key: 'xingmang/offline/opencode/latest.json', prefix: 'xingmang/offline/opencode', product: 'opencode-desktop' },
  // Antigravity 的 Windows 安装包和 Mac 的 zip 在两台机器上核，各写各的一份（同 agy，见 sync-antigravity-desktop-cos.cjs）。
  antigravityWindows: { key: 'xingmang/offline/antigravity-desktop/windows.json', prefix: 'xingmang/offline/antigravity-desktop', product: 'antigravity-desktop' },
  antigravityMacos: { key: 'xingmang/offline/antigravity-desktop/macos.json', prefix: 'xingmang/offline/antigravity-desktop', product: 'antigravity-desktop' },
} as const
// 这几份清单写 checkedAt，过期就先走官方（isDesktopBucketIndexStale）。Claude 桌面端和 OpenCode 的同步还不写，照旧不看。
const freshnessTrackedIndexes: ReadonlySet<CodexWindowsSpec['index'] | keyof typeof filesIndexes> = new Set(['codex', 'antigravityWindows', 'antigravityMacos'])
const maximumIndexBytes = 256 * 1024
const indexTimeoutMs = 10_000
// 同步作业每 6 小时跑一次，每次成功都把它核过的那几条的 checkedAt 刷成那一刻，包没变也刷。这么久
// 没刷过，说明同步连着停了好几轮，桶里的「最新」多半已经落后官方：要装最新的就不从桶里装，照旧去
// 官方那几路，免得装上一个中间版本、提示「已更新」后界面仍显示有更新（#1061 第 7 条）。连着两次
// 定时同步失败会开 issue 报警（cos-sync-alert），离这条线还有十来个小时。
export const desktopBucketIndexMaximumAgeMs = 24 * 60 * 60_000
// 同 codex-desktop-service.ts 的安装包上下限：再小不是安装包，再大管理员安装那一步也会拒收。
const minimumPackageBytes = 10 * 1024 * 1024
const maximumWindowsPackageBytes = 1_500 * 1024 * 1024
const maximumMacPackageBytes = 2 * 1024 * 1024 * 1024
// 同 macos-desktop-app-installer.ts 收 GitHub 那一份 OpenCode 的上限。
const maximumOpenCodePackageBytes = 640 * 1024 * 1024
// 同 antigravity-desktop-release.ts 收谷歌那一份的上限和版本号的样子。
const maximumAntigravityPackageBytes = 1024 * 1024 * 1024
const antigravityVersionPattern = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/
const redirectStatuses = new Set([301, 302, 303, 307, 308])
// 桶那一路照目前的平均速度还要这么久以上才下得完，就不等了，换原来那几路（同 Codex 桌面端
// 官网那一路的 10 分钟）。在国外的客户连上海的桶可能很慢，原来那几路对他们反而快。可国内客户
// 碰上桶一时慢，换过去往往更慢，所以调用方给了 probeAlternative 时先测一下再定（#1061 第 6 条）。
export const desktopBucketDownloadLimitMs = 10 * 60_000
// 刚开始那半分钟速度还没稳（建连接、TCP 慢启动），不据此放弃。
const slowDownloadGraceMs = 30_000
// 测另一路时最多读这么多、这么久就停，读到的全丢掉：够看出快慢，又不白占客户太多流量。
const alternativeProbeBytes = 4 * 1024 * 1024
const alternativeProbeMs = 8_000
// 换过去要从 0 开始下，测的那几秒桶还在下、两路抢同一根网线：另一路照测出来的速度下完整个包，
// 也要比桶剩下那段快一倍以上才换，拿不准就接着下桶。
const alternativeSpeedMargin = 2
// 测出来不够快（或测不出来）就接着下桶；之后还是太慢，隔一会儿再测，一次下载最多测这么几次。
const alternativeProbeIntervalMs = 2 * 60_000
const maximumAlternativeProbes = 3

export type DesktopBucketPackageId =
  | 'codex-windows-x64'
  | 'codex-windows-arm64'
  | 'codex-macos-arm64'
  | 'codex-macos-x64'
  | 'claude-windows-x64'
  | 'claude-windows-arm64'
  | 'claude-macos-universal'
  | 'opencode-macos-arm64'
  | 'opencode-macos-x64'
  | 'antigravity-windows-x64'
  | 'antigravity-windows-arm64'
  | 'antigravity-macos-arm64'
  | 'antigravity-macos-x64'

/** The original MSIX at sync time. Never a download URL or a substitute for package verification. */
export interface CodexWindowsBucketSource {
  architecture: 'x64' | 'arm64'
  version: string
  url: string
  bytes: number
  etag: string
}

export interface DesktopBucketPackage {
  id: DesktopBucketPackageId
  version: string
  url: string
  bytes: number
  /** Lower-case hex. */
  sha256: string
  /** The Content-Type the sync uploaded the object with. */
  contentType: string
  /**
   * 同步作业最后一次核对这一条还和官方一致的时间（ISO 8601），清单没写就没有。目前 Codex 和 Antigravity
   * 桌面端的清单写，readDesktopBucketPackage 据此判断过期（isDesktopBucketIndexStale）。
   */
  checkedAt?: string
  codexWindowsSource?: CodexWindowsBucketSource
}

export interface DesktopBucketOptions {
  /** 存储桶那一路没走通（读不到清单、文件对不上、太慢……）时的原话，只进运行日志，不上屏。 */
  onFallback?(detail: string): void
}

/**
 * 存储桶那一路读清单、下载、核对时出的错：调用方据此悄悄换回原来那几路。客户点的取消不包成它，
 * 交给系统去装那一步出的错也不包成它（包是好的，换一路重下一遍也一样装不上）。
 */
export class DesktopBucketUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'DesktopBucketUnavailableError'
  }
}

/**
 * 清单那一条超过 desktopBucketIndexMaximumAgeMs 没和官方核对过：桶里的包本身没毛病，只是可能落后官方。
 * 单独一类，好让装 Codex、Antigravity 桌面端时先走后面那几路（Codex 的 Windows 是商店和官网，其余是官方），
 * 都没装上再回头用它（readDesktopBucketPackage 的 allowStale）；别处照旧当作桶没走通。
 */
export class DesktopBucketIndexStaleError extends DesktopBucketUnavailableError {
  constructor(checkedAt: string | undefined) {
    super(describeStaleDesktopBucketIndex(checkedAt))
    this.name = 'DesktopBucketIndexStaleError'
  }
}

export interface ReadDesktopBucketPackageOptions {
  /**
   * 清单过期了也照样交出这一条。缺省 = 过期就抛 DesktopBucketIndexStaleError。装 Codex、Antigravity 桌面端时
   * 后面那几路都没装上才会传 true：Codex 的 Windows 是商店、官网之后，其余是官方之后（再往后都没有别的路了）。
   * Windows 首页查 Codex 桌面端「可更新」也传 true：过期的桶是装的时候的最后一路，比本机新就一定拿得到这个包。
   */
  allowStale?: boolean
  /** 只在这次要因过期退回商店时交出原包信息，不随异常进日志。 */
  onStaleCodexSource?: (source: CodexWindowsBucketSource) => void
}

interface CodexWindowsSpec {
  index: 'codex'
  platformId: 'windows-x64' | 'windows-arm64'
  architecture: 'x64' | 'arm64'
}

interface CodexMacSpec {
  index: 'codex'
  platformId: 'macos-arm64' | 'macos-x64'
  architecture: 'arm64' | 'x64'
}

/** 清单是 files 数组、每个平台一条的那两份：Claude 桌面端和 OpenCode。 */
interface FilesIndexSpec {
  index: keyof typeof filesIndexes
  platformId: 'windows-x64' | 'windows-arm64' | 'macos-pkg-universal' | 'macos-arm64' | 'macos-x64'
  platform: 'windows' | 'macos'
  architecture: 'x64' | 'arm64' | 'universal'
  kind: 'installer' | 'app-archive'
  format: 'msix' | 'pkg' | 'tar.gz' | 'exe' | 'zip'
  fileName: string
  contentType: string
  verification: string
  versionPattern: RegExp
  maximumBytes: number
}

const windowsPackageVersionPattern = /^\d{1,5}(?:\.\d{1,5}){3}$/

const packageSpecs: Record<DesktopBucketPackageId, CodexWindowsSpec | CodexMacSpec | FilesIndexSpec> = {
  'codex-windows-x64': { index: 'codex', platformId: 'windows-x64', architecture: 'x64' },
  'codex-windows-arm64': { index: 'codex', platformId: 'windows-arm64', architecture: 'arm64' },
  'codex-macos-arm64': { index: 'codex', platformId: 'macos-arm64', architecture: 'arm64' },
  'codex-macos-x64': { index: 'codex', platformId: 'macos-x64', architecture: 'x64' },
  'claude-windows-x64': {
    index: 'claude', platformId: 'windows-x64', platform: 'windows', architecture: 'x64', kind: 'installer', format: 'msix',
    fileName: 'Claude-x64.msix', contentType: 'application/vnd.ms-appx', verification: 'windows-authenticode-msix-identity',
    versionPattern: windowsPackageVersionPattern, maximumBytes: maximumWindowsPackageBytes,
  },
  'claude-windows-arm64': {
    index: 'claude', platformId: 'windows-arm64', platform: 'windows', architecture: 'arm64', kind: 'installer', format: 'msix',
    fileName: 'Claude-arm64.msix', contentType: 'application/vnd.ms-appx', verification: 'windows-authenticode-msix-identity',
    versionPattern: windowsPackageVersionPattern, maximumBytes: maximumWindowsPackageBytes,
  },
  // 桶里的 Claude Mac 是兼容两种芯片的通用 PKG（还有一份同版本的 DMG，用 PKG 是因为它不用挂载就能
  // 展开）；版本号的样子同 macos-desktop-app-installer.ts 认官方更新接口时的那条。
  'claude-macos-universal': {
    index: 'claude', platformId: 'macos-pkg-universal', platform: 'macos', architecture: 'universal', kind: 'installer', format: 'pkg',
    fileName: 'Claude-universal.pkg', contentType: 'application/vnd.apple.installer+xml', verification: 'macos-installer-signature',
    versionPattern: /^\d{1,4}\.\d{1,6}\.\d{1,6}$/, maximumBytes: maximumMacPackageBytes,
  },
  // OpenCode 按芯片各一个 GitHub 上那个 .app.tar.gz 原样；版本号的样子同 selectOpenCodeRelease。
  'opencode-macos-arm64': {
    index: 'opencode', platformId: 'macos-arm64', platform: 'macos', architecture: 'arm64', kind: 'app-archive', format: 'tar.gz',
    fileName: 'opencode-desktop-mac-arm64.app.tar.gz', contentType: 'application/gzip', verification: 'macos-developer-id-notarized',
    versionPattern: /^\d{1,4}\.\d{1,4}\.\d{1,6}$/, maximumBytes: maximumOpenCodePackageBytes,
  },
  'opencode-macos-x64': {
    index: 'opencode', platformId: 'macos-x64', platform: 'macos', architecture: 'x64', kind: 'app-archive', format: 'tar.gz',
    fileName: 'opencode-desktop-mac-x64.app.tar.gz', contentType: 'application/gzip', verification: 'macos-developer-id-notarized',
    versionPattern: /^\d{1,4}\.\d{1,4}\.\d{1,6}$/, maximumBytes: maximumOpenCodePackageBytes,
  },
  // Antigravity 桌面端是谷歌那个安装包、那个 zip 原样（Windows 的 NSIS 安装包，Mac 的按芯片各一个，里面是
  // Antigravity.app）；版本号的样子、大小上限同 antigravity-desktop-release.ts 收谷歌那一份。
  'antigravity-windows-x64': {
    index: 'antigravityWindows', platformId: 'windows-x64', platform: 'windows', architecture: 'x64', kind: 'installer', format: 'exe',
    fileName: 'Antigravity-x64.exe', contentType: 'application/octet-stream', verification: 'windows-authenticode-google',
    versionPattern: antigravityVersionPattern, maximumBytes: maximumAntigravityPackageBytes,
  },
  'antigravity-windows-arm64': {
    index: 'antigravityWindows', platformId: 'windows-arm64', platform: 'windows', architecture: 'arm64', kind: 'installer', format: 'exe',
    fileName: 'Antigravity-arm64.exe', contentType: 'application/octet-stream', verification: 'windows-authenticode-google',
    versionPattern: antigravityVersionPattern, maximumBytes: maximumAntigravityPackageBytes,
  },
  'antigravity-macos-arm64': {
    index: 'antigravityMacos', platformId: 'macos-arm64', platform: 'macos', architecture: 'arm64', kind: 'app-archive', format: 'zip',
    fileName: 'Antigravity-darwin-arm64.zip', contentType: 'application/zip', verification: 'macos-developer-id-notarized',
    versionPattern: antigravityVersionPattern, maximumBytes: maximumAntigravityPackageBytes,
  },
  'antigravity-macos-x64': {
    index: 'antigravityMacos', platformId: 'macos-x64', platform: 'macos', architecture: 'x64', kind: 'app-archive', format: 'zip',
    fileName: 'Antigravity-darwin-x64.zip', contentType: 'application/zip', verification: 'macos-developer-id-notarized',
    versionPattern: antigravityVersionPattern, maximumBytes: maximumAntigravityPackageBytes,
  },
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function isPackageSize(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimumPackageBytes && value <= maximum
}

function objectUrl(key: string): string {
  return `${desktopPackageBucketOrigin}/${key}`
}

export function desktopBucketIndexUrl(id: DesktopBucketPackageId): string {
  const index = packageSpecs[id].index
  return objectUrl(index === 'codex' ? codexIndexKey : filesIndexes[index].key)
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  if (!text.trim() || Buffer.byteLength(text, 'utf8') > maximumIndexBytes) return null
  try {
    const value = JSON.parse(text) as unknown
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/**
 * chatgpt/latest.json：platforms 下按平台一条，artifact 是桶里那个文件。Windows 的目录是包版本，
 * 版本不能比清单顶上的 windows.buildVersion 新；Mac 的目录是 SHA-256，文件名里带版本。
 * 两个 Windows 架构各同步各的：x64 先传上新版、ARM64 那次没传完时，ARM64 那条还是它上一版，
 * 照样能从桶里装（#1061 第 8 条）。
 */
function parseCodexEntry(root: Record<string, unknown>, spec: CodexWindowsSpec | CodexMacSpec, id: DesktopBucketPackageId): DesktopBucketPackage | null {
  if (root.schemaVersion !== 1 || root.product !== 'chatgpt' || !isRecord(root.platforms)) return null
  const entry = root.platforms[spec.platformId]
  if (!isRecord(entry) || !isRecord(entry.artifact)) return null
  const artifact = entry.artifact
  if (entry.architecture !== spec.architecture || !isSha256Hex(artifact.sha256) || typeof artifact.key !== 'string') return null
  let version: string
  let key: string
  let contentType: string
  let verification: string
  let maximumBytes: number
  if (spec.platformId === 'windows-x64' || spec.platformId === 'windows-arm64') {
    const windows = root.windows
    if (
      entry.platform !== 'windows'
      || entry.format !== 'msix'
      || typeof entry.packageVersion !== 'string'
      || !windowsPackageVersionPattern.test(entry.packageVersion)
      || !isRecord(windows)
      || windows.packageIdentity !== 'OpenAI.Codex'
      || typeof windows.buildVersion !== 'string'
      || !windowsPackageVersionPattern.test(windows.buildVersion)
      || (compareWindowsPackageVersions(entry.packageVersion, windows.buildVersion) ?? 1) > 0
    ) return null
    version = entry.packageVersion
    key = `chatgpt/${spec.platformId}/${version}/ChatGPT-${spec.architecture}.msix`
    contentType = 'application/vnd.ms-appx'
    verification = 'windows-authenticode'
    maximumBytes = maximumWindowsPackageBytes
  } else {
    if (
      entry.platform !== 'macos'
      || entry.format !== 'zip'
      || typeof entry.appVersion !== 'string'
      || !/^\d{1,4}\.\d{1,6}\.\d{1,9}$/.test(entry.appVersion)
    ) return null
    version = entry.appVersion
    key = `chatgpt/${spec.platformId}/sha256-${artifact.sha256}/ChatGPT-darwin-${spec.architecture}-${version}.zip`
    contentType = 'application/zip'
    verification = 'official-https-sha256'
    maximumBytes = maximumMacPackageBytes
  }
  if (
    artifact.key !== key
    || artifact.url !== objectUrl(key)
    || artifact.contentType !== contentType
    || artifact.verification !== verification
    || !isPackageSize(artifact.bytes, maximumBytes)
  ) return null
  // Old indexes without a source fingerprint are still usable. Only the original
  // ETag can be compared with OpenAI's response, never the uploaded object's cosEtag.
  const source = entry.source
  const codexWindowsSource = entry.platform === 'windows' && isRecord(source)
    && source.bytes === artifact.bytes && typeof source.url === 'string' && source.url.length <= 256
    && typeof source.etag === 'string' && source.etag.length <= 256
    ? { architecture: spec.architecture, version, url: source.url, bytes: artifact.bytes, etag: source.etag }
    : undefined
  return {
    id, version, url: objectUrl(key), bytes: artifact.bytes, sha256: artifact.sha256, contentType,
    ...(codexWindowsSource ? { codexWindowsSource } : {}),
    ...(typeof entry.checkedAt === 'string' ? { checkedAt: entry.checkedAt } : {}),
  }
}

/**
 * xingmang/offline/claude/latest.json、xingmang/offline/opencode/latest.json、xingmang/offline/antigravity-desktop/{windows,macos}.json：
 * files 里按平台一条，目录是 SHA-256。
 */
function parseFilesEntry(root: Record<string, unknown>, spec: FilesIndexSpec, id: DesktopBucketPackageId): DesktopBucketPackage | null {
  const index = filesIndexes[spec.index]
  if (root.schemaVersion !== 1 || root.product !== index.product || !Array.isArray(root.files) || root.files.length > 16) return null
  const entries = root.files.filter((file) => isRecord(file) && file.platformId === spec.platformId)
  if (entries.length !== 1 || !isRecord(entries[0])) return null
  const file = entries[0]
  if (!isSha256Hex(file.sha256) || typeof file.version !== 'string' || !spec.versionPattern.test(file.version)) return null
  const key = `${index.prefix}/${spec.platformId}/sha256-${file.sha256}/${spec.fileName}`
  if (
    file.platform !== spec.platform
    || file.architecture !== spec.architecture
    || file.kind !== spec.kind
    || file.format !== spec.format
    || file.fileName !== spec.fileName
    || file.type !== spec.contentType
    || file.verification !== spec.verification
    || file.key !== key
    || file.url !== objectUrl(key)
    || !isPackageSize(file.size, spec.maximumBytes)
  ) return null
  return {
    id, version: file.version, url: objectUrl(key), bytes: file.size, sha256: file.sha256, contentType: spec.contentType,
    ...(freshnessTrackedIndexes.has(spec.index) && typeof root.checkedAt === 'string' ? { checkedAt: root.checkedAt } : {}),
  }
}

/** 从桶里的清单原文挑出这个包；格式、地址、大小、摘要有一处不对就是 null。 */
export function parseDesktopBucketIndex(text: string, id: DesktopBucketPackageId): DesktopBucketPackage | null {
  const root = parseJsonRecord(text)
  if (!root) return null
  const spec = packageSpecs[id]
  return spec.index === 'codex' ? parseCodexEntry(root, spec, id) : parseFilesEntry(root, spec, id)
}

/**
 * 只认桶本身的固定地址：https、这个主机、没有端口和账号、没有查询和片段，路径只能在同步脚本写的
 * 那几个目录下（Codex 插件目录那一路见 codex-plugin-catalog-bucket.ts，Grok 那一路见 grok-bucket.ts，
 * Antigravity 命令行那一路见 antigravity-cli-bucket.ts，语音输入的模型那一路见 speech/model-files.ts，
 * Claude 桌面端的工作区和 Mac 程序包那一路见 claude-desktop-workspace-seed.ts、claude-desktop-mac-code-seed.ts）。
 */
export function validateDesktopBucketUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('存储桶地址格式无效')
  }
  if (
    url.protocol !== 'https:'
    || url.hostname !== desktopPackageBucketHost
    || url.port
    || url.username
    || url.password
    || url.search
    || url.hash
    || !/^\/(?:chatgpt|xingmang\/offline\/(?:antigravity-cli|antigravity-desktop|claude|claude-components|codex-plugins|grok|opencode|speech))\/[A-Za-z0-9._\-/]+$/.test(url.pathname)
    || url.pathname.split('/').some((segment) => segment === '..' || segment === '.')
  ) {
    throw new Error('存储桶地址不在允许的范围内')
  }
  return url
}

/**
 * 桶里的安装包、工作区只给确认有余额的账号下（yoyo 2026-12-13：「要有余额能下载」「桶那边也要有凭证」）：
 * 没登录、余额为 $0、余额一时读不到，都不下桶里的，调用方照常换回官方那几路。清单（.json）不在此列：
 * 要靠它判断「可更新」，桶上锁以后也只留这几份清单公开。
 */
export type DesktopBucketObjectAccess = () => Promise<boolean>

let objectAccess: DesktopBucketObjectAccess | null = null

/** main.ts 开机时按当前账号接上（install-account-gate.ts 的 allowsBucketObjects）；测试直接装。没接的照旧都给。 */
export function setDesktopBucketObjectAccess(access: DesktopBucketObjectAccess | null): void {
  objectAccess = access
}

/** 下桶里的安装包之前问这一声。问的那一下出错算不给。 */
export async function desktopBucketObjectsAllowed(): Promise<boolean> {
  const access = objectAccess
  if (!access) return true
  return access().catch(() => false)
}

function isDesktopBucketIndexPath(pathname: string): boolean {
  return pathname.endsWith('.json')
}

/** 当前账号没确认有余额，这次不下桶里的安装包；只进运行日志（各调用方 onFallback 记的原话），不上屏。 */
export class DesktopBucketAccessDeniedError extends DesktopBucketUnavailableError {
  constructor() {
    super('当前账号未确认有余额（未登录、余额为 $0 或暂时读不到余额），不从存储桶下载')
    this.name = 'DesktopBucketAccessDeniedError'
  }
}

/**
 * 桶里的安装包改用临时地址下（yoyo 2026-12-13「桶那边也要有凭证」；桶最后改成只有清单公开，见
 * desktop-bucket-ticket.ts）。signedUrlFor 给出这个对象的临时地址；给 null 是发临时地址的服务还没上线，
 * 照旧用公开地址；抛 DesktopBucketUnavailableError（服务说没登录、余额为 $0）就这次不走桶。
 * renew = 上一个临时地址被桶拒了（多半是过期），别用记着的那个，重新要一个。
 */
export interface DesktopBucketObjectSigner {
  signedUrlFor(key: string, options: { renew: boolean; signal?: AbortSignal | null }): Promise<string | null>
}

let objectSigner: DesktopBucketObjectSigner | null = null

/** main.ts 开机时接上（desktop-bucket-ticket.ts）；测试直接装。没接的照旧走公开地址。 */
export function setDesktopBucketObjectSigner(signer: DesktopBucketObjectSigner | null): void {
  objectSigner = signer
}

/** 一次下载里临时地址被桶拒了以后最多重要几次（约定：下载途中地址过期，重新要一次接着下，最多 2 次）。 */
const maximumSignedUrlRenewals = 2

/**
 * 服务给的临时地址只认「桶 origin + 原 key + 签名查询串」：主机、路径、端口对不上，或者没有签名，
 * 当成服务给错了，整个不认（I10）。
 */
export function validateSignedDesktopBucketUrl(value: string, target: URL): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new DesktopBucketUnavailableError('临时下载地址格式无效')
  }
  if (url.protocol !== target.protocol || url.host !== target.host || url.username || url.password || url.hash
    || url.pathname !== target.pathname || !url.searchParams.has('q-sign-algorithm') || !url.searchParams.has('q-signature')) {
    throw new DesktopBucketUnavailableError('临时下载地址不是这个文件的')
  }
  return url
}

async function fetchDesktopBucketTarget(target: URL, init: RequestInit, fetchImplementation: typeof fetch): Promise<Response> {
  let response: Response
  try {
    response = await requestWithAbort(init.signal, () => fetchImplementation(target.href, { ...init, redirect: 'manual', credentials: 'omit' }))
  } catch (error) {
    init.signal?.throwIfAborted()
    // 传输层的错误可能带完整请求地址。临时签名不能随错误或 cause 进日志。
    if (target.search) throw new DesktopBucketUnavailableError('存储桶临时地址请求失败')
    throw error
  }
  if (response.url && response.url !== target.href) {
    discardResponseBody(response.body)
    throw new Error('存储桶的下载被转到了别的地址')
  }
  if (redirectStatuses.has(response.status)) {
    discardResponseBody(response.body)
    throw new Error(`存储桶返回了跳转（HTTP ${response.status}）`)
  }
  return response
}

// 余额和临时地址可由几个下载共用。只取消这一份等待，发起查询前、用结果前都检查一次。
async function bucketDecision<T>(signal: AbortSignal | null | undefined, ask: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted()
  const result = signal ? await raceAbort(ask(), signal) : await ask()
  signal?.throwIfAborted()
  return result
}

/** The bucket serves objects directly, so any redirect means something in between is answering. */
export async function fetchDesktopBucketResource(
  url: string,
  init: RequestInit,
  fetchImplementation: typeof fetch,
): Promise<Response> {
  const target = validateDesktopBucketUrl(url)
  const { signal } = init
  if (isDesktopBucketIndexPath(target.pathname)) return fetchDesktopBucketTarget(target, init, fetchImplementation)
  const preflight = workbenchBucketPreflight(fetchImplementation)
  if (preflight) await preflight(signal)
  if (!await bucketDecision(signal, desktopBucketObjectsAllowed)) throw new DesktopBucketAccessDeniedError()
  const signer = objectSigner
  if (!signer) return fetchDesktopBucketTarget(target, init, fetchImplementation)
  const key = target.pathname.slice(1)
  for (let renewals = 0; ; renewals += 1) {
    if (preflight) await preflight(signal)
    const signed = await bucketDecision(signal, () => signer.signedUrlFor(key, { renew: renewals > 0, signal }))
    if (signed === null) return fetchDesktopBucketTarget(target, init, fetchImplementation)
    const response = await fetchDesktopBucketTarget(validateSignedDesktopBucketUrl(signed, target), init, fetchImplementation)
    if (signal?.aborted) {
      discardResponseBody(response.body)
      throw signal.reason
    }
    if (response.status !== 403 || renewals >= maximumSignedUrlRenewals) return response
    discardResponseBody(response.body)
  }
}

/**
 * 清单里那一条最后核对的时间离 now 超过 desktopBucketIndexMaximumAgeMs 才算过期。没写、读不出来就判断
 * 不了，照没有这道检查时那样用桶：新的同步脚本没跑过之前，线上的清单都没有这个时间，算过期的话
 * 所有客户都会被推去慢的官方那几路。时间写在将来（同步机器和桶的时钟差几秒）也不算过期。
 */
export function isDesktopBucketIndexStale(checkedAt: string | undefined, now: number): boolean {
  if (typeof checkedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(checkedAt)) return false
  const checked = Date.parse(checkedAt)
  return Number.isFinite(checked) && now - checked > desktopBucketIndexMaximumAgeMs
}

/** 判断过期用桶自己回的 Date：客户电脑的时钟可能差好几天。读不出来才用本机时间。 */
export function desktopBucketResponseTime(response: Response, now: () => number = Date.now): number {
  const date = Date.parse(response.headers.get('date') ?? '')
  return Number.isFinite(date) ? date : now()
}

/** 过期时记进运行日志的那句原话（不上屏）。 */
export function describeStaleDesktopBucketIndex(checkedAt: string | undefined): string {
  return `存储桶清单超过 24 小时没和官方核对过（上次是 ${checkedAt ?? '没写'}），桶里的可能不是最新版`
}

function abortedBy(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new Error('下载已取消')
}

/**
 * 读桶里的清单，挑出这个包。读不到、太慢、格式不对都抛 DesktopBucketUnavailableError，Codex 那份过期了是它的
 * 子类 DesktopBucketIndexStaleError（options.allowStale 时不查）；客户点了取消就原样抛 signal 的 reason。
 */
export async function readDesktopBucketPackage(
  id: DesktopBucketPackageId,
  fetchImplementation: typeof fetch,
  signal?: AbortSignal,
  options: ReadDesktopBucketPackageOptions = {},
): Promise<DesktopBucketPackage> {
  const timeout = AbortSignal.timeout(indexTimeoutMs)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetchDesktopBucketResource(desktopBucketIndexUrl(id), {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      signal: requestSignal,
    }, fetchImplementation)
    if (response.status !== 200) {
      discardResponseBody(response.body)
      throw new Error(`存储桶清单返回 HTTP ${response.status}`)
    }
    const release = parseDesktopBucketIndex(await readBoundedResponseText(response, maximumIndexBytes, '存储桶清单', { guard: { signal: requestSignal } }), id)
    if (!release) throw new Error('存储桶清单里没有这台电脑能用的安装包，或清单格式对不上')
    // 装 Codex、Antigravity 桌面端总是装最新的。Claude 桌面端和 OpenCode 的同步还不写 checkedAt，照旧不看。
    if (
      !options.allowStale
      && freshnessTrackedIndexes.has(packageSpecs[id].index)
      && isDesktopBucketIndexStale(release.checkedAt, desktopBucketResponseTime(response))
    ) {
      if (release.codexWindowsSource) options.onStaleCodexSource?.(release.codexWindowsSource)
      throw new DesktopBucketIndexStaleError(release.checkedAt)
    }
    return release
  } catch (error) {
    if (signal?.aborted) throw abortedBy(signal)
    if (error instanceof DesktopBucketIndexStaleError) throw error
    if (timeout.aborted) throw new DesktopBucketUnavailableError('读取存储桶清单超时', error)
    throw new DesktopBucketUnavailableError(error instanceof Error ? error.message : String(error), error)
  }
}

/** 照开始以来的平均速度，还要多久才下得完；还没收到数据时算不出来，返回 null。 */
function remainingMs(elapsedMs: number, transferred: number, total: number): number | null {
  if (transferred <= 0 || elapsedMs < 0) return null
  return Math.max(0, total - transferred) * elapsedMs / transferred
}

/** 下了半分钟以上，照目前的速度还要超过 limitMs 才下得完（或者还一个字节都没收到）。 */
export function isDesktopBucketDownloadTooSlow(elapsedMs: number, transferred: number, total: number, limitMs: number = desktopBucketDownloadLimitMs): boolean {
  if (elapsedMs < slowDownloadGraceMs) return false
  const remaining = remainingMs(elapsedMs, transferred, total)
  return remaining === null || remaining > limitMs
}

/** 另一路测下来的速度。 */
export interface DesktopAlternativeSpeed {
  /** 每毫秒多少字节。 */
  bytesPerMs: number
  /** 那一路的安装包多大（它的响应头写的）；没写是 null，按桶里这个包的大小算。 */
  totalBytes: number | null
}

/** 另一路照测出来的速度、从 0 开始下完整个包，是不是比桶剩下那段快一倍以上。 */
export function isDesktopAlternativeClearlyFaster(
  elapsedMs: number,
  transferred: number,
  total: number,
  alternative: DesktopAlternativeSpeed,
): boolean {
  if (!(alternative.bytesPerMs > 0)) return false
  const remaining = remainingMs(elapsedMs, transferred, total)
  // 桶这一路半分钟一个字节都没收到：另一路只要真有数据就比它快。
  if (remaining === null) return true
  return (alternative.totalBytes ?? total) / alternative.bytesPerMs * alternativeSpeedMargin < remaining
}

/**
 * 测一路下载有多快：request 发一次请求（地址、跳转照那一路自己的规矩核），最多读
 * alternativeProbeBytes、alternativeProbeMs 就停，读到的直接丢掉、不落盘。连不上、不是 200、
 * 回的是网页或报错、一个字节都没收到都是 null。计时从发请求算起，连接和跳转的时间也算在里头，
 * 只会测得偏慢。
 */
export async function measureDesktopDownloadSpeed(
  request: (signal: AbortSignal) => Promise<Response>,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<DesktopAlternativeSpeed | null> {
  const deadline = AbortSignal.timeout(alternativeProbeMs)
  const probeSignal = AbortSignal.any([signal, deadline])
  const startedAt = now()
  let response: Response
  try {
    response = await requestWithAbort(probeSignal, () => request(probeSignal))
  } catch {
    return null
  }
  const type = mediaType(response.headers.get('content-type'))
  if (response.status !== 200 || !response.body || /^text\/|json|xml|html/.test(type)) {
    discardResponseBody(response.body)
    return null
  }
  const declared = Number(response.headers.get('content-length'))
  const reader = response.body.getReader()
  let received = 0
  try {
    while (received < alternativeProbeBytes && now() - startedAt < alternativeProbeMs) {
      probeSignal.throwIfAborted()
      const chunk = await raceAbort(reader.read(), probeSignal)
      if (chunk.done) break
      received += chunk.value.byteLength
    }
  } catch {
    // 测的那几秒到了：读到多少算多少。读到一半断了算测不出来（头几块再快，断了的那一路换过去也未必下得完）；
    // 调用方那边停了（下完、太慢换路、客户取消）就不用测了。
    if (!deadline.aborted || signal.aborted) return null
  } finally {
    discardResponseBody(reader)
    reader.releaseLock()
  }
  if (signal.aborted || received <= 0) return null
  return {
    bytesPerMs: received / Math.max(1, now() - startedAt),
    totalBytes: Number.isSafeInteger(declared) && declared > 0 ? declared : null,
  }
}

function describeMinutes(milliseconds: number): string {
  return `${Math.max(1, Math.ceil(milliseconds / 60_000))} 分钟`
}

export interface DesktopBucketDownloadProgress {
  transferred: number
  total: number
  /** 0–100，按整数取。 */
  percent: number
  /** 网络断了一下、正要接着下时为 true。 */
  resuming?: boolean
}

export interface DesktopBucketDownloadOptions {
  fetch: typeof fetch
  /** 客户点了取消。 */
  signal?: AbortSignal
  /** 百分比变了才回调，免得一次下载发出几千条进度。 */
  onProgress?(progress: DesktopBucketDownloadProgress): void
  /**
   * 测一下桶没走通时要换去的那一路有多快（多半用 measureDesktopDownloadSpeed），测不出来给 null。
   * 给了它，判出桶太慢时桶照下，同时测一下：那一路确实更快（isDesktopAlternativeClearlyFaster）才放弃桶，
   * 否则接着下桶。不给照旧：一判出太慢就放弃。signal 在这次下载结束（下完、放弃、客户取消）时触发。
   */
  probeAlternative?(signal: AbortSignal): Promise<DesktopAlternativeSpeed | null>
  /** 测试接缝：断线后等多久、多久没数据算停住、判「太慢」用的时钟和门槛。 */
  resumeOptions?: Pick<ResumableDownloadOptions, 'wait' | 'idleTimeoutMs'>
  now?: () => number
  limitMs?: number
}

export interface DesktopBucketDownloadResult {
  size: number
  sha256Base64: string
}

function mediaType(value: string | null): string {
  return (value ?? '').split(';')[0].trim().toLowerCase()
}

/**
 * 把清单里的那个包下到 destination：大小、类型、SHA-256 一处对不上、太慢（给了 probeAlternative 时
 * 是另一路确实更快）、断得接不上，都删掉半个文件、抛 DesktopBucketUnavailableError。客户点了取消就
 * 原样抛 signal 的 reason。
 */
export async function downloadDesktopBucketPackage(
  release: Pick<DesktopBucketPackage, 'url' | 'bytes' | 'sha256' | 'contentType'>,
  destination: string,
  options: DesktopBucketDownloadOptions,
): Promise<DesktopBucketDownloadResult> {
  const now = options.now ?? Date.now
  const limitMs = options.limitMs ?? desktopBucketDownloadLimitMs
  const slow = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, slow.signal]) : slow.signal
  // 这次下载一结束就停掉还在测的那一路。
  const finished = new AbortController()
  const probeSignal = AbortSignal.any([signal, finished.signal])
  const startedAt = now()
  let lastPercent = -1
  let latestTransferred = 0
  let probing = false
  let probes = 0
  let nextProbeAt = 0
  function percentOf(transferred: number): number {
    return Math.min(100, Math.floor(transferred / release.bytes * 100))
  }
  /** 桶太慢时测一下另一路；那一路确实更快才让桶这一路停下，其余情形一律接着下桶。 */
  async function compareWithAlternative(probe: NonNullable<DesktopBucketDownloadOptions['probeAlternative']>): Promise<void> {
    let alternative: DesktopAlternativeSpeed | null = null
    try {
      alternative = await probe(probeSignal)
    } catch {
      // 测不出来就当那一路不比桶快。
    }
    probing = false
    const elapsedMs = now() - startedAt
    nextProbeAt = elapsedMs + alternativeProbeIntervalMs
    if (probeSignal.aborted || !alternative || !isDesktopAlternativeClearlyFaster(elapsedMs, latestTransferred, release.bytes, alternative)) return
    const remaining = remainingMs(elapsedMs, latestTransferred, release.bytes)
    const alternativeMs = (alternative.totalBytes ?? release.bytes) / alternative.bytesPerMs
    slow.abort(new DesktopBucketUnavailableError(
      `从存储桶下载太慢：${remaining === null ? '一直没收到数据' : `照目前的速度还要 ${describeMinutes(remaining)}`}，另一路测下来 ${describeMinutes(alternativeMs)}就能下完`,
    ))
  }
  try {
    const download = await downloadWithResume({
      targetPath: destination,
      fileMode: 0o600,
      // 清单写了多大就只收这么多：多一个字节都不是它说的那个包。
      maximumBytes: release.bytes,
      oversizeMessage: '存储桶返回的数据比清单里写的大',
      signal,
      responseTimeoutMs: 20_000,
      idleTimeoutMs: 45_000,
      ...options.resumeOptions,
      request: (headers, requestSignal) => fetchDesktopBucketResource(release.url, {
        headers: { Accept: `${release.contentType}, application/octet-stream`, ...headers },
        signal: requestSignal,
      }, options.fetch),
      acceptResponse: (response) => {
        if (response.status !== 200) throw new Error(`存储桶返回 HTTP ${response.status}`)
        const type = mediaType(response.headers.get('content-type'))
        if (type !== release.contentType && type !== 'application/octet-stream') {
          throw new Error(`存储桶返回的文件类型不对（Content-Type: ${type || '缺失'}）`)
        }
        const declared = Number(response.headers.get('content-length'))
        if (declared !== release.bytes) {
          throw new Error(`存储桶返回的大小和清单不一致：应为 ${release.bytes} 字节，实际 ${response.headers.get('content-length') ?? '没写'}`)
        }
        if (!response.body) throw new Error('存储桶没有返回安装包内容')
        return declared
      },
      onProgress: (transferred) => {
        latestTransferred = transferred
        const elapsedMs = now() - startedAt
        if (!slow.signal.aborted && isDesktopBucketDownloadTooSlow(elapsedMs, transferred, release.bytes, limitMs)) {
          const probe = options.probeAlternative
          if (!probe) {
            slow.abort(new DesktopBucketUnavailableError('从存储桶下载太慢'))
            return
          }
          if (!probing && probes < maximumAlternativeProbes && elapsedMs >= nextProbeAt) {
            probing = true
            probes += 1
            void compareWithAlternative(probe)
          }
        }
        const percent = percentOf(transferred)
        if (percent === lastPercent) return
        lastPercent = percent
        options.onProgress?.({ transferred, total: release.bytes, percent })
      },
      onResume: (transferred) => {
        options.onProgress?.({ transferred, total: release.bytes, percent: percentOf(transferred), resuming: true })
      },
    })
    return await verifyDownloadedFile(destination, async () => {
      if (download.size !== release.bytes) throw new Error(`存储桶的安装包没下完：应为 ${release.bytes} 字节，实际 ${download.size} 字节`)
      if (download.sha256.toString('hex') !== release.sha256) throw new Error('存储桶的安装包 SHA-256 和清单不一致')
      return { size: download.size, sha256Base64: download.sha256.toString('base64') }
    })
  } catch (error) {
    if (options.signal?.aborted) throw abortedBy(options.signal)
    if (slow.signal.aborted) throw slow.signal.reason
    if (error instanceof DownloadStalledError || (error instanceof Error && error.name === 'AbortError')) {
      throw new DesktopBucketUnavailableError('从存储桶下载时连接或下载超时', error)
    }
    throw new DesktopBucketUnavailableError(error instanceof Error ? error.message : String(error), error)
  } finally {
    finished.abort()
  }
}

/** 记日志时那一行原话：开头带上是哪个包，免得客服分不清是 Codex、Claude、OpenCode 还是 Antigravity。 */
export function describeDesktopBucketFallback(id: DesktopBucketPackageId, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  return `${id}：${detail || '存储桶这一路没走通'}`
}
