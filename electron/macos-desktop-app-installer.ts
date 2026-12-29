import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  antigravityDesktopArtifactOrigin,
  antigravityDesktopFeedOrigin,
  buildAntigravityDesktopFeedUrl,
  maximumAntigravityDesktopArtifactBytes,
  parseAntigravityDesktopFeed,
} from './antigravity-desktop-release'
import { discardResponseBody, readBoundedResponseText } from './bounded-response'
import { CommandRunnerError, type CommandResult } from './command-runner'
import {
  describeDesktopBucketFallback,
  DesktopBucketIndexStaleError,
  DesktopBucketUnavailableError,
  downloadDesktopBucketPackage,
  measureDesktopDownloadSpeed,
  readDesktopBucketPackage,
  type DesktopAlternativeSpeed,
  type DesktopBucketOptions,
  type DesktopBucketPackageId,
} from './desktop-package-bucket'
import { downloadWithResume } from './download-retry'
import type { ExternalToolId } from './external-tool-config'
import { isRecord } from './input-guards'
import { darwinDeepVerificationTimeoutMs, darwinDeveloperIdVerificationArgv, darwinGatekeeperAssessmentTimeoutMs } from './macos-code-signing'
import {
  macosDesktopDiskFullMessage,
  macosDesktopDownloadFailedMessage,
  macosDesktopAppManagementBlockedMessage,
  macosDesktopInstallErrorName,
  macosDesktopInstallFailedMessage,
  macosDesktopNameTakenMessage,
  macosDesktopNotOfficialMessage,
  macosDesktopSystemTooOldMessage,
  macosDesktopUpdateFailedMessage,
  macosLegacyChatgptMessage,
} from './macos-desktop-install-failure'
import { managedProductRoot } from './managed-cli-paths'
import { fetchWithRedirectAllowlist } from './redirect-allowlist-fetch'
import { removeTree } from './remove-tree'
import { ensureTrustedDirectory } from './trusted-temp'
import { createWorkbenchDownloadGuard, guardedWorkbenchFetch } from './workbench-download'

/**
 * Mac 上一键装桌面端（yoyo 2026-10-02「macos不是可以下载离线包吗」）。以前 Mac 上这几行
 * 只有「安装指南」，下载、拖进「应用程序」都要客户自己来。
 *
 * 只收录核对过官方 Mac 包的客户端：下载地址、签名团队都实际下载核对过才进下面那张表。
 * 核对不了的（WorkBuddy 找不到能核对的 Mac 下载地址）继续走安装指南。Codex 桌面端
 * （yoyo 2026-10-03「mac我也希望能直接下载」）和 Claude Desktop 也在表里；Codex 桌面端在
 * Mac 上的官方包现在叫 ChatGPT，由 codex-desktop-service.ts 调这里，不走桌面客户端那一路。
 *
 * Trust chain, in order:
 * 1. The release feed and the package come only from the vendor's own release
 *    location, with every redirect held to the same allow-list (I10). The package URL is
 *    always the one this module builds for that version itself, and the feed must list
 *    this Mac's package for that version.
 * 2. The extracted bundle must satisfy a designated requirement pinned to the vendor's
 *    Apple Developer ID team and bundle identifier, decided by codesign's exit status
 *    (macos-code-signing.ts explains why its printed text proves nothing).
 * 3. Gatekeeper must accept it (spctl --assess), which is where notarization is checked.
 * Only then is it renamed into /Applications, or ~/Applications for a customer who is
 * not an administrator. No digest is pinned: these apps update themselves, so the
 * signature is the identity that stays the same from one release to the next. When the
 * feed itself declares the package's size or SHA-256 (Claude's declares both), the
 * download must match them before anything is unpacked.
 *
 * The quarantine flag is deliberately not set. The Gatekeeper decision it would trigger
 * on first launch is the one step 3 has already made, and keeping it would put the
 * "downloaded from the Internet" prompt in front of an app the toolbox just verified.
 *
 * Codex 桌面端、Claude Desktop、OpenCode 和 Antigravity 先从星芒自己的存储桶下同一个官方包（desktop-package-bucket.ts，
 * yoyo 2026-10-10；OpenCode 是 2026-10-14，Antigravity 是 0.2.25 复查第 1 轮第 2 条）。那一路换掉的只是第 1 步：清单里的大小和 SHA-256 绑住下载（Claude 的 PKG 展开前
 * 还要先核安装包签名），解开以后照样过第 2、3 步才放进「应用程序」；哪一步没过都删掉，照旧问官方。
 */

export type MacosDesktopArchitecture = 'arm64' | 'x64'

/** 能一键装的：首页「桌面客户端」那几行，加上 Codex 桌面端和 Antigravity 桌面端。 */
export type MacosDesktopAppId = ExternalToolId | 'codexDesktop' | 'antigravityDesktop'

export interface MacosDesktopRelease {
  version: string
  url: string
  /** 版本信息里写的安装包大小；写了就要求下载下来的一个字节都不差。 */
  bytes?: number
  /** 版本信息里写的 SHA-256；写了就要求对得上。 */
  sha256?: string
  /** 版本信息里写的最低 macOS；下载之前先比，免得下完几百 MB 才说这台 Mac 装不了。 */
  minimumSystemVersion?: string
}

export interface MacosDesktopFeedContext {
  architecture: MacosDesktopArchitecture
  /** sw_vers 读到的系统版本；只有 feedNeedsSystemVersion 的来源才去读，其余是 null。 */
  systemVersion: string | null
}

interface MacosDesktopAppSource {
  /** 进度和失败提示里的名字，和首页那一行一致。 */
  name: string
  /** 「应用程序」里那个应用的名字（不带 .app），客户在访达里看到的就是它。 */
  applicationName: string
  bundleIdentifier: string
  /** Apple Developer team that signs the official build. */
  teamIdentifier: string
  /** 存储桶里给的是 PKG 时，pkgutil --check-signature 证书链第一张必须是这张。没有就不认 PKG。 */
  installerSigner?: string
  feedUrl(context: MacosDesktopFeedContext): string
  /** json 先解析再交给 selectRelease，xml、yaml 和 text 原样交过去。 */
  feedFormat: 'json' | 'xml' | 'yaml' | 'text'
  /** 拼版本信息地址或挑包要用到这台 Mac 的系统版本。 */
  feedNeedsSystemVersion?: boolean
  archiveFormat: 'tar.gz' | 'zip'
  /** Hard ceiling on the package body; only there to stop a runaway download. */
  maximumArchiveBytes: number
  /**
   * Picks this Mac's package from the parsed feed; null when the feed offers none. hops are the
   * addresses the feed request passed, each already held to allowsUrl, the first one included.
   */
  selectRelease(feed: unknown, context: MacosDesktopFeedContext, hops: readonly URL[]): MacosDesktopRelease | null
  /** Every URL the feed and the package may pass through, redirects included. */
  allowsUrl(url: URL): boolean
  /** 同名的旧版官方应用：名字被它占着时换这句话说，它不是冒牌货，只是旧了。 */
  legacyApplication?: { bundleIdentifiers: readonly string[], message: string }
  /** 按这台 Mac 的芯片挑包：工具箱的 x64 版靠 Rosetta 跑在 Apple 芯片上时也装 arm64 那个。 */
  packageForHardware?: boolean
}

export interface MacosDesktopAppProcess {
  executable: string
  argv: readonly string[]
  timeoutMs: number
}

export interface MacosDesktopAppInstallProgress {
  phase: 'downloading' | 'checking' | 'installing'
  message: string
  percent: number | null
}

export interface InstallMacosDesktopAppOptions {
  tool: MacosDesktopAppId
  architecture: string
  userHome: string
  /** 决定产品目录（HOME）；测试用它指到临时目录。 */
  environment: NodeJS.ProcessEnv
  fetch: typeof globalThis.fetch
  runProcess(plan: MacosDesktopAppProcess): Promise<CommandResult>
  onProgress?(event: MacosDesktopAppInstallProgress): void
  /** 系统的「应用程序」目录；只给测试换成临时目录。 */
  systemApplicationsDirectory?: string
  /** 测试接缝：下载断了以后等多久再接着下，缺省按真实时间等。 */
  wait?(milliseconds: number, signal?: AbortSignal): Promise<void>
  /**
   * 客户点了取消。下载和下一步都会停下，抛出的是原来那个错误（不换成大白话），好让调用方
   * 认出这是取消、不是装失败。runProcess 自己也要接上同一个信号。
   */
  signal?: AbortSignal
  /**
   * 调用方装之前的检测没做完、没核对出「应用程序」里有没有装好的那份。名字被占着、那份又自称就是
   * 这个应用（bundle id 对得上）时说 message，不说「不是官方原版……移到废纸篓」：它多半是客户装好的
   * 正版，只是没来得及核对。检测核对过、确定不过关的那几份（rejectedPaths，realpath）照旧说不是
   * 官方原版。只换说法，照样不装、不动它。
   */
  detectionUnfinished?: { message: string, rejectedPaths: readonly string[] }
  /** 先从星芒自己的存储桶下（只有 Codex 桌面端、Claude Desktop、OpenCode 和 Antigravity 有）。缺省 = 不走桶，直接问官方。 */
  bucket?: DesktopBucketOptions
  /**
   * 问官方那一路（版本信息加安装包）包进临时加速线路；存储桶那一路国内直连，不包。缺省直接下。
   * 调用方别再把整个安装包进线路：那样存储桶那一路也会走加速。
   */
  withVendorDownloadRoute?<T>(operation: () => Promise<T>): Promise<T>
  /** 工作台换源、启动下载线路和发每次请求前只复核下载资格，放入应用前另做本机检测。 */
  beforeDownload?(): Promise<void>
  /** 工作台只新装。每次放入最终位置前复核，跨卷复制后会再调，拒绝原因原样交回。 */
  beforeNewInstall?(stagedBundlePath?: string): Promise<void>
  /** 查询目标路径也会让出事件循环，改名紧前再同步确认一次当前会话。 */
  assertNewInstallCurrent?(): void
  /**
   * 更新：换掉「应用程序」里已经装着的那一份（yoyo 2026-10-27「桌面端更新改」）。缺省 = 只装新的，
   * 名字被占着就停（旧行为）。
   */
  replace?: MacosDesktopAppReplacement
}

