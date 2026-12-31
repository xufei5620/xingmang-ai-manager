import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { discardResponseBody } from './bounded-response'
import { readBoundedUtf8File } from './bounded-file'
import { downloadDesktopBucketPackage, type DesktopBucketOptions } from './desktop-package-bucket'
import { createDownloadDeadline, downloadWithResume, DownloadStalledError, verifyDownloadedFile, type ResumableDownloadOptions } from './download-retry'
import { readGrokBucketRelease } from './grok-bucket'
import { classifyInstallDownloadIssue, InstallDownloadError } from './install-download-issue'
import { classifyNetworkFailure, isNetworkAuthenticationResponse, isProxyAuthFailure, proxyAuthRequiredStatus } from './network-failure'
import { sameLocalPathIdentity } from './path-identity'
import type { InstallDownloadIssue } from './ui-bridge/core/first-run-contract'
import { isNewerVersion } from './versions'
import {
  fetchGrokStableVersion,
  parseGrokStableVersion,
  resolveGrokInstallVersion,
  resolveGrokNamedVersion,
  type GrokStableVersionResult,
  type GrokVersionFetch,
} from './grok-update'
import {
  managedCliRoot,
  managedNativeProviderRoot,
  managedNativeRoot,
  managedProductRoot,
} from './managed-cli-paths'
import {
  assertPlainDirectory,
  createTrustedTemporaryDirectory,
  ensureTrustedDirectory,
  type ApplyWindowsAcl,
} from './trusted-temp'
import { NativeCliPublisherMismatchError, verifyOfficialNativeCliFile } from './trusted-native-cli'
import { uiPageNames } from './ui-page-names'
import { createWorkbenchDownloadGuard, guardedWorkbenchFetch } from './workbench-download'

const primaryArtifactRoot = 'https://x.ai/cli'
const fallbackArtifactRoot = 'https://storage.googleapis.com/grok-build-public-artifacts/cli'
const allowedArtifactRoots = new Set([primaryArtifactRoot, fallbackArtifactRoot])
const minimumBinaryBytes = 1024 * 1024
const maximumBinaryBytes = 512 * 1024 * 1024
const connectionTimeoutMs = 20_000
const idleTimeoutMs = 45_000
const grokTransactionPrefix = '.grok-transaction-'
const grokTransactionManifestName = 'transaction.json'
const grokManagedFileNames = ['grok.exe', 'agent.exe', 'version.json'] as const
const grokInstallChanged = 'Grok CLI 安装状态已变化，请重新检测。'

export interface GrokDownloadProgress {
  transferred: number
  total: number
  percent: number
}

/** 测试接缝：从 xAI 下载断线后等多久、多久没数据算停住。 */
export type GrokResumeOptions = Pick<ResumableDownloadOptions, 'wait' | 'idleTimeoutMs'>

export interface DownloadedGrokBinary {
  directory: string
  binaryPath: string
  version: string
  sourceUrl: string
  size: number
  sha256Hex: string
}

export interface InstalledGrokBinary {
  version: string
  executablePath: string
  agentPath: string
  installDirectory: string
}

interface GrokWorkbenchOptions {
  signal?: AbortSignal
  /** 工作台只补装缺失的工具，放入第一个文件以后不能再按「未安装」检查。 */
  assertWorkbenchAllowed?: () => void | Promise<void>
  assertWorkbenchCurrent?: () => void
}

type GrokWorkbenchGuard = ReturnType<typeof createWorkbenchDownloadGuard>

interface GrokInstallTransaction {
  directory: string
  privateFiles: Map<string, string>
  guard?: GrokWorkbenchGuard
}

function createGrokWorkbenchGuard(options: GrokWorkbenchOptions): GrokWorkbenchGuard | undefined {
  if (!options.assertWorkbenchAllowed && !options.assertWorkbenchCurrent) return undefined
  return createWorkbenchDownloadGuard(options.signal, () => options.assertWorkbenchAllowed?.(), options.assertWorkbenchCurrent)
}

export interface DownloadLatestGrokOptions extends GrokWorkbenchOptions {
  fetchImpl?: GrokVersionFetch
  architecture?: NodeJS.Architecture
  createTemporaryDirectory?: () => Promise<string>
  verifyBinary?: typeof verifyOfficialNativeCliFile
  onProgress?: (progress: GrokDownloadProgress) => void
  /**
   * 名单或「退回」点名的版本;缺省 = xAI 当前 stable。查得到 stable 时不会超过它,见 resolveGrokInstallVersion;
   * 查不到时照点名的版本直接下(resolveGrokNamedVersion)。
   */
  version?: string
  /** 先从星芒存储桶下（grok-bucket.ts）;缺省不试,直接去 xAI。 */
  bucket?: DesktopBucketOptions
  /**
   * 本机现在装着的版本。没点名版本(装最新)时,桶里那一版不比它新就直接去 xAI:桶是定时同步的,
   * 会比 xAI 晚,客户点「更新」却装回同一版等于没更新。点了名的(推荐版本、退回)不看它。
   */
  installedVersion?: string | null
  /**
   * 去 xAI 那一路(问 stable 加下载)包进临时加速线路;存储桶那一路国内直连,不包。缺省直接下。
   * 调用方别再把整个安装包进线路:那样存储桶那一路也会走加速。
   */
  withVendorDownloadRoute?<T>(operation: () => Promise<T>): Promise<T>
  resumeOptions?: GrokResumeOptions
  /** 去 xAI 那一路查不到 stable、改照点名的版本直接下时告诉调用方原因,只进日志。 */
  onStableUnavailable?: (detail: string) => void
}

