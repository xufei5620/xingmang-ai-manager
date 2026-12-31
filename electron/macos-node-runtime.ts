import fs from 'node:fs'
import path from 'node:path'
import {
  CommandRunnerError,
  runCommand,
  trustedCommandEnvironment,
  type CommandResult,
} from './command-runner'
import { installDownloadMessages } from './install-download-issue'
import { darwinDeveloperIdVerificationArgv } from './macos-code-signing'
import { managedNodeRuntimeBinDirectory, managedNodeRuntimeRoot, managedProductRoot } from './managed-cli-paths'
import {
  downloadNodeRuntimePackage,
  nodeRuntimeDownloadIssue,
  nodeRuntimeDownloadSources,
  nodeRuntimePackageFileName,
  nodeRuntimeSourceUrl,
  normalizeNodeRuntimeArchitecture,
  resolveNodeRuntimeNetworkRegion,
  type InstallNodeRuntimeOptions,
  type NodeRuntimeArchitecture,
  type NodeRuntimeDownloadSource,
  type NodeRuntimeInstallProgress,
  type NodeRuntimeInstallResult,
} from './node-runtime'
import { assertPlainDirectory, ensureTrustedDirectory } from './trusted-temp'
import type { InstallDownloadIssue } from './ui-bridge/core/first-run-contract'
import { nodeVersionStatus } from './versions'

/**
 * macOS 上缺 Node.js 时由本软件代为准备（第十六批 2，yoyo 2026-09-29 回「十六批都做」，
 * 推翻了第三批 10 的「Mac 只讲装法、不代装」）。
 *
 * 做法和四个命令行工具在 Mac 上的放法一样：不装进系统目录、不提权、不开终端，
 * 只把官方的 macOS 压缩包解到产品目录下的 Runtime/node。PATH 里这一份排在最后
 * （macos-platform.ts 的 darwinCommandPathCandidates），客户自己装过的优先；只有他那份
 * 太旧时，本软件自己干活才改用这一份（resolveDarwinPreferredNodeDirectory，第三十四批 A）。
 *
 * 版本和校验值钉死在下面，和 Linux 一样（S02，yoyo 2026-10-29 回「照Linux」）：整个压缩包
 * 认的是代码里这一份校验值，不是下载源给的。理由见 Trust chain 第 2、3 条。
 *
 * Trust chain, in order:
 * 1. The archive comes only from nodejs.org or npmmirror's fixed Node mirror, with
 *    redirects pinned to the same resource (node-runtime.ts fetchTrustedNodeResource).
 * 2. Its SHA-256 must equal the digest pinned below for this architecture. The pin was
 *    copied from the release's OpenPGP-signed SHASUMS256.txt.asc after checking the
 *    signature against nodejs/release-keys, so trust sits in code review and the mirror
 *    only supplies bytes. A SHASUMS256.txt fetched next to the bytes would only be as
 *    honest as the mirror serving both.
 * 3. The Developer ID signature on bin/node is still checked, decided by codesign's exit
 *    status against a designated requirement pinned to the Node.js team identifier
 *    (macos-code-signing.ts explains why the printed text proves nothing). It is not a
 *    substitute for step 2: a signature vouches for the signed binary alone, and the
 *    pinned digest is what covers everything else in the archive.
 * 4. The extracted binary must report exactly the pinned version.
 *
 * 升级版本：改下面两个常量，跟 linux-node-runtime.ts 一起抬（测试钉住两边同一版）。摘要从
 * https://nodejs.org/dist/<版本>/SHASUMS256.txt.asc 抄 `node-<版本>-darwin-x64.tar.gz` 与
 * `node-<版本>-darwin-arm64.tar.gz` 两行，抄之前先用 https://github.com/nodejs/release-keys
 * 的公钥核过签名（gpgv --keyring pubring.kbx …）。抬了以后，已经代装过的电脑在下次装或更新工具时
 * 顺手换成新钉的这版（D86，runtime-install-service.ts 的 refreshOutdatedManagedNodeRuntime）。
 */
export const darwinNodeRuntimeVersion = 'v24.22.3'
const darwinNodeRuntimeSha256: Readonly<Record<NodeRuntimeArchitecture, string>> = {
  x64: '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
  arm64: 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
}

export interface DarwinNodeRuntimeRelease {
  version: string
  sha256: string
}

export function darwinNodeRuntimePinnedRelease(architecture: NodeRuntimeArchitecture): DarwinNodeRuntimeRelease {
  return { version: darwinNodeRuntimeVersion, sha256: darwinNodeRuntimeSha256[architecture] }
}

