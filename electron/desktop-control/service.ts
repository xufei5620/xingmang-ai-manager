import type { UiAccountTicket, UiDomainAccountChange, UiDomainActiveWork } from '../bootstrap/ui-domains/types'
import { uiErr, uiOk, type UiResult } from '../ui-bridge/core/common'
import type {
  DesktopControlActivity, DesktopControlErrorCode, DesktopControlEvent, DesktopControlService, DesktopControlSettings, DesktopControlState, DesktopSystemPermission,
} from '../ui-bridge/core/desktop-control-contract'
import type { DesktopComponent, DesktopComponentPermissions, DesktopComponentStatus } from './component'
import { customerCopy } from './copy'
import type { DesktopOperator, OperatorParts } from './operator'
import { defaultPreferences, type DesktopControlPreferences, type PreferenceStore } from './preferences'

/**
 * 界面看到的那一头：开没开、能不能开、每条对话最近的那一件。真正的操控在 operator.ts，
 * 它做每一步之前都回来问一句 `isOn()`，所以这里一关，那边当场就停。
 */

type Result<T> = UiResult<T, DesktopControlErrorCode>

export interface DesktopControlHostParts {
  readonly platform: NodeJS.Platform
  /** 星芒自己带着管理员权限在跑。这时一律不开。 */
  readonly elevated: boolean
  readonly preferences: PreferenceStore
  readonly component: DesktopComponent
  /** 服务状态文件里的停用开关。 */
  readonly remote: {
    isOff(): boolean
    /** 状态文件第一次读完。 */
    settled(): Promise<void>
    subscribe(listener: () => void): () => void
  }
  captureAccount(): UiAccountTicket | null
  createOperator(parts: Pick<OperatorParts, 'isOn' | 'readPauseOnInput' | 'publish'>): DesktopOperator
  /** 打开系统设置里对应的那一页。 */
  openPermission(permission: DesktopSystemPermission): Promise<void>
  /** 把星芒的窗口收起来。 */
  minimizeMainWindow(): void
  log(level: 'info' | 'warn', event: string, message: string, detail?: string): void
}

export interface DesktopControlHost {
  readonly service: DesktopControlService
  readonly operator: DesktopOperator
  /** 现在这个账号能不能用。读完设置之前一律不能。 */
  isOn(): boolean
  /** 重新读一遍这个账号的设置、组件在不在，变了就告诉界面。 */
  refresh(): Promise<void>
  quiesce(): void
  accountChanged(change: UiDomainAccountChange): void
  transitionSettled(): void
  activeWork(): readonly UiDomainActiveWork[]
  dispose(): void
}

/** 记着最近这么多条对话的那一件，够界面切回去看。 */
const maximumActivities = 50

