// 本假后端只给界面看样子用，真实状态聚合与规则不以它为准；M1-10 落地时换成固定场景。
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
  type AppCenterSetMyAppsInput,
  type AppCenterViewVisibilityResult,
} from '../app-center-contract'
import type {
  ChatConversationDetail,
  ChatConversationListPage,
  ChatConversationSummary,
} from '../chat-contract'
import type { OrchestrationRunDetail } from '../orchestration-contract'
import { uiErr, uiOk, type UiAccountLease, type UiPlatformId, type UiResult, type UiUnsubscribe } from '../common'

export interface MockAppCenterStateReader {
  getLease(): UiAccountLease | null
  getSessionRevision(): number
  getPlatform?(): UiPlatformId
  now?(): Date
  listChatConversations?(): Promise<UiResult<ChatConversationListPage, string>>
  listAllChatConversations?(): Promise<UiResult<readonly ChatConversationSummary[], string>>
  getChatConversation?(conversationId: string): Promise<UiResult<ChatConversationDetail, string>>
  listOrchestrationRuns?(): readonly OrchestrationRunDetail[]
}

export interface MockAppCenterController {
  readonly service: AppCenterDomainService
  resetStateForAccountSwitch(previousRevision: number): void
  broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number): void
  upsertSyntheticTask(task: AppCenterActiveTaskSummary): void
  upsertSyntheticApproval(approval: AppCenterPendingApprovalSummary): void
  pushBackgroundAlert(alert: Omit<AppCenterBackgroundAlert, 'acknowledged'>): AppCenterBackgroundAlert
  setAppAvailability(appId: AppCenterAppId, availability: AppCenterAppAvailability | null): void
}

const VALID_APP_ID_SET = new Set<string>(APP_CENTER_APP_IDS)
const DEFAULT_MY_APP_IDS: readonly AppCenterAppId[] = ['chat', 'workbench', 'canvas', 'compare', 'tools']

function cloneTask(task: AppCenterActiveTaskSummary): AppCenterActiveTaskSummary {
  return { ...task }
}

function cloneApproval(approval: AppCenterPendingApprovalSummary): AppCenterPendingApprovalSummary {
  return { ...approval }
}

function cloneAlert(alert: AppCenterBackgroundAlert): AppCenterBackgroundAlert {
  return { ...alert }
}

function cloneSnapshot(snapshot: AppCenterAppResumeSnapshot): AppCenterAppResumeSnapshot {
  return {
    ...snapshot,
    activeTasks: snapshot.activeTasks.map(cloneTask),
    pendingApprovals: snapshot.pendingApprovals.map(cloneApproval),
    recentAlerts: snapshot.recentAlerts.map(cloneAlert),
    draftPolicy: { ...snapshot.draftPolicy },
  }
}

function cloneOverlayState(state: AppCenterOverlayStateResult): AppCenterOverlayStateResult {
  return { ...state }
}

function cloneDescriptor(d: AppCenterAppDescriptor): AppCenterAppDescriptor {
  return {
    ...d,
    availability: { ...d.availability },
  }
}

