import { app } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAgentsService } from '../../agents/agents-service'
import { createHostOperations } from '../../agents/host-operations'
import { createExternalShellLauncher } from '../../system-shell'
import type { AgentsDomainService } from '../../ui-bridge/core/agents-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

export function createAgentsRuntime(environment: UiDomainEnvironment): UiDomainRuntime<AgentsDomainService> {
  const { systemService, hostOptions } = environment
  // 换线路要的备份、自动写密钥、Antigravity 跟账号都在这一步接上，所以打开软件就建，不等客户进这一页。
  const operations = createHostOperations(hostOptions, environment.accountSessionReady)
  const setup = systemService.accountToolSetup
  const shell = hostOptions.externalShell ?? createExternalShellLauncher()
  const agents = createAgentsService({
    platform: environment.platform,
    homeDirectory: hostOptions.providerRoots?.userHome ?? os.homedir(),
    operations,
    system: {
      scan: (force) => systemService.scanSystem(force),
      officialProviders: () => systemService.readStoredConfig().officialProviders ?? [],
      ...(systemService.subscribeToolsChanged ? { subscribeToolsChanged: systemService.subscribeToolsChanged } : {}),
      harness: systemService.harnessRuntime,
      ...(setup ? { toolSetup: setup } : {}),
    },
    captureAccount: environment.captureAccount,
    beginAccountWork: () => environment.accountWork.queue(),
    windowTarget: () => environment.mainWindow()?.webContents ?? null,
    async openDirectory(directory) {
      // 只打开文件夹。路径来自检测结果，这里再确认一次它不是能运行的文件。
      if (!path.isAbsolute(directory) || !(await fs.promises.stat(directory)).isDirectory()) throw new Error('安装位置不是文件夹')
      await shell.openPath(directory)
    },
    runtimeLog: environment.runtimeLog,
  })
  let disposed = false
  const foreground = (): void => setup?.foreground()
  app.on('browser-window-focus', foreground)
  void environment.accountSessionReady.then(() => {
    if (!disposed) setup?.start()
  })

  return {
    service: agents,
    accountChanged({ userChanged }) {
      setup?.accountChanged()
      agents.accountChanged(userChanged)
    },
    transitionSettled() {
      setup?.accountChanged()
      agents.accountSettled()
    },
    online: () => setup?.networkRecovered(),
    activeWork: () => [{ label: '工具安装', count: agents.activeCount() }],
    dispose() {
      disposed = true
      app.removeListener('browser-window-focus', foreground)
      agents.dispose()
      operations.dispose()
    },
  }
}