export function createDesktopControlHost(parts: DesktopControlHostParts): DesktopControlHost {
  const { component, preferences: store } = parts
  const supported = parts.platform === 'win32' || parts.platform === 'darwin'
  const listeners = new Set<(event: DesktopControlEvent) => void>()
  const activities = new Map<string, DesktopControlActivity>()
  /** 正赶上换账号、没能告诉界面的那几条对话。没换成的话补一次。 */
  const untold = new Set<string>()
  let account: { readonly ticket: UiAccountTicket, readonly preferences: DesktopControlPreferences } | null = null
  let componentStatus: DesktopComponentStatus = 'unavailable'
  let permissions: DesktopComponentPermissions | null = null
  let download: { readonly percent: number, readonly stop: AbortController } | null = null
  let downloadFailed = false
  /** 下好的那一刻正在换账号：换完还是这个人就替他打开。 */
  let waitingToEnable: UiAccountTicket | null = null
  /** 客户每改一次加一。读到一半的那份旧设置回来时对不上，就不用它。 */
  let changes = 0
  let shown = ''
  let disposed = false
  /** 改设置的事一件一件来。 */
  let last: Promise<unknown> = Promise.resolve()

  const operator = parts.createOperator({ isOn, readPauseOnInput: () => account?.preferences.pauseOnInput ?? true, publish })

  function inOrder<T>(task: () => Promise<T>): Promise<T> {
    const next = last.catch(() => undefined).then(task)
    last = next
    return next
  }

  function readState(): DesktopControlState {
    if (!supported) return { status: 'unavailable', message: parts.platform === 'linux' ? customerCopy.linux : customerCopy.otherSystem }
    if (parts.remote.isOff()) return { status: 'unavailable', message: customerCopy.switchedOff }
    if (componentStatus === 'unavailable') return { status: 'unavailable', message: customerCopy.notReady }
    if (parts.elevated) return { status: 'elevated' }
    if (download) return { status: 'downloading', percent: download.percent, sizeLabel: component.sizeLabel }
    if (downloadFailed) return { status: 'download-failed' }
    // 组件没了、被换掉了，跟没打开过一样：再点一次就重新下载。
    if (!account?.preferences.enabled || componentStatus !== 'ready') return { status: 'off' }
    if (permissions && !(permissions.accessibility && permissions.screenRecording)) return { status: 'needs-permission', ...permissions }
    return { status: 'on' }
  }

  function isOn(): boolean {
    return !disposed && account?.ticket.isCurrent() === true && readState().status === 'on'
  }

  function readSettings(): DesktopControlSettings {
    const { pauseOnInput, openedBefore } = account?.preferences ?? defaultPreferences
    // Mac 上等组件放出来了才露面，在那之前连“用不了”都不说。Linux 照旧写明用不了。
    const offered = parts.platform !== 'darwin' || componentStatus !== 'unavailable'
    return { offered, state: readState(), pauseOnInput, openedBefore }
  }

  function emit(event: DesktopControlEvent): void {
    for (const listener of [...listeners]) listener(event)
  }

  function showSettings(): void {
    if (!account?.ticket.isCurrent()) return
    const settings = readSettings()
    const text = JSON.stringify(settings)
    if (text === shown) return
    shown = text
    emit({ type: 'settings-changed', sessionRevision: account.ticket.lease.sessionRevision, settings })
  }

  function publish(activity: DesktopControlActivity): void {
    const { conversationId } = activity
    activities.delete(conversationId)
    activities.set(conversationId, activity)
    const [oldest] = activities.keys()
    if (activities.size > maximumActivities && oldest !== undefined) activities.delete(oldest)
    const ticket = parts.captureAccount()
    if (ticket?.isCurrent()) {
      untold.delete(conversationId)
      emit({ type: 'activity-changed', sessionRevision: ticket.lease.sessionRevision, activity })
    } else {
      untold.add(conversationId)
    }
  }

  /** 读一遍。读的时候换了账号、客户改过设置，这一份就不算。 */
  async function load(ticket: UiAccountTicket): Promise<void> {
    const began = changes
    const found = await store.read(ticket.lease)
    await parts.remote.settled()
    const status = supported ? await component.check() : 'unavailable'
    const granted = found.enabled && status === 'ready' ? await component.readPermissions() : null
    if (disposed || changes !== began || !ticket.isCurrent()) return
    account = { ticket, preferences: found }
    componentStatus = status
    permissions = granted
  }

  function refresh(): Promise<void> {
    return inOrder(async () => {
      const ticket = parts.captureAccount()
      if (!ticket || disposed) return
      await load(ticket)
      showSettings()
    }).catch((error: unknown) => {
      // 读不出来就是没开：宁可客户再开一次，不能猜它开着。
      account = null
      parts.log('warn', 'desktop-control.settings-failed', '电脑操控的设置没有读出来', describe(error))
    })
  }

  function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  function save(ticket: UiAccountTicket, change: Partial<DesktopControlPreferences>): Promise<void> {
    changes += 1
    return store.update(ticket.lease, (current) => ({ ...current, ...change })).then((saved) => {
      if (ticket.isCurrent()) account = { ticket, preferences: saved }
    })
  }

  /** 做一件客户点的事，做完回最新的设置。 */
  function serve(task: (ticket: UiAccountTicket) => Promise<Result<never> | void>): Promise<Result<DesktopControlSettings>> {
    return inOrder(async () => {
      const ticket = parts.captureAccount()
      if (!ticket || disposed) return uiErr('DESKTOP_ACTION_FAILED', customerCopy.actionFailed, { retryable: true })
      const refused = await task(ticket)
      if (refused) return refused
      showSettings()
      return uiOk(readSettings())
    }).catch((error: unknown) => {
      parts.log('warn', 'desktop-control.settings-failed', '电脑操控的设置没有保存', describe(error))
      showSettings()
      return uiErr('DESKTOP_ACTION_FAILED', customerCopy.actionFailed, { retryable: true })
    })
  }

  async function turnOn(ticket: UiAccountTicket): Promise<void> {
    await save(ticket, { enabled: true, openedBefore: true })
    const granted = await component.readPermissions()
    if (!ticket.isCurrent()) return
    permissions = granted
    downloadFailed = false
    parts.log('info', 'desktop-control.enabled', '客户打开了电脑操控')
  }

  function startDownload(ticket: UiAccountTicket): void {
    const stop = new AbortController()
    download = { percent: 0, stop }
    downloadFailed = false

    /** 取消了、又重新开始了，这一次就不算了。 */
    function isMine(): boolean {
      return download?.stop === stop
    }

    async function finish(): Promise<void> {
      if (!isMine()) return
      const status = await component.check()
      if (!isMine()) return
      download = null
      componentStatus = status
      downloadFailed = status !== 'ready'
      if (downloadFailed) return
      if (ticket.isCurrent()) await turnOn(ticket)
      else waitingToEnable = ticket
    }

    component.download((percent) => {
      if (!isMine()) return
      download = { percent, stop }
      showSettings()
    }, stop.signal).then(() => inOrder(finish)).catch((error: unknown) => {
      if (!isMine()) return
      download = null
      downloadFailed = true
      parts.log('warn', 'desktop-control.download-failed', '电脑操控的组件没有下载完', describe(error))
    }).finally(showSettings)
  }

  function cancelDownload(): void {
    const stop = download?.stop
    download = null
    downloadFailed = false
    waitingToEnable = null
    stop?.abort()
  }

  function operate(operationId: string, run: () => void): Result<null> {
    if (!operator.hasOperation(operationId)) return uiErr('DESKTOP_OPERATION_NOT_FOUND', customerCopy.operationOver)
    run()
    return uiOk(null)
  }

  const service: DesktopControlService = {
    getSettings: () => serve(load),
    enable: () => serve(async (ticket) => {
      await load(ticket)
      const state = readState()
      if (state.status === 'unavailable') return uiErr('DESKTOP_CONTROL_UNSUPPORTED', state.message)
      if (state.status === 'elevated') return uiErr('DESKTOP_CONTROL_UNSUPPORTED', customerCopy.elevated)
      if (state.status === 'downloading') return
      if (componentStatus === 'ready') await turnOn(ticket)
      else startDownload(ticket)
    }),
    disable() {
      // 关掉要当场生效：先停手，再去写文件。写不进去这一次也是关着的。
      changes += 1
      if (account) account = { ...account, preferences: { ...account.preferences, enabled: false } }
      operator.stopAll('customer')
      cancelDownload()
      return serve((ticket) => save(ticket, { enabled: false }))
    },
    cancelDownload() {
      cancelDownload()
      return serve(async () => undefined)
    },
    // 降下权限重新打开自己，要单独做、单独审，先请客户自己重开（docs/1.0/20 第 11 节）。
    restartNormally: async () => uiErr('DESKTOP_ACTION_FAILED', customerCopy.restartFailed),
    async openPermission({ permission }) {
      if (parts.platform !== 'darwin') return uiErr('DESKTOP_CONTROL_UNSUPPORTED', customerCopy.otherSystem)
      try {
        await parts.openPermission(permission)
        return uiOk(null)
      } catch (error) {
        parts.log('warn', 'desktop-control.permission-page-failed', '系统设置没有打开', describe(error))
        return uiErr('DESKTOP_ACTION_FAILED', customerCopy.permissionPageFailed, { retryable: true })
      }
    },
    setPauseOnInput: ({ enabled }) => serve((ticket) => save(ticket, { pauseOnInput: enabled })),
    getActivity: async ({ conversationId }) => uiOk(activities.get(conversationId) ?? null),
    async answerRequest({ requestId, answer }) {
      const outcome = operator.answerRequest(requestId, answer)
      if (outcome === 'answered') return uiOk(null)
      return outcome === 'expired' ? uiErr('DESKTOP_REQUEST_EXPIRED', customerCopy.requestExpired) : uiErr('DESKTOP_ACTION_FAILED', customerCopy.pressAgain, { retryable: true })
    },
    showDesktop: async ({ operationId }) => operate(operationId, parts.minimizeMainWindow),
    continueOperation: async ({ operationId }) => operate(operationId, () => operator.continueOperation(operationId)),
    stopOperation: async ({ operationId }) => operate(operationId, () => operator.stopOperation(operationId)),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }

  const stopFollowing = parts.remote.subscribe(() => {
    if (parts.remote.isOff()) operator.stopAll('interrupted')
    showSettings()
  })

  return {
    service,
    operator,
    isOn,
    refresh,
    quiesce: () => operator.stopAll('interrupted'),
    accountChanged({ userChanged }) {
      if (!userChanged) return
      // 上一个人的一样都不留给下一个人。
      operator.stopAll('interrupted')
      cancelDownload()
      account = null
      permissions = null
      activities.clear()
      untold.clear()
      shown = ''
    },
    transitionSettled() {
      const ticket = parts.captureAccount()
      if (!ticket || disposed) return
      // 同一个人重新登录，代次变了，界面那边要重新收一次。
      shown = ''
      for (const conversationId of untold) {
        const activity = activities.get(conversationId)
        if (activity) emit({ type: 'activity-changed', sessionRevision: ticket.lease.sessionRevision, activity })
      }
      untold.clear()
      const enabling = waitingToEnable
      waitingToEnable = null
      if (enabling?.isCurrent()) void inOrder(() => turnOn(enabling)).catch(() => undefined)
      void refresh()
    },
    activeWork: () => [
      { label: '电脑操控', count: operator.isBusy() ? 1 : 0, mayCost: true },
      { label: '下载电脑操控组件', count: download ? 1 : 0, mayCost: false },
    ],
    dispose() {
      disposed = true
      operator.stopAll('interrupted')
      cancelDownload()
      stopFollowing()
      listeners.clear()
      activities.clear()
      account = null
    },
  }
}