type RegisterGrokRollback = (rollback: () => Promise<void>) => void

export interface InstallDownloadedGrokOptions extends GrokWorkbenchOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  managedRoot?: string
  /** False only for the fixed current-user ~/.grok/bin target. */
  protectInstallDirectory?: boolean
  applyWindowsAcl?: ApplyWindowsAcl
  verifyBinary?: typeof verifyOfficialNativeCliFile
  fileOperations?: GrokFileOperations
  /**
   * Runs once all three files are in place, inside the same transaction: if it
   * throws, the previous grok.exe, agent.exe and version.json are put back.
   */
  verifyInstalled?: (installed: InstalledGrokBinary, registerRollback?: RegisterGrokRollback) => Promise<void>
  /** 工作台最终核对并撤下回滚清单后同步通知，之后只有临时目录清理。 */
  onCommitted?: () => void
}

export interface GrokFileOperations {
  rename(source: string, destination: string): Promise<void>
  rm(target: string, options?: { force?: boolean; recursive?: boolean }): Promise<void>
}

interface GrokTransactionManifest {
  schemaVersion: 1
  targets: Array<{ fileName: typeof grokManagedFileNames[number]; hadExisting: boolean; freshIdentity?: string }>
}

export class GrokRollbackError extends Error {
  readonly preserveTransaction = true

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'GrokRollbackError'
  }
}

export function grokWindowsArchitecture(architecture: NodeJS.Architecture): 'x86_64' | 'aarch64' {
  if (architecture === 'x64') return 'x86_64'
  if (architecture === 'arm64') return 'aarch64'
  throw new Error(`Grok CLI 不支持当前 Windows 处理器架构 ${architecture}`)
}

export function buildGrokArtifactUrls(
  version: string,
  architecture: NodeJS.Architecture,
  preferredStableUrl = `${primaryArtifactRoot}/stable`,
): string[] {
  if (!parseGrokStableVersion(version)) throw new Error('Grok 下载版本号格式无效')
  const platform = `windows-${grokWindowsArchitecture(architecture)}`
  const preferredRoot = preferredStableUrl.startsWith(`${fallbackArtifactRoot}/`)
    ? fallbackArtifactRoot
    : primaryArtifactRoot
  const roots = [preferredRoot, ...[primaryArtifactRoot, fallbackArtifactRoot]
    .filter((root) => root !== preferredRoot)]
  return roots.flatMap((root) => {
    const artifact = `${root}/grok-${version}-${platform}`
    return [`${artifact}.exe`, artifact]
  })
}

export function validateGrokArtifactResponseUrl(responseUrl: string, expectedUrl: string): void {
  let expected: URL
  try {
    expected = new URL(expectedUrl)
  } catch {
    throw new Error('Grok 二进制下载地址格式无效')
  }
  const expectedRoot = [...allowedArtifactRoots].find((root) => expected.href.startsWith(`${root}/`))
  if (
    !expectedRoot
    || expected.protocol !== 'https:'
    || expected.port
    || expected.username
    || expected.password
    || expected.search
    || expected.hash
  ) {
    throw new Error('Grok 二进制下载发生了不受信任的重定向')
  }
  // Electron's net.fetch (what production downloads use) builds its Response
  // without a url, so this is empty on every real Windows install. The request
  // used `redirect: 'error'`, which undici and Electron both enforce by failing
  // the fetch, so an answer at all came from the URL we asked for.
  if (responseUrl === '') return
  let actual: URL
  try {
    actual = new URL(responseUrl)
  } catch {
    throw new Error('Grok 二进制下载地址格式无效')
  }
  if (actual.href !== expected.href) throw new InstallDownloadError('Grok 二进制下载发生了不受信任的重定向', 'network-login')
}

/**
 * Grok 从 xAI 下不下来时给客户看的那一句（0.2.27 发版前复查第 3 块 G1，yoyo 回「Grok下载换句」）。以前原样上屏的是
 * 「Grok 官方二进制下载或签名校验失败：x.ai：返回 HTTP 403；…」这种技术原话；它现在放在 detail 里，由装工具那一侧记进日志。
 * 签名对不上的那种（xAI 换签名证书才会有）也说这句：客户能做的同样只有重试、找客服，原因在日志里。
 */
export const grokDownloadFailedMessage = '无法下载 Grok 安装包，请检查网络后重试。'

export class GrokDownloadFailedError extends InstallDownloadError {
  constructor(readonly detail: string, downloadIssue?: InstallDownloadIssue) {
    super(grokDownloadFailedMessage, downloadIssue)
    this.name = 'GrokDownloadFailedError'
  }
}

// 版本查询会汇总多个地址，续传被拒时也可能只报上次断线。只记最后一次请求的分类，
// 不读网页、不改响应，也不让迟到的旧请求覆盖当前结果。
function observeGrokDownload(fetchImpl: GrokVersionFetch) {
  let issue: InstallDownloadIssue | undefined
  const request: GrokVersionFetch = async (input, init) => {
    issue = undefined
    try {
      const response = await fetchImpl(input, init)
      if (!init?.signal?.aborted) {
        if (response.status === proxyAuthRequiredStatus) issue = 'proxy-auth'
        else if (response.status === 511 || isNetworkAuthenticationResponse(response.status, response.headers.get('content-type'))) issue = 'network-login'
      }
      return response
    } catch (error) {
      if (!init?.signal?.aborted) {
        issue = isProxyAuthFailure(error) ? 'proxy-auth' : classifyInstallDownloadIssue(compactError(error), classifyNetworkFailure(error))
      }
      throw error
    }
  }
  return { request, get issue() { return issue } }
}

