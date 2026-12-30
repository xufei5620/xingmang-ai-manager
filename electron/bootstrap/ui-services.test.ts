import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { App, BrowserWindow, IpcMain, NativeTheme } from 'electron'
import { createAccountWorkGate } from '../account-work-gate'
import type { BillingAdapterOptions } from '../adapters/billing'
import type { HostedChats } from '../native-chat/internal/types'
import { account as chatOwner, cleanUpServices, fixture as createChatFixture } from '../native-chat/service.test-support'
import { mapErrorToNativeChatError, NativeChatAdapterError } from '../native-chat/types'
import type { PaymentWindowTerminalEvent } from '../payment-window'
import * as safeData from '../safe-local-data'
import { attachAppearanceChangeListener } from '../platform/appearance-change-bridge'
import { installPlatformSystemApi } from '../platform/install-system-api'
import { uiBridgeEventChannels, uiBridgeInvokeChannels, type ChatBridgeService, type UiWindowEvent } from '../ui-bridge/contract'
import type { AccountDomainService } from '../ui-bridge/core/account-contract'
import type { FirstRunDomainService } from '../ui-bridge/core/first-run-contract'
import { exampleDomain } from '../ui-bridge/domains/example.test-support'
import { firstRunDomain } from '../ui-bridge/domains/first-run'
import { registerUiBridgeHandlers } from '../ui-bridge/register'
import { readUiTrialPreferenceSync, writeUiTrialPreference } from '../ui-trial-preference'
import { createWindowLifecycle, type WindowLifecycle } from '../window-lifecycle'
import { parseWiringFile, startupCallback } from './main-source.test-support'
import { createChatReadStore } from './chat-read-store'
import { createUiChatHost } from './ui-chat'
import { createRegisteredFirstRunRuntime } from './ui-domains/first-run'
import { createUiDomainsHost } from './ui-domains/host'
import type { UiDomainEnvironment, UiDomainRuntime } from './ui-domains/types'
import {
  createUnsupportedAccountService,
  createUnsupportedChatService,
  createUiServicesHost,
  resolveUiShellSelection,
  type UiBillingClient,
  type UiServicesHostOptions,
  type UiWindowTarget,
} from './ui-services'

const createdDirs: string[] = []

async function makeTempUserDataDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-ui-services-'))
  createdDirs.push(dir)
  return dir
}

