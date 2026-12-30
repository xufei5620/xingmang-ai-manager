import { app, dialog, safeStorage } from 'electron'
import os from 'node:os'
import { createBotStore } from '../../bots/bot-store'
import { createBotsService } from '../../bots/bots-service'
import type { CompanionDomainService } from '../../bots/contract'
import { buildBotMessages, unwrapMessages } from '../../message-center/source-messages'
import { printHtml } from '../../print-page-window'
import { createWebReader } from '../../bots/web-reader'
import { realmForExplicitSite } from '../../realm-account'
import { inspectStartAtLogin } from '../../start-at-login'
import { createExternalShellLauncher } from '../../system-shell'
import { inspectCurrentWindowsProcessAdministrator } from '../../windows-elevation'
import { createHiddenFilesReader } from '../../windows-hidden-files'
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

/** 搬去的那个盘没接上时，系统说不出这个文件夹在哪里。每次用到再问，盘接回来就能用。 */
function findSystemFolder(name: 'downloads' | 'desktop' | 'documents'): string | null {
  try {
    return app.getPath(name)
  } catch {
    return null
  }
}

export function createBotsRuntime(environment: UiDomainEnvironment): UiDomainRuntime<CompanionDomainService> {
  const { platform, runtimeLog, mainWindow } = environment
  const accountListeners = new Set<() => void>()
  /** 没查出来之前、查不出来的，都当作是管理员身份：宁可先不整理。 */
  let elevated = platform === 'win32' || process.getuid?.() === 0
  const elevationChecked = platform === 'win32'
    ? inspectCurrentWindowsProcessAdministrator().then((administrator) => { elevated = administrator }, (error) => runtimeLog.exception('main', 'bots.elevation.failed', error))
    : Promise.resolve()
  const brokeredShell = createExternalShellLauncher()
  const directShell = createExternalShellLauncher({ platform: 'linux' })
  /**
   * 用管理员身份运行时交给资源管理器去开：自己直接开，会把管理员权限带给客户的浏览器和表格软件。
   * 平常直接开，带逗号的文件名和网址资源管理器会认错。
   */
  function externalShell() {
    return elevated ? brokeredShell : directShell
  }

  const readHiddenFiles = createHiddenFilesReader()
  async function listHiddenFiles(folder: string): Promise<ReadonlySet<string>> {
    try {
      return await readHiddenFiles(folder)
    } catch (error) {
      // 系统给的原因里带着客户的文件夹，不写进日志。
      runtimeLog.log('warn', 'main', 'bots.hidden-files.failed', '没有读到隐藏文件清单，这次照列')
      throw error
    }
  }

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
    folders: { platform, home: os.homedir(), get ownFolders() { return readOwnFolders(environment) }, ...(platform === 'win32' && { listHiddenFiles }) },
    findPlace: findSystemFolder,
    findDocuments: () => findSystemFolder('documents'),
    isElevated: () => elevated,
    async chooseFolder(reason) {
      const window = mainWindow()
      // Mac 的选择窗口不显示标题，只显示 message。
      const choice: Electron.OpenDialogOptions = { title: reason ?? '选择文件夹', ...(reason !== undefined && { message: reason }), properties: ['openDirectory'] }
      const { canceled, filePaths } = window ? await dialog.showOpenDialog(window, choice) : await dialog.showOpenDialog(choice)
      return canceled ? null : filePaths[0] ?? null
    },
    async openPath(target) {
      // 系统给的原因里可能带着完整路径，不往外传。
      await externalShell().openPath(target).catch(() => { throw new Error('系统没有打开这个位置') })
    },
    openExternal: (url) => externalShell().openExternal(url),
    printHtml: (html) => printHtml(html, mainWindow()),
    startsWithComputer: () => inspectStartAtLogin({ app, platform, executablePath: process.execPath, env: process.env }),
    log: ({ level, message }) => runtimeLog.log(level, 'main', 'bots.failed', message),
  })
  void Promise.all([environment.accountSessionReady, elevationChecked]).then(() => service.start(), () => undefined)

  return {
    service,
    accountChanged: () => { for (const listener of [...accountListeners]) listener() },
    transitionSettled: () => { void service.start() },
    online: () => service.wake(),
    resumed: () => service.resumed(),
    messages: {
      read: async () => buildBotMessages(unwrapMessages(await service.getOverview())),
      subscribe: (listener) => service.subscribe((event) => { if (event.type === 'overview-changed') listener(buildBotMessages(event.overview)) }),
    },
    activeWork() {
      const { asking, moving, unsaved } = service.activeWork()
      return [
        { label: 'Bot', count: asking, mayCost: true }, { label: '文件整理', count: moving, mayCost: false },
        { label: 'Bot 回答', count: unsaved, mayCost: false, unsaved: true },
      ]
    },
    prepareToQuit: () => service.suspend(),
    quitAborted: () => service.reopen(),
    dispose: () => { void service.dispose() },
  }
}