/**
 * 装着的那一份先核对是官方原版（签名团队和 bundle id）才动它。新版照装的那一套下好、核过，先放到旧版
 * 旁边一个隐藏名字下，再调 beforeReplace，然后把旧版挪开、新版换上；哪一步没成都把旧版挪回原处，
 * 客户手里一直有一份能用的。
 */
export interface MacosDesktopAppReplacement {
  /** 检测认出来的那一份：只能是 /Applications 或 ~/Applications 里这个应用本身。 */
  installedPath: string
  /** 它的版本号（CFBundleShortVersionString）；下下来的不比它新就不换。真换之前还会现读一次（11-18 F04）。 */
  installedVersion: string
  /** 新版已经放在旧版旁边、动手换之前调：调用方在这里确认它关着（要关就在这里关）。抛错就不换。 */
  beforeReplace(): Promise<void>
  /**
   * beforeReplace 之后、挪开旧版之前同步调，这时取消已经看过最后一次：调用方在这里封存取消。再往后接受的
   * 取消拦不住换上新版，界面却会说「已取消」（11-18 F03）。缺省 = 不封存。
   */
  onReplaceStarting?(): void
}

export interface MacosDesktopAppInstallResult {
  version: string
  path: string
  /** 更新时下下来的不比装着的新，什么都没换。缺省 = 装上了或换上了。 */
  unchanged?: boolean
}

/**
 * 装不成时抛给界面的错误。message 是 macos-desktop-install-failure.ts 里那几句大白话；
 * detail 是原因原话，作为自有字段挂着，ipc.ts 记失败时会把它写进 runtime.jsonl
 * （同 CodexDesktopInstallFailure）。
 */
export class MacosDesktopInstallError extends Error {
  readonly detail: string

  constructor(message: string, detail: string, cause?: unknown) {
    super(message, { cause })
    this.name = macosDesktopInstallErrorName
    this.detail = detail
  }
}

/**
 * 更新时已经是最终说法、不再换成「没更新成，旧版还在」的那两种：Mac 拦住不让挪旧版（旧版没动），
 * 和新版没换上、旧版也没挪回去（这时旧版不在原处，那句话就不对了）。
 */
class MacosDesktopReplaceError extends MacosDesktopInstallError {}

const feedTimeoutMs = 30_000
const maximumFeedBytes = 512 * 1024
const maximumRedirects = 5
const extractTimeoutMs = 10 * 60_000
const probeTimeoutMs = 30_000
const copyTimeoutMs = 10 * 60_000
const stagingDirectoryName = 'DesktopApps'
const stagingPrefix = 'staging-'

const openCodeFeedUrl = 'https://github.com/anomalyco/opencode/releases/latest/download/SHA256SUMS'

/**
 * OpenCode 每一版在 GitHub Releases 放一份 SHA256SUMS（它们的 publish-github-release.sh 写的，一行
 * 「SHA-256 两个空格 文件名」），问 releases/latest/download/SHA256SUMS 时 GitHub 先跳到最新那一版自己的
 * 地址（…/download/v2.4.5/SHA256SUMS），版本号就从这一跳里读，只许读出一个。SHA256SUMS 里这台 Mac 芯片的
 * .app.tar.gz 只许列一次：证明这一版确实发了 Mac 桌面端，下下来的包还得是这个 SHA-256；地址自己按版本号拼，
 * 和存储桶里的同一种包。
 * 以前问过两份，都不放了：latest.json 是给旧版 Tauri 自动更新用的，1.19.5（2026-10-28）起不再放；
 * latest-mac.yml 是 electron-updater 的版本信息，2.2.0 起 OpenCode 改从自己的 opencode.ai 升级，GitHub 上
 * 不再放（#2275）。GitHub 照样跳过去、再回 404。
 * OpenCode 2026-12-06 下架（yoyo「整个下架」）：星芒不再装它、不再比新版，这一段走不到了；往桶里同步它的脚本随之删掉。
 */
function selectOpenCodeRelease(feed: unknown, context: MacosDesktopFeedContext, hops: readonly URL[]): MacosDesktopRelease | null {
  if (typeof feed !== 'string') return null
  const versions = new Set(hops.flatMap((hop) => {
    const version = hop.hostname === 'github.com'
      ? /^\/anomalyco\/opencode\/releases\/download\/v(\d{1,4}\.\d{1,4}\.\d{1,6})\/SHA256SUMS$/.exec(hop.pathname)?.[1]
      : undefined
    return version ? [version] : []
  }))
  if (versions.size !== 1) return null
  const [version] = versions
  const fileName = `opencode-desktop-mac-${context.architecture}.app.tar.gz`
  const digests = feed.split(/\r?\n/).flatMap((line) => {
    const entry = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line)
    return entry && entry[2] === fileName ? [entry[1]] : []
  })
  if (digests.length !== 1) return null
  return { version, url: `https://github.com/anomalyco/opencode/releases/download/v${version}/${fileName}`, sha256: digests[0] }
}

/**
 * GitHub serves release files from its asset host behind a signed, short-lived query;
 * the same two hosts git-runtime-install.ts accepts for Git for Windows.
 */
function allowsOpenCodeUrl(url: URL): boolean {
  if (url.hostname === 'release-assets.githubusercontent.com' || url.hostname === 'objects.githubusercontent.com') return true
  return url.hostname === 'github.com' && url.pathname.startsWith('/anomalyco/opencode/releases/') && !url.search
}

/**
 * Claude 的 Mac 版和官方客户端一样问它自己的更新接口（Squirrel.Mac 的 JSON）。接口要一个
 * device_id：每次装都现编一个随机 UUID，不存、不复用，认不出是哪台 Mac。os_version 要带上：
 * 不带时它给的是 macOS 12 那一路的旧版（2026-10-03 实测，不带给 1.46388.4，带 13.0 以上给
 * 2.19675.0）。以前两种芯片拿到的是同一个通用包；2026-10-10 再问，arm64 和 x64 各给一个
 * 自己芯片的包（2.31226.1，releases/darwin/arm64/… 和 releases/darwin/x64/…，大小、SHA-256
 * 各不相同），连 macOS 12 那一路的旧版也一样。
 */
function claudeFeedUrl(context: MacosDesktopFeedContext): string {
  const url = new URL(`https://api.anthropic.com/api/desktop/darwin/${context.architecture}/squirrel/update`)
  url.search = new URLSearchParams({ device_id: randomUUID(), os_version: context.systemVersion ?? '' }).toString()
  return url.href
}

/**
 * 只认当前版本那一条，地址必须是那个版本、这台 Mac 芯片的 zip（官方哪天改回通用包，通用 zip
 * 也认），大小和 SHA-256 都得写着。另一种芯片的包不认：arm64 的在 Intel 上跑不了，x64 的在
 * Apple 芯片上得靠 Rosetta。
 */
function selectClaudeRelease(feed: unknown, context: MacosDesktopFeedContext): MacosDesktopRelease | null {
  if (!isRecord(feed) || typeof feed.currentRelease !== 'string' || !Array.isArray(feed.releases)) return null
  const version = feed.currentRelease
  if (!/^\d{1,4}\.\d{1,6}\.\d{1,6}$/.test(version)) return null
  const entries = feed.releases.filter((entry) => isRecord(entry) && entry.version === version)
  const update: unknown = entries.length === 1 && isRecord(entries[0]) ? entries[0].updateTo : null
  if (!isRecord(update) || update.version !== version) return null
  const packagePattern = new RegExp(`^https://downloads\\.claude\\.ai/releases/darwin/(?:${context.architecture}|universal)/${version.split('.').join('\\.')}/Claude-[0-9a-f]{40}\\.zip$`)
  if (typeof update.url !== 'string' || !packagePattern.test(update.url)) return null
  if (typeof update.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(update.sha256)) return null
  if (typeof update.size !== 'number' || !Number.isSafeInteger(update.size) || update.size <= 0) return null
  return { version, url: update.url, sha256: update.sha256, bytes: update.size }
}

/** The feed is a fixed API path that carries a query; the package host serves no query at all. */
function allowsClaudeUrl(url: URL): boolean {
  if (url.hostname === 'api.anthropic.com') return /^\/api\/desktop\/darwin\/(?:arm64|x64)\/squirrel\/update$/.test(url.pathname)
  return url.hostname === 'downloads.claude.ai' && /^\/releases\/darwin\/(?:arm64|x64|universal)\//.test(url.pathname) && !url.search
}

const chatgptPackageRoot = 'https://persistent.oaistatic.com/codex-app-prod/'

/** Sparkle 的 appcast，Apple 芯片和 Intel 各一份。 */
function chatgptFeedUrl(context: MacosDesktopFeedContext): string {
  return `${chatgptPackageRoot}${context.architecture === 'arm64' ? 'appcast.xml' : 'appcast-x64.xml'}`
}

