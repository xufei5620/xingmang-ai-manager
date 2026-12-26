import { dialog, safeStorage } from 'electron'
import { ownerOfLease } from '../../automations/conversation-port'
import { createFolderBook } from '../../automations/folder-book'
import { createHostedConversations } from '../../automations/hosted-conversations'
import { createAutomationService } from '../../automations/service'
import { createAutomationStore } from '../../automations/store'
import { sharedUnattendedRateLimiter } from '../../automations/unattended-rate-limiter'
import type { HostedChats } from '../../native-chat/internal/types'
import type { AutomationDomainService } from '../../ui-bridge/core/automation-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** 公用的那份环境里还没有的两样。main.ts 给了就用，没给的那一块不出现。 */
export interface AutomationHostExtras {
  /** 对话服务的内部入口。每次用时现取，还没建好时给 null。没有它就没有自动任务。 */
  readonly hostedChats?: () => HostedChats | null
  /** 开机自动启动。没有它，页面上就没有那一行。 */
  readonly launchAtLogin?: {
    /** 这台电脑上设不了时给 null。 */
    read(): Promise<boolean | null>
    write(enabled: boolean): Promise<void>
  }
}

type AutomationEnvironmentParts = Pick<
  UiDomainEnvironment, 'userDataDirectory' | 'runtimeLog' | 'accountSessionReady' | 'captureAccount' | 'mainWindow' | 'notifyCustomer'
> & AutomationHostExtras

/** 刚醒来时网多半还没连上，马上补跑会白白算一次没做成。先联上网的，由 online 那边叫。 */
const RESUME_GRACE_MS = 30_000

function startTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  return () => clearTimeout(timer)
}

export function createAutomationsRuntime(environment: AutomationEnvironmentParts): UiDomainRuntime<AutomationDomainService> | null {
  const { runtimeLog, hostedChats, launchAtLogin } = environment
  if (!hostedChats) return null
  const files = { userDataPath: environment.userDataDirectory, storage: safeStorage }
  const folders = createFolderBook(files)
  let disposed = false
  let cancelResume = () => {}

  async function chooseFolder(): Promise<string | null> {
    const window = environment.mainWindow()
    const options = { title: '选择文件夹', properties: ['openDirectory' as const, 'createDirectory' as const] }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : result.filePaths[0] ?? null
  }

  const service = createAutomationService({
    store: createAutomationStore(files),
    conversations: createHostedConversations(() => hostedChats()?.port('automation') ?? null, folders),
    host: {
      notify: ({ key, title, body }) => void environment.notifyCustomer({ key: `automations:${key}`, title, body }),
      async chooseFolder(lease) {
        const folder = await chooseFolder()
        // 选的时候换了账号，服务那边会丢掉结果；文件夹仍记在当时那个账号名下。
        return folder === null ? null : folders.add(ownerOfLease(lease), folder)
      },
      resolveFolder: (lease, folderId) => folders.resolve(ownerOfLease(lease), folderId),
      readLaunchAtLogin: async () => await launchAtLogin?.read() ?? null,
      async writeLaunchAtLogin(enabled) {
        if (!launchAtLogin) throw new Error('这里不能设置开机启动')
        await launchAtLogin.write(enabled)
      },
    },
    limiter: sharedUnattendedRateLimiter,
    now: () => new Date(),
    setTimer: startTimer,
    // 只记出了什么类型的错：系统的报错里会带完整路径。
    onError: (error) => runtimeLog.log('error', 'main', 'automations.failed', '自动任务有一步没有完成', {
      name: error instanceof Error ? error.name : typeof error,
    }),
  })

  /** 打开软件、换好账号、没换成都叫它：按现在登录的是谁来。同一个人续期只换登录代次，在跑的不停。 */
  function followAccount(): void {
    if (disposed) return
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
      if (!disposed && !userChanged && lease) void service.switchAccount(lease)
    },
    transitionSettled: followAccount,
    online: () => service.wake(),
    resumed() {
      cancelResume()
      if (!disposed) cancelResume = startTimer(() => service.wake(), RESUME_GRACE_MS)
    },
    activeWork: () => [{ label: '自动任务', count: service.countRunning(), mayCost: true }],
    prepareToQuit() {
      cancelResume()
      return service.dispose()
    },
    dispose() {
      disposed = true
      cancelResume()
      void service.dispose()
    },
  }
}
