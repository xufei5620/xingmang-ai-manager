import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  runCommand,
  trustedCommandEnvironment,
  type CommandResult,
  type RunCommandOptions,
} from './command-runner'
import { verifyWorkbenchRuntimeInstaller, type NodeRuntimeNetworkRegion, type NodeRuntimeProcessPlan } from './node-runtime'
import { createTrustedTemporaryDirectory } from './trusted-temp'
import { createDownloadDeadline, downloadWithResume } from './download-retry'
import { fetchWithRedirectAllowlist } from './redirect-allowlist-fetch'
import { resolveWindowsMachinePaths, type WindowsMachinePaths } from './windows-machine-paths'

/**
 * Git for Windows 由本软件代装（yoyo 2026-09-24：缺 Git 时让客户自己去官网找安装包，
 * 小白卡在这一步）。和 Node.js / Python 不同，这里**钉死一个版本和它的 SHA-256**：
 *
 * - Git for Windows 没有像 nodejs.org 的 SHASUMS256.txt 那样能从镜像旁边一起拿到的校验
 *   清单，官方摘要只写在 GitHub 发布说明里；从镜像取摘要等于让镜像自己给自己作证。
 *   摘要写在代码里，镜像给的文件只要差一个字节就装不上。
 * - 安装器是 Inno Setup，`PrivilegesRequired=none`：普通权限运行时按当前用户安装、
 *   只改当前用户的 PATH，不弹管理员授权（build-extra/installer/install.iss）。
 *
 * 升级版本：改下面三个常量，摘要从 Git for Windows 发布页的「SHA-256 checksums」表抄。
 */
export const gitForWindowsVersion = '2.55.0.5'
export const gitForWindowsTag = 'v2.55.0.windows.5'
const gitForWindowsSha256: Record<GitRuntimeArchitecture, string> = {
  x64: 'd065a4e23c3d9a6b5073d609b5be0830227ec3ca053c083ba385061ddfaf94c6',
  arm64: 'c955de342b1465bc637f0e71fddf4e28e8d0b829668ec1866ab32a839303e8e3',
}

export type GitRuntimeArchitecture = 'x64' | 'arm64'
export type GitRuntimeSource = 'npmmirror' | 'official'
export type GitRuntimeInstallPhase =
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'complete'
  | 'error'

export interface GitRuntimeInstallProgress {
  phase: GitRuntimeInstallPhase
  source: GitRuntimeSource | null
  message: string
  percent: number | null
  transferredBytes?: number
  totalBytes?: number | null
}

export interface GitRuntimeInstallResult {
  /**
   * 只有 macOS 那一路会是 false：Git 交给苹果自己的安装窗口装（macos-git-install.ts），
   * 客户在窗口里点了取消（'cancelled'），或者等了很久还没装完（'pending'）。
   */
  installed: boolean
  action: 'installed' | 'unchanged' | 'cancelled' | 'pending'
  source: GitRuntimeSource | null
  version: string | null
  architecture: GitRuntimeArchitecture
  pathRefreshRequired: boolean
  /** 给首页那一句话；只有 installed 为 false 时带。 */
  message?: string
}

export interface GitRuntimeDownloadSource {
  id: GitRuntimeSource
  label: string
  url: string
}

export interface GitRuntimeInstallerDependencies {
  fetch: typeof globalThis.fetch
  /** 测试接缝：下载断了以后等多久再在同一条线路上接着下，缺省按真实时间等。 */
  waitBeforeResume?(milliseconds: number, signal?: AbortSignal): Promise<void>
  /** 测试接缝：真实摘要属于真实安装包，合成的下载内容永远对不上。 */
  expectedSha256(architecture: GitRuntimeArchitecture): string
  runProcess(plan: NodeRuntimeProcessPlan, signal?: AbortSignal): Promise<CommandResult>
  createTemporaryDirectory(): Promise<string>
  removeTemporaryDirectory(directory: string): Promise<void>
}