function xmlAttribute(attributes: string, name: string): string | null {
  return new RegExp(`(?:^|\\s)${name}="([^"<>]*)"`).exec(attributes)?.[1] ?? null
}

/** 一个 <item> 里这个元素只许出现一次；出现两次就不知道该信哪个，整条不要。 */
function singleXmlElement(item: string, element: string, valuePattern: string): string | null {
  const matches = [...item.matchAll(new RegExp(`<${element}>\\s*(${valuePattern})\\s*</${element}>`, 'g'))]
  return matches.length === 1 ? matches[0][1] : null
}

/**
 * appcast 里一版一个 <item>：sparkle:version 是构建号，sparkle:shortVersionString 是界面上的
 * 版本号，enclosure 是完整安装包，sparkle:deltas 里是只给装着旧版的用的增量包（跳过）。
 * 挑构建号最大、这台 Mac 的系统够得上的那一版；一版都够不上就交出最新那一版，让下载前那道
 * 系统版本检查说清楚要升到多少。安装包地址必须正好是按版本号拼出来的那一个。
 */
function selectChatgptRelease(feed: unknown, context: MacosDesktopFeedContext): MacosDesktopRelease | null {
  if (typeof feed !== 'string' || /<!DOCTYPE|<!ENTITY/i.test(feed)) return null
  const candidates: Array<{ build: number, release: MacosDesktopRelease }> = []
  for (const item of feed.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<item(?:\s[^<>]*)?>([\s\S]*?)<\/item>/g)) {
    const body = item[1].replace(/<sparkle:deltas(?:\s[^<>]*)?>[\s\S]*?<\/sparkle:deltas>/g, '')
    const build = singleXmlElement(body, 'sparkle:version', '\\d{1,9}')
    const version = singleXmlElement(body, 'sparkle:shortVersionString', '\\d{1,4}\\.\\d{1,6}\\.\\d{1,9}')
    if (!build || !version) continue
    const minimum = singleXmlElement(body, 'sparkle:minimumSystemVersion', '\\d{1,3}(?:\\.\\d{1,3}){0,2}')
    const url = `${chatgptPackageRoot}ChatGPT-darwin-${context.architecture}-${version}.zip`
    for (const enclosure of body.matchAll(/<enclosure\s([^<>]*?)\/?>/g)) {
      if (xmlAttribute(enclosure[1], 'sparkle:deltaFrom') !== null || xmlAttribute(enclosure[1], 'url') !== url) continue
      const bytes = Number(xmlAttribute(enclosure[1], 'length'))
      if (!Number.isSafeInteger(bytes) || bytes <= 0) continue
      candidates.push({ build: Number(build), release: { version, url, bytes, ...(minimum ? { minimumSystemVersion: minimum } : {}) } })
    }
  }
  candidates.sort((left, right) => right.build - left.build)
  const fits = candidates.find(({ release }) => !release.minimumSystemVersion || !context.systemVersion
    || !isMacosVersionBelow(context.systemVersion, release.minimumSystemVersion))
  return (fits ?? candidates[0])?.release ?? null
}

function allowsChatgptUrl(url: URL): boolean {
  return url.hostname === 'persistent.oaistatic.com' && url.pathname.startsWith('/codex-app-prod/') && !url.search
}

/**
 * Antigravity 桌面端自己更新时读的那份（antigravity-desktop-release.ts）：按芯片一份，只列一个 zip，
 * 地址必须正好是按它写的版本和构建号拼出来的那一个，大小也写着。SHA-512 不在这里对：这条路下载时
 * 只算 SHA-256，Mac 上认的是解开以后的 Developer ID 签名和 Gatekeeper，同 OpenCode、Codex 桌面端。
 */
function selectAntigravityRelease(feed: unknown, context: MacosDesktopFeedContext): MacosDesktopRelease | null {
  if (typeof feed !== 'string') return null
  const release = parseAntigravityDesktopFeed(feed, context.architecture === 'arm64' ? 'macos-arm64' : 'macos-x64')
  return release ? { version: release.version, url: release.url, bytes: release.bytes } : null
}

/** 版本信息和安装包各在一个固定的主机上，2026-11-23 实测两边都不跳转、不带查询串。 */
function allowsAntigravityUrl(url: URL): boolean {
  if (url.search) return false
  if (url.origin === antigravityDesktopFeedOrigin) return /^\/manifest\/latest-(?:x64|arm64)-mac\.yml$/.test(url.pathname)
  return url.origin === antigravityDesktopArtifactOrigin && url.pathname.startsWith('/antigravity-public/antigravity-hub/')
}

const sources: Partial<Record<MacosDesktopAppId, MacosDesktopAppSource>> = {
  // Checked 2026-10-02 by downloading v1.18.34 for both architectures: the feed below
  // and the package names it lists, the redirect to release-assets.githubusercontent.com,
  // bundle ai.opencode.desktop with LSMinimumSystemVersion 12.0, and the Developer ID
  // "Anomaly Innovations, Inc. (5NZ4Q7NXJ4)" on the main executable. Checked again 2026-11-09
  // against v1.19.5, the first release without latest.json: latest-mac.yml lists both chips' zips,
  // and both .app.tar.gz files are still published and redirect to release-assets.githubusercontent.com.
  // Checked again 2026-12-06 against v2.4.5 (#2275): no latest-mac.yml on GitHub since 2.2.0, while
  // latest/download/SHA256SUMS redirects to v2.4.5/SHA256SUMS, which lists both .app.tar.gz files.
  // The arm64 one (314 MB) matches its line, unpacks to exactly OpenCode.app, bundle
  // ai.opencode.desktop with LSMinimumSystemVersion 13.0, and its main executable carries the
  // "Anomaly Innovations, Inc. (5NZ4Q7NXJ4)" signature; x64 is 322 MB.
  opencode: {
    name: 'OpenCode',
    applicationName: 'OpenCode',
    bundleIdentifier: 'ai.opencode.desktop',
    teamIdentifier: '5NZ4Q7NXJ4',
    feedUrl: () => openCodeFeedUrl,
    feedFormat: 'text',
    archiveFormat: 'tar.gz',
    // v1.18.34 is 152 MB; v2.4.5 is 314 MB (arm64) and 322 MB (x64).
    maximumArchiveBytes: 640 * 1024 * 1024,
    selectRelease: selectOpenCodeRelease,
    allowsUrl: allowsOpenCodeUrl,
  },
  // Checked 2026-10-03 on a GitHub macOS 26 arm64 runner by downloading 2.19675.0: the feed
  // answers without a redirect, the zip comes straight from downloads.claude.ai and matches the
  // feed's size and SHA-256, it unpacks to exactly Claude.app (universal x86_64 + arm64), bundle
  // com.anthropic.claudefordesktop with LSMinimumSystemVersion 13.0, signed "Developer ID
  // Application: Anthropic PBC (Q6L2SF6YDW)" and notarized; the pinned requirement and
  // Gatekeeper both accept it. Checked again 2026-10-10 on GitHub macOS 15 runners after the feed
  // split by chip: 2.31226.1 for arm64 and for x64 each unpacks to exactly Claude.app (thin arm64,
  // thin x86_64, no LSRequiresNativeExecution), same bundle, team, minimum system and notarization.
  claudeDesktop: {
    name: 'Claude Desktop',
    applicationName: 'Claude',
    bundleIdentifier: 'com.anthropic.claudefordesktop',
    teamIdentifier: 'Q6L2SF6YDW',
    installerSigner: 'Developer ID Installer: Anthropic PBC (Q6L2SF6YDW)',
    feedUrl: claudeFeedUrl,
    feedFormat: 'json',
    feedNeedsSystemVersion: true,
    archiveFormat: 'zip',
    // 2.19675.0 universal was 379 MB; 2.31226.1 is 271 MB on Apple silicon and 279 MB on Intel.
    maximumArchiveBytes: 1536 * 1024 * 1024,
    selectRelease: selectClaudeRelease,
    allowsUrl: allowsClaudeUrl,
    // 以前给通用包时，工具箱的 x64 版在 Apple 芯片上装出来的也是原生的 Claude；包按芯片分开以后照旧。
    packageForHardware: true,
  },
  // Checked 2026-10-03 the same way with 26.930.31730 for both architectures: both appcasts and
  // zips come straight from persistent.oaistatic.com, each zip matches its appcast length and
  // unpacks to exactly ChatGPT.app (thin arm64, thin x86_64), bundle com.openai.codex with
  // LSMinimumSystemVersion 13.0, signed "Developer ID Application: OpenAI OpCo, LLC
  // (2DC432GLL2)" and notarized; requirement and Gatekeeper accept both.
  codexDesktop: {
    name: 'Codex 桌面端',
    applicationName: 'ChatGPT',
    bundleIdentifier: 'com.openai.codex',
    teamIdentifier: '2DC432GLL2',
    feedUrl: chatgptFeedUrl,
    feedFormat: 'xml',
    feedNeedsSystemVersion: true,
    archiveFormat: 'zip',
    // 26.930.31730 is 689 MB on Apple silicon and 676 MB on Intel.
    maximumArchiveBytes: 2048 * 1024 * 1024,
    selectRelease: selectChatgptRelease,
    allowsUrl: allowsChatgptUrl,
    // OpenAI 旧版的聊天程序也叫 ChatGPT.app（Homebrew 的 chatgpt 已改指这个新包）。
    legacyApplication: { bundleIdentifiers: ['com.openai.chat'], message: macosLegacyChatgptMessage },
  },
  // Checked 2026-11-23 on a GitHub macOS runner with 2.34.0 (build 5887025308631040) for both
  // chips: each feed answers without a redirect and lists one zip on storage.googleapis.com, served
  // as application/zip without a redirect and matching the feed's size and SHA-512. /usr/bin/tar
  // unpacks it to exactly Antigravity.app (thin x86_64 or thin arm64, 14 framework symlinks, no
  // hard links), bundle com.google.antigravity with LSMinimumSystemVersion 13.0; the pinned
  // requirement below accepts it and Gatekeeper reports "Notarized Developer ID", Google LLC
  // (EQHXZ8M8AV).
  antigravityDesktop: {
    name: 'Antigravity',
    applicationName: 'Antigravity',
    bundleIdentifier: 'com.google.antigravity',
    teamIdentifier: 'EQHXZ8M8AV',
    feedUrl: (context) => buildAntigravityDesktopFeedUrl(context.architecture === 'arm64' ? 'macos-arm64' : 'macos-x64'),
    feedFormat: 'yaml',
    archiveFormat: 'zip',
    // 2.34.0 is 212 MB on Apple silicon and 223 MB on Intel.
    maximumArchiveBytes: maximumAntigravityDesktopArtifactBytes,
    selectRelease: selectAntigravityRelease,
    allowsUrl: allowsAntigravityUrl,
    // 星芒的 x64 版靠 Rosetta 跑在 Apple 芯片上时，照样装 arm64 那个。
    packageForHardware: true,
  },
}