function compactError(error: unknown): string {
  const candidate = error as { name?: unknown; message?: unknown }
  if (candidate?.name === 'AbortError' || error instanceof DownloadStalledError) return '连接或下载超时'
  const message = typeof candidate?.message === 'string' ? candidate.message : String(error)
  return message.replace(/\s+/g, ' ').trim().slice(0, 300) || '下载失败'
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

function assertPlainSingleLinkFile(filePath: string): void {
  const stats = fs.lstatSync(filePath)
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
    throw new Error('Grok CLI 目标不是单链接普通文件')
  }
  if (!sameLocalPathIdentity(fs.realpathSync(filePath), filePath)) {
    throw new Error('Grok CLI 目标经过了符号链接或目录联接')
  }
}

/**
 * 以前这里自己写单次下载：45 秒没数据就换下一个地址从 0 开始。桶过期或没走通时 xAI 是唯一的路，
 * 弱网客户 170 MB 的包轮几个地址都可能下不完（#1061 第 3 条）。现在先在同一个地址从断开处接着下；
 * 地址不支持续传、连着几次接不上，照旧交回去换下一个地址。地址、类型、大小、SHA-256 和签名核对一条没少。
 * 每个地址另有一道整份下载的时限（复查第 3 块 G2，同 Node.js、Git、Python）：3 分钟没进展才停，30 分钟兜底。
 * 以前网很慢但一直有数据时会一直下下去；到点算这个地址失败，照旧换下一个。
 */
async function downloadArtifact(
  url: string,
  destination: string,
  fetchImpl: GrokVersionFetch,
  onProgress: (progress: GrokDownloadProgress) => void,
  cancelSignal?: AbortSignal,
  resumeOptions?: GrokResumeOptions,
  assertCurrent?: () => void,
): Promise<{ size: number; sha256Hex: string }> {
  let total = 0
  let lastPercent = -1
  const expired = new AbortController()
  const deadline = createDownloadDeadline('下载超时', (reason) => expired.abort(reason))
  const download = await downloadWithResume({
    targetPath: destination,
    fileMode: 0o600,
    maximumBytes: maximumBinaryBytes,
    oversizeMessage: '下载数据超过声明的文件大小',
    signal: cancelSignal ? AbortSignal.any([cancelSignal, expired.signal]) : expired.signal,
    responseTimeoutMs: connectionTimeoutMs,
    idleTimeoutMs,
    ...resumeOptions,
    request: async (headers, signal) => {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/octet-stream', ...headers },
        redirect: 'error',
        signal,
      })
      // Checked on every request, resumes included: the first response's
      // acceptResponse is not run again for the ranges that follow it.
      try {
        validateGrokArtifactResponseUrl(response.url, url)
      } catch (error) {
        discardResponseBody(response.body)
        throw error
      }
      return response
    },
    acceptResponse: (response) => {
      if (!response.ok) throw new Error(`返回 HTTP ${response.status}`)
      const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? ''
      if (!['application/octet-stream', 'binary/octet-stream', 'application/x-msdownload'].includes(contentType)) {
        throw new InstallDownloadError('返回的不是 Windows 可执行文件', 'content-mismatch')
      }
      const declaredLength = response.headers.get('content-length')
      if (!declaredLength || !/^\d+$/.test(declaredLength)) {
        throw new InstallDownloadError('响应缺少有效的 Content-Length', 'content-mismatch')
      }
      const declared = Number(declaredLength)
      if (!Number.isSafeInteger(declared) || declared < minimumBinaryBytes || declared > maximumBinaryBytes) {
        throw new InstallDownloadError('Grok 二进制文件大小超出 1 MiB 至 512 MiB 安全范围', 'content-mismatch')
      }
      if (!response.body) throw new Error('没有响应正文')
      total = declared
      return declared
    },
    onProgress: (transferred) => {
      assertCurrent?.()
      deadline.progressed(transferred)
      const percent = Math.min(100, Math.floor((transferred / total) * 100))
      if (percent === lastPercent) return
      lastPercent = percent
      onProgress({ transferred, total, percent })
      assertCurrent?.()
    },
  }).finally(() => deadline.stop())
  if (download.size !== total) {
    throw new Error(`下载不完整：应为 ${total} 字节，实际 ${download.size} 字节`)
  }
  return { size: download.size, sha256Hex: download.sha256.toString('hex') }
}

function runDirectly<T>(operation: () => Promise<T>): Promise<T> {
  return operation()
}

/**
 * 先从星芒存储桶下 xAI 签过名的同一个 grok.exe:清单里的大小和 SHA-256 绑住下载,下完照样过
 * xAI 那一路的签名核对。读不到、没有这一版、对不上、核不过都删掉、返回 null,照旧去 xAI,原因只进日志;
 * 客户点的取消原样抛出。
 */
