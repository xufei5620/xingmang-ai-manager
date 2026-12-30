import { app, dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAgentsService, type ExpiredKeyChoice } from '../../agents/agents-service'
import { createMacCodexSettings, readToolSettings } from '../../agents/codex-settings'
import { createDeepSeekDesktop } from '../../agents/deepseek-desktop'
import { launchDeepSeekTerminal } from '../../agents/deepseek-terminal'
import { createHostOperations } from '../../agents/host-operations'
import { probeMacosCodexLaunchTime } from '../../macos-codex-app'
import { createExternalShellLauncher } from '../../system-shell'
import { resolveSharedElevatedInstallPrompt } from '../elevated-install-prompt'
import { buildInstallNotice } from '../install-notice'
import { closeToolInstalls, readInstallDiskSpace, resolveToolInstalls } from '../tool-installs'
import type { AgentsDomainService } from '../../ui-bridge/core/agents-contract'
import { createInstallFailureObserver } from '../../usage-stats'
import { toolInstallWorkLabel, type UiDomainEnvironment, type UiDomainRuntime } from './types'

// 顺序就是按钮的顺序；Esc、关掉弹框都算取消。
const accountChoices: readonly ExpiredKeyChoice[] = ['replace', 'keep', 'cancel']

export function createAgentsRuntime(environment: UiDomainEnvironment): UiDomainRuntime<AgentsDomainService> {
  const { systemService, hostOptions } = environment
  // 换线路要的备份、自动写密钥、Antigravity 跟账号都在这一步接上，所以打开软件就建，不等客户进这一页。
  const operations = createHostOperations(hostOptions, environment.accountSessionReady, confirmDeepSeekSwitch, environment.userDataDirectory)
  const setup = systemService.accountToolSetup
  const shell = hostOptions.externalShell ?? createExternalShellLauncher()
  async function ask(options: MessageBoxOptions): Promise<number> {
    const window = environment.mainWindow()
    return (await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))).response
  }
  async function confirmDeepSeekSwitch(): Promise<boolean> {
    const account = environment.captureAccount()
    if (!account || !environment.mainWindow()) return false
    const name = account.lease.siteId === 'xm' ? '星芒账号' : '当前账号'
    const balance = account.lease.siteId === 'xm' ? '星芒余额' : '当前账号余额'
    const answer = await ask({
      type: 'question',
      title: '切换账号来源',
      message: `要将 Codex 切换到${name}吗？`,
      detail: `Codex 命令行和桌面端正在使用你自己的 DeepSeek 开放平台密钥。切换后，两端的用量将从${balance}扣除。切换前会自动备份，想换回来，可在「设置 › 数据隐私」中点「查看备份」还原。`,
      buttons: ['取消', `切换到${name}`],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    return answer === 1 && account.isCurrent()
  }
  const confirmElevatedInstall = resolveSharedElevatedInstallPrompt(systemService, {
    platform: environment.platform, windowsExecutionMode: systemService.windowsExecutionMode, ask,
  })
  const installs = resolveToolInstalls(environment)
  const agents = createAgentsService({
    platform: environment.platform,
    deepSeekDesktop: createDeepSeekDesktop({
      platform: environment.platform,
      userHome: hostOptions.providerRoots?.userHome,
      macTranslated: environment.platform === 'darwin' && app.runningUnderARM64Translation,
      windowsExecutionMode: systemService.windowsExecutionMode,
      enqueue: launch => systemService.enqueueDeepSeekDesktopLaunch(launch),
      enqueueChange: systemService.enqueueDeepSeekDesktopChange,
    }),
    async openDeepSeekTerminal(workspace, isCurrent, verify) {
      const work = environment.accountWork.queue()
      try {
        await systemService.harnessRuntime.launch(work, async (runtime) => {
          await verify?.()
          await launchDeepSeekTerminal(runtime, {
            platform: environment.platform, windowsExecutionMode: systemService.windowsExecutionMode ?? 'trusted-only',
            workspace, isCurrent: () => isCurrent() && work.isCurrent(),
          })
        })
      } finally {
        work.release()
      }
    },
    readSettings: provider => readToolSettings(provider, hostOptions.providerRoots),
    macCodexLaunchTime: probeMacosCodexLaunchTime,
    macCodexSettings: createMacCodexSettings(environment.userDataDirectory, hostOptions.providerRoots),
    homeDirectory: hostOptions.providerRoots?.userHome ?? os.homedir(),
    launchChoiceDirectory: path.join(environment.userDataDirectory, 'tool-launch-choices'),
    inspectExternalClient: tool => systemService.scanExternalClient(tool),
    readWorkBuddyOwnModels: () => systemService.readWorkBuddyOwnModels(),
    operations,
    system: {
      scan: (force) => systemService.scanSystem(force),
      ...(systemService.workbenchInstall ? { cliInstalled: systemService.workbenchInstall.installed } : {}),
      officialProviders: () => systemService.readStoredConfig().officialProviders ?? [],
      ...(systemService.subscribeToolsChanged ? { subscribeToolsChanged: systemService.subscribeToolsChanged } : {}),
      harness: systemService.harnessRuntime,
      ...(setup ? { toolSetup: setup } : {}),
    },
    installs,
    readInstallDiskSpace: () => readInstallDiskSpace(environment.userDataDirectory),
    captureAccount: environment.captureAccount,
    resolveConversationWorkspace: environment.resolveConversationWorkspace,
    beginAccountWork: () => environment.accountWork.queue(),
    windowTarget: () => environment.mainWindow()?.webContents ?? null,
    ...(confirmElevatedInstall ? { confirmElevatedInstall } : {}),
    async confirmAnotherAccount(toolName) {
      const response = await ask({
        type: 'question',
        title: '确认使用的账号',
        message: `${toolName} 正在使用另一个账号`,
        detail: '选「照旧打开」会继续使用另一个账号的额度。星芒会为当前账号记住这次选择，工具换了账号或来源后会重新询问。您也可以随时在「AI 智能体」里切换。',
        buttons: ['换成当前账号并打开', '照旧打开', '取消'],
        defaultId: 2,
        cancelId: 2,
        noLink: true,
      })
      return accountChoices[response] ?? 'cancel'
    },
    async confirmExpiredKey(toolName) {
      const options: MessageBoxOptions = {
        type: 'question',
        title: '更换密钥',
        message: `${toolName} 的密钥已到期`,
        detail: `更换后，${toolName} 将使用当前账号的新密钥，其他设置不变。`,
        buttons: ['更换并打开', '直接打开', '取消'],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      }
      const response = await ask(options)
      return accountChoices[response] ?? 'cancel'
    },
    async openDirectory(directory) {
      // 只打开文件夹。路径来自检测结果，这里再确认一次它不是能运行的文件。
      if (!path.isAbsolute(directory) || !(await fs.promises.stat(directory)).isDirectory()) throw new Error('安装位置不是文件夹')
      await shell.openPath(directory)
    },
    onInstallFinished: (finished) => { environment.notifyWhenAway(buildInstallNotice(finished)) },
    onInstallFailure: createInstallFailureObserver(hostOptions.observeOperation),
    runtimeLog: environment.runtimeLog,
  })
  let disposed = false
  const foreground = (_event: unknown, window: BrowserWindow): void => {
    setup?.foreground()
    if (window === environment.mainWindow()) agents.foreground()
  }
  app.on('browser-window-focus', foreground)
  // 历史账号的套餐是按密钥的分组扣的：买了、到期了，工具里的密钥要跟着换分组，不然接着扣余额。
  let subscriptions: string | null = null
  const unsubscribeBilling = environment.billing.service.subscribe((event) => {
    if (event.type === 'account-scope-reset') subscriptions = null
    if (event.type !== 'subscription-changed') return
    const next = JSON.stringify(event.subscription.activeSubscriptions.map((row) => [row.id, row.groupName ?? '']).sort())
    const changed = next !== subscriptions && !(subscriptions === null && next === '[]')
    subscriptions = next
    // 用掉多少也会发这个事件，套餐没变就不用再核对一遍密钥。
    if (changed) setup?.subscriptionChanged()
  })
  void environment.accountSessionReady.then(() => {
    if (!disposed) setup?.start()
  })

  return {
    service: agents,
    quiesce: agents.stopUninstallChecks,
    accountChanged({ userChanged }) {
      setup?.accountChanged()
      agents.accountChanged(userChanged)
    },
    transitionSettled() {
      setup?.accountChanged()
      agents.accountSettled()
    },
    toolNoticed: () => agents.imageSkillChanged(),
    online: () => setup?.networkRecovered(),
    activeWork() {
      const count = agents.activeCount()
      return [{ label: toolInstallWorkLabel, count, mayCost: false, keepsRunning: count - agents.accountBoundCount() }]
    },
    prepareToQuit() {
      agents.stopUninstallChecks()
      return closeToolInstalls(installs)
    },
    quitAborted: () => installs.reopen(),
    dispose() {
      installs.close()
      disposed = true
      app.removeListener('browser-window-focus', foreground)
      unsubscribeBilling()
      agents.dispose()
      operations.dispose()
    },
  }
}
