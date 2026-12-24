import {
  APP_CENTER_APP_IDS,
  APP_CENTER_DISPLAY_NAMES,
  type AppCenterActiveTaskSummary,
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
  type AppCenterViewVisibilityResult,
} from '../app-center-contract'
import type { ChatConversationListPage } from '../chat-contract'
import type { OrchestrationRunDetail } from '../orchestration-contract'
import { uiErr, uiOk, type UiAccountLease, type UiResult, type UiUnsubscribe } from '../common'

export interface MockAppCenterStateReader {
  getLease(): UiAccountLease | null
  getSessionRevision(): number
  now?(): Date
  listChatConversations?(): Promise<UiResult<ChatConversationListPage, string>>
  listOrchestrationRuns?(): readonly OrchestrationRunDetail[]
}

export interface MockAppCenterController {
  readonly service: AppCenterDomainService
  resetStateForAccountSwitch(previousRevision: number): void
  broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number): void
  upsertSyntheticTask(task: AppCenterActiveTaskSummary): void
  upsertSyntheticApproval(approval: AppCenterPendingApprovalSummary): void
  pushBackgroundAlert(alert: Omit<AppCenterBackgroundAlert, 'acknowledged'>): AppCenterBackgroundAlert
}

const VALID_APP_ID_SET = new Set<string>(APP_CENTER_APP_IDS)

function buildDescriptors(): readonly AppCenterAppDescriptor[] {
  return APP_CENTER_APP_IDS.map((appId) => ({
    appId,
    displayName: APP_CENTER_DISPLAY_NAMES[appId],
    backgroundExecutionSurvivesLeave: true,
    draftOwnedByRenderer: true,
    clearDraftOnAccountSwitch: true,
    isolatedViewSurface: appId === 'canvas',
    usesAutomationSchedule: appId === 'mail',
  }))
}

