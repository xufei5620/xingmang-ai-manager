import path from 'node:path'
import { staleAccountMessage, type QueuedAccountWork } from './account-work-gate'
import type { readDiskSpace } from './disk-space'
import { classifyInstallFailure, installFailureMessages, restartMessage } from './first-run/install-failure'
import {
  assertHarnessDiskSpace, ensureHarnessInstallation, inspectHarnessInstallation, resolveHarnessNodeBinary, resolveHarnessNpmCli,
  type HarnessInstallation, type HarnessInstallOptions, type HarnessLocationOptions,
} from './harness-install'
import { supportsHarnessNode } from './harness-node-version'
import type { InstallationQueueWaitNotice } from './installation-queue'
import { managedNodeRuntimeBinDirectory } from './managed-cli-paths'
import type { NodeRuntimeInstallResult } from './node-runtime'
import type { NetworkRegion, RendererMessageTarget } from './system-service'
import type { ServiceContext } from './system-service-context'

export interface HarnessRuntimeStatus {
  installedVersion: string | null
  nodeVersion: string | null
  ready: boolean
}

// 仅在主进程传给受控 ACP 启动器，安装路径和命令均不由界面提供。
export interface HarnessRuntimeLaunch extends HarnessInstallation {
  nodeExecutable: string
}

export type HarnessRuntimeService = ReturnType<typeof createHarnessRuntimeService>

type RuntimeContext = Pick<ServiceContext, 'platform' | 'windowsExecutionMode' | 'findInstalledExecutable'
  | 'resolveSubprocessProxyEnvironment' | 'serviceOptions'
  | 'executeVersion' | 'installationQueue' | 'registryMetadataFetch' | 'executeCommand' | 'withDownloadAcceleration'>
  & Partial<Pick<ServiceContext, 'runtimeLog'>>

interface Dependencies {
  userDataPath?: string
  readDiskSpace?: typeof readDiskSpace
  inspectNetworkRegion?: () => Promise<NetworkRegion>
  installNodeInQueue(target: RendererMessageTarget, reason?: 'repair-npm'): Promise<NodeRuntimeInstallResult>
}

type NodeChoice =
  | { node: string; version: string | null; npmExecutable?: string }
  | { node: null; version: string | null; missingNpm: boolean }

function assertCurrent(work: QueuedAccountWork): void {
  work.signal.throwIfAborted()
  if (!work.isCurrent()) throw new Error(staleAccountMessage)
}

