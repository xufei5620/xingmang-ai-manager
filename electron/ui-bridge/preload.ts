import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  AccountDomainEvent,
  BillingDomainEvent,
  ChatDomainEvent,
  UiUnsubscribe,
  UiWindowEvent,
  XingmangUiApi,
} from './contract'
import type { UiDomainMethodName } from './domains/define'
import type { UiDomainApis, UiDomainServices } from './domains/types'

// sandbox 预加载脚本不允许加载本地运行时模块（I7），因此两条通道字面量表在这里独立内联一份，由单测与契约严格对账。
const uiBridgeInvokeChannels = {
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

const uiBridgeEventChannels = {
  accountEvent: 'xingmang-ui:account.event',
  billingEvent: 'xingmang-ui:billing.event',
  chatEvent: 'xingmang-ui:chat.event',
  windowEvent: 'xingmang-ui:window.event',
} as const

// 各领域的方法名单，跟 domains/registry.ts 逐条核对（preload.test.ts）：少一条、多一条都会红。
// 在自己那条注释下面加一行：mail: ['getSettings', 'updateSettings'],
const uiDomainMethods = {
  // 自动任务（automations）
  automations: [
    'getOverview', 'startOver', 'createTask', 'updateTask', 'setEnabled', 'removeTask', 'restoreTask', 'tryTask', 'continueRun', 'stopRun',
    'declineRequest', 'rememberAnswer', 'forgetAnswer', 'chooseFolder', 'setLaunchAtLogin',
  ],

  // 邮件（mail）
  mail: [
    'getState', 'connectMailbox', 'disconnectMailbox', 'updateSettings', 'setSenderBlocked', 'acceptAndStart', 'runNow', 'rerun', 'getReport', 'readMail', 'changeMail', 'draftReply', 'translateMail', 'openWebmail',
  ],

  // 手机遥控（remoteControl）
  remoteControl: [
    'getSnapshot', 'startScan', 'submitScanCode', 'cancelScan', 'connectFeishuManually', 'openFeishuConsole', 'setEnabled',
    'startPairing', 'cancelPairing', 'disconnect', 'reconnect', 'updatePreferences',
  ],

  // 多 AI 分工（teamwork）
  teamwork: [
    'readStartDraft', 'saveStartDraft', 'listFollowUpDrafts', 'saveFollowUpDraft',
    'create', 'regeneratePlan', 'getByConversation', 'list', 'changePlan', 'start', 'sendMessage',
    'respondApproval', 'respondQuestion', 'actOnTask', 'stop', 'showInFolder', 'getResultPicture', 'resume',
  ],

  // AI 群聊（groupChat）
  groupChat: [
    'readStartDraft', 'saveStartDraft', 'listFollowUpDrafts', 'saveFollowUpDraft',
    'listFolders', 'chooseFolder', 'chooseImages', 'showInFolder', 'getSnapshot', 'listMembers', 'inspectFolder', 'start', 'cancelStart',
    'followUp', 'resume', 'stop', 'respond', 'readAnswers', 'readRound', 'selectVersion', 'describeVersion', 'getPagePicture', 'previewAdoption', 'adopt',
    'previewUndo', 'undoAdoption', 'previewDeletion', 'deleteGroup',
  ],

  // 机器人（bots）
  bots: [
    'getOverview', 'getRequestDraft', 'saveRequestDraft', 'getCompanion', 'addPreset', 'describeDraft', 'updateDraft', 'chooseDraftFolder',
    'tryDraft', 'enableDraft', 'openDraftOutput', 'printDraft', 'stopDraft', 'discardDraft',
    'updateSettings', 'updateNewsSettings', 'chooseTidyFolder', 'runNow', 'continueRun', 'stopRun',
    'pause', 'resume', 'remove', 'undoRemove', 'answerQuestion', 'decideNewFiles',
    'saveMemory', 'removeMemory', 'setNewsItemReduced', 'openNewsSource', 'updateTidyPlan', 'confirmTidyPlan',
    'continueTidyPlan', 'restoreTidyPlan', 'openOutput', 'openTidyFolder', 'printResult',
  ],

  // AI 智能体（agents）
  agents: ['getSnapshot', 'recheck', 'switchImageSkillAccount', 'install', 'cancelInstall', 'update', 'reinstall', 'uninstall', 'launch', 'setSource', 'saveOwnKey', 'listModels', 'setModel', 'openLocation'],

  // 应用中心（appCenter）
  appCenter: [
    'listApps', 'setMyApps', 'getAppResumeSnapshot', 'getOverviewSnapshot',
    'notifyViewVisibility', 'setOverlayState', 'acknowledgeAlert',
  ],

  // 第一次打开（firstRun）
  firstRun: [
    'getState', 'getDefaultToolResolution', 'retryDefaultToolInstall', 'enqueuePendingSend', 'beginEditPendingSend', 'commitEditPendingSend',
    'retryDispatchPendingSend', 'withdrawPendingSend', 'dismissUpgradeNotice', 'openArtifact',
  ],

  // 任务撤回（taskRollback）
  taskRollback: [
    'listTasks', 'getTaskSnapshot', 'previewRollback', 'executeRollback', 'undoRollback',
    'listReviewCandidates', 'requestReview', 'stopReview', 'getReviews',
  ],

  // 公告和通知（announcements）
  announcements: ['getSnapshot', 'refresh', 'open', 'markAllRead', 'setPromoReminder'],
  // 消息中心（messages）
  messages: ['getSnapshot', 'markRead', 'markAllRead', 'takeRequested'],

  // 用量（usage）
  usage: ['getOverview', 'listRequests', 'listConversations', 'exportRecords'],

  // 充值付款（payments）
  payments: ['getCurrent', 'check', 'reopen', 'acknowledge'],

  // 发票（invoice）
  invoice: ['getOverview', 'listRequests', 'saveProfile', 'removeProfile', 'updateDefaults', 'submitRequest', 'withdrawRequest', 'saveDocument', 'sendDocument'],

  // 邀请（invites）
  invites: ['getSummary', 'transferReward', 'copyCode', 'copyLink', 'copyImage', 'saveImage'],

  // 灵感和作品（inspiration）
  works: ['getWorks', 'recoverMetadata', 'listHistory', 'readHistory', 'saveHistory', 'addWork', 'importPage', 'removeWork', 'setInSidebar', 'openWork', 'placeWork', 'captureWork', 'closeWork'],

  // 插件和技能（skills）
  skills: ['getOverview', 'listForChat', 'refresh', 'addItem', 'setEnabled', 'removeItem', 'importSkill', 'connectServer'],

  // 画布（canvas）
  canvas: [
    'getOverview', 'listProjects', 'createProject', 'openProject', 'saveProject', 'renameProject', 'duplicateProject',
    'deleteProject', 'restoreProject', 'listClassicProjects', 'importClassicProject', 'listAssets', 'getAssetImage',
    'importPictures', 'importPictureBytes', 'exportPictures', 'removeAsset', 'restoreAsset', 'getGenerationOptions',
    'listTurns', 'generateImages', 'editImage', 'generateKit', 'generateVideo', 'stopTurn', 'checkOutput', 'cropPicture',
    'cutoutPicture', 'upscalePicture', 'listTemplates', 'useTemplate', 'saveTemplate', 'deleteTemplate', 'listPrompts',
    'savePrompt', 'setPromptFavorite', 'deletePrompt', 'planPictures',
  ],

  // 智能编程（coding）
  coding: [
    'getWorkspace', 'addProject', 'removeProject', 'restoreProject', 'createConversation', 'openConversation', 'saveLayout', 'openFolder',
    'listChanges', 'setChangeViewed', 'addTask', 'setTaskDone', 'removeTasks', 'restoreTasks', 'assignTask',
  ],

  // 电脑操控（desktopControl）

  // 语音（voice）

  // 设置（settings）
  settings: ['getSettings', 'updateSettings', 'saveInstructions', 'chooseWorkFolder'],

  // 关闭窗口时问一次（closeWindow）
  closeWindow: ['confirmShown', 'answer', 'reportUnsaved'],

  // 账号头像（avatars）
  avatars: ['getAvatar', 'setAvatar', 'listSavedAvatars', 'importLegacyAvatars'],

  // API Key（access）
  access: ['list', 'listModelScopes', 'create', 'changeQuota', 'enable', 'disable', 'saveGroups', 'remove', 'copyContent', 'copyAddress', 'test'],

  // 占用空间、工具配置备份、运行日志（deviceData）
  deviceData: [
    'getStorageUsage', 'cleanUp', 'listBackups', 'createBackup', 'restoreBackup', 'openLogs', 'readLicenses',
    'exportTransfer', 'chooseTransfer', 'importTransfer', 'cancelTransfer', 'listTransferred', 'readTransferred',
  ],

  // 素材文件夹（storage）
  storage: [
    'getState', 'recheck', 'listPlaces', 'browseForPlace', 'chooseFolder', 'continueMove', 'cancelMove',
    'browseForExistingFolder', 'useExistingFolder', 'measureOlderCopies', 'removeOlderCopies', 'openFolder',
  ],

  // 软件更新（updates）
  updates: ['getState', 'check', 'download', 'install', 'openDownloadPage', 'removeCliHooks'],

  // 帮助和诊断（diagnostics）
  diagnostics: [
    'getCheckState', 'startCheck', 'stopCheck', 'fixIssue', 'undoFix', 'installOptional',
    'listLogs', 'openLogFolder', 'exportLogs', 'copyLog', 'exportBundle', 'revealExport',
    'getServiceStatus', 'getSupportContact', 'getSupportDraft', 'saveSupportDraft',
    'createSupportReport', 'captureWindow', 'attachSupportScreenshot', 'releaseSupportScreenshot', 'copySupportMessage', 'copyText', 'openLink',
  ],

  // 这台电脑上的提示（deviceNotices）
  deviceNotices: ['getNotices', 'restartComputer'],

} as const satisfies { readonly [TId in keyof UiDomainServices]: ReadonlyArray<UiDomainMethodName<UiDomainServices[TId]>> }

function subscribeDomainEvent<TEvent>(channel: string, listener: (event: TEvent) => void): UiUnsubscribe {
  const handler = (_event: IpcRendererEvent, payload: TEvent) => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

function invokeOptional<TArg, TResult>(channel: string, input?: TArg): Promise<TResult> {
  return input === undefined
    ? ipcRenderer.invoke(channel) as Promise<TResult>
    : ipcRenderer.invoke(channel, input) as Promise<TResult>
}

function domainsForSession(sessionRevision: number | null): UiDomainApis {
  return Object.fromEntries(Object.entries<readonly string[]>(uiDomainMethods).map(([id, methods]) => [id, {
    ...Object.fromEntries(methods.map((name) => [name, (input?: unknown) => (
      input === undefined
        ? ipcRenderer.invoke(`xingmang-ui:${id}.${name}`, sessionRevision)
        : ipcRenderer.invoke(`xingmang-ui:${id}.${name}`, sessionRevision, input)
    )])),
    subscribe: (listener: (event: { readonly sessionRevision?: unknown }) => void) => (
      subscribeDomainEvent<{ readonly sessionRevision?: unknown }>(`xingmang-ui:${id}.event`, (event) => {
        // 带代次的只收这一次登录的：换账号以后，旧页面收不到新账号的内容，反过来也一样。
        if (typeof event?.sessionRevision === 'number' && event.sessionRevision !== sessionRevision) return
        listener(event)
      })
    ),
  }])) as UiDomainApis
}

const api: XingmangUiApi = {
  domains: {
    list: () => ipcRenderer.invoke('xingmang-ui:domains.list'),
    forSession: domainsForSession,
  },
  account: {
    getCapabilities: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountGetCapabilities),
    getSession: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountGetSession),
    login: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountLogin, input),
    submitTwoFactorCode: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountSubmitTwoFactorCode, input),
    reauthenticate: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountReauthenticate, input),
    getRememberedLogin: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountGetRememberedLogin),
    clearRememberedLogin: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountClearRememberedLogin),
    copyResetTemporaryPassword: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountCopyResetTemporaryPassword),
    cancelTwoFactorLogin: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountCancelTwoFactorLogin),
    sendRegistrationCode: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountSendRegistrationCode, input),
    register: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountRegister, input),
    sendPasswordResetCode: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountSendPasswordResetCode, input),
    resetPassword: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountResetPassword, input),
    listSavedAccounts: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountListSavedAccounts),
    switchSavedAccount: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountSwitchSavedAccount, input),
    removeSavedAccount: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountRemoveSavedAccount, input),
    logout: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountLogout),
    getProfile: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountGetProfile),
    updateDisplayName: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountUpdateDisplayName, input),
    changePassword: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountChangePassword, input),
    listLoginDevices: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountListLoginDevices),
    revokeLoginDevice: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.accountRevokeLoginDevice, input),
    revokeOtherLoginDevices: () => ipcRenderer.invoke(uiBridgeInvokeChannels.accountRevokeOtherLoginDevices),
    subscribe: (listener) => subscribeDomainEvent<AccountDomainEvent>(uiBridgeEventChannels.accountEvent, listener),
  },
  billing: {
    getCapabilities: () => ipcRenderer.invoke(uiBridgeInvokeChannels.billingGetCapabilities),
    getBalance: () => ipcRenderer.invoke(uiBridgeInvokeChannels.billingGetBalance),
    topup: {
      getTopupInfo: () => ipcRenderer.invoke(uiBridgeInvokeChannels.billingTopupGetTopupInfo),
      quoteTopupAmount: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.billingTopupQuoteTopupAmount, input),
      createTopupPayment: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.billingTopupCreateTopupPayment, input),
      closePaymentWindow: () => ipcRenderer.invoke(uiBridgeInvokeChannels.billingTopupClosePaymentWindow),
      listTopupOrders: (query) => invokeOptional(uiBridgeInvokeChannels.billingTopupListTopupOrders, query),
      redeemTopupCode: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.billingTopupRedeemTopupCode, input),
      transferAffiliateQuota: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.billingTopupTransferAffiliateQuota, input),
      openInvoicePortal: () => ipcRenderer.invoke(uiBridgeInvokeChannels.billingTopupOpenInvoicePortal),
    },
    subscription: {
      listPlans: () => ipcRenderer.invoke(uiBridgeInvokeChannels.billingSubscriptionListPlans),
      getSelf: () => ipcRenderer.invoke(uiBridgeInvokeChannels.billingSubscriptionGetSelf),
      updateBillingPreference: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.billingSubscriptionUpdateBillingPreference, input),
      createSubscriptionPayment: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.billingSubscriptionCreateSubscriptionPayment, input),
      purchaseWithBalance: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.billingSubscriptionPurchaseWithBalance, input),
      closePaymentWindow: () => ipcRenderer.invoke(uiBridgeInvokeChannels.billingSubscriptionClosePaymentWindow),
    },
    subscribe: (listener) => subscribeDomainEvent<BillingDomainEvent>(uiBridgeEventChannels.billingEvent, listener),
  },
  chat: {
    listProviders: (input) => invokeOptional(uiBridgeInvokeChannels.chatListProviders, input),
    getDefaultProvider: (input) => invokeOptional(uiBridgeInvokeChannels.chatGetDefaultProvider, input),
    setDefaultProvider: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatSetDefaultProvider, input),
    getProviderOptions: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatGetProviderOptions, input),
    getDefaults: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatGetDefaults, input),
    updateDefaults: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatUpdateDefaults, input),
    selectAttachments: (input) => invokeOptional(uiBridgeInvokeChannels.chatSelectAttachments, input),
    removeAttachment: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatRemoveAttachment, input),
    selectProjectFolder: (input) => invokeOptional(uiBridgeInvokeChannels.chatSelectProjectFolder, input),
    openProjectFolder: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatOpenProjectFolder, input),
    getProjectFolderStatus: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatGetProjectFolderStatus, input),
    getToolColumnPreferences: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatGetToolColumnPreferences, input),
    updateToolColumnPreferences: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatUpdateToolColumnPreferences, input),
    listDrafts: () => ipcRenderer.invoke(uiBridgeInvokeChannels.chatListDrafts),
    saveDraft: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatSaveDraft, input),
    listConversations: (input) => invokeOptional(uiBridgeInvokeChannels.chatListConversations, input),
    listProjects: (input) => invokeOptional(uiBridgeInvokeChannels.chatListProjects, input),
    getConversationStatus: (input) => invokeOptional(uiBridgeInvokeChannels.chatGetConversationStatus, input),
    markConversationRead: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatMarkConversationRead, input),
    updateProject: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatUpdateProject, input),
    reselectProjectFolder: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatReselectProjectFolder, input),
    getConversation: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatGetConversation, input),
    getFileChangeDiff: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatGetFileChangeDiff, input),
    openFileChangeInSystemApp: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatOpenFileChangeInSystemApp, input),
    revealFileChangeInFolder: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatRevealFileChangeInFolder, input),
    createConversation: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatCreateConversation, input),
    updateConversationOptions: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatUpdateConversationOptions, input),
    sendMessage: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatSendMessage, input),
    stopTurn: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatStopTurn, input),
    updateConversation: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatUpdateConversation, input),
    removeConversation: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatRemoveConversation, input),
    exportConversation: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatExportConversation, input),
    resetConversationRecords: () => ipcRenderer.invoke(uiBridgeInvokeChannels.chatResetConversationRecords),
    respondInteractiveRequest: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatRespondInteractiveRequest, input),
    openInNativeApp: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatOpenInNativeApp, input),
    forkConversationToCli: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatForkConversationToCli, input),
    compactContext: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.chatCompactContext, input),
    getVoiceInputState: () => ipcRenderer.invoke(uiBridgeInvokeChannels.chatGetVoiceInputState),
    downloadVoiceModel: () => ipcRenderer.invoke(uiBridgeInvokeChannels.chatDownloadVoiceModel),
    cancelVoiceModelDownload: () => ipcRenderer.invoke(uiBridgeInvokeChannels.chatCancelVoiceModelDownload),
    openSystemMicrophoneSettings: () => ipcRenderer.invoke(uiBridgeInvokeChannels.chatOpenSystemMicrophoneSettings),
    startVoiceInput: (input) => invokeOptional(uiBridgeInvokeChannels.chatStartVoiceInput, input),
    stopVoiceInput: (input) => invokeOptional(uiBridgeInvokeChannels.chatStopVoiceInput, input),
    subscribe: (listener) => subscribeDomainEvent<ChatDomainEvent>(uiBridgeEventChannels.chatEvent, listener),
  },
  window: {
    getState: () => ipcRenderer.invoke(uiBridgeInvokeChannels.windowGetState),
    minimize: () => ipcRenderer.invoke(uiBridgeInvokeChannels.windowMinimize),
    retrySignIn: () => ipcRenderer.invoke(uiBridgeInvokeChannels.windowRetrySignIn),
    restartApp: () => ipcRenderer.invoke(uiBridgeInvokeChannels.windowRestartApp),
    toggleMaximize: () => ipcRenderer.invoke(uiBridgeInvokeChannels.windowToggleMaximize),
    close: () => ipcRenderer.invoke(uiBridgeInvokeChannels.windowClose),
    setThemeChoice: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.windowSetThemeChoice, input),
    openLink: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.windowOpenLink, input),
    reportReady: (activity) => ipcRenderer.invoke(uiBridgeInvokeChannels.windowReportReady, activity),
    subscribe: (listener) => subscribeDomainEvent<UiWindowEvent>(uiBridgeEventChannels.windowEvent, listener),
  },
  recovery: {
    reportFailure: (input) => ipcRenderer.invoke(uiBridgeInvokeChannels.recoveryReportFailure, input),
    getInfo: () => ipcRenderer.invoke(uiBridgeInvokeChannels.recoveryGetInfo),
    reload: () => ipcRenderer.invoke(uiBridgeInvokeChannels.recoveryReload),
    exportReport: () => ipcRenderer.invoke(uiBridgeInvokeChannels.recoveryExportReport),
    openReportFolder: () => ipcRenderer.invoke(uiBridgeInvokeChannels.recoveryOpenReportFolder),
    returnToClassic: () => ipcRenderer.invoke(uiBridgeInvokeChannels.recoveryReturnToClassic),
  },
}

contextBridge.exposeInMainWorld('xingmangUi', api)
