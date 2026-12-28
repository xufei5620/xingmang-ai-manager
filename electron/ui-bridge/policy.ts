import type { UiBridgeInvokeChannel } from './contract'

export type UiBridgeLogPolicy = 'normal' | 'quiet-success' | 'secret'
export type UiBridgeAccountPolicy = 'none' | 'scoped' | 'scoped-may-end-session'

export interface UiBridgeChannelPolicy {
  readonly log: UiBridgeLogPolicy
  readonly account: UiBridgeAccountPolicy
}

/**
 * 1.0 隔离 IPC 通道策略全表（M1-26a）：键为全部 78 条 invoke 通道字面量，漏写或拼错即触发编译报错。
 *
 * - 登录、注销、注册、重置、切换账号及前置能力探测为 `account: 'none'`，避免与 `accounts.quiesce()` 等待 `accountWork.whenIdle()` 产生死锁；
 * - 改密与踢出当前设备可能结束当前会话，为 `account: 'scoped-may-end-session'`；
 * - 其余账号/充值/对话业务通道全部受 `scoped` 与 `sessionRevision` 保护；
 * - 所有含口令、验证码、兑换码、对话文本、交互回答与语音转写的通道均标 `log: 'secret'`，成功不记、失败不记明文入参或原始错误信息。
 */
export const uiBridgeChannelPolicies: Readonly<Record<UiBridgeInvokeChannel, UiBridgeChannelPolicy>> = {
  'xingmang-ui:account.getCapabilities': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:account.getSession': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:account.login': { log: 'secret', account: 'none' },
  'xingmang-ui:account.submitTwoFactorCode': { log: 'secret', account: 'none' },
  'xingmang-ui:account.reauthenticate': { log: 'secret', account: 'none' },
  'xingmang-ui:account.getRememberedLogin': { log: 'secret', account: 'none' },
  'xingmang-ui:account.clearRememberedLogin': { log: 'normal', account: 'none' },
  'xingmang-ui:account.copyResetTemporaryPassword': { log: 'normal', account: 'none' },
  'xingmang-ui:account.cancelTwoFactorLogin': { log: 'normal', account: 'none' },
  'xingmang-ui:account.sendRegistrationCode': { log: 'secret', account: 'none' },
  'xingmang-ui:account.register': { log: 'secret', account: 'none' },
  'xingmang-ui:account.sendPasswordResetCode': { log: 'secret', account: 'none' },
  'xingmang-ui:account.resetPassword': { log: 'secret', account: 'none' },
  'xingmang-ui:account.listSavedAccounts': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:account.switchSavedAccount': { log: 'normal', account: 'none' },
  'xingmang-ui:account.removeSavedAccount': { log: 'normal', account: 'none' },
  'xingmang-ui:account.logout': { log: 'normal', account: 'none' },
  'xingmang-ui:account.getProfile': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:account.updateDisplayName': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:account.changePassword': { log: 'secret', account: 'scoped-may-end-session' },
  'xingmang-ui:account.listLoginDevices': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:account.revokeLoginDevice': { log: 'normal', account: 'scoped-may-end-session' },
  'xingmang-ui:account.revokeOtherLoginDevices': { log: 'normal', account: 'scoped' },

  'xingmang-ui:billing.getCapabilities': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:billing.getBalance': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:billing.topup.getTopupInfo': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:billing.topup.quoteTopupAmount': { log: 'normal', account: 'scoped' },
  'xingmang-ui:billing.topup.createTopupPayment': { log: 'normal', account: 'scoped' },
  'xingmang-ui:billing.topup.closePaymentWindow': { log: 'normal', account: 'scoped' },
  'xingmang-ui:billing.topup.listTopupOrders': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:billing.topup.redeemTopupCode': { log: 'secret', account: 'scoped' },
  'xingmang-ui:billing.topup.transferAffiliateQuota': { log: 'normal', account: 'scoped' },
  'xingmang-ui:billing.topup.openInvoicePortal': { log: 'normal', account: 'scoped' },
  'xingmang-ui:billing.subscription.listPlans': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:billing.subscription.getSelf': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:billing.subscription.updateBillingPreference': { log: 'normal', account: 'scoped' },
  'xingmang-ui:billing.subscription.createSubscriptionPayment': { log: 'normal', account: 'scoped' },
  'xingmang-ui:billing.subscription.purchaseWithBalance': { log: 'normal', account: 'scoped' },
  'xingmang-ui:billing.subscription.closePaymentWindow': { log: 'normal', account: 'scoped' },

  'xingmang-ui:chat.listProviders': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:chat.getDefaultProvider': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:chat.setDefaultProvider': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.getProviderOptions': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:chat.getDefaults': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:chat.updateDefaults': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.selectAttachments': { log: 'quiet-success', account: 'scoped' },
  'xingmang-ui:chat.removeAttachment': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.selectProjectFolder': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.openProjectFolder': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.listDrafts': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.saveDraft': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.listConversations': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.listProjects': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.updateProject': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.reselectProjectFolder': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.getConversationStatus': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.markConversationRead': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.getConversation': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.getFileChangeDiff': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.openFileChangeInSystemApp': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.revealFileChangeInFolder': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.createConversation': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.updateConversationOptions': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.sendMessage': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.stopTurn': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.updateConversation': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.removeConversation': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.exportConversation': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.resetConversationRecords': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.respondInteractiveRequest': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.openInNativeApp': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.forkConversationToCli': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.compactContext': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.getVoiceInputState': { log: 'secret', account: 'scoped' },
  'xingmang-ui:chat.downloadVoiceModel': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.cancelVoiceModelDownload': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.openSystemMicrophoneSettings': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.startVoiceInput': { log: 'normal', account: 'scoped' },
  'xingmang-ui:chat.stopVoiceInput': { log: 'secret', account: 'scoped' },

  'xingmang-ui:window.getState': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:window.minimize': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:window.retrySignIn': { log: 'normal', account: 'none' },
  'xingmang-ui:window.restartApp': { log: 'normal', account: 'none' },
  'xingmang-ui:window.toggleMaximize': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:window.close': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:window.setThemeChoice': { log: 'normal', account: 'none' },
  'xingmang-ui:window.openLink': { log: 'normal', account: 'none' },
  'xingmang-ui:window.reportReady': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:recovery.reportFailure': { log: 'normal', account: 'none' },
  'xingmang-ui:recovery.getInfo': { log: 'quiet-success', account: 'none' },
  'xingmang-ui:recovery.reload': { log: 'normal', account: 'none' },
  'xingmang-ui:recovery.exportReport': { log: 'normal', account: 'none' },
  'xingmang-ui:recovery.openReportFolder': { log: 'normal', account: 'none' },
  'xingmang-ui:recovery.returnToClassic': { log: 'normal', account: 'none' },
}
