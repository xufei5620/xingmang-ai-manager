import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import {
  UI_BACKEND_METHOD_IDS,
  uiErr,
  uiOk,
  type AccountDomainService as CoreAccountDomainService,
  type BillingDomainService as CoreBillingDomainService,
  type ChatDomainService as CoreChatDomainService,
} from '../../xingmang/core/index'
// 各领域的接口由用到它的界面自己加，这里要一起读进来才对得上账。
import type {} from '../../xingmang/panels/host/pages/teamwork/domains'
import type {} from '../../xingmang/panels/host/settings/billing/domains'
import type {} from '../../xingmang/panels/host/pages/canvas/domains'
import type {} from '../../xingmang/panels/host/settings/local/domains'
import type {} from '../../xingmang/panels/host/settings/storage/domains'
import type { XingmangUiBridgeApi } from '../../xingmang/panels/host/bridge'
import { createAccountWorkGate } from '../account-work-gate'
import { RealmAccountError } from '../realm-account'
import type { ApplicationUrlPolicy } from '../security'
import {
  uiBridgeEventChannels,
  uiBridgeInvokeChannels,
  type AccountDomainService,
  type BillingDomainService,
  type ChatBridgeService,
  type ChatDomainService,
  type UiRecoveryService,
  type UiWindowService,
  type XingmangUiApi,
} from './contract'
import { uiBridgeChannelPolicies } from './policy'
import { registerUiBridgeHandlers, type UiBridgeMainWindow, type UiBridgeTargetFrame } from './register'
import { uiBridgeValidators } from './validators'

type AssertTrue<T extends true> = T
type AssertAssignable<Target, _Source extends Target> = true

// 编译期双向锁定：electron/ui-bridge/contract.ts 与 xingmang/core 及 host/bridge.ts 的方法与数据结构绝不漂移。
type _AccountForward = AssertTrue<AssertAssignable<CoreAccountDomainService, AccountDomainService>>
type _AccountBackward = AssertTrue<AssertAssignable<AccountDomainService, CoreAccountDomainService>>
type _BillingForward = AssertTrue<AssertAssignable<CoreBillingDomainService, BillingDomainService>>
type _BillingBackward = AssertTrue<AssertAssignable<BillingDomainService, CoreBillingDomainService>>
type _ChatForward = AssertTrue<AssertAssignable<CoreChatDomainService, ChatDomainService>>
type _ChatBackward = AssertTrue<AssertAssignable<ChatDomainService, CoreChatDomainService>>
// `domains` 里每个领域的形状由页面自己的 declare module 补，这里看不到，单独只比它有哪几个入口；
// 领域的方法由契约副本（core.test.ts）和 defineUiDomain 的类型核对。
type _BridgeForward = AssertTrue<AssertAssignable<Omit<XingmangUiBridgeApi, 'domains'>, Omit<XingmangUiApi, 'domains'>>>
type _BridgeBackward = AssertTrue<AssertAssignable<Omit<XingmangUiApi, 'domains'>, Omit<XingmangUiBridgeApi, 'domains'>>>
type _DomainEntriesForward = AssertTrue<AssertAssignable<keyof XingmangUiBridgeApi['domains'], keyof XingmangUiApi['domains']>>
type _DomainEntriesBackward = AssertTrue<AssertAssignable<keyof XingmangUiApi['domains'], keyof XingmangUiBridgeApi['domains']>>

const TEST_URL_POLICY: ApplicationUrlPolicy = {
  rendererRoot: 'C:\\app\\dist-panels',
  packagedBaseUrl: 'xingmang://app/',
}

const VALID_SAMPLE_ARGS: Record<(typeof uiBridgeInvokeChannels)[keyof typeof uiBridgeInvokeChannels], readonly unknown[]> = {
  'xingmang-ui:account.getCapabilities': [],
  'xingmang-ui:account.getSession': [],
  'xingmang-ui:account.login': [{ identifier: 'user@example.test', loginPassword: 'login-secret-1', rememberLogin: true }],
  'xingmang-ui:account.submitTwoFactorCode': [{ twoFactorCode: '654321' }],
  'xingmang-ui:account.reauthenticate': [{ identifier: 'user@example.test', loginPassword: 'reauth-secret-2' }],
  'xingmang-ui:account.getRememberedLogin': [],
  'xingmang-ui:account.clearRememberedLogin': [],
  'xingmang-ui:account.copyResetTemporaryPassword': [],
  'xingmang-ui:account.cancelTwoFactorLogin': [],
  'xingmang-ui:account.sendRegistrationCode': [{ email: 'new@example.test' }],
  'xingmang-ui:account.register': [{ username: 'newuser', email: 'new@example.test', registerPassword: 'register-secret-3' }],
  'xingmang-ui:account.sendPasswordResetCode': [{ email: 'reset@example.test' }],
  'xingmang-ui:account.resetPassword': [{ email: 'reset@example.test', resetInput: 'reset-token-secret-4', newLoginPassword: 'reset-new-secret-5' }],
  'xingmang-ui:account.listSavedAccounts': [],
  'xingmang-ui:account.switchSavedAccount': [{ savedAccountId: 'saved-xm-7' }],
  'xingmang-ui:account.removeSavedAccount': [{ savedAccountId: 'saved-xm-7' }],
  'xingmang-ui:account.logout': [],
  'xingmang-ui:account.getProfile': [],
  'xingmang-ui:account.updateDisplayName': [{ displayName: '客户甲' }],
  'xingmang-ui:account.changePassword': [{ currentPassword: 'old-secret-6', newPassword: 'new-secret-7' }],
  'xingmang-ui:account.listLoginDevices': [],
  'xingmang-ui:account.revokeLoginDevice': [{ deviceSessionId: 'dev-xm-7-other-1' }],
  'xingmang-ui:account.revokeOtherLoginDevices': [],

  'xingmang-ui:billing.getCapabilities': [],
  'xingmang-ui:billing.getBalance': [],
  'xingmang-ui:billing.topup.getTopupInfo': [],
  'xingmang-ui:billing.topup.quoteTopupAmount': [{ amount: 50 }],
  'xingmang-ui:billing.topup.createTopupPayment': [{ amount: 50, paymentMethod: 'alipay' }],
  'xingmang-ui:billing.topup.closePaymentWindow': [],
  'xingmang-ui:billing.topup.listTopupOrders': [{ page: 1, pageSize: 20, keyword: 'order' }],
  'xingmang-ui:billing.topup.redeemTopupCode': [{ code: 'REDEEM-SECRET-CODE-88' }],
  'xingmang-ui:billing.topup.transferAffiliateQuota': [{ quota: 12.5 }],
  'xingmang-ui:billing.topup.openInvoicePortal': [],
  'xingmang-ui:billing.subscription.listPlans': [],
  'xingmang-ui:billing.subscription.getSelf': [],
  'xingmang-ui:billing.subscription.updateBillingPreference': [{ preference: 'subscription_first' }],
  'xingmang-ui:billing.subscription.createSubscriptionPayment': [{ planId: 9, provider: 'epay', paymentMethod: 'alipay' }],
  'xingmang-ui:billing.subscription.purchaseWithBalance': [{ planId: 9 }],
  'xingmang-ui:billing.subscription.closePaymentWindow': [],

  'xingmang-ui:chat.listProviders': [{ includeUnverified: false }],
  'xingmang-ui:chat.getDefaultProvider': [],
  'xingmang-ui:chat.setDefaultProvider': [{ providerId: 'dsh' }],
  'xingmang-ui:chat.getProviderOptions': [{ providerId: 'claude', conversationId: 'conv-1', pendingAttachmentIds: ['att-1'] }],
  'xingmang-ui:chat.getDefaults': [{ providerId: 'codex' }],
  'xingmang-ui:chat.updateDefaults': [{ providerId: 'codex', modelId: 'gpt-5.4', reasoningEffort: 'high', permissionMode: 'ask', interactionMode: 'default', fastMode: false }],
  'xingmang-ui:chat.selectAttachments': [{ source: 'dialog', providerId: 'claude', allowedKinds: ['image', 'text'] }],
  'xingmang-ui:chat.removeAttachment': [{ attachmentId: 'att-1', conversationId: 'conv-1' }],
  'xingmang-ui:chat.selectProjectFolder': [{ conversationId: 'conv-1' }],
  'xingmang-ui:chat.openProjectFolder': [{ folderId: 'folder-1' }],
  'xingmang-ui:chat.getProjectFolderStatus': [{ projectId: 'a'.repeat(64) }],
  'xingmang-ui:chat.getToolColumnPreferences': [{ providerId: 'claude' }],
  'xingmang-ui:chat.updateToolColumnPreferences': [{ providerId: 'dsh', collapsed: false, order: 'project' }],
  'xingmang-ui:chat.listDrafts': [],
  'xingmang-ui:chat.saveDraft': [{ owner: { siteId: 'xm', userId: 314 }, conversationId: null, text: '还没写完' }],
  'xingmang-ui:chat.listConversations': [{ providerId: 'claude', limit: 20 }],
  'xingmang-ui:chat.listProjects': [{ providerId: 'claude', limit: 20 }],
  'xingmang-ui:chat.getConversationStatus': [{ providerId: 'claude', query: '文件' }],
  'xingmang-ui:chat.markConversationRead': [{ conversationId: 'conv-1', answeredAt: '2026-12-28T10:11:12.345Z', readSessionId: 'login-1' }],
  'xingmang-ui:chat.updateProject': [{ projectId: 'a'.repeat(64), action: 'rename', displayName: '项目' }],
  'xingmang-ui:chat.reselectProjectFolder': [{ projectId: 'a'.repeat(64) }],
  'xingmang-ui:chat.getConversation': [{ conversationId: 'conv-1' }],
  'xingmang-ui:chat.getFileChangeDiff': [{ conversationId: 'conv-1', changeId: 'change-1' }],
  'xingmang-ui:chat.openFileChangeInSystemApp': [{ conversationId: 'conv-1', changeId: 'change-1' }],
  'xingmang-ui:chat.revealFileChangeInFolder': [{ conversationId: 'conv-1', changeId: 'change-1' }],
  'xingmang-ui:chat.createConversation': [{ providerId: 'claude', billingSourceKind: 'xingmang-account', title: '新对话', permissionMode: 'ask', interactionMode: 'default' }],
  'xingmang-ui:chat.updateConversationOptions': [{ conversationId: 'conv-1', permissionMode: 'accept-edits' }],
  'xingmang-ui:chat.sendMessage': [{ conversationId: 'conv-1', clientRequestId: '6f3d1c2a-0b7e-4c55-9a0e-1d2f3a4b5c6d', text: 'SECRET_PROMPT_BODY_999', permissionMode: 'ask' }],
  'xingmang-ui:chat.stopTurn': [{ conversationId: 'conv-1', turnId: 'turn-1' }],
  'xingmang-ui:chat.updateConversation': [{ conversationId: 'conv-1', title: 'SECRET_TITLE_303', pinned: true }],
  'xingmang-ui:chat.removeConversation': [{ conversationId: 'conv-1' }],
  'xingmang-ui:chat.exportConversation': [{ conversationId: 'conv-1' }],
  'xingmang-ui:chat.resetConversationRecords': [],
  'xingmang-ui:chat.respondInteractiveRequest': [{ kind: 'permission', conversationId: 'conv-1', requestId: 'req-1', decision: 'allow-once' }],
  'xingmang-ui:chat.openInNativeApp': [{ conversationId: 'conv-1' }],
  'xingmang-ui:chat.forkConversationToCli': [{ conversationId: 'conv-1' }],
  'xingmang-ui:chat.compactContext': [{ conversationId: 'conv-1', instructions: 'SECRET_COMPACT_INST_101' }],
  'xingmang-ui:chat.getVoiceInputState': [],
  'xingmang-ui:chat.downloadVoiceModel': [],
  'xingmang-ui:chat.cancelVoiceModelDownload': [],
  'xingmang-ui:chat.openSystemMicrophoneSettings': [],
  'xingmang-ui:chat.startVoiceInput': [{ conversationId: 'conv-1' }],
  'xingmang-ui:chat.stopVoiceInput': [{ cancel: false }],

  'xingmang-ui:window.getState': [],
  'xingmang-ui:window.minimize': [],
  'xingmang-ui:window.retrySignIn': [],
  'xingmang-ui:window.restartApp': [],
  'xingmang-ui:window.toggleMaximize': [],
  'xingmang-ui:window.close': [],
  'xingmang-ui:window.setThemeChoice': [{ choice: 'auto' }],
  'xingmang-ui:window.openLink': [{ target: 'support' }],
  'xingmang-ui:window.reportReady': [{ busy: false, work: [] }],
  'xingmang-ui:recovery.exportReport': [],
  'xingmang-ui:recovery.getInfo': [],
  'xingmang-ui:recovery.openReportFolder': [],
  'xingmang-ui:recovery.reload': [],
  'xingmang-ui:recovery.reportFailure': [{ page: 'interface', message: 'render failed' }],
  'xingmang-ui:recovery.returnToClassic': [],
}