async function downloadFromBucket(
  options: DownloadLatestGrokOptions,
  fetchImpl: GrokVersionFetch,
  architecture: NodeJS.Architecture,
  directory: string,
  binaryPath: string,
  verifyBinary: typeof verifyOfficialNativeCliFile,
): Promise<DownloadedGrokBinary | null> {
  const bucket = options.bucket
  if (!bucket) return null
  try {
    const release = await readGrokBucketRelease(architecture, options.version, fetchImpl, options.signal, options.assertWorkbenchCurrent)
    const installed = options.installedVersion
    const wantsLatest = !options.version?.trim() || options.version.trim() === 'latest'
    if (wantsLatest && installed && (installed === release.version || isNewerVersion(release.version, installed))) {
      throw new Error(`桶里的 ${release.version} 不比本机的 ${installed} 新`)
    }
    await downloadDesktopBucketPackage(release, binaryPath, {
      fetch: fetchImpl,
      ...(options.signal ? { signal: options.signal } : {}),
      onProgress: ({ transferred, total, percent }) => {
        options.assertWorkbenchCurrent?.()
        options.onProgress?.({ transferred, total, percent })
        options.assertWorkbenchCurrent?.()
      },
    })
    await verifyDownloadedFile(binaryPath, async () => {
      options.signal?.throwIfAborted()
      const verified = await verifyBinary('grok', binaryPath)
      if (verified.size !== release.bytes || verified.sha256Hex !== release.sha256) {
        throw new Error('Grok 二进制在签名校验期间发生变化')
      }
      options.signal?.throwIfAborted()
    })
    return {
      directory,
      binaryPath,
      version: release.version,
      sourceUrl: release.url,
      size: release.bytes,
      sha256Hex: release.sha256,
    }
  } catch (error) {
    options.signal?.throwIfAborted()
    bucket.onFallback?.(`grok-windows-${architecture}：${compactError(error)}`)
    return null
  }
}

/**
 * 问 xAI 的 stable 定这次下哪一版。两个 stable 地址都查不到时,点了名的版本(推荐版本、退回)照它直接下
 * (#1061 第 4 条,yoyo 2026-10-20 放宽):以前这里整个安装失败。少的只是「不超过 stable」这道上限,
 * 下回来的文件照旧核地址、大小、SHA-256 和 xAI 签名。没点名(装最新)没有版本可装,照旧报查询失败。
 */
async function resolveXaiDownloadVersion(
  options: DownloadLatestGrokOptions,
  fetchImpl: GrokVersionFetch,
): Promise<{ version: string; preferredStableUrl?: string }> {
  let stable: GrokStableVersionResult
  const lookup = observeGrokDownload(fetchImpl)
  try {
    stable = await fetchGrokStableVersion({ fetchImpl: lookup.request, signal: options.signal, assertCurrent: options.assertWorkbenchCurrent })
  } catch (error) {
    options.signal?.throwIfAborted()
    const named = resolveGrokNamedVersion(options.version)
    if (!named) throw new GrokDownloadFailedError(error instanceof Error ? error.message : String(error), lookup.issue)
    options.onStableUnavailable?.(`按指定的 ${named} 直接下载；${compactError(error)}`)
    return { version: named }
  }
  return { version: resolveGrokInstallVersion(options.version, stable.version), preferredStableUrl: stable.sourceUrl }
}

async function downloadFromXai(
  options: DownloadLatestGrokOptions,
  fetchImpl: GrokVersionFetch,
  architecture: NodeJS.Architecture,
  directory: string,
  binaryPath: string,
  verifyBinary: typeof verifyOfficialNativeCliFile,
): Promise<DownloadedGrokBinary> {
  options.signal?.throwIfAborted()
  const { version, preferredStableUrl } = await resolveXaiDownloadVersion(options, fetchImpl)
  const errors: string[] = []
  let issue: InstallDownloadIssue | undefined
  for (const url of buildGrokArtifactUrls(version, architecture, preferredStableUrl)) {
    // 取消之后不许再试下一条镜像:否则点了取消,下载只是换了个地址继续。
    options.signal?.throwIfAborted()
    const download = observeGrokDownload(fetchImpl)
    try {
      const downloaded = await downloadArtifact(
        url,
        binaryPath,
        download.request,
        options.onProgress ?? (() => undefined),
        options.signal,
        options.resumeOptions,
        options.assertWorkbenchCurrent,
      )
      await verifyDownloadedFile(binaryPath, async () => {
        options.signal?.throwIfAborted()
        const verified = await verifyBinary('grok', binaryPath)
        if (verified.size !== downloaded.size || verified.sha256Hex !== downloaded.sha256Hex) {
          throw new Error('Grok 二进制在签名校验期间发生变化')
        }
        options.signal?.throwIfAborted()
      })
      return {
        directory,
        binaryPath,
        version,
        sourceUrl: url,
        size: downloaded.size,
        sha256Hex: downloaded.sha256Hex,
      }
    } catch (error) {
      options.signal?.throwIfAborted()
      issue = download.issue ?? (error instanceof InstallDownloadError ? error.downloadIssue : undefined)
      errors.push(`${new URL(url).hostname}：${compactError(error)}`)
      // 两个地址发的是同一个文件：签名有效、签名者却对不上，换地址再下一遍 170 MB
      // 结果也一样，国内客户要白等十几分钟才看到这句（#1051）。
      if (error instanceof NativeCliPublisherMismatchError) break
    }
  }
  throw new GrokDownloadFailedError(`Grok 官方二进制下载或签名校验失败：${errors.join('；')}`, issue)
}