export interface InstallGitRuntimeOptions {
  networkRegion: NodeRuntimeNetworkRegion
  architecture?: NodeJS.Architecture
  signal?: AbortSignal
  onProgress?: (progress: GitRuntimeInstallProgress) => void
  temporaryDirectoryMode?: 'trusted-only' | 'same-user'
  /** 决定当前用户程序目录的环境变量；缺省 process.env，测试用它模拟 Windows。 */
  environment?: NodeJS.ProcessEnv
  dependencies?: Partial<GitRuntimeInstallerDependencies>
  /** 工作台只获准补装缺失的 Git。换源、重定向和断点续传也要重新确认权限。 */
  beforeDownload?: () => Promise<void>
  /** 核完安装包后复查权限和安装状态，执行前还要同步确认窗口和账号仍有效。 */
  beforeNewInstall?: () => Promise<void>
  assertCurrent?: () => void
  /**
   * 安装程序退出 0 之后回查一遍 Git 是否真能找到。返回 null 表示没找到；缺省时不回查，
   * 按安装程序的退出码算数（只给测试和旧调用方用）。
   */
  verifyInstalled?: () => Promise<{ version: string | null } | null>
}

/**
 * 安装程序说装完了、回查却找不到 Git 时给客户看的话。多半是安全软件或公司电脑的管理
 * 规定把安装拦了一半（#549），换下载地址重下也是同样结果，所以不再换源，直接说原因。
 */
export const gitRuntimeMissingAfterInstallMessage =
  'Git 安装失败：安装程序已运行完毕，但本机仍未找到 Git，可能已被安全软件或公司电脑的管理策略拦截。请重启电脑后再次点击「安装 Git」；如仍失败，请联系客服'

const installerTimeoutMs = 15 * 60_000
const minimumInstallerBytes = 20 * 1024 * 1024
const maximumInstallerBytes = 200 * 1024 * 1024
const maximumRedirects = 5

// The caller's refusal is final. It must not become a network retry, a mirror
// fallback, or part of a download error sent to the renderer.
class GitInstallStopped extends Error {}

function report(options: InstallGitRuntimeOptions, progress: GitRuntimeInstallProgress): void {
  options.onProgress?.(progress)
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('操作已取消')
}

function errorText(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim()
  if (typeof reason === 'string' && reason.trim()) return reason.trim()
  return '未知错误'
}

function failLocalInstall(options: InstallGitRuntimeOptions, source: GitRuntimeSource | null, reason: string): never {
  const message = 'Git 安装失败，' + reason
  report(options, { phase: 'error', source, message, percent: null })
  throw new Error(message)
}

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined
}

function localFileFailure(error: unknown): string | null {
  // A network error can also carry a path or EACCES. Only file operations
  // from downloadWithResume should stop the source loop.
  const syscall = error && typeof error === 'object' && 'syscall' in error ? error.syscall : undefined
  const fileOperation = typeof syscall === 'string' && /^(open|write|fsync|fstat|lstat|close|mkdir)$/.test(syscall)
  if (syscall && !fileOperation) return null
  const code = errorCode(error)
  if (code === 'ENOSPC' || code === 'EDQUOT') return '磁盘空间不足，请清理后重试。'
  if (code === 'EACCES' || code === 'EPERM') {
    return '本机拒绝访问临时文件夹，无法保存 Git 安装包。请检查文件夹权限和安全软件的拦截记录后重试。'
  }
  if (code === 'EBUSY' || code === 'ETXTBSY') return 'Git 安装包文件被占用，请关闭正在使用它的程序后重试。'
  if (code === 'EROFS' || code === 'EIO' || fileOperation || errorText(error) === '安装包写入磁盘失败') {
    return '本机无法写入 Git 安装包，请检查临时文件夹是否可写后重试。'
  }
  return null
}

export function normalizeGitRuntimeArchitecture(architecture: NodeJS.Architecture): GitRuntimeArchitecture {
  if (architecture === 'x64' || architecture === 'arm64') return architecture
  throw new Error(`本机处理器（${architecture}）暂不支持自动安装 Git`)
}

export function gitForWindowsInstallerFileName(architecture: GitRuntimeArchitecture): string {
  return `Git-${gitForWindowsVersion}-${architecture === 'arm64' ? 'arm64' : '64-bit'}.exe`
}

export function gitForWindowsExpectedSha256(architecture: GitRuntimeArchitecture): string {
  return gitForWindowsSha256[architecture]
}

