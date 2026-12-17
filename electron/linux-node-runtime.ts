import fs from 'node:fs'
import path from 'node:path'
import {
  runCommand,
  type CommandResult,
} from './command-runner'
import {
  type InstallNodeRuntimeOptions,
  type NodeRuntimeArchitecture,
  type NodeRuntimeInstallResult,
} from './node-runtime'
import {
  installPosixNodeRuntime,
  posixNodeErrorText,
  posixNodeExtractTimeoutMs,
  posixNodeRuntimeFailureMessage,
  replacePosixNodeRuntime,
  reportPosixNodeProgress,
  throwIfPosixNodeAborted,
  type PosixNodeRuntimeFailureStage,
  type PosixNodeRuntimeProcess,
  type PosixNodeRuntimeRelease,
} from './posix-node-runtime-shared'

/**
 * Linux 上缺 Node.js（或只有发行版自带、装不了工具的旧版）时由本软件代为准备（Linux 版
 * 拆分 ②）。做法照 Mac（macos-node-runtime.ts）：不提权、不开终端，只把官方 Linux 压缩包
 * 解到产品目录下的 Runtime/node（managed-cli-paths.ts，`~/.local/share/XingMangAI`）。
 *
 * 和 Mac 不同的一处：软件内 PATH 里这一份排在最前（linux-platform.ts）。它只在电脑上没有
 * 能用的 Node.js 时才会被装上，而 Ubuntu 22.04/24.04、Debian 12 软件源里那份都低于工具要的
 * 版本，排在后面就永远轮不到它，「准备 Node.js」点了等于没点。
 *
 * 版本和校验值钉死在下面，Mac 那份（S02 起）也一样、两边同一版。理由见 Trust chain 第 2 条。
 *
 * Trust chain, in order:
 * 1. The archive comes only from nodejs.org or npmmirror's fixed Node mirror, with redirects
 *    pinned to the same resource (node-runtime.ts fetchTrustedNodeResource).
 * 2. Its SHA-256 must equal the digest pinned below for this architecture. Linux has no OS
 *    signature to fall back on (Windows checks the MSI's Authenticode publisher, macOS the
 *    Developer ID on bin/node), so a SHASUMS256.txt fetched next to the bytes would only be
 *    as honest as the mirror serving both. The pin moves that trust to code review: it was
 *    copied from the release's OpenPGP-signed SHASUMS256.txt.asc after checking the signature
 *    against nodejs/release-keys. The mirror then only supplies bytes.
 * 3. tar runs from a fixed root-owned path with only PATH=/usr/bin:/bin and LC_ALL=C in its
 *    environment, so neither tar nor the gzip it spawns for -z is picked from a directory the
 *    user can write, and no TAR_OPTIONS/GZIP variable can add arguments. GNU tar
 *    strips a leading "/" and skips members containing "..", and the digest above already
 *    fixes every member before extraction starts.
 * 4. The extracted binary must report exactly the pinned version.
 *
 * 升级版本：改下面两个常量，跟 macos-node-runtime.ts 一起抬。摘要从 https://nodejs.org/dist/<版本>/SHASUMS256.txt.asc 抄
 * `node-<版本>-linux-x64.tar.gz` 与 `node-<版本>-linux-arm64.tar.gz` 两行，抄之前先用
 * https://github.com/nodejs/release-keys 的公钥核过签名（gpgv --keyring pubring.kbx …）。
 * 用 .tar.gz 不用 .tar.xz：解压只用到系统必带的 gzip，不依赖 xz。抬了以后，已经代装过的电脑在下次装或
 * 更新工具时顺手换成新钉的这版（D86，runtime-install-service.ts 的 refreshOutdatedManagedNodeRuntime）。
 */
export const linuxNodeRuntimeVersion = 'v24.22.1'
const linuxNodeRuntimeSha256: Readonly<Record<NodeRuntimeArchitecture, string>> = {
  x64: 'eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c',
  arm64: '33c37be234ba8bee041961047b19160f4d7d0f164e8e246f78bdd10feff148b3',
}

export type LinuxNodeRuntimeRelease = PosixNodeRuntimeRelease