export function createMockAppCenterService(reader: MockAppCenterStateReader): MockAppCenterController {
  const listeners = new Set<(event: AppCenterDomainEvent) => void>()
  const syntheticTasks = new Map<string, AppCenterActiveTaskSummary>()
  const syntheticApprovals = new Map<string, AppCenterPendingApprovalSummary>()
  const alertsById = new Map<string, AppCenterBackgroundAlert>()
  let activeAppId: AppCenterAppId = 'chat'
  let visibleApps = new Set<AppCenterAppId>(['chat'])
  let activeOverlay: AppCenterOverlayKind = 'none'

  const nowIso = () => (reader.now ? reader.now() : new Date()).toISOString()

  function emit(event: AppCenterDomainEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  function requireAuth(): UiAccountLease | null {
    return reader.getLease()
  }

  function unauthErr(): UiResult<never, AppCenterErrorCode> {
    return uiErr('UNAUTHENTICATED', '请先登录星芒账号后进入应用中心。', { actionHint: 'sign-in' })
  }

  async function collectSnapshotForApp(appId: AppCenterAppId, _lease: UiAccountLease): Promise<AppCenterAppResumeSnapshot> {
    const rev = reader.getSessionRevision()
    const now = nowIso()
    const activeTasks: AppCenterActiveTaskSummary[] = []
    const pendingApprovals: AppCenterPendingApprovalSummary[] = []

    if (appId === 'chat' && reader.listChatConversations) {
      const listRes = await reader.listChatConversations()
      if (listRes.ok) {
        for (const conv of listRes.data.items) {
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
            pendingApprovals.push({
              approvalId: `chat-req-${conv.conversationId}`,
              appId: 'chat',
              kind: 'permission',
              title: conv.title,
              summary: '当前对话有一项待你确认的请求。',
              stepLabel: '等待客户点头',
              createdAt: conv.updatedAt,
              resourceRef: conv.conversationId,
            })
          }
        }
      }
    }

    if (appId === 'workbench' && reader.listOrchestrationRuns) {
      for (const run of reader.listOrchestrationRuns()) {
        for (const worker of run.workers) {
          if (
            worker.status === 'running' ||
            worker.status === 'reworking' ||
            worker.status === 'queued' ||
            worker.status === 'awaiting-customer' ||
            worker.status === 'awaiting-coordinator-review'
          ) {
            activeTasks.push({
              taskId: `orc-${run.runId}-${worker.taskId}`,
              appId: 'workbench',
              title: worker.title,
              phase:
                worker.status === 'awaiting-customer'
                  ? 'awaiting-approval'
                  : worker.status === 'queued'
                    ? 'queued'
                    : 'running',
              currentStepLabel:
                worker.status === 'awaiting-customer'
                  ? '需要客户拍板确认'
                  : worker.waitingForLabel ?? `第 ${worker.currentRound} 轮执行中`,
              startedAt: run.createdAt,
              updatedAt: run.updatedAt,
              elapsedMs: worker.elapsedMs,
              continuesInBackground: true,
              resourceRef: run.runId,
            })
          }
          if (worker.status === 'awaiting-customer' || worker.pendingReopenConfirm) {
            pendingApprovals.push({
              approvalId: `orc-apr-${run.runId}-${worker.taskId}`,
              appId: 'workbench',
              kind: worker.pendingReopenConfirm ? 'fresh-reopen' : 'permission',
              title: worker.title,
              summary: worker.pendingReopenConfirm?.customerMessage ?? worker.pendingQuestion?.prompt ?? '等待客户确认继续执行。',
              stepLabel: '等你点头',
              createdAt: run.updatedAt,
              resourceRef: run.runId,
            })
          }
        }
      }
    }

    for (const task of syntheticTasks.values()) {
      if (task.appId === appId) activeTasks.push({ ...task })
    }
    for (const apr of syntheticApprovals.values()) {
      if (apr.appId === appId) pendingApprovals.push({ ...apr })
    }
    const recentAlerts = [...alertsById.values()].filter((a) => a.appId === appId)

    return {
      appId,
      displayName: APP_CENTER_DISPLAY_NAMES[appId],
      sessionRevision: rev,
      isViewActive: visibleApps.has(appId),
      activeTasks,
      pendingApprovals,
      recentAlerts,
      draftPolicy: {
        ownedByRenderer: true,
        clearOnSessionRevisionChange: true,
      },
      snapshotAt: now,
    }
  }

  const service: AppCenterDomainService = {
    async listApps() {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      return uiOk(buildDescriptors())
    },

    async getAppResumeSnapshot(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (!VALID_APP_ID_SET.has(input.appId)) {
        return uiErr('APP_NOT_FOUND', '未找到对应的应用页面。')
      }
      return uiOk(await collectSnapshotForApp(input.appId, lease))
    },

    async getOverviewSnapshot() {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      let totalActive = 0
      let totalApprovals = 0
      for (const appId of APP_CENTER_APP_IDS) {
        const snap = await collectSnapshotForApp(appId, lease)
        totalActive += snap.activeTasks.filter((t) => t.phase === 'running' || t.phase === 'queued' || t.phase === 'awaiting-approval').length
        totalApprovals += snap.pendingApprovals.length
      }
      return uiOk({
        sessionRevision: reader.getSessionRevision(),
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
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (!VALID_APP_ID_SET.has(input.appId)) {
        return uiErr('APP_NOT_FOUND', '未找到对应的应用页面。')
      }
      if (input.visible) {
        visibleApps.add(input.appId)
        activeAppId = input.appId
      } else {
        visibleApps.delete(input.appId)
      }
      const resumeSnapshot = await collectSnapshotForApp(input.appId, lease)
      const rev = reader.getSessionRevision()
      emit({
        type: 'view-visibility-changed',
        sessionRevision: rev,
        appId: input.appId,
        visible: input.visible,
        activeAppId,
      })
      if (input.visible) {
        emit({ type: 'app-resume-updated', sessionRevision: rev, snapshot: resumeSnapshot })
      }
      return uiOk<AppCenterViewVisibilityResult>({
        appId: input.appId,
        visible: input.visible,
        backgroundTasksPreserved: true,
        cancelledCount: 0,
        resumeSnapshot,
      })
    },

    async setOverlayState(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (input.overlay !== 'none' && input.overlay !== 'billing' && input.overlay !== 'settings') {
        return uiErr('INVALID_INPUT', '无效的盖层类型。')
      }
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
        sessionRevision: reader.getSessionRevision(),
        state,
      })
      return uiOk(state)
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
      alertsById.set(input.alertId, { ...existing, acknowledged: true })
      const snap = await collectSnapshotForApp(input.appId, lease)
      emit({ type: 'app-resume-updated', sessionRevision: reader.getSessionRevision(), snapshot: snap })
      return uiOk(snap)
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
      activeOverlay = 'none'
      activeAppId = 'chat'
      visibleApps = new Set(['chat'])
    },
    broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number) {
      if (reader.getSessionRevision() !== targetRevision) return
      emit({
        type: 'account-scope-reset',
        sessionRevision: targetRevision,
        lease,
        clearRendererDrafts: true,
      })
    },
    upsertSyntheticTask(task) {
      syntheticTasks.set(task.taskId, { ...task })
    },
    upsertSyntheticApproval(approval) {
      syntheticApprovals.set(approval.approvalId, { ...approval })
    },
    pushBackgroundAlert(alert) {
      const full: AppCenterBackgroundAlert = { ...alert, acknowledged: false }
      alertsById.set(full.alertId, full)
      return full
    },
  }
}