/**
 * 与 nodeRuntimeDownloadSources 同一条规则：地区探测失败多半就是在连不上官方的网络里，
 * 所以只有明确在境外才先走官方。两路都会试，猜错只影响先后。
 */
export function gitRuntimeDownloadSources(
  region: NodeRuntimeNetworkRegion,
  architecture: GitRuntimeArchitecture,
): [GitRuntimeDownloadSource, GitRuntimeDownloadSource] {
  const fileName = gitForWindowsInstallerFileName(architecture)
  const mirror: GitRuntimeDownloadSource = {
    id: 'npmmirror',
    label: '国内镜像',
    url: `https://npmmirror.com/mirrors/git-for-windows/${gitForWindowsTag}/${fileName}`,
  }
  const official: GitRuntimeDownloadSource = {
    id: 'official',
    label: 'Git 官方源',
    url: `https://github.com/git-for-windows/git/releases/download/${gitForWindowsTag}/${fileName}`,
  }
  return region === 'outside-mainland-china' ? [official, mirror] : [mirror, official]
}

/**
 * The pinned SHA-256 is what authenticates the installer, so this is defence in
 * depth: it keeps the request (and the proxy it goes through) on the two hosts
 * that serve Git for Windows. npmmirror answers from its fixed CDN mapping;
 * GitHub answers with a signed, query-bearing URL on its release-asset hosts.
 */
export function validateGitRuntimeDownloadUrl(value: string): URL {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('Git 安装包下载地址无效')
  }
  if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password || parsed.hash) {
    throw new Error('Git 安装包下载跳转到了未经批准的地址')
  }
  const host = parsed.hostname.toLowerCase()
  const pathname = parsed.pathname
  if (pathname.includes('\\') || /(?:^|\/)\.\.?($|\/)/.test(pathname)) {
    throw new Error('Git 安装包下载跳转到了未经批准的地址')
  }
  const mirrorPath = (host === 'npmmirror.com' && pathname.startsWith('/mirrors/git-for-windows/'))
    || (host === 'cdn.npmmirror.com' && pathname.startsWith('/binaries/git-for-windows/'))
    || (host === 'registry.npmmirror.com' && pathname.startsWith('/-/binary/git-for-windows/'))
  const officialPath = host === 'github.com' && pathname.startsWith('/git-for-windows/git/releases/download/')
  const releaseAsset = host === 'objects.githubusercontent.com' || host === 'release-assets.githubusercontent.com'
  if ((mirrorPath || officialPath) && !parsed.search) return parsed
  if (releaseAsset) return parsed
  throw new Error('Git 安装包下载跳转到了未经批准的地址')
}

async function fetchTrustedGitResource(
  url: string,
  init: RequestInit,
  fetchImplementation: typeof globalThis.fetch,
): Promise<Response> {
  return fetchWithRedirectAllowlist(url, init, fetchImplementation, {
    label: 'Git 安装包下载',
    maximumRedirects,
    validate: validateGitRuntimeDownloadUrl,
    // 这几句会拼进「Git 没装上。国内镜像：…」给客户看，沿用换共用函数之前的说法。
    messages: {
      loop: 'Git 安装包下载发生了循环跳转',
      bypass: 'Git 安装包下载跳转到了未经批准的地址',
      tooMany: 'Git 安装包下载跳转次数过多',
      missingLocation: 'Git 安装包下载跳转缺少目标地址',
    },
  })
}

