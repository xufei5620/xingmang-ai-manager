// 不要改这里。这一份抄自 xingmang/core/first-run-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { AgentInstallStep } from './agents-contract'
import type { ChatBillingSourceKind, ChatInteractionMode, ChatPermissionMode } from './chat-contract'
import type { UiAccountLease, UiActionHint, UiResult, UiUnsubscribe } from './common'

export type FirstRunErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'NO_DEFAULT_TOOL'
  | 'TOOL_ALREADY_READY'
  | 'TOOL_NOT_INSTALLING'
  | 'INSTALL_ALREADY_RUNNING'
  | 'ELEVATION_CONFIRMATION_REQUIRED'
  | 'INSTALL_FAILED'
  | 'PENDING_SEND_SLOT_OCCUPIED'
  | 'PENDING_SEND_NOT_FOUND'
  | 'PENDING_SEND_INVALID_STATE'
  | 'UPGRADE_NOTICE_NOT_AVAILABLE'
  | 'ARTIFACT_NOT_FOUND'
  | 'ARTIFACT_UNSAFE_LINK'
  | 'SERVER_ERROR'

export type FirstRunCustomerKind = 'new' | 'returning'

export type FirstRunDefaultResolutionTier =
  | 'returning-explicit-ready'
  | 'returning-explicit-uninstalled-awaiting-install'
  | 'returning-recent-ready'
  | 'returning-installed-ready'
  | 'new-builtin-dsh'
  | 'new-fallback-ready'
  | 'new-fallback-installable'
  | 'none-available'

export interface FirstRunDefaultToolResolution {
  readonly customerKind: FirstRunCustomerKind
  readonly effectiveProviderId: string | null
  readonly billingSourceKind: ChatBillingSourceKind | null
  readonly resolutionTier: FirstRunDefaultResolutionTier
  /** 仅允许静默自动准备唯一默认工具时为 true；老客户命中前三级或用户已卸载自选工具时严格为 false。 */
  readonly autoInstallAllowed: boolean
  /** 客户显式选过的工具已被卸载时为 true：保留选择并在旁展示「安装」按钮等客户主动点击。 */
  readonly showInstallAction: boolean
  readonly notice: string | null
}

export const FIRST_RUN_INSTALL_PHASES = [
  'idle',
  'waiting-elevation',
  'checking',
  'queued',
  'installing-runtime',
  'installing-tool',
  'verifying',
  'ready',
  'needs-restart',
  'failed',
] as const

export type FirstRunInstallPhase = (typeof FIRST_RUN_INSTALL_PHASES)[number]

/** 仅用于安装失败后的提示，不改变重试和下载源选择。 */
export type InstallDownloadIssue = 'proxy-auth' | 'network-login' | 'content-mismatch'

export type FirstRunInstallFailureKind =
  | 'network'
  | 'antivirus-or-permission'
  | 'file-busy'
  | 'file-access'
  | 'permission-check'
  | 'permission-timeout'
  | 'runtime-timeout'
  | 'disk-space'
  | 'elevation-declined'
  | 'integrity-or-trust'
  | 'unknown'

export interface FirstRunElevationPrompt {
  readonly reason: string
  readonly declineImpact: string
}

/** 数字直接来自量盘结果。量不到就整个不给，界面不猜。 */
export interface FirstRunDiskSpace {
  readonly requiredBytes: number
  readonly availableBytes: number
  /** 只写盘符或磁盘名，绝不带路径。认不出来就是 null。 */
  readonly volumeLabel: string | null
}

export interface FirstRunInstallState {
  readonly providerId: string | null
  readonly phase: FirstRunInstallPhase
  readonly failureKind: FirstRunInstallFailureKind | null
  readonly downloadIssue?: InstallDownloadIssue
  /** 仅在安装器确认连接超时时给。没有问题编号也能说清超时。 */
  readonly networkTimeout?: true
  /** 已装好并核实配置，只需重读可用模型，不要重装。 */
  readonly catalogUnavailable?: true
  /** 仅在主进程能确定这次安装失败的编号时提供，界面不从提示语推断。 */
  readonly problemCode?: string
  readonly requiresElevationConfirmation: boolean
  readonly elevationPrompt: FirstRunElevationPrompt | null
  /** 仅驻留内存的重启生效标记（如运行环境安装返回需要重启），下次启动自动清零。 */
  readonly restartRequired: boolean
  readonly retryable: boolean
  readonly actionHint: UiActionHint
  readonly customerMessage: string
  /** 正在装的时候走到哪一步，跟「AI 智能体」那一页是同一份。 */
  readonly step?: AgentInstallStep
  /** 上次退出软件时还没装完，这次还没再装过。不自动接着装，等客户点「继续安装」。 */
  readonly interrupted?: true
  /** 没装成的是「AI 智能体」那一页的那一次：首页写同样的原因，重试回到那一页的卡片上点。 */
  readonly retryPage?: 'agents'
  /** 0 到 100 的整数，这一步真的做了多少；报不出来就不写数字，也不估剩余时间。 */
  readonly progressPercent?: number | null
  /** 只在空间不足时给。 */
  readonly diskSpace?: FirstRunDiskSpace
  readonly updatedAt: string
}

