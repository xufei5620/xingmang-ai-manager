import type { InstallationQueueSnapshot } from '../installation-queue'
import type { NativeChatService } from '../native-chat/service'
import type { UiChatHost } from './ui-services'

export interface UiChatHostOptions {
  readonly service: NativeChatService
  readonly onInstallationQueueChange: (listener: (snapshot: InstallationQueueSnapshot) => void) => () => void
  readonly onRouteChange: (listener: () => void) => () => void
  readonly onError: (error: unknown) => void
}

/** 做完以后电脑上的工具会变的那几种：装（更新也是它）、卸、重置。打开、写配置、插件命令都不算：
 * 问一遍有哪些 AI 能用，自己就要在同一条队里打开 DeepSeek，把它也算进来会没完没了地问。 */
function changesTools(key: string): boolean {
  return key.startsWith('runtime:') || /(?:^|:)(?:install|uninstall|reset|clean-leftovers)(?::|$)/.test(key)
}

export interface UiChatHostWithReadiness extends UiChatHost {
  /** 换账号以后恢复好了没有：一开始挡新消息、停对话就算没好，到 accountSwitched 做完才算好，没换成的那次也一样。平时立刻回。 */
  whenReady(): Promise<void>
}

/** 1.0 首页用的对话服务。装、卸、更新做完，或者换了线路以后，让它重新看一遍有哪些 AI 能用。 */
export function createUiChatHost({ service, onInstallationQueueChange, onRouteChange, onError }: UiChatHostOptions): UiChatHostWithReadiness {
  let active: readonly string[] = []
  // 登录恢复好之前对话服务什么都不收，所以一开始就算没好。
  let ready = false
  let change = 0
  const waiting = new Set<() => void>()

  function markPaused(): void {
    change += 1
    ready = false
  }

  function markReady(): void {
    ready = true
    for (const resume of [...waiting]) resume()
    waiting.clear()
  }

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
    getActiveTurnCount: () => service.getActiveTurnCount(),
    holdNewTurns() {
      const wasReady = ready
      markPaused()
      const own = change
      const letGo = service.holdNewTurns()
      return () => {
        letGo()
        if (wasReady && own === change) markReady()
      }
    },
    quiesce() {
      markPaused()
      return service.quiesce()
    },
    async accountSwitched() {
      markPaused()
      const own = change
      try {
        await service.accountSwitched()
      } finally {
        // 又开始换了一次，就等那一次。
        if (own === change) markReady()
      }
    },
    whenReady: () => ready ? Promise.resolve() : new Promise((resolve) => { waiting.add(resolve) }),
    async dispose() {
      disposed = true
      for (const unsubscribe of unsubscribes) unsubscribe()
      waiting.clear()
      await service.dispose()
    },
  }
}
