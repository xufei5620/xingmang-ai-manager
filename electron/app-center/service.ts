import {
  APP_CENTER_APP_IDS,
  APP_CENTER_DISPLAY_NAMES,
  type AppCenterActiveTaskSummary,
  type AppCenterAppAvailability,
  type AppCenterAppDescriptor,
  type AppCenterAppId,
  type AppCenterAppResumeSnapshot,
  type AppCenterBackgroundAlert,
  type AppCenterDomainEvent,
  type AppCenterDomainService,
  type AppCenterErrorCode,
  type AppCenterOverlayKind,
  type AppCenterOverlayStateResult,
  type AppCenterPendingApprovalSummary,
} from '../ui-bridge/core/app-center-contract'
import { uiErr, uiOk, type UiAccountLease, type UiResult } from '../ui-bridge/core/common'
import { isAppCenterAppId, type AppChoiceStore } from './choice-store'

/** 一个领域替自己的应用报的：在做的、等客户点头的、出过什么错。只报当前账号的。 */
export interface AppActivity {
  readonly tasks?: readonly AppCenterActiveTaskSummary[]
  readonly approvals?: readonly AppCenterPendingApprovalSummary[]
  readonly mailPendingReplyCount?: number
  readonly alerts?: readonly Omit<AppCenterBackgroundAlert, 'acknowledged'>[]
}

export interface AppActivityReport {
  readonly items: readonly AppActivity[]
  /** 这次没报上来的领域。它的应用不能当成“没有在做的”。 */
  readonly failedDomainIds: readonly string[]
}

export interface AppCenterServiceOptions {
  readonly store: AppChoiceStore
  readonly captureAccount: () => { readonly lease: UiAccountLease; isCurrent(): boolean } | null
  readonly connectedDomainIds: () => readonly string[]
  readonly readActivity: () => AppActivityReport | Promise<AppActivityReport>
  readonly noteReadFailure: (error: unknown) => void
  readonly now?: () => Date
}

export interface AppCenterController {
  readonly service: AppCenterDomainService
  /** 这个应用在等客户的变了：重读一遍，告诉界面。 */
  activityChanged(appId: AppCenterAppId): Promise<void>
  /** 换了人：上一个人停在哪一页、看过哪些提醒都清掉，并让界面清草稿。 */
  resetForAccount(lease: UiAccountLease | null): void
  /** 界面关掉了，没有哪一页还开着。 */
  resetView(): void
  dispose(): void
}

/** 跟左侧栏的默认一致（xingmang/panels/app/navigation.ts 的 defaultPinnedAppIds）。 */
export const defaultMyAppIds: readonly AppCenterAppId[] = ['workbench', 'canvas', 'companion', 'compare', 'mail']

/** 各应用靠哪个领域撑着。对话和安装配置一直都在。 */
export const appDomainIds: Readonly<Record<AppCenterAppId, string | null>> = {
  chat: null,
  workbench: 'coding',
  canvas: 'canvas',
  compare: 'groupChat',
  mail: 'mail',
  companion: 'bots',
  remote: 'remoteControl',
  tools: null,
  automation: 'automations',
}

const unfinishedPhases: ReadonlySet<AppCenterActiveTaskSummary['phase']> = new Set(['queued', 'running', 'awaiting-approval'])

type AppCenterResult<TData> = UiResult<TData, AppCenterErrorCode>