export const FIRST_RUN_PENDING_SEND_PHASES = [
  'none',
  'queued-for-install',
  'editing',
  'auto-dispatching',
  'dispatched',
  'dispatch-failed',
  'withdrawn',
  'paused-on-install-failed',
  'discarded-on-account-change',
] as const

export type FirstRunPendingSendPhase = (typeof FIRST_RUN_PENDING_SEND_PHASES)[number]

export interface FirstRunPendingSendDraft {
  readonly providerId: string
  readonly billingSourceKind: ChatBillingSourceKind
  readonly text: string
  readonly attachmentIds: readonly string[]
  readonly skillIds: readonly string[]
  readonly folderId: string | null
  readonly modelId: string | null
  readonly reasoningEffort: string | null
  readonly permissionMode: ChatPermissionMode | null
  readonly interactionMode: ChatInteractionMode | null
  readonly fastMode: boolean | null
}

export interface FirstRunPendingSendSnapshot {
  readonly pendingSendId: string | null
  readonly phase: FirstRunPendingSendPhase
  readonly draft: FirstRunPendingSendDraft | null
  readonly dispatchedConversationId: string | null
  readonly dispatchedTurnId: string | null
  readonly canEdit: boolean
  readonly canWithdraw: boolean
  readonly canRetryInstall: boolean
  readonly canRetryDispatch: boolean
  readonly failureCode: string | null
  readonly failureMessage: string | null
  readonly actionHint: UiActionHint
  /** 因切换首页工具或准备其他工具自动撤回时为 true，供界面将原草稿回填输入框。 */
  readonly restoreToComposer: boolean
  /** 原文已经存在这台电脑上：换账号、退出以后，同一个人再登录会放回输入框，不会自己发。没存好、说不准发没发出去时没有。 */
  readonly savedForReturn?: true
  readonly customerMessage: string
}

export interface FirstRunEnqueuePendingSendInput {
  readonly providerId?: string
  readonly billingSourceKind?: ChatBillingSourceKind
  readonly text: string
  readonly attachmentIds?: readonly string[]
  readonly skillIds?: readonly string[]
  readonly folderId?: string | null
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode | null
  readonly interactionMode?: ChatInteractionMode | null
  readonly fastMode?: boolean | null
}

export interface FirstRunCommitEditPendingSendInput {
  readonly pendingSendId: string
  readonly text: string
  readonly attachmentIds?: readonly string[]
  readonly skillIds?: readonly string[]
  readonly folderId?: string | null
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly permissionMode?: ChatPermissionMode | null
  readonly interactionMode?: ChatInteractionMode | null
  readonly fastMode?: boolean | null
}

export interface FirstRunWithdrawPendingSendResult {
  readonly pendingSendId: string
  readonly snapshot: FirstRunPendingSendSnapshot
  readonly returnedDraft: FirstRunPendingSendDraft
}

export interface FirstRunRelocationLink {
  readonly linkId: string
  readonly kind: 'legacy-vault' | 'legacy-cli-config' | 'legacy-folder' | 'rollback-guide'
  readonly label: string
  /** 仅用于客户阅读的脱敏展示位置名称，绝不包含本机盘符或用户目录前缀。 */
  readonly displayLocation: string
}

export interface FirstRunUpgradeNoticeSnapshot {
  readonly visible: boolean
  readonly previousVersion: string | null
  readonly upgradedForMajor: '1.0'
  readonly seen: boolean
  readonly seenAt: string | null
  readonly relocationLinks: readonly FirstRunRelocationLink[]
  readonly rollbackWindowDays: number
  readonly rollbackTargetVersion: string | null
  readonly customerMessage: string
}