/** Apple Developer team that signs the official Node.js macOS binaries. */
export const nodeRuntimeDarwinTeamIdentifier = 'HX7739G8FX'

const stagingPrefix = 'node-staging-'
const extractTimeoutMs = 5 * 60_000
const probeTimeoutMs = 60_000

export interface DarwinNodeRuntimeProcess {
  executable: string
  argv: readonly string[]
  timeoutMs: number
}

export interface DarwinNodeRuntimeDependencies {
  runProcess(plan: DarwinNodeRuntimeProcess, signal?: AbortSignal): Promise<CommandResult>
  /** Test seam; production always uses the pinned release above. */
  pinnedRelease(architecture: NodeRuntimeArchitecture): DarwinNodeRuntimeRelease
}

export interface InstallDarwinNodeRuntimeOptions extends InstallNodeRuntimeOptions {
  /** 决定产品目录的环境变量（HOME）；缺省 process.env，测试用它指到临时目录。 */
  environment?: NodeJS.ProcessEnv
  darwin?: Partial<DarwinNodeRuntimeDependencies>
}

function defaultRunProcess(plan: DarwinNodeRuntimeProcess, signal?: AbortSignal): Promise<CommandResult> {
  return runCommand({ executable: plan.executable, argv: [...plan.argv] }, {
    env: trustedCommandEnvironment(process.env, undefined, 'darwin'),
    timeoutMs: plan.timeoutMs,
    maxOutputBytes: 2 * 1024 * 1024,
    signal,
  })
}