/** 这台 Mac 上能不能一键装这个客户端：有核对过的官方包，并且是这两种芯片之一。 */
export function macosDesktopAppInstallable(tool: MacosDesktopAppId, architecture: string): boolean {
  return Boolean(sources[tool]) && (architecture === 'arm64' || architecture === 'x64')
}

function validateResourceUrl(source: MacosDesktopAppSource, value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('下载地址格式无效')
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !source.allowsUrl(url)) {
    throw new Error(`下载被重定向到了不认识的地址（${url.hostname}）`)
  }
  return url
}

/** Follows redirects one hop at a time so that every hop is held to the allow-list. */
export async function fetchMacosDesktopResource(
  tool: MacosDesktopAppId,
  url: string,
  init: RequestInit,
  fetchImplementation: typeof globalThis.fetch,
  onHop?: (url: URL) => void,
): Promise<Response> {
  const source = sources[tool]
  if (!source) throw new Error('这个客户端没有可核对的官方下载地址')
  return fetchWithRedirectAllowlist(url, init, fetchImplementation, {
    label: '下载',
    maximumRedirects,
    validate: (candidate) => {
      const allowed = validateResourceUrl(source, candidate)
      onHop?.(allowed)
      return allowed
    },
  })
}

/** 读官方版本信息，挑出这台 Mac 的包；挑不出是 null。 */
async function fetchRelease(
  tool: MacosDesktopAppId,
  source: MacosDesktopAppSource,
  context: MacosDesktopFeedContext,
  fetchImplementation: typeof globalThis.fetch,
  signal: AbortSignal | undefined,
): Promise<MacosDesktopRelease | null> {
  const timeout = AbortSignal.timeout(feedTimeoutMs)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const hops: URL[] = []
  const response = await fetchMacosDesktopResource(tool, source.feedUrl(context), {
    // GitHub 给发布页附件（SHA256SUMS 这类）的是 application/octet-stream，不按 Accept 换内容。
    headers: { Accept: source.feedFormat === 'json' ? 'application/json' : source.feedFormat === 'xml' ? 'application/xml' : '*/*' },
    signal: requestSignal,
  }, fetchImplementation, (hop) => hops.push(hop))
  if (response.status !== 200) {
    discardResponseBody(response.body)
    throw new Error(`版本信息返回 HTTP ${response.status}`)
  }
  const text = await readBoundedResponseText(response, maximumFeedBytes, '版本信息', { guard: { signal: requestSignal } })
  if (source.feedFormat !== 'json') return source.selectRelease(text, context, hops)
  let feed: unknown
  try {
    feed = JSON.parse(text) as unknown
  } catch {
    throw new MacosDesktopInstallError(macosDesktopInstallFailedMessage(source.name), '官方版本信息不是有效的 JSON')
  }
  return source.selectRelease(feed, context, hops)
}

async function lstatOrNull(target: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * 管理员（Mac 上第一个账号默认就是）能写 /Applications，放那里，访达侧边栏的「应用程序」
 * 就是它；不是管理员就放进自己的 ~/Applications，启动台照样能找到。首页检测这两处都看。
 */
export async function resolveApplicationsDirectory(userHome: string, systemDirectory: string): Promise<string> {
  try {
    const stats = await fs.promises.lstat(systemDirectory)
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      await fs.promises.access(systemDirectory, fs.constants.W_OK)
      return systemDirectory
    }
  } catch {
    // Not an administrator, or no usable /Applications: fall through to ~/Applications.
  }
  const personal = path.posix.join(userHome, 'Applications')
  try {
    await fs.promises.mkdir(personal, { mode: 0o755 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stats = await fs.promises.lstat(personal)
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`${personal} 不是普通目录`)
  return personal
}

/** 上次被打断（关机、强退）留下的暂存目录，下次装之前清掉，免得一直占着几百 MB。 */
async function createStagingDirectory(environment: NodeJS.ProcessEnv): Promise<string> {
  const productRoot = managedProductRoot(environment, 'darwin')
  const parent = path.posix.join(productRoot, stagingDirectoryName)
  const directoryOptions = { platform: 'darwin' as const, env: environment }
  await ensureTrustedDirectory(productRoot, directoryOptions)
  await ensureTrustedDirectory(parent, directoryOptions)
  for (const entry of await fs.promises.readdir(parent, { withFileTypes: true })) {
    if (!entry.name.startsWith(stagingPrefix) || !entry.isDirectory()) continue
    await removeTree(path.posix.join(parent, entry.name))
  }
  const staging = await fs.promises.mkdtemp(path.posix.join(parent, stagingPrefix))
  await fs.promises.chmod(staging, 0o700)
  return staging
}

function macosVersionParts(value: string): number[] | null {
  return /^\d{1,3}(?:\.\d{1,3}){0,2}$/.test(value) ? value.split('.').map(Number) : null
}

/** 读不出版本号时不下结论（返回 false），让后面的签名核对和 Gatekeeper 去决定。 */
export function isMacosVersionBelow(current: string, minimum: string): boolean {
  const left = macosVersionParts(current.trim())
  const right = macosVersionParts(minimum.trim())
  if (!left || !right) return false
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference < 0
  }
  return false
}

function appVersionParts(value: string): number[] | null {
  const text = value.trim()
  if (!/^\d{1,9}(?:\.\d{1,9}){0,3}$/.test(text)) return null
  return text.split('.').map(Number)
}

/**
 * 比桌面端的版本号（几家都是三段数字，如 3.6556.2、26.930.31730、1.18.34）：左边新返回 1，一样 0，
 * 旧 -1；有一边不是纯数字点分就比不了，返回 null，调用方当作不知道、不提醒也不换。
 */
export function compareMacosDesktopVersions(left: string, right: string): -1 | 0 | 1 | null {
  const a = appVersionParts(left)
  const b = appVersionParts(right)
  if (!a || !b) return null
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference > 0 ? 1 : -1
  }
  return 0
}

/**
 * 这一份能不能由星芒来更新：一键安装认得的客户端，并且就在两个「应用程序」目录之一（星芒装的就放在
 * 这两处）。Spotlight 在下载文件夹之类别处找到的那份不换：换了也不是客户从启动台点开的那个。
 */
export function macosDesktopAppReplaceable(tool: MacosDesktopAppId, installedPath: string, userHome: string, systemDirectory = '/Applications'): boolean {
  const source = sources[tool]
  if (!source) return false
  const bundleName = `${source.applicationName}.app`
  return installedPath === path.posix.join(systemDirectory, bundleName)
    || installedPath === path.posix.join(userHome, 'Applications', bundleName)
}

/**
 * 工具箱的 x64 版在 Apple 芯片上靠 Rosetta 也能跑，这时 process.arch 是 x64，这台 Mac 却是
 * Apple 芯片（codex-desktop-service.ts 的 resolveMacosInstallArchitecture 是同一个判断）。
 */
async function resolveHardwareArchitecture(
  architecture: MacosDesktopArchitecture,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
): Promise<MacosDesktopArchitecture> {
  if (architecture === 'arm64') return 'arm64'
  try {
    const result = await runProcess({ executable: '/usr/sbin/sysctl', argv: ['-n', 'hw.optional.arm64'], timeoutMs: probeTimeoutMs })
    if (result.stdout.trim() === '1') return 'arm64'
  } catch {
    // Only a "1" proves Apple silicon. Intel Macs report 0 or lack the key,
    // in which case sysctl exits non-zero; both mean the x64 package.
  }
  return 'x64'
}

function rejectedByCheck(error: unknown): boolean {
  return error instanceof CommandRunnerError && error.code === 'EXIT_NON_ZERO'
}

/** 盘写满了：Node 自己报的 ENOSPC，或者 tar、ditto 在 stderr 里说的同一件事。 */
function isDiskFull(error: unknown): boolean {
  if (error instanceof CommandRunnerError) return /No space left on device/i.test(error.stderr)
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC'
}

// /usr/bin/tar is bsdtar under SIP, and it reads zip archives as well as gzip'd tar.
// Its defaults strip leading "/", reject ".." and refuse extraction through symlinks.
// Never pass -P or -U: the archive isn't signed code until the bundle checks pass.
export async function extractMacosDesktopArchive(
  format: 'zip' | 'tar.gz',
  archive: string,
  extractDirectory: string,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
): Promise<void> {
  await runProcess({
    executable: '/usr/bin/tar',
    argv: [format === 'zip' ? '-xf' : '-xzf', archive, '-C', extractDirectory],
    timeoutMs: extractTimeoutMs,
  })
}

