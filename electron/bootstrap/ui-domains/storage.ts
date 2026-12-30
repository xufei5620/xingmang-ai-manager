import os from 'node:os'
import { dialog } from 'electron'
import { createMediaStorageService } from '../../media-storage/media-storage-service'
import { unsavedWorks } from '../../quit-blocking-tasks'
import type { StorageDomainService } from '../../ui-bridge/core/storage-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

export function createStorageRuntime(environment: UiDomainEnvironment): UiDomainRuntime<StorageDomainService> {
  const { platform, runtimeLog, currentBusiness } = environment
  let disposed = false

  async function pickFolder(title: string): Promise<string | null> {
    const parent = environment.mainWindow()
    const options: Electron.OpenDialogOptions = { title, properties: ['openDirectory', 'createDirectory'] }
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : result.filePaths[0] ?? null
  }

  async function openDirectory(directory: string): Promise<void> {
    await environment.externalShell.openPath(directory).catch(() => { throw new Error('素材文件夹没有打开，请稍后重试。') })
  }

  // 只把已经提交、已经付过钱的作品取回来，不提交新的。换账号时由 main.ts 逐个叫停。
  function fetchWaiting(userId: number): void {
    const { videoService, chatVideoService, unsavedImages } = currentBusiness()
    const jobs = [videoService.resumeUser(userId), chatVideoService.resumeUser(userId), unsavedImages.flush(userId)]
    void Promise.allSettled(jobs).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') runtimeLog.exception('main', 'storage.fetch-waiting.failed', result.reason)
      }
    })
  }

  /** 硬盘满了或断开时，已经付过钱的作品只在内存里，退出就没了。后一个数是别的账号留下的，退出登录、换账号动不到。 */
  function countUnsaved(): [total: number, others: number] {
    const { generationDesk } = currentBusiness()
    const total = generationDesk.countUnsavedResults()
    try {
      const userId = total ? environment.captureAccount()?.lease.userId : undefined
      return [total, userId === undefined ? 0 : total - generationDesk.countUnsavedResults(userId)]
    } catch (error) {
      // 分不清是谁的也要提醒：宁可多说一句，不能因为分账号没分成就不提退出会丢。
      runtimeLog.exception('main', 'storage.count-unsaved.failed', error)
      return [total, 0]
    }
  }

  const host = createMediaStorageService({
    recovery: {
      takeOver: (userId) => currentBusiness().recovery.takeOver(userId),
      onDelivered: (userId, listener) => currentBusiness().recovery.onDelivered(userId, listener),
      chooseFirstRoot: (userId, directory) => currentBusiness().recovery.chooseFirstRoot(userId, directory),
      get mediaRoots() { return currentBusiness().recovery.mediaRoots },
    },
    getLease: () => environment.captureAccount()?.lease ?? null,
    choice: {
      platform, home: os.homedir(), userData: environment.userDataDirectory, env: process.env,
      get media() { return currentBusiness().recoveryMedia },
    },
    pickFolder, openDirectory,
    onFolderReady(userId) {
      fetchWaiting(userId)
      environment.mediaFolderReady?.(userId)
    },
    log(level, event, error) {
      if (error === undefined) runtimeLog.log(level, 'main', event, '素材文件夹')
      else runtimeLog.exception('main', event, error)
    },
  })

  function follow(): void {
    // 开机恢复登录还没做完时，这时的“没登录”不算数。
    void environment.accountSessionReady.then(() => (disposed ? undefined : host.onAccountChanged()))
  }
  follow()

  return {
    service: host.service,
    quiesce: () => host.quiesce(),
    accountChanged({ lease, userChanged }) {
      if (disposed || !userChanged) return
      // 登录过期没有切换前后的通知。立即停掉旧会话，不能等到下次登录才发现它已失效。
      if (!lease) void host.onAccountChanged()
      else if (environment.captureAccount()) follow()
    },
    transitionSettled: follow,
    // 画布自己也收到了联网通知，不要再把它当成刚换好素材文件夹。
    online: () => host.resumeWaiting(fetchWaiting),
    activeWork: () => [
      { label: '更换素材文件夹', count: host.moving() ? 1 : 0, mayCost: false },
      unsavedWorks(...countUnsaved()),
    ],
    dispose() {
      disposed = true
      host.dispose()
    },
  }
}