function createBridgeFixture(overrides?: {
  revision?: () => number
  busy?: () => boolean
  released?: () => boolean
  mainWindowDestroyed?: () => boolean
  frameDetached?: () => boolean
}) {
  let revision = 1
  const revisionFn = overrides?.revision ?? (() => revision)
  const accountWork = createAccountWorkGate({
    assertReady() {
      if (overrides?.busy?.()) throw new Error('账号正在切换')
    },
    revision: revisionFn,
  })

  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const handle = vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
    handlers.set(channel, handler)
  })
  const removeHandler = vi.fn((channel: string) => {
    handlers.delete(channel)
  })

  const mainFrame: UiBridgeTargetFrame & { detached: boolean; isDestroyed(): boolean } = {
    url: 'xingmang://app/index.html',
    get detached() {
      return overrides?.frameDetached?.() ?? false
    },
    isDestroyed: () => false,
    send: vi.fn(),
  }

  const mainWindow: UiBridgeMainWindow = {
    isDestroyed: () => overrides?.mainWindowDestroyed?.() ?? false,
    webContents: {
      isDestroyed: () => false,
      getURL: () => 'xingmang://app/index.html',
      mainFrame,
    },
  }

  const listeners = {
    account: new Set<(event: unknown) => void>(),
    billing: new Set<(event: unknown) => void>(),
    chat: new Set<(event: unknown) => void>(),
    window: new Set<(event: unknown) => void>(),
  }

  const okAsync = () => vi.fn(async () => uiOk({ ok: true }))
  const account: AccountDomainService = {
    getCapabilities: okAsync() as never,
    getSession: okAsync() as never,
    login: okAsync() as never,
    submitTwoFactorCode: okAsync() as never,
    reauthenticate: okAsync() as never,
    getRememberedLogin: okAsync() as never,
    clearRememberedLogin: okAsync() as never,
    copyResetTemporaryPassword: okAsync() as never,
    cancelTwoFactorLogin: okAsync() as never,
    sendRegistrationCode: okAsync() as never,
    register: okAsync() as never,
    sendPasswordResetCode: okAsync() as never,
    resetPassword: okAsync() as never,
    listSavedAccounts: okAsync() as never,
    switchSavedAccount: okAsync() as never,
    removeSavedAccount: okAsync() as never,
    logout: okAsync() as never,
    getProfile: okAsync() as never,
    updateDisplayName: okAsync() as never,
    changePassword: okAsync() as never,
    listLoginDevices: okAsync() as never,
    revokeLoginDevice: okAsync() as never,
    revokeOtherLoginDevices: okAsync() as never,
    subscribe(listener) {
      listeners.account.add(listener as (event: unknown) => void)
      return () => listeners.account.delete(listener as (event: unknown) => void)
    },
  }

  const billing: BillingDomainService = {
    getCapabilities: okAsync() as never,
    getBalance: okAsync() as never,
    topup: {
      getTopupInfo: okAsync() as never,
      quoteTopupAmount: okAsync() as never,
      createTopupPayment: okAsync() as never,
      closePaymentWindow: okAsync() as never,
      listTopupOrders: okAsync() as never,
      redeemTopupCode: okAsync() as never,
      transferAffiliateQuota: okAsync() as never,
      openInvoicePortal: okAsync() as never,
    },
    subscription: {
      listPlans: okAsync() as never,
      getSelf: okAsync() as never,
      updateBillingPreference: okAsync() as never,
      createSubscriptionPayment: okAsync() as never,
      purchaseWithBalance: okAsync() as never,
      closePaymentWindow: okAsync() as never,
    },
    subscribe(listener) {
      listeners.billing.add(listener as (event: unknown) => void)
      return () => listeners.billing.delete(listener as (event: unknown) => void)
    },
  }

  const chat: ChatBridgeService = {
    listProviders: okAsync() as never,
    getDefaultProvider: okAsync() as never,
    setDefaultProvider: okAsync() as never,
    getProviderOptions: okAsync() as never,
    getDefaults: okAsync() as never,
    updateDefaults: okAsync() as never,
    selectAttachments: okAsync() as never,
    removeAttachment: okAsync() as never,
    selectProjectFolder: okAsync() as never,
    openProjectFolder: okAsync() as never,
    getProjectFolderStatus: okAsync() as never,
    getToolColumnPreferences: okAsync() as never,
    updateToolColumnPreferences: okAsync() as never,
    listDrafts: okAsync() as never,
    saveDraft: okAsync() as never,
    listConversations: okAsync() as never,
    listProjects: okAsync() as never,
    getConversationStatus: okAsync() as never,
    markConversationRead: okAsync() as never,
    updateProject: okAsync() as never,
    reselectProjectFolder: okAsync() as never,
    getConversation: okAsync() as never,
    getFileChangeDiff: okAsync() as never,
    openFileChangeInSystemApp: okAsync() as never,
    revealFileChangeInFolder: okAsync() as never,
    createConversation: okAsync() as never,
    updateConversationOptions: okAsync() as never,
    sendMessage: okAsync() as never,
    stopTurn: okAsync() as never,
    updateConversation: okAsync() as never,
    removeConversation: okAsync() as never,
    exportConversation: okAsync() as never,
    resetConversationRecords: okAsync() as never,
    respondInteractiveRequest: okAsync() as never,
    openInNativeApp: okAsync() as never,
    forkConversationToCli: okAsync() as never,
    compactContext: okAsync() as never,
    getVoiceInputState: okAsync() as never,
    downloadVoiceModel: okAsync() as never,
    cancelVoiceModelDownload: okAsync() as never,
    openSystemMicrophoneSettings: okAsync() as never,
    startVoiceInput: okAsync() as never,
    stopVoiceInput: okAsync() as never,
    subscribe(listener) {
      listeners.chat.add(listener as (event: unknown) => void)
      return () => listeners.chat.delete(listener as (event: unknown) => void)
    },
  }

  const windowService: UiWindowService = {
    getState: okAsync() as never,
    minimize: okAsync() as never,
    retrySignIn: okAsync() as never,
    restartApp: okAsync() as never,
    toggleMaximize: okAsync() as never,
    close: okAsync() as never,
    setThemeChoice: okAsync() as never,
    openLink: okAsync() as never,
    reportReady: okAsync() as never,
    subscribe(listener) {
      listeners.window.add(listener as (event: unknown) => void)
      return () => listeners.window.delete(listener as (event: unknown) => void)
    },
  }

  const recovery: UiRecoveryService = {
    reportFailure: okAsync() as never,
    getInfo: okAsync() as never,
    reload: okAsync() as never,
    exportReport: okAsync() as never,
    openReportFolder: okAsync() as never,
    returnToClassic: okAsync() as never,
  }

  const runtimeLog = {
    log: vi.fn(),
    exception: vi.fn(),
  }

  const dispose = registerUiBridgeHandlers({
    recovery,
    mainWindow: () => mainWindow,
    isRendererReleased: overrides?.released,
    urlPolicy: TEST_URL_POLICY,
    runtimeLog,
    accountWork,
    accountSessionReady: Promise.resolve(),
    getSessionRevision: revisionFn,
    account,
    billing,
    chat,
    windowService,
    ipcMain: { handle, removeHandler },
  })

  function trustedEvent(url = 'xingmang://app/index.html', sender?: unknown, senderFrame?: unknown) {
    const frame = senderFrame ?? mainFrame
    const webContents = sender ?? mainWindow.webContents
    return { sender: webContents, senderFrame: frame }
  }

  return {
    handlers,
    handle,
    removeHandler,
    mainWindow,
    mainFrame,
    listeners,
    account,
    billing,
    chat,
    windowService,
    runtimeLog,
    accountWork,
    setRevision(next: number) {
      revision = next
    },
    trustedEvent,
    dispose,
  }
}