export function createMockAppCenterService(reader: MockAppCenterStateReader): MockAppCenterController {
  const listeners = new Set<(event: AppCenterDomainEvent) => void>()
  const syntheticTasks = new Map<string, AppCenterActiveTaskSummary>()
  const syntheticApprovals = new Map<string, AppCenterPendingApprovalSummary>()
  const alertsById = new Map<string, AppCenterBackgroundAlert>()
  const availabilityOverrides = new Map<AppCenterAppId, AppCenterAppAvailability>()
  let myAppIds = new Set<AppCenterAppId>(DEFAULT_MY_APP_IDS)
  let activeAppId: AppCenterAppId | null = 'chat'
  let visibleApps = new Set<AppCenterAppId>(['chat'])
  let activeOverlay: AppCenterOverlayKind = 'none'

  function resolveAvailability(appId: AppCenterAppId): AppCenterAppAvailability {
    const override = availabilityOverrides.get(appId)
    if (override) {
      return { ...override }
    }
    if (appId === 'remote') {
      return {
        status: 'needs-setup',
        reason: '尚未绑定手机遥控配对码，完成设置后即可使用。',
      }
    }
    return {
      status: 'available',
      reason: null,
    }
  }

  function buildDescriptors(): readonly AppCenterAppDescriptor[] {
    return APP_CENTER_APP_IDS.map((appId) => ({
      appId,
      displayName: APP_CENTER_DISPLAY_NAMES[appId],
      availability: resolveAvailability(appId),
      inMyApps: myAppIds.has(appId),
      backgroundExecutionSurvivesLeave: true,
      draftOwnedByRenderer: true,
      clearDraftOnAccountSwitch: true,
      isolatedViewSurface: appId === 'canvas',
      usesAutomationSchedule: appId === 'mail',
    }))
  }

  const nowIso = () => (reader.now ? reader.now() : new Date()).toISOString()

  let activeDispatchRevision: number | null = null
  let sameRevisionQueue: AppCenterDomainEvent[] = []
  let stateOpChain: Promise<void> = Promise.resolve()

  function enqueueSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = stateOpChain.then(fn, fn)
    stateOpChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function dispatchSingleEvent(event: AppCenterDomainEvent): void {
    if (event.sessionRevision !== reader.getSessionRevision()) {
      return
    }
    const snapshotListeners = [...listeners]
    for (const listener of snapshotListeners) {
      if (event.sessionRevision !== reader.getSessionRevision()) {
        break
      }
      if (!listeners.has(listener)) {
        continue
      }
      listener(event)
    }
  }

  function emitSequence(sessionRevision: number, events: readonly AppCenterDomainEvent[]): void {
    if (events.length === 0 || sessionRevision !== reader.getSessionRevision()) {
      return
    }
    const matching = events.filter((event) => event.sessionRevision === sessionRevision)
    if (matching.length === 0) {
      return
    }
    if (activeDispatchRevision !== null && sessionRevision === activeDispatchRevision) {
      sameRevisionQueue.push(...matching)
      return
    }
    const prevDispatchRevision = activeDispatchRevision
    const prevQueue = sameRevisionQueue
    activeDispatchRevision = sessionRevision
    sameRevisionQueue = [...matching]
    try {
      while (sameRevisionQueue.length > 0) {
        if (reader.getSessionRevision() !== activeDispatchRevision) {
          sameRevisionQueue = []
          break
        }
        const next = sameRevisionQueue.shift()!
        dispatchSingleEvent(next)
      }
    } finally {
      activeDispatchRevision = prevDispatchRevision
      sameRevisionQueue = prevDispatchRevision === reader.getSessionRevision() ? prevQueue : []
    }
  }

  function emit(event: AppCenterDomainEvent): void {
    emitSequence(event.sessionRevision, [event])
  }

  function requireAuth(): UiAccountLease | null {
    return reader.getLease()
  }

  function unauthErr(): UiResult<never, AppCenterErrorCode> {
    return uiErr('UNAUTHENTICATED', '请先登录星芒账号后进入应用中心。', { actionHint: 'sign-in' })
  }

  function accountSwitchedErr(): UiResult<never, AppCenterErrorCode> {
    return uiErr('ACCOUNT_SWITCHED', '当前账号已切换，已取消过期页面的状态读取与更新。')
  }

  function isLeaseStillCurrent(expectedLease: UiAccountLease, expectedRev: number): boolean {
    if (reader.getSessionRevision() !== expectedRev) {
      return false
    }
    const curLease = reader.getLease()
    if (!curLease) {
      return false
    }
    return (
      curLease.siteId === expectedLease.siteId &&
      curLease.userId === expectedLease.userId &&
      curLease.sessionRevision === expectedRev
    )
  }

  async function collectSnapshotForApp(
    appId: AppCenterAppId,
    expectedLease: UiAccountLease,
    expectedRev: number,
    options?: {
      readonly viewActiveOverride?: boolean
      readonly acknowledgedAlertId?: string
    },
  ): Promise<UiResult<AppCenterAppResumeSnapshot, AppCenterErrorCode>> {
    if (!isLeaseStillCurrent(expectedLease, expectedRev)) {
      return accountSwitchedErr()
    }

    const activeTasks: AppCenterActiveTaskSummary[] = []
    const pendingApprovals: AppCenterPendingApprovalSummary[] = []

    if (appId === 'chat' && (reader.listAllChatConversations || reader.listChatConversations)) {
      let conversations: readonly ChatConversationSummary[] = []
      if (reader.listAllChatConversations) {
        const listRes = await reader.listAllChatConversations()
        if (!isLeaseStillCurrent(expectedLease, expectedRev)) {
          return accountSwitchedErr()
        }
        if (listRes.ok) {
          conversations = listRes.data
        } else if (listRes.error.code === 'ACCOUNT_SWITCHED') {
          return accountSwitchedErr()
        }
      } else if (reader.listChatConversations) {
        const listRes = await reader.listChatConversations()
        if (!isLeaseStillCurrent(expectedLease, expectedRev)) {
          return accountSwitchedErr()
        }
        if (listRes.ok) {
          conversations = listRes.data.items
        }
      }

      for (const conv of conversations) {
        if (conv.owner.siteId !== expectedLease.siteId || conv.owner.userId !== expectedLease.userId) {
          continue
        }
        if (conv.runState === 'running' || conv.runState === 'stopping' || conv.runState === 'awaiting-answer') {
          activeTasks.push({
            taskId: `chat-conv-${conv.conversationId}`,
            appId: 'chat',
            title: conv.title,
            phase: conv.runState === 'awaiting-answer' ? 'awaiting-approval' : 'running',
            currentStepLabel: conv.runState === 'awaiting-answer' ? '等待客户回答当前请求' : '正在生成回复',
            startedAt: conv.createdAt,
            updatedAt: conv.updatedAt,
            elapsedMs: 1200,
            continuesInBackground: true,
            resourceRef: conv.conversationId,
          })
        }
        if (conv.hasPendingRequest) {
          let approvalKind: AppCenterPendingApprovalSummary['kind'] = 'permission'
          let approvalSummary = '当前对话有一项待你确认的请求。'
          let approvalStepLabel = '等待客户点头'
          if (reader.getChatConversation) {
            const detailRes = await reader.getChatConversation(conv.conversationId)
            if (!isLeaseStillCurrent(expectedLease, expectedRev)) {
              return accountSwitchedErr()
            }
            if (detailRes.ok && detailRes.data.pendingRequest?.kind === 'question') {
              approvalKind = 'question'
              approvalSummary =
                detailRes.data.pendingRequest.questions[0]?.question ?? '当前对话有一个问题等待你回答。'
              approvalStepLabel = '等待客户回答'
            }
          }
          pendingApprovals.push({
            approvalId: `chat-req-${conv.conversationId}`,
            appId: 'chat',
            kind: approvalKind,
            title: conv.title,
            summary: approvalSummary,
            stepLabel: approvalStepLabel,
            createdAt: conv.updatedAt,
            resourceRef: conv.conversationId,
          })
        }
      }
    }

    if (appId === 'workbench' && reader.listOrchestrationRuns) {
      if (!isLeaseStillCurrent(expectedLease, expectedRev)) {
        return accountSwitchedErr()
      }
      for (const run of reader.listOrchestrationRuns()) {
        if (run.owner.siteId !== expectedLease.siteId || run.owner.userId !== expectedLease.userId) {
          continue
        }
        if (run.status === 'awaiting-plan-confirm') {
          activeTasks.push({
            taskId: `orc-plan-${run.runId}`,
            appId: 'workbench',
            title: run.title,
            phase: 'awaiting-approval',
            currentStepLabel: '任务清单等待客户确认',
            startedAt: run.createdAt,
            updatedAt: run.updatedAt,
            elapsedMs: 0,
            continuesInBackground: true,
            resourceRef: run.runId,
          })
          pendingApprovals.push({
            approvalId: `orc-plan-confirm-${run.runId}`,
            appId: 'workbench',
            kind: 'plan-confirm',
            title: run.title,
            summary: '主会话已提交派活任务清单，等待你确认后开始执行。',
            stepLabel: '待确认派活清单',
            createdAt: run.updatedAt,
            resourceRef: run.runId,
          })
        }
        if (run.coordinatorSelfNeedsCustomerPrompt) {
          pendingApprovals.push({
            approvalId: `orc-coord-self-${run.runId}`,
            appId: 'workbench',
            kind: 'plan-confirm',
            title: `${run.title}（主会话自改行）`,
            summary: '主会话经提醒仍未结束自己的改动行，等你决定是否继续。',
            stepLabel: '等客户决定是否继续',
            createdAt: run.updatedAt,
            resourceRef: run.runId,
          })
        }
        for (const worker of run.workers) {
          if (
            worker.status === 'running' ||
            worker.status === 'reworking' ||
            worker.status === 'queued' ||
            worker.status === 'awaiting-customer' ||
            worker.status === 'awaiting-coordinator-review' ||
            worker.status === 'stopping-unconfirmed'
          ) {
            const phase: AppCenterActiveTaskSummary['phase'] =
              worker.status === 'awaiting-customer'
                ? 'awaiting-approval'
                : worker.status === 'queued'
                  ? 'queued'
                  : 'running'
            const stepLabel =
              worker.status === 'awaiting-customer'
                ? '需要客户拍板确认'
                : worker.status === 'stopping-unconfirmed'
                  ? '正在停止（停清待确认）'
                  : worker.status === 'awaiting-coordinator-review'
                    ? '等待主会话验收'
                    : worker.waitingForLabel ?? `第 ${worker.currentRound} 轮执行中`
            activeTasks.push({
              taskId: `orc-${run.runId}-${worker.taskId}`,
              appId: 'workbench',
              title: worker.title,
              phase,
              currentStepLabel: stepLabel,
              startedAt: run.createdAt,
              updatedAt: run.updatedAt,
              elapsedMs: worker.elapsedMs,
              continuesInBackground: true,
              resourceRef: run.runId,
            })
          }

          if (worker.pendingReopenConfirm) {
            pendingApprovals.push({
              approvalId: `orc-apr-${run.runId}-${worker.taskId}`,
              appId: 'workbench',
              kind: 'fresh-reopen',
              title: worker.title,
              summary: worker.pendingReopenConfirm.customerMessage,
              stepLabel: '等你确认新开会话',
              createdAt: run.updatedAt,
              resourceRef: run.runId,
            })
          } else if (worker.pendingQuestion) {
            const stopReason = worker.pendingQuestion.stopReason
            let approvalKind: AppCenterPendingApprovalSummary['kind'] = 'question'
            let stepLabel = '等你回答'
            if (stopReason === 'permission-approval') {
              approvalKind = 'permission'
              stepLabel = '等你批准权限'
            } else if (stopReason === 'provider-or-billing-switch') {
              approvalKind = 'billing-action'
              stepLabel = '等你切换或确认来源'
            } else if (stopReason === 'fresh-reopen-required') {
              approvalKind = 'fresh-reopen'
              stepLabel = '等你确认新开会话'
            } else if (stopReason !== null) {
              approvalKind = 'plan-confirm'
              stepLabel = '等你拍板'
            }
            pendingApprovals.push({
              approvalId: `orc-apr-${run.runId}-${worker.taskId}`,
              appId: 'workbench',
              kind: approvalKind,
              title: worker.title,
              summary: worker.pendingQuestion.prompt,
              stepLabel,
              createdAt: worker.pendingQuestion.createdAt,
              resourceRef: run.runId,
            })
          } else if (worker.status === 'awaiting-customer') {
            pendingApprovals.push({
              approvalId: `orc-apr-${run.runId}-${worker.taskId}`,
              appId: 'workbench',
              kind: 'plan-confirm',
              title: worker.title,
              summary: worker.unconfirmedReportHold
                ? '同秒交回核对保留成果，等你决定如何继续。'
                : '当前子任务已暂停，等待客户拍板确认。',
              stepLabel: '等你拍板',
              createdAt: run.updatedAt,
              resourceRef: run.runId,
            })
          }
        }
      }
    }

    if (!isLeaseStillCurrent(expectedLease, expectedRev)) {
      return accountSwitchedErr()
    }

    for (const task of syntheticTasks.values()) {
      if (task.appId === appId) activeTasks.push(cloneTask(task))
    }
    for (const apr of syntheticApprovals.values()) {
      if (apr.appId === appId) pendingApprovals.push(cloneApproval(apr))
    }
    const recentAlerts = [...alertsById.values()]
      .filter((a) => a.appId === appId)
      .map((a) =>
        cloneAlert(options?.acknowledgedAlertId === a.alertId ? { ...a, acknowledged: true } : a),
      )

    const isViewActive = options?.viewActiveOverride !== undefined ? options.viewActiveOverride : visibleApps.has(appId)

    return uiOk<AppCenterAppResumeSnapshot>({
      appId,
      displayName: APP_CENTER_DISPLAY_NAMES[appId],
      sessionRevision: expectedRev,
      isViewActive,
      activeTasks,
      pendingApprovals,
      recentAlerts,
      draftPolicy: {
        ownedByRenderer: true,
        clearOnSessionRevisionChange: true,
      },
      snapshotAt: nowIso(),
    })
  }

  const service: AppCenterDomainService = {
    async listApps() {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      return uiOk(buildDescriptors())
    },

    async setMyApps(input: AppCenterSetMyAppsInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const requested = [...input.appIds]
      for (const appId of requested) {
        if (!VALID_APP_ID_SET.has(appId)) {
          return uiErr('APP_NOT_FOUND', `自选列表包含未知应用标识：${String(appId)}。`)
        }
      }
      const startRev = reader.getSessionRevision()
      myAppIds = new Set<AppCenterAppId>(requested)
      const nextDescriptors = buildDescriptors()
      emit({
        type: 'my-apps-changed',
        sessionRevision: startRev,
        apps: nextDescriptors.map(cloneDescriptor),
      })
      if (!isLeaseStillCurrent(lease, startRev)) {
        return accountSwitchedErr()
      }
      return uiOk(nextDescriptors)
    },

    async getAppResumeSnapshot(input) {
      const { appId } = input
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (!VALID_APP_ID_SET.has(appId)) {
        return uiErr('APP_NOT_FOUND', '未找到对应的应用页面。')
      }
      const startRev = reader.getSessionRevision()
      const snapRes = await collectSnapshotForApp(appId, lease, startRev)
      if (!snapRes.ok) return snapRes
      if (!isLeaseStillCurrent(lease, startRev)) {
        return accountSwitchedErr()
      }
      return uiOk(cloneSnapshot(snapRes.data))
    },

    async getOverviewSnapshot() {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const startRev = reader.getSessionRevision()
      let totalActive = 0
      let totalApprovals = 0
      for (const appId of APP_CENTER_APP_IDS) {
        const snapRes = await collectSnapshotForApp(appId, lease, startRev)
        if (!snapRes.ok) return snapRes
        if (!isLeaseStillCurrent(lease, startRev)) {
          return accountSwitchedErr()
        }
        totalActive += snapRes.data.activeTasks.filter(
          (t) => t.phase === 'running' || t.phase === 'queued' || t.phase === 'awaiting-approval',
        ).length
        totalApprovals += snapRes.data.pendingApprovals.length
      }
      if (!isLeaseStillCurrent(lease, startRev)) {
        return accountSwitchedErr()
      }
      return uiOk({
        sessionRevision: startRev,
        activeAppId,
        activeOverlay,
        canvasYieldedForOverlay: activeAppId === 'canvas' && activeOverlay !== 'none',
        apps: buildDescriptors(),
        totalActiveTaskCount: totalActive,
        totalPendingApprovalCount: totalApprovals,
        updatedAt: nowIso(),
      })
    },

    async notifyViewVisibility(input) {
      const { appId, visible } = input
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (!VALID_APP_ID_SET.has(appId)) {
        return uiErr('APP_NOT_FOUND', '未找到对应的应用页面。')
      }
      const startRev = reader.getSessionRevision()
      return enqueueSerialized(async () => {
        if (!isLeaseStillCurrent(lease, startRev)) {
          return accountSwitchedErr()
        }
        const snapRes = await collectSnapshotForApp(appId, lease, startRev, {
          viewActiveOverride: visible,
        })
        if (!snapRes.ok) return snapRes
        if (!isLeaseStillCurrent(lease, startRev)) {
          return accountSwitchedErr()
        }

        if (visible) {
          visibleApps.delete(appId)
          visibleApps.add(appId)
          activeAppId = appId
        } else {
          visibleApps.delete(appId)
          if (activeAppId === appId) {
            if (visibleApps.size > 0) {
              const visibleList = [...visibleApps]
              activeAppId = visibleList[visibleList.length - 1]!
            } else {
              activeAppId = null
            }
          }
        }

        const eventsToEmit: AppCenterDomainEvent[] = [
          {
            type: 'view-visibility-changed',
            sessionRevision: startRev,
            appId,
            visible,
            activeAppId,
          },
        ]
        if (visible) {
          eventsToEmit.push({
            type: 'app-resume-updated',
            sessionRevision: startRev,
            snapshot: cloneSnapshot(snapRes.data),
          })
        }
        emitSequence(startRev, eventsToEmit)

        if (!isLeaseStillCurrent(lease, startRev)) {
          return accountSwitchedErr()
        }

        return uiOk<AppCenterViewVisibilityResult>({
          appId,
          visible,
          backgroundTasksPreserved: true,
          cancelledCount: 0,
          resumeSnapshot: cloneSnapshot(snapRes.data),
        })
      })
    },

    async setOverlayState(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (input.overlay !== 'none' && input.overlay !== 'billing' && input.overlay !== 'settings') {
        return uiErr('INVALID_INPUT', '无效的盖层类型。')
      }
      const currentRev = reader.getSessionRevision()
      activeOverlay = input.overlay
      const state: AppCenterOverlayStateResult = {
        overlay: activeOverlay,
        activeAppId,
        canvasYieldedForOverlay: activeAppId === 'canvas' && activeOverlay !== 'none',
        canvasCapabilitiesChanged: false,
        updatedAt: nowIso(),
      }
      emit({
        type: 'overlay-state-changed',
        sessionRevision: currentRev,
        state: cloneOverlayState(state),
      })
      if (!isLeaseStillCurrent(lease, currentRev)) {
        return accountSwitchedErr()
      }
      return uiOk(cloneOverlayState(state))
    },

    async acknowledgeAlert(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (!VALID_APP_ID_SET.has(input.appId)) {
        return uiErr('APP_NOT_FOUND', '未找到对应的应用页面。')
      }
      const existing = alertsById.get(input.alertId)
      if (!existing || existing.appId !== input.appId) {
        return uiErr('ALERT_NOT_FOUND', '未找到要确认的后台提醒。')
      }
      const startRev = reader.getSessionRevision()
      return enqueueSerialized(async () => {
        if (!isLeaseStillCurrent(lease, startRev)) {
          return accountSwitchedErr()
        }
        const snapRes = await collectSnapshotForApp(input.appId, lease, startRev, {
          acknowledgedAlertId: input.alertId,
        })
        if (!snapRes.ok) return snapRes
        if (!isLeaseStillCurrent(lease, startRev)) {
          return accountSwitchedErr()
        }
        const latestExisting = alertsById.get(input.alertId)
        if (!latestExisting || latestExisting.appId !== input.appId) {
          return uiErr('ALERT_NOT_FOUND', '未找到要确认的后台提醒。')
        }
        alertsById.set(input.alertId, { ...latestExisting, acknowledged: true })
        const rebuiltSnap: AppCenterAppResumeSnapshot = {
          ...snapRes.data,
          isViewActive: visibleApps.has(input.appId),
          recentAlerts: [...alertsById.values()]
            .filter((a) => a.appId === input.appId)
            .map(cloneAlert),
        }
        emit({
          type: 'app-resume-updated',
          sessionRevision: startRev,
          snapshot: cloneSnapshot(rebuiltSnap),
        })
        if (!isLeaseStillCurrent(lease, startRev)) {
          return accountSwitchedErr()
        }
        return uiOk(cloneSnapshot(rebuiltSnap))
      })
    },

    subscribe(listener): UiUnsubscribe {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    service,
    resetStateForAccountSwitch(_previousRevision: number) {
      syntheticTasks.clear()
      syntheticApprovals.clear()
      alertsById.clear()
      availabilityOverrides.clear()
      myAppIds = new Set<AppCenterAppId>(DEFAULT_MY_APP_IDS)
      activeOverlay = 'none'
      activeAppId = 'chat'
      visibleApps = new Set(['chat'])
      activeDispatchRevision = null
      sameRevisionQueue = []
    },
    broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number) {
      if (reader.getSessionRevision() !== targetRevision) return
      emit({
        type: 'account-scope-reset',
        sessionRevision: targetRevision,
        lease: lease ? { ...lease } : null,
        clearRendererDrafts: true,
      })
    },
    upsertSyntheticTask(task) {
      syntheticTasks.set(task.taskId, cloneTask(task))
    },
    upsertSyntheticApproval(approval) {
      syntheticApprovals.set(approval.approvalId, cloneApproval(approval))
    },
    pushBackgroundAlert(alert) {
      const full: AppCenterBackgroundAlert = { ...alert, acknowledged: false }
      alertsById.set(full.alertId, cloneAlert(full))
      return cloneAlert(full)
    },
    setAppAvailability(appId, availability) {
      if (!VALID_APP_ID_SET.has(appId)) return
      if (availability === null) {
        availabilityOverrides.delete(appId)
      } else {
        availabilityOverrides.set(appId, { ...availability })
      }
    },
  }
}