function unauthenticated(): AppCenterResult<never> {
  return uiErr('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
}

function accountSwitched(): AppCenterResult<never> {
  return uiErr('ACCOUNT_SWITCHED', '账号已变化，请重新打开应用中心。')
}

function appNotFound(): AppCenterResult<never> {
  return uiErr('APP_NOT_FOUND', '没有找到这个应用。')
}

export function createAppCenterService(options: AppCenterServiceOptions): AppCenterController {
  const { store, captureAccount, readActivity } = options
  const listeners = new Set<(event: AppCenterDomainEvent) => void>()
  const acknowledgedAlertIds = new Set<string>()
  /** 后打开的排在后面，最后一个就是客户正看着的。 */
  let visibleAppIds: readonly AppCenterAppId[] = []
  let overlay: AppCenterOverlayKind = 'none'
  let choice: { readonly key: string; readonly appIds: readonly AppCenterAppId[] } | null = null
  let writing: Promise<unknown> = Promise.resolve()
  let reads = 0
  const newestReports = new Map<AppCenterAppId, { readonly order: number; readonly report: AppActivityReport }>()

  function nowIso(): string {
    return (options.now?.() ?? new Date()).toISOString()
  }

  function emit(event: AppCenterDomainEvent): void {
    for (const listener of [...listeners]) listener(event)
  }

  /**
   * 读一次要等各块都答完，先开始的可能后回来。每个应用只认最晚开始的那一次，不让旧件数盖住新的；
   * 这一次没读到这个应用的，不算新的，由用的地方照“没读到”处理。
   */
  async function readReports(): Promise<(appId: AppCenterAppId) => AppActivityReport> {
    const order = ++reads
    const report = await readActivity()
    return (appId) => {
      if (report.failedDomainIds.includes(appDomainIds[appId] ?? '')) return report
      const newest = newestReports.get(appId)
      if (newest && newest.order > order) return newest.report
      newestReports.set(appId, { order, report })
      return report
    }
  }

  function keyOf({ siteId, userId }: UiAccountLease): string {
    return `${siteId}-${userId}`
  }

  function myAppIds(lease: UiAccountLease): readonly AppCenterAppId[] {
    const key = keyOf(lease)
    if (choice?.key === key) return choice.appIds
    let stored: readonly AppCenterAppId[] | null = null
    try {
      stored = store.read(lease)
    } catch (error) {
      // 读不到只影响左侧栏放哪几个，用默认的，应用照样能打开。
      options.noteReadFailure(error)
    }
    choice = { key, appIds: stored ?? defaultMyAppIds }
    return choice.appIds
  }

  function availabilityOf(appId: AppCenterAppId, connected: readonly string[]): AppCenterAppAvailability {
    const domainId = appDomainIds[appId]
    if (domainId === null || connected.includes(domainId)) return { status: 'available', reason: null }
    return { status: 'unsupported-platform', reason: '当前版本暂不支持' }
  }

  function describeApps(lease: UiAccountLease): readonly AppCenterAppDescriptor[] {
    const chosen = myAppIds(lease)
    const connected = options.connectedDomainIds()
    return APP_CENTER_APP_IDS.map((appId) => ({
      appId,
      displayName: APP_CENTER_DISPLAY_NAMES[appId],
      availability: availabilityOf(appId, connected),
      inMyApps: chosen.includes(appId),
      backgroundExecutionSurvivesLeave: true,
      draftOwnedByRenderer: true,
      clearDraftOnAccountSwitch: true,
      isolatedViewSurface: appId === 'canvas',
      usesAutomationSchedule: appId === 'mail',
    }))
  }

  function activeAppId(): AppCenterAppId | null {
    return visibleAppIds.at(-1) ?? null
  }

  function snapshotOf(appId: AppCenterAppId, lease: UiAccountLease, report: AppActivityReport): AppCenterAppResumeSnapshot {
    const domainId = appDomainIds[appId]
    // 没读到就说没读到。回一份空的，客户会以为没有等着点头的事。
    if (domainId !== null && report.failedDomainIds.includes(domainId)) throw new Error(`没有读到 ${appId} 正在做的事`)
    const mailPendingReplyCount = appId === 'mail'
      ? report.items.find((item) => item.mailPendingReplyCount !== undefined)?.mailPendingReplyCount
      : undefined
    return {
      appId,
      displayName: APP_CENTER_DISPLAY_NAMES[appId],
      sessionRevision: lease.sessionRevision,
      isViewActive: visibleAppIds.includes(appId),
      activeTasks: report.items.flatMap(({ tasks = [] }) => tasks.filter((task) => task.appId === appId)),
      pendingApprovals: report.items.flatMap(({ approvals = [] }) => approvals.filter((approval) => approval.appId === appId)),
      ...(mailPendingReplyCount !== undefined && mailPendingReplyCount > 0 ? { mailPendingReplyCount } : {}),
      recentAlerts: report.items.flatMap(({ alerts = [] }) => alerts
        .filter((alert) => alert.appId === appId)
        .map((alert) => ({ ...alert, acknowledged: acknowledgedAlertIds.has(alert.alertId) }))),
      draftPolicy: { ownedByRenderer: true, clearOnSessionRevisionChange: true },
      snapshotAt: nowIso(),
    }
  }

  function overlayState(): AppCenterOverlayStateResult {
    return {
      overlay,
      activeAppId: activeAppId(),
      canvasYieldedForOverlay: activeAppId() === 'canvas' && overlay !== 'none',
      canvasCapabilitiesChanged: false,
      updatedAt: nowIso(),
    }
  }

  const service: AppCenterDomainService = {
    async listApps() {
      const account = captureAccount()
      return account ? uiOk(describeApps(account.lease)) : unauthenticated()
    },

    async setMyApps({ appIds }) {
      const account = captureAccount()
      if (!account) return unauthenticated()
      if (!appIds.every(isAppCenterAppId)) return appNotFound()
      const { lease } = account
      const next = [...new Set(appIds)]
      const write = writing.then(() => account.isCurrent()
        ? store.write(lease, next, () => { if (!account.isCurrent()) throw new Error('账号已变化') })
        : undefined)
      // 一次一个地写，后点的那次留在最后；前一次写失败不挡后一次。
      writing = write.catch(() => undefined)
      try {
        await write
      } catch (error) {
        if (account.isCurrent()) throw error
      }
      if (!account.isCurrent()) return accountSwitched()
      choice = { key: keyOf(lease), appIds: next }
      const apps = describeApps(lease)
      // 存的时候同一个人可能重新登录过，代次按最新的写，不然公用部分会把事件当成旧的丢掉。
      emit({ type: 'my-apps-changed', sessionRevision: account.lease.sessionRevision, apps })
      return uiOk(apps)
    },

    async getAppResumeSnapshot({ appId }) {
      const account = captureAccount()
      if (!account) return unauthenticated()
      if (!isAppCenterAppId(appId)) return appNotFound()
      const reportOf = await readReports()
      return account.isCurrent() ? uiOk(snapshotOf(appId, account.lease, reportOf(appId))) : accountSwitched()
    },

    async getOverviewSnapshot() {
      const account = captureAccount()
      if (!account) return unauthenticated()
      const reportOf = await readReports()
      if (!account.isCurrent()) return accountSwitched()
      const snapshots = APP_CENTER_APP_IDS.map((appId) => snapshotOf(appId, account.lease, reportOf(appId)))
      const { activeAppId: active, canvasYieldedForOverlay, updatedAt } = overlayState()
      return uiOk({
        sessionRevision: account.lease.sessionRevision,
        activeAppId: active,
        activeOverlay: overlay,
        canvasYieldedForOverlay,
        apps: describeApps(account.lease),
        totalActiveTaskCount: snapshots.reduce((total, { activeTasks }) => total + activeTasks.filter(({ phase }) => unfinishedPhases.has(phase)).length, 0),
        totalPendingApprovalCount: snapshots.reduce((total, { pendingApprovals }) => total + pendingApprovals.length, 0),
        updatedAt,
      })
    },

    // 离开一页只记下“没在看了”，在做的一件都不停：这里没有任何取消任务的入口。
    async notifyViewVisibility({ appId, visible }) {
      const account = captureAccount()
      if (!account) return unauthenticated()
      if (!isAppCenterAppId(appId)) return appNotFound()
      const { sessionRevision } = account.lease
      const others = visibleAppIds.filter((id) => id !== appId)
      visibleAppIds = visible ? [...others, appId] : others
      emit({ type: 'view-visibility-changed', sessionRevision, appId, visible, activeAppId: activeAppId() })
      const reportOf = await readReports()
      if (!account.isCurrent()) return accountSwitched()
      const resumeSnapshot = snapshotOf(appId, account.lease, reportOf(appId))
      if (visible) emit({ type: 'app-resume-updated', sessionRevision, snapshot: resumeSnapshot })
      return uiOk({ appId, visible, backgroundTasksPreserved: true, cancelledCount: 0, resumeSnapshot })
    },

    async setOverlayState(input) {
      const account = captureAccount()
      if (!account) return unauthenticated()
      overlay = input.overlay
      const state = overlayState()
      emit({ type: 'overlay-state-changed', sessionRevision: account.lease.sessionRevision, state })
      return uiOk(state)
    },

    async acknowledgeAlert({ appId, alertId }) {
      const account = captureAccount()
      if (!account) return unauthenticated()
      if (!isAppCenterAppId(appId)) return appNotFound()
      const reportOf = await readReports()
      if (!account.isCurrent()) return accountSwitched()
      const report = reportOf(appId)
      const alerts = report.items.flatMap(({ alerts: reported = [] }) => reported)
      if (!alerts.some((alert) => alert.alertId === alertId && alert.appId === appId)) {
        return uiErr('ALERT_NOT_FOUND', '这条提醒已经不在了。')
      }
      if (report.failedDomainIds.length === 0) {
        // 领域已经撤掉的提醒不用再记，不然开得越久记得越多。
        for (const known of acknowledgedAlertIds) if (!alerts.some((alert) => alert.alertId === known)) acknowledgedAlertIds.delete(known)
      }
      acknowledgedAlertIds.add(alertId)
      const snapshot = snapshotOf(appId, account.lease, report)
      emit({ type: 'app-resume-updated', sessionRevision: account.lease.sessionRevision, snapshot })
      return uiOk(snapshot)
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  function resetView(): void {
    visibleAppIds = []
    overlay = 'none'
  }

  return {
    service,
    async activityChanged(appId) {
      const account = captureAccount()
      if (!account || listeners.size === 0) return
      const reportOf = await readReports()
      // 没读到就不说，界面上留着原来那个数。
      if (!account.isCurrent()) return
      const report = reportOf(appId)
      if (report.failedDomainIds.includes(appDomainIds[appId] ?? '')) return
      emit({ type: 'app-resume-updated', sessionRevision: account.lease.sessionRevision, snapshot: snapshotOf(appId, account.lease, report) })
    },
    resetView,
    resetForAccount(lease) {
      resetView()
      choice = null
      acknowledgedAlertIds.clear()
      newestReports.clear()
      if (lease) emit({ type: 'account-scope-reset', sessionRevision: lease.sessionRevision, lease, clearRendererDrafts: true })
    },
    dispose() {
      listeners.clear()
      acknowledgedAlertIds.clear()
      newestReports.clear()
      resetView()
    },
  }
}