async function verifyExtractedBundle(
  source: MacosDesktopAppSource,
  extractDirectory: string,
  bundleName: string,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
  readSystemVersion: () => Promise<string>,
): Promise<string> {
  const entries = await fs.promises.readdir(extractDirectory)
  if (entries.length !== 1 || entries[0] !== bundleName) {
    throw new MacosDesktopInstallError(macosDesktopNotOfficialMessage, `压缩包内容不是单独一个 ${bundleName}：${entries.slice(0, 5).join('、')}`)
  }
  const bundle = path.posix.join(extractDirectory, bundleName)
  await verifyMacosDesktopBundle(source, bundle, runProcess, readSystemVersion)
  return bundle
}

/** 同一份签名与公证检查也用于卸载前复核，卸载不要求当前系统能运行这款应用。 */
export async function verifyMacosDesktopBundle(
  source: Pick<MacosDesktopAppSource, 'name' | 'bundleIdentifier' | 'teamIdentifier'>,
  bundle: string,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
  readSystemVersion?: () => Promise<string>,
): Promise<Record<string, unknown>> {
  const stats = await fs.promises.lstat(bundle)
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new MacosDesktopInstallError(macosDesktopNotOfficialMessage, `压缩包里的 ${path.posix.basename(bundle)} 不是普通目录`)
  }

  const info = await runProcess({
    executable: '/usr/bin/plutil',
    argv: ['-convert', 'json', '-o', '-', path.posix.join(bundle, 'Contents', 'Info.plist')],
    timeoutMs: probeTimeoutMs,
  })
  let plist: unknown
  try {
    plist = JSON.parse(info.stdout) as unknown
  } catch {
    throw new MacosDesktopInstallError(macosDesktopNotOfficialMessage, 'Info.plist 读不出来')
  }
  if (!isRecord(plist) || plist.CFBundleIdentifier !== source.bundleIdentifier) {
    throw new MacosDesktopInstallError(macosDesktopNotOfficialMessage, `bundle identifier 不是 ${source.bundleIdentifier}`)
  }
  if (readSystemVersion && typeof plist.LSMinimumSystemVersion === 'string') {
    const system = await readSystemVersion()
    if (isMacosVersionBelow(system, plist.LSMinimumSystemVersion)) {
      throw new MacosDesktopInstallError(
        macosDesktopSystemTooOldMessage(source.name, plist.LSMinimumSystemVersion),
        `这台 Mac 是 macOS ${system.trim()}，应用要求 ${plist.LSMinimumSystemVersion} 以上`,
      )
    }
  }

  try {
    await runProcess({
      executable: '/usr/bin/codesign',
      argv: darwinDeveloperIdVerificationArgv(source.teamIdentifier, bundle, { deep: true, bundleIdentifier: source.bundleIdentifier }),
      timeoutMs: darwinDeepVerificationTimeoutMs,
    })
  } catch (error) {
    if (rejectedByCheck(error)) throw new MacosDesktopInstallError(macosDesktopNotOfficialMessage, `签名不是 ${source.teamIdentifier} 团队的 Developer ID`, error)
    throw error
  }
  try {
    await runProcess({ executable: '/usr/sbin/spctl', argv: ['--assess', '--type', 'execute', bundle], timeoutMs: darwinGatekeeperAssessmentTimeoutMs })
  } catch (error) {
    if (rejectedByCheck(error)) throw new MacosDesktopInstallError(macosDesktopNotOfficialMessage, 'Gatekeeper 没有放行（没有公证或签名已被吊销）', error)
    throw error
  }
  return plist
}

/** 跨卷时先拷到「应用程序」里这个隐藏名字下（后面接 12 位十六进制），拷完再改名。 */
function copyNamePrefix(destination: string): string {
  return `.${path.posix.basename(destination)}.xingmang-`
}

/**
 * 上次跨卷拷到一半就被关掉（关机、强退）留下的隐藏副本：几百 MB，访达里看不见，也没有
 * 别的地方会清它。只认 placeBundle 自己起的那种名字，客户的东西碰不到。
 */
async function removeInterruptedCopies(destination: string): Promise<void> {
  const directory = path.posix.dirname(destination)
  const prefix = copyNamePrefix(destination)
  for (const entry of await fs.promises.readdir(directory)) {
    if (!entry.startsWith(prefix) || !/^[0-9a-f]{12}$/.test(entry.slice(prefix.length))) continue
    await removeTree(path.posix.join(directory, entry))
  }
}

async function placeBundle(
  source: MacosDesktopAppSource,
  bundle: string,
  destination: string,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
  beforeNewInstall?: (bundle: string) => Promise<void>,
  assertNewInstallCurrent?: () => void,
): Promise<void> {
  const nameTaken = () => new MacosDesktopInstallError(macosDesktopNameTakenMessage(source.applicationName), `${destination} 在安装过程中出现了`)
  // rename 会把一个空目录直接顶掉，所以动手前再看一次：客户的东西一律不覆盖。
  if (beforeNewInstall) await beforeNewInstall(bundle)
  if (await lstatOrNull(destination)) throw nameTaken()
  assertNewInstallCurrent?.()
  try {
    await fs.promises.rename(bundle, destination)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
  }
  // 用户目录放在另一块盘上时 rename 过不去：先整个拷到旁边一个临时名字再改名，
  // 「应用程序」里任何时候都不会出现拷了一半的应用。
  const temporary = path.posix.join(path.posix.dirname(destination), `${copyNamePrefix(destination)}${randomBytes(6).toString('hex')}`)
  try {
    await runProcess({ executable: '/usr/bin/ditto', argv: [bundle, temporary], timeoutMs: copyTimeoutMs })
    if (beforeNewInstall) await beforeNewInstall(bundle)
    if (await lstatOrNull(destination)) throw nameTaken()
    assertNewInstallCurrent?.()
    await fs.promises.rename(temporary, destination)
  } finally {
    await removeTree(temporary).catch(() => undefined)
  }
}

/** 更新时旧版先挪到这个隐藏名字下（后面接 12 位十六进制），新版换上以后再删掉它。 */
function backupNamePrefix(destination: string): string {
  return `.${path.posix.basename(destination)}.xingmang-old-`
}

/**
 * 上次更新换到一半就被关掉（关机、强退）：旧版挪开了、新版还没换上，「应用程序」里那个应用不见了。
 * 这时把挪开的旧版放回原处，返回 true；应用好好在那儿时只删掉挪开后没删成的旧版。只认 replaceBundle
 * 自己起的那种名字，客户的东西碰不到。
 */
async function recoverInterruptedReplacement(destination: string, newInstallOnly = false): Promise<boolean> {
  const directory = path.posix.dirname(destination)
  const prefix = backupNamePrefix(destination)
  let entries: string[]
  try {
    entries = await fs.promises.readdir(directory)
  } catch (error) {
    if (newInstallOnly) throw error
    return false
  }
  const backups = entries.filter((entry) => entry.startsWith(prefix) && /^[0-9a-f]{12}$/.test(entry.slice(prefix.length)))
  // 工作台只允许新装，已有旧版时不能顺带恢复它、删除备份或另装一份。
  if (newInstallOnly && backups.length) {
    throw new MacosDesktopInstallError('发现未完成的更新，请先恢复原来的应用后重新检测', '安装位置留有上次更新的备份')
  }
  let restored = false
  if (backups.length > 0 && !await lstatOrNull(destination)) {
    await fs.promises.rename(path.posix.join(directory, backups.shift()!), destination)
    restored = true
  }
  for (const entry of backups) await removeTree(path.posix.join(directory, entry)).catch(() => undefined)
  return restored
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 更新时换上新版。新版先放到旧版旁边的隐藏名字下（同一块盘直接改名，跨盘先整个拷过来，同 placeBundle），
 * 调 beforeReplace 之后才动旧版：旧版改名挪开、新版改名换上，两步都只是改名，一眨眼的事。新版没换上就把
 * 旧版挪回去。macOS 13 起「App 管理」没允许星芒时，挪旧版那一步系统回 EPERM，旧版没动。
 *
 * 客户点的取消在关它之前、关完之后各看一次，接受了就不换，旧版原样留着；看完最后一次就交给
 * onReplaceStarting 封存，这之后点的取消不再接受（11-18 F03：以前这一段不看取消，界面说「已取消」，
 * 装着的却换成了新版）。
 *
 * 装着的版本也在关它之前、关完之后各读一次，已经不比 version（下下来的那版）旧就什么都不动，返回读到的版本；
 * 换上了返回 null（11-18 F04，见 installedNotOlder）。
 */
async function replaceBundle(
  source: MacosDesktopAppSource,
  bundle: string,
  version: string,
  destination: string,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
  replace: MacosDesktopAppReplacement,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const directory = path.posix.dirname(destination)
  const incoming = path.posix.join(directory, `${copyNamePrefix(destination)}${randomBytes(6).toString('hex')}`)
  try {
    try {
      await fs.promises.rename(bundle, incoming)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await runProcess({ executable: '/usr/bin/ditto', argv: [bundle, incoming], timeoutMs: copyTimeoutMs })
    }
    // 挪新版过来的时候点的取消：它还开着就别去关它。
    signal?.throwIfAborted()
    // 下载那几分钟里它自己升过级的，不用为了换它去关它。
    let current = await installedNotOlder(destination, version, runProcess)
    if (current) return current
    await replace.beforeReplace()
    current = await installedNotOlder(destination, version, runProcess)
    if (current) return current
    // 关它那一步可能不跟取消走（调用方的事），关完再看一次。和下面的封存之间没有 await，取消插不进来。
    signal?.throwIfAborted()
    replace.onReplaceStarting?.()
    const backup = path.posix.join(directory, `${backupNamePrefix(destination)}${randomBytes(6).toString('hex')}`)
    try {
      await fs.promises.rename(destination, backup)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') {
        throw new MacosDesktopReplaceError(macosDesktopAppManagementBlockedMessage, `挪不动 ${destination}（EPERM），多半是系统设置里的「App 管理」没有允许星芒`, error)
      }
      throw error
    }
    try {
      await fs.promises.rename(incoming, destination)
    } catch (error) {
      try {
        await fs.promises.rename(backup, destination)
      } catch (restoreError) {
        // 下次点「安装」或「可更新到」时 recoverInterruptedReplacement 会先把它放回去。
        throw new MacosDesktopReplaceError(
          macosDesktopInstallFailedMessage(source.name),
          `新版没换上（${errorText(error)}），旧版也没挪回去（${errorText(restoreError)}），暂时在 ${backup}`,
          error,
        )
      }
      throw error
    }
    // 删不掉（比如「App 管理」只拦删除）不影响已经换上的新版；下次更新前 recoverInterruptedReplacement 再删。
    await removeTree(backup).catch(() => undefined)
    return null
  } finally {
    await removeTree(incoming).catch(() => undefined)
  }
}

