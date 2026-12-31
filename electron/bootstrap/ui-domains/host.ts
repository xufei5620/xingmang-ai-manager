import { platformSystemService } from '../../platform/system-service-bridge'
import type { AppActivity } from '../../app-center/service'
import type { CustomerNotification, DesktopNotificationResult } from '../../desktop-notifications'
import type { ChatProviderCatalogSnapshot } from '../../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { MessageSource } from '../../ui-bridge/core/messages-contract'
import type { UiBridgeConnection } from '../../ui-bridge/registrar'
import * as definitionRegistry from '../../ui-bridge/domains/registry'
import { registerUiDomainHandlers, type UiDomainDefinitions } from '../../ui-bridge/domains/register'
import { createDomainExternalShell } from './external-shell'
import * as factoryRegistry from './registry'
import type {
  UiDomainActiveWork,
  UiDomainEnvironment,
  UiDomainFactories,
  UiDomainHostParts,
  UiDomainQuit,
  UiDomainRuntime,
} from './types'

/** 比账号服务自己的 30 秒短得多：一个领域收不了尾，不该让换账号报超时。 */
const QUIESCE_TIMEOUT_MS = 10_000
/** 跟退出前其余收尾用的是同一段时间。 */
const QUIT_TIMEOUT_MS = 2_000

/** 漏写一个就编译不过：少了它，那一块的消息谁也收不到，也不报错。对话不是领域，消息中心自己接。 */
const messageSources: Readonly<Record<Exclude<MessageSource, 'chat'>, true>> = { automations: true, bots: true, teamwork: true, groupChat: true, mail: true, announcements: true, diagnostics: true, settings: true }
const messageSourceIds = Object.keys(messageSources) as (keyof typeof messageSources)[]

type AnyRuntime = UiDomainRuntime<object>
type AnyFactory = (environment: UiDomainEnvironment) => AnyRuntime | null

export interface UiDomainsHostOptions extends UiDomainHostParts, Pick<UiBridgeConnection, 'urlPolicy' | 'isRendererReleased' | 'ipcMain'> {
  /** 只给用例换成示例领域。 */
  readonly definitions?: UiDomainDefinitions
  readonly factories?: Readonly<Record<string, AnyFactory>>
  readonly quiesceTimeoutMs?: number
}

export interface UiDomainsHost {
  /** 换账号一开始就叫：在做的活从这一刻起都不算当前账号的了。 */
  beginQuiesce(): void
  /** 等各领域停下来，最多 10 秒。 */
  quiesced(): Promise<void>
  onAccountChanged(): void
  onTransitionSettled(): void
  onOnline(): void
  onHomeProviders(snapshot: ChatProviderCatalogSnapshot): void
  onToolNotice(): void
  onResumed(): void
  onRendererReleased(): void
  activeWork(): readonly UiDomainActiveWork[]
  prepareToQuit(quit?: UiDomainQuit): Promise<void>
  /**
   * 准备退出以后又没退成。每个领域等自己停完、账号换完、对话也放开了才接着干活，
   * 这中间又准备退出、真的关了，就不作数。
   */
  resumeAfterAbortedQuit(whenChatReleased: () => Promise<void>): void
  dispose(): void
}

// 编译时核对：主进程这边登记的每一个，都要在总表里有、服务也对得上。
const shippedFactories = factoryRegistry satisfies UiDomainFactories

function isSameUser(left: UiAccountLease | null, right: UiAccountLease | null): boolean {
  if (!left || !right) return left === right
  return left.siteId === right.siteId && left.userId === right.userId
}

function isMainWindowInFront(window: ReturnType<UiDomainHostParts['mainWindow']>): boolean {
  return window !== null && !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused()
}