async function downloadInstaller(
  source: GitRuntimeDownloadSource,
  targetPath: string,
  options: InstallGitRuntimeOptions,
  dependencies: GitRuntimeInstallerDependencies,
): Promise<{ sha256: string; size: number }> {
  const controller = new AbortController()
  const abort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', abort, { once: true })
  // 深查 D-1：以前从开始就掐着 10 分钟，慢网续多少次都白搭。改成和 Node.js 一样 3 分钟没进展才停、
  // 30 分钟兜底；到点的那句还是「下载超时」，会拼进「Git 没装上。…」给客户看。
  const deadline = createDownloadDeadline('下载超时', (reason) => controller.abort(reason))
  const beforeDownload = options.beforeDownload
  const fetch: typeof globalThis.fetch = beforeDownload ? async (input, init) => {
    try {
      await beforeDownload()
      options.assertCurrent?.()
    } catch (cause) {
      const stopped = new GitInstallStopped('无法继续下载 Git', { cause })
      controller.abort(stopped)
      throw stopped
    }
    init?.signal?.throwIfAborted()
    return dependencies.fetch(input, init)
  } : dependencies.fetch
  const percentOf = (size: number, total: number | null) => total ? Math.min(99, (size / total) * 100) : null
  try {
    throwIfAborted(options.signal)
    const download = await downloadWithResume({
      targetPath,
      maximumBytes: maximumInstallerBytes,
      oversizeMessage: '安装包超过 200 MB 安全限制',
      signal: controller.signal,
      ...(dependencies.waitBeforeResume ? { wait: dependencies.waitBeforeResume } : {}),
      request: (headers, signal) => fetchTrustedGitResource(source.url, {
        method: 'GET',
        signal,
        headers: { Accept: 'application/octet-stream', ...headers },
      }, fetch),
      acceptResponse: (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        if (!response.body) throw new Error('服务器没有返回安装包内容')
        const declaredHeader = response.headers.get('content-length')
        const declared = declaredHeader === null ? null : Number(declaredHeader)
        if (declared !== null && (!Number.isSafeInteger(declared) || declared < minimumInstallerBytes)) {
          throw new Error('服务器返回的安装包大小无效')
        }
        if (declared !== null && declared > maximumInstallerBytes) throw new Error('安装包超过 200 MB 安全限制')
        return declared
      },
      onProgress: (size, total) => {
        deadline.progressed(size)
        report(options, {
          phase: 'downloading',
          source: source.id,
          message: `正在从${source.label}下载 Git`,
          percent: percentOf(size, total),
          transferredBytes: size,
          totalBytes: total,
        })
      },
      onResume: (size, total) => report(options, {
        phase: 'downloading',
        source: source.id,
        message: `网络曾短暂中断，正在从${source.label}继续下载 Git`,
        percent: percentOf(size, total),
        transferredBytes: size,
        totalBytes: total,
      }),
    })
    if (download.size < minimumInstallerBytes) throw new Error('下载的安装包内容过小')
    if (download.total !== null && download.size !== download.total) throw new Error('安装包下载不完整')
    return { sha256: download.sha256.toString('hex'), size: download.size }
  } finally {
    deadline.stop()
    options.signal?.removeEventListener('abort', abort)
  }
}

async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

/** Git for Windows 在非管理员安装时的默认落点（Inno Setup 的 {userpf}\Git）。 */
export function gitForWindowsUserInstallDirectory(env: NodeJS.ProcessEnv = process.env): string | null {
  const localAppData = env.LOCALAPPDATA?.trim()
  return localAppData ? path.win32.join(localAppData, 'Programs', 'Git') : null
}

/**
 * Inno Setup 的静默参数。同用户模式下把目录钉在当前用户的程序目录：安装器在静默模式
 * 下不会走「默认目录写不进去就改用户目录」那段界面逻辑，不给 /DIR 会去试 Program Files。
 *
 * 以管理员身份运行（trusted-only）时**不**给 /DIR：那时安装器改的是系统 PATH，
 * 让系统 PATH 指向普通用户可写的目录，等于把之后每个管理员进程找到的 git 交给
 * 普通用户决定。留给安装器默认的 Program Files。
 */
export function buildGitRuntimeInstallPlan(
  installerPath: string,
  trustedOnly = true,
  env: NodeJS.ProcessEnv = process.env,
  machinePaths?: WindowsMachinePaths,
): NodeRuntimeProcessPlan {
  if (!path.win32.isAbsolute(installerPath) || installerPath.includes('\0')) {
    throw new Error('Git 安装包路径无效')
  }
  const argv = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/NOCANCEL', '/SP-']
  if (!trustedOnly) {
    const directory = gitForWindowsUserInstallDirectory(env)
    if (!directory) throw new Error('未找到当前用户的程序目录，无法安装 Git')
    argv.push(`/DIR=${directory}`)
  }
  const roots = machinePaths ?? (process.platform === 'win32' ? resolveWindowsMachinePaths() : undefined)
  return {
    executable: installerPath,
    argv,
    timeoutMs: installerTimeoutMs,
    timeoutExcludesSleep: true,
    acceptedExitCodes: [0],
    env: trustedCommandEnvironment(env, roots, roots ? 'win32' : process.platform),
    trustedPaths: [installerPath],
    ...(!trustedOnly ? { trustedOnly: false } : {}),
  }
}