/**
 * 换之前现读一次装着的版本（11-18 F04）。下载那几分钟里它可能自己升过级：这几家自带的升级多半在它退出时才换
 * （推测，Squirrel、Sparkle 的默认做法），所以关掉它之后还要再读一次；开始时读到的版本号已经不算数。读到的不比
 * version（下下来的那版）旧就返回它，调用方什么都不动，免得把它换回低版；比它旧返回 null。读不出来就不换：
 * 比不了新旧的一律不换（同 compareMacosDesktopVersions）。
 */
async function installedNotOlder(
  destination: string,
  version: string,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
): Promise<string | null> {
  const installed = await readBundleVersion(destination, runProcess)
  if (!installed) throw new MacosDesktopInstallError(macosDesktopUpdateFailedMessage, `换之前读不出 ${destination} 的版本号，这次不换`)
  return compareMacosDesktopVersions(version, installed) === 1 ? null : installed
}

/** 更新前核对装着的那一份：普通目录（不是链接），签名是这个客户端官方团队的 Developer ID、bundle id 对得上。 */
async function verifyInstalledBundle(
  source: MacosDesktopAppSource,
  bundle: string,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
): Promise<void> {
  const stats = await lstatOrNull(bundle)
  if (!stats?.isDirectory() || stats.isSymbolicLink()) {
    throw new MacosDesktopInstallError(macosDesktopUpdateFailedMessage, `${bundle} 不在了或不是普通目录`)
  }
  try {
    await runProcess({
      executable: '/usr/bin/codesign',
      argv: darwinDeveloperIdVerificationArgv(source.teamIdentifier, bundle, { deep: true, bundleIdentifier: source.bundleIdentifier }),
      timeoutMs: darwinDeepVerificationTimeoutMs,
    })
  } catch (error) {
    if (rejectedByCheck(error)) {
      throw new MacosDesktopInstallError(macosDesktopUpdateFailedMessage, `装着的 ${bundle} 不是 ${source.teamIdentifier} 团队签名的官方原版，不替换它`, error)
    }
    throw error
  }
}

/** 更新时装着的那一份在哪个「应用程序」目录；不在这两处（Spotlight 在别处找到的）就不动它。 */
function installedApplicationsDirectory(
  source: MacosDesktopAppSource,
  installedPath: string,
  userHome: string,
  systemDirectory: string,
): string {
  const bundleName = `${source.applicationName}.app`
  for (const directory of [systemDirectory, path.posix.join(userHome, 'Applications')]) {
    if (installedPath === path.posix.join(directory, bundleName)) return directory
  }
  throw new MacosDesktopInstallError(macosDesktopUpdateFailedMessage, `${installedPath} 不在「应用程序」里，星芒不替换它`)
}

/** 放回来的那一份是什么版本；读不出来就 null。 */
async function readBundleVersion(bundle: string, runProcess: InstallMacosDesktopAppOptions['runProcess']): Promise<string | null> {
  try {
    const result = await runProcess({
      executable: '/usr/bin/plutil',
      argv: ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.posix.join(bundle, 'Contents', 'Info.plist')],
      timeoutMs: probeTimeoutMs,
    })
    const version = result.stdout.trim()
    return appVersionParts(version) ? version : null
  } catch {
    return null
  }
}

/**
 * 名字被同名应用占着时的那句话：认得出是旧版官方应用就照实说；调用方的检测没做完、那份又自称
 * 就是这个应用、也不是检测确定不过关的那几份，说检测没做完；其余一律当认不出来的那份。
 */
async function nameTakenError(
  source: MacosDesktopAppSource,
  destination: string,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
  detectionUnfinished: InstallMacosDesktopAppOptions['detectionUnfinished'],
): Promise<MacosDesktopInstallError> {
  const detail = `${destination} 已存在，但不是能核对的官方原版`
  const legacy = source.legacyApplication
  if (legacy || detectionUnfinished) {
    try {
      // Only the wording depends on this self-declared identifier; nothing is trusted or
      // removed because of it, so reading it without a signature check is fine.
      const identifier = (await runProcess({
        executable: '/usr/bin/plutil',
        argv: ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.posix.join(destination, 'Contents', 'Info.plist')],
        timeoutMs: probeTimeoutMs,
      })).stdout.trim()
      if (legacy?.bundleIdentifiers.includes(identifier)) return new MacosDesktopInstallError(legacy.message, `${destination} 是旧版应用 ${identifier}`)
      if (detectionUnfinished && identifier === source.bundleIdentifier
        && !detectionUnfinished.rejectedPaths.includes(await fs.promises.realpath(destination))) {
        return new MacosDesktopInstallError(detectionUnfinished.message, `${destination} 自称是 ${identifier}，装之前的检测没做完，没核对它是不是官方原版`)
      }
    } catch {
      // Unreadable: fall back to the general wording.
    }
  }
  return new MacosDesktopInstallError(macosDesktopNameTakenMessage(source.applicationName), detail)
}

function runDirectly<T>(operation: () => Promise<T>): Promise<T> {
  return operation()
}

/**
 * 存储桶里有这台 Mac 能用的那个官方包时，它在桶里叫什么。Codex 按芯片各一个 zip，Claude 是通用 PKG，
 * OpenCode 按芯片各一个 GitHub 上那个 .app.tar.gz，Antigravity 按芯片各一个谷歌那个 zip。
 */
export function macosDesktopBucketPackageId(tool: MacosDesktopAppId, architecture: MacosDesktopArchitecture): DesktopBucketPackageId | null {
  if (tool === 'codexDesktop') return architecture === 'arm64' ? 'codex-macos-arm64' : 'codex-macos-x64'
  if (tool === 'claudeDesktop') return 'claude-macos-universal'
  if (tool === 'opencode') return architecture === 'arm64' ? 'opencode-macos-arm64' : 'opencode-macos-x64'
  if (tool === 'antigravityDesktop') return architecture === 'arm64' ? 'antigravity-macos-arm64' : 'antigravity-macos-x64'
  return null
}

/**
 * Finds the one bundle with this name in an expanded package. Symlinks are never followed and
 * the walk stops at the bundle itself, so a package cannot steer the search outside staging;
 * the limits are the ones scripts/sync-claude-official-cos.cjs uses on the same PKG.
 */
async function findExpandedBundle(root: string, bundleName: string): Promise<string> {
  const found: string[] = []
  let visited = 0
  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > 8 || ++visited > 2048) throw new Error('PKG 展开后的目录太深或太多')
    const entries = await fs.promises.readdir(directory, { withFileTypes: true })
    if (entries.length > 2048) throw new Error('PKG 展开后的目录项太多')
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const child = path.posix.join(directory, entry.name)
      if (entry.name === bundleName) found.push(child)
      else await walk(child, depth + 1)
    }
  }
  await walk(root, 0)
  if (found.length !== 1) throw new Error(`PKG 里应当正好有一个 ${bundleName}，实际有 ${found.length} 个`)
  return found[0]
}

const installerSignatureStatuses: ReadonlySet<string> = new Set([
  'signed by a certificate trusted by macOS',
  'signed by a developer certificate issued by Apple for distribution',
])

/**
 * Reads `pkgutil --check-signature`. The status line is pkgutil's own trust verdict, and the
 * chain must be exactly the vendor's Developer ID Installer certificate under Apple's Developer
 * ID CA and root: the check scripts/sync-claude-official-cos.cjs makes before uploading.
 */
function hasPinnedInstallerSignature(text: string, signer: string): boolean {
  const status = /^\s*Status:\s*([^\r\n]+)$/m.exec(text)?.[1]
  const chain = [...text.matchAll(/^\s*\d+\.\s*([^\r\n]+)$/gm)].map((match) => match[1])
  return status !== undefined && installerSignatureStatuses.has(status)
    && chain.length === 3 && chain[0] === signer
    && chain[1] === 'Developer ID Certification Authority' && chain[2] === 'Apple Root CA'
}