export async function downloadLatestGrokBinary(
  input: DownloadLatestGrokOptions = {},
): Promise<DownloadedGrokBinary> {
  if (process.platform !== 'win32' && input.architecture === undefined) {
    throw new Error('Grok CLI 一键安装目前仅支持 Windows')
  }
  const guard = createGrokWorkbenchGuard(input)
  // A refusal must abort the whole attempt, including the readers, redirects, Range retries
  // and the bucket signer. A transport error alone would let them try the next source.
  const options = guard ? { ...input, signal: guard.signal, assertWorkbenchCurrent: guard.assertCurrent } : input
  const fetchImpl = guard
    ? guardedWorkbenchFetch(input.fetchImpl ?? fetch, guard.signal, guard.beforeDownload, guard.assertCurrent)
    : input.fetchImpl ?? fetch
  const architecture = options.architecture ?? process.arch
  const verifyBinary: typeof verifyOfficialNativeCliFile = async (provider, filePath) => {
    if (guard) await guard.beforeDownload()
    guard?.assertCurrent()
    const verified = await (options.verifyBinary ?? verifyOfficialNativeCliFile)(provider, filePath)
    guard?.assertCurrent()
    return verified
  }
  if (guard) await guard.beforeDownload()
  options.signal?.throwIfAborted()
  guard?.assertCurrent()
  const directory = await (options.createTemporaryDirectory
    ? options.createTemporaryDirectory()
    : createTrustedTemporaryDirectory('grok-binary'))
  const binaryPath = path.join(directory, 'grok-download.exe')
  try {
    // 先从星芒存储桶下;没走通再去 xAI,只有去 xAI 那一路接加速线路。
    const bucket = await downloadFromBucket(options, fetchImpl, architecture, directory, binaryPath, verifyBinary)
    guard?.assertCurrent()
    if (bucket) return bucket
    // 启动临时加速线路本身可能出网，不能等到问 stable 才复核。
    if (guard) await guard.beforeDownload()
    options.signal?.throwIfAborted()
    guard?.assertCurrent()
    const binary = await (options.withVendorDownloadRoute ?? runDirectly)(
      () => downloadFromXai(options, fetchImpl, architecture, directory, binaryPath, verifyBinary),
    )
    guard?.assertCurrent()
    return binary
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

interface StagedManagedReplacement {
  destination: string
  pending: string
  backup: string
  hadExisting: boolean
  backedUp: boolean
  installed: boolean
  freshIdentity?: string
  validateInstalled: () => Promise<void>
}

// A fresh install can lose the race for a name after the manifest has been synced.
// Neither rollback nor crash recovery may delete the winning writer's file.
function grokFileIdentity(stats: fs.BigIntStats): string {
  return [stats.dev, stats.ino, stats.birthtimeNs, stats.size, stats.mtimeNs].join(':')
}

function assertFreshGrokFile(filePath: string, identity: string | undefined): void {
  const current = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
  if (!current || grokFileIdentity(current) !== identity) throw new Error(grokInstallChanged)
  assertPlainSingleLinkFile(filePath)
}

function recordGrokTransactionFile(transaction: GrokInstallTransaction, filePath: string): void {
  assertPlainSingleLinkFile(filePath)
  transaction.privateFiles.set(filePath, grokFileIdentity(fs.lstatSync(filePath, { bigint: true })))
}

async function removeEmptyGrokTransaction(directory: string): Promise<void> {
  // A journal-less directory can be left by a workbench rollback or a crash before
  // staging finished. Even a familiar pending name does not establish ownership.
  try {
    await fs.promises.rmdir(directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') throw error
  }
}

async function cleanupGrokTransaction(
  { directory, privateFiles }: GrokInstallTransaction,
  platform: NodeJS.Platform,
): Promise<void> {
  assertPlainDirectory(directory, platform)
  for (const [filePath, identity] of privateFiles) {
    const stats = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
    if (!stats || grokFileIdentity(stats) !== identity) continue
    assertPlainSingleLinkFile(filePath)
    if (grokFileIdentity(fs.lstatSync(filePath, { bigint: true })) === identity) fs.unlinkSync(filePath)
  }
  await removeEmptyGrokTransaction(directory)
}

function assertNoPendingGrokInstall(directory: string, platform: NodeJS.Platform): void {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })) return
  assertPlainDirectory(directory, platform)
  // A previous transaction could still be in use. Only a regular installation can recover it.
  if (fs.readdirSync(directory).some(name => name.startsWith(grokTransactionPrefix))) {
    throw new Error(`检测到未完成的 Grok CLI 安装，请等待安装结束后重新检测。若仍提示，请${uiPageNames().installGrokAlone}。`)
  }
}

function removeFreshGrokFile(destination: string, pending: string, identity: string): void {
  const stats = fs.lstatSync(destination, { bigint: true, throwIfNoEntry: false })
  if (!stats || grokFileIdentity(stats) !== identity) return
  if (stats.nlink === 2n) {
    // A crash between link and unlink can leave precisely our two names.
    const staged = fs.lstatSync(pending, { bigint: true, throwIfNoEntry: false })
    if (staged?.isFile() && grokFileIdentity(staged) === identity) fs.unlinkSync(pending)
  }
  assertPlainSingleLinkFile(destination)
  if (grokFileIdentity(fs.lstatSync(destination, { bigint: true })) === identity) fs.unlinkSync(destination)
}

function transactionFile(
  transactionDirectory: string,
  prefix: 'pending' | 'previous',
  destination: string,
): string {
  return path.join(transactionDirectory, `${prefix}-${path.basename(destination)}`)
}

