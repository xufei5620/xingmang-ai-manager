import fs from 'node:fs'
import path from 'node:path'
import type { CommandResult } from './command-runner'
import { managedNodeRuntimeRoot, managedProductRoot } from './managed-cli-paths'
import {
  downloadNodeRuntimePackage,
  nodeRuntimeDownloadSources,
  nodeRuntimeSourceUrl,
  resolveNodeRuntimeNetworkRegion,
  type InstallNodeRuntimeOptions,
  type NodeRuntimeArchitecture,
  type NodeRuntimeDownloadSource,
  type NodeRuntimeInstallProgress,
  type NodeRuntimeInstallResult,
} from './node-runtime'
import { assertPlainDirectory, ensureTrustedDirectory } from './trusted-temp'
import { nodeVersionStatus } from './versions'

export const posixNodeStagingPrefix = 'node-staging-'
export const posixNodeExtractTimeoutMs = 5 * 60_000
export const posixNodeProbeTimeoutMs = 60_000

export type PosixNodeRuntimePlatform = 'darwin' | 'linux'
export type PosixNodeRuntimeFailureStage = 'network' | 'verify'

export interface PosixNodeRuntimeRelease {
  version: string
  sha256: string
}

export interface PosixNodeRuntimeProcess {
  executable: string
  argv: readonly string[]
  timeoutMs: number
}

export function reportPosixNodeProgress(
  options: InstallNodeRuntimeOptions,
  progress: NodeRuntimeInstallProgress,
): void {
  options.onProgress?.(progress)
}

export function throwIfPosixNodeAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('操作已取消')
}

export function posixNodeErrorText(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim()
  if (typeof reason === 'string' && reason.trim()) return reason.trim()
  return '未知错误'
}