/**
 * 存储桶里的 Claude 是官方的通用 PKG。不装它（那要管理员密码，还会跑包里的脚本），先核安装包签名，
 * 再用 pkgutil 把包里的文件展开到私有暂存目录，pkgutil 展开时不执行包里的任何脚本；找出里面唯一的
 * 那个应用，挪进 extractDirectory，再交给和官方 zip 同一套核对。
 */
async function expandPackageBundle(
  source: MacosDesktopAppSource,
  packagePath: string,
  workDirectory: string,
  extractDirectory: string,
  runProcess: InstallMacosDesktopAppOptions['runProcess'],
): Promise<void> {
  if (!source.installerSigner) throw new Error(`存储桶里的 ${source.name} 不该是 PKG`)
  // pkgutil has to parse the whole archive to expand it, and how it treats hostile entries is
  // not documented. The bucket index binds only the digest, and whoever could rewrite the
  // package could rewrite the index too, so a package the vendor did not sign stops here.
  const signature = await runProcess({ executable: '/usr/sbin/pkgutil', argv: ['--check-signature', packagePath], timeoutMs: probeTimeoutMs })
  if (!hasPinnedInstallerSignature(signature.stdout, source.installerSigner)) throw new Error('PKG 不是官方签名的安装包')
  const bundleName = `${source.applicationName}.app`
  // pkgutil creates the target directory itself and refuses one that already exists.
  const expanded = path.posix.join(workDirectory, 'expanded')
  await runProcess({ executable: '/usr/sbin/pkgutil', argv: ['--expand-full', packagePath, expanded], timeoutMs: extractTimeoutMs })
  await fs.promises.rename(await findExpandedBundle(expanded, bundleName), path.posix.join(extractDirectory, bundleName))
}

/**
 * 存储桶那一路太慢时，测一下官方那一路有多快：先读官方版本信息挑出这台 Mac 的包，再只读几秒、不落盘
 * （见 desktop-package-bucket.ts 的 probeAlternative）。读版本信息的时间也算在测的那几秒里：真换过去，
 * downloadFromVendor 要再读一遍，读得慢就是这一路慢。挑不出包、这台 Mac 的系统装不了那一版、读不到，
 * 都当测不出来，接着下桶。地址和跳转照官方那一路的规矩核。没接加速线路，接上只会更快，测得偏慢就偏向
 * 接着下桶。
 */
export async function measureMacosDesktopVendorSpeed(
  tool: MacosDesktopAppId,
  context: MacosDesktopFeedContext,
  fetchImplementation: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<DesktopAlternativeSpeed | null> {
  const source = sources[tool]
  if (!source) return null
  return measureDesktopDownloadSpeed(async (probeSignal) => {
    const release = await fetchRelease(tool, source, context, fetchImplementation, probeSignal)
    if (!release) throw new Error('官方版本信息里没有这台 Mac 能用的安装包')
    if (release.minimumSystemVersion && context.systemVersion && isMacosVersionBelow(context.systemVersion, release.minimumSystemVersion)) {
      throw new Error('这台 Mac 的系统装不了官方这一版')
    }
    return fetchMacosDesktopResource(tool, release.url, { signal: probeSignal }, fetchImplementation)
  }, signal)
}

/**
 * 先从星芒自己的存储桶下同一个官方包，国内直连就快，不接加速线路。解开以后和官方那一路一样核
 * bundle id、最低系统、Team ID 签名和 Gatekeeper。读不到清单、没下成、对不上、核不过都删掉、
 * 返回 null，照旧问官方，原因只进日志；客户点的取消原样抛出；盘写满了也照直抛：换一路重下一遍
 * 也一样写不进去。
 *
 * 只因 Codex 清单过期（DesktopBucketIndexStaleError）没用上时返回 'stale'：包本身没毛病，只是可能落后
 * 官方。官方那一路也没走通时带 allowStale 回头再走一次（同 #1571 在 Windows 上的做法）。那一次排在官方
 * 后面，再往后没有别的路了：更新时桶里那版不比装着的新就不下，下得慢也不换路。
 */
async function unpackFromBucket(
  source: MacosDesktopAppSource,
  architecture: MacosDesktopArchitecture,
  context: MacosDesktopFeedContext,
  staging: string,
  options: InstallMacosDesktopAppOptions,
  readSystemVersion: () => Promise<string>,
  report: (phase: MacosDesktopAppInstallProgress['phase'], message: string, percent?: number | null) => void,
  allowStale: boolean,
): Promise<{ version: string, bundle: string } | 'stale' | null> {
  const bucket = options.bucket
  const id = macosDesktopBucketPackageId(options.tool, architecture)
  if (!bucket || !id) return null
  const bundleName = `${source.applicationName}.app`
  const workDirectory = path.posix.join(staging, 'bucket')
  try {
    const release = await readDesktopBucketPackage(id, options.fetch, options.signal, { allowStale })
    // 下了也换不上：装着的那份已经不比它旧。
    if (allowStale && options.replace && compareMacosDesktopVersions(release.version, options.replace.installedVersion) !== 1) {
      bucket.onFallback?.(describeDesktopBucketFallback(id, `清单过期，桶里的 ${release.version} 不比装着的 ${options.replace.installedVersion} 新，不用它`))
      return null
    }
    await fs.promises.mkdir(workDirectory, { mode: 0o700 })
    const format = release.contentType === 'application/zip' ? 'zip' : release.contentType === 'application/gzip' ? 'tar.gz' : 'pkg'
    const archive = path.posix.join(workDirectory, `package.${format}`)
    // 和官方那一路同一句话：客户看不出换了路。
    const downloading = `正在下载 ${source.name} ${release.version}`
    report('downloading', downloading, 0)
    await downloadDesktopBucketPackage(release, archive, {
      fetch: options.fetch,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.wait ? { resumeOptions: { wait: options.wait } } : {}),
      onProgress: ({ percent, resuming }) => report(
        'downloading',
        resuming ? `网络曾短暂中断，正在继续下载 ${source.name} ${release.version}` : downloading,
        Math.min(99, percent),
      ),
      probeAlternative: allowStale
        // 官方那一路刚没走通，没有别的路可换：测不出来就当它不比桶快，桶再慢也接着下，断得接不上才停。
        ? async () => null
        // 桶太慢时先比一比官方那一路，确实更快才换（#1061 第 6 条）。
        : (probeSignal) => measureMacosDesktopVendorSpeed(options.tool, context, options.fetch, probeSignal),
    })
    report('checking', '正在校验下载的安装包是否为完整的官方版本')
    options.signal?.throwIfAborted()
    const extractDirectory = path.posix.join(workDirectory, 'extract')
    await fs.promises.mkdir(extractDirectory, { mode: 0o700 })
    if (format === 'pkg') {
      await expandPackageBundle(source, archive, workDirectory, extractDirectory, options.runProcess)
    } else {
      await extractMacosDesktopArchive(format, archive, extractDirectory, options.runProcess)
    }
    const bundle = await verifyExtractedBundle(source, extractDirectory, bundleName, options.runProcess, readSystemVersion)
    return { version: release.version, bundle }
  } catch (error) {
    if (options.signal?.aborted) throw error
    const cause = error instanceof DesktopBucketUnavailableError ? error.cause : error
    if (isDiskFull(cause)) throw cause
    await removeTree(workDirectory).catch(() => undefined)
    bucket.onFallback?.(describeDesktopBucketFallback(id, error instanceof MacosDesktopInstallError ? error.detail : error))
    return !allowStale && error instanceof DesktopBucketIndexStaleError ? 'stale' : null
  }
}