function parseGrokTransactionManifest(input: string): GrokTransactionManifest {
  if (!input.trim() || Buffer.byteLength(input, 'utf8') > 16 * 1024) {
    throw new Error('Grok CLI 安装事务清单大小无效')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(input) as unknown
  } catch {
    throw new Error('Grok CLI 安装事务清单不是有效 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Grok CLI 安装事务清单结构无效')
  }
  const record = parsed as Record<string, unknown>
  if (record.schemaVersion !== 1 || !Array.isArray(record.targets)) {
    throw new Error('Grok CLI 安装事务清单版本无效')
  }
  const targets = record.targets.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const target = entry as Record<string, unknown>
    if (
      typeof target.fileName !== 'string'
      || !grokManagedFileNames.includes(target.fileName as typeof grokManagedFileNames[number])
      || typeof target.hadExisting !== 'boolean'
      || (target.freshIdentity !== undefined && (
        target.hadExisting || typeof target.freshIdentity !== 'string' || !/^\d+(?::\d+){4}$/.test(target.freshIdentity)
      ))
    ) return []
    return [{
      fileName: target.fileName as typeof grokManagedFileNames[number],
      hadExisting: target.hadExisting,
      ...(typeof target.freshIdentity === 'string' ? { freshIdentity: target.freshIdentity } : {}),
    }]
  })
  if (
    record.targets.length !== grokManagedFileNames.length
    || targets.length !== grokManagedFileNames.length
    || new Set(targets.map((target) => target.fileName)).size !== grokManagedFileNames.length
    // Never fall back to removing an unidentified workbench target by name.
    || (targets.some(target => target.freshIdentity) && !targets.every(target => target.freshIdentity))
  ) {
    throw new Error('Grok CLI 安装事务清单目标无效')
  }
  return { schemaVersion: 1, targets }
}

async function writeGrokTransactionManifest(
  transactionDirectory: string,
  replacements: StagedManagedReplacement[],
): Promise<void> {
  const manifestPath = path.join(transactionDirectory, grokTransactionManifestName)
  const targets = replacements.map((replacement) => ({
    fileName: path.basename(replacement.destination) as typeof grokManagedFileNames[number],
    hadExisting: replacement.hadExisting,
    freshIdentity: replacement.freshIdentity,
  }))
  const manifest = parseGrokTransactionManifest(JSON.stringify({ schemaVersion: 1, targets }))
  const handle = await fs.promises.open(manifestPath, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  assertPlainSingleLinkFile(manifestPath)
}

export async function recoverInterruptedGrokInstallation(
  installDirectory: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!fs.existsSync(installDirectory)) return false
  assertPlainDirectory(installDirectory, platform)
  const entries = await fs.promises.readdir(installDirectory, { withFileTypes: true })
  const recoverable: Array<GrokInstallTransaction & { manifest: GrokTransactionManifest }> = []
  for (const entry of entries) {
    if (!entry.name.startsWith(grokTransactionPrefix)) continue
    const transactionDirectory = path.join(installDirectory, entry.name)
    assertPlainDirectory(transactionDirectory, platform)
    const manifestPath = path.join(transactionDirectory, grokTransactionManifestName)
    if (!fs.lstatSync(manifestPath, { throwIfNoEntry: false })) {
      await removeEmptyGrokTransaction(transactionDirectory)
      continue
    }
    const transaction = { directory: transactionDirectory, privateFiles: new Map<string, string>() }
    recordGrokTransactionFile(transaction, manifestPath)
    recoverable.push({
      ...transaction,
      manifest: parseGrokTransactionManifest(await readBoundedUtf8File(
        manifestPath,
        16 * 1024,
        'Grok CLI 安装事务清单',
      )),
    })
  }
  if (recoverable.length > 1) {
    throw new Error('检测到多个未完成的 Grok CLI 安装事务，无法安全判断应恢复的版本')
  }
  const interrupted = recoverable[0]
  if (!interrupted) return false

  const manifestPath = path.join(interrupted.directory, grokTransactionManifestName)
  assertFreshGrokFile(manifestPath, interrupted.privateFiles.get(manifestPath))
  for (const target of [...interrupted.manifest.targets].reverse()) {
    const destination = path.join(installDirectory, target.fileName)
    const previous = transactionFile(interrupted.directory, 'previous', destination)
    if (target.hadExisting) {
      if (fs.existsSync(previous)) {
        assertPlainSingleLinkFile(previous)
        if (fs.existsSync(destination)) {
          assertPlainSingleLinkFile(destination)
          await fs.promises.rm(destination, { force: false })
        }
        await fs.promises.rename(previous, destination)
      } else {
        if (!fs.existsSync(destination)) {
          throw new Error(`Grok CLI 安装恢复失败：旧的 ${target.fileName} 已丢失`)
        }
        assertPlainSingleLinkFile(destination)
      }
    } else if (target.freshIdentity) {
      const pending = transactionFile(interrupted.directory, 'pending', destination)
      interrupted.privateFiles.set(pending, target.freshIdentity)
      removeFreshGrokFile(destination, pending, target.freshIdentity)
    } else if (fs.existsSync(destination)) {
      assertPlainSingleLinkFile(destination)
      await fs.promises.rm(destination, { force: false })
    }
  }
  await cleanupGrokTransaction(interrupted, platform)
  return true
}