export interface FirstRunRetryInstallInput {
  readonly providerId?: string
  readonly elevationConfirmed?: boolean
}

export interface FirstRunDismissUpgradeNoticeInput {
  readonly reason?: 'acknowledged' | 'opened-link'
  readonly linkId?: string
}

/** 成果文件引用：全链路只传递不透明编号，绝不向界面暴露本机真实目录。 */
export interface FirstRunArtifactRef {
  readonly fileRefId: string
  readonly conversationId: string
  readonly kind: 'workspace-file' | 'media-output'
  readonly displayName: string
  readonly relativeLocationLabel: string
  readonly changeType: 'created' | 'modified' | 'generated'
  readonly isExecutableScript: boolean
}

export type FirstRunOpenArtifactAction = 'open-file' | 'reveal-in-folder'

export interface FirstRunOpenArtifactInput {
  readonly conversationId: string
  readonly fileRefId: string
  readonly action: FirstRunOpenArtifactAction
}

export interface FirstRunOpenArtifactResult {
  readonly opened: true
  readonly fileRefId: string
  readonly executedAction: FirstRunOpenArtifactAction
  readonly downgradedToReveal: boolean
  readonly customerMessage: string
}

export interface FirstRunSnapshot {
  readonly sessionRevision: number
  readonly homeInputReady: true
  readonly defaultTool: FirstRunDefaultToolResolution
  readonly installState: FirstRunInstallState
  /** 默认那一家以外，正在装的和上次没装完的。都没有就是空的。 */
  readonly otherInstalls?: readonly FirstRunInstallState[]
  readonly pendingSend: FirstRunPendingSendSnapshot
  readonly upgradeNotice: FirstRunUpgradeNoticeSnapshot
  readonly artifacts: readonly FirstRunArtifactRef[]
}

export type FirstRunDomainEvent =
  | {
      readonly type: 'install-state-changed'
      readonly sessionRevision: number
      readonly installState: FirstRunInstallState
    }
  | {
      readonly type: 'other-installs-changed'
      readonly sessionRevision: number
      readonly otherInstalls: readonly FirstRunInstallState[]
    }
  | {
      readonly type: 'pending-send-changed'
      readonly sessionRevision: number
      readonly pendingSend: FirstRunPendingSendSnapshot
    }
  | {
      readonly type: 'default-tool-changed'
      readonly sessionRevision: number
      readonly defaultTool: FirstRunDefaultToolResolution
    }
  | {
      readonly type: 'upgrade-notice-changed'
      readonly sessionRevision: number
      readonly upgradeNotice: FirstRunUpgradeNoticeSnapshot
    }
  | {
      readonly type: 'account-scope-reset'
      readonly sessionRevision: number
      readonly lease: UiAccountLease | null
    }

export interface FirstRunDomainService {
  getState(): Promise<UiResult<FirstRunSnapshot, FirstRunErrorCode>>
  getDefaultToolResolution(): Promise<UiResult<FirstRunDefaultToolResolution, FirstRunErrorCode>>
  retryDefaultToolInstall(input?: FirstRunRetryInstallInput): Promise<UiResult<FirstRunInstallState, FirstRunErrorCode>>
  enqueuePendingSend(input: FirstRunEnqueuePendingSendInput): Promise<UiResult<FirstRunPendingSendSnapshot, FirstRunErrorCode>>
  beginEditPendingSend(input: { readonly pendingSendId: string }): Promise<UiResult<FirstRunPendingSendSnapshot, FirstRunErrorCode>>
  commitEditPendingSend(input: FirstRunCommitEditPendingSendInput): Promise<UiResult<FirstRunPendingSendSnapshot, FirstRunErrorCode>>
  retryDispatchPendingSend(input?: { readonly pendingSendId?: string }): Promise<UiResult<FirstRunPendingSendSnapshot, FirstRunErrorCode>>
  withdrawPendingSend(input: { readonly pendingSendId: string }): Promise<UiResult<FirstRunWithdrawPendingSendResult, FirstRunErrorCode>>
  dismissUpgradeNotice(input?: FirstRunDismissUpgradeNoticeInput): Promise<UiResult<FirstRunUpgradeNoticeSnapshot, FirstRunErrorCode>>
  openArtifact(input: FirstRunOpenArtifactInput): Promise<UiResult<FirstRunOpenArtifactResult, FirstRunErrorCode>>
  subscribe(listener: (event: FirstRunDomainEvent) => void): UiUnsubscribe
}