async function defaultRunProcess(plan: NodeRuntimeProcessPlan, signal?: AbortSignal): Promise<CommandResult> {
  const options: RunCommandOptions = {
    timeoutMs: plan.timeoutMs,
    timeoutExcludesSleep: plan.timeoutExcludesSleep,
    acceptedExitCodes: plan.acceptedExitCodes,
    maxOutputBytes: 2 * 1024 * 1024,
    windowsHide: true,
    signal,
    env: plan.env,
    trustedOnly: plan.trustedOnly ?? true,
    trustedPaths: plan.trustedPaths,
  }
  return runCommand({ executable: plan.executable, argv: [...plan.argv] }, options)
}

const defaultDependencies: GitRuntimeInstallerDependencies = {
  fetch: globalThis.fetch,
  expectedSha256: gitForWindowsExpectedSha256,
  runProcess: defaultRunProcess,
  createTemporaryDirectory: () => createTrustedTemporaryDirectory('git-runtime'),
  removeTemporaryDirectory: (directory) => fs.promises.rm(directory, { recursive: true, force: true }),
}

interface DownloadedGitInstaller {
  installerPath: string
  sha256: string
  size: number
}

async function downloadFromSource(
  source: GitRuntimeDownloadSource,
  architecture: GitRuntimeArchitecture,
  temporaryDirectory: string,
  options: InstallGitRuntimeOptions,
  dependencies: GitRuntimeInstallerDependencies,
): Promise<DownloadedGitInstaller> {
  const expectedSha256 = dependencies.expectedSha256(architecture)
  // 前一个源失败可能留下半截文件，各源分开放。
  const installerPath = path.join(temporaryDirectory, `${source.id}-${gitForWindowsInstallerFileName(architecture)}`)
  report(options, {
    phase: 'downloading',
    source: source.id,
    message: `正在从${source.label}下载 Git`,
    percent: 0,
  })
  const download = await downloadInstaller(source, installerPath, options, dependencies)
  report(options, { phase: 'verifying', source: source.id, message: '正在校验安装包完整性', percent: null })
  if (download.sha256 !== expectedSha256) throw new Error('安装包与官方发布版本不一致')
  return { installerPath, ...download }
}

// Both sources must serve the same pinned bytes. After this point another
// download cannot fix a local failure and could start the installer twice.
async function runGitInstaller(
  source: GitRuntimeSource,
  download: DownloadedGitInstaller,
  options: InstallGitRuntimeOptions,
  dependencies: GitRuntimeInstallerDependencies,
): Promise<void> {
  const { installerPath } = download
  const trustedOnly = options.temporaryDirectoryMode !== 'same-user'
  const plan = buildGitRuntimeInstallPlan(installerPath, trustedOnly, options.environment ?? process.env)
  let assertUnchanged: (() => void) | undefined
  try {
    if (options.beforeNewInstall) {
      assertUnchanged = await verifyWorkbenchRuntimeInstaller(installerPath, download, 'Git 安装包')
    } else {
      const stat = await fs.promises.stat(installerPath)
      if (!stat.isFile() || stat.size !== download.size || await hashFileSha256(installerPath) !== download.sha256) {
        throw new Error('安装包在校验后被修改')
      }
    }
  } catch {
    throwIfAborted(options.signal)
    failLocalInstall(options, source, '本机无法读取 Git 安装包或安装包在校验后被修改。请检查安全软件的拦截记录后重试。')
  }
  report(options, { phase: 'installing', source, message: '正在安装 Git', percent: null })
  if (options.beforeNewInstall) await options.beforeNewInstall()
  assertUnchanged?.()
  options.assertCurrent?.()
  throwIfAborted(options.signal)
  try {
    await dependencies.runProcess(plan, options.signal)
  } catch (error) {
    throwIfAborted(options.signal)
    const code = errorCode(error)
    if (code === 'SPAWN_FAILED' || code === 'UNSAFE_COMMAND' || code === 'EPERM' || code === 'EACCES') {
      failLocalInstall(options, source, '本机无法启动 Git 安装程序。请检查安全软件的拦截记录，或联系电脑管理员。')
    }
    failLocalInstall(options, source, localFileFailure(error) ?? 'Git 安装程序未能完成安装。请检查安装目录权限和安全软件的拦截记录后重试。')
  }
}

