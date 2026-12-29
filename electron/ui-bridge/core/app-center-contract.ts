// 不要改这里。这一份抄自 xingmang/core/app-center-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiAccountLease, UiActionHint, UiResult, UiUnsubscribe } from './common'

/**
 * 左侧应用中心收录的稳定应用标识清单。
 * 群聊应用在契约、文件名与持久化字段中统一使用 `compare`，Bot 统一使用 `companion`，手机遥控统一使用 `remote`。
 */
export const APP_CENTER_APP_IDS = [
  'chat',
  'workbench',
  'canvas',
  'compare',
  'mail',
  'companion',
  'remote',
  'tools',
  'automation',
] as const

export type AppCenterAppId = (typeof APP_CENTER_APP_IDS)[number]

/**
 * 面向客户展示的应用默认名称（显示名会随界面稿迭代调整，逻辑层一律以 `appId` 为准）。
 */
export const APP_CENTER_DISPLAY_NAMES: Readonly<Record<AppCenterAppId, string>> = {
  chat: '对话',
  workbench: '智能编程',
  canvas: '无限画布',
  compare: 'AI 群聊',
  mail: '邮件汇报',
  companion: 'Bot',
  remote: '手机遥控',
  tools: '安装配置',
  automation: '自动任务',
}

export type AppCenterOverlayKind = 'none' | 'billing' | 'settings'

export type AppCenterTaskPhase =
  | 'queued'
  | 'running'
  | 'awaiting-approval'
  | 'completed'
  | 'stopped'
  | 'failed'

export type AppCenterErrorCode =
  | 'UNAUTHENTICATED'
  | 'INVALID_INPUT'
  | 'APP_NOT_FOUND'
  | 'ALERT_NOT_FOUND'
  | 'ACCOUNT_SWITCHED'

export type AppCenterAppAvailabilityStatus = 'available' | 'needs-setup' | 'unsupported-platform'

export interface AppCenterAppAvailability {
  readonly status: AppCenterAppAvailabilityStatus
  /** 非 available 时的白话原因，available 时为 null。 */
  readonly reason: string | null
}

export interface AppCenterSetMyAppsInput {
  readonly appIds: readonly AppCenterAppId[]
}

export interface AppCenterAppDescriptor {
  readonly appId: AppCenterAppId
  readonly displayName: string
  readonly availability: AppCenterAppAvailability
  readonly inMyApps: boolean
  readonly backgroundExecutionSurvivesLeave: true
  readonly draftOwnedByRenderer: true
  readonly clearDraftOnAccountSwitch: true
  /** 仅无限画布运行在隔离表面，盖层打开时须按约定让位而不获取额外宿主权限。 */
  readonly isolatedViewSurface: boolean
  /** 邮件为独立应用，但其定时运行仍统一交由自动任务调度。 */
  readonly usesAutomationSchedule: boolean
}

export interface AppCenterActiveTaskSummary {
  readonly taskId: string
  readonly appId: AppCenterAppId
  readonly title: string
  readonly phase: AppCenterTaskPhase
  readonly currentStepLabel: string
  readonly startedAt: string
  readonly updatedAt: string
  readonly elapsedMs: number
  readonly continuesInBackground: true
  readonly resourceRef?: string
}

export interface AppCenterPendingApprovalSummary {
  readonly approvalId: string
  readonly appId: AppCenterAppId
  readonly kind: 'plan-confirm' | 'permission' | 'question' | 'fresh-reopen' | 'billing-action'
  readonly title: string
  readonly summary: string
  readonly stepLabel: string
  readonly createdAt: string
  readonly resourceRef?: string
}

export interface AppCenterBackgroundAlert {
  readonly alertId: string
  readonly appId: AppCenterAppId
  readonly severity: 'info' | 'warning' | 'error'
  readonly customerMessage: string
  readonly createdAt: string
  readonly acknowledged: boolean
  readonly actionHint?: UiActionHint
}

export interface AppCenterDraftPolicy {
  readonly ownedByRenderer: true
  readonly clearOnSessionRevisionChange: true
}

/**
 * 切回某个应用时一次取全的恢复快照：
 * 正在做的、做到哪一步、等客户点头的及后台提醒。
 */