function report(options: InstallNodeRuntimeOptions, progress: NodeRuntimeInstallProgress): void {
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

/** 压缩包里唯一的顶层目录名，也是 SHASUMS256.txt 里那一行去掉扩展名。 */
export function darwinNodeArchiveTopDirectory(version: string, architecture: NodeRuntimeArchitecture): string {
  return `node-${version}-darwin-${architecture}`
}

export function buildDarwinNodeExtractPlan(archivePath: string, destination: string): DarwinNodeRuntimeProcess {
  if (!path.posix.isAbsolute(archivePath) || !path.posix.isAbsolute(destination)) {
    throw new Error('Node.js 压缩包路径无效')
  }
  // /usr/bin/tar is bsdtar under SIP. By default it strips a leading "/" and
  // refuses entries containing "..", so the archive cannot write outside the
  // staging directory even before its digest is taken into account.
  return {
    executable: '/usr/bin/tar',
    argv: ['-xzf', archivePath, '-C', destination],
    timeoutMs: extractTimeoutMs,
  }
}

export function buildDarwinNodeSignaturePlan(nodeExecutable: string): DarwinNodeRuntimeProcess {
  return {
    executable: '/usr/bin/codesign',
    argv: darwinDeveloperIdVerificationArgv(nodeRuntimeDarwinTeamIdentifier, nodeExecutable),
    timeoutMs: probeTimeoutMs,
  }
}

async function lstatOrNull(target: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function assertRegularFile(target: string, message: string): Promise<void> {
  const stats = await lstatOrNull(target)
  if (!stats || !stats.isFile() || stats.isSymbolicLink()) throw new Error(message)
}

/** 上次被打断（关机、强退）留下的暂存目录，下次准备前清掉，免得一直占着几十 MB。 */
async function removeStaleStagingDirectories(runtimeParent: string): Promise<void> {
  for (const entry of await fs.promises.readdir(runtimeParent, { withFileTypes: true })) {
    if (!entry.name.startsWith(stagingPrefix) || !entry.isDirectory()) continue
    await fs.promises.rm(path.join(runtimeParent, entry.name), { recursive: true, force: true })
  }
}

/**
 * 解压出来的目录要换到 Runtime/node 上。先把旧的挪进暂存目录再放新的，放不上就把
 * 旧的挪回去：任何时候 Runtime/node 要么是完整的旧版，要么是完整的新版（I9 同理）。
 */
export async function replaceDarwinNodeRuntime(extracted: string, target: string, staging: string): Promise<void> {
  const previous = path.join(staging, 'previous')
  const existing = await lstatOrNull(target)
  if (existing) {
    assertPlainDirectory(target, 'darwin')
    await fs.promises.rename(target, previous)
  }
  try {
    await fs.promises.rename(extracted, target)
  } catch (error) {
    if (existing) await fs.promises.rename(previous, target).catch(() => undefined)
    throw error
  }
}

type FailureStage = 'network' | 'verify'

interface DarwinNodeRuntimeFailure {
  stage: FailureStage
  detail: string
  downloadIssue?: InstallDownloadIssue
}

async function installFromSource(
  source: NodeRuntimeDownloadSource,
  architecture: NodeRuntimeArchitecture,
  release: DarwinNodeRuntimeRelease,
  staging: string,
  target: string,
  options: InstallDarwinNodeRuntimeOptions,
  fetchImplementation: typeof globalThis.fetch,
  runProcess: DarwinNodeRuntimeDependencies['runProcess'],
  stage: { current: FailureStage },
): Promise<void> {
  stage.current = 'network'
  const fileName = nodeRuntimePackageFileName(release.version, architecture, 'darwin-archive')
  // 每个下载源一个子目录：前一个源失败留下的半截文件不会和这一次混在一起。
  const sourceDirectory = path.join(staging, source.id)
  await fs.promises.mkdir(sourceDirectory, { mode: 0o700 })
  const archivePath = path.join(sourceDirectory, fileName)
  report(options, {
    phase: 'downloading',
    source: source.id,
    message: `正在下载 Node.js ${release.version}`,
    percent: 0,
  })
  const download = await downloadNodeRuntimePackage(
    fetchImplementation,
    nodeRuntimeSourceUrl(source.baseUrl, `${release.version}/${fileName}`),
    archivePath,
    options,
    source,
  )

  stage.current = 'verify'
  report(options, { phase: 'verifying', source: source.id, message: '正在核对文件', percent: null })
  if (download.sha256 !== release.sha256) throw new Error('下载的 Node.js 压缩包与官方校验值不一致')

  report(options, { phase: 'installing', source: source.id, message: '正在解压 Node.js', percent: null })
  const extractDirectory = path.join(sourceDirectory, 'extract')
  await fs.promises.mkdir(extractDirectory, { mode: 0o700 })
  await runProcess(buildDarwinNodeExtractPlan(archivePath, extractDirectory), options.signal)
  const topName = darwinNodeArchiveTopDirectory(release.version, architecture)
  const entries = await fs.promises.readdir(extractDirectory)
  if (entries.length !== 1 || entries[0] !== topName) throw new Error('Node.js 压缩包的内容与预期不一致')
  const extracted = path.join(extractDirectory, topName)
  assertPlainDirectory(extracted, 'darwin')
  const nodeExecutable = path.join(extracted, 'bin', 'node')
  await assertRegularFile(nodeExecutable, 'Node.js 压缩包里没有可用的 node 程序')
  await assertRegularFile(
    path.join(extracted, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    'Node.js 压缩包里没有自带的 npm',
  )

  report(options, { phase: 'verifying', source: source.id, message: '正在核对官方签名', percent: null })
  try {
    await runProcess(buildDarwinNodeSignaturePlan(nodeExecutable), options.signal)
  } catch (error) {
    if (error instanceof CommandRunnerError && error.exitCode !== null) {
      throw new Error('下载的 Node.js 未通过官方签名核对，已停止使用')
    }
    throw error
  }
  const versionResult = await runProcess(
    { executable: nodeExecutable, argv: ['--version'], timeoutMs: probeTimeoutMs },
    options.signal,
  )
  const version = versionResult.stdout.trim()
  if (version !== release.version || nodeVersionStatus(version) !== 'supported') {
    throw new Error('解压出的 Node.js 版本与下载版本不一致')
  }

  await replaceDarwinNodeRuntime(extracted, target, staging)
}

/** 首页和智能体页还会按这句话选操作，不能让前一个源的认证提示盖过最后一次失败。 */
export function darwinNodeRuntimeFailureMessage(failures: readonly DarwinNodeRuntimeFailure[]): string {
  const issue = failures.at(-1)?.downloadIssue
  if (issue) return `Node.js 下载失败：${installDownloadMessages[issue]}`
  const details = failures.filter(failure => !failure.downloadIssue).map(failure => failure.detail).join('；')
  const headline = failures.length > 0 && failures.every((failure) => failure.stage === 'network')
    ? 'Node.js 下载失败，可能是网络不稳定，请再次点击「准备 Node.js」。'
    : 'Node.js 准备失败，请再次点击「准备 Node.js」；如仍失败，请联系客服。'
  return details ? `${headline}（${details}）` : headline
}

export async function installDarwinNodeRuntime(
  options: InstallDarwinNodeRuntimeOptions,
): Promise<NodeRuntimeInstallResult> {
  const architecture = normalizeNodeRuntimeArchitecture(options.architecture ?? process.arch)
  const release = (options.darwin?.pinnedRelease ?? darwinNodeRuntimePinnedRelease)(architecture)
  const environment = options.environment ?? process.env
  const fetchImplementation = options.dependencies?.fetch ?? globalThis.fetch
  const runProcess = options.darwin?.runProcess ?? defaultRunProcess
  throwIfAborted(options.signal)

  const target = managedNodeRuntimeRoot(environment, 'darwin')
  const runtimeParent = path.posix.dirname(target)
  const directoryOptions = { platform: 'darwin' as const, env: environment }
  await ensureTrustedDirectory(managedProductRoot(environment, 'darwin'), directoryOptions)
  await ensureTrustedDirectory(runtimeParent, directoryOptions)
  await removeStaleStagingDirectories(runtimeParent)
  const staging = await fs.promises.mkdtemp(path.join(runtimeParent, stagingPrefix))
  await fs.promises.chmod(staging, 0o700)

  const failures: DarwinNodeRuntimeFailure[] = []
  try {
    for (const source of nodeRuntimeDownloadSources(await resolveNodeRuntimeNetworkRegion(options.networkRegion))) {
      throwIfAborted(options.signal)
      const stage: { current: FailureStage } = { current: 'network' }
      try {
        await installFromSource(
          source,
          architecture,
          release,
          staging,
          target,
          options,
          fetchImplementation,
          runProcess,
          stage,
        )
        report(options, {
          phase: 'complete',
          source: source.id,
          message: `Node.js ${release.version} 已准备就绪`,
          percent: 100,
        })
        return {
          installed: true,
          action: 'installed',
          method: 'archive',
          source: source.id,
          version: release.version,
          architecture,
          // 这份 Node.js 的目录本软件自己补进 PATH，不改系统设置，也就没有要重开的东西。
          pathRefreshRequired: false,
          systemRestartRequired: false,
        }
      } catch (error) {
        if (options.signal?.aborted) throw error
        const reason = errorText(error)
        failures.push({
          stage: stage.current,
          detail: `${source.label}：${reason}`,
          downloadIssue: stage.current === 'network' ? nodeRuntimeDownloadIssue(error, reason) : undefined,
        })
        report(options, {
          phase: 'resolving',
          source: source.id,
          message: `${source.label}下载失败，正在更换下载地址`,
          percent: null,
        })
      }
    }
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }
  const message = darwinNodeRuntimeFailureMessage(failures)
  report(options, { phase: 'error', source: null, message, percent: null })
  throw new Error(message)
}

export interface DarwinPreferredNodeProbe {
  /** 照平常的顺序先找到的那个 node：客户自己装的排在前面（darwinCommandPathCandidates）。 */
  findNode(): Promise<string | null>
  /** 这个 node 报的版本（`node --version` 那一行）；读不出给 null。 */
  readVersion(executable: string): Promise<string | null>
  /** 决定产品目录的环境变量（HOME）；缺省 process.env，测试用它指到临时目录。 */
  environment?: NodeJS.ProcessEnv
}

/**
 * 代下的那份排在客户自己那份后面（第十六批 2）。客户自己那份太旧（低于 20，或者读不出版本）
 * 时，代下的那份永远轮不到：检测一直说没准备好，每次装工具都重下一遍，打开 Gemini 也还是
 * 旧的在跑（第三十四批 A）。这种 Mac 上本软件自己检测、装工具、开工具改用代下的那份，这里
 * 返回要排到最前的目录。客户自己的够新、代下的不在或不够新，都返回 null，顺序照旧。
 *
 * 只管本软件自己干活：从本软件打开的终端里交给工具的 PATH、客户自己开的终端都不改，客户
 * 在工具里跑自己的项目时用的还是他自己那份。
 */
export async function resolveDarwinPreferredNodeDirectory(probe: DarwinPreferredNodeProbe): Promise<string | null> {
  let directory: string
  try {
    directory = managedNodeRuntimeBinDirectory(probe.environment ?? process.env, 'darwin')
  } catch {
    return null
  }
  const managedNode = path.posix.join(directory, 'node')
  // 绝大多数 Mac 上没有代下的那份（客户自己有能用的，就从来不下）：看一眼文件就回，不起进程。
  const managed = await lstatOrNull(managedNode).catch(() => null)
  if (!managed?.isFile()) return null
  const found = await probe.findNode().catch(() => null)
  if (!found || path.posix.resolve(found) === managedNode) return null
  const versionStatus = async (executable: string) => nodeVersionStatus(await probe.readVersion(executable).catch(() => null))
  if (await versionStatus(found) === 'supported') return null
  return await versionStatus(managedNode) === 'supported' ? directory : null
}