export function createUiDomainsHost(options: UiDomainsHostOptions): UiDomainsHost {
  const definitions = options.definitions ?? (definitionRegistry as UiDomainDefinitions)
  const factories = options.factories ?? (shippedFactories as Readonly<Record<string, AnyFactory>>)
  const { runtimeLog, readAccountLease } = options
  const runtimes = new Map<string, AnyRuntime>()
  /** 出错没建起来的。工厂回 null 的是故意没开放，不算。 */
  const failedIds = new Set<string>()
  let transitioning = false
  let disposed = false
  let previousLease = readAccountLease()
  // 换没换人看这个，不看登录代次：密码输错、同一个人重新登录也会让代次加一，那时做完的活还是他的。
  let personEpoch = 0
  let quiescing: Promise<void> = Promise.resolve()
  /** 正在换账号的那一次什么时候有结果。没在换就是已经好了的。 */
  let transition = { settled: Promise.resolve(), settle: () => undefined as void }
  let quitting = false
  let quitAttempt = 0
  /** 每个领域准备退出时停到哪了。过了 2 秒只是不等，它其实还在停，这时让它接着干活会停一半又开起来。 */
  const quitStops = new Map<string, Promise<unknown>>()

  function notifyCustomer(notice: CustomerNotification): DesktopNotificationResult {
    try {
      if (notice.kind && platformSystemService()?.getState().preferences.notifications?.[notice.kind] === false) return 'ignored'
      return options.notifyCustomer(notice)
    } catch (error) {
      // 弹不出来只是少说一句，正在做的那件事（装好了、答完了）不能跟着算没做成。
      options.runtimeLog.exception('main', 'desktop-notice.failed', error, { key: notice.key })
      return 'failed'
    }
  }

  const environment: UiDomainEnvironment = {
    userDataDirectory: options.userDataDirectory,
    platform: options.platform,
    runtimeLog,
    accountWork: options.accountWork,
    accountSessionReady: options.accountSessionReady,
    readAccountLease,
    mainWindow: options.mainWindow,
    showMainWindow: options.showMainWindow,
    systemService: options.systemService,
    nativeChat: options.nativeChat,
    resolveConversationWorkspace: options.resolveConversationWorkspace,
    whenChatReady: options.whenChatReady,
    hostedChats: options.hostedChats,
    launch: options.launch,
    accountClient: options.accountClient,
    billing: options.billing,
    hostOptions: options.hostOptions,
    authorizeAccountRequest: options.authorizeAccountRequest,
    currentBusiness: options.currentBusiness,
    notify: options.notify,
    notifyCustomer,
    notifyWhenAway: (notice) => isMainWindowInFront(options.mainWindow()) ? 'ignored' : notifyCustomer(notice),
    sessionFetch: options.sessionFetch,
    routedRelayFetch: options.routedRelayFetch,
    async readLaunchAtLogin() {
      const startup = platformSystemService()?.getState().startup
      return startup?.supported ? startup.requested : null
    },
    async writeLaunchAtLogin(enabled) {
      const service = platformSystemService()
      if (!service) throw new Error('当前运行环境不能设置开机自动启动。')
      await service.setStartup(enabled)
    },
    unattendedModel: options.unattendedModel,
    windowsExecution: options.windowsExecution,
    remoteFeatures: options.remoteFeatures,
    externalShell: createDomainExternalShell(options),
    support: options.support,
    connectedDomainIds: () => [...runtimes.keys()],
    mediaFolderReady(userId) {
      if (disposed || transitioning || quitting || readAccountLease()?.userId !== userId) return
      forEachRuntime('folder-ready', (runtime) => runtime.folderReady?.())
    },
    readAppActivity() {
      const items: AppActivity[] = []
      const failedDomainIds: string[] = []
      for (const [id, runtime] of runtimes) {
        try {
          const activity = runtime.appActivity?.()
          if (activity) items.push(activity)
        } catch (error) {
          failedDomainIds.push(id)
          noteFailure(id, 'app-activity', error)
        }
      }
      return { items, failedDomainIds }
    },
    messageSources: () => new Map(messageSourceIds.flatMap((id) => {
      const messages = runtimes.get(id)?.messages
      return messages ? [[id, messages] as const] : []
    })),
    captureAccount() {
      const captured = transitioning || disposed ? null : readAccountLease()
      if (!captured) return null
      const epoch = personEpoch
      function isCurrent(): boolean {
        return !transitioning && !disposed && epoch === personEpoch && isSameUser(readAccountLease(), captured)
      }
      return {
        get lease() {
          return (isCurrent() ? readAccountLease() : null) ?? captured!
        },
        isCurrent,
      }
    },
  }

  function noteFailure(id: string, step: string, error: unknown): void {
    runtimeLog.exception('main', 'ui-domain.failed', error, { domain: id, step })
  }

  // 一个领域出错只影响它自己：别的照建，照样能换账号、能退出。
  for (const [id, factory] of Object.entries(factories)) {
    if (!Object.hasOwn(definitions, id)) throw new Error(`领域 ${id} 没有登记到 ui-bridge/domains/registry.ts`)
    try {
      const runtime = factory(environment)
      if (runtime) runtimes.set(id, runtime)
    } catch (error) {
      failedIds.add(id)
      noteFailure(id, 'create', error)
    }
  }

  function forEachRuntime(step: string, run: (runtime: AnyRuntime) => void): void {
    for (const [id, runtime] of runtimes) {
      try {
        run(runtime)
      } catch (error) {
        noteFailure(id, step, error)
      }
    }
  }

  async function settleAll(
    step: string,
    timeoutMs: number,
    run: (runtime: AnyRuntime, id: string) => void | Promise<void>,
  ): Promise<void> {
    const waiting = new Set(runtimes.keys())
    const all = Promise.all([...runtimes].map(async ([id, runtime]) => {
      try {
        await run(runtime, id)
      } catch (error) {
        noteFailure(id, step, error)
      } finally {
        waiting.delete(id)
      }
    }))
    let timer: NodeJS.Timeout | undefined
    await Promise.race([all, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs) })])
    clearTimeout(timer)
    if (waiting.size > 0) {
      runtimeLog.log('warn', 'main', 'ui-domain.slow', '有领域没在期限内停下，不再等', { step, domains: [...waiting].join(', ') })
    }
  }

  async function stopForQuit(runtime: AnyRuntime, id: string, quit?: UiDomainQuit): Promise<void> {
    const stopping = (async () => { await runtime.prepareToQuit?.(quit) })()
    quitStops.set(id, Promise.allSettled([quitStops.get(id), stopping]))
    await stopping
  }

  async function resumeAfterQuit(runtime: AnyRuntime, id: string, whenChatReleased: () => Promise<void>): Promise<void> {
    const own = quitAttempt
    await quitStops.get(id)
    // 等对话放开的时候又开始换账号，就再等那一次。
    do {
      await transition.settled
      await whenChatReleased()
    } while (transitioning)
    if (disposed || quitting || own !== quitAttempt) return
    await runtime.quitAborted?.()
  }

  const unregister = registerUiDomainHandlers({
    mainWindow: options.mainWindow,
    isRendererReleased: options.isRendererReleased,
    urlPolicy: options.urlPolicy,
    runtimeLog,
    accountWork: options.accountWork,
    accountSessionReady: options.accountSessionReady,
    ipcMain: options.ipcMain,
    definitions,
    services: Object.fromEntries([...runtimes].map(([id, runtime]) => [id, runtime.service as Readonly<Record<string, unknown>>])),
    readAccountLease,
    failedDomainIds: () => [...failedIds],
    onDomainUnavailable(id) {
      failedIds.add(id)
      const runtime = runtimes.get(id)
      runtimes.delete(id)
      try {
        runtime?.dispose?.()
      } catch (error) {
        noteFailure(id, 'dispose', error)
      }
    },
  })

  return {
    beginQuiesce() {
      if (disposed) return
      if (!transitioning) {
        let settle!: () => void
        transition = { settled: new Promise((resolve) => { settle = resolve }), settle }
      }
      transitioning = true
      quiescing = settleAll('quiesce', options.quiesceTimeoutMs ?? QUIESCE_TIMEOUT_MS, (runtime) => runtime.quiesce?.())
    },
    quiesced: () => quiescing,
    onAccountChanged() {
      if (disposed) return
      const lease = readAccountLease()
      const previous = previousLease
      previousLease = lease
      const change = { lease, previous, userChanged: !isSameUser(lease, previous) }
      if (change.userChanged) personEpoch += 1
      forEachRuntime('account-changed', (runtime) => runtime.accountChanged?.(change))
    },
    onTransitionSettled() {
      if (disposed) return
      transitioning = false
      forEachRuntime('transition-settled', (runtime) => runtime.transitionSettled?.())
      transition.settle()
    },
    onOnline() {
      if (!disposed) forEachRuntime('online', (runtime) => runtime.online?.())
    },
    onHomeProviders({ lease, providers }) {
      if (disposed || transitioning || quitting || !lease) return
      const current = readAccountLease()
      if (!isSameUser(current, lease) || current?.sessionRevision !== lease.sessionRevision) return
      const reached = providers.filter(tool => tool.availability !== 'unavailable').map(tool => tool.id)
      const notConfigured = providers.filter(tool => tool.availability === 'not-configured').map(tool => tool.id)
      if (reached.length) forEachRuntime('home-providers', runtime => runtime.homeProviders?.(reached, notConfigured))
    },
    onToolNotice() {
      if (!disposed) forEachRuntime('tool-notice', (runtime) => runtime.toolNoticed?.())
    },
    onResumed() {
      if (!disposed) forEachRuntime('resumed', (runtime) => runtime.resumed?.())
    },
    onRendererReleased() {
      if (!disposed) forEachRuntime('renderer-released', (runtime) => runtime.rendererReleased?.())
    },
    activeWork() {
      const work: UiDomainActiveWork[] = []
      if (!disposed) forEachRuntime('active-work', (runtime) => {
        work.push(...(runtime.activeWork?.() ?? []).filter(({ count }) => count > 0))
      })
      return work
    },
    async prepareToQuit(quit) {
      if (disposed) return
      quitting = true
      quitAttempt += 1
      await settleAll('prepare-to-quit', QUIT_TIMEOUT_MS, (runtime, id) => stopForQuit(runtime, id, quit))
    },
    resumeAfterAbortedQuit(whenChatReleased) {
      if (disposed || !quitting) return
      quitting = false
      for (const [id, runtime] of runtimes) {
        resumeAfterQuit(runtime, id, whenChatReleased).catch((error: unknown) => noteFailure(id, 'quit-aborted', error))
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      unregister()
      forEachRuntime('dispose', (runtime) => runtime.dispose?.())
    },
  }
}
