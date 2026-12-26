import type { InstallationQueueSnapshot } from '../installation-queue'
import type { HostedChats } from '../native-chat/internal/types'
import type { NativeChatService } from '../native-chat/service'
import type { UiChatHost } from './ui-services'

export interface UiChatHostOptions {
  readonly service: NativeChatService
  /** 分工、群聊、自动任务、遥控用的内部入口，跟首页的一起停、一起换账号。 */
  readonly hostedChats: HostedChats
  readonly onInstallationQueueChange: (listener: (snapshot: InstallationQueueSnapshot) => void) => () => void
  readonly onRouteChange: (listener: () => void) => () => void
  readonly onError: (error: unknown) => void
}

/** 做完以后电脑上的工具会变的那几种：装（更新也是它）、卸、重置。打开、写配置、插件命令都不算：
 * 问一遍有哪些 AI 能用，自己就要在同一条队里打开 DeepSeek，把它也算进来会没完没了地问。 */
function changesTools(key: string): boolean {
  return key.startsWith('runtime:') || /(?:^|:)(?:install|uninstall|reset|clean-leftovers)(?::|$)/.test(key)
}

/** 1.0 首页用的对话服务。装、卸、更新做完，或者换了线路以后，让它重新看一遍有哪些 AI 能用。 */
export function createUiChatHost({
  service, hostedChats, onInstallationQueueChange, onRouteChange, onError,
}: UiChatHostOptions): UiChatHost {
  let active: readonly string[] = []

  let reading = false
  let readAgain = false
  let disposed = false

  /** 几次变化挤在一起，最多一次在问、一次在等。 */
  function refreshTools(): void {
    if (disposed) return
    if (reading) {
      readAgain = true
      return
    }
    reading = true
    hostedChats.toolsChanged()
    void service.toolsChanged().catch(onError).finally(() => {
      reading = false
      if (!readAgain) return
      readAgain = false
      refreshTools()
    })
  }

  const unsubscribes = [
    onInstallationQueueChange(({ activeKeys }) => {
      const finished = active.some((key) => changesTools(key) && !activeKeys.includes(key))
      active = activeKeys
      if (finished) refreshTools()
    }),
    onRouteChange(refreshTools),
  ]

  return {
    service,
    // 只数客户自己在首页发的。自动任务、分工这些由各自的领域报（activeWork），在这里再数一次，退出时会说成两件事。
    getActiveTurnCount: () => service.getActiveTurns().filter(({ origin }) => origin === 'home').length,
    async quiesce() { await Promise.all([service.quiesce(), hostedChats.quiesce()]) },
    async accountSwitched() {
      const home = service.accountSwitched()
      await Promise.all([home, hostedChats.accountSwitched(home)])
    },
    async dispose() {
      disposed = true
      for (const unsubscribe of unsubscribes) unsubscribe()
      await Promise.all([service.dispose(), hostedChats.dispose()])
    },
  }
}
