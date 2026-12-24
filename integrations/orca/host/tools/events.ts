import { ipcEventChannels } from '../../../../electron/ipc-contract'
import type { RendererMessageTarget, SystemService } from '../../../../electron/system-service'
import { createLocalAntigravityConnection } from './antigravity-connect'
import { guardAntigravityInstall } from './antigravity-guard'
import type { OrcaToolsOptions } from './index'
import type { LocalInventory } from './local-inventory'

const progressChannels = new Set<string>([
  ipcEventChannels.onNodeRuntimeInstallProgress, ipcEventChannels.onInstallProgress,
  ipcEventChannels.onCodexDesktopInstallProgress, ipcEventChannels.onCodexDesktopLaunchProgress,
  ipcEventChannels.onExternalClientInstallProgress, ipcEventChannels.onExternalClientLaunchProgress,
  ipcEventChannels.onAntigravityInstallProgress,
])

export function createPanelProgressTarget(
  sender: RendererMessageTarget,
  onToolEvent: OrcaToolsOptions['onToolEvent'],
  closed: () => boolean,
): RendererMessageTarget {
  if (!onToolEvent) return sender
  return {
    isDestroyed: () => closed() || sender.isDestroyed(),
    send(channel, payload) {
      if (!closed() && !sender.isDestroyed() && progressChannels.has(channel)) onToolEvent(channel, payload)
    },
  }
}

/** A crashed panel can be remounted while a native installer still owns files. Keep its queue exclusive. */
export async function waitForToolOperations(
  accountWork: Pick<OrcaToolsOptions['accountWork'], 'whenIdle'>,
  service: Pick<SystemService, 'inspectInstallationQueue' | 'onInstallationQueueChange'>,
): Promise<void> {
  await accountWork.whenIdle()
  const snapshot = service.inspectInstallationQueue()
  if (!snapshot.activeKeys.length && !snapshot.pendingKeys.length) return
  await new Promise<void>((resolve) => {
    const unsubscribe = service.onInstallationQueueChange(({ activeKeys, pendingKeys }) => {
      if (activeKeys.length || pendingKeys.length) return
      unsubscribe()
      resolve()
    })
  })
}

/** Preserve the original queue and its cancellation handles. Only the recipient of progress changes. */
export function createPanelToolService(
  source: SystemService,
  options: Pick<OrcaToolsOptions, 'accountWork' | 'onToolEvent'> & { userHome: string; localInventory?: LocalInventory },
  assertCanInstall: () => Promise<void>,
  closed: () => boolean,
): SystemService {
  const { onToolEvent, accountWork, localInventory } = options
  const forward = (sender: RendererMessageTarget) => createPanelProgressTarget(sender, onToolEvent, closed)
  // The host must not switch users between eligibility, the queued download and Antigravity's key setup.
  function install<T>(run: () => Promise<T>): Promise<T> {
    return accountWork.run(async () => {
      await assertCanInstall()
      if (closed()) throw new Error('星芒工具服务已关闭。')
      return run()
    })
  }
  const antigravity = source.antigravity
  const official = () => source.readStoredConfig().antigravityOfficial === true
  return {
    ...source,
    ...(localInventory ? {
      scanSystem: async (...args: Parameters<SystemService['scanSystem']>) => localInventory.system(await source.scanSystem(...args)),
    } : {}),
    // Opening the guide must not activate the legacy route/key follow or seed
    // another client. Single-client inspection only reads the installation.
    scanExternalClients: () => Promise.all([
      source.scanExternalClient('claudeDesktop'), source.scanExternalClient('workbuddy'),
    ]),
    // Node has no eligibility check in the shared handler. Keep both installs inside the
    // account gate and leave cancelCliInstall on the native queue so it can interrupt a pending job.
    installNodeRuntime: (sender) => install(() => source.installNodeRuntime(forward(sender))),
    installCli: (provider, sender) => install(() => source.installCli(provider, forward(sender))),
    installCodexDesktop: (sender, request) => install(() => source.installCodexDesktop(forward(sender), request)),
    launchCodexDesktop: (mode, sender, input) => source.launchCodexDesktop(mode, forward(sender), input),
    installExternalClient: (tool, sender, request) => install(() => source.installExternalClient(tool, forward(sender), request)),
    launchExternalClient: (tool, sender) => source.launchExternalClient(tool, sender && forward(sender)),
    ...(antigravity ? {
      antigravity: {
        ...antigravity,
        ...(localInventory ? { inspect: async () => localInventory.antigravity(await antigravity.inspect()) } : {}),
        switchSource: createLocalAntigravityConnection(antigravity, { ...options, official, closed }),
        install: (target, resolve, report) => install(async () => {
          const guarded = await guardAntigravityInstall(options.userHome, official, resolve, undefined, antigravity.inspect)
          if (closed()) throw new Error('星芒工具服务已关闭。')
          return antigravity.install(target, guarded, onToolEvent
            ? (progress) => { if (!closed()) onToolEvent(ipcEventChannels.onAntigravityInstallProgress, progress) }
            : report)
        }),
      },
    } : {}),
  }
}
