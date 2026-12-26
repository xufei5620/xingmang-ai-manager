import type {
  DesktopControlActivity, DesktopControlErrorCode, DesktopControlEvent, DesktopControlService, DesktopControlSettings, DesktopRequestAnswer, DesktopSystemPermission,
} from '../../../core/desktop-control-contract'
import type { UiResult } from '../../../core/index'
import type { UiDomainApi, UiDomainBaseErrorCode } from '../bridge'
import { createObservable } from '../observable'

/**
 * 界面这一头：设置，和每条对话最近的那一件。绑在一次登录上，换了账号、续了期就重新建一份。
 * 每次都跟主进程要，不在界面里存。
 */

export interface DesktopSessionState {
  /** 还没读到时是 null。 */
  readonly settings: DesktopControlSettings | null
  readonly settingsFailed: boolean
  readonly activities: Readonly<Record<string, DesktopControlActivity>>
  /** 正在交上去的那一次回答。这时再点不算。 */
  readonly answeringRequestId: string | null
}

export interface DesktopSession {
  getState(): DesktopSessionState
  subscribe(listener: () => void): () => void
  /** 开始收事件、读设置。回来的函数用来停。 */
  start(): () => void
  reloadSettings(): Promise<void>
  /** 打开一条对话时叫，补上打开之前发生的那一件。 */
  openConversation(conversationId: string): Promise<void>
  enable(): Promise<void>
  disable(): Promise<void>
  cancelDownload(): Promise<void>
  setPauseOnInput(enabled: boolean): Promise<void>
  restartNormally(): Promise<void>
  openPermission(permission: DesktopSystemPermission): Promise<void>
  answer(requestId: string, answer: DesktopRequestAnswer): Promise<void>
  showDesktop(operationId: string): Promise<void>
  continueOperation(operationId: string): Promise<void>
  stopOperation(operationId: string): Promise<void>
}

export interface DesktopSessionOptions {
  readonly api: UiDomainApi<DesktopControlService>
  notify(text: string): void
}

type Answer<T> = UiResult<T, DesktopControlErrorCode | UiDomainBaseErrorCode>

export const emptyDesktopState: DesktopSessionState = { settings: null, settingsFailed: false, activities: {}, answeringRequestId: null }

const failedText = '没有成功，请重试'

export function createDesktopSession({ api, notify }: DesktopSessionOptions): DesktopSession {
  const store = createObservable<DesktopSessionState>(emptyDesktopState)
  /** 收到过几次设置的事件。问的时候又来了新的，回来的那一份就是旧的。 */
  let settingsEvents = 0
  const activityEvents = new Map<string, number>()
  let stopped = true

  function onEvent(event: DesktopControlEvent): void {
    if (event.type === 'settings-changed') {
      settingsEvents += 1
      store.setState((current) => ({ ...current, settings: event.settings, settingsFailed: false }))
      return
    }
    const { conversationId } = event.activity
    activityEvents.set(conversationId, (activityEvents.get(conversationId) ?? 0) + 1)
    store.setState((current) => ({ ...current, activities: { ...current.activities, [conversationId]: event.activity } }))
  }

  /** 换了账号以后，旧的这一份什么都不说。 */
  function report(result: Extract<Answer<never>, { readonly ok: false }>): void {
    if (!stopped && result.error.code !== 'ACCOUNT_SWITCHED') notify(result.error.customerMessage)
  }

  async function ask<T>(call: () => Promise<Answer<T>>): Promise<Answer<T> | null> {
    try {
      return await call()
    } catch {
      return null
    }
  }

  async function changeSettings(call: () => Promise<Answer<DesktopControlSettings>>, quiet = false): Promise<void> {
    const seen = settingsEvents
    const result = await ask(call)
    if (stopped) return
    if (result?.ok) {
      if (seen === settingsEvents) store.setState((current) => ({ ...current, settings: result.data, settingsFailed: false }))
      return
    }
    if (quiet) store.setState((current) => ({ ...current, settingsFailed: current.settings === null }))
    else if (result) report(result)
    else notify(failedText)
  }

  async function act(call: () => Promise<Answer<null>>): Promise<void> {
    const result = await ask(call)
    if (stopped || result?.ok) return
    if (result) report(result)
    else notify(failedText)
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    start() {
      stopped = false
      const unsubscribe = api.subscribe(onEvent)
      void changeSettings(() => api.getSettings(), true)
      return () => {
        stopped = true
        unsubscribe()
      }
    },
    reloadSettings: () => changeSettings(() => api.getSettings(), true),
    async openConversation(conversationId) {
      const seen = activityEvents.get(conversationId)
      const result = await ask(() => api.getActivity({ conversationId }))
      if (stopped || !result?.ok || activityEvents.get(conversationId) !== seen) return
      const activity = result.data
      if (activity) store.setState((current) => ({ ...current, activities: { ...current.activities, [conversationId]: activity } }))
    },
    enable: () => changeSettings(() => api.enable()),
    disable: () => changeSettings(() => api.disable()),
    cancelDownload: () => changeSettings(() => api.cancelDownload()),
    setPauseOnInput: (enabled) => changeSettings(() => api.setPauseOnInput({ enabled })),
    restartNormally: () => act(() => api.restartNormally()),
    openPermission: (permission) => act(() => api.openPermission({ permission })),
    async answer(requestId, answer) {
      // 拒绝随时能点；允许点了一次还没回来，就不再发第二次。
      if (answer !== 'refuse' && store.getState().answeringRequestId === requestId) return
      store.setState((current) => ({ ...current, answeringRequestId: requestId }))
      await act(() => api.answerRequest({ requestId, answer }))
      store.setState((current) => current.answeringRequestId === requestId ? { ...current, answeringRequestId: null } : current)
    },
    showDesktop: (operationId) => act(() => api.showDesktop({ operationId })),
    continueOperation: (operationId) => act(() => api.continueOperation({ operationId })),
    stopOperation: (operationId) => act(() => api.stopOperation({ operationId })),
  }
}
