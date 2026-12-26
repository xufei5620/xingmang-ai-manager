import type { InstallationQueueSnapshot } from '../installation-queue'
import type { NativeChatService } from '../native-chat/service'
import type { UiChatHost } from './ui-services'

export interface UiChatHostOptions {
  readonly service: NativeChatService
  readonly onInstallationQueueChange: (listener: (snapshot: InstallationQueueSnapshot) => void) => () => void
  readonly onRouteChange: (listener: () => void) => () => void
  readonly onError: (error: unknown) => void
}

/** 1.0 首页用的对话服务。装、卸、更新做完，或者换了线路以后，让它重新看一遍有哪些 AI 能用。 */
export function createUiChatHost({ service, onInstallationQueueChange, onRouteChange, onError }: UiChatHostOptions): UiChatHost {
  let active: readonly string[] = []

  function refreshTools(): void {
    void service.toolsChanged().catch(onError)
  }

  const unsubscribes = [
    onInstallationQueueChange(({ activeKeys }) => {
      const finished = active.some((key) => !activeKeys.includes(key))
      active = activeKeys
      if (finished) refreshTools()
    }),
    onRouteChange(refreshTools),
  ]

  return {
    service,
    getActiveTurnCount: () => service.getActiveTurnCount(),
    quiesce: () => service.quiesce(),
    accountSwitched: () => service.accountSwitched(),
    async dispose() {
      for (const unsubscribe of unsubscribes) unsubscribe()
      await service.dispose()
    },
  }
}