export function createHarnessRuntimeService(context: RuntimeContext, deps: Dependencies) {
  const { platform, installationQueue } = context
  let launchSequence = 0
  function location(): HarnessLocationOptions {
    if (!deps.userDataPath || !path.isAbsolute(deps.userDataPath)) throw new Error('未找到星芒的应用目录')
    return { userDataDirectory: deps.userDataPath, windowsExecutionMode: context.windowsExecutionMode }
  }

  async function resolveNode(work?: QueuedAccountWork, requireNpm = false): Promise<NodeChoice> {
    const options = location()
    const installed = await context.findInstalledExecutable('node')
    if (work) assertCurrent(work)
    // 系统版可能已满足其他工具却太旧，Mac 和 Linux 还要看星芒单独安装的那一份。
    const managed = platform === 'darwin' || platform === 'linux'
      ? path.posix.join(managedNodeRuntimeBinDirectory(process.env, platform), 'node') : null
    let previousVersion: string | null = null
    let missingNpm = false
    for (const candidate of new Set([installed, managed])) {
      if (!candidate) continue
      const node = await resolveHarnessNodeBinary(candidate, options).catch(() => null)
      if (work) assertCurrent(work)
      if (!node) continue
      const version = await context.executeVersion(node, ['--version'], undefined, { PATH: path.dirname(node) })
      if (work) assertCurrent(work)
      previousVersion ??= version
      if (!supportsHarnessNode(version)) continue
      if (!requireNpm) return { node, version }

      // 优先同一套 Node 自带的 npm。发行版可能只在 node 旁放一条指向 npm-cli.js 的链接，
      // 只验这条链接，不能从 PATH 另找一套 npm 来凑。Windows 和代装版只认官方目录结构。
      const candidates = new Set<string | undefined>([undefined])
      if (platform !== 'win32' && candidate !== managed && node !== managed) {
        candidates.add(path.posix.join(path.posix.dirname(node), 'npm'))
        candidates.add(path.posix.join(path.posix.dirname(candidate), 'npm'))
      }
      for (const npmExecutable of candidates) {
        const npm = await resolveHarnessNpmCli(node, { ...options, npmExecutable }).catch(() => null)
        if (work) assertCurrent(work)
        if (npm) return { node, version, npmExecutable: npmExecutable ? npm : undefined }
      }
      missingNpm = true
    }
    return { node: null, version: previousVersion, missingNpm }
  }

  async function inspect(): Promise<HarnessRuntimeStatus> {
    const runtime = await resolveNode()
    const installed = await inspectHarnessInstallation(location())
    return { installedVersion: installed?.version ?? null, nodeVersion: runtime.version, ready: !!(installed && runtime.node) }
  }

  async function inspectForInstall(work: QueuedAccountWork) {
    const current = await inspectHarnessInstallation(location())
    assertCurrent(work)
    // 先于 Node 下载检查。补装运行环境后会再走一次，按那时剩下的空间判断。
    if (!current) {
      await assertHarnessDiskSpace(location(), deps.readDiskSpace)
      assertCurrent(work)
    }
    // npm 只参与装包。离线复用已有安装、只读检查、启动都只需要合格的 Node。
    const runtime = await resolveNode(work, !current)
    assertCurrent(work)
    return { current, runtime }
  }

  async function installInQueue(
    work: QueuedAccountWork, target: RendererMessageTarget, onStep: HarnessInstallOptions['onStep'],
  ): Promise<HarnessRuntimeStatus> {
    assertCurrent(work)
    let state = await inspectForInstall(work)
    assertCurrent(work)
    // 一次点击最多交给系统安装程序一次。装完重新看实际找到的文件，不能只信退出码。
    if (state.runtime.node === null) {
      const result = state.runtime.missingNpm
        ? await deps.installNodeInQueue(target, 'repair-npm')
        : await deps.installNodeInQueue(target)
      assertCurrent(work)
      if (result.systemRestartRequired) throw new Error('请重启电脑后再安装 DeepSeek Harness')
      state = await inspectForInstall(work)
      assertCurrent(work)
    }
    const { current, runtime } = state
    if (runtime.node === null) {
      if (runtime.missingNpm) throw new Error('未找到与 Node.js 配套的 npm，请重新安装 Node.js 并保留 npm 组件后再试')
      throw new Error('DeepSeek Harness 需要 Node.js 24.22.3 以上的 24 系列，或 26.13.1 及以上版本')
    }
    if (current) return { installedVersion: current.version, nodeVersion: runtime.version, ready: true }
    const { node: nodeExecutable, npmExecutable } = runtime
    const installed = await context.withDownloadAcceleration(null, async () => {
      assertCurrent(work)
      // 下载线路启用后，系统会把自动策略切到官方源优先。
      const networkRegion = (await deps.inspectNetworkRegion?.()) ?? 'unknown'
      assertCurrent(work)
      return ensureHarnessInstallation({
        ...location(), nodeExecutable, npmExecutable, networkRegion, signal: work.signal, onStep,
        registryMetadataFetch: context.registryMetadataFetch, executeCommand: context.executeCommand,
        resolveSubprocessProxyEnvironment: context.resolveSubprocessProxyEnvironment,
        probeLoopbackProxy: context.serviceOptions.probeLoopbackProxy,
        onProgress: (progress) => {
          if (!target.isDestroyed()) target.send('harness:install-progress', progress)
        },
      })
    })
    assertCurrent(work)
    return { installedVersion: installed.version, nodeVersion: runtime.version, ready: true }
  }

  async function install(
    work: QueuedAccountWork, target: RendererMessageTarget, waitNotice?: InstallationQueueWaitNotice,
  ): Promise<HarnessRuntimeStatus> {
    assertCurrent(work)
    const status = await installationQueue.enqueue('runtime:harness', () => work.run(async () => {
      const started = Date.now()
      const log = (step: string, message: string, detail?: Record<string, unknown>) => {
        try {
          context.runtimeLog?.log(step === 'failed' ? 'warn' : 'info', 'install', 'harness.install.' + step,
            'DeepSeek Harness ' + message, { elapsedMs: Math.max(0, Date.now() - started), ...detail })
        } catch {
          // A log failure must never interrupt an in-progress rollback.
        }
      }
      const messages = {
        manifest: '正在获取安装清单', download: '正在下载', verify: '正在核对安装文件',
        replace: '正在替换安装目录', retry: '正在重试本地操作',
      }
      log('start', '开始安装')
      try {
        const result = await installInQueue(work, target, (step, detail) => {
          // 诊断导出保留正文和 stage，下载源只写固定的名称。
          const source = detail && 'source' in detail ? `（${detail.source}）` : ''
          log(step, messages[step] + source, detail)
        })
        log('ready', '安装完成', { version: result.installedVersion })
        return result
      } catch (error) {
        if (work.signal.aborted || !work.isCurrent()) {
          log('cancelled', '已停止安装')
        } else {
          // Errors from the runtime and npm can contain private paths. Log only the classified outcome.
          const failure = classifyInstallFailure(error)
          log('failed', failure.restart ? restartMessage : installFailureMessages[failure.kind],
            { reason: failure.restart ? 'needs-restart' : failure.kind })
        }
        throw error
      }
    }), { signal: work.signal, waitNotice })
    // 双击会复用同一安装任务，但每个调用方都要核对自己的租约。
    assertCurrent(work)
    return status
  }

  function launch<T>(work: QueuedAccountWork, start: (runtime: HarnessRuntimeLaunch) => Promise<T>): Promise<T> {
    return installationQueue.enqueue('cli:launch:harness:' + ++launchSequence, () => work.run(async () => {
      assertCurrent(work)
      const { node } = await resolveNode(work)
      assertCurrent(work)
      const installed = await inspectHarnessInstallation(location())
      assertCurrent(work)
      if (!node || !installed) throw new Error('请先安装或修复 DeepSeek Harness')
      return start({ ...installed, nodeExecutable: node })
    }), { signal: work.signal })
  }

  function configure<T>(work: QueuedAccountWork, change: () => Promise<T>): Promise<T> {
    return installationQueue.enqueue('cli:configure:harness:' + ++launchSequence, () => work.run(async () => {
      assertCurrent(work)
      const result = await change()
      assertCurrent(work)
      return result
    }), { signal: work.signal })
  }

  return { inspect, install, launch, configure }
}
