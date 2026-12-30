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

export interface UiChatHostWithReadiness extends UiChatHost {
  /** 换账号以后恢复好了没有：一开始挡新消息、停对话就算没好，到 accountSwitched 做完才算好，没换成的那次也一样。平时立刻回。 */
  whenReady(): Promise<void>
}

/** 1.0 首页用的对话服务。装、卸、更新做完，或者换了线路以后，让它重新看一遍有哪些 AI 能用。 */
export function createUiChatHost({
  service, hostedChats, onInstallationQueueChange, onRouteChange, onError,
}: UiChatHostOptions): UiChatHostWithReadiness {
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
    holdNewTurns(until) {
      const wasReady = ready
      markPaused()
      const own = change
      // 首页和内部入口的五种来源一起挡。
      const letGo = hostedChats.holdNewTurns(until)
      return () => {
        letGo()
        if (wasReady && own === change) markReady()
      }
    },
    async quiesce() {
      markPaused()
      // 首页和编程等内部入口共用一个后台，任一侧失败也得等另一侧停稳。
      const stopped = await Promise.allSettled([service, hostedChats].map(async chat => chat.quiesce()))
      const failed = stopped.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
    },
    // 断的时候没读到的名单重读一遍。工具没变，不用照装、卸那样把它们各启动一遍；放在各领域前面叫，首次引导跟着用同一份。
    onOnline() {
      if (!disposed) void service.refreshProviders().catch(onError)
    },
    // 一小时里反复断，上面那一声隔得越来越久，首页的名单又没有「重试」。余额一直在读，读到了就说明站点通了，名单还缺着就补上。
    onSiteAnswered() {
      if (!disposed) void service.fillProviders().catch(onError)
    },
    async accountSwitched() {
      markPaused()
      const own = change
      try {
        const home = service.accountSwitched()
        await Promise.all([home, hostedChats.accountSwitched(home)])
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
      await Promise.all([service.dispose(), hostedChats.dispose()])
    },
  }
}