export function linuxNodeRuntimePinnedRelease(architecture: NodeRuntimeArchitecture): LinuxNodeRuntimeRelease {
  return { version: linuxNodeRuntimeVersion, sha256: linuxNodeRuntimeSha256[architecture] }
}

/** Root-owned GNU tar. Kylin/UOS without the merged /usr still keep it at /bin/tar. */
export const linuxTarCandidates = ['/usr/bin/tar', '/bin/tar'] as const

/** Fixed PATH for the extraction, so `tar -z` finds the system gzip and nothing else. */
export const linuxExtractPath = '/usr/bin:/bin'

export type LinuxNodeRuntimeProcess = PosixNodeRuntimeProcess

export interface LinuxNodeRuntimeDependencies {
  runProcess(plan: LinuxNodeRuntimeProcess, signal?: AbortSignal): Promise<CommandResult>
  /** null = no trustworthy tar on this machine. */
  resolveTar(): string | null
  /** Test seam; production always uses the pinned release above. */
  pinnedRelease(architecture: NodeRuntimeArchitecture): LinuxNodeRuntimeRelease
}

export interface InstallLinuxNodeRuntimeOptions extends InstallNodeRuntimeOptions {
  /** 决定产品目录的环境变量（HOME、XDG_DATA_HOME）；缺省 process.env，测试用它指到临时目录。 */
  environment?: NodeJS.ProcessEnv
  linux?: Partial<LinuxNodeRuntimeDependencies>
}

/**
 * tar and the extracted node get nothing from the app's own environment. trustedCommandEnvironment
 * is built for elevated Windows children and still passes TAR_OPTIONS and GZIP through, and GNU
 * tar reads TAR_OPTIONS as extra arguments (--to-command, --absolute-names, …). Neither program
 * needs more than a fixed PATH and a plain locale here.
 */
export const linuxExtractEnvironment: Readonly<NodeJS.ProcessEnv> = Object.freeze({ PATH: linuxExtractPath, LC_ALL: 'C' })

function defaultRunProcess(plan: LinuxNodeRuntimeProcess, signal?: AbortSignal): Promise<CommandResult> {
  return runCommand({ executable: plan.executable, argv: [...plan.argv] }, {
    env: { ...linuxExtractEnvironment },
    timeoutMs: plan.timeoutMs,
    maxOutputBytes: 2 * 1024 * 1024,
    signal,
  })
}

/**
 * A tar anyone but root can replace would decide what lands in the runtime every CLI then
 * runs under, so only a root-owned file without group/other write access qualifies.
 */
export function isTrustedLinuxSystemExecutable(stats: Pick<fs.Stats, 'uid' | 'mode'> & { isFile(): boolean }): boolean {
  return stats.isFile() && stats.uid === 0 && (stats.mode & 0o022) === 0
}

export function resolveLinuxTarExecutable(
  statFile: (candidate: string) => fs.Stats | null = statOrNull,
): string | null {
  for (const candidate of linuxTarCandidates) {
    const stats = statFile(candidate)
    if (stats && isTrustedLinuxSystemExecutable(stats)) return candidate
  }
  return null
}

function statOrNull(candidate: string): fs.Stats | null {
  try {
    return fs.statSync(candidate)
  } catch {
    return null
  }
}

const defaultDependencies: LinuxNodeRuntimeDependencies = {
  runProcess: defaultRunProcess,
  resolveTar: () => resolveLinuxTarExecutable(),
  pinnedRelease: linuxNodeRuntimePinnedRelease,
}

/** 官方 Node.js 只出 Intel/AMD 和 ARM 两种 Linux 版本；龙芯、MIPS 这类电脑说清楚用不了。 */
export function linuxNodeRuntimeArchitecture(architecture: string): NodeRuntimeArchitecture {
  if (architecture === 'x64' || architecture === 'arm64') return architecture
  throw new Error(`Node.js 官方仅提供 Intel/AMD（x64）和 ARM（arm64）电脑的 Linux 版本，本机芯片（${architecture}）无法使用，因此无法安装命令行工具。您可先在星芒中直接使用 AI 聊天。`)
}