async function syncFile(filePath: string): Promise<void> {
  const handle = await fs.promises.open(filePath, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function validateManagedExecutable(
  filePath: string,
  expectedHash: string,
  verifyBinary: typeof verifyOfficialNativeCliFile,
): Promise<void> {
  assertPlainSingleLinkFile(filePath)
  const verification = await verifyBinary('grok', filePath)
  if (verification.sha256Hex !== expectedHash) {
    throw new Error('Grok CLI 托管副本 SHA-256 校验失败')
  }
}

async function stageManagedExecutable(
  source: string,
  destination: string,
  expectedHash: string,
  verifyBinary: typeof verifyOfficialNativeCliFile,
  transaction: GrokInstallTransaction,
): Promise<StagedManagedReplacement> {
  const pending = transactionFile(transaction.directory, 'pending', destination)
  const backup = transactionFile(transaction.directory, 'previous', destination)
  await fs.promises.copyFile(source, pending, fs.constants.COPYFILE_EXCL)
  recordGrokTransactionFile(transaction, pending)
  transaction.guard?.assertCurrent()
  await syncFile(pending)
  transaction.guard?.assertCurrent()
  await validateManagedExecutable(pending, expectedHash, verifyBinary)
  return {
    destination,
    pending,
    backup,
    hadExisting: false,
    backedUp: false,
    installed: false,
    validateInstalled: () => validateManagedExecutable(destination, expectedHash, verifyBinary),
  }
}

async function stageManagedMetadata(
  destination: string,
  content: string,
  transaction: GrokInstallTransaction,
): Promise<StagedManagedReplacement> {
  const pending = transactionFile(transaction.directory, 'pending', destination)
  const backup = transactionFile(transaction.directory, 'previous', destination)
  const handle = await fs.promises.open(pending, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  recordGrokTransactionFile(transaction, pending)
  return {
    destination,
    pending,
    backup,
    hadExisting: false,
    backedUp: false,
    installed: false,
    validateInstalled: async () => {
      assertPlainSingleLinkFile(destination)
      if (await fs.promises.readFile(destination, 'utf8') !== content) {
        throw new Error('Grok CLI 版本元数据安装后校验失败')
      }
    },
  }
}

async function commitManagedReplacements(
  replacements: StagedManagedReplacement[],
  transaction: GrokInstallTransaction,
  operations: GrokFileOperations,
  verifyInstalled: (registerRollback?: RegisterGrokRollback) => Promise<void>,
  onCommitted?: () => void,
): Promise<void> {
  const { directory: transactionDirectory, guard, privateFiles } = transaction
  const rollbacks: Array<() => Promise<void>> = []
  try {
    // Validate every existing target before moving any file. The directory ACL
    // is already protected, so all three targets form one application-level
    // transaction from this point onward.
    for (const replacement of replacements) {
      replacement.hadExisting = fs.existsSync(replacement.destination)
      if (guard) {
        if (replacement.hadExisting) throw new Error(grokInstallChanged)
        replacement.freshIdentity = privateFiles.get(replacement.pending)
      }
      assertFreshGrokFile(replacement.pending, privateFiles.get(replacement.pending))
      if (replacement.hadExisting) assertPlainSingleLinkFile(replacement.destination)
    }
    await writeGrokTransactionManifest(transactionDirectory, replacements)
    const manifest = path.join(transactionDirectory, grokTransactionManifestName)
    recordGrokTransactionFile(transaction, manifest)
    if (guard) await guard.beforeDownload()
    for (const replacement of replacements) {
      if (!replacement.hadExisting) continue
      if (fs.lstatSync(replacement.backup, { throwIfNoEntry: false })) throw new Error(grokInstallChanged)
      const identity = grokFileIdentity(fs.lstatSync(replacement.destination, { bigint: true }))
      await operations.rename(replacement.destination, replacement.backup)
      replacement.backedUp = true
      privateFiles.set(replacement.backup, identity)
    }
    for (const replacement of replacements) {
      assertFreshGrokFile(replacement.pending, privateFiles.get(replacement.pending))
      if (guard) {
        // rename replaces an existing file even if it appeared after the last check.
        // Publish staged bytes exclusively, removing the temporary name before use.
        guard.assertCurrent()
        try {
          fs.linkSync(replacement.pending, replacement.destination)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(grokInstallChanged)
          throw new Error('无法安全放入 Grok CLI，请检查安装位置。', { cause: error })
        }
        replacement.installed = true
        fs.unlinkSync(replacement.pending)
      } else {
        await operations.rename(replacement.pending, replacement.destination)
        replacement.installed = true
      }
      // After publication even a new link to the same inode at this name is someone else's.
      privateFiles.delete(replacement.pending)
    }
    for (const replacement of replacements) {
      guard?.assertCurrent()
      await replacement.validateInstalled()
    }
    // 装好的这份认不出来、版本对不上，跟写坏了一样退回原来那三个文件，不留一个跑不起来的新版。
    guard?.assertCurrent()
    await verifyInstalled(guard ? rollback => { rollbacks.push(rollback) } : undefined)
    // A failed cleanup must not make a completed install look interrupted. Nothing may
    // yield between the last workbench ownership check, retiring the journal and notification.
    for (const file of replacements) {
      if (guard) assertFreshGrokFile(file.destination, file.freshIdentity)
      else assertPlainSingleLinkFile(file.destination)
    }
    assertFreshGrokFile(manifest, privateFiles.get(manifest))
    guard?.assertCurrent()
    fs.unlinkSync(manifest)
    privateFiles.delete(manifest)
  } catch (error) {
    const rollbackErrors: string[] = []
    let terminalRollbackFailed = false
    for (const rollback of rollbacks.reverse()) {
      try { await rollback() } catch { terminalRollbackFailed = true }
    }
    for (const replacement of [...replacements].reverse()) {
      if (replacement.installed && fs.existsSync(replacement.destination)) {
        try {
          if (replacement.freshIdentity) {
            removeFreshGrokFile(replacement.destination, replacement.pending, replacement.freshIdentity)
          } else {
            await operations.rm(replacement.destination, { force: true })
          }
        } catch (rollbackError) {
          rollbackErrors.push(`删除 ${path.basename(replacement.destination)} 失败：${String(rollbackError)}`)
        }
      }
      if (replacement.backedUp && fs.existsSync(replacement.backup)) {
        try {
          await operations.rename(replacement.backup, replacement.destination)
        } catch (rollbackError) {
          rollbackErrors.push(`恢复 ${path.basename(replacement.destination)} 失败：${String(rollbackError)}`)
        }
      }
    }
    if (rollbackErrors.length > 0) {
      if (terminalRollbackFailed) rollbackErrors.push('恢复终端入口失败')
      throw new GrokRollbackError(
        `Grok CLI 安装失败且旧版本回滚不完整：${rollbackErrors.join('；')}`,
        { cause: error },
      )
    }
    if (terminalRollbackFailed) throw new Error('Grok CLI 安装失败，本次添加的终端入口未能恢复。', { cause: error })
    throw error
  }
  if (guard) onCommitted?.()
}

export async function installDownloadedGrokBinary(
  download: DownloadedGrokBinary,
  options: InstallDownloadedGrokOptions = {},
): Promise<InstalledGrokBinary> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') throw new Error('Grok CLI 一键安装目前仅支持 Windows')
  if (!parseGrokStableVersion(download.version)) throw new Error('Grok 安装版本号格式无效')
  const guard = createGrokWorkbenchGuard(options)
  if (guard) await guard.beforeDownload()
  options.signal?.throwIfAborted()
  guard?.assertCurrent()
  assertPlainSingleLinkFile(download.binaryPath)
  const sourceHash = await sha256File(download.binaryPath)
  guard?.assertCurrent()
  if (sourceHash !== download.sha256Hex) throw new Error('Grok 下载文件在安装前发生变化')
  const verifyBinary = options.verifyBinary ?? verifyOfficialNativeCliFile
  const sourceVerification = await verifyBinary('grok', download.binaryPath)
  if (sourceVerification.sha256Hex !== download.sha256Hex || sourceVerification.size !== download.size) {
    throw new Error('Grok 下载文件在安装前签名或校验和不一致')
  }

  const env = options.env ?? process.env
  const installDirectory = options.managedRoot ?? managedNativeProviderRoot('grok', env, platform)
  const protectInstallDirectory = options.protectInstallDirectory ?? true
  if (guard) {
    guard.assertCurrent()
    assertNoPendingGrokInstall(installDirectory, platform)
  }
  if (protectInstallDirectory) {
    const roots = options.managedRoot
      ? [installDirectory]
      : [
          managedProductRoot(env, platform),
          managedCliRoot(env, platform),
          managedNativeRoot(env, platform),
          installDirectory,
        ]
    for (const root of roots) {
      if (guard) await guard.beforeDownload()
      guard?.assertCurrent()
      await ensureTrustedDirectory(root, {
        platform,
        env,
        applyWindowsAcl: options.applyWindowsAcl,
      })
    }
  } else {
    if (!options.managedRoot) throw new Error('普通用户 Grok 安装必须指定用户级目录')
    if (guard) await guard.beforeDownload()
    guard?.assertCurrent()
    await fs.promises.mkdir(installDirectory, { recursive: true, mode: 0o700 })
    assertPlainDirectory(installDirectory, platform)
  }
  if (guard) {
    guard.assertCurrent()
    assertNoPendingGrokInstall(installDirectory, platform)
  } else {
    await recoverInterruptedGrokInstallation(installDirectory, platform)
  }

  const transactionDirectory = path.join(installDirectory, `${grokTransactionPrefix}${randomUUID()}`)
  await fs.promises.mkdir(transactionDirectory, { recursive: false, mode: 0o700 })
  assertPlainDirectory(transactionDirectory, platform)

  const executablePath = path.join(installDirectory, 'grok.exe')
  const agentPath = path.join(installDirectory, 'agent.exe')
  const metadataPath = path.join(installDirectory, 'version.json')
  const content = `${JSON.stringify({
    version: download.version,
    stable_version: download.version,
    checked_at: new Date().toISOString(),
  }, null, 2)}\n`

  const transaction: GrokInstallTransaction = { directory: transactionDirectory, privateFiles: new Map(), guard }
  const replacements: StagedManagedReplacement[] = []
  let preserveTransaction = false
  try {
    guard?.assertCurrent()
    replacements.push(await stageManagedExecutable(
      download.binaryPath,
      agentPath,
      download.sha256Hex,
      verifyBinary,
      transaction,
    ))
    guard?.assertCurrent()
    replacements.push(await stageManagedExecutable(
      download.binaryPath,
      executablePath,
      download.sha256Hex,
      verifyBinary,
      transaction,
    ))
    guard?.assertCurrent()
    replacements.push(await stageManagedMetadata(metadataPath, content, transaction))
    guard?.assertCurrent()
    await commitManagedReplacements(
      replacements,
      transaction,
      options.fileOperations ?? fs.promises,
      async (registerRollback) => {
        const installed = { version: download.version, executablePath, agentPath, installDirectory }
        if (registerRollback) await options.verifyInstalled?.(installed, registerRollback)
        else await options.verifyInstalled?.(installed)
      },
      options.onCommitted,
    )
  } catch (error) {
    preserveTransaction = error instanceof GrokRollbackError && error.preserveTransaction
    throw error
  } finally {
    if (!preserveTransaction) {
      await cleanupGrokTransaction(transaction, platform).catch(() => undefined)
    }
  }

  return { version: download.version, executablePath, agentPath, installDirectory }
}

export async function cleanupDownloadedGrokBinary(download: DownloadedGrokBinary): Promise<void> {
  await fs.promises.rm(download.directory, { recursive: true, force: true }).catch(() => undefined)
}
