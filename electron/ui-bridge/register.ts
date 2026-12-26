import { ipcMain as electronIpcMain, type BrowserWindow, type IpcMainInvokeEvent, type WebFrameMain } from 'electron'
import { staleAccountMessage, type AccountWorkGate } from '../account-work-gate'
import { isRecord } from '../input-guards'
import { createTrustedIpcRegistrar } from '../ipc/trusted-handler'
import { NewApiSessionChangedError } from '../new-api-client'
import { RealmAccountError } from '../realm-account'
import type { RuntimeLogStore } from '../runtime-log'
import { isTrustedIpcSenderUrl, type ApplicationUrlPolicy } from '../security'
import {
  uiBridgeEventChannels,
  uiBridgeInvokeChannels,
  type AccountDomainService,
  type BillingDomainService,
  type ChatDomainService,
  type UiBridgeEventChannel,
  type UiBridgeInvokeChannel,
  type UiWindowService,
} from './contract'
import { uiBridgeChannelPolicies, type UiBridgeChannelPolicy } from './policy'
import { UiBridgeValidationError, uiBridgeValidators } from './validators'

export interface UiBridgeTargetFrame {
  readonly url: string
  readonly detached?: boolean
  isDestroyed?(): boolean
  send(channel: string, payload: unknown): void
}

export interface UiBridgeMainWindow {
  isDestroyed(): boolean
  readonly webContents: {
    isDestroyed(): boolean
    getURL(): string
    readonly mainFrame: WebFrameMain | UiBridgeTargetFrame | null
  }
}

export interface RegisterUiBridgeOptions {
  readonly mainWindow: () => BrowserWindow | UiBridgeMainWindow | null
  readonly isRendererReleased?: () => boolean
  readonly urlPolicy: ApplicationUrlPolicy
  readonly runtimeLog: Pick<RuntimeLogStore, 'log' | 'exception'>
  readonly accountWork?: Pick<AccountWorkGate, 'run'>
  readonly accountSessionReady?: Promise<void>
  readonly getSessionRevision: () => number
  readonly account: AccountDomainService
  readonly billing: BillingDomainService
  readonly chat: ChatDomainService
  readonly windowService: UiWindowService
  readonly ipcMain?: Pick<typeof electronIpcMain, 'handle' | 'removeHandler'>
}

function isTrustedUiSender(
  event: IpcMainInvokeEvent,
  urlPolicy: ApplicationUrlPolicy,
  readMainWindow: () => BrowserWindow | UiBridgeMainWindow | null,
): boolean {
  const mainWindow = readMainWindow()
  if (!mainWindow || mainWindow.isDestroyed()) return false
  const contents = mainWindow.webContents
  if (contents.isDestroyed() || event.sender !== contents) return false
  const frame = event.senderFrame
  if (!frame || frame !== event.sender.mainFrame || frame.detached || frame.isDestroyed()) return false
  return isTrustedIpcSenderUrl(frame.url, urlPolicy)
}

function resultSummary(result: unknown): { readonly ok?: boolean; readonly errorCode?: string } {
  if (!isRecord(result) || typeof result.ok !== 'boolean') return {}
  if (result.ok) return { ok: true }
  const errorCode = isRecord(result.error) && typeof result.error.code === 'string' ? result.error.code : undefined
  return { ok: false, ...(errorCode ? { errorCode } : {}) }
}

function bridgeDomainOf(channel: UiBridgeInvokeChannel): 'account' | 'billing' | 'chat' | 'window' {
  if (channel.startsWith('xingmang-ui:account.')) return 'account'
  if (channel.startsWith('xingmang-ui:billing.')) return 'billing'
  if (channel.startsWith('xingmang-ui:chat.')) return 'chat'
  return 'window'
}

function isAccountSwitchedError(error: unknown): boolean {
  if (error instanceof RealmAccountError && (error.code === 'BUSY' || error.code === 'STALE')) return true
  if (error instanceof NewApiSessionChangedError) return true
  if (!(error instanceof Error)) return false
  return error.message === staleAccountMessage || error.message.includes('账号正在切换')
}