export function linuxNodeArchiveFileName(version: string, architecture: NodeRuntimeArchitecture): string {
  return `node-${version}-linux-${architecture}.tar.gz`
}

/** 压缩包里唯一的顶层目录名，也就是文件名去掉 .tar.gz。 */
export function linuxNodeArchiveTopDirectory(version: string, architecture: NodeRuntimeArchitecture): string {
  return `node-${version}-linux-${architecture}`
}

export function buildLinuxNodeExtractPlan(
  tarExecutable: string,
  archivePath: string,
  destination: string,
): LinuxNodeRuntimeProcess {
  if (!(linuxTarCandidates as readonly string[]).includes(tarExecutable)) {
    throw new Error('解压工具不是系统自带版本')
  }
  if (!path.posix.isAbsolute(archivePath) || !path.posix.isAbsolute(destination)) {
    throw new Error('Node.js 压缩包路径无效')
  }
  return {
    executable: tarExecutable,
    // --no-same-owner keeps every file owned by whoever extracts it, even if that is root.
    argv: ['-x', '-z', '--no-same-owner', '-f', archivePath, '-C', destination],
    timeoutMs: posixNodeExtractTimeoutMs,
  }
}

/**
 * 先把旧的挪进暂存目录再放新的，放不上就把旧的挪回去：Runtime/node 要么是完整的旧版，
 * 要么是完整的新版（I9 同理）。连挪回去也失败（同一目录里接连两次改名失败）时，旧版随
 * 暂存目录一起清掉，Runtime/node 空着，找 node 时退回电脑上原有的那份；再点一次「准备
 * Node.js」会重新下载。这是代下的官方包，丢了重下即可，不像 CLI 那样要保住现场。
 */
export async function replaceLinuxNodeRuntime(extracted: string, target: string, staging: string): Promise<void> {
  return replacePosixNodeRuntime(extracted, target, staging, 'linux')
}

/**
 * 两个下载源都没成功时给客户看的那句话。只要每个源都是在核对之前就断的，多半是网络
 * 问题；文件对不上、解压失败属于另一类，不能说成网不好。
 */
export function linuxNodeRuntimeFailureMessage(
  failures: ReadonlyArray<{ stage: PosixNodeRuntimeFailureStage; detail: string }>,
): string {
  return posixNodeRuntimeFailureMessage(failures)
}

export async function installLinuxNodeRuntime(
  options: InstallLinuxNodeRuntimeOptions,
): Promise<NodeRuntimeInstallResult> {
  const dependencies: LinuxNodeRuntimeDependencies = { ...defaultDependencies, ...options.linux }
  let architecture: NodeRuntimeArchitecture
  try {
    architecture = linuxNodeRuntimeArchitecture(options.architecture ?? process.arch)
  } catch (error) {
    // 进度条要收到 error 这一步才会停下并显示原因，和下面每条失败路径一样。
    reportPosixNodeProgress(options, { phase: 'error', source: null, message: posixNodeErrorText(error), percent: null })
    throw error
  }
  const release = dependencies.pinnedRelease(architecture)
  const environment = options.environment ?? process.env
  const fetchImplementation = options.dependencies?.fetch ?? globalThis.fetch
  throwIfPosixNodeAborted(options.signal)
  const tarExecutable = dependencies.resolveTar()
  if (!tarExecutable) {
    const message = '本机未找到系统自带的解压工具，无法准备 Node.js。请联系客服。'
    reportPosixNodeProgress(options, { phase: 'error', source: null, message, percent: null })
    throw new Error(message)
  }

  return installPosixNodeRuntime({
    platform: 'linux',
    architecture,
    release,
    environment,
    options,
    fetchImplementation,
    runProcess: dependencies.runProcess,
    archiveFileName: linuxNodeArchiveFileName,
    archiveTopDirectory: linuxNodeArchiveTopDirectory,
    buildExtractPlan: (archivePath, destination) => buildLinuxNodeExtractPlan(tarExecutable, archivePath, destination),
    downloadingMessage: (source, currentRelease) => `正在从${source.label}下载 Node.js ${currentRelease.version}`,
  })
}
