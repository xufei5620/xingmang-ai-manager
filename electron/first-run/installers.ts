import type { QueuedAccountWork } from '../account-work-gate'
import { supportsHarnessNode } from '../harness-node-version'
import type { HarnessRuntimeService } from '../harness-runtime-service'
import { isRecord } from '../input-guards'
import { installationQueueWaitingMessage } from '../installation-queue-copy'
import type { ProviderId } from '../catalog'
import type { RendererMessageTarget } from '../system-service'
import type { FirstRunInstallPhase } from '../ui-bridge/core/first-run-contract'

export interface FirstRunInstallProgress {
  readonly phase: Extract<FirstRunInstallPhase, 'checking' | 'queued' | 'installing-runtime' | 'installing-tool' | 'verifying'>
  readonly percent?: number | null
}

/** 一家工具怎么装。都用现成的安装服务，这里只把它们的进度翻成首页那几个阶段。 */
export interface FirstRunInstaller {
  /** 接下来会不会弹系统授权窗口。会的话先在首页说清楚，等客户点「继续安装」。 */
  needsElevation(): Promise<boolean>
  /** 装之前要客户先点头的才给。点了「取消」就不装，停在「安装」按钮。 */
  confirmInstall?(): Promise<boolean>
  install(options: { signal: AbortSignal; onProgress(progress: FirstRunInstallProgress): void }): Promise<void>
}

/** 同意过一次就不再问；弹框还开着又来一次的，等同一个答案，不弹第二个。拒绝了不记，客户自己再点「安装」时再问。 */
export function askUntilAccepted(ask: () => Promise<boolean>): () => Promise<boolean> {
  let accepted = false
  let asking: Promise<boolean> | null = null
  return async () => {
    if (accepted) return true
    asking ??= ask().finally(() => { asking = null })
    accepted = await asking
    return accepted
  }
}

function percentOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.min(100, Math.max(0, value))) : null
}

function progressTarget(onMessage: (channel: string, payload: Record<string, unknown>) => void): RendererMessageTarget {
  return {
    isDestroyed: () => false,
    send(channel, payload) {
      if (isRecord(payload)) onMessage(channel, payload)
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
      onProgress({ phase: 'checking' })
      const target = progressTarget((channel, payload) => {
        if (channel !== 'runtime:node-install-progress') return
        if (payload.phase === 'complete') onProgress({ phase: 'installing-tool' })
        else onProgress({ phase: 'installing-runtime', percent: payload.phase === 'downloading' ? percentOf(payload.percent) : null })
      })
      // 装工具那一段没有自己的进度，运行环境已经合格时直接说在装工具。
      if (supportsHarnessNode((await options.harness.inspect()).nodeVersion)) onProgress({ phase: 'installing-tool' })
      await options.harness.install(work, target, {
        waiting: () => onProgress({ phase: 'queued' }),
        started: () => onProgress({ phase: 'installing-tool' }),
      })
    },
  }
}

export function createCliInstaller(options: {
  readonly provider: ProviderId
  readonly installCli: (provider: ProviderId, target: RendererMessageTarget) => Promise<void>
  readonly needsElevation: () => Promise<boolean>
  readonly confirmInstall?: () => Promise<boolean>
  readonly cancel: (provider: ProviderId) => void
}): FirstRunInstaller {
  return {
    needsElevation: options.needsElevation,
    ...(options.confirmInstall ? { confirmInstall: options.confirmInstall } : {}),
    async install({ signal, onProgress }) {
      signal.throwIfAborted()
      onProgress({ phase: 'checking' })
      const target = progressTarget((channel, payload) => {
        if (channel === 'runtime:node-install-progress' && payload.phase !== 'complete') {
          onProgress({ phase: 'installing-runtime', percent: payload.phase === 'downloading' ? percentOf(payload.percent) : null })
        }
        if (channel !== 'cli:install-progress' || payload.provider !== options.provider) return
        if (payload.message === installationQueueWaitingMessage) onProgress({ phase: 'queued' })
        else if (payload.stage === 'final-check' || payload.stage === 'verify') onProgress({ phase: 'verifying' })
        else if (payload.state === 'started' || payload.state === 'output') onProgress({ phase: 'installing-tool', percent: percentOf(payload.percent) })
      })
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