function bridgeFailure(
  code: string,
  customerMessage: string,
): {
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly customerMessage: string
    readonly retryable: false
    readonly actionHint: 'none'
  }
} {
  return {
    ok: false,
    error: {
      code,
      customerMessage,
      retryable: false,
      actionHint: 'none',
    },
  }
}

function mapUiBridgeFailure(channel: UiBridgeInvokeChannel, error: unknown) {
  const domain = bridgeDomainOf(channel)
  if (error instanceof UiBridgeValidationError) {
    if (domain === 'window' && channel !== uiBridgeInvokeChannels.windowReportReady) {
      return bridgeFailure('UNAVAILABLE', '主窗口当前不可用')
    }
    return bridgeFailure('INVALID_INPUT', '请检查填写的内容。')
  }
  if (domain !== 'window' && isAccountSwitchedError(error)) {
    return bridgeFailure('ACCOUNT_SWITCHED', '账号已变化，请在原账号中核对操作结果。')
  }
  if (domain === 'window') {
    return bridgeFailure('UNAVAILABLE', '主窗口当前不可用')
  }
  if (domain === 'chat') {
    return bridgeFailure('PROVIDER_RESPONSE_FAILED', '当前操作未能完成，请先查看对话状态。')
  }
  if (domain === 'billing') {
    return bridgeFailure('SERVER_ERROR', '暂时无法确认结果，请先查看账户记录。')
  }
  return bridgeFailure('SERVER_ERROR', '操作未能完成，请稍后核对结果。')
}

function shouldDropStaleEvent(payload: unknown, currentRevision: number): boolean {
  if (!isRecord(payload)) return false
  if (payload.type === 'account-scope-reset') return false
  if (typeof payload.sessionRevision !== 'number' || !Number.isSafeInteger(payload.sessionRevision)) return false
  return payload.sessionRevision < currentRevision
}

function sendEventToMainFrame(
  options: RegisterUiBridgeOptions,
  channel: UiBridgeEventChannel,
  payload: unknown,
): void {
  if (shouldDropStaleEvent(payload, options.getSessionRevision())) return
  if (options.isRendererReleased?.()) return
  const mainWindow = options.mainWindow()
  if (!mainWindow || mainWindow.isDestroyed()) return
  const contents = mainWindow.webContents
  if (contents.isDestroyed()) return
  const frame = contents.mainFrame
  if (!frame || frame.detached || frame.isDestroyed?.()) return
  const frameUrl = frame.url || contents.getURL()
  if (!isTrustedIpcSenderUrl(frameUrl, options.urlPolicy)) return
  try {
    frame.send(channel, payload)
  } catch (error) {
    options.runtimeLog.exception('ipc', 'ui-bridge.event.send-failed', error, { channel })
  }
}