afterEach(async () => {
  await cleanUpServices()
  await Promise.all(createdDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

class FakeWindow extends EventEmitter {
  destroyed = false
  visible = true
  minimized = false
  maximized = false
  focused = true
  minimizeCount = 0
  closeCount = 0
  webContents = {
    isDestroyed: () => false,
    getURL: () => 'xingmang://app/index.html',
    mainFrame: { url: 'xingmang://app/index.html', detached: false, isDestroyed: () => false, send: vi.fn() },
  }

  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isMinimized() { return this.minimized }
  isMaximized() { return this.maximized }
  isFocused() { return this.focused }
  minimize() {
    this.minimizeCount += 1
    this.minimized = true
    this.focused = false
    this.emit('minimize')
  }
  maximize() {
    this.maximized = true
    this.emit('maximize')
  }
  unmaximize() {
    this.maximized = false
    this.emit('unmaximize')
  }
  close() {
    this.closeCount += 1
    this.emit('closed')
  }
}

function createFakeAccountClient(): UiBillingClient {
  return {
    capabilities: {
      supportsBilling: true,
      supportsSubscriptions: true,
      supportsSubscriptionPreference: true,
      supportsSubscriptionPayment: true,
      supportsSubscriptionBalancePurchase: true,
    },
    getActiveSiteId: () => 'solov',
    getSessionRevision: () => 1,
    getSessionState: () => ({ authenticated: false, account: null, restoring: null }),
    getBalance: vi.fn(),
    getTopupInfo: vi.fn(),
    quoteTopupAmount: vi.fn(),
    createTopupPayment: vi.fn(),
    listTopupOrders: vi.fn(),
    getUsage: vi.fn(),
    getDashboard: vi.fn(),
    listKeys: vi.fn(),
    redeemTopupCode: vi.fn(),
    transferAffiliateQuota: vi.fn(),
    listSubscriptionPlans: vi.fn(),
    getSubscriptionSelf: vi.fn(),
    updateSubscriptionPreference: vi.fn(),
    createSubscriptionPayment: vi.fn(),
    purchaseSubscriptionWithBalance: vi.fn(),
  }
}

function createHostHarness(userDataDirectory: string, activeUi: 'classic' | '1.0', trialSwitchAllowed = true, overrides: Partial<UiServicesHostOptions> = {}) {
  const win = new FakeWindow()
  let released = false
  const registered: string[] = []
  const unregisterSpy = vi.fn()
  const onAccountBalance = vi.fn()
  const onRendererActivity = vi.fn()
  const relaunchApp = vi.fn(async () => true)
  const billingCalls: Array<{ name: string; arg?: unknown }> = []
  let capturedAdapterOptions: BillingAdapterOptions | null = null

  const fakeBillingAdapter = {
    service: {
      getCapabilities: vi.fn(async () => ({ ok: true as const, data: {} as never })),
      getBalance: vi.fn(async () => ({ ok: true as const, data: {} as never })),
      topup: {
        getTopupInfo: vi.fn(),
        quoteTopupAmount: vi.fn(),
        createTopupPayment: vi.fn(),
        closePaymentWindow: vi.fn(),
        listTopupOrders: vi.fn(),
        redeemTopupCode: vi.fn(),
        transferAffiliateQuota: vi.fn(),
        openInvoicePortal: vi.fn(),
      },
      subscription: {
        listPlans: vi.fn(),
        getSelf: vi.fn(),
        updateBillingPreference: vi.fn(),
        createSubscriptionPayment: vi.fn(),
        purchaseWithBalance: vi.fn(),
        closePaymentWindow: vi.fn(),
      },
      subscribe: vi.fn(() => () => {}),
    },
    onPaymentTerminal: vi.fn((event: PaymentWindowTerminalEvent) => billingCalls.push({ name: 'onPaymentTerminal', arg: event })),
    onSessionChanged: vi.fn(() => billingCalls.push({ name: 'onSessionChanged' })),
    suspendPayment: vi.fn(() => billingCalls.push({ name: 'suspendPayment' })),
    resumePayment: vi.fn(() => billingCalls.push({ name: 'resumePayment' })),
    startBalanceRefresh: vi.fn(() => billingCalls.push({ name: 'startBalanceRefresh' })),
    setForeground: vi.fn((fg: boolean) => billingCalls.push({ name: 'setForeground', arg: fg })),
    onOnline: vi.fn(() => billingCalls.push({ name: 'onOnline' })),
    onAccountUsageChanged: vi.fn((ev: { scope: string }) => billingCalls.push({ name: 'onAccountUsageChanged', arg: ev })),
    dispose: vi.fn(() => billingCalls.push({ name: 'dispose' })),
  }

  let readyResolve: () => void = () => {}
  const accountSessionReady = new Promise<void>((resolve) => {
    readyResolve = resolve
  })

  const uiShell = resolveUiShellSelection({
    isPackaged: !trialSwitchAllowed,
    metadata: { xingmangUi: activeUi === '1.0' ? '1.0' : 'classic', xingmangLocalBuild: trialSwitchAllowed },
    env: {},
    userDataDirectory,
    appRootDirectory: 'C:\\app',
    mainDirectory: 'C:\\app\\dist-electron',
  })

  const options: UiServicesHostOptions = {
    uiShell: {
      ...uiShell,
      activeUi,
      trialSwitchAllowed,
      customWindowButtons: activeUi === '1.0',
      trayUiSwitch: trialSwitchAllowed
        ? { targetUi: activeUi === '1.0' ? 'classic' : '1.0', label: activeUi === '1.0' ? '切回经典界面' : '切回 1.0 新界面' }
        : null,
    },
    userDataDirectory,
    urlPolicy: { rendererRoot: 'C:\\app\\dist-panels', packagedBaseUrl: 'xingmang://app/' },
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    mainWindow: () => win as unknown as UiWindowTarget,
    isRendererReleased: () => released,
    readTheme: () => 'light',
    platform: 'win32',
    accountClient: createFakeAccountClient(),
    assertReady: vi.fn(),
    accountWork: createAccountWorkGate({ assertReady: () => {}, revision: () => 1 }),
    accountSessionReady,
    paymentWindow: { open: vi.fn(), openUrl: vi.fn(), close: vi.fn(), isOpen: () => false },
    onAccountBalance,
    onRendererActivity,
    relaunchApp,
    retrySignIn: async () => false,
    billingAdapterFactory: (adapterOptions) => {
      capturedAdapterOptions = adapterOptions
      return fakeBillingAdapter as never
    },
    registerBridge: (bridgeOptions) => {
      registered.push(...Object.values(uiBridgeInvokeChannels))
      void bridgeOptions
      return unregisterSpy
    },
    ...overrides,
  }

  const host = createUiServicesHost(options)
  return {
    win,
    host,
    registered,
    unregisterSpy,
    onAccountBalance,
    onRendererActivity,
    relaunchApp,
    billingCalls,
    fakeBillingAdapter,
    getCapturedAdapterOptions: () => capturedAdapterOptions,
    resolveSessionReady: () => readyResolve(),
    setReleased: (next: boolean) => { released = next },
  }
}

// 直接让 relaunchApp 抛错会绕过主进程对退出结果的判断。只取启动时接上的两个回调，
// 不加载会启动 Electron 的 main.ts。
function trialRelaunchFromMain(lifecycle: WindowLifecycle) {
  const { source } = parseWiringFile(path.join(__dirname, '..', 'main.ts'))
  let request = ''
  let relaunch = ''
  function visit(node: ts.Node): void {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && node.left.getText(source) === 'requestRelaunch') request = node.right.getText(source)
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'relaunchApp'
      && ts.isCallExpression(node.parent.parent) && node.parent.parent.expression.getText(source) === 'createUiServicesHost') {
      relaunch = node.initializer.getText(source)
    }
    ts.forEachChild(node, visit)
  }
  visit(startupCallback(source))
  if (!request || !relaunch) throw new Error('找不到主进程的界面重开回调')
  const context = { lifecycle, relaunchRequested: false, runtimeLog: { log: vi.fn() } }
  const requestRelaunch = runInNewContext(request, context)
  const relaunchApp: UiServicesHostOptions['relaunchApp'] = runInNewContext(relaunch, { requestRelaunch })
  return { relaunchApp, requested: () => context.relaunchRequested }
}

describe('ui-services bootstrap host', () => {
  it('resolves renderer root, preload path, custom window buttons, and trial switch rules', async () => {
    const dir = await makeTempUserDataDir()
    const classic = resolveUiShellSelection({
      isPackaged: true,
      metadata: { xingmangLocalBuild: true },
      userDataDirectory: dir,
      appRootDirectory: 'C:\\app',
      mainDirectory: 'C:\\app\\dist-electron',
    })
    expect(classic).toEqual({
      packagedUi: 'classic',
      trialSwitchAllowed: false,
      activeUi: 'classic',
      rendererRoot: path.join('C:\\app', 'dist'),
      preloadPath: path.join('C:\\app\\dist-electron', 'preload.js'),
      customWindowButtons: false,
      trayUiSwitch: null,
    })

    const releaseV1 = resolveUiShellSelection({
      isPackaged: true,
      metadata: { xingmangUi: '1.0', xingmangLocalBuild: false, xingmangTestingBuild: false },
      userDataDirectory: dir,
      appRootDirectory: 'C:\\app',
      mainDirectory: 'C:\\app\\dist-electron',
    })
    expect(releaseV1).toEqual({
      packagedUi: '1.0',
      trialSwitchAllowed: false,
      activeUi: '1.0',
      rendererRoot: path.join('C:\\app', 'dist-panels'),
      preloadPath: path.join('C:\\app\\dist-electron', 'ui-bridge', 'preload.js'),
      customWindowButtons: true,
      trayUiSwitch: null,
    })

    const localV1 = resolveUiShellSelection({
      isPackaged: true,
      metadata: { xingmangUi: '1.0', xingmangLocalBuild: true },
      userDataDirectory: dir,
      appRootDirectory: 'C:\\app',
      mainDirectory: 'C:\\app\\dist-electron',
    })
    expect(localV1.trayUiSwitch).toEqual({ targetUi: 'classic', label: '切回经典界面' })

    await writeUiTrialPreference(dir, 'classic')
    const switchedToClassic = resolveUiShellSelection({
      isPackaged: true,
      metadata: { xingmangUi: '1.0', xingmangLocalBuild: true },
      userDataDirectory: dir,
      appRootDirectory: 'C:\\app',
      mainDirectory: 'C:\\app\\dist-electron',
    })
    expect(switchedToClassic.activeUi).toBe('classic')
    expect(switchedToClassic.trayUiSwitch).toEqual({ targetUi: '1.0', label: '切回 1.0 新界面' })
  })

  it('restores or clears trial preference when relaunch is cancelled or throws (2691-7)', async () => {
    const dir = await makeTempUserDataDir()
    const canceledDir = await makeTempUserDataDir()
    const fakeAccountClient = createFakeAccountClient()
    const makeOptions = (userDataDirectory: string, relaunchApp: () => Promise<boolean>) => ({
      uiShell: resolveUiShellSelection({
        isPackaged: true,
        metadata: { xingmangUi: '1.0', xingmangLocalBuild: true },
        userDataDirectory,
        appRootDirectory: 'C:\\app',
        mainDirectory: 'C:\\app\\dist-electron',
      }),
      userDataDirectory,
      urlPolicy: { rendererRoot: path.join(userDataDirectory, 'dist'), packagedBaseUrl: 'xingmang://app/' },
      runtimeLog: { log: vi.fn(), exception: vi.fn() },
      mainWindow: () => null,
      readTheme: () => 'light' as const,
      platform: 'win32' as const,
      accountClient: fakeAccountClient,
      assertReady: vi.fn(),
      accountWork: createAccountWorkGate({ assertReady: () => {}, revision: () => 1 }),
      accountSessionReady: Promise.resolve(),
      paymentWindow: { open: vi.fn(), openUrl: vi.fn(), close: vi.fn(), isOpen: () => false },
      onAccountBalance: vi.fn(),
      onRendererActivity: vi.fn(),
      relaunchApp,
      retrySignIn: async () => false,
      billingAdapterFactory: () => ({
        service: { subscribe: vi.fn(() => () => {}) } as never,
        onPaymentTerminal: vi.fn(),
        onSessionChanged: vi.fn(),
        suspendPayment: vi.fn(),
        resumePayment: vi.fn(),
        startBalanceRefresh: vi.fn(),
        setForeground: vi.fn(),
        onOnline: vi.fn(),
        onAccountUsageChanged: vi.fn(),
        dispose: vi.fn(),
      }) as never,
      registerBridge: () => () => undefined,
    })

    // 无旧偏好时重开返回 false -> 清除刚写入的偏好，下次启动不意外切换
    const hostFresh = createUiServicesHost(makeOptions(canceledDir, async () => false))
    expect(await hostFresh.switchTrialUi()).toBe(false)
    expect(readUiTrialPreferenceSync(canceledDir)).toBeNull()
    hostFresh.dispose()

    // 原先有 '1.0' 偏好，点击切回经典但重开被取消或抛错 -> 回滚为 '1.0'
    await writeUiTrialPreference(dir, '1.0')
    const hostCanceled = createUiServicesHost(makeOptions(dir, async () => false))
    expect(await hostCanceled.switchTrialUi()).toBe(false)
    expect(readUiTrialPreferenceSync(dir)).toBe('1.0')
    hostCanceled.dispose()

    const hostFailed = createUiServicesHost(makeOptions(dir, async () => {
      throw new Error('relaunch blocked')
    }))
    await expect(hostFailed.switchTrialUi()).rejects.toThrow('relaunch blocked')
    expect(readUiTrialPreferenceSync(dir)).toBe('1.0')
    hostFailed.dispose()
  })

  it('distinguishes a failed system relaunch from a cancelled trial switch and permits one retry', async () => {
    const dir = await makeTempUserDataDir()
    await writeUiTrialPreference(dir, '1.0')
    const app = { relaunch: vi.fn().mockImplementationOnce(() => { throw new Error('system relaunch failed') }) }
    const onError = vi.fn()
    const lifecycle = createWindowLifecycle({
      readPreference: () => 'quit', trayAvailable: () => true, requestCloseDecision: async () => 'quit',
      confirmQuit: vi.fn<() => 'cancel' | 'quit'>(() => 'quit').mockReturnValueOnce('cancel'),
      prepareToQuit: async () => {}, flushWindowState: async () => {},
      show: vi.fn(), hide: vi.fn(), onError,
      quit: () => { if (wiring.requested()) app.relaunch() },
    })
    const wiring = trialRelaunchFromMain(lifecycle)
    const { host } = createHostHarness(dir, '1.0', true, { relaunchApp: wiring.relaunchApp })
    try {
      await expect(host.switchTrialUi()).resolves.toBe(false)
      expect(onError).not.toHaveBeenCalled()
      expect(app.relaunch).not.toHaveBeenCalled()
      expect(wiring.requested()).toBe(false)
      expect(readUiTrialPreferenceSync(dir)).toBe('1.0')

      await expect(host.switchTrialUi()).rejects.toThrow('未能重新打开')
      expect(onError).toHaveBeenCalledExactlyOnceWith(new Error('system relaunch failed'))
      expect(app.relaunch).toHaveBeenCalledOnce()
      expect(wiring.requested()).toBe(false)
      expect(readUiTrialPreferenceSync(dir)).toBe('1.0')

      app.relaunch.mockClear()
      await expect(host.switchTrialUi()).resolves.toBe(true)
      expect(app.relaunch).toHaveBeenCalledOnce()
      expect(readUiTrialPreferenceSync(dir)).toBe('classic')
    } finally {
      host.dispose()
      lifecycle.dispose()
    }
  })

  it('joins a second tray click to the switch already waiting for its confirmation (2691-10)', async () => {
    const dir = await makeTempUserDataDir()
    await writeUiTrialPreference(dir, '1.0')
    let answer!: (relaunched: boolean) => void
    const relaunchApp = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve }))
    const { host } = createHostHarness(dir, '1.0', true, { relaunchApp })

    const first = host.switchTrialUi()
    await vi.waitFor(() => expect(relaunchApp).toHaveBeenCalledOnce())
    const second = host.switchTrialUi()
    // 客户在「还在回复」那一问点了等待完成。
    answer(false)
    expect(await Promise.all([first, second])).toEqual([false, false])
    expect(relaunchApp).toHaveBeenCalledOnce()
    expect(readUiTrialPreferenceSync(dir)).toBe('1.0')
    host.dispose()
  })

  it('reports the same live home and background work to the account bridge and quit prompt', async () => {
    let api!: AccountDomainService
    const background = [{ label: '多 AI 分工', count: 2, mayCost: true }, { label: '邮件汇报', count: 1, mayCost: false }]
    const billing = createFakeAccountClient()
    const client = {
      ...billing,
      capabilities: { ...billing.capabilities, supportsRegistration: true, supportsPasswordReset: true,
        supportsProfileUpdate: true, supportsSessionManagement: true, supportsAccountSession: true },
      getSessionState: vi.fn().mockReturnValue({ authenticated: true, account: { userId: 7, username: 'u', group: null } }),
      getStatus: vi.fn(),
    }
    const { host } = createHostHarness(await makeTempUserDataDir(), '1.0', true, {
      accountClient: client,
      account: {
        realmAccounts: { client, getSiteId: () => 'solov', assertReady() {}, login: vi.fn(), logout: vi.fn(), completeTwoFactorLogin: vi.fn(), cancelTwoFactorLogin() {} },
        stopAccountWork() {}, clearSkillSecrets: async () => undefined,
      },
      registerBridge({ account }) { api = account; return () => {} },
      chat: {
        service: createUnsupportedChatService(), getActiveTurnCount: () => 1, holdNewTurns: () => () => undefined,
        quiesce: async () => undefined, accountSwitched: async () => undefined, onOnline() {}, onSiteAnswered() {}, dispose: async () => undefined,
      },
      domains: {} as NonNullable<UiServicesHostOptions['domains']>,
      createDomains: () => ({
        beginQuiesce() {}, quiesced: async () => undefined, onAccountChanged() {}, onTransitionSettled() {}, onOnline() {}, onHomeProviders() {}, onToolNotice() {}, onResumed() {}, onRendererReleased() {},
        activeWork: () => background, prepareToQuit: async () => undefined, resumeAfterAbortedQuit() {}, dispose() {},
      }),
    })
    try {
      const home = { label: '对话', count: 1, mayCost: true }
      expect(host.activeWork()).toEqual([home, ...background])
      expect(await api.getSession()).toMatchObject({ ok: true, data: { runningWork: host.activeWork() } })
      background.length = 0
      expect(await api.getSession()).toMatchObject({ ok: true, data: { runningWork: [home] } })
    } finally { host.dispose() }
  })

  it('stops the running chat before an account change and only reopens it once the change has settled', async () => {
    const dir = await makeTempUserDataDir()
    let userId: number | null = 7
    let revision = 1
    const calls: string[] = []
    let running = 2
    const { host } = createHostHarness(dir, '1.0', true, {
      accountClient: {
        ...createFakeAccountClient(),
        getSessionRevision: () => revision,
        getSessionState: () => ({
          authenticated: userId !== null,
          account: userId === null ? null : { userId, username: 'u', group: null, role: 1, quota: 0, usedQuota: 0 },
        }) as never,
      },
      accountSessionReady: Promise.resolve(),
      chat: {
        service: createUnsupportedChatService(),
        getActiveTurnCount: () => running,
        holdNewTurns: () => () => undefined,
        quiesce: async () => { running = 0; calls.push('quiesce') },
        accountSwitched: async () => { calls.push(`switched:${userId}`) },
        onOnline: () => { calls.push('chat-online') },
        onSiteAnswered: () => undefined,
        dispose: async () => { calls.push('dispose') },
      },
    })
    expect(host.activeWork()).toEqual([{ label: '对话', count: 2, mayCost: true }])
    // 恢复登录可能在对话服务建好之前就做完了：开机总要告诉它一次现在是谁。
    await vi.waitFor(() => expect(calls).toEqual(['switched:7']))
    calls.length = 0

    // 静默续期、余额刷新：人和登录代次都没变，正在回复的不能断。
    host.onAccountChanged()
    expect(calls).toEqual([])

    host.onQuiesceBeforePaymentSuspend()
    await host.domainsQuiesced()
    expect(host.activeWork()).toEqual([])
    userId = 8
    revision = 2
    host.onAccountChanged()
    expect(calls).toEqual(['quiesce'])
    host.onTransitionSettledBeforePaymentResume()
    expect(calls).toEqual(['quiesce', 'switched:8'])

    // 密码输错：谁都没变，但停过了，也要放开。
    host.onQuiesceBeforePaymentSuspend()
    host.onTransitionSettledBeforePaymentResume()
    expect(calls).toEqual(['quiesce', 'switched:8', 'quiesce', 'switched:8'])

    // 登录过期不走切换那一段，只报账号变化。
    userId = null
    revision = 3
    host.onAccountChanged()
    expect(calls.at(-1)).toBe('quiesce')
    expect(calls).not.toContain('switched:null')

    // 退到一半没退成，对话要能接着用；没停过的不用再说。
    await host.prepareToQuit()
    host.resumeAfterAbortedQuit()
    host.resumeAfterAbortedQuit()
    expect(calls.slice(-2)).toEqual(['quiesce', 'quiesce'])

    // 登回来不一定走切换那一段，也要放开。
    userId = 8
    revision = 4
    host.onAccountChanged()
    expect(calls.at(-1)).toBe('switched:8')

    await host.prepareToQuit()
    host.dispose()
    expect(calls.slice(-2)).toEqual(['quiesce', 'dispose'])
  })

  it('restarts the app on request and says so when the customer keeps the current run', async () => {
    const dir = await makeTempUserDataDir()
    const relaunchApp = vi.fn(async () => true)
    const { host } = createHostHarness(dir, '1.0', true, { relaunchApp })
    expect(await host.windowService!.restartApp()).toEqual({ ok: true, data: { restarting: true } })
    relaunchApp.mockResolvedValueOnce(false)
    expect(await host.windowService!.restartApp()).toEqual({ ok: true, data: { restarting: false } })
    relaunchApp.mockRejectedValueOnce(new Error('/Users/someone secret detail'))
    const failed = await host.windowService!.restartApp()
    expect(failed).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(JSON.stringify(failed)).not.toContain('secret')
    host.dispose()
    expect(await host.windowService!.restartApp()).toMatchObject({ ok: false })
  })

  it('tries the kept sign-in again on request and as soon as the network is back', async () => {
    const dir = await makeTempUserDataDir()
    const retrySignIn = vi.fn(async () => true)
    const { host } = createHostHarness(dir, '1.0', true, { retrySignIn })
    expect(await host.windowService!.retrySignIn()).toEqual({ ok: true, data: { signedIn: true } })
    host.onOnline()
    expect(retrySignIn).toHaveBeenCalledTimes(2)
    retrySignIn.mockRejectedValueOnce(new Error('/Users/someone secret detail'))
    const failed = await host.windowService!.retrySignIn()
    expect(failed).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(JSON.stringify(failed)).not.toContain('secret')
    host.dispose()
    host.onOnline()
    expect(retrySignIn).toHaveBeenCalledTimes(3)
  })

  it('relays each View menu scale command once on the 1.0 window subscription until disposal', async () => {
    const dir = await makeTempUserDataDir()
    const { host } = createHostHarness(dir, '1.0', true)
    const events: UiWindowEvent[] = []
    host.windowService!.subscribe((event) => events.push(event))
    host.requestUiScale('larger')
    host.requestUiScale('smaller')
    host.requestUiScale('reset')
    host.dispose()
    host.requestUiScale('larger')
    expect(events).toEqual([
      { type: 'scale-requested', shortcut: 'larger' },
      { type: 'scale-requested', shortcut: 'smaller' },
      { type: 'scale-requested', shortcut: 'reset' },
    ])
  })

  it('distinguishes the same page requested by a menu and a desktop notification', async () => {
    const dir = await makeTempUserDataDir()
    const { host } = createHostHarness(dir, '1.0', true)
    const events: UiWindowEvent[] = []
    host.windowService!.subscribe((event) => events.push(event))
    host.requestPage('updates')
    host.requestPage('updates', 'notification')
    expect(events).toEqual([
      { type: 'page-requested', page: 'updates' },
      { type: 'page-requested', page: 'updates', source: 'notification' },
    ])
    host.dispose()
  })

  it('tells the window about an old notification without sending any account or page details', async () => {
    const dir = await makeTempUserDataDir()
    const { host } = createHostHarness(dir, '1.0', true)
    const events: UiWindowEvent[] = []
    host.windowService!.subscribe((event) => events.push(event))
    host.notificationAccountMismatch()
    expect(events).toEqual([{ type: 'notification-account-mismatch' }])
    host.dispose()
    host.notificationAccountMismatch()
    expect(events).toHaveLength(1)
  })

  it('saves the theme choice, reports it back, and never hands a link failure to the page', async () => {
    const dir = await makeTempUserDataDir()
    let choice: 'light' | 'dark' | 'auto' = 'light'
    const { host } = createHostHarness(dir, '1.0', true, {
      readThemeChoice: () => choice,
      saveThemeChoice: async (next) => { choice = next },
      openLink: async () => { throw new Error('https://xm.solov.cc secret detail') },
    })
    const events: UiWindowEvent[] = []
    host.windowService!.subscribe((event) => events.push(event))
    expect(await host.windowService!.setThemeChoice({ choice: 'auto' })).toEqual({ ok: true, data: { saved: true } })
    expect(events.at(-1)).toMatchObject({ state: { theme: 'light', themeChoice: 'auto' } })
    const opened = await host.windowService!.openLink({ target: 'support' })
    expect(opened).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(JSON.stringify(opened)).not.toContain('solov')
    host.dispose()
  })

  it('returns UNSUPPORTED for every placeholder account and chat service method', async () => {
    const account = createUnsupportedAccountService()
    const chat = createUnsupportedChatService()

    const accountSampleCalls = [
      account.getCapabilities(),
      account.getSession(),
      account.login({ identifier: 'u', loginPassword: 'p' }),
      account.submitTwoFactorCode({ twoFactorCode: '123456' }),
      account.reauthenticate({ loginPassword: 'p' }),
      account.getRememberedLogin(),
      account.clearRememberedLogin(),
      account.copyResetTemporaryPassword(),
      account.cancelTwoFactorLogin(),
      account.sendRegistrationCode({ email: 'u@example.test' }),
      account.register({ username: 'u', email: 'u@example.test', registerPassword: 'p' }),
      account.sendPasswordResetCode({ email: 'u@example.test' }),
      account.resetPassword({ email: 'u@example.test', resetInput: 't', newLoginPassword: 'p' }),
      account.listSavedAccounts(),
      account.switchSavedAccount({ savedAccountId: 'a1' }),
      account.removeSavedAccount({ savedAccountId: 'a1' }),
      account.logout(),
      account.getProfile(),
      account.updateDisplayName({ displayName: 'd' }),
      account.changePassword({ newPassword: 'p' }),
      account.listLoginDevices(),
      account.revokeLoginDevice({ deviceSessionId: 'd1' }),
      account.revokeOtherLoginDevices(),
    ]
    for (const res of await Promise.all(accountSampleCalls)) {
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('UNSUPPORTED')
    }
    expect(() => account.subscribe(() => {})()).not.toThrow()

    const chatSampleCalls = [
      chat.listProviders(),
      chat.getDefaultProvider(),
      chat.setDefaultProvider({ providerId: 'claude' }),
      chat.getProviderOptions({ providerId: 'claude' }),
      chat.getDefaults({ providerId: 'claude' }),
      chat.updateDefaults({ providerId: 'claude' }),
      chat.selectAttachments(),
      chat.removeAttachment({ attachmentId: 'att-1' }),
      chat.selectProjectFolder(),
      chat.openProjectFolder({ folderId: 'folder-1' }),
      chat.openProjectFolder({ projectId: 'a'.repeat(64) }),
      chat.getProjectFolderStatus({ projectId: 'a'.repeat(64) }),
      chat.getToolColumnPreferences({ providerId: 'codex' }),
      chat.updateToolColumnPreferences({ providerId: 'codex', order: 'time' }),
      chat.listDrafts(),
      chat.saveDraft({ owner: { siteId: 'xm', userId: 1 }, conversationId: null, text: '字' }),
      chat.listConversations(),
      chat.listProjects(),
      chat.getConversationStatus(),
      chat.markConversationRead({ conversationId: 'c1', answeredAt: null, readSessionId: 'login-1' }),
      chat.updateProject({ action: 'rename', projectId: 'a'.repeat(64), displayName: '演示' }),
      chat.reselectProjectFolder({ projectId: 'a'.repeat(64) }),
      chat.getConversation({ conversationId: 'c1' }),
      chat.createConversation({ providerId: 'claude', billingSourceKind: 'xingmang-account' }),
      chat.updateConversationOptions({ conversationId: 'c1' }),
      chat.sendMessage({ clientRequestId: '6f3d1c2a-0b7e-4c55-9a0e-1d2f3a4b5c6d', conversationId: 'c1', text: 'hi' }),
      chat.stopTurn({ conversationId: 'c1' }),
      chat.respondInteractiveRequest({ kind: 'permission', conversationId: 'c1', requestId: 'r1', decision: 'allow-once' }),
      chat.openInNativeApp({ conversationId: 'c1' }),
      chat.forkConversationToCli({ conversationId: 'c1' }),
      chat.compactContext({ conversationId: 'c1' }),
      chat.getVoiceInputState(),
      chat.downloadVoiceModel(),
      chat.cancelVoiceModelDownload(),
      chat.openSystemMicrophoneSettings(),
      chat.startVoiceInput(),
      chat.stopVoiceInput(),
    ]
    for (const res of await Promise.all(chatSampleCalls)) {
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('UNSUPPORTED')
    }
    expect(() => chat.subscribe(() => {})()).not.toThrow()
  })

  it('switches a signed-out testing build back and forth without replacing user data or settings', async () => {
    const dir = await makeTempUserDataDir()
    const settings = path.join(dir, 'settings.json')
    const draft = path.join(dir, 'draft.txt')
    await fs.writeFile(settings, '{"theme":"dark"}')
    await fs.writeFile(draft, '先前保存的内容')
    const build = {
      isPackaged: true,
      metadata: { xingmangUi: '1.0', xingmangTestingBuild: true },
      userDataDirectory: dir,
      appRootDirectory: dir,
      mainDirectory: path.join(dir, 'dist-electron'),
    }
    for (const [from, to] of [['1.0', 'classic'], ['classic', '1.0']] as const) {
      const uiShell = resolveUiShellSelection(build)
      expect(uiShell.activeUi).toBe(from)
      expect(uiShell.trayUiSwitch?.targetUi).toBe(to)
      const harness = createHostHarness(dir, from, true, { uiShell })
      try {
        expect(await harness.host.switchTrialUi()).toBe(true)
        expect(harness.relaunchApp).toHaveBeenCalledOnce()
        expect(resolveUiShellSelection(build).activeUi).toBe(to)
        expect(await fs.readFile(settings, 'utf8')).toBe('{"theme":"dark"}')
        expect(await fs.readFile(draft, 'utf8')).toBe('先前保存的内容')
      } finally {
        harness.host.dispose()
      }
    }
  })

  it('registers nothing in classic mode while still allowing trial UI switch back to 1.0', async () => {
    const dir = await makeTempUserDataDir()
    const harness = createHostHarness(dir, 'classic', true)
    expect(harness.registered).toEqual([])
    expect(harness.host.billingService).toBeNull()
    expect(harness.host.windowService).toBeNull()

    harness.host.attachWindow(harness.win as unknown as UiWindowTarget)
    harness.host.onOnline()
    harness.host.onAccountChanged()
    expect(harness.billingCalls).toEqual([])

    await expect(harness.host.switchTrialUi()).resolves.toBe(true)
    expect(readUiTrialPreferenceSync(dir)).toBe('1.0')
    expect(harness.relaunchApp).toHaveBeenCalledOnce()

    harness.host.dispose()
  })

  it('reports full screen independently of maximization and removes both listeners when detached', async () => {
    const harness = createHostHarness(await makeTempUserDataDir(), '1.0', true)
    let fullScreen = false
    const win = Object.assign(harness.win, { isFullScreen: () => fullScreen })
    harness.host.attachWindow(win as unknown as UiWindowTarget)
    const events: UiWindowEvent[] = []
    const service = harness.host.windowService!
    service.subscribe(event => events.push(event))
    fullScreen = true
    win.emit('enter-full-screen')
    expect(await service.getState()).toMatchObject({ data: { fullScreen: true, maximized: false } })
    fullScreen = false
    win.emit('leave-full-screen')
    expect(events).toMatchObject([
      { type: 'state-changed', state: { fullScreen: true } },
      { type: 'state-changed', state: { fullScreen: false } },
    ])
    harness.host.dispose()
    expect(win.listenerCount('enter-full-screen')).toBe(0)
    expect(win.listenerCount('leave-full-screen')).toBe(0)
  })

  it('forwards confirmed 1.0 plan reads to the tray and ignores late reads after switching accounts', async () => {
    let userId = 7
    const onAccountSubscription = vi.fn()
    const self = { billingPreference: 'wallet_only' as const, activeSubscriptions: [], allSubscriptions: [] }
    const getSubscriptionSelf = vi.fn(async () => self)
    const options = {
      billingAdapterFactory: undefined,
      onAccountSubscription,
      accountClient: {
        ...createFakeAccountClient(), getSubscriptionSelf, listSubscriptionPlans: async () => [],
        getSessionRevision: () => userId,
        getSessionState: () => ({
          authenticated: true, account: { userId, username: 'u', group: null, role: 1, quota: 0, usedQuota: 0 },
        }),
      },
    }
    const { host } = createHostHarness(await makeTempUserDataDir(), '1.0', true, options)
    try {
      expect((await host.billingService!.subscription.getSelf()).ok).toBe(true)
      expect(onAccountSubscription).toHaveBeenCalledExactlyOnceWith(self)
      const pending = host.billingService!.subscription.getSelf()
      userId = 8
      host.onAccountChanged()
      expect((await pending).ok).toBe(false)
      expect(onAccountSubscription).toHaveBeenCalledOnce()
    } finally {
      host.dispose()
    }
  })

  it('forwards all 9 billing lifecycle hooks, manages windowService, and disposes cleanly in 1.0 mode', async () => {
    const dir = await makeTempUserDataDir()
    const harness = createHostHarness(dir, '1.0', true)
    expect(harness.registered).toHaveLength(Object.keys(uiBridgeInvokeChannels).length)
    harness.host.attachWindow(harness.win as unknown as UiWindowTarget)

    // 1. accountSessionReady settled -> setForeground + startBalanceRefresh
    harness.resolveSessionReady()
    await Promise.resolve()
    expect(harness.billingCalls.slice(0, 2)).toEqual([
      { name: 'setForeground', arg: true },
      { name: 'startBalanceRefresh' },
    ])

    // 2. window events + renderer release
    harness.win.emit('blur')
    harness.win.focused = true
    harness.win.emit('focus')
    harness.setReleased(true)
    harness.host.onRendererReleased()
    expect(harness.billingCalls.slice(2)).toEqual([
      { name: 'setForeground', arg: false },
      { name: 'setForeground', arg: true },
      { name: 'setForeground', arg: false },
    ])

    // 3–8. online, usage, payment suspend/account change/resume/terminal, balance observer
    harness.host.onOnline()
    harness.host.onAccountUsageChanged({ scope: 'chat' })
    harness.host.onQuiesceBeforePaymentSuspend()
    harness.host.onAccountChanged()
    harness.host.onTransitionSettledBeforePaymentResume()
    harness.host.onPaymentTerminal({ status: 'success', tradeNo: 'TN-1' })
    expect(harness.billingCalls.slice(5)).toEqual([
      { name: 'onOnline' },
      { name: 'onAccountUsageChanged', arg: { scope: 'chat' } },
      { name: 'suspendPayment' },
      { name: 'onSessionChanged' },
      { name: 'resumePayment' },
      { name: 'onPaymentTerminal', arg: { status: 'success', tradeNo: 'TN-1' } },
    ])

    const balanceSample = {
      siteId: 'xm' as const,
      quota: 500_000,
      usedQuota: 0,
      quotaPerUnit: 500_000,
      quotaDisplayType: 'USD',
      usdExchangeRate: 1,
      displayAmount: 1,
    }
    harness.getCapturedAdapterOptions()?.onBalanceRead?.({ siteId: 'xm', userId: 7, sessionRevision: 1 }, balanceSample)
    expect(harness.onAccountBalance).toHaveBeenCalledWith(balanceSample)

    // windowService interactions & state events
    const events: UiWindowEvent[] = []
    const unsub = harness.host.windowService!.subscribe((event) => events.push(event))
    await expect(harness.host.windowService!.getState()).resolves.toEqual({
      ok: true,
      data: { platform: 'windows', maximized: false, theme: 'light', themeChoice: 'light' },
    })
    await expect(harness.host.windowService!.toggleMaximize()).resolves.toEqual({ ok: true, data: { maximized: true } })
    harness.host.onThemeChanged('dark')
    await expect(harness.host.windowService!.minimize()).resolves.toEqual({ ok: true, data: { minimized: true } })
    await expect(harness.host.windowService!.reportReady({ busy: false, work: [] })).resolves.toEqual({
      ok: true,
      data: { recorded: true },
    })
    expect(harness.onRendererActivity).toHaveBeenCalledWith({ busy: false, work: [] })
    expect(events).toEqual([
      { type: 'state-changed', state: { platform: 'windows', maximized: true, theme: 'light', themeChoice: 'light' } },
      { type: 'state-changed', state: { platform: 'windows', maximized: true, theme: 'dark', themeChoice: 'dark' } },
    ])
    unsub()

    // trial UI switch writes classic and relaunches
    await expect(harness.host.switchTrialUi()).resolves.toBe(true)
    expect(readUiTrialPreferenceSync(dir)).toBe('classic')

    // idempotent dispose unregisters bridge, detaches window listeners, and disposes billing adapter once
    const listenerCountBefore = harness.win.listenerCount('focus')
    expect(listenerCountBefore).toBe(1)
    harness.host.dispose()
    harness.host.dispose()
    expect(harness.unregisterSpy).toHaveBeenCalledOnce()
    expect(harness.fakeBillingAdapter.dispose).toHaveBeenCalledOnce()
    expect(harness.win.listenerCount('focus')).toBe(0)
  })

  it('produces a 1.0 window state-changed event when nativeTheme updates under installPlatformSystemApi', async () => {
    const dir = await makeTempUserDataDir()
    await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({
      version: 2,
      workspace: dir,
      theme: 'system',
    }))
    await fs.writeFile(path.join(dir, 'platform-settings.json'), JSON.stringify({
      version: 1,
      themePreference: 'system',
      highContrast: false,
    }))

    const app = Object.assign(new EventEmitter(), {
      getPath: vi.fn(() => dir),
    })
    const nativeTheme = Object.assign(new EventEmitter(), {
      themeSource: 'system' as const,
      shouldUseDarkColors: false,
      shouldUseHighContrastColors: false,
    })
    const win = new FakeWindow()
    const fakeMainWindow = Object.assign(win, {
      webContents: {
        ...win.webContents,
        getType: () => 'window',
      },
      getTitle: () => '星芒AI管理工具',
      getParentWindow: () => null,
    })
    const fakeIpcMain = {
      handle: vi.fn(),
      removeHandler: vi.fn(),
    } as unknown as IpcMain

    const uiShell = resolveUiShellSelection({
      isPackaged: false,
      metadata: { xingmangUi: '1.0' },
      env: { XINGMANG_UI: '1.0' },
      userDataDirectory: dir,
      appRootDirectory: 'C:\\app',
      mainDirectory: 'C:\\app\\dist-electron',
    })

    let latestTheme: 'light' | 'dark' = 'light'
    const host = createUiServicesHost({
      uiShell,
      userDataDirectory: dir,
      urlPolicy: { rendererRoot: 'C:\\app\\dist-panels', packagedBaseUrl: 'xingmang://app/' },
      runtimeLog: { log: vi.fn(), exception: vi.fn() },
      mainWindow: () => fakeMainWindow as unknown as UiWindowTarget,
      readTheme: () => latestTheme,
      platform: 'win32',
      accountClient: createFakeAccountClient(),
      assertReady: vi.fn(),
      accountWork: createAccountWorkGate({ assertReady: () => {}, revision: () => 1 }),
      accountSessionReady: Promise.resolve(),
      paymentWindow: { open: vi.fn(), openUrl: vi.fn(), close: vi.fn(), isOpen: () => false },
      onAccountBalance: vi.fn(),
      onRendererActivity: vi.fn(),
      relaunchApp: async () => true,
      retrySignIn: async () => false,
      billingAdapterFactory: () => ({
        service: {
          subscribe: vi.fn(() => () => {}),
        } as never,
        onPaymentTerminal: vi.fn(),
        onSessionChanged: vi.fn(),
        suspendPayment: vi.fn(),
        resumePayment: vi.fn(),
        startBalanceRefresh: vi.fn(),
        setForeground: vi.fn(),
        onOnline: vi.fn(),
        onAccountUsageChanged: vi.fn(),
        dispose: vi.fn(),
      }) as never,
      registerBridge: (bridgeOptions) => registerUiBridgeHandlers({ ...bridgeOptions, ipcMain: fakeIpcMain }),
    })

    const detachAppearance = attachAppearanceChangeListener((appearance) => {
      latestTheme = appearance.theme
      host.onThemeChanged(appearance.theme)
    })
    const disposeObserver = installPlatformSystemApi({
      app: app as unknown as App,
      nativeTheme: nativeTheme as unknown as NativeTheme,
    })

    try {
      host.attachWindow(fakeMainWindow as unknown as UiWindowTarget)
      app.emit('browser-window-created', {}, fakeMainWindow as unknown as BrowserWindow)
      await Promise.resolve()

      nativeTheme.shouldUseDarkColors = true
      nativeTheme.emit('updated')

      expect(vi.mocked(win.webContents.mainFrame.send)).toHaveBeenCalledWith(
        uiBridgeEventChannels.windowEvent,
        {
          type: 'state-changed',
          state: { platform: 'windows', maximized: false, theme: 'dark', themeChoice: 'dark' },
        },
      )
    } finally {
      disposeObserver()
      detachAppearance()
      host.dispose()
    }
  })

  it('gives the domains the shared billing adapter and forwards every lifecycle step, and builds none for the classic UI', async () => {
    const calls: string[] = []
    const createDomains = vi.fn(() => ({
      beginQuiesce: () => { calls.push('begin-quiesce') },
      quiesced: async () => { calls.push('quiesced') },
      onAccountChanged: () => { calls.push('account-changed') },
      onTransitionSettled: () => { calls.push('settled') },
      onOnline: () => { calls.push('online') },
      onHomeProviders: vi.fn(),
      onToolNotice: () => { calls.push('tool-notice') },
      onResumed: () => { calls.push('resumed') },
      onRendererReleased: () => { calls.push('released') },
      activeWork: () => [{ label: '自动任务', count: 2, mayCost: true }],
      prepareToQuit: async () => { calls.push('prepare-to-quit') },
      resumeAfterAbortedQuit: () => { calls.push('quit-aborted') },
      dispose: () => { calls.push('dispose') },
    }))
    const overrides = {
      createDomains,
      domains: {} as NonNullable<UiServicesHostOptions['domains']>,
      accountSessionReady: new Promise<void>(() => undefined),
      chat: {
        service: createUnsupportedChatService(),
        getActiveTurnCount: () => 0,
        holdNewTurns: () => { calls.push('hold-chat'); return () => undefined },
        quiesce: async () => { calls.push('quiesce-chat') },
        accountSwitched: async () => { calls.push('chat-switched') },
        onOnline: () => { calls.push('chat-online') },
        onSiteAnswered: () => undefined,
        dispose: async () => undefined,
      },
    }

    const classic = createHostHarness(await makeTempUserDataDir(), 'classic', true, overrides)
    classic.host.onQuiesceBeforePaymentSuspend()
    await classic.host.domainsQuiesced()
    await classic.host.prepareToQuit()
    expect(classic.host.activeWork()).toEqual([])
    classic.host.dispose()
    expect(createDomains).not.toHaveBeenCalled()

    const { host, fakeBillingAdapter } = createHostHarness(await makeTempUserDataDir(), '1.0', true, overrides)
    expect(createDomains).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ billing: fakeBillingAdapter }))
    host.onQuiesceBeforePaymentSuspend()
    await host.domainsQuiesced()
    host.onAccountChanged()
    host.onTransitionSettledBeforePaymentResume()
    host.onOnline()
    host.onToolNotice()
    host.onResumed()
    host.onRendererReleased()
    await host.prepareToQuit()
    host.resumeAfterAbortedQuit()
    expect(host.activeWork()).toEqual([{ label: '自动任务', count: 2, mayCost: true }])
    host.dispose()
    expect(calls).toEqual(['begin-quiesce', 'hold-chat', 'quiesced', 'quiesced', 'quiesce-chat', 'account-changed', 'quiesce-chat', 'settled', 'chat-online', 'online', 'tool-notice', 'resumed', 'released', 'hold-chat', 'quiesce-chat', 'prepare-to-quit', 'quiesce-chat', 'quit-aborted', 'dispose'])
  })

  it.each(['switch', 'quit'])('keeps the running conversation first after a cancelled %s', async action => {
    const tools = createChatFixture({
      onSendMessage({ requestId, nativeSessionId }, { emit }) {
        if (requestId === 'first') return { deltas: [], emitTurnFailed: mapErrorToNativeChatError({ code: 'NETWORK_ERROR' }) }
        const ids = { requestId, nativeSessionId, turnId: 'still-running' }
        emit({ type: 'turn-started', ...ids })
        return { ...ids, accepted: true }
      },
    }, { now: () => '2025-12-31T23:59:59.000Z' })
    const conversationId = await tools.create()
    expect(await tools.send(conversationId)).toMatchObject({ ok: true })
    await tools.idle()
    const running = await tools.create()
    const service = tools.build({ history: async () => ({ ok: true, data: {
      messages: [{ messageId: 'reply', turnId: 'later', role: 'assistant', content: '已完成', status: 'completed', createdAt: '2026-01-01T00:00:00.000Z' }],
      hasEarlier: false, nextBeforeMessageId: null, incomplete: false, title: null, modelId: null, updatedAt: null,
    } }) })
    let api!: ChatBridgeService
    let ready: Promise<void> | undefined
    const { host } = createHostHarness(tools.root, '1.0', true, {
      accountClient: {
        ...createFakeAccountClient(),
        getSessionRevision: () => chatOwner.sessionRevision,
        getSessionState: () => ({
          authenticated: true, account: { userId: chatOwner.userId, username: 'u', group: null, role: 1, quota: 0, usedQuota: 0 },
        }),
      },
      chat: {
        service, getActiveTurnCount: service.getActiveTurnCount, holdNewTurns: service.holdNewTurns,
        quiesce: service.quiesce, dispose: service.dispose, onOnline() {}, onSiteAnswered() {},
        accountSwitched() {
          ready = service.accountSwitched()
          return ready
        },
      },
      domains: { nativeChat: service, readAccountLease: () => chatOwner } as NonNullable<UiServicesHostOptions['domains']>,
      createDomains: given => createUiDomainsHost({
        ...given, definitions: {}, factories: {}, ipcMain: { handle() {}, removeHandler() {} },
      }),
      registerBridge({ chat }) { api = chat; return () => {} },
    })
    try {
      expect(await api.getConversation({ conversationId })).toMatchObject({ data: { runState: 'idle', lastStopReason: null } })
      expect(await api.updateConversation({ conversationId, pinned: true })).toMatchObject({ ok: true })
      if (action === 'switch') {
        host.onQuiesceBeforePaymentSuspend()
        await host.domainsQuiesced()
        host.onTransitionSettledBeforePaymentResume()
      } else {
        await host.prepareToQuit()
        host.resumeAfterAbortedQuit()
      }
      expect(ready).toBeDefined()
      await ready
      expect(await api.sendMessage(tools.input(running, 'second'))).toMatchObject({ data: { accepted: true } })
      const status = await api.getConversationStatus()
      if (!status.ok) throw new Error(status.error.code)
      expect(status.data.tools.find(tool => tool.providerId === 'codex')?.attention).toEqual({ conversationId: running, kind: 'running' })
      expect(await api.listConversations()).toMatchObject({ data: { items: [
        { conversationId, runState: 'idle', lastStopReason: null }, { conversationId: running, runState: 'running' },
      ] } })
      expect(tools.beginTurn).toHaveBeenCalledTimes(2)
    } finally {
      host.dispose()
    }
  })

  it.each(['xm', 'api'] as const)('offers only the %s home turn interrupted by quitting, without replaying it', async siteId => {
    const owner = { ...chatOwner, siteId }
    const tools = createChatFixture({ defaultScript: { deltas: ['已经写好第一行'], requireApproval: {
      approvalId: 'approval', toolName: 'bash', summary: '查看状态',
      arguments: { command: 'git status' }, allowedDecisions: ['allow-once', 'deny'],
    } } })
    await tools.switchTo(owner)
    function open(service: typeof tools.chat) {
      let api!: ChatBridgeService
      const { host } = createHostHarness(tools.root, '1.0', true, {
        chat: {
          service, getActiveTurnCount: service.getActiveTurnCount, holdNewTurns: service.holdNewTurns,
          quiesce: service.quiesce, accountSwitched: service.accountSwitched, dispose: service.dispose,
          onOnline() {}, onSiteAnswered() {},
        },
        accountSessionReady: new Promise<void>(() => undefined),
        domains: { nativeChat: service, readAccountLease: () => owner } as NonNullable<UiServicesHostOptions['domains']>,
        createDomains: given => createUiDomainsHost({
          ...given, definitions: {}, factories: {}, ipcMain: { handle() {}, removeHandler() {} },
        }),
        registerBridge({ chat }) { api = chat; return () => {} },
      })
      return { host, api }
    }
    const first = open(tools.chat)
    expect(await first.api.listConversations({ unfinishedOnly: true })).toMatchObject({ data: { items: [] } })
    const id = await tools.create('claude')
    const sent = await first.api.sendMessage(tools.input(id))
    if (!sent.ok) throw new Error(sent.error.code)
    if (!sent.data.accepted) throw new Error('expected a live reply')
    const other = await tools.create()
    expect(await tools.send(other)).toMatchObject({ ok: true })
    expect(await first.api.stopTurn({ conversationId: other })).toMatchObject({ ok: true })
    await first.host.prepareToQuit()
    first.host.dispose()

    const saved = await fs.readFile(path.join(tools.root, 'native-chat', 'v1', siteId, 'user-' + owner.userId, 'unfinished.json'), 'utf8')
    expect(JSON.parse(saved)).toEqual({
      version: 1, siteId, userId: owner.userId, unfinished: { turn: { conversationId: id, turnId: sent.data.turnId } },
    })
    const next = open(tools.build())
    const previous = () => next.api.listConversations({ unfinishedOnly: true })
    try {
      expect(await previous()).toMatchObject({ ok: true, data: {
        items: [{ conversationId: id, title: tools.input(id).text }], unfinishedTurnId: sent.data.turnId,
      } })
      const history = await next.api.listConversations()
      if (!history.ok) throw new Error(history.error.code)
      expect(history.data.items.map(item => item.conversationId).sort()).toEqual([id, other].sort())
      expect(history.data.unfinishedTurnId).toBeUndefined()
      expect(await next.api.updateConversation({ conversationId: id, dismissUnfinishedTurnId: 'older' })).toMatchObject({ ok: false })
      expect(await previous()).toMatchObject({ data: { unfinishedTurnId: sent.data.turnId } })
      expect(await next.api.updateConversation({ conversationId: id, dismissUnfinishedTurnId: sent.data.turnId })).toMatchObject({ ok: true })
      expect(await previous()).toMatchObject({ data: { items: [] } })
      expect(tools.operations).toHaveLength(2)
    } finally {
      next.host.dispose()
    }
    const again = open(tools.build())
    try {
      expect(await again.api.listConversations({ unfinishedOnly: true })).toMatchObject({ data: { items: [] } })
    } finally {
      again.host.dispose()
    }
  })

  it('routes project actions to the public index while keeping the original picker and new chat flow', async () => {
    let chosen = ''
    const openFolder = vi.fn(async (_directory: string) => {})
    const tools = createChatFixture({}, { chooseFolder: async () => chosen, openFolder })
    chosen = path.join(tools.root, 'example')
    await fs.mkdir(chosen)
    const chat = createUiChatHost({
      service: tools.chat, hostedChats: { dispose: async () => undefined } as unknown as HostedChats,
      onInstallationQueueChange: () => () => undefined, onRouteChange: () => () => undefined, onError: vi.fn(),
    })
    let api!: ChatBridgeService
    const { host } = createHostHarness(tools.root, '1.0', true, {
      chat, accountSessionReady: new Promise<void>(() => undefined),
      domains: { nativeChat: tools.chat, readAccountLease: () => chatOwner } as NonNullable<UiServicesHostOptions['domains']>,
      createDomains: given => createUiDomainsHost({
        ...given, definitions: {}, factories: {}, ipcMain: { handle() {}, removeHandler() {} },
      }),
      registerBridge({ chat }) { api = chat; return () => {} },
    })
    try {
      const selection = await api.selectProjectFolder()
      if (!selection.ok || !selection.data.folder) throw new Error('expected a folder')
      const { folderId } = selection.data.folder
      const options = { providerId: 'codex', permissionMode: 'ask' as const }
      expect(await api.openProjectFolder({ folderId })).toMatchObject({ ok: true })
      expect(await api.createConversation({ ...options, projectFolderId: folderId })).toMatchObject({ ok: true })
      const projects = await api.listProjects()
      if (!projects.ok) throw new Error(projects.error.code)
      const { projectId } = projects.data.items[0]
      expect(await api.getProjectFolderStatus({ projectId })).toEqual({ ok: true, data: { available: true } })
      expect(await api.openProjectFolder({ projectId })).toMatchObject({ ok: true })
      expect(openFolder.mock.calls).toEqual([[chosen], [chosen]])
      expect(await api.createConversation({ ...options, projectId })).toMatchObject({ ok: true })
      expect(await api.listProjects()).toMatchObject({ data: { items: [{ projectId, conversationCount: 2 }] } })
      expect(await api.updateToolColumnPreferences({ providerId: 'codex', collapsed: true })).toMatchObject({ ok: true })
      expect(await api.getToolColumnPreferences({ providerId: 'codex' })).toMatchObject({ data: { collapsed: true } })
      expect(tools.beginTurn).not.toHaveBeenCalled()
    } finally {
      host.dispose()
    }
  })

  it('uses the same reselected directory for launching the original app and copying a stranded conversation', async () => {
    let chosen = ''
    const tools = createChatFixture({}, { chooseFolder: async () => chosen })
    chosen = path.join(tools.root, 'old')
    await fs.mkdir(chosen)
    const chat = createUiChatHost({
      service: tools.chat, hostedChats: { dispose: async () => undefined } as unknown as HostedChats,
      onInstallationQueueChange: () => () => undefined, onRouteChange: () => () => undefined, onError: vi.fn(),
    })
    let api!: ChatBridgeService
    let resolveWorkspace: UiDomainEnvironment['resolveConversationWorkspace']
    const { host } = createHostHarness(tools.root, '1.0', true, {
      chat, accountSessionReady: new Promise<void>(() => undefined),
      domains: { nativeChat: tools.chat, readAccountLease: () => chatOwner } as NonNullable<UiServicesHostOptions['domains']>,
      createDomains(given) {
        resolveWorkspace = given.resolveConversationWorkspace
        return createUiDomainsHost({ ...given, definitions: {}, factories: {}, ipcMain: { handle() {}, removeHandler() {} } })
      },
      registerBridge({ chat }) { api = chat; return () => {} },
    })
    try {
      const selection = await api.selectProjectFolder()
      if (!selection.ok || !selection.data.folder || !resolveWorkspace) throw new Error('missing project services')
      const first = await api.createConversation({ providerId: 'codex', permissionMode: 'ask', projectFolderId: selection.data.folder.folderId })
      if (!first.ok) throw new Error(first.error.code)
      const { conversationId } = first.data
      expect(await api.sendMessage(tools.input(conversationId))).toMatchObject({ data: { accepted: true } })
      await tools.idle()
      const projects = await api.listProjects()
      if (!projects.ok) throw new Error(projects.error.code)
      const { projectId } = projects.data.items[0]
      await fs.rename(chosen, path.join(tools.root, 'moved'))
      chosen = path.join(tools.root, 'moved')
      await expect(resolveWorkspace(conversationId, 'codex')).rejects.toThrow('找不到')
      expect(await api.reselectProjectFolder({ projectId })).toMatchObject({ data: { canceled: false } })
      expect(await resolveWorkspace(conversationId, 'codex')).toBe(chosen)
      expect(await api.sendMessage(tools.input(conversationId, 'second'))).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
      const status = await api.getProjectFolderStatus({ conversationId })
      if (!status.ok || !status.data.replacementId) throw new Error('missing replacement')
      const copy = await api.forkConversationToCli({ conversationId, replacementId: status.data.replacementId })
      if (!copy.ok || !copy.data.forked) throw new Error('missing copy')
      const next = copy.data.forkedSessionRef
      expect(await resolveWorkspace(next, 'codex')).toBe(chosen)
      expect(tools.beginTurn).toHaveBeenCalledTimes(1)
      expect(await api.sendMessage(tools.input(next, 'third'))).toMatchObject({ data: { accepted: true } })
      await tools.idle()
      expect(tools.beginTurn).toHaveBeenCalledTimes(2)
      expect(tools.operations.at(-1)?.getCalls().openOrResumeSession).toMatchObject([{ projectFolder: chosen, nativeSessionId: 'native-' + next }])
    } finally {
      host.dispose()
    }
  })

  it.each([
    ['manual reload', 'xm'], ['balance refresh', 'xm'],
    ['manual reload', 'api'], ['balance refresh', 'api'],
  ] as const)('clears the stale first-run warning when a %s recovers models without an online event on %s', async (source, siteId) => {
    const owner = { ...chatOwner, siteId }
    const missing: { readOptionsError?: NativeChatAdapterError } = { readOptionsError: new NativeChatAdapterError('TOOL_NOT_INSTALLED', '尚未安装') }
    const tools = createChatFixture(missing, { currentLease: () => owner })
    const offered = tools.listAccountModels.getMockImplementation()!
    tools.listAccountModels.mockRejectedValue(new NativeChatAdapterError('NETWORK_ERROR', '网络连接失败。'))
    const install = vi.fn(async () => { missing.readOptionsError = undefined })
    const chat = createUiChatHost({
      service: tools.chat, hostedChats: { holdNewTurns: () => () => {}, async quiesce() {}, async dispose() {} } as unknown as HostedChats,
      onInstallationQueueChange: () => () => undefined, onRouteChange: () => () => undefined, onError: vi.fn(),
    })
    let home!: ChatBridgeService
    let firstRun!: FirstRunDomainService
    const { host, getCapturedAdapterOptions } = createHostHarness(tools.root, '1.0', true, {
      chat, accountSessionReady: new Promise<void>(() => undefined),
      registerBridge(bridge) { home = bridge.chat; return () => {} },
      domains: {
        userDataDirectory: tools.root, platform: 'linux', runtimeLog: { log: vi.fn(), exception: vi.fn() },
        readAccountLease: () => owner, nativeChat: tools.chat, whenChatReady: async () => undefined,
        mainWindow: () => null, notifyCustomer: vi.fn(),
        launch: { hadPriorRun: false, currentVersion: '1.0.0', installedRelease: { justUpdated: false } },
        hostOptions: {}, systemService: {
          accountToolSetup: {}, subscribeToolsChanged: () => () => undefined, harnessRuntime: { install },
        },
      } as unknown as NonNullable<UiServicesHostOptions['domains']>,
      createDomains: given => createUiDomainsHost({
        ...given, ipcMain: { handle() {}, removeHandler() {} }, definitions: { firstRun: firstRunDomain },
        factories: {
          firstRun(environment) {
            const runtime = createRegisteredFirstRunRuntime(environment)!
            firstRun = runtime.service
            return runtime
          },
        },
      }),
    })
    try {
      const initial = await firstRun.getState()
      expect(initial).toMatchObject({ data: {
        defaultTool: { effectiveProviderId: 'dsh', notice: 'DeepSeek 暂时无法连接，请稍后重试。' },
        installState: { phase: 'idle', actionHint: 'retry' },
      } })
      expect(install).not.toHaveBeenCalled()
      if (!initial.ok) throw new Error(initial.error.code)
      // 首页分别收到名单、默认提示和安装状态。名单一到就检查，之后每次变化也检查，不能只看最后一帧。
      let { defaultTool, installState } = initial.data
      const initialMessage = defaultTool.notice
      const phases: string[] = []
      const stale: string[] = []
      function observeHome() {
        phases.push(installState.phase)
        if (defaultTool.notice === initialMessage) stale.push('composer')
        if (installState.actionHint === 'retry' || installState.retryable) stale.push('retry')
      }
      const offCatalog = home.subscribe(event => {
        if (event.type === 'providers-changed' && event.snapshot.providers.some(tool => tool.id === 'dsh' && tool.availability === 'not-installed')) observeHome()
      })
      // 等界面真正会收到的两条通知。安装进度要落盘，不能假定一秒钟内写得完。
      const notices: (string | null)[] = []
      const finished = new Promise<void>(resolve => {
        const off = firstRun.subscribe(event => {
          if (event.type === 'default-tool-changed') {
            defaultTool = event.defaultTool
            notices.push(defaultTool.notice)
          }
          if (event.type === 'install-state-changed') installState = event.installState
          if (phases.length) observeHome()
          if (event.type === 'install-state-changed' && ['ready', 'failed'].includes(event.installState.phase)) {
            off()
            resolve()
          }
        })
      })
      tools.listAccountModels.mockImplementation(offered)
      if (source === 'manual reload') {
        expect(await home.listProviders()).toMatchObject({ data: { providers: expect.arrayContaining([
          expect.objectContaining({ id: 'dsh', availability: 'not-installed' }),
        ]) } })
        observeHome()
      } else {
        getCapturedAdapterOptions()!.onBalanceRead?.(owner, {} as never)
      }
      await finished
      offCatalog()
      expect(stale).toEqual([])
      expect(phases[0]).toBe('checking')
      expect(phases.at(-1)).toBe('ready')
      if (source === 'balance refresh') {
        expect(tools.events.some(event => event.type === 'providers-changed'
          && event.snapshot.providers.some(tool => tool.id === 'dsh' && tool.availability === 'not-installed'))).toBe(true)
      }
      expect(notices.at(-1)).toBeNull()
      expect(await firstRun.getState()).toMatchObject({ data: {
        defaultTool: { notice: null }, installState: { providerId: 'dsh', phase: 'ready' },
      } })
      expect(install).toHaveBeenCalledTimes(1)
      expect(tools.beginTurn).not.toHaveBeenCalled()
    } finally {
      await host.prepareToQuit()
      host.dispose()
    }
  })

  it('gives the home page a fresh list of tools when the network is back, not only a fresh balance', async () => {
    const tools = createChatFixture()
    const offered = tools.listAccountModels.getMockImplementation()!
    const cutOff = () => tools.listAccountModels.mockRejectedValue(new NativeChatAdapterError('NETWORK_ERROR', '网络连接失败。'))
    const chat = createUiChatHost({
      service: tools.chat, hostedChats: { toolsChanged() {}, dispose: async () => undefined } as unknown as HostedChats,
      onInstallationQueueChange: () => () => undefined, onRouteChange: () => () => undefined, onError: vi.fn(),
    })
    const { host } = createHostHarness(await makeTempUserDataDir(), '1.0', true, { chat, accountSessionReady: new Promise<void>(() => undefined) })
    const told: string[][] = []
    const unsubscribe = tools.chat.subscribe((event) => {
      if (event.type === 'providers-changed') told.push(event.snapshot.providers.map(({ availability }) => availability))
    })
    // 断着网装一个工具没装成，名单跟着重读了一遍，什么都没读到。
    cutOff()
    await tools.chat.toolsChanged()
    expect(told).toEqual([['unavailable', 'unavailable', 'unavailable']])
    tools.listAccountModels.mockImplementation(offered)
    host.onOnline()
    await vi.waitFor(() => expect(told).toHaveLength(2))
    expect(told[1]).toEqual(['ready', 'ready', 'ready'])
    unsubscribe()
    host.dispose()
  })

  // 一小时里反复断好几次，「重新连上」那一声隔得越来越久；首页的名单又没有「重试」，等不了那么久。
  it('fills the list of tools within minutes after many drops, by the balance that is read anyway', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const tools = createChatFixture()
      const offered = tools.listAccountModels.getMockImplementation()!
      const chat = createUiChatHost({
        service: tools.chat, hostedChats: { toolsChanged() {}, dispose: async () => undefined } as unknown as HostedChats,
        onInstallationQueueChange: () => () => undefined, onRouteChange: () => () => undefined, onError: vi.fn(),
      })
      const { host, getCapturedAdapterOptions } = createHostHarness(await makeTempUserDataDir(), '1.0', true, { chat, accountSessionReady: new Promise<void>(() => undefined) })
      const readBalance = () => getCapturedAdapterOptions()!.onBalanceRead?.({ siteId: 'xm', userId: 314, sessionRevision: 6 }, {} as never)
      let latest: string[] = []
      const unsubscribe = tools.chat.subscribe((event) => {
        if (event.type === 'providers-changed') latest = event.snapshot.providers.map(({ availability }) => availability)
      })
      for (let drop = 0; drop < 6; drop++) {
        tools.listAccountModels.mockRejectedValue(new NativeChatAdapterError('NETWORK_ERROR', '网络连接失败。'))
        await tools.chat.toolsChanged()
        expect(latest).toEqual(['unavailable', 'unavailable', 'unavailable'])
        tools.listAccountModels.mockImplementation(offered)
        // 首页开着时余额一分钟读一次。没有人说「重新连上了」。
        for (let minute = 0; minute < 3; minute++) {
          vi.setSystemTime(Date.now() + 60_000)
          readBalance()
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        await vi.waitFor(() => expect(latest).toEqual(['ready', 'ready', 'ready']), { timeout: 5_000 })
      }
      unsubscribe()
      host.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not stop the chat again when a slow domain finishes after the account change has settled', async () => {
    const calls: string[] = []
    let finish = () => undefined as void
    const slow = new Promise<void>((resolve) => { finish = resolve })
    const { host } = createHostHarness(await makeTempUserDataDir(), '1.0', true, {
      domains: {} as NonNullable<UiServicesHostOptions['domains']>,
      createDomains: vi.fn(() => ({
        beginQuiesce() {}, quiesced: () => slow, onAccountChanged() {}, onTransitionSettled() {}, onOnline() {}, onHomeProviders() {}, onToolNotice() {}, onResumed() {}, onRendererReleased() {},
        activeWork: () => [], prepareToQuit: async () => undefined, resumeAfterAbortedQuit() {}, dispose() {},
      })),
      accountSessionReady: new Promise<void>(() => undefined),
      chat: {
        service: createUnsupportedChatService(),
        getActiveTurnCount: () => 0,
        holdNewTurns: () => { calls.push('hold'); return () => undefined },
        quiesce: async () => { calls.push('quiesce') },
        accountSwitched: async () => { calls.push('switched') },
        onOnline: () => undefined,
        onSiteAnswered: () => undefined,
        dispose: async () => undefined,
      },
    })
    host.onQuiesceBeforePaymentSuspend()
    host.onTransitionSettledBeforePaymentResume()
    const settled = [...calls]
    finish()
    await host.domainsQuiesced()
    expect(calls).toEqual(settled)
    host.dispose()
  })

  it('keeps new messages out while quitting even if the sign-in is renewed meanwhile, and lets them in when quitting is called off', async () => {
    const calls: string[] = []
    const { host } = createHostHarness(await makeTempUserDataDir(), '1.0', true, {
      accountSessionReady: new Promise<void>(() => undefined),
      chat: {
        service: createUnsupportedChatService(),
        getActiveTurnCount: () => 0,
        holdNewTurns: (until) => { calls.push(`hold:${until}`); return () => { calls.push('let-go') } },
        quiesce: async () => { calls.push('quiesce') },
        accountSwitched: async () => { calls.push('switched') },
        onOnline: () => undefined,
        onSiteAnswered: () => undefined,
        dispose: async () => undefined,
      },
    })
    await host.prepareToQuit()
    await host.prepareToQuit()
    expect(calls).toEqual(['hold:released', 'quiesce', 'quiesce'])
    host.onTransitionSettledBeforePaymentResume()
    expect(calls).not.toContain('let-go')
    host.resumeAfterAbortedQuit()
    host.resumeAfterAbortedQuit()
    expect(calls.filter((call) => call === 'let-go')).toHaveLength(1)
    host.dispose()
  })
})

