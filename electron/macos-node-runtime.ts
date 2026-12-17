import path from 'node:path'
import {
  CommandRunnerError,
  runCommand,
  trustedCommandEnvironment,
  type CommandResult,
} from './command-runner'
import { darwinDeveloperIdVerificationArgv } from './macos-code-signing'
import { managedNodeRuntimeBinDirectory } from './managed-cli-paths'
import {
  nodeRuntimePackageFileName,
  normalizeNodeRuntimeArchitecture,
  type InstallNodeRuntimeOptions,
  type NodeRuntimeArchitecture,
  type NodeRuntimeInstallResult,
} from './node-runtime'
import {
  installPosixNodeRuntime,
  lstatOrNull,
  posixNodeExtractTimeoutMs,
  posixNodeProbeTimeoutMs,
  posixNodeRuntimeFailureMessage,
  replacePosixNodeRuntime,
  reportPosixNodeProgress,
  type PosixNodeRuntimeFailureStage,
  type PosixNodeRuntimeProcess,
  type PosixNodeRuntimeRelease,
} from './posix-node-runtime-shared'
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
export const darwinNodeRuntimeVersion = 'v24.22.1'
const darwinNodeRuntimeSha256: Readonly<Record<NodeRuntimeArchitecture, string>> = {
  x64: 'd132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035',
  arm64: '89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7',
}

export type DarwinNodeRuntimeRelease = PosixNodeRuntimeRelease

export function darwinNodeRuntimePinnedRelease(architecture: NodeRuntimeArchitecture): DarwinNodeRuntimeRelease {
  return { version: darwinNodeRuntimeVersion, sha256: darwinNodeRuntimeSha256[architecture] }
}

/** Apple Developer team that signs the official Node.js macOS binaries. */
export const nodeRuntimeDarwinTeamIdentifier = 'HX7739G8FX'

export type DarwinNodeRuntimeProcess = PosixNodeRuntimeProcess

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
    timeoutMs: posixNodeExtractTimeoutMs,
  }
}

export function buildDarwinNodeSignaturePlan(nodeExecutable: string): DarwinNodeRuntimeProcess {
  return {
    executable: '/usr/bin/codesign',
    argv: darwinDeveloperIdVerificationArgv(nodeRuntimeDarwinTeamIdentifier, nodeExecutable),
    timeoutMs: posixNodeProbeTimeoutMs,
  }
}

/**
 * 解压出来的目录要换到 Runtime/node 上。先把旧的挪进暂存目录再放新的，放不上就把
 * 旧的挪回去：任何时候 Runtime/node 要么是完整的旧版，要么是完整的新版（I9 同理）。
 */
export async function replaceDarwinNodeRuntime(extracted: string, target: string, staging: string): Promise<void> {
  return replacePosixNodeRuntime(extracted, target, staging, 'darwin')
}

/**
 * 两个下载源都没成功时给客户看的那句话。只要有一个源是在下载之前就断的（查不到版本、
 * 下不下来），多半是网络问题；文件对不上、签名不对属于另一类，不能说成网不好。
 */
export function darwinNodeRuntimeFailureMessage(
  failures: ReadonlyArray<{ stage: PosixNodeRuntimeFailureStage; detail: string }>,
): string {
  return posixNodeRuntimeFailureMessage(failures)
}

export async function installDarwinNodeRuntime(
  options: InstallDarwinNodeRuntimeOptions,
): Promise<NodeRuntimeInstallResult> {
  const architecture = normalizeNodeRuntimeArchitecture(options.architecture ?? process.arch)
  const release = (options.darwin?.pinnedRelease ?? darwinNodeRuntimePinnedRelease)(architecture)
  const environment = options.environment ?? process.env
  const fetchImplementation = options.dependencies?.fetch ?? globalThis.fetch
  const runProcess = options.darwin?.runProcess ?? defaultRunProcess

  return installPosixNodeRuntime({
    platform: 'darwin',
    architecture,
    release,
    environment,
    options,
    fetchImplementation,
    runProcess,
    archiveFileName: (version, arch) => nodeRuntimePackageFileName(version, arch, 'darwin-archive'),
    archiveTopDirectory: darwinNodeArchiveTopDirectory,
    buildExtractPlan: buildDarwinNodeExtractPlan,
    downloadingMessage: (_source, currentRelease) => `正在下载 Node.js ${currentRelease.version}`,
    verifyExtractedBinary: async (nodeExecutable, source) => {
      reportPosixNodeProgress(options, { phase: 'verifying', source: source.id, message: '正在核对官方签名', percent: null })
      try {
        await runProcess(buildDarwinNodeSignaturePlan(nodeExecutable), options.signal)
      } catch (error) {
        if (error instanceof CommandRunnerError && error.exitCode !== null) {
          throw new Error('下载的 Node.js 未通过官方签名核对，已停止使用')
        }
        throw error
      }
    },
  })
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