export function registerUiBridgeHandlers(options: RegisterUiBridgeOptions): () => void {
  const { account, billing, chat, windowService } = options

  const registrar = createTrustedIpcRegistrar<UiBridgeInvokeChannel, UiBridgeChannelPolicy>({
    policies: uiBridgeChannelPolicies,
    urlPolicy: options.urlPolicy,
    ipcMain: options.ipcMain,
    isTrustedSender: (event, urlPolicy) => isTrustedUiSender(event, urlPolicy, options.mainWindow),
    accountWork: options.accountWork,
    accountSessionReady: options.accountSessionReady,
    awaitAccountSession: true,
    isAccountScoped: (policy) => policy.account !== 'none',
    shouldCheckRevision: (policy) => policy.account !== 'scoped-may-end-session',
    onDenied: (channel) => {
      options.runtimeLog.log('warn', 'security', 'ui-bridge.denied', '已拒绝非受信任主窗口的 1.0 通道请求', { channel })
    },
    onSuccess: (channel, policy, _args, result, startedAt) => {
      const durationMs = Date.now() - startedAt
      const summary = resultSummary(result)
      if (summary.ok === false) {
        options.runtimeLog.log('warn', 'ipc', channel, '1.0 通道返回失败结果', {
          durationMs,
          ...(summary.errorCode ? { errorCode: summary.errorCode } : {}),
        })
        return
      }
      if (policy.log !== 'normal') return
      options.runtimeLog.log('info', 'ipc', channel, '1.0 通道调用完成', {
        durationMs,
        ...summary,
      })
    },
    onFailure: (channel, _policy, _args, error, startedAt) => {
      const durationMs = Date.now() - startedAt
      const mapped = mapUiBridgeFailure(channel, error)
      options.runtimeLog.log('error', 'ipc', channel, '1.0 通道调用异常', {
        durationMs,
        errorCode: mapped.error.code,
      })
    },
    mapError: (channel, _policy, _args, error) => mapUiBridgeFailure(channel, error),
  })

  function handle<TInput>(
    channel: UiBridgeInvokeChannel,
    handler: (input: TInput) => unknown,
  ): void {
    const validate = uiBridgeValidators[channel]
    registrar.registerTrustedHandler(channel, (_event, ...args) => handler(validate(args) as TInput))
  }

  handle(uiBridgeInvokeChannels.accountGetCapabilities, () => account.getCapabilities())
  handle(uiBridgeInvokeChannels.accountGetSession, () => account.getSession())
  handle(uiBridgeInvokeChannels.accountLogin, (input: Parameters<AccountDomainService['login']>[0]) => account.login(input))
  handle(uiBridgeInvokeChannels.accountSubmitTwoFactorCode, (input: Parameters<AccountDomainService['submitTwoFactorCode']>[0]) => account.submitTwoFactorCode(input))
  handle(uiBridgeInvokeChannels.accountReauthenticate, (input: Parameters<AccountDomainService['reauthenticate']>[0]) => account.reauthenticate(input))
  handle(uiBridgeInvokeChannels.accountGetRememberedLogin, () => account.getRememberedLogin())
  handle(uiBridgeInvokeChannels.accountClearRememberedLogin, () => account.clearRememberedLogin())
  handle(uiBridgeInvokeChannels.accountSendRegistrationCode, (input: Parameters<AccountDomainService['sendRegistrationCode']>[0]) => account.sendRegistrationCode(input))
  handle(uiBridgeInvokeChannels.accountRegister, (input: Parameters<AccountDomainService['register']>[0]) => account.register(input))
  handle(uiBridgeInvokeChannels.accountSendPasswordResetCode, (input: Parameters<AccountDomainService['sendPasswordResetCode']>[0]) => account.sendPasswordResetCode(input))
  handle(uiBridgeInvokeChannels.accountResetPassword, (input: Parameters<AccountDomainService['resetPassword']>[0]) => account.resetPassword(input))
  handle(uiBridgeInvokeChannels.accountListSavedAccounts, () => account.listSavedAccounts())
  handle(uiBridgeInvokeChannels.accountSwitchSavedAccount, (input: Parameters<AccountDomainService['switchSavedAccount']>[0]) => account.switchSavedAccount(input))
  handle(uiBridgeInvokeChannels.accountRemoveSavedAccount, (input: Parameters<AccountDomainService['removeSavedAccount']>[0]) => account.removeSavedAccount(input))
  handle(uiBridgeInvokeChannels.accountLogout, () => account.logout())
  handle(uiBridgeInvokeChannels.accountGetProfile, () => account.getProfile())
  handle(uiBridgeInvokeChannels.accountUpdateDisplayName, (input: Parameters<AccountDomainService['updateDisplayName']>[0]) => account.updateDisplayName(input))
  handle(uiBridgeInvokeChannels.accountChangePassword, (input: Parameters<AccountDomainService['changePassword']>[0]) => account.changePassword(input))
  handle(uiBridgeInvokeChannels.accountListLoginDevices, () => account.listLoginDevices())
  handle(uiBridgeInvokeChannels.accountRevokeLoginDevice, (input: Parameters<AccountDomainService['revokeLoginDevice']>[0]) => account.revokeLoginDevice(input))
  handle(uiBridgeInvokeChannels.accountRevokeOtherLoginDevices, () => account.revokeOtherLoginDevices())

  handle(uiBridgeInvokeChannels.billingGetCapabilities, () => billing.getCapabilities())
  handle(uiBridgeInvokeChannels.billingGetBalance, () => billing.getBalance())
  handle(uiBridgeInvokeChannels.billingTopupGetTopupInfo, () => billing.topup.getTopupInfo())
  handle(uiBridgeInvokeChannels.billingTopupQuoteTopupAmount, (input: Parameters<BillingDomainService['topup']['quoteTopupAmount']>[0]) => billing.topup.quoteTopupAmount(input))
  handle(uiBridgeInvokeChannels.billingTopupCreateTopupPayment, (input: Parameters<BillingDomainService['topup']['createTopupPayment']>[0]) => billing.topup.createTopupPayment(input))
  handle(uiBridgeInvokeChannels.billingTopupClosePaymentWindow, () => billing.topup.closePaymentWindow())
  handle(uiBridgeInvokeChannels.billingTopupListTopupOrders, (input: Parameters<BillingDomainService['topup']['listTopupOrders']>[0]) => billing.topup.listTopupOrders(input))
  handle(uiBridgeInvokeChannels.billingTopupRedeemTopupCode, (input: Parameters<BillingDomainService['topup']['redeemTopupCode']>[0]) => billing.topup.redeemTopupCode(input))
  handle(uiBridgeInvokeChannels.billingTopupTransferAffiliateQuota, (input: Parameters<BillingDomainService['topup']['transferAffiliateQuota']>[0]) => billing.topup.transferAffiliateQuota(input))
  handle(uiBridgeInvokeChannels.billingTopupOpenInvoicePortal, () => billing.topup.openInvoicePortal())
  handle(uiBridgeInvokeChannels.billingSubscriptionListPlans, () => billing.subscription.listPlans())
  handle(uiBridgeInvokeChannels.billingSubscriptionGetSelf, () => billing.subscription.getSelf())
  handle(uiBridgeInvokeChannels.billingSubscriptionUpdateBillingPreference, (input: Parameters<BillingDomainService['subscription']['updateBillingPreference']>[0]) => billing.subscription.updateBillingPreference(input))
  handle(uiBridgeInvokeChannels.billingSubscriptionCreateSubscriptionPayment, (input: Parameters<BillingDomainService['subscription']['createSubscriptionPayment']>[0]) => billing.subscription.createSubscriptionPayment(input))
  handle(uiBridgeInvokeChannels.billingSubscriptionPurchaseWithBalance, (input: Parameters<BillingDomainService['subscription']['purchaseWithBalance']>[0]) => billing.subscription.purchaseWithBalance(input))
  handle(uiBridgeInvokeChannels.billingSubscriptionClosePaymentWindow, () => billing.subscription.closePaymentWindow())

  handle(uiBridgeInvokeChannels.chatListProviders, (input: Parameters<ChatDomainService['listProviders']>[0]) => chat.listProviders(input))
  handle(uiBridgeInvokeChannels.chatGetDefaultProvider, (input: Parameters<ChatDomainService['getDefaultProvider']>[0]) => chat.getDefaultProvider(input))
  handle(uiBridgeInvokeChannels.chatSetDefaultProvider, (input: Parameters<ChatDomainService['setDefaultProvider']>[0]) => chat.setDefaultProvider(input))
  handle(uiBridgeInvokeChannels.chatGetProviderOptions, (input: Parameters<ChatDomainService['getProviderOptions']>[0]) => chat.getProviderOptions(input))
  handle(uiBridgeInvokeChannels.chatGetDefaults, (input: Parameters<ChatDomainService['getDefaults']>[0]) => chat.getDefaults(input))
  handle(uiBridgeInvokeChannels.chatUpdateDefaults, (input: Parameters<ChatDomainService['updateDefaults']>[0]) => chat.updateDefaults(input))
  handle(uiBridgeInvokeChannels.chatSelectAttachments, (input: Parameters<ChatDomainService['selectAttachments']>[0]) => chat.selectAttachments(input))
  handle(uiBridgeInvokeChannels.chatRemoveAttachment, (input: Parameters<ChatDomainService['removeAttachment']>[0]) => chat.removeAttachment(input))
  handle(uiBridgeInvokeChannels.chatSelectProjectFolder, (input: Parameters<ChatDomainService['selectProjectFolder']>[0]) => chat.selectProjectFolder(input))
  handle(uiBridgeInvokeChannels.chatListConversations, (input: Parameters<ChatDomainService['listConversations']>[0]) => chat.listConversations(input))
  handle(uiBridgeInvokeChannels.chatGetConversation, (input: Parameters<ChatDomainService['getConversation']>[0]) => chat.getConversation(input))
  handle(uiBridgeInvokeChannels.chatGetFileChangeDiff, (input: Parameters<ChatDomainService['getFileChangeDiff']>[0]) => chat.getFileChangeDiff(input))
  handle(uiBridgeInvokeChannels.chatOpenFileChangeInSystemApp, (input: Parameters<ChatDomainService['openFileChangeInSystemApp']>[0]) => chat.openFileChangeInSystemApp(input))
  handle(uiBridgeInvokeChannels.chatRevealFileChangeInFolder, (input: Parameters<ChatDomainService['revealFileChangeInFolder']>[0]) => chat.revealFileChangeInFolder(input))
  handle(uiBridgeInvokeChannels.chatCreateConversation, (input: Parameters<ChatDomainService['createConversation']>[0]) => chat.createConversation(input))
  handle(uiBridgeInvokeChannels.chatUpdateConversationOptions, (input: Parameters<ChatDomainService['updateConversationOptions']>[0]) => chat.updateConversationOptions(input))
  handle(uiBridgeInvokeChannels.chatSendMessage, (input: Parameters<ChatDomainService['sendMessage']>[0]) => chat.sendMessage(input))
  handle(uiBridgeInvokeChannels.chatStopTurn, (input: Parameters<ChatDomainService['stopTurn']>[0]) => chat.stopTurn(input))
  handle(uiBridgeInvokeChannels.chatRespondInteractiveRequest, (input: Parameters<ChatDomainService['respondInteractiveRequest']>[0]) => chat.respondInteractiveRequest(input))
  handle(uiBridgeInvokeChannels.chatOpenInNativeApp, (input: Parameters<ChatDomainService['openInNativeApp']>[0]) => chat.openInNativeApp(input))
  handle(uiBridgeInvokeChannels.chatForkConversationToCli, (input: Parameters<ChatDomainService['forkConversationToCli']>[0]) => chat.forkConversationToCli(input))
  handle(uiBridgeInvokeChannels.chatCompactContext, (input: Parameters<ChatDomainService['compactContext']>[0]) => chat.compactContext(input))
  handle(uiBridgeInvokeChannels.chatGetVoiceInputState, () => chat.getVoiceInputState())
  handle(uiBridgeInvokeChannels.chatDownloadVoiceModel, () => chat.downloadVoiceModel())
  handle(uiBridgeInvokeChannels.chatCancelVoiceModelDownload, () => chat.cancelVoiceModelDownload())
  handle(uiBridgeInvokeChannels.chatOpenSystemMicrophoneSettings, () => chat.openSystemMicrophoneSettings())
  handle(uiBridgeInvokeChannels.chatStartVoiceInput, (input: Parameters<ChatDomainService['startVoiceInput']>[0]) => chat.startVoiceInput(input))
  handle(uiBridgeInvokeChannels.chatStopVoiceInput, (input: Parameters<ChatDomainService['stopVoiceInput']>[0]) => chat.stopVoiceInput(input))

  handle(uiBridgeInvokeChannels.windowGetState, () => windowService.getState())
  handle(uiBridgeInvokeChannels.windowMinimize, () => windowService.minimize())
  handle(uiBridgeInvokeChannels.windowToggleMaximize, () => windowService.toggleMaximize())
  handle(uiBridgeInvokeChannels.windowClose, () => windowService.close())
  handle(uiBridgeInvokeChannels.windowReportReady, (input: Parameters<UiWindowService['reportReady']>[0]) => windowService.reportReady(input))

  const unsubscribes = [
    account.subscribe((event) => sendEventToMainFrame(options, uiBridgeEventChannels.accountEvent, event)),
    billing.subscribe((event) => sendEventToMainFrame(options, uiBridgeEventChannels.billingEvent, event)),
    chat.subscribe((event) => sendEventToMainFrame(options, uiBridgeEventChannels.chatEvent, event)),
    windowService.subscribe((event) => sendEventToMainFrame(options, uiBridgeEventChannels.windowEvent, event)),
  ]

  return () => {
    for (const unsubscribe of unsubscribes) {
      unsubscribe()
    }
    registrar.dispose()
  }
}