export async function lstatOrNull(target: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function assertRegularFile(target: string, message: string): Promise<void> {
  const stats = await lstatOrNull(target)
  if (!stats || !stats.isFile() || stats.isSymbolicLink()) throw new Error(message)
}

/** 上次被打断（关机、强退）留下的暂存目录，下次准备前清掉，免得一直占着几十 MB。 */
export async function removeStalePosixNodeStagingDirectories(runtimeParent: string): Promise<void> {
  for (const entry of await fs.promises.readdir(runtimeParent, { withFileTypes: true })) {
    if (!entry.name.startsWith(posixNodeStagingPrefix) || !entry.isDirectory()) continue
    await fs.promises.rm(path.join(runtimeParent, entry.name), { recursive: true, force: true })
  }
}

/**
 * 解压出来的目录换到 Runtime/node 上。先把旧的挪进暂存目录再放新的，放不上就把
 * 旧的挪回去：任何时候 Runtime/node 要么是完整的旧版，要么是完整的新版（I9 同理）。
 */
export async function replacePosixNodeRuntime(
  extracted: string,
  target: string,
  staging: string,
  platform: PosixNodeRuntimePlatform,
): Promise<void> {
  const previous = path.join(staging, 'previous')
  const existing = await lstatOrNull(target)
  if (existing) {
    assertPlainDirectory(target, platform)
    await fs.promises.rename(target, previous)
  }
  try {
    await fs.promises.rename(extracted, target)
  } catch (error) {
    if (existing) await fs.promises.rename(previous, target).catch(() => undefined)
    throw error
  }
}

/**
 * 两个下载源都没成功时给客户看的那句话。只要每个源都是在核对之前就断的，多半是网络问题；
 * 文件对不上、签名不对或解压失败属于另一类，不能说成网不好。
 */
export function posixNodeRuntimeFailureMessage(
  failures: ReadonlyArray<{ stage: PosixNodeRuntimeFailureStage; detail: string }>,
): string {
  const details = failures.map((failure) => failure.detail).join('；')
  const headline = failures.length > 0 && failures.every((failure) => failure.stage === 'network')
    ? 'Node.js 下载失败，可能是网络不稳定，请再次点击「准备 Node.js」。'
    : 'Node.js 准备失败，请再次点击「准备 Node.js」；如仍失败，请联系客服。'
  return details ? `${headline}（${details}）` : headline
}

export interface InstallPosixNodeRuntimeConfig {
  platform: PosixNodeRuntimePlatform
  architecture: NodeRuntimeArchitecture
  release: PosixNodeRuntimeRelease
  environment: NodeJS.ProcessEnv
  options: InstallNodeRuntimeOptions
  fetchImplementation: typeof globalThis.fetch
  runProcess(plan: PosixNodeRuntimeProcess, signal?: AbortSignal): Promise<CommandResult>
  archiveFileName(version: string, architecture: NodeRuntimeArchitecture): string
  archiveTopDirectory(version: string, architecture: NodeRuntimeArchitecture): string
  buildExtractPlan(archivePath: string, destination: string): PosixNodeRuntimeProcess
  downloadingMessage(source: NodeRuntimeDownloadSource, release: PosixNodeRuntimeRelease): string
  verifyExtractedBinary?(nodeExecutable: string, source: NodeRuntimeDownloadSource): Promise<void>
}

export async function installPosixNodeRuntime(
  config: InstallPosixNodeRuntimeConfig,
): Promise<NodeRuntimeInstallResult> {
  const { platform, architecture, release, environment, options, fetchImplementation, runProcess } = config
  throwIfPosixNodeAborted(options.signal)

  const target = managedNodeRuntimeRoot(environment, platform)
  const runtimeParent = path.posix.dirname(target)
  const directoryOptions = { platform, env: environment }
  await ensureTrustedDirectory(managedProductRoot(environment, platform), directoryOptions)
  await ensureTrustedDirectory(runtimeParent, directoryOptions)
  await removeStalePosixNodeStagingDirectories(runtimeParent)
  // 暂存在产品目录里而不是 /tmp：有的电脑把 /tmp 设成不能运行程序，或者只给几百 MB。
  const staging = await fs.promises.mkdtemp(path.join(runtimeParent, posixNodeStagingPrefix))
  await fs.promises.chmod(staging, 0o700)

  const failures: Array<{ stage: PosixNodeRuntimeFailureStage; detail: string }> = []
  try {
    for (const source of nodeRuntimeDownloadSources(await resolveNodeRuntimeNetworkRegion(options.networkRegion))) {
      throwIfPosixNodeAborted(options.signal)
      const stage: { current: PosixNodeRuntimeFailureStage } = { current: 'network' }
      try {
        const fileName = config.archiveFileName(release.version, architecture)
        // 每个下载源一个子目录：前一个源失败留下的半截文件不会和这一次混在一起。
        const sourceDirectory = path.join(staging, source.id)
        await fs.promises.mkdir(sourceDirectory, { mode: 0o700 })
        const archivePath = path.join(sourceDirectory, fileName)
        reportPosixNodeProgress(options, {
          phase: 'downloading',
          source: source.id,
          message: config.downloadingMessage(source, release),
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
        reportPosixNodeProgress(options, { phase: 'verifying', source: source.id, message: '正在核对文件', percent: null })
        if (download.sha256 !== release.sha256) throw new Error('下载的 Node.js 压缩包与官方校验值不一致')

        reportPosixNodeProgress(options, { phase: 'installing', source: source.id, message: '正在解压 Node.js', percent: null })
        const extractDirectory = path.join(sourceDirectory, 'extract')
        await fs.promises.mkdir(extractDirectory, { mode: 0o700 })
        await runProcess(config.buildExtractPlan(archivePath, extractDirectory), options.signal)
        const topName = config.archiveTopDirectory(release.version, architecture)
        const entries = await fs.promises.readdir(extractDirectory)
        if (entries.length !== 1 || entries[0] !== topName) throw new Error('Node.js 压缩包的内容与预期不一致')
        const extracted = path.join(extractDirectory, topName)
        assertPlainDirectory(extracted, platform)
        const nodeExecutable = path.join(extracted, 'bin', 'node')
        await assertRegularFile(nodeExecutable, 'Node.js 压缩包里没有可用的 node 程序')
        await assertRegularFile(
          path.join(extracted, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
          'Node.js 压缩包里没有自带的 npm',
        )

        await config.verifyExtractedBinary?.(nodeExecutable, source)
        const versionResult = await runProcess(
          { executable: nodeExecutable, argv: ['--version'], timeoutMs: posixNodeProbeTimeoutMs },
          options.signal,
        )
        const version = versionResult.stdout.trim()
        if (version !== release.version || nodeVersionStatus(version) !== 'supported') {
          throw new Error('解压出的 Node.js 版本与下载版本不一致')
        }

        await replacePosixNodeRuntime(extracted, target, staging, platform)
        reportPosixNodeProgress(options, {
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
        failures.push({ stage: stage.current, detail: `${source.label}：${posixNodeErrorText(error)}` })
        reportPosixNodeProgress(options, {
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
  const message = posixNodeRuntimeFailureMessage(failures)
  reportPosixNodeProgress(options, { phase: 'error', source: null, message, percent: null })
  throw new Error(message)
}
