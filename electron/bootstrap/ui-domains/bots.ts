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
      // 系统给的原因里可能带着完整路径，不往外传。
      await externalShell().openPath(target).catch(() => { throw new Error('系统没有打开这个位置') })
    },
    openExternal: (url) => externalShell().openExternal(url),
    printHtml: (html) => printHtml(html, mainWindow()),
    startsWithComputer: () => inspectStartAtLogin({ app, platform, executablePath: process.execPath, env: process.env }),
    log: ({ level, message }) => runtimeLog.log(level, 'main', 'bots.failed', message),
  })
  void Promise.all([environment.accountSessionReady, elevationChecked]).then(() => service.start(), () => undefined)

  // 还没运行过、已经在等客户的没有时间可写，记第一次看见它的时候。
  const seenAt = new Map<string, string>()
  function firstSeen(id: string): string {
    const at = seenAt.get(id) ?? new Date().toISOString()
    seenAt.set(id, at)
    return at
  }

  return {
    service,
    accountChanged: () => { for (const listener of [...accountListeners]) listener() },
    transitionSettled: () => { void service.start() },
    resumed: () => service.wake(),
    messages: {
      read: async () => buildBotMessages(unwrapMessages(await service.getOverview()), firstSeen),
      subscribe: (listener) => service.subscribe((event) => { if (event.type === 'overview-changed') listener(buildBotMessages(event.overview, firstSeen)) }),
    },
    activeWork() {
      const { asking, moving } = service.activeWork()
      return [{ label: 'Bot', count: asking, mayCost: true }, { label: '文件整理', count: moving, mayCost: false }]
    },
    prepareToQuit: () => service.dispose(),
    dispose: () => { void service.dispose() },
  }
}