/**
 * Windows 上自动装 Git for Windows：国内镜像与官方两路按地区排先后，下载后对照
 * 钉在代码里的 SHA-256，普通权限下装到当前用户目录，不弹管理员授权。
 */
export async function installGitRuntime(options: InstallGitRuntimeOptions): Promise<GitRuntimeInstallResult> {
  if (process.platform !== 'win32') throw new Error('Git 自动安装当前仅支持 Windows')
  const architecture = normalizeGitRuntimeArchitecture(options.architecture ?? process.arch)
  const dependencies: GitRuntimeInstallerDependencies = {
    ...defaultDependencies,
    ...(options.temporaryDirectoryMode === 'same-user'
      ? { createTemporaryDirectory: () => fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-git-runtime-')) }
      : {}),
    ...options.dependencies,
  }
  return installGitRuntimeWith(architecture, options, dependencies)
}

async function verifyInstalledGit(
  source: GitRuntimeSource,
  architecture: GitRuntimeArchitecture,
  options: InstallGitRuntimeOptions,
): Promise<GitRuntimeInstallResult> {
  let version: string | null = gitForWindowsVersion
  if (options.verifyInstalled) {
    report(options, { phase: 'verifying', source, message: '正在确认 Git 是否可用', percent: null })
    let found: { version: string | null } | null
    try {
      found = await options.verifyInstalled()
    } catch {
      found = null
    }
    if (!found) {
      report(options, { phase: 'error', source, message: gitRuntimeMissingAfterInstallMessage, percent: null })
      throw new Error(gitRuntimeMissingAfterInstallMessage)
    }
    version = found.version ?? gitForWindowsVersion
  }
  report(options, { phase: 'complete', source, message: 'Git 安装完成', percent: 100 })
  return {
    installed: true,
    action: 'installed',
    source,
    version,
    architecture,
    pathRefreshRequired: true,
  }
}

/** 与平台无关的主体，测试直接调它，不必伪装成 Windows。 */
export async function installGitRuntimeWith(
  architecture: GitRuntimeArchitecture,
  options: InstallGitRuntimeOptions,
  dependencies: GitRuntimeInstallerDependencies,
): Promise<GitRuntimeInstallResult> {
  throwIfAborted(options.signal)
  const failures: string[] = []
  let temporaryDirectory: string
  try {
    temporaryDirectory = await dependencies.createTemporaryDirectory()
  } catch (error) {
    failLocalInstall(options, null, localFileFailure(error) ?? '本机无法创建临时文件夹，请检查文件夹权限后重试。')
  }
  try {
    for (const source of gitRuntimeDownloadSources(options.networkRegion, architecture)) {
      throwIfAborted(options.signal)
      let installer: DownloadedGitInstaller
      try {
        installer = await downloadFromSource(source, architecture, temporaryDirectory, options, dependencies)
      } catch (error) {
        if (error instanceof GitInstallStopped) throw error.cause
        if (options.signal?.aborted) throw error
        const local = localFileFailure(error)
        if (local) failLocalInstall(options, source.id, local)
        failures.push(`${source.label}：${errorText(error)}`)
        report(options, {
          phase: 'checking',
          source: source.id,
          message: `${source.label}下载失败，正在更换下载地址`,
          percent: null,
        })
        continue
      }
      await runGitInstaller(source.id, installer, options, dependencies)
      return await verifyInstalledGit(source.id, architecture, options)
    }
  } finally {
    await dependencies.removeTemporaryDirectory(temporaryDirectory).catch(() => undefined)
  }
  const message = `Git 安装失败。${failures.join('；')}`
  report(options, { phase: 'error', source: null, message, percent: null })
  throw new Error(message)
}