export interface AppCenterAppResumeSnapshot {
  readonly appId: AppCenterAppId
  readonly displayName: string
  readonly sessionRevision: number
  readonly isViewActive: boolean
  readonly activeTasks: readonly AppCenterActiveTaskSummary[]
  readonly pendingApprovals: readonly AppCenterPendingApprovalSummary[]
  /** 仅邮件汇报。最新一份已生成且还有待回复的邮件时才有，和邮箱故障等待处理项分开。 */
  readonly mailPendingReplyCount?: number
  readonly recentAlerts: readonly AppCenterBackgroundAlert[]
  readonly draftPolicy: AppCenterDraftPolicy
  readonly snapshotAt: string
}

export interface AppCenterOverviewSnapshot {
  readonly sessionRevision: number
  /** 客户停留在历史对话、灵感广场等非具体应用页面时为 null。 */
  readonly activeAppId: AppCenterAppId | null
  readonly activeOverlay: AppCenterOverlayKind
  readonly canvasYieldedForOverlay: boolean
  readonly apps: readonly AppCenterAppDescriptor[]
  readonly totalActiveTaskCount: number
  readonly totalPendingApprovalCount: number
  readonly updatedAt: string
}

export interface AppCenterViewVisibilityResult {
  readonly appId: AppCenterAppId
  readonly visible: boolean
  /** 离开页面绝不触发取消，所有任务跟随账号与主进程继续执行。 */
  readonly backgroundTasksPreserved: true
  readonly cancelledCount: 0
  readonly resumeSnapshot: AppCenterAppResumeSnapshot
}

export interface AppCenterOverlayStateResult {
  readonly overlay: AppCenterOverlayKind
  readonly activeAppId: AppCenterAppId | null
  readonly canvasYieldedForOverlay: boolean
  readonly canvasCapabilitiesChanged: false
  readonly updatedAt: string
}

export type AppCenterDomainEvent =
  | {
      readonly type: 'view-visibility-changed'
      readonly sessionRevision: number
      readonly appId: AppCenterAppId
      readonly visible: boolean
      readonly activeAppId: AppCenterAppId | null
    }
  | {
      readonly type: 'app-resume-updated'
      readonly sessionRevision: number
      readonly snapshot: AppCenterAppResumeSnapshot
    }
  | {
      readonly type: 'my-apps-changed'
      readonly sessionRevision: number
      readonly apps: readonly AppCenterAppDescriptor[]
    }
  | {
      readonly type: 'overlay-state-changed'
      readonly sessionRevision: number
      readonly state: AppCenterOverlayStateResult
    }
  | {
      readonly type: 'account-scope-reset'
      readonly sessionRevision: number
      readonly lease: UiAccountLease | null
      readonly clearRendererDrafts: true
    }

/**
 * 应用中心生命周期与切回取态域接口（8 项）。
 */
export interface AppCenterDomainService {
  listApps(): Promise<UiResult<readonly AppCenterAppDescriptor[], AppCenterErrorCode>>
  setMyApps(input: AppCenterSetMyAppsInput): Promise<UiResult<readonly AppCenterAppDescriptor[], AppCenterErrorCode>>
  getAppResumeSnapshot(input: {
    readonly appId: AppCenterAppId
  }): Promise<UiResult<AppCenterAppResumeSnapshot, AppCenterErrorCode>>
  getOverviewSnapshot(): Promise<UiResult<AppCenterOverviewSnapshot, AppCenterErrorCode>>
  notifyViewVisibility(input: {
    readonly appId: AppCenterAppId
    readonly visible: boolean
  }): Promise<UiResult<AppCenterViewVisibilityResult, AppCenterErrorCode>>
  setOverlayState(input: {
    readonly overlay: AppCenterOverlayKind
  }): Promise<UiResult<AppCenterOverlayStateResult, AppCenterErrorCode>>
  acknowledgeAlert(input: {
    readonly appId: AppCenterAppId
    readonly alertId: string
  }): Promise<UiResult<AppCenterAppResumeSnapshot, AppCenterErrorCode>>
  subscribe(listener: (event: AppCenterDomainEvent) => void): UiUnsubscribe
}
