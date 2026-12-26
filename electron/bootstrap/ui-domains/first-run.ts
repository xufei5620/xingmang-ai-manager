import os from 'node:os'
import path from 'node:path'
import { dialog, shell } from 'electron'
import { readDiskSpace, tightestDiskSpace } from '../../disk-space'
import { createFirstRunArtifacts } from '../../first-run/artifacts'
import type { FirstRunProvider } from '../../first-run/default-tool'
import { createFirstRunDispatcher, type FirstRunChatPort, type FirstRunToolReadiness } from '../../first-run/dispatch'
import { createFirstRunService } from '../../first-run/first-run-service'
import { createCliInstaller, createHarnessInstaller, askUntilAccepted, type FirstRunInstaller } from '../../first-run/installers'
import { createFirstRunMetrics } from '../../first-run/metrics'
import { createUpgradeNotice } from '../../first-run/upgrade-notice'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { FirstRunDomainService } from '../../ui-bridge/core/first-run-contract'
import { buildElevatedInstallPrompt } from '../elevated-install-prompt'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** 对话服务和工具密钥那两边还没有的几样。都接上了才能登记到 registry.ts。 */
export interface FirstRunPorts {
  /** 首页对话服务。这里只借它新建对话和发送，不另起一份。 */
  readonly chat: FirstRunChatPort & {
    listProviders(lease: UiAccountLease): Promise<readonly FirstRunProvider[]>
    /** 客户自己选过的默认工具，和最新一条对话用的那一家。没有就是 null。 */
    getProviderHistory(lease: UiAccountLease): Promise<{ readonly chosen: string | null; readonly newest: string | null }>
    /** 换账号以后恢复好了没有：从 `quiesce()` 一开始就算没好，到 `accountSwitched()` 做完才算好，没换成的那次也一样。平时立刻回。 */
    whenReady(): Promise<void>
    saveDefaultProvider(lease: UiAccountLease, providerId: string): Promise<void>
  }
  /** 等这一家的密钥写好。 */
  readonly whenToolReady: (providerId: string) => Promise<FirstRunToolReadiness>
  /** 别处装好、卸掉了工具，或者换了默认。 */
  readonly subscribeToolsChanged: (listener: () => void) => () => void
}

export function createFirstRunRuntime(environment: UiDomainEnvironment, ports: FirstRunPorts): UiDomainRuntime<FirstRunDomainService> {
  const { systemService, runtimeLog, platform, launch } = environment
  const harness = systemService.harnessRuntime

  const elevatedInstallPrompt = buildElevatedInstallPrompt({
    platform,
    windowsExecutionMode: systemService.windowsExecutionMode,
    async ask(options) {
      const window = environment.mainWindow()
      return (await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))).response
    },
  })
  // 两个命令行工具合用一份：同意过就都不再问。DeepSeek 由星芒自己起，不在终端里用，不问。
  const confirmInstall = elevatedInstallPrompt && askUntilAccepted(elevatedInstallPrompt)

  const installers: Readonly<Record<string, FirstRunInstaller>> = {
    dsh: createHarnessInstaller({ harness, platform }),
    codex: createToolInstaller('codex'),
    claude: createToolInstaller('claude'),
  }

  function createToolInstaller(provider: 'codex' | 'claude'): FirstRunInstaller {
    return createCliInstaller({
      provider,
      installCli: (id, target) => systemService.installCli(id, target),
      cancel: (id) => { systemService.cancelCliInstall(id) },
      ...(confirmInstall ? { confirmInstall } : {}),
      // 只有 Windows 上还没有 Node.js 时才会弹系统授权窗口。
      needsElevation: async () => platform === 'win32' && (await harness.inspect()).nodeVersion === null,
    })
  }

  const upgradeNotice = createUpgradeNotice({
    filePath: path.join(environment.userDataDirectory, 'first-run', 'upgrade-notice.json'),
    currentVersion: launch.currentVersion,
    installedRelease: launch.installedRelease,
    links: [{ linkId: 'tool-settings', kind: 'legacy-cli-config', label: '安装配置', displayLocation: 'AI 智能体' }],
    rollbackTargetVersion: null,
    onWriteFailure: (error) => runtimeLog.exception('main', 'first_run.upgrade_notice_failed', error),
  })

  const host = createFirstRunService({
    // 换账号期间的停和续由服务自己管（quiesce、transitionSettled），这里要的是当前登录本身。
    getLease: () => environment.readAccountLease(),
    listProviders: (lease) => ports.chat.listProviders(lease),
    readProfile: async (lease) => {
      const { chosen, newest } = await ports.chat.getProviderHistory(lease)
      return { customerKind: launch.hadPriorRun ? 'returning' : 'new', explicitDefaultProviderId: chosen, lastUsedProviderId: newest }
    },
    whenChatReady: () => ports.chat.whenReady(),
    saveExplicitDefault: (lease, providerId) => ports.chat.saveDefaultProvider(lease, providerId),
    installerFor: (providerId) => (Object.hasOwn(installers, providerId) ? installers[providerId] : null),
    readInstallDiskSpace: async () => tightestDiskSpace(await Promise.all(
      [os.tmpdir(), environment.userDataDirectory].map((target) => readDiskSpace(target)),
    )),
    dispatch: createFirstRunDispatcher({
      chat: ports.chat,
      // 第一版不收附件，界面上也没有上传入口；带了就不发，不能少带一个还照样扣钱。
      resolveAttachments: (ids) => (ids.length === 0 ? [] : null),
      whenToolReady: ports.whenToolReady,
    }),
    upgradeNotice,
    artifacts: createFirstRunArtifacts({
      async openPath(filePath) {
        if (await shell.openPath(filePath)) throw new Error('系统没有打开这个文件')
      },
      showItemInFolder: (filePath) => shell.showItemInFolder(filePath),
    }),
    metrics: createFirstRunMetrics({
      now: () => performance.now(),
      log: (event, message, detail) => runtimeLog.log('info', 'main', event, message, detail),
    }),
    log: (level, event, message, detail) => runtimeLog.log(level, 'main', event, message, detail),
  })

  function refreshTools(): void {
    void host.onToolsChanged().catch((error: unknown) => runtimeLog.exception('main', 'first_run.refresh_failed', error))
  }

  const unsubscribe = ports.subscribeToolsChanged(refreshTools)

  return {
    service: host.service,
    quiesce: () => host.quiesce(),
    accountChanged: ({ userChanged }) => host.onAccountChanged({ userChanged }),
    transitionSettled: () => host.transitionSettled(),
    online: refreshTools,
    // 正在装的由安装队列那一问管，这里再报就要连问两次。
    activeWork() {
      const message = host.pendingMessage()
      return message ? [{ label: '待发送消息', count: 1, mayCost: false, message }] : []
    },
    prepareToQuit: () => upgradeNotice.whenSaved(),
    dispose() {
      unsubscribe()
      host.dispose()
    },
  }
}
