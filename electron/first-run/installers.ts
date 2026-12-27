import type { QueuedAccountWork } from '../account-work-gate'
import { keepForward, progressChange } from '../agents/install-progress'
import type { AgentToolTarget } from '../agents/tool-facts'
import { supportsHarnessNode } from '../harness-node-version'
import type { HarnessRuntimeService } from '../harness-runtime-service'
import type { InstallCancellationOutcome } from '../install-cancellation'
import type { ActiveProviderId } from '../catalog'
import type { RendererMessageTarget } from '../system-service'
import type { ToolInstallProgress } from '../tool-install-board'
import type { AgentInstallStep } from '../ui-bridge/core/agents-contract'
import type { FirstRunInstallPhase } from '../ui-bridge/core/first-run-contract'

export interface FirstRunInstallProgress {
  readonly phase: Extract<FirstRunInstallPhase, 'checking' | 'queued' | 'installing-runtime' | 'installing-tool' | 'verifying'>
  readonly step?: AgentInstallStep
  readonly percent?: number | null
  /** 不给就跟上一条一样。 */
  readonly cancellable?: boolean
}

/** 一家工具怎么装。都用现成的安装服务，这里只把它们的进度翻成首页那几个阶段。 */
export interface FirstRunInstaller {
  /** 接下来会不会弹系统授权窗口。会的话先在首页说清楚，等客户点「继续安装」。 */
  needsElevation(): Promise<boolean>
  /** 装之前要客户先点头的才给。点了「取消」就不装，停在「安装」按钮。 */
  confirmInstall?(): Promise<boolean>
  install(options: { signal: AbortSignal; onProgress(progress: FirstRunInstallProgress): void }): Promise<void>
  /** 问安装服务现在还停不停得下来。没有这一项的，`signal` 一叫就停。 */
  cancel?(): InstallCancellationOutcome
}

/** 排队、走到哪一步，换成首页的那几个阶段。 */
export function toFirstRunProgress({ kind, step, percent }: Pick<ToolInstallProgress, 'kind' | 'step' | 'percent'>): FirstRunInstallProgress {
  const phase = kind === 'waiting' ? 'queued' : step === 'runtime' || step === 'cancelling' ? 'installing-runtime' : step === 'configure' ? 'verifying' : 'installing-tool'
  return { phase, step, percent }
}

/** 安装服务的原话由「AI 智能体」那一套翻译，同一次安装两页说的才是同一步。 */
function progressTarget(tool: AgentToolTarget, onProgress: (progress: FirstRunInstallProgress) => void): RendererMessageTarget {
  let reached: AgentInstallStep = 'runtime'
  return {
    isDestroyed: () => false,
    send(channel, payload) {
      const reported = progressChange(tool, channel, payload)
      const change = reported && keepForward(reached, reported)
      if (!change?.kind || !change.step) return
      reached = change.step
      const progress = toFirstRunProgress({ kind: change.kind, step: change.step, percent: change.percent ?? null })
      onProgress(change.cancellable === undefined ? progress : { ...progress, cancellable: change.cancellable })
    },
  }
}

export function createHarnessInstaller(options: {
  readonly harness: Pick<HarnessRuntimeService, 'inspect' | 'install'>
  readonly platform: NodeJS.Platform
}): FirstRunInstaller {
  return {
    async needsElevation() {
      // 只有 Windows 上装 Node.js 才弹授权窗口，Mac 和 Linux 装在自己的文件夹里。
      if (options.platform !== 'win32') return false
      return !supportsHarnessNode((await options.harness.inspect()).nodeVersion)
    },
    async install({ signal, onProgress }) {
      signal.throwIfAborted()
      // 装的是整台电脑的东西，不算账号工作：系统安装程序停不下来，算进去的话换账号要陪它等到超时。
      // 换账号由 first-run-service 的 quiesce 用 signal 叫停。
      const work: QueuedAccountWork = { signal, run: (operation) => operation(), isCurrent: () => !signal.aborted }
      onProgress({ phase: 'checking', step: 'runtime' })
      await options.harness.install(work, progressTarget({ kind: 'deepseek' }, onProgress), {
        waiting: () => onProgress(toFirstRunProgress({ kind: 'waiting', step: 'runtime', percent: null })),
        started: () => onProgress(toFirstRunProgress({ kind: 'running', step: 'runtime', percent: null })),
      })
    },
  }
}

export function createCliInstaller(options: {
  readonly provider: ActiveProviderId
  readonly installCli: (provider: ActiveProviderId, target: RendererMessageTarget) => Promise<void>
  readonly needsElevation: () => Promise<boolean>
  readonly confirmInstall?: () => Promise<boolean>
  readonly cancel: (provider: ActiveProviderId) => InstallCancellationOutcome
}): FirstRunInstaller {
  return {
    needsElevation: options.needsElevation,
    cancel: () => options.cancel(options.provider),
    ...(options.confirmInstall ? { confirmInstall: options.confirmInstall } : {}),
    async install({ signal, onProgress }) {
      signal.throwIfAborted()
      onProgress({ phase: 'checking', step: 'runtime' })
      const target = progressTarget({ kind: 'cli', provider: options.provider }, onProgress)
      const cancel = () => options.cancel(options.provider)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        await options.installCli(options.provider, target)
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    },
  }
}