describe('1.0 UI bridge contracts, policies, validators, and registration', () => {
  it('aligns every non-subscribe account/billing/chat method from UI_BACKEND_METHOD_IDS plus 9 window and 6 recovery methods', () => {
    const expectedDomainChannels = UI_BACKEND_METHOD_IDS
      .filter((id) => /^(?:account|billing|chat)\./.test(id) && !id.endsWith('.subscribe'))
      .map((id) => `xingmang-ui:${id}`)
      .sort()
    const registeredChannels = Object.values(uiBridgeInvokeChannels).sort()

    expect(registeredChannels).toHaveLength(97)
    expect(registeredChannels).toEqual([
      ...expectedDomainChannels,
      'xingmang-ui:recovery.exportReport',
      'xingmang-ui:recovery.getInfo',
      'xingmang-ui:recovery.openReportFolder',
      'xingmang-ui:recovery.reload',
      'xingmang-ui:recovery.reportFailure',
      'xingmang-ui:recovery.returnToClassic',
      'xingmang-ui:window.close',
      'xingmang-ui:window.getState',
      'xingmang-ui:window.minimize',
      'xingmang-ui:window.openLink',
      'xingmang-ui:window.reportReady',
      'xingmang-ui:window.retrySignIn',
      'xingmang-ui:window.restartApp',
      'xingmang-ui:window.setThemeChoice',
      'xingmang-ui:window.toggleMaximize',
    ].sort())

    expect(Object.keys(uiBridgeChannelPolicies).sort()).toEqual(registeredChannels)
    expect(Object.keys(uiBridgeValidators).sort()).toEqual(registeredChannels)
    expect(Object.values(uiBridgeEventChannels).sort()).toEqual([
      'xingmang-ui:account.event',
      'xingmang-ui:billing.event',
      'xingmang-ui:chat.event',
      'xingmang-ui:window.event',
    ])

    const fixture = createBridgeFixture()
    expect([...fixture.handlers.keys()].sort()).toEqual(registeredChannels)
    fixture.dispose()
    expect(fixture.removeHandler).toHaveBeenCalledTimes(97)
    expect(fixture.listeners.account.size).toBe(0)
    expect(fixture.listeners.billing.size).toBe(0)
    expect(fixture.listeners.chat.size).toBe(0)
    expect(fixture.listeners.window.size).toBe(0)
  })

  it('registers every channel through shared createTrustedIpcRegistrar with zero direct ipcMain.handle exceptions (I4)', () => {
    const registerSource = fs.readFileSync(path.join(__dirname, 'register.ts'), 'utf8')
    const domainsSource = fs.readFileSync(path.join(__dirname, 'domains', 'register.ts'), 'utf8')
    const registrarSource = fs.readFileSync(path.join(__dirname, 'registrar.ts'), 'utf8')
    expect(registerSource).toContain('createUiBridgeRegistrar(')
    expect(domainsSource).toContain('createUiBridgeRegistrar(')
    expect(registrarSource).toContain('return createTrustedIpcRegistrar<')
    for (const source of [registerSource, domainsSource, registrarSource]) {
      expect(source).not.toMatch(/ipcMain\.handle|ipc\.handle/)
    }
  })

  it('fails TypeScript compilation if any channel is omitted from uiBridgeChannelPolicies', () => {
    const policyPath = path.join(__dirname, 'policy.ts')
    const brokenPolicy = fs.readFileSync(policyPath, 'utf8')
      .replace("  'xingmang-ui:window.close': { log: 'quiet-success', account: 'none' },\n", '')
    const tsconfig = ts.readConfigFile(path.join(__dirname, '..', '..', 'tsconfig.electron.json'), ts.sys.readFile)
    const parsed = ts.parseJsonConfigFileContent(tsconfig.config, ts.sys, path.join(__dirname, '..', '..'))
    const host = ts.createCompilerHost(parsed.options)
    const origGetSourceFile = host.getSourceFile.bind(host)
    host.getSourceFile = (fileName, languageVersion, ...rest) => {
      if (path.resolve(fileName) === path.resolve(policyPath)) {
        return ts.createSourceFile(fileName, brokenPolicy, languageVersion, true)
      }
      return origGetSourceFile(fileName, languageVersion, ...rest)
    }
    const program = ts.createProgram([policyPath], parsed.options, host)
    const sourceFile = program.getSourceFile(policyPath)!
    const diagnostics = program.getSemanticDiagnostics(sourceFile)
    expect(diagnostics.some((diag) => diag.code === 2741)).toBe(true)
  })

  it('rejects other windows, subframes, untrusted URLs, and extra positional arguments on every single channel', async () => {
    const fixture = createBridgeFixture()
    const otherWindowContents = { isDestroyed: () => false, getURL: () => 'xingmang://app/index.html', mainFrame: fixture.mainFrame }
    const subframe = { url: 'xingmang://app/index.html', detached: false, isDestroyed: () => false, send: vi.fn() }
    const untrustedFrame = { url: 'https://evil.example/payload', detached: false, isDestroyed: () => false, send: vi.fn() }

    for (const channel of Object.values(uiBridgeInvokeChannels)) {
      const handler = fixture.handlers.get(channel)!
      expect(() => handler(fixture.trustedEvent('xingmang://app/index.html', otherWindowContents, fixture.mainFrame), ...VALID_SAMPLE_ARGS[channel]))
        .toThrow('已拒绝来自非应用页面的操作请求')
      expect(() => handler(fixture.trustedEvent('xingmang://app/index.html', fixture.mainWindow.webContents, subframe), ...VALID_SAMPLE_ARGS[channel]))
        .toThrow('已拒绝来自非应用页面的操作请求')
      expect(() => handler(fixture.trustedEvent('https://evil.example/', fixture.mainWindow.webContents, untrustedFrame), ...VALID_SAMPLE_ARGS[channel]))
        .toThrow('已拒绝来自非应用页面的操作请求')

      const extraArgs = VALID_SAMPLE_ARGS[channel].length === 0
        ? [undefined, { extraPositional: true }]
        : [...VALID_SAMPLE_ARGS[channel], { extraPositional: true }]
      const expectedValidationCode = /^xingmang-ui:(?:window|recovery)\./.test(channel) && channel !== uiBridgeInvokeChannels.windowReportReady
        ? 'UNAVAILABLE'
        : 'INVALID_INPUT'
      await expect(Promise.resolve().then(() => handler(fixture.trustedEvent(), ...extraArgs)))
        .resolves.toMatchObject({ ok: false, error: { code: expectedValidationCode, retryable: false, actionHint: 'none' } })
      await expect(Promise.resolve(handler(fixture.trustedEvent(), ...VALID_SAMPLE_ARGS[channel])))
        .resolves.toEqual(uiOk({ ok: true }))
    }

    fixture.dispose()
  })

  it('scopes project reads to the active account and rejects caller-supplied identity or paths', async () => {
    const fixture = createBridgeFixture()
    const channel = 'xingmang-ui:chat.listProjects'
    const run = fixture.handlers.get(channel)!
    expect(uiBridgeChannelPolicies[channel]).toEqual({ account: 'scoped', log: 'secret' })
    for (const input of [{ userId: 7 }, { siteId: 'xm' }, { projectPath: 'folder' }, { limit: 201 }, { cursor: 'a\nb' }]) {
      await expect(Promise.resolve(run(fixture.trustedEvent(), input))).resolves.toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(fixture.chat.listProjects).not.toHaveBeenCalled()
    const query = { providerId: 'dsh', limit: 2, cursor: 'dsh.page' }
    await run(fixture.trustedEvent(), query)
    expect(fixture.chat.listProjects).toHaveBeenCalledWith(query)
    fixture.dispose()
  })

  it('accepts only an optional tool and bounded literal query for account-scoped conversation status', async () => {
    const fixture = createBridgeFixture()
    const channel = 'xingmang-ui:chat.getConversationStatus'
    const run = fixture.handlers.get(channel)!
    const ev = fixture.trustedEvent()
    expect(uiBridgeChannelPolicies[channel]).toEqual({ account: 'scoped', log: 'secret' })
    const maxQuery = '🌟'.repeat(100)
    for (const input of [
      null, [], { userId: 7 }, { siteId: 'xm' }, { limit: 1 }, { providerId: '../bad' },
      { query: 1 }, { query: null }, { query: maxQuery + 'a' },
      ...['\0', '\t', '\n', '\u001f', '\u007f', '\u0080', '\u009f'].map((query) => ({ query })),
    ]) {
      await expect(run(ev, input)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    expect(fixture.chat.getConversationStatus).not.toHaveBeenCalled()
    await run(ev)
    expect(fixture.chat.getConversationStatus).toHaveBeenCalledWith(undefined)
    for (const input of [{}, { query: '' }, { query: maxQuery }, { providerId: 'codex', query: ' 100%_.* ' }]) {
      await run(ev, input)
      expect(fixture.chat.getConversationStatus).toHaveBeenLastCalledWith(input)
    }
    fixture.dispose()
  })

  it('keeps the unfinished hint separate from project queries, title and pin edits and account selection', () => {
    const list = uiBridgeValidators['xingmang-ui:chat.listConversations']
    const edit = uiBridgeValidators['xingmang-ui:chat.updateConversation']
    const query = { unfinishedOnly: true }
    const seen = { conversationId: 'chat-1', dismissUnfinishedTurnId: 'turn-1' }
    expect(list([query])).toEqual(query)
    expect(edit([seen])).toEqual(seen)
    expect(() => uiBridgeValidators['xingmang-ui:chat.listProjects']([query])).toThrow()
    for (const bad of [{ limit: 1 }, { userId: 7 }, { providerId: 'codex' }, { cursor: 'a' }, { unfinishedOnly: 1 }]) {
      expect(() => list([{ ...query, ...bad }])).toThrow()
    }
    for (const bad of [{ title: '改名' }, { pinned: true }, { siteId: 'xm' }, { dismissUnfinishedTurnId: '../x' }]) {
      expect(() => edit([{ ...seen, ...bad }])).toThrow()
    }
  })

  it('requires an explicit null or canonical UTC answer time when marking a conversation read', async () => {
    const fixture = createBridgeFixture()
    const channel = 'xingmang-ui:chat.markConversationRead'
    const run = fixture.handlers.get(channel)!
    const ev = fixture.trustedEvent()
    expect(uiBridgeChannelPolicies[channel]).toEqual({ account: 'scoped', log: 'secret' })
    const conversationId = 'conv-1'
    const readSessionId = 'login-1'
    const invalidTimes = [
      undefined, 0, '', '2026-12-28T10:11:12Z', '2026-12-28T10:11:12.345+00:00',
      '2026-02-29T10:11:12.345Z', '2026-13-01T10:11:12.345Z', '+010000-01-01T00:00:00.000Z',
    ]
    await expect(run(ev)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    for (const input of [
      { conversationId, answeredAt: null },
      ...[undefined, null, 42, '', '../bad', 's'.repeat(129)].map(readSessionId => ({ conversationId, answeredAt: null, readSessionId })),
      { conversationId, readSessionId }, { answeredAt: null, readSessionId }, { conversationId: '../bad', answeredAt: null, readSessionId },
      { conversationId, answeredAt: null, readSessionId, userId: 7 }, ...invalidTimes.map((answeredAt) => ({ conversationId, answeredAt, readSessionId })),
    ]) {
      await expect(run(ev, input)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    expect(fixture.chat.markConversationRead).not.toHaveBeenCalled()
    for (const answeredAt of [null, '2024-02-29T10:11:12.345Z']) {
      await run(ev, { conversationId, answeredAt, readSessionId })
      expect(fixture.chat.markConversationRead).toHaveBeenLastCalledWith({ conversationId, answeredAt, readSessionId })
    }
    fixture.dispose()
  })

  it('rejects unknown fields on status and read requests with random inputs', () => {
    fc.assert(fc.property(fc.string(), fc.anything(), (field, value) => {
      fc.pre(!['providerId', 'query', 'conversationId', 'answeredAt', 'readSessionId'].includes(field))
      expect(() => uiBridgeValidators['xingmang-ui:chat.getConversationStatus']([{ [field]: value }])).toThrow('未知字段')
      const input = { conversationId: 'conv-1', answeredAt: null, readSessionId: 'login-1', [field]: value }
      expect(() => uiBridgeValidators['xingmang-ui:chat.markConversationRead']([input])).toThrow('未知字段')
    }))
  })

  it('forwards only exact project actions and trims labels without accepting paths or a caller-selected folder', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const update = fixture.handlers.get('xingmang-ui:chat.updateProject')!
    const reselect = fixture.handlers.get('xingmang-ui:chat.reselectProjectFolder')!
    const projectId = '0123456789abcdef'.repeat(4)
    const rename = { projectId, action: 'rename', displayName: '课程' }
    const pin = { projectId, action: 'pin', providerId: 'codex', pinned: true }
    const remove = { projectId, action: 'remove', providerId: 'claude' }
    const invalid = { ok: false, error: { code: 'INVALID_INPUT' } }
    for (const id of [undefined, 7, 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), projectId.toUpperCase(), ' ' + projectId, '/tmp/project']) {
      await expect(update(ev, { ...rename, projectId: id })).resolves.toMatchObject(invalid)
      await expect(reselect(ev, { projectId: id })).resolves.toMatchObject(invalid)
    }
    for (const extra of [{ userId: 7 }, { siteId: 'xm' }, { owner: {} }, { path: '/tmp' }, { folderId: 'folder-1' }, { projectFolderId: 'folder-1' }]) {
      await expect(update(ev, { ...pin, ...extra })).resolves.toMatchObject(invalid)
      await expect(reselect(ev, { projectId, ...extra })).resolves.toMatchObject(invalid)
    }
    for (const displayName of [
      undefined, 7, '', '  ', ' . ', '..', 'a/b', 'C:\\work', 'a\0b', 'a\nb',
      'a\u061cb', 'a\u202eb', '\ud800', '\udfff', '📚'.repeat(40) + 'a',
    ]) {
      await expect(update(ev, { ...rename, displayName })).resolves.toMatchObject(invalid)
    }
    for (const wrong of [
      null, [rename], { projectId }, { ...remove, action: 'delete' }, { ...rename, providerId: 'codex' },
      { ...pin, displayName: null }, { ...pin, pinned: 1 }, { ...pin, pinned: undefined }, { ...pin, providerId: 'grok' },
      { ...remove, providerId: undefined }, { ...remove, providerId: ' codex' }, { ...remove, pinned: false },
    ]) await expect(update(ev, wrong)).resolves.toMatchObject(invalid)
    await expect(reselect(ev, remove)).resolves.toMatchObject(invalid)
    expect(fixture.chat.updateProject).not.toHaveBeenCalled()
    expect(fixture.chat.reselectProjectFolder).not.toHaveBeenCalled()

    await update(ev, { ...rename, displayName: '  课程  ' })
    expect(fixture.chat.updateProject).toHaveBeenCalledExactlyOnceWith(rename)
    for (const input of [{ ...rename, displayName: null }, { ...rename, displayName: '📚'.repeat(40) }, pin, { ...pin, providerId: 'dsh', pinned: false }, remove]) {
      await update(ev, input)
      expect(fixture.chat.updateProject).toHaveBeenLastCalledWith(input)
    }
    await reselect(ev, { projectId })
    expect(fixture.chat.reselectProjectFolder).toHaveBeenCalledExactlyOnceWith({ projectId })
    fixture.dispose()
  })

  it('accepts one project or folder ID and never falls back to a default folder for a malformed project', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const create = fixture.handlers.get('xingmang-ui:chat.createConversation')!
    const open = fixture.handlers.get('xingmang-ui:chat.openProjectFolder')!
    const status = fixture.handlers.get('xingmang-ui:chat.getProjectFolderStatus')!
    const projectId = '0123456789abcdef'.repeat(4)
    const providerId = 'codex'
    const invalid = { ok: false, error: { code: 'INVALID_INPUT' } }
    for (const id of [undefined, null, 7, 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), projectId.toUpperCase(), ' ' + projectId, '/tmp/project']) {
      await expect(create(ev, { providerId, projectId: id })).resolves.toMatchObject(invalid)
      await expect(open(ev, { projectId: id })).resolves.toMatchObject(invalid)
      await expect(status(ev, { projectId: id })).resolves.toMatchObject(invalid)
    }
    for (const id of [undefined, null, 'folder-1']) {
      await expect(create(ev, { providerId, projectId, projectFolderId: id })).resolves.toMatchObject(invalid)
      await expect(open(ev, { projectId, folderId: id })).resolves.toMatchObject(invalid)
    }
    for (const extra of [{ siteId: 'xm' }, { userId: 7 }, { folderPath: '/tmp' }, { path: '/tmp' }]) {
      await expect(create(ev, { providerId, projectId, ...extra })).resolves.toMatchObject(invalid)
      await expect(open(ev, { projectId, ...extra })).resolves.toMatchObject(invalid)
      await expect(status(ev, { projectId, ...extra })).resolves.toMatchObject(invalid)
    }
    await expect(create(ev, { providerId: 'grok', projectId })).resolves.toMatchObject(invalid)
    await expect(open(ev, { folderId: '/tmp' })).resolves.toMatchObject(invalid)
    await expect(status(ev, { folderId: 'folder-1' })).resolves.toMatchObject(invalid)
    expect(fixture.chat.createConversation).not.toHaveBeenCalled()
    expect(fixture.chat.openProjectFolder).not.toHaveBeenCalled()
    expect(fixture.chat.getProjectFolderStatus).not.toHaveBeenCalled()

    for (const input of [{ providerId, projectId }, { providerId, projectFolderId: null }, { providerId, projectFolderId: 'folder-1' }]) {
      await create(ev, input)
      expect(fixture.chat.createConversation).toHaveBeenLastCalledWith(input)
    }
    for (const input of [{ projectId }, { folderId: 'folder-1' }]) {
      await open(ev, input)
      expect(fixture.chat.openProjectFolder).toHaveBeenLastCalledWith(input)
    }
    await status(ev, { projectId })
    expect(fixture.chat.getProjectFolderStatus).toHaveBeenCalledExactlyOnceWith({ projectId })
    fixture.dispose()
  })

  it('accepts only a conversation and an opaque replacement ID for a project fork', () => {
    const status = uiBridgeValidators['xingmang-ui:chat.getProjectFolderStatus']
    const fork = uiBridgeValidators['xingmang-ui:chat.forkConversationToCli']
    const conversationId = 'conv-1'
    const replacementId = 'a'.repeat(64)
    expect(status([{ conversationId }])).toEqual({ conversationId })
    expect(fork([{ conversationId, replacementId }])).toEqual({ conversationId, replacementId })
    for (const bad of [null, undefined, 'folder', '/tmp', 'a'.repeat(65)]) {
      expect(() => fork([{ conversationId, replacementId: bad }])).toThrow()
    }
    for (const bad of [{ projectId: replacementId }, { path: '/tmp' }, { userId: 7 }]) {
      expect(() => status([{ conversationId, ...bad }])).toThrow()
      expect(() => fork([{ conversationId, replacementId, ...bad }])).toThrow()
    }
  })

  it('accepts only supported tools and nonempty, typed tool column changes', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const get = fixture.handlers.get('xingmang-ui:chat.getToolColumnPreferences')!
    const update = fixture.handlers.get('xingmang-ui:chat.updateToolColumnPreferences')!
    const invalid = { ok: false, error: { code: 'INVALID_INPUT' } }
    for (const providerId of [undefined, null, 7, 'grok', 'deepseek', 'claude ', 'CODEX', '../dsh']) {
      await expect(get(ev, { providerId })).resolves.toMatchObject(invalid)
      await expect(update(ev, { providerId, order: 'time' })).resolves.toMatchObject(invalid)
    }
    for (const patch of [
      {}, { collapsed: undefined }, { order: undefined }, { collapsed: null }, { collapsed: 0 }, { collapsed: 'false' },
      { order: null }, { order: ' time' }, { order: 'title' }, { order: 'time', collapsed: 1 }, { collapsed: true, userId: 7 },
    ]) await expect(update(ev, { providerId: 'codex', ...patch })).resolves.toMatchObject(invalid)
    await expect(get(ev, { providerId: 'codex', order: 'time' })).resolves.toMatchObject(invalid)
    expect(fixture.chat.getToolColumnPreferences).not.toHaveBeenCalled()
    expect(fixture.chat.updateToolColumnPreferences).not.toHaveBeenCalled()

    for (const providerId of ['codex', 'claude', 'dsh']) {
      await get(ev, { providerId })
      expect(fixture.chat.getToolColumnPreferences).toHaveBeenLastCalledWith({ providerId })
      for (const patch of [{ collapsed: false }, { order: 'time' }, { collapsed: true, order: 'project' }]) {
        await update(ev, { providerId, ...patch })
        expect(fixture.chat.updateToolColumnPreferences).toHaveBeenLastCalledWith({ providerId, ...patch })
      }
    }
    fixture.dispose()
  })

  it('rejects arbitrary extra fields on all project actions and folder reselection', () => {
    const projectId = 'a'.repeat(64)
    const update = uiBridgeValidators['xingmang-ui:chat.updateProject']
    const reselect = uiBridgeValidators['xingmang-ui:chat.reselectProjectFolder']
    fc.assert(fc.property(fc.string(), fc.anything(), (key, value) => {
      const extra = { ['extra-' + key]: value }
      expect(() => update([{ projectId, action: 'rename', displayName: null, ...extra }])).toThrow('未知字段')
      expect(() => update([{ projectId, action: 'pin', providerId: 'dsh', pinned: false, ...extra }])).toThrow('未知字段')
      expect(() => update([{ projectId, action: 'remove', providerId: 'codex', ...extra }])).toThrow('未知字段')
      expect(() => reselect([{ projectId, ...extra }])).toThrow('未知字段')
      expect(() => uiBridgeValidators['xingmang-ui:chat.createConversation']([{ providerId: 'codex', projectId, ...extra }])).toThrow('未知字段')
      expect(() => uiBridgeValidators['xingmang-ui:chat.openProjectFolder']([{ projectId, ...extra }])).toThrow('未知字段')
      expect(() => uiBridgeValidators['xingmang-ui:chat.getProjectFolderStatus']([{ projectId, ...extra }])).toThrow('未知字段')
      expect(() => uiBridgeValidators['xingmang-ui:chat.getToolColumnPreferences']([{ providerId: 'dsh', ...extra }])).toThrow('未知字段')
      expect(() => uiBridgeValidators['xingmang-ui:chat.updateToolColumnPreferences']([{ providerId: 'claude', collapsed: false, ...extra }])).toThrow('未知字段')
    }))
  })

  it('keeps project changes account scoped and their inputs and error text out of logs', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const projectId = 'd'.repeat(64)
    const displayName = 'PRIVATE_PROJECT_227'
    const update = 'xingmang-ui:chat.updateProject'
    const reselect = 'xingmang-ui:chat.reselectProjectFolder'
    for (const channel of [update, reselect] as const) {
      expect(uiBridgeChannelPolicies[channel]).toEqual({ account: 'scoped', log: 'secret' })
    }
    vi.mocked(fixture.chat.updateProject).mockRejectedValueOnce(new Error(displayName))
    await expect(fixture.handlers.get(update)!(ev, { projectId, action: 'rename', displayName }))
      .resolves.toMatchObject({ ok: false, error: { code: 'PROVIDER_RESPONSE_FAILED' } })
    vi.mocked(fixture.chat.reselectProjectFolder).mockImplementationOnce(async () => {
      fixture.setRevision(2)
      return uiOk({ canceled: true, folder: null })
    })
    await expect(fixture.handlers.get(reselect)!(ev, { projectId }))
      .resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    const logged = JSON.stringify(fixture.runtimeLog.log.mock.calls)
    expect(logged).not.toContain(projectId)
    expect(logged).not.toContain(displayName)
    expect(fixture.runtimeLog.exception).not.toHaveBeenCalled()
    fixture.dispose()
  })

  it('keeps project access and tool column changes private and discards results after account switches', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const projectId = 'd'.repeat(64)
    for (const channel of [
      'xingmang-ui:chat.openProjectFolder', 'xingmang-ui:chat.createConversation', 'xingmang-ui:chat.getProjectFolderStatus',
      'xingmang-ui:chat.getToolColumnPreferences', 'xingmang-ui:chat.updateToolColumnPreferences',
    ] as const) expect(uiBridgeChannelPolicies[channel]).toEqual({ account: 'scoped', log: 'secret' })
    vi.mocked(fixture.chat.openProjectFolder).mockRejectedValueOnce(new Error(projectId))
    await expect(fixture.handlers.get('xingmang-ui:chat.openProjectFolder')!(ev, { projectId }))
      .resolves.toMatchObject({ ok: false, error: { code: 'PROVIDER_RESPONSE_FAILED' } })
    vi.mocked(fixture.chat.getProjectFolderStatus).mockImplementationOnce(async () => {
      fixture.setRevision(2)
      return uiOk({ available: true })
    })
    await expect(fixture.handlers.get('xingmang-ui:chat.getProjectFolderStatus')!(ev, { projectId }))
      .resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    vi.mocked(fixture.chat.updateToolColumnPreferences).mockImplementationOnce(async () => {
      fixture.setRevision(3)
      return uiOk({ collapsed: true, order: 'time' as const })
    })
    await expect(fixture.handlers.get('xingmang-ui:chat.updateToolColumnPreferences')!(ev, { providerId: 'dsh', order: 'time' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(JSON.stringify(fixture.runtimeLog.log.mock.calls)).not.toContain(projectId)
    expect(fixture.runtimeLog.exception).not.toHaveBeenCalled()
    fixture.dispose()
  })

  it('rejects extra object fields, oversized strings, out-of-range numbers, and unknown IDs/enums', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const run = (channel: keyof typeof VALID_SAMPLE_ARGS, ...args: unknown[]) => (
      Promise.resolve().then(() => fixture.handlers.get(channel)!(ev, ...args))
    )

    await expect(run('xingmang-ui:account.login', { identifier: 'u', loginPassword: 'p', admin: true }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:account.login', { identifier: 'u', loginPassword: 'x'.repeat(4097) }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:account.switchSavedAccount', { savedAccountId: '../etc/passwd' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:billing.topup.quoteTopupAmount', { amount: 0 }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:billing.topup.quoteTopupAmount', { amount: 12.5 }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:billing.topup.listTopupOrders', { pageSize: 101 }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:billing.subscription.updateBillingPreference', { preference: 'free-mode' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:billing.subscription.createSubscriptionPayment', { planId: 1, provider: 'stripe', paymentMethod: 'alipay' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:chat.setDefaultProvider', { providerId: 'bad provider!' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:chat.updateDefaults', { providerId: 'claude', permissionMode: 'root' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:chat.updateDefaults', { providerId: 'claude', interactionMode: 'god' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:chat.createConversation', { providerId: 'claude', billingSourceKind: 'stolen' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:chat.selectAttachments', { allowedKinds: ['executable'] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:chat.sendMessage', { conversationId: 'conv-1', clientRequestId: 'send-1', text: 'a'.repeat(200_001) }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:chat.respondInteractiveRequest', {
      kind: 'permission',
      conversationId: 'conv-1',
      requestId: 'req-1',
      decision: 'allow-forever',
    })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:window.setThemeChoice', { choice: 'system' }))
      .resolves.toMatchObject({ ok: false })
    await expect(run('xingmang-ui:window.openLink', { target: 'https://evil.example' }))
      .resolves.toMatchObject({ ok: false })
    await expect(run('xingmang-ui:window.openLink', { target: 'support', url: 'https://evil.example' }))
      .resolves.toMatchObject({ ok: false })
    await expect(run('xingmang-ui:window.reportReady', { busy: false, work: ['unknown-work'] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })
    await expect(run('xingmang-ui:window.reportReady', { busy: false, work: [], extra: 1 }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false } })

    fixture.dispose()
  })

  it('requires a well-formed clientRequestId on every send and passes it through', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const send = fixture.handlers.get(uiBridgeInvokeChannels.chatSendMessage)!
    for (const clientRequestId of [undefined, '', 'a b', '../x', 'a'.repeat(65), 7]) {
      await expect(Promise.resolve().then(() => send(ev, { conversationId: 'conv-1', text: 'hi', clientRequestId })))
        .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    expect(fixture.chat.sendMessage).not.toHaveBeenCalled()
    await send(ev, { conversationId: 'conv-1', text: 'hi', clientRequestId: 'send-1' })
    expect(fixture.chat.sendMessage).toHaveBeenCalledExactlyOnceWith({ conversationId: 'conv-1', text: 'hi', clientRequestId: 'send-1' })
    fixture.dispose()
  })

  it('passes the conversation and folder ids together and refuses malformed targets or paths', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const open = fixture.handlers.get(uiBridgeInvokeChannels.chatOpenProjectFolder)!
    const ref = { folderId: 'folder-1', conversationId: 'conv-1' }
    for (const bad of [null, '', 1, '../other', 'a'.repeat(129)]) {
      expect(await open(ev, { ...ref, conversationId: bad })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(await open(ev, { ...ref, path: '/tmp' })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(fixture.chat.openProjectFolder).not.toHaveBeenCalled()
    expect(await open(ev, ref)).toEqual(uiOk({ ok: true }))
    expect(fixture.chat.openProjectFolder).toHaveBeenCalledExactlyOnceWith(ref)
    fixture.dispose()
  })

  it('accepts plan answers and numbered file-change references but no file paths', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const run = (channel: keyof typeof VALID_SAMPLE_ARGS, arg: unknown) => (
      Promise.resolve().then(() => fixture.handlers.get(channel)!(ev, arg))
    )
    const invalid = { ok: false, error: { code: 'INVALID_INPUT' } }
    await expect(run('xingmang-ui:chat.respondInteractiveRequest', { kind: 'plan', conversationId: 'conv-1', requestId: 'req-1', decision: 'allow-always' }))
      .resolves.toMatchObject(invalid)
    for (const channel of ['xingmang-ui:chat.getFileChangeDiff', 'xingmang-ui:chat.openFileChangeInSystemApp', 'xingmang-ui:chat.revealFileChangeInFolder'] as const) {
      await expect(run(channel, { conversationId: 'conv-1', changeId: '../../etc/passwd' })).resolves.toMatchObject(invalid)
      await expect(run(channel, { conversationId: 'conv-1', changeId: 'change-1', path: '/etc/passwd' })).resolves.toMatchObject(invalid)
      await expect(run(channel, { conversationId: 'conv-1', changeId: 'change-1' })).resolves.toEqual(uiOk({ ok: true }))
    }
    fixture.dispose()
  })

  it('only passes bounded folder handoffs between distinct conversations', async () => {
    const fixture = createBridgeFixture()
    const run = (input: unknown) => Promise.resolve().then(() => fixture.handlers.get('xingmang-ui:chat.saveDraft')!(fixture.trustedEvent(), input))
    const draft = { owner: { siteId: 'xm', userId: 314 }, conversationId: 'conv-1', text: '第一句\n第二句' }
    const leaving = { to: 'conv-2', text: '第二句', extras: [{ kind: 'skill', name: '制表' }] }
    for (const folderMove of [leaving, { from: 'conv-2' }]) {
      await expect(run({ ...draft, folderMove })).resolves.toMatchObject({ ok: true })
      expect(fixture.chat.saveDraft).toHaveBeenLastCalledWith({ ...draft, folderMove })
    }
    for (const change of [
      { conversationId: null }, { unconfirmedText: '发送中' },
      ...[null, {}, { from: 'conv-1' }, { from: 'conv-2', text: '' }, { from: '../bad' }, { ...leaving, to: 'conv-1' },
        { ...leaving, text: '字'.repeat(200_001) }, { ...leaving, extras: [{}] }, { ...leaving, path: '/bad' },
      ].map(folderMove => ({ folderMove })),
    ]) await expect(run({ ...draft, folderMove: leaving, ...change })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(fixture.chat.saveDraft).toHaveBeenCalledTimes(2)
    fixture.dispose()
  })

  it('takes one live folder identifier only with one home folder label and never accepts a stored directory reference', async () => {
    const fixture = createBridgeFixture()
    const run = (input: unknown) => Promise.resolve().then(() => fixture.handlers.get('xingmang-ui:chat.saveDraft')!(fixture.trustedEvent(), input))
    const folder = { kind: 'folder', name: '周报' }
    const draft = { owner: { siteId: 'xm', userId: 314 }, conversationId: null, text: '整理', extras: [folder], homeFolderId: 'grant-1' }
    await expect(run(draft)).resolves.toMatchObject({ ok: true })
    expect(fixture.chat.saveDraft).toHaveBeenCalledExactlyOnceWith(draft)
    for (const change of [
      { conversationId: 'conv-1' }, { extras: [] }, { extras: [folder, folder] }, { extras: [{ kind: 'skill', name: '周报' }] },
      { homeDirectoryId: 'a'.repeat(64) }, { homeFolderId: '/folder' }, { homeFolderId: 'x'.repeat(129) },
    ]) await expect(run({ ...draft, ...change })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(fixture.chat.saveDraft).toHaveBeenCalledOnce()
    fixture.dispose()
  })

  it('allows one bounded extra part only on a merged home draft', async () => {
    const fixture = createBridgeFixture()
    const run = (input: unknown) => Promise.resolve().then(() => fixture.handlers.get('xingmang-ui:chat.saveDraft')!(fixture.trustedEvent(), input))
    const draft = { owner: { siteId: 'xm', userId: 314 }, conversationId: null, text: '原'.repeat(200_000), homeOverflow: '新'.repeat(200_000) }
    await expect(run(draft)).resolves.toMatchObject({ ok: true })
    expect(fixture.chat.saveDraft).toHaveBeenCalledExactlyOnceWith(draft)
    for (const change of [
      { conversationId: 'conv-1' }, { text: '' }, { homeOverflow: 1 }, { homeOverflow: ' ' },
      { text: '短', homeOverflow: '稿' }, { unconfirmedExtras: [] }, { unconfirmedRepeats: 1 },
      { text: draft.text + '字' }, { homeOverflow: draft.homeOverflow + '字' }, { unconfirmedText: '发送中' },
    ]) await expect(run({ ...draft, ...change })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(fixture.chat.saveDraft).toHaveBeenCalledOnce()
    fixture.dispose()
  })

  it('only passes bounded continuation choices on a conversation draft', async () => {
    const fixture = createBridgeFixture()
    const run = (input: unknown) => Promise.resolve().then(() => fixture.handlers.get('xingmang-ui:chat.saveDraft')!(fixture.trustedEvent(), input))
    const continuation = { modelId: null, reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'plan', fastMode: false }
    const draft = { owner: { siteId: 'xm', userId: 314 }, conversationId: 'conv-1', text: '下一句', continuation }
    await expect(run(draft)).resolves.toMatchObject({ ok: true })
    expect(fixture.chat.saveDraft).toHaveBeenLastCalledWith(draft)
    const retry = { ...draft, continuation: { ...continuation, modelId: 'codex-large', retryText: '  原文', retryExtras: [{ kind: 'attachment', name: '表' }] } }
    await expect(run(retry)).resolves.toMatchObject({ ok: true })
    expect(fixture.chat.saveDraft).toHaveBeenLastCalledWith(retry)
    for (const invalid of [
      { ...draft, conversationId: null }, { ...draft, continuation: {} },
      ...[{ modelId: '..' }, { permissionMode: 'unknown' }, { fastMode: 1 }, { file: 'x' }, { interactionMode: true },
        { retryText: '长'.repeat(200_001) }, { retryExtras: [] }, { retryText: 'x', retryExtras: [{ kind: 'path', name: 'a' }] },
      ].map(change => ({ ...draft, continuation: { ...continuation, ...change } })),
    ]) await expect(run(invalid)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(fixture.chat.saveDraft).toHaveBeenCalledTimes(2)
    fixture.dispose()
  })

  it('keeps the choices of a nonempty fork draft separate from a pending send or retry', async () => {
    const fixture = createBridgeFixture()
    const run = (input: unknown) => Promise.resolve().then(() => fixture.handlers.get('xingmang-ui:chat.saveDraft')!(fixture.trustedEvent(), input))
    const choice = { modelId: null, reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'plan', fastMode: false }
    const draft = { owner: { siteId: 'xm', userId: 314 }, conversationId: 'conv-1', text: '  编辑中\n', forkDraftChoice: choice }
    const continuation = { ...choice, modelId: 'codex-large', fastMode: true }
    for (const valid of [draft, { ...draft, continuation, unconfirmedText: '待确认' }, { ...draft, continuation: { ...continuation, retryText: '被挡下' } }]) {
      await expect(run(valid)).resolves.toMatchObject({ ok: true })
      expect(fixture.chat.saveDraft).toHaveBeenLastCalledWith(valid)
    }
    for (const change of [
      { conversationId: null }, { text: ' \n' }, { forkDraftChoice: null }, { forkDraftChoice: {} },
      ...[{ modelId: '..' }, { reasoningEffort: 1 }, { permissionMode: 'unsafe' }, { interactionMode: true }, { fastMode: 1 },
        { retryText: '不能夹带' }, { retryExtras: [] }, { retryText: undefined }, { path: 'x' },
      ].map(invalid => ({ forkDraftChoice: { ...choice, ...invalid } })),
    ]) await expect(run({ ...draft, ...change })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(fixture.chat.saveDraft).toHaveBeenCalledTimes(3)
    fixture.dispose()
  })

  it('allows bounded held questions on conversation drafts and validates every nested field', async () => {
    const fixture = createBridgeFixture()
    const run = (input: unknown) => Promise.resolve().then(() => fixture.handlers.get('xingmang-ui:chat.saveDraft')!(fixture.trustedEvent(), input))
    const continuation = { modelId: null, reasoningEffort: 'high', permissionMode: 'auto', interactionMode: 'plan', fastMode: false }
    const first = { ...continuation, retryText: '  第一条\n', retryExtras: [{ kind: 'skill', name: '周报' }] }
    const unknown = { ...first, unconfirmed: true }
    const second = { ...continuation, modelId: 'codex-large', retryText: '第二条', dismissed: true }
    const draft = { owner: { siteId: 'xm', userId: 314 }, conversationId: 'conv-1', text: '', heldQuestions: [first, second] }
    for (const valid of [draft, { ...draft, continuation, unconfirmedText: '等待确认' }, { ...draft, continuation: first, heldQuestions: Array(200).fill(second) },
      { ...draft, heldQuestions: [unknown, second] }]) {
      await expect(run(valid)).resolves.toMatchObject({ ok: true })
      expect(fixture.chat.saveDraft).toHaveBeenLastCalledWith(valid)
    }
    for (const change of [
      { conversationId: null }, { continuation: second }, { continuation: unknown }, { heldQuestions: {} }, { heldQuestions: new Array(1) }, { heldQuestions: Array(201).fill(first) },
      { heldQuestions: [{ ...unknown, unconfirmed: 'true' }] }, { heldQuestions: [{ ...unknown, dismissed: true }] },
      { heldQuestions: Array(15).fill({ ...second, retryText: '长'.repeat(200_000) }) },
      ...[{ retryText: undefined }, { retryText: ' ' }, { retryText: '长'.repeat(200_001) }, { dismissed: 'true' }, { path: 'x' }, { fastMode: 1 },
        { retryExtras: [{ kind: 'skill', name: '周报', path: 'x' }] }, { retryExtras: new Array(1) }, { retryExtras: Array(65).fill(first.retryExtras[0]) },
      ].map(invalid => ({ heldQuestions: [first, { ...second, ...invalid }] })),
    ]) await expect(run({ ...draft, ...change })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(fixture.chat.saveDraft).toHaveBeenCalledTimes(4)
    fixture.dispose()
  })

  it('takes unsent words exactly as they were written and nothing that is not one of the fields', async () => {
    const fixture = createBridgeFixture()
    const good = { owner: { siteId: 'xm', userId: 314 }, conversationId: null, text: '  第一行\n\t第二行  ' }
    const run = (input: unknown) => Promise.resolve().then(() => fixture.handlers.get('xingmang-ui:chat.saveDraft')!(fixture.trustedEvent(), input))
    await expect(run(good)).resolves.toMatchObject({ ok: true })
    expect(fixture.chat.saveDraft).toHaveBeenLastCalledWith(good)
    const extras = [{ kind: 'skill', name: '周报整理' }, { kind: 'folder', name: '网店' }]
    const full = { ...good, conversationId: 'conv-1', extras, unconfirmedText: '说不准的一句', unconfirmedExtras: extras, unconfirmedRepeats: 2 }
    await expect(run(full)).resolves.toMatchObject({ ok: true })
    expect(fixture.chat.saveDraft).toHaveBeenLastCalledWith(full)
    for (const wrong of [
      { ...good, owner: { siteId: 'elsewhere', userId: 314 } }, { ...good, owner: { siteId: 'xm', userId: 0 } }, { ...good, owner: { ...good.owner, folder: 'C:' } },
      { ...good, conversationId: '../index' }, { owner: good.owner, text: '字' }, { ...good, text: null }, { ...good, text: '长'.repeat(200_001) }, { ...good, file: 'x' },
      { ...good, extras: {} }, { ...good, extras: [{ kind: 'path', name: 'a' }] }, { ...good, extras: [{ kind: 'skill', name: 'a', path: 'C:' }] }, { ...good, unconfirmedExtras: [{ kind: 'skill', name: 7 }] },
      { ...good, unconfirmedRepeats: -1 }, { ...good, unconfirmedRepeats: Number.NaN },
    ]) await expect(run(wrong)).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(fixture.chat.saveDraft).toHaveBeenCalledTimes(2)
    fixture.dispose()
  })

  it('never leaks secret inputs, codes, or error text on secret channels', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()
    const secrets = [
      'SECRET_PASS_111',
      '2FA_SECRET_222',
      'REAUTH_SECRET_333',
      'REMEMBERED_SECRET_000',
      'REGISTER_SECRET_444',
      'RESET_TOKEN_SECRET_555',
      'CHANGE_OLD_666',
      'CHANGE_NEW_777',
      'REDEEM_SECRET_888',
      'CHAT_SECRET_PROMPT_999',
      'CHAT_SECRET_QUERY_123',
      'CHAT_SECRET_ID_456',
      'UNSENT_SECRET_121',
      'UNSENT_SECRET_232',
    ]

    vi.mocked(fixture.account.login).mockRejectedValueOnce(new Error('bad password SECRET_PASS_111'))
    vi.mocked(fixture.account.getRememberedLogin).mockRejectedValueOnce(new Error('decrypt failed REMEMBERED_SECRET_000'))
    vi.mocked(fixture.billing.topup.redeemTopupCode).mockRejectedValueOnce(new Error('invalid code REDEEM_SECRET_888'))
    vi.mocked(fixture.chat.sendMessage).mockResolvedValueOnce(uiOk({
      accepted: true,
      conversationId: 'conv-1',
      turnId: 't1',
      userMessageId: 'm1',
    }))
    vi.mocked(fixture.chat.saveDraft).mockRejectedValueOnce(new Error('could not write UNSENT_SECRET_121'))
    vi.mocked(fixture.chat.getConversationStatus).mockRejectedValueOnce(new Error('failed CHAT_SECRET_QUERY_123'))
    vi.mocked(fixture.chat.markConversationRead).mockRejectedValueOnce(new Error('failed CHAT_SECRET_ID_456'))
    vi.mocked(fixture.chat.listDrafts).mockResolvedValueOnce(uiOk({ owner: { siteId: 'xm', userId: 314 }, maxTextLength: 9, drafts: [{ conversationId: null, text: 'UNSENT_SECRET_232' }] }))

    await expect(fixture.handlers.get('xingmang-ui:account.login')!(ev, { identifier: 'u', loginPassword: 'SECRET_PASS_111' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: false } })
    await expect(fixture.handlers.get('xingmang-ui:account.getRememberedLogin')!(ev))
      .resolves.toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: false } })
    await fixture.handlers.get('xingmang-ui:account.submitTwoFactorCode')!(ev, { twoFactorCode: '2FA_SECRET_222' })
    await fixture.handlers.get('xingmang-ui:account.reauthenticate')!(ev, { loginPassword: 'REAUTH_SECRET_333' })
    await fixture.handlers.get('xingmang-ui:account.register')!(ev, { username: 'u', email: 'u@example.test', registerPassword: 'REGISTER_SECRET_444' })
    await fixture.handlers.get('xingmang-ui:account.resetPassword')!(ev, { email: 'u@example.test', resetInput: 'RESET_TOKEN_SECRET_555', newLoginPassword: 'CHANGE_NEW_777' })
    await fixture.handlers.get('xingmang-ui:account.changePassword')!(ev, { currentPassword: 'CHANGE_OLD_666', newPassword: 'CHANGE_NEW_777' })
    await expect(fixture.handlers.get('xingmang-ui:billing.topup.redeemTopupCode')!(ev, { code: 'REDEEM_SECRET_888' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: false } })
    await fixture.handlers.get('xingmang-ui:chat.sendMessage')!(ev, { conversationId: 'conv-1', clientRequestId: 'send-1', text: 'CHAT_SECRET_PROMPT_999' })
    const unsent = { owner: { siteId: 'xm', userId: 314 }, conversationId: null, text: 'UNSENT_SECRET_121', unconfirmedText: 'UNSENT_SECRET_232' }
    await expect(fixture.handlers.get('xingmang-ui:chat.saveDraft')!(ev, unsent)).resolves.toMatchObject({ ok: false, error: { code: 'PROVIDER_RESPONSE_FAILED' } })
    await fixture.handlers.get('xingmang-ui:chat.saveDraft')!(ev, unsent)
    await fixture.handlers.get('xingmang-ui:chat.listDrafts')!(ev)
    await fixture.handlers.get('xingmang-ui:chat.getConversationStatus')!(ev, { query: 'CHAT_SECRET_QUERY_123' })
    await fixture.handlers.get('xingmang-ui:chat.markConversationRead')!(ev, { conversationId: 'CHAT_SECRET_ID_456', answeredAt: null, readSessionId: 'login-1' })

    const logged = JSON.stringify(fixture.runtimeLog.log.mock.calls)
    for (const secret of secrets) {
      expect(logged).not.toContain(secret)
    }
    fixture.dispose()
  })

  it('logs ok:false responses across normal, quiet-success, and secret policies without leaking inputs or customer messages', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()

    vi.mocked(fixture.billing.topup.quoteTopupAmount).mockResolvedValueOnce(
      uiErr('INVALID_INPUT', 'SECRET_MSG_NORMAL_111') as never,
    )
    vi.mocked(fixture.billing.getBalance).mockResolvedValueOnce(
      uiErr('NETWORK_ERROR', 'SECRET_MSG_QUIET_222', { retryable: true, actionHint: 'retry' }) as never,
    )
    vi.mocked(fixture.account.login).mockResolvedValueOnce(
      uiErr('INVALID_CREDENTIALS', 'SECRET_MSG_SECRET_333') as never,
    )

    await fixture.handlers.get(uiBridgeInvokeChannels.billingTopupQuoteTopupAmount)!(ev, { amount: 50 })
    await fixture.handlers.get(uiBridgeInvokeChannels.billingGetBalance)!(ev)
    await fixture.handlers.get(uiBridgeInvokeChannels.accountLogin)!(ev, {
      identifier: 'INPUT_SECRET_USER_999',
      loginPassword: 'INPUT_SECRET_PASS_888',
    })

    const calls = fixture.runtimeLog.log.mock.calls
    for (const [channel, errorCode] of [
      [uiBridgeInvokeChannels.billingTopupQuoteTopupAmount, 'INVALID_INPUT'],
      [uiBridgeInvokeChannels.billingGetBalance, 'NETWORK_ERROR'],
      [uiBridgeInvokeChannels.accountLogin, 'INVALID_CREDENTIALS'],
    ]) {
      expect(calls).toContainEqual([
        'warn',
        'ipc',
        channel,
        '1.0 通道返回失败结果',
        expect.objectContaining({ errorCode, durationMs: expect.any(Number) }),
      ])
    }
    const serialized = JSON.stringify(calls)
    expect(serialized).not.toContain('SECRET_MSG_NORMAL_111')
    expect(serialized).not.toContain('SECRET_MSG_QUIET_222')
    expect(serialized).not.toContain('SECRET_MSG_SECRET_333')
    expect(serialized).not.toContain('INPUT_SECRET_USER_999')
    expect(serialized).not.toContain('INPUT_SECRET_PASS_888')
    fixture.dispose()
  })

  it('returns structured UiResult instead of throwing for validation, busy/mid-flight account switches, and unexpected failures across all 4 domains', async () => {
    let busy = false
    const fixture = createBridgeFixture({ busy: () => busy })
    const ev = fixture.trustedEvent()

    // 1. 校验失败返回 INVALID_INPUT / UNAVAILABLE，不抛错
    const invoke = (channel: keyof typeof VALID_SAMPLE_ARGS, ...args: unknown[]) => (
      Promise.resolve().then(() => fixture.handlers.get(channel)!(ev, ...args))
    )
    await expect(invoke(uiBridgeInvokeChannels.accountGetProfile, { extra: true }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false, actionHint: 'none' } })
    await expect(invoke(uiBridgeInvokeChannels.billingSubscriptionPurchaseWithBalance, { planId: 0 }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false, actionHint: 'none' } })
    await expect(invoke(uiBridgeInvokeChannels.chatSendMessage, { conversationId: 'conv-1', clientRequestId: 'send-1', text: '' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false, actionHint: 'none' } })
    await expect(invoke(uiBridgeInvokeChannels.windowGetState, { extra: true }))
      .resolves.toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', retryable: false, actionHint: 'none' } })
    await expect(invoke(uiBridgeInvokeChannels.windowReportReady, { busy: false, work: ['bad'] }))
      .resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', retryable: false, actionHint: 'none' } })

    // 2. 正在换账号（BUSY）与做到一半换账号（用购买订阅测试）统一返回 ACCOUNT_SWITCHED 且禁止出现「请重试」
    busy = true
    for (const [channel, args] of [
      [uiBridgeInvokeChannels.accountGetProfile, []],
      [uiBridgeInvokeChannels.billingSubscriptionPurchaseWithBalance, [{ planId: 9 }]],
      [uiBridgeInvokeChannels.chatSendMessage, [{ conversationId: 'conv-1', clientRequestId: 'send-1', text: 'hello' }]],
    ] as const) {
      const result = await fixture.handlers.get(channel)!(ev, ...args) as { ok: boolean; error: { code: string; customerMessage: string; retryable: boolean } }
      expect(result).toEqual({
        ok: false,
        error: {
          code: 'ACCOUNT_SWITCHED',
          customerMessage: '账号已变化，请在原账号中核对操作结果。',
          retryable: false,
          actionHint: 'none',
        },
      })
      expect(result.error.customerMessage).not.toContain('请重试')
    }
    busy = false

    vi.mocked(fixture.account.getProfile).mockRejectedValueOnce(new RealmAccountError('BUSY'))
    vi.mocked(fixture.billing.subscription.purchaseWithBalance).mockImplementationOnce(async () => {
      fixture.setRevision(2)
      return uiOk({ ok: true } as never)
    })
    vi.mocked(fixture.chat.sendMessage).mockImplementationOnce(async () => {
      fixture.setRevision(3)
      return uiOk({ accepted: true } as never)
    })

    for (const [channel, args] of [
      [uiBridgeInvokeChannels.accountGetProfile, []],
      [uiBridgeInvokeChannels.billingSubscriptionPurchaseWithBalance, [{ planId: 9 }]],
      [uiBridgeInvokeChannels.chatSendMessage, [{ conversationId: 'conv-1', clientRequestId: 'send-1', text: 'hello' }]],
    ] as const) {
      const result = await fixture.handlers.get(channel)!(ev, ...args) as { ok: boolean; error: { code: string; customerMessage: string; retryable: boolean } }
      expect(result).toEqual({
        ok: false,
        error: {
          code: 'ACCOUNT_SWITCHED',
          customerMessage: '账号已变化，请在原账号中核对操作结果。',
          retryable: false,
          actionHint: 'none',
        },
      })
      expect(result.error.customerMessage).not.toContain('请重试')
    }

    // 3. 其余意外按各域已有错误码兜底，不抛错且不含「请重试」
    vi.mocked(fixture.account.getProfile).mockRejectedValueOnce(new Error('INTERNAL_ACCOUNT_RAW'))
    vi.mocked(fixture.billing.subscription.purchaseWithBalance).mockRejectedValueOnce(new Error('INTERNAL_BILLING_RAW'))
    vi.mocked(fixture.chat.sendMessage).mockRejectedValueOnce(new Error('INTERNAL_CHAT_RAW'))
    vi.mocked(fixture.windowService.getState).mockRejectedValueOnce(new Error('INTERNAL_WINDOW_RAW'))

    const accUnexpected = await fixture.handlers.get(uiBridgeInvokeChannels.accountGetProfile)!(ev) as { ok: boolean; error: { code: string; customerMessage: string } }
    const billUnexpected = await fixture.handlers.get(uiBridgeInvokeChannels.billingSubscriptionPurchaseWithBalance)!(ev, { planId: 9 }) as { ok: boolean; error: { code: string; customerMessage: string } }
    const chatUnexpected = await fixture.handlers.get(uiBridgeInvokeChannels.chatSendMessage)!(ev, { conversationId: 'conv-1', clientRequestId: 'send-1', text: 'hello' }) as { ok: boolean; error: { code: string; customerMessage: string } }
    const winUnexpected = await fixture.handlers.get(uiBridgeInvokeChannels.windowGetState)!(ev) as { ok: boolean; error: { code: string; customerMessage: string } }

    expect(accUnexpected).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: false } })
    expect(billUnexpected).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: false } })
    expect(chatUnexpected).toMatchObject({ ok: false, error: { code: 'PROVIDER_RESPONSE_FAILED', retryable: false } })
    expect(winUnexpected).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', retryable: false } })
    const logDump = JSON.stringify(fixture.runtimeLog.log.mock.calls)
    // 普通通道把原因记下来（2691-9），排查才有东西看；带正文、密码的通道只记错误码。
    expect(logDump).toContain('INTERNAL_ACCOUNT_RAW')
    expect(logDump).toContain('INTERNAL_BILLING_RAW')
    expect(logDump).toContain('INTERNAL_WINDOW_RAW')
    expect(logDump).not.toContain('INTERNAL_CHAT_RAW')
    fixture.dispose()
  })

  it('allows double dots in attachment and project display names, accepts bracketed model ids like claude-opus-5[1m], and rejects preview-only fields', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()

    // 附件名与项目显示名允许连续两点，仍拒控制字符
    await expect(fixture.handlers.get(uiBridgeInvokeChannels.chatSelectAttachments)!(ev, {
      source: 'dialog',
      items: [{ name: '合同..docx', kind: 'file', sizeBytes: 1024 }],
    })).resolves.toEqual(uiOk({ ok: true }))
    await expect(fixture.handlers.get(uiBridgeInvokeChannels.chatSendMessage)!(ev, {
      conversationId: 'conv-1',
      clientRequestId: 'send-1',
      text: 'hi',
      modelId: 'claude-opus-5[1m]',
      attachments: [{ attachmentId: 'att-1', name: '合同..docx', kind: 'file', sizeBytes: 1024 }],
    })).resolves.toEqual(uiOk({ ok: true }))
    await expect(fixture.handlers.get(uiBridgeInvokeChannels.chatCreateConversation)!(ev, {
      providerId: 'claude',
      modelId: 'claude-opus-5[1m]',
      projectLabel: '星芒..项目',
    })).resolves.toEqual(uiOk({ ok: true }))
    await expect(fixture.handlers.get(uiBridgeInvokeChannels.chatUpdateDefaults)!(ev, {
      providerId: 'claude',
      modelId: 'claude-opus-5[1m]',
    })).resolves.toEqual(uiOk({ ok: true }))

    await expect(fixture.handlers.get(uiBridgeInvokeChannels.chatSelectAttachments)!(ev, {
      source: 'dialog',
      items: [{ name: '合同\u0007.docx', kind: 'file', sizeBytes: 1024 }],
    })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    await expect(fixture.handlers.get(uiBridgeInvokeChannels.chatCreateConversation)!(ev, {
      providerId: 'claude',
      projectLabel: '星芒\n项目',
    })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })

    // 示例专用字段 simulateCancel / simulatedDisplayName 正式通道不收
    await expect(fixture.handlers.get(uiBridgeInvokeChannels.chatSelectAttachments)!(ev, {
      source: 'dialog',
      simulateCancel: true,
    })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    await expect(fixture.handlers.get(uiBridgeInvokeChannels.chatSelectProjectFolder)!(ev, {
      simulatedDisplayName: 'my-folder',
      simulateCancel: true,
    })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })

    fixture.dispose()
  })

  it('enforces account scoping by discarding stale scoped results and drops stale sessionRevision domain events', async () => {
    const fixture = createBridgeFixture()
    const ev = fixture.trustedEvent()

    vi.mocked(fixture.billing.getBalance).mockImplementationOnce(async () => {
      fixture.setRevision(2)
      return uiOk({
        siteId: 'xm',
        quota: 0,
        usedQuota: 0,
        quotaPerUnit: 500_000,
        quotaDisplayType: 'USD',
        usdExchangeRate: 1,
        displayAmount: 0,
      })
    })
    await expect(fixture.handlers.get('xingmang-ui:billing.getBalance')!(ev))
      .resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED', retryable: false } })

    vi.mocked(fixture.account.changePassword).mockImplementationOnce(async () => {
      fixture.setRevision(3)
      return uiOk({ changed: true as const, requiresRelogin: true, sessionRevision: 3, customerMessage: 'ok' })
    })
    await expect(fixture.handlers.get('xingmang-ui:account.changePassword')!(ev, { newPassword: 'new-password-1' }))
      .resolves.toMatchObject({ ok: true })

    // 事件转发只发向主窗口 mainFrame，并丢弃低于当前 sessionRevision=3 的迟到事件，保留 account-scope-reset
    for (const listener of fixture.listeners.billing) {
      listener({ type: 'balance-changed', sessionRevision: 2, balance: { displayAmount: 99 } })
      listener({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
      listener({ type: 'balance-changed', sessionRevision: 3, balance: { displayAmount: 12 } })
    }
    expect(vi.mocked(fixture.mainFrame.send).mock.calls).toEqual([
      [uiBridgeEventChannels.billingEvent, { type: 'account-scope-reset', sessionRevision: 2, lease: null }],
      [uiBridgeEventChannels.billingEvent, { type: 'balance-changed', sessionRevision: 3, balance: { displayAmount: 12 } }],
    ])

    fixture.dispose()
  })
})