// 点「重启并安装」，在 Windows 授权框点了「否」：星芒没退，停下的都要接着干活。各领域那一层是真的，只有对话和领域自己是假的。
describe('quitting for an update that is called off', () => {
  type Person = { readonly siteId: 'xm'; readonly userId: number; readonly sessionRevision: number }

  async function openApp(overrides: Partial<UiDomainRuntime<object>> = {}) {
    let person: Person | null = { siteId: 'xm', userId: 7, sessionRevision: 1 }
    let letChatGo = (): void => undefined
    let holdChat = false
    const calls: string[] = []
    let environment!: UiDomainEnvironment
    let listProjects!: ChatBridgeService['listProjects']
    let status!: ChatBridgeService['getConversationStatus']
    let emit!: Parameters<ChatBridgeService['subscribe']>[0]
    const who = (): string => String(environment.captureAccount()?.lease.userId ?? '没有人')
    const createDomains: typeof createUiDomainsHost = (given) => createUiDomainsHost({
      ...given,
      ipcMain: { handle: () => undefined, removeHandler: () => undefined },
      definitions: { example: exampleDomain },
      factories: {
        example(own) {
          environment = own
          const service = { listItems: vi.fn(), addItem: vi.fn(), startImport: vi.fn(), getHelpText: vi.fn(), subscribe: () => () => undefined }
          return {
            service,
            prepareToQuit() { calls.push('领域停下') },
            quitAborted() { calls.push(`领域接着干活:${who()}`) },
            dispose() { calls.push('领域关掉') },
            ...overrides,
          }
        },
      },
    })
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const directory = await makeTempUserDataDir()
    const { host } = createHostHarness(directory, '1.0', true, {
      runtimeLog,
      accountClient: {
        ...createFakeAccountClient(),
        getSessionRevision: () => person?.sessionRevision ?? 0,
        getSessionState: () => ({ authenticated: person !== null, account: person && { userId: person.userId } }) as never,
      },
      createDomains,
      registerBridge(options) {
        listProjects = options.chat.listProjects
        status = options.chat.getConversationStatus
        return () => {}
      },
      domains: { runtimeLog, readAccountLease: () => person, accountSessionReady: new Promise<void>(() => undefined) } as unknown as NonNullable<UiServicesHostOptions['domains']>,
      accountSessionReady: new Promise<void>(() => undefined),
      chat: {
        service: {
          ...createUnsupportedChatService(),
          subscribe(listener) { emit = listener; return () => {} },
        },
        getActiveTurnCount: () => 0,
        holdNewTurns: (until) => { calls.push('对话不收新的'); return () => { calls.push(`对话可以收了:${until}`) } },
        quiesce: async () => { calls.push('对话停下') },
        accountSwitched: async () => {
          if (holdChat) await new Promise<void>((resolve) => { letChatGo = resolve })
          calls.push('对话放开')
        },
        onOnline: () => undefined,
        onSiteAnswered: () => undefined,
        dispose: async () => undefined,
      },
    })
    return {
      host, calls, runtimeLog, listProjects, status, directory,
      answer() {
        emit({
          type: 'turn-completed', sessionRevision: 1, conversationId: 'c1', turnId: 't1',
          message: { messageId: 'm1', turnId: 't1', role: 'assistant', content: 'done', status: 'completed', createdAt: '2026-01-01T00:00:00.000Z' },
          contextUsage: { status: 'unknown', reason: 'provider-unreported' },
        })
      },
      back: () => calls.filter((call) => call.startsWith('领域接着干活')),
      settle: () => new Promise((resolve) => { setTimeout(resolve, 20) }),
      slowChat() { holdChat = true },
      letChatGo: () => letChatGo(),
      beginSwitch() {
        host.onQuiesceBeforePaymentSuspend()
      },
      finishSwitch(next: Person | null) {
        person = next
        host.onAccountChanged()
        host.onTransitionSettledBeforePaymentResume()
      },
    }
  }

  it.each(['switch', 'quit'])('drains an answer before finishing a %s while the renderer stays paused', async action => {
    const app = await openApp()
    const write = safeData.writeAtomicSafeUtf8File
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let staged!: () => void
    const writing = new Promise<void>(resolve => { staged = resolve })
    const spy = vi.spyOn(safeData, 'writeAtomicSafeUtf8File').mockImplementation(async (file, ...args) => {
      await write(file, ...args)
      if (path.basename(file) === 'read-times.json') {
        staged()
        await held
      }
    })
    try {
      if (action === 'switch') app.beginSwitch()
      app.answer()
      const done = action === 'switch' ? app.host.domainsQuiesced() : app.host.prepareToQuit()
      expect(await app.status()).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
      expect(await Promise.race([writing.then(() => 'writing'), done.then(() => 'finished')])).toBe('writing')
      release()
      await done
      app.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 2 })
      const reads = createChatReadStore(app.directory)
      expect((await reads.read({ siteId: 'xm', userId: 7, sessionRevision: 1 })).get('c1')?.turnId).toBe('t1')
      expect((await reads.read({ siteId: 'xm', userId: 8, sessionRevision: 2 })).size).toBe(0)
    } finally {
      release()
      spy.mockRestore()
      app.host.dispose()
    }
  })

  it('invalidates status queries before chat has stopped, including a switch back to the same login', async () => {
    const app = await openApp()
    try {
      const pending = app.status()
      app.beginSwitch()
      expect(await app.status()).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
      app.finishSwitch({ siteId: 'xm', userId: 7, sessionRevision: 1 })
      expect(await pending).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
      expect(await app.status()).toMatchObject({ ok: true, data: { items: [] } })
      app.beginSwitch()
      app.finishSwitch(null)
      expect(await app.status()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
    } finally {
      app.host.dispose()
    }
  })

  it('invalidates sidebar reads immediately on switch, even before chat has stopped', async () => {
    const app = await openApp()
    try {
      const pending = app.listProjects()
      app.beginSwitch()
      expect(await app.listProjects()).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
      app.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 2 })
      expect(await pending).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
      expect(await app.listProjects()).toEqual({ ok: true, data: { items: [], hasMore: false, nextCursor: null } })
      app.beginSwitch()
      app.finishSwitch(null)
      expect(await app.listProjects()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    } finally {
      app.host.dispose()
    }
  })

  it('tells every domain to go on, once, and only after the chat takes messages again', async () => {
    const app = await openApp()
    app.slowChat()
    await app.host.prepareToQuit()
    expect(app.calls).toEqual(['对话不收新的', '对话停下', '领域停下'])
    app.host.resumeAfterAbortedQuit()
    app.host.resumeAfterAbortedQuit()
    await app.settle()
    expect(app.back()).toEqual([])
    app.letChatGo()
    await vi.waitFor(() => expect(app.calls.slice(3)).toEqual(['对话可以收了:released', '对话放开', '领域接着干活:7']))
    await app.settle()
    expect(app.back()).toHaveLength(1)
    app.host.dispose()
  })

  it('waits for a domain that was still stopping when the two seconds were over', async () => {
    let finish = (): void => undefined
    const app = await openApp({ prepareToQuit: () => new Promise<void>((resolve) => { finish = resolve }) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const quitting = app.host.prepareToQuit()
      await vi.advanceTimersByTimeAsync(2_000)
      await quitting
      app.host.resumeAfterAbortedQuit()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(app.back()).toEqual([])
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(app.back()).toEqual(['领域接着干活:7'])
    } finally {
      vi.useRealTimers()
    }
    app.host.dispose()
  })

  it('goes on once after quitting twice in a row, and not at all while the second try is still under way', async () => {
    const finishes: Array<() => void> = []
    const app = await openApp({ prepareToQuit: () => new Promise<void>((resolve) => { finishes.push(resolve) }) })
    const first = app.host.prepareToQuit()
    app.host.resumeAfterAbortedQuit()
    // 第一次还没停完，客户又点了一次「重启并安装」。
    const second = app.host.prepareToQuit()
    finishes[0]()
    await first
    await app.settle()
    expect(app.back()).toEqual([])
    app.host.resumeAfterAbortedQuit()
    await app.settle()
    expect(app.back()).toEqual([])
    finishes[1]()
    await second
    await vi.waitFor(() => expect(app.back()).toEqual(['领域接着干活:7']))

    // 连着准备两次，只撤回一次也够。
    app.calls.length = 0
    const both = [app.host.prepareToQuit(), app.host.prepareToQuit()]
    app.host.resumeAfterAbortedQuit()
    finishes[2]()
    await app.settle()
    expect(app.back()).toEqual([])
    finishes[3]()
    await Promise.all(both)
    await vi.waitFor(() => expect(app.back()).toEqual(['领域接着干活:7']))
    app.host.dispose()
  })

  it('goes on for whoever is signed in by then, and opens nothing in the middle of an account change', async () => {
    const app = await openApp()
    await app.host.prepareToQuit()
    app.beginSwitch()
    app.host.resumeAfterAbortedQuit()
    await app.settle()
    // 换到一半：对话不放开，领域也不接着干活。
    expect(app.calls).not.toContain('对话放开')
    expect(app.back()).toEqual([])
    app.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    await vi.waitFor(() => expect(app.calls.slice(-2)).toEqual(['对话放开', '领域接着干活:8']))

    // 等的时候退出了登录：照样说一声，领域看到没有人就停着。
    app.calls.length = 0
    await app.host.prepareToQuit()
    app.beginSwitch()
    app.finishSwitch(null)
    app.host.resumeAfterAbortedQuit()
    await vi.waitFor(() => expect(app.back()).toEqual(['领域接着干活:没有人']))
    expect(app.calls).not.toContain('对话放开')
    app.host.dispose()
  })

  it('stops everything again when the app really quits later, and tells nobody to go on once it is closed', async () => {
    const app = await openApp()
    await app.host.prepareToQuit()
    app.host.resumeAfterAbortedQuit()
    await vi.waitFor(() => expect(app.back()).toHaveLength(1))
    app.calls.length = 0
    await app.host.prepareToQuit()
    app.host.dispose()
    app.host.resumeAfterAbortedQuit()
    await app.settle()
    expect(app.calls).toEqual(['对话不收新的', '对话停下', '领域停下', '领域关掉', '对话可以收了:released'])

    // 撤回以后对话还没放开，软件就关了。
    const closing = await openApp()
    closing.slowChat()
    await closing.host.prepareToQuit()
    closing.host.resumeAfterAbortedQuit()
    closing.host.dispose()
    closing.letChatGo()
    await closing.settle()
    expect(closing.back()).toEqual([])
  })
})
