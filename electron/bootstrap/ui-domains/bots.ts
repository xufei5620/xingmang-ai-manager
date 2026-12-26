import { app, dialog, safeStorage, shell } from 'electron'
import os from 'node:os'
import { createBotStore } from '../../bots/bot-store'
import { createBotsService } from '../../bots/bots-service'
import type { CompanionDomainService } from '../../bots/contract'
import { printHtml } from '../../print-page-window'
import { createWebReader } from '../../bots/web-reader'
import { realmForExplicitSite } from '../../realm-account'
import { inspectStartAtLogin } from '../../start-at-login'
import { inspectCurrentWindowsProcessAdministrator } from '../../windows-elevation'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'
import { resolveAccountSiteId, resolveUnattendedParts } from './unattended'

/** 星芒自己放东西的地方，不让 Bot 去整理。 */
function readOwnFolders(environment: UiDomainEnvironment): readonly string[] {
  const folders = [environment.userDataDirectory, app.getPath('userData')]
  try {
    folders.push(environment.currentBusiness().aiOutputPlacement.root)
  } catch {
    // 没登录时还没有作品文件夹，登录后再读一次。
  }
  return [...new Set(folders)]
}

export function createBotsRuntime(environment: UiDomainEnvironment): UiDomainRuntime<CompanionDomainService> {
  const { platform, runtimeLog, mainWindow } = environment
  const accountListeners = new Set<() => void>()
  /** 没查出来之前、查不出来的，都当作是管理员身份：宁可先不整理。 */
  let elevated = platform === 'win32' || process.getuid?.() === 0
  const elevationChecked = platform === 'win32'
    ? inspectCurrentWindowsProcessAdministrator().then((administrator) => { elevated = administrator }, (error) => runtimeLog.exception('main', 'bots.elevation.failed', error))
    : Promise.resolve()

  const service = createBotsService({
    ...resolveUnattendedParts(environment),
    store: createBotStore({ userDataPath: environment.userDataDirectory, storage: safeStorage }),
    web: createWebReader(),
    currentAccount() {
      const lease = environment.readAccountLease()
      return lease && { lease, owner: { realmId: realmForExplicitSite(resolveAccountSiteId(lease)), userId: String(lease.userId) } }
    },
    onAccountChanged(listener) {
      accountListeners.add(listener)
      return () => { accountListeners.delete(listener) }
    },
    folders: { platform, home: os.homedir(), get ownFolders() { return readOwnFolders(environment) } },
    places: { downloads: app.getPath('downloads'), desktop: app.getPath('desktop') },
    documents: app.getPath('documents'),
    isElevated: () => elevated,
    async chooseFolder() {
      const window = mainWindow()
      const choice: Electron.OpenDialogOptions = { title: '选择文件夹', properties: ['openDirectory'] }
      const { canceled, filePaths } = window ? await dialog.showOpenDialog(window, choice) : await dialog.showOpenDialog(choice)
      return canceled ? null : filePaths[0] ?? null
    },
    async openPath(target) {
      if (await shell.openPath(target) !== '') throw new Error('系统没有打开这个位置')
    },
    openExternal: (url) => shell.openExternal(url),
    printHtml: (html) => printHtml(html, mainWindow()),
    startsWithComputer: () => inspectStartAtLogin({ app, platform, executablePath: process.execPath, env: process.env }),
    log: ({ level, message }) => runtimeLog.log(level, 'main', 'bots.failed', message),
  })
  void Promise.all([environment.accountSessionReady, elevationChecked]).then(() => service.start(), () => undefined)

  return {
    service,
    accountChanged: () => { for (const listener of [...accountListeners]) listener() },
    transitionSettled: () => { void service.start() },
    resumed: () => service.wake(),
    activeWork() {
      const { asking, moving } = service.activeWork()
      return [{ label: 'Bot', count: asking, mayCost: true }, { label: '文件整理', count: moving, mayCost: false }]
    },
    prepareToQuit: () => service.dispose(),
    dispose: () => { void service.dispose() },
  }
}