export async function installMacosDesktopApp(input: InstallMacosDesktopAppOptions): Promise<MacosDesktopAppInstallResult> {
  // 下载器把普通异常当成断线、换源或测速失败。资格被拒时中止整次下载，连正在并行测速的那一路也要停。
  const download = input.beforeDownload
    ? createWorkbenchDownloadGuard(input.signal, input.beforeDownload, input.assertNewInstallCurrent)
    : null
  const options = download ? {
    ...input,
    signal: download.signal,
    fetch: guardedWorkbenchFetch(input.fetch, download.signal, download.beforeDownload, download.assertCurrent),
  } : input
  const freshInstallOnly = Boolean(options.beforeDownload || options.beforeNewInstall || options.assertNewInstallCurrent)
  if (freshInstallOnly && options.replace) throw new Error('不能同时新装和更新桌面应用')
  const listed = sources[options.tool]
  const architecture = options.architecture
  if (!listed || (architecture !== 'arm64' && architecture !== 'x64')) {
    throw new Error('这个客户端在这台 Mac 上不能一键安装')
  }
  const source: MacosDesktopAppSource = listed
  const report = (phase: MacosDesktopAppInstallProgress['phase'], message: string, percent: number | null = null) => {
    options.onProgress?.({ phase, message, percent })
  }
  // 读一次就记住：拼版本信息地址、挑包、核 LSMinimumSystemVersion 用的是同一个答案。
  let systemVersion: Promise<string> | null = null
  const readSystemVersion = () => systemVersion ??= options.runProcess({ executable: '/usr/bin/sw_vers', argv: ['-productVersion'], timeoutMs: probeTimeoutMs })
    .then((result) => result.stdout)
  const bundleName = `${source.applicationName}.app`
  let stage: 'download' | 'verify' | 'place' = 'place'
  let staging: string | null = null
  /** 问官方：版本信息、安装包、解开、核对。存储桶那一路没走通时才走这里。 */
  async function downloadFromVendor(staging: string, context: MacosDesktopFeedContext): Promise<{ version: string, bundle: string }> {
    const release = await fetchRelease(options.tool, source, context, options.fetch, options.signal)
    if (!release) {
      throw new MacosDesktopInstallError(macosDesktopInstallFailedMessage(source.name), '官方版本信息里没有这台 Mac 能用的安装包')
    }
    if (release.minimumSystemVersion && context.systemVersion && isMacosVersionBelow(context.systemVersion, release.minimumSystemVersion)) {
      throw new MacosDesktopInstallError(
        macosDesktopSystemTooOldMessage(source.name, release.minimumSystemVersion),
        `这台 Mac 是 macOS ${context.systemVersion}，官方版本信息写着 ${release.version} 要求 ${release.minimumSystemVersion} 以上`,
      )
    }
    const archive = path.posix.join(staging, source.archiveFormat === 'zip' ? 'package.zip' : 'package.tar.gz')
    const downloading = `正在下载 ${source.name} ${release.version}`
    let reported: number | null = 0
    report('downloading', downloading, reported)
    const downloaded = await downloadWithResume({
      targetPath: archive,
      fileMode: 0o600,
      // 版本信息写了多大就只收这么多：多一个字节都不是它说的那个包。
      maximumBytes: Math.min(source.maximumArchiveBytes, release.bytes ?? Number.POSITIVE_INFINITY),
      oversizeMessage: '安装包比预期大得多，已停止下载',
      request: (headers, signal) => fetchMacosDesktopResource(options.tool, release.url, { headers, signal }, options.fetch),
      acceptResponse: (response) => {
        if (response.status !== 200) {
          throw new Error(`安装包下载返回 HTTP ${response.status}`)
        }
        const declared = Number(response.headers.get('content-length'))
        return Number.isSafeInteger(declared) && declared > 0 ? declared : null
      },
      // 每个数据块都会回调一次；百分比没变就不往界面发，免得一次下载发出几千条进度。
      onProgress: (transferred, total) => {
        const percent = total ? Math.min(99, Math.floor(transferred / total * 100)) : null
        if (percent === reported) return
        reported = percent
        report('downloading', downloading, percent)
      },
      onResume: (transferred, total) => {
        reported = Math.min(99, Math.floor(transferred / total * 100))
        report('downloading', `网络曾短暂中断，正在继续下载 ${source.name} ${release.version}`, reported)
      },
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.wait ? { wait: options.wait } : {}),
    })

    stage = 'verify'
    report('checking', '正在校验下载的安装包是否为完整的官方版本')
    // 短了说明没下完（服务器没给长度时下载那一步看不出来），照网络问题说。
    if (release.bytes !== undefined && downloaded.size !== release.bytes) {
      throw new MacosDesktopInstallError(macosDesktopDownloadFailedMessage(source.name), `安装包是 ${downloaded.size} 字节，官方版本信息写的是 ${release.bytes}`)
    }
    // 摘要是边下边算的，只算写进文件的那些字节，接着下时也对得上文件本身。
    if (release.sha256 && downloaded.sha256.toString('hex') !== release.sha256) {
      throw new MacosDesktopInstallError(macosDesktopNotOfficialMessage, '安装包的 SHA-256 和官方版本信息里写的不一样')
    }
    options.signal?.throwIfAborted()
    const extractDirectory = path.posix.join(staging, 'extract')
    await fs.promises.mkdir(extractDirectory, { mode: 0o700 })
    await extractMacosDesktopArchive(source.archiveFormat, archive, extractDirectory, options.runProcess)
    const bundle = await verifyExtractedBundle(source, extractDirectory, bundleName, options.runProcess, readSystemVersion)
    return { version: release.version, bundle }
  }
  const replace = options.replace
  let checkingNewInstall = false
  const check = options.beforeNewInstall
  async function beforeNewInstall(bundle: string): Promise<void> {
    checkingNewInstall = true
    if (options.tool === 'codexDesktop') await check?.(path.normalize(bundle))
    else await check?.()
    options.signal?.throwIfAborted()
    checkingNewInstall = false
  }
  function assertNewInstallCurrent(): void {
    checkingNewInstall = true
    options.signal?.throwIfAborted()
    options.assertNewInstallCurrent?.()
    checkingNewInstall = false
  }
  try {
    const systemApplications = options.systemApplicationsDirectory ?? '/Applications'
    const applications = replace
      ? installedApplicationsDirectory(source, replace.installedPath, options.userHome, systemApplications)
      : await resolveApplicationsDirectory(options.userHome, systemApplications)
    const destination = path.posix.join(applications, bundleName)
    // 上次更新换到一半被打断、应用不见了的，先把旧版放回去：装的时候这就算装好了，不用再下一遍。
    if (await recoverInterruptedReplacement(destination, freshInstallOnly) && !replace) {
      const version = await readBundleVersion(destination, options.runProcess)
      if (version) return { version, path: destination }
    }
    if (replace) {
      await verifyInstalledBundle(source, destination, options.runProcess)
    } else if (await lstatOrNull(destination)) {
      // 首页认得出的那份早就让安装提前结束了；走到这里还占着名字的，是认不出来、或者没来得及核对的那份。
      throw await nameTakenError(source, destination, options.runProcess, options.detectionUnfinished)
    }
    await removeInterruptedCopies(destination)
    staging = await createStagingDirectory(options.environment)

    const packageArchitecture = source.packageForHardware ? await resolveHardwareArchitecture(architecture, options.runProcess) : architecture
    let context: MacosDesktopFeedContext = { architecture: packageArchitecture, systemVersion: null }
    if (source.feedNeedsSystemVersion) {
      const version = (await readSystemVersion()).trim()
      if (!/^\d{1,3}(?:\.\d{1,3}){0,2}$/.test(version)) throw new Error(`读不出这台 Mac 的系统版本：${version.slice(0, 40)}`)
      context = { architecture: packageArchitecture, systemVersion: version }
    }
    stage = 'download'
    // 只在解压之前解析本次私有临时目录，保留其下确定的相对路径。即使包后来被换成
    // 指向客户应用的符号链接，也不能把链接目标当成本次暂存包排除掉。
    const stagingDirectory = options.tool === 'codexDesktop' && check ? await fs.promises.realpath(staging) : staging
    // 先从星芒自己的存储桶下；没走通再问官方，只有问官方那一路接加速线路。桶里按芯片分的包和官方那一路一样按
    // 这台 Mac 的芯片挑（context.architecture，packageForHardware），没设它的那几家这就是星芒自己的芯片。
    const fromBucket = await unpackFromBucket(source, context.architecture, context, stagingDirectory, options, readSystemVersion, report, false)
    let unpacked: { version: string, bundle: string }
    if (fromBucket !== null && fromBucket !== 'stale') {
      unpacked = fromBucket
    } else {
      if (download) {
        await download.beforeDownload()
        download.assertCurrent()
      }
      try {
        unpacked = await (options.withVendorDownloadRoute ?? runDirectly)(() => downloadFromVendor(stagingDirectory, context))
      } catch (error) {
        // 桶只是清单过期才没用上的：官方那一路也没走通（国内多半连不上），回头用桶里那一版，不进下载线路。
        // 它也没装成就照旧报官方那一路的错。客户点的取消、盘写满了不回头：换一路也一样。
        if (fromBucket !== 'stale' || options.signal?.aborted || isDiskFull(error)) throw error
        if (download) {
          await download.beforeDownload()
          download.assertCurrent()
        }
        const fromStaleBucket = await unpackFromBucket(source, context.architecture, context, stagingDirectory, options, readSystemVersion, report, true)
        if (fromStaleBucket === null || fromStaleBucket === 'stale') throw error
        unpacked = fromStaleBucket
      }
    }

    options.signal?.throwIfAborted()
    stage = 'place'
    if (replace) {
      // 官方那一路给的不比装着的新（桶里那版已经被它自己升级追上了）：什么都不动。
      if (compareMacosDesktopVersions(unpacked.version, replace.installedVersion) !== 1) {
        return { version: replace.installedVersion, path: destination, unchanged: true }
      }
      report('installing', '正在放入「应用程序」')
      // 下载期间它自己升到了不比这版低的版本：同样什么都不动，报它现在的版本。
      const current = await replaceBundle(source, unpacked.bundle, unpacked.version, destination, options.runProcess, replace, options.signal)
      if (current) return { version: current, path: destination, unchanged: true }
      return { version: unpacked.version, path: destination }
    }
    report('installing', '正在放入「应用程序」')
    await placeBundle(source, unpacked.bundle, destination, options.runProcess,
      check ? beforeNewInstall : undefined, freshInstallOnly ? assertNewInstallCurrent : undefined)
    return { version: unpacked.version, path: destination }
  } catch (error) {
    if (checkingNewInstall) throw error
    // 取消不是装失败：原样交回去，让调用方说「已取消」而不是「没下载下来」。
    if (options.signal?.aborted) throw error
    // 更新没成：除了那两种另有说法的，旧版都原样在，一律说同一句，原因进 detail。
    if (replace) {
      if (error instanceof MacosDesktopReplaceError) throw error
      throw new MacosDesktopInstallError(macosDesktopUpdateFailedMessage, error instanceof MacosDesktopInstallError ? error.detail : errorText(error), error)
    }
    if (error instanceof MacosDesktopInstallError) throw error
    const detail = error instanceof Error ? error.message : String(error)
    // 盘满了就照直说：「检查网络」「再点一次」都救不了一块写满的磁盘。
    const message = isDiskFull(error) ? macosDesktopDiskFullMessage(source.name)
      : stage === 'download' ? macosDesktopDownloadFailedMessage(source.name) : macosDesktopInstallFailedMessage(source.name)
    throw new MacosDesktopInstallError(message, detail, error)
  } finally {
    if (staging) await removeTree(staging).catch(() => undefined)
  }
}
