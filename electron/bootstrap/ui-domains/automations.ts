import { dialog, safeStorage } from 'electron'
import { ownerOfLease } from '../../automations/conversation-port'
import { createFolderBook } from '../../automations/folder-book'
import { createHostedConversations } from '../../automations/hosted-conversations'
import { createAutomationService } from '../../automations/service'
import { createAutomationStore } from '../../automations/store'
import { buildAutomationMessages, unwrapMessages } from '../../message-center/source-messages'
import type { AutomationDomainService } from '../../ui-bridge/core/automation-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'
import { resolveUnattendedParts } from './unattended'

function startTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  return () => clearTimeout(timer)
}

export function createAutomationsRuntime(environment: UiDomainEnvironment): UiDomainRuntime<AutomationDomainService> {
  const { runtimeLog } = environment
  const files = { userDataPath: environment.userDataDirectory, storage: safeStorage }
  const folders = createFolderBook(files)
  let disposed = false
  /** 准备退出以后，到退出、或者没退成为止：谁来叫都不重新打开。 */
  let suspended = false

  async function chooseFolder(): Promise<string | null> {
    const window = environment.mainWindow()
    const options = { title: '选择文件夹', properties: ['openDirectory' as const, 'createDirectory' as const] }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : result.filePaths[0] ?? null
  }

  const service = createAutomationService({
    store: createAutomationStore(files),
    conversations: createHostedConversations(() => environment.hostedChats()?.port('automation') ?? null, folders),
    host: {
      notify: ({ key, kind, title, body }) => void environment.notifyCustomer({
        key: `automations:${key}`, kind: kind === 'failed' ? 'cliTrouble' : 'task', title, body,
      }),
      async chooseFolder(lease) {
        const folder = await chooseFolder()
        // 选的时候换了账号，服务那边会丢掉结果；文件夹仍记在当时那个账号名下。
        return folder === null ? null : folders.add(ownerOfLease(lease), folder)
      },
      resolveFolder: (lease, folderId) => folders.resolve(ownerOfLease(lease), folderId),
      readLaunchAtLogin: () => environment.readLaunchAtLogin(),
      writeLaunchAtLogin: (enabled) => environment.writeLaunchAtLogin(enabled),
    },
    limiter: resolveUnattendedParts(environment).limiter,
    update: environment.hostOptions.updaterService && {
      currentVersion: environment.launch.currentVersion,
      installing() {
        const update = environment.hostOptions.updaterService.getState()
        // 开机倒数也会锁住更新按钮，这时普通退出还没有开始安装。
        return update.installHandoffLocked === true && (!update.launchInstallNotice || update.launchInstallNotice.installAt <= Date.now())
      },
    },
    now: () => new Date(),
    setTimer: startTimer,
    // 只记出了什么类型的错：系统的报错里会带完整路径。
    onError: (error) => runtimeLog.log('error', 'main', 'automations.failed', '自动任务有一步没有完成', {
      name: error instanceof Error ? error.name : typeof error,
    }),
  })

  /** 打开软件、换好账号、没换成都叫它：按现在登录的是谁来。同一个人续期只换登录代次，在跑的不停。 */
  function followAccount(): void {
    if (disposed || suspended) return
    const account = environment.captureAccount()
    // 正在换的时候也是 null，那时 quiesce 已经停好了。
    void service.switchAccount(account?.lease ?? null)
  }

  void environment.accountSessionReady.then(followAccount, () => undefined)

  return {
    service,
    quiesce: () => service.switchAccount(null),
    accountChanged({ lease, userChanged }) {
      // 续期不停正在跑的，马上换成新的代次，不然接下来几步会被当成旧账号拒绝。
      if (!disposed && !suspended && !userChanged && lease) void service.switchAccount(lease)
    },
    transitionSettled: followAccount,
    online: () => service.wake(),
    resumed: () => service.resumed(),
    messages: {
      read: async () => buildAutomationMessages(unwrapMessages(await service.getOverview())),
      subscribe: (listener) => service.subscribe(({ overview }) => listener(buildAutomationMessages(overview))),
    },
    activeWork: () => [{ label: '自动任务', count: service.countRunning(), mayCost: true }],
    prepareToQuit() {
      suspended = true
      return service.suspend()
    },
    quitAborted() {
      suspended = false
      followAccount()
    },
    dispose() {
      disposed = true
      void service.dispose()
    },
  }
}
