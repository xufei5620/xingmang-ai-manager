// 1.0 隔离 IPC 桥接契约（M1-26a）：本目录归 electron/ tsconfig 编译（rootDir: electron），不能跨根引用 xingmang/core。
// 账号、充值、对话的类型来自 ./core 里那份原样抄来的契约（scripts/sync-ui-contracts.cjs），这里只写窗口和通道。
import type { AccountDomainService } from './core/account-contract'
import type { BillingDomainService } from './core/billing-contract'
import type { ChatBridgeService } from './core/chat-contract'
import type { UiPlatformId, UiResult, UiUnsubscribe } from './core/common'
import type { UiDomainAccess } from './domains/types'
import type { UiScaleShortcut } from '../ipc-contract'

export type * from './core/common'
export type * from './core/account-contract'
export type * from './core/billing-contract'
export type * from './core/chat-contract'

export interface UiWindowState {
  readonly platform: UiPlatformId
  readonly maximized: boolean
  /** 缺省为非全屏，与最大化分别判断。 */
  readonly fullScreen?: boolean
  readonly theme: 'light' | 'dark'
  /** 客户选的外观；theme 是现在实际显示的那一种。 */
  readonly themeChoice: UiThemeChoice
}

export type UiThemeChoice = 'light' | 'dark' | 'auto'

/** 界面只说要开哪一个，网址由主进程按这一包的账号站定，不收网址。 */
export type UiWindowLinkTarget = 'account-website' | 'terms' | 'privacy' | 'support'

/** 托盘菜单、系统通知要界面打开的那一页。 */
export type UiRequestedPage = 'recharge' | 'settings' | 'updates' | 'home' | 'messages' | 'agents' | 'usage' | 'automations' | 'mail' | 'help'

export type UiWindowEvent =
  | {
      readonly type: 'state-changed'
      readonly state: UiWindowState
    }
  | {
      readonly type: 'page-requested'
      readonly page: UiRequestedPage
      /** 托盘和菜单沿用原来的请求。系统通知只投递一次，遇到确认框要等。 */
      readonly source?: 'notification'
    }
  | { readonly type: 'scale-requested'; readonly shortcut: UiScaleShortcut }
  | { readonly type: 'notification-account-mismatch' }

export interface UiWindowActivity {
  readonly busy: boolean
  readonly work: readonly string[]
}

/** 主界面，或者整个界面画不出来时换上的那一页。 */
export type UiRecoveryPage = 'interface' | 'crash'

export interface UiRecoveryInfo {
  /** 问不到就没有这一项，不能当成 0。 */
  readonly runningTasks?: number
  /** 按这一包的客服地址生成的二维码图片（data:）。 */
  readonly supportQrUrl?: string
}

/** 整个界面画不出来时用。不碰账号、余额，存到哪儿也只说文件夹名。 */
export interface UiRecoveryService {
  reportFailure(input: { readonly page: UiRecoveryPage; readonly message: string }): Promise<UiResult<{ readonly recorded: true }, 'UNAVAILABLE' | 'INVALID_INPUT'>>
  getInfo(): Promise<UiResult<UiRecoveryInfo, 'UNAVAILABLE'>>
  reload(): Promise<UiResult<{ readonly reloading: true }, 'UNAVAILABLE'>>
  /** 客户在保存框里点了取消，folderName 是 null。 */
  exportReport(): Promise<UiResult<{ readonly folderName: string | null }, 'UNAVAILABLE'>>
  openReportFolder(): Promise<UiResult<{ readonly opened: true }, 'UNAVAILABLE'>>
  /** 从登录页切换时，取消退出会返回 restarting: false。 */
  returnToClassic(): Promise<UiResult<{ readonly restarting: boolean }, 'UNAVAILABLE'>>
}

export interface UiWindowService {
  getState(): Promise<UiResult<UiWindowState, 'UNAVAILABLE'>>
  minimize(): Promise<UiResult<{ readonly minimized: true }, 'UNAVAILABLE'>>
  /** 上次的登录还留着、只是连不上时，马上再试一次，不等下一次自动重试。 */
  retrySignIn(): Promise<UiResult<{ readonly signedIn: boolean }, 'UNAVAILABLE'>>
  /** 重新打开星芒。还有事没做完时先问，客户取消给 `restarting: false`。 */
  restartApp(): Promise<UiResult<{ readonly restarting: boolean }, 'UNAVAILABLE'>>
  toggleMaximize(): Promise<UiResult<{ readonly maximized: boolean }, 'UNAVAILABLE'>>
  close(): Promise<UiResult<{ readonly closed: true }, 'UNAVAILABLE'>>
  setThemeChoice(input: { readonly choice: UiThemeChoice }): Promise<UiResult<{ readonly saved: true }, 'UNAVAILABLE'>>
  openLink(input: { readonly target: UiWindowLinkTarget }): Promise<UiResult<{ readonly opened: true }, 'UNAVAILABLE'>>
  reportReady(activity: UiWindowActivity): Promise<UiResult<{ readonly recorded: true }, 'UNAVAILABLE' | 'INVALID_INPUT'>>
  subscribe(listener: (event: UiWindowEvent) => void): UiUnsubscribe
}

export interface XingmangUiApi {
  readonly account: AccountDomainService
  readonly billing: BillingDomainService
  readonly chat: ChatBridgeService
  readonly window: UiWindowService
  readonly recovery: UiRecoveryService
  /** 其余领域都从这里拿，见 domains/ 和 docs/1.0/17-add-a-domain.md。 */
  readonly domains: UiDomainAccess
}

export const uiBridgeInvokeChannels = {
  accountGetCapabilities: 'xingmang-ui:account.getCapabilities',
  accountGetSession: 'xingmang-ui:account.getSession',
  accountLogin: 'xingmang-ui:account.login',
  accountSubmitTwoFactorCode: 'xingmang-ui:account.submitTwoFactorCode',
  accountCancelTwoFactorLogin: 'xingmang-ui:account.cancelTwoFactorLogin',
  accountReauthenticate: 'xingmang-ui:account.reauthenticate',
  accountGetRememberedLogin: 'xingmang-ui:account.getRememberedLogin',
  accountClearRememberedLogin: 'xingmang-ui:account.clearRememberedLogin',
  accountSendRegistrationCode: 'xingmang-ui:account.sendRegistrationCode',
  accountRegister: 'xingmang-ui:account.register',
  accountSendPasswordResetCode: 'xingmang-ui:account.sendPasswordResetCode',
  accountResetPassword: 'xingmang-ui:account.resetPassword',
  accountCopyResetTemporaryPassword: 'xingmang-ui:account.copyResetTemporaryPassword',
  accountListSavedAccounts: 'xingmang-ui:account.listSavedAccounts',
  accountSwitchSavedAccount: 'xingmang-ui:account.switchSavedAccount',
  accountRemoveSavedAccount: 'xingmang-ui:account.removeSavedAccount',
  accountLogout: 'xingmang-ui:account.logout',
  accountGetProfile: 'xingmang-ui:account.getProfile',
  accountUpdateDisplayName: 'xingmang-ui:account.updateDisplayName',
  accountChangePassword: 'xingmang-ui:account.changePassword',
  accountListLoginDevices: 'xingmang-ui:account.listLoginDevices',
  accountRevokeLoginDevice: 'xingmang-ui:account.revokeLoginDevice',
  accountRevokeOtherLoginDevices: 'xingmang-ui:account.revokeOtherLoginDevices',
  billingGetCapabilities: 'xingmang-ui:billing.getCapabilities',
  billingGetBalance: 'xingmang-ui:billing.getBalance',
  billingTopupGetTopupInfo: 'xingmang-ui:billing.topup.getTopupInfo',
  billingTopupQuoteTopupAmount: 'xingmang-ui:billing.topup.quoteTopupAmount',
  billingTopupCreateTopupPayment: 'xingmang-ui:billing.topup.createTopupPayment',
  billingTopupClosePaymentWindow: 'xingmang-ui:billing.topup.closePaymentWindow',
  billingTopupListTopupOrders: 'xingmang-ui:billing.topup.listTopupOrders',
  billingTopupRedeemTopupCode: 'xingmang-ui:billing.topup.redeemTopupCode',
  billingTopupTransferAffiliateQuota: 'xingmang-ui:billing.topup.transferAffiliateQuota',
  billingTopupOpenInvoicePortal: 'xingmang-ui:billing.topup.openInvoicePortal',
  billingSubscriptionListPlans: 'xingmang-ui:billing.subscription.listPlans',
  billingSubscriptionGetSelf: 'xingmang-ui:billing.subscription.getSelf',
  billingSubscriptionUpdateBillingPreference: 'xingmang-ui:billing.subscription.updateBillingPreference',
  billingSubscriptionCreateSubscriptionPayment: 'xingmang-ui:billing.subscription.createSubscriptionPayment',
  billingSubscriptionPurchaseWithBalance: 'xingmang-ui:billing.subscription.purchaseWithBalance',
  billingSubscriptionClosePaymentWindow: 'xingmang-ui:billing.subscription.closePaymentWindow',
  chatListProviders: 'xingmang-ui:chat.listProviders',
  chatGetDefaultProvider: 'xingmang-ui:chat.getDefaultProvider',
  chatSetDefaultProvider: 'xingmang-ui:chat.setDefaultProvider',
  chatGetProviderOptions: 'xingmang-ui:chat.getProviderOptions',
  chatGetDefaults: 'xingmang-ui:chat.getDefaults',
  chatUpdateDefaults: 'xingmang-ui:chat.updateDefaults',
  chatSelectAttachments: 'xingmang-ui:chat.selectAttachments',
  chatRemoveAttachment: 'xingmang-ui:chat.removeAttachment',
  chatSelectProjectFolder: 'xingmang-ui:chat.selectProjectFolder',
  chatOpenProjectFolder: 'xingmang-ui:chat.openProjectFolder',
  chatGetProjectFolderStatus: 'xingmang-ui:chat.getProjectFolderStatus',
  chatGetToolColumnPreferences: 'xingmang-ui:chat.getToolColumnPreferences',
  chatUpdateToolColumnPreferences: 'xingmang-ui:chat.updateToolColumnPreferences',
  chatListDrafts: 'xingmang-ui:chat.listDrafts',
  chatSaveDraft: 'xingmang-ui:chat.saveDraft',
  chatListConversations: 'xingmang-ui:chat.listConversations',
  chatListProjects: 'xingmang-ui:chat.listProjects',
  chatGetConversationStatus: 'xingmang-ui:chat.getConversationStatus',
  chatMarkConversationRead: 'xingmang-ui:chat.markConversationRead',
  chatUpdateProject: 'xingmang-ui:chat.updateProject',
  chatReselectProjectFolder: 'xingmang-ui:chat.reselectProjectFolder',
  chatGetConversation: 'xingmang-ui:chat.getConversation',
  chatGetFileChangeDiff: 'xingmang-ui:chat.getFileChangeDiff',
  chatOpenFileChangeInSystemApp: 'xingmang-ui:chat.openFileChangeInSystemApp',
  chatRevealFileChangeInFolder: 'xingmang-ui:chat.revealFileChangeInFolder',
  chatCreateConversation: 'xingmang-ui:chat.createConversation',
  chatUpdateConversationOptions: 'xingmang-ui:chat.updateConversationOptions',
  chatSendMessage: 'xingmang-ui:chat.sendMessage',
  chatStopTurn: 'xingmang-ui:chat.stopTurn',
  chatUpdateConversation: 'xingmang-ui:chat.updateConversation',
  chatRemoveConversation: 'xingmang-ui:chat.removeConversation',
  chatExportConversation: 'xingmang-ui:chat.exportConversation',
  chatResetConversationRecords: 'xingmang-ui:chat.resetConversationRecords',
  chatRespondInteractiveRequest: 'xingmang-ui:chat.respondInteractiveRequest',
  chatOpenInNativeApp: 'xingmang-ui:chat.openInNativeApp',
  chatForkConversationToCli: 'xingmang-ui:chat.forkConversationToCli',
  chatCompactContext: 'xingmang-ui:chat.compactContext',
  chatGetVoiceInputState: 'xingmang-ui:chat.getVoiceInputState',
  chatDownloadVoiceModel: 'xingmang-ui:chat.downloadVoiceModel',
  chatCancelVoiceModelDownload: 'xingmang-ui:chat.cancelVoiceModelDownload',
  chatOpenSystemMicrophoneSettings: 'xingmang-ui:chat.openSystemMicrophoneSettings',
  chatStartVoiceInput: 'xingmang-ui:chat.startVoiceInput',
  chatStopVoiceInput: 'xingmang-ui:chat.stopVoiceInput',
  windowGetState: 'xingmang-ui:window.getState',
  windowMinimize: 'xingmang-ui:window.minimize',
  windowRetrySignIn: 'xingmang-ui:window.retrySignIn',
  windowRestartApp: 'xingmang-ui:window.restartApp',
  windowToggleMaximize: 'xingmang-ui:window.toggleMaximize',
  windowClose: 'xingmang-ui:window.close',
  windowSetThemeChoice: 'xingmang-ui:window.setThemeChoice',
  windowOpenLink: 'xingmang-ui:window.openLink',
  windowReportReady: 'xingmang-ui:window.reportReady',
  recoveryReportFailure: 'xingmang-ui:recovery.reportFailure',
  recoveryGetInfo: 'xingmang-ui:recovery.getInfo',
  recoveryReload: 'xingmang-ui:recovery.reload',
  recoveryExportReport: 'xingmang-ui:recovery.exportReport',
  recoveryOpenReportFolder: 'xingmang-ui:recovery.openReportFolder',
  recoveryReturnToClassic: 'xingmang-ui:recovery.returnToClassic',
} as const

export const uiBridgeEventChannels = {
  accountEvent: 'xingmang-ui:account.event',
  billingEvent: 'xingmang-ui:billing.event',
  chatEvent: 'xingmang-ui:chat.event',
  windowEvent: 'xingmang-ui:window.event',
} as const

export type UiBridgeInvokeChannel = (typeof uiBridgeInvokeChannels)[keyof typeof uiBridgeInvokeChannels]
export type UiBridgeEventChannel = (typeof uiBridgeEventChannels)[keyof typeof uiBridgeEventChannels]
