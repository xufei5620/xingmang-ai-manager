import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk, type ChatProviderCatalogSnapshot } from '../../core/index'
import type { XingmangUiBridgeApi } from './bridge'
import { HostApp } from './HostApp'
import { createInitialHostState, mountHostSession, resetAccountScope, type HostUiState } from './host-state'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function unsupportedResult<T>() {
  return Promise.resolve(uiErr('UNSUPPORTED', '当前版本尚未接入')) as Promise<never>
}

function createCatalogSnapshotFixture(providerId: string, modelId: string): ChatProviderCatalogSnapshot {
  return {
    lease: null,
    defaultProviderId: providerId,
    missingDefaultProviderNotice: null,
    attachmentLimits: {
      maxCount: 5,
      maxSingleFileBytes: 1024 * 1024,
      maxTotalBytes: 4 * 1024 * 1024,
      allowedKinds: ['image', 'text', 'file'],
    },
    defaultProjectFolder: {
      folderId: 'default',
      displayName: '默认工作区',
      isDefaultWorkspace: true,
    },
    refreshedAt: '2026-12-26T00:00:00.000Z',
    providers: [
      {
        id: providerId,
        displayName: providerId.toUpperCase(),
        homepageFeatured: true,
        availability: 'ready',
        models: [
          {
            id: modelId,
            displayName: modelId,
            isDefault: true,
            supportsImages: true,
            supportsReasoningEffort: true,
            reasoningEfforts: [{ id: 'medium', displayName: '中', isDefault: true }],
            defaultReasoningEffort: 'medium',
          },
        ],
        permissionSupport: { supported: true, modes: ['ask'], defaultMode: 'ask' },
        interactionModeSupport: { supported: true, modes: ['default'], defaultMode: 'default' },
        fastModeSupport: { supported: false },
        compactionSupport: { supported: false },
        skillSupport: { supported: false, unsupportedReason: '暂不支持' },
        billingSource: {
          activeSource: 'xingmang-account',
          ownCredentialConfigured: false,
          availableSources: [
            {
              kind: 'xingmang-account',
              displayName: '星芒账号',
              configured: true,
              available: true,
              supportStatus: 'supported',
            },
          ],
        },
        nativeAppAccess: {
          storageDirectoryKind: 'tool-native-home',
          nativeDesktopVisibility: 'visible',
          nativeCliResumeVisibility: 'visible',
          canForkToCli: false,
          canOpenNativeDesktopApp: false,
        },
      },
    ],
  }
}

describe('panels 1.0 host entry', () => {
  it('waits until initial reads settle before calling window.reportReady', async () => {
    const stateDeferred = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['window']['getState']>>>()
    const sessionDeferred = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['account']['getSession']>>>()
    const reportReady = vi.fn(async () => uiOk({ recorded: true as const }))
    const frameHolder: { callback: (() => void) | null } = { callback: null }

    const listeners = {
      window: new Set<(event: never) => void>(),
      account: new Set<(event: never) => void>(),
      billing: new Set<(event: never) => void>(),
      chat: new Set<(event: never) => void>(),
    }

    const bridge = {
      window: {
        getState: () => stateDeferred.promise,
        minimize: async () => uiOk({ minimized: true as const }),
        toggleMaximize: async () => uiOk({ maximized: true }),
        close: async () => uiOk({ closed: true as const }),
        reportReady,
        subscribe: (fn: (event: never) => void) => {
          listeners.window.add(fn)
          return () => listeners.window.delete(fn)
        },
      },
      account: {
        getSession: () => sessionDeferred.promise,
        subscribe: (fn: (event: never) => void) => {
          listeners.account.add(fn)
          return () => listeners.account.delete(fn)
        },
      },
      billing: {
        getBalance: () => unsupportedResult(),
        subscribe: (fn: (event: never) => void) => {
          listeners.billing.add(fn)
          return () => listeners.billing.delete(fn)
        },
      },
      chat: {
        listProviders: () => unsupportedResult(),
        subscribe: (fn: (event: never) => void) => {
          listeners.chat.add(fn)
          return () => listeners.chat.delete(fn)
        },
      },
    } as unknown as XingmangUiBridgeApi

    let state: HostUiState = createInitialHostState()
    const dispose = mountHostSession(bridge, {
      updateState(updater) {
        state = updater(state)
      },
      scheduleReadyFrame(cb) {
        frameHolder.callback = cb
        return () => {
          frameHolder.callback = null
        }
      },
    })

    await flushMicrotasks()
    expect(reportReady).not.toHaveBeenCalled()

    stateDeferred.resolve(uiOk({ platform: 'windows', maximized: true, theme: 'dark' }))
    await flushMicrotasks()
    expect(reportReady).not.toHaveBeenCalled()

    sessionDeferred.resolve(uiErr('UNSUPPORTED', '尚未接入'))
    await flushMicrotasks()
    expect(state.platform).toBe('windows')
    expect(state.maximized).toBe(true)
    expect(state.theme).toBe('dark')
    expect(state.accountName).toBe('未登录')
    expect(state.balance).toBeNull()
    expect(state.providers).toEqual([])

    expect(reportReady).not.toHaveBeenCalled()
    expect(frameHolder.callback).not.toBeNull()
    frameHolder.callback?.()
    await flushMicrotasks()
    expect(reportReady).toHaveBeenCalledTimes(1)
    expect(reportReady).toHaveBeenCalledWith({ busy: false, work: [] })

    dispose()
    expect(listeners.window.size).toBe(0)
    expect(listeners.account.size).toBe(0)
    expect(listeners.billing.size).toBe(0)
    expect(listeners.chat.size).toBe(0)
  })

  it('keeps the page of the same person when a login attempt changes nothing but the revision', () => {
    const current: HostUiState = { ...createInitialHostState(), accountName: '甲', authenticated: true, accountUserId: 7, accountSiteId: 'xm', sessionRevision: 1 }
    const lease = { siteId: 'xm' as const, userId: 7, sessionRevision: 2 }
    expect(resetAccountScope(current, lease)).toEqual({ ...current, sessionRevision: 2 })
    // 两个站的用户编号会撞上，同号不同站是另一个人。
    expect(resetAccountScope(current, { ...lease, siteId: 'api' })).toMatchObject({ authenticated: false, accountUserId: null, accountSiteId: null })
    expect(resetAccountScope(current, { ...lease, userId: 8 })).toMatchObject({ authenticated: false, accountUserId: null })
    expect(resetAccountScope(current, null)).toMatchObject({ authenticated: false, accountUserId: null })
  })

  it('clears account name and balance on account-scope-reset and updates window controls for maximized state', async () => {
    const callbacks: {
      account: ((event: unknown) => void) | null
      window: ((event: unknown) => void) | null
    } = {
      account: null,
      window: null,
    }

    const bridge = {
      window: {
        getState: async () => uiOk({ platform: 'windows' as const, maximized: false, theme: 'light' as const }),
        minimize: async () => uiOk({ minimized: true as const }),
        toggleMaximize: async () => uiOk({ maximized: true }),
        close: async () => uiOk({ closed: true as const }),
        reportReady: async () => uiOk({ recorded: true as const }),
        subscribe: (fn: (event: unknown) => void) => {
          callbacks.window = fn
          return () => {
            callbacks.window = null
          }
        },
      },
      account: {
        getSession: async () => uiOk({
          authenticated: true,
          sessionRevision: 3,
          lease: null,
          account: { userId: 7, username: 'member', displayName: '客户甲', group: 'default' },
          restoring: null,
          expiredNotice: null,
          pendingTwoFactor: null,
          pendingNewPasswordSetup: false,
          sessionOnly: false,
          capabilities: {
            accountKind: 'xingmang' as const,
            supportsPasswordLogin: true,
            supportsVerificationCodeLogin: false,
            supportsRegistration: true,
            requiresRegistrationEmailCode: false,
            supportsPasswordReset: true,
            supportsTwoFactorLogin: true,
            supportsSavedAccountSwitch: true,
            supportsDisplayNameUpdate: true,
            supportsChangePassword: true,
            supportsPersistentSession: true,
            supportsRememberLogin: true,
            supportsLoginDevices: true,
            passwordMinLength: 8,
            passwordMaxLength: 64,
          },
        }),
        subscribe: (fn: (event: unknown) => void) => {
          callbacks.account = fn
          return () => {
            callbacks.account = null
          }
        },
      },
      billing: {
        getBalance: async () => uiOk({
          siteId: 'xm' as const,
          quota: 1_250_000,
          usedQuota: 0,
          quotaPerUnit: 500_000,
          quotaDisplayType: 'USD',
          usdExchangeRate: 1,
          displayAmount: 2.5,
        }),
        subscribe: () => () => undefined,
      },
      chat: {
        listProviders: () => unsupportedResult(),
        subscribe: () => () => undefined,
      },
    } as unknown as XingmangUiBridgeApi

    let state = createInitialHostState()
    const dispose = mountHostSession(bridge, {
      updateState(updater) {
        state = updater(state)
      },
      scheduleReadyFrame(cb) {
        cb()
        return () => undefined
      },
    })

    await flushMicrotasks()
    expect(state.accountName).toBe('客户甲')
    expect(state.balance).toBe('2.50')

    callbacks.window?.({
      type: 'state-changed',
      state: { platform: 'windows', maximized: true, theme: 'light' },
    })
    expect(state.maximized).toBe(true)

    callbacks.account?.({ type: 'account-scope-reset', sessionRevision: 4, lease: null })
    expect(state.accountName).toBe('未登录')
    expect(state.authenticated).toBe(false)
    expect(state.balance).toBeNull()

    const html = renderToStaticMarkup(<HostApp bridge={null} initialState={state} />)
    expect(html).toContain('想做什么，交给星芒')
    expect(html).toContain('未登录')
    expect(html).toContain('aria-label="还原"')
    expect(html).not.toContain('Alex')
    expect(html).not.toContain('陶艺课预约')

    dispose()
  })

  it('keeps newer maximized window state when a delayed balance bootstrap settles', async () => {
    const stateDeferred = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['window']['getState']>>>()
    const balanceDeferred = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['billing']['getBalance']>>>()
    const listeners: { window: ((event: unknown) => void) | null } = { window: null }

    const bridge = {
      window: {
        getState: () => stateDeferred.promise,
        minimize: async () => uiOk({ minimized: true as const }),
        toggleMaximize: async () => uiOk({ maximized: true }),
        close: async () => uiOk({ closed: true as const }),
        reportReady: async () => uiOk({ recorded: true as const }),
        subscribe: (fn: (event: unknown) => void) => {
          listeners.window = fn
          return () => {
            listeners.window = null
          }
        },
      },
      account: { getSession: () => unsupportedResult(), subscribe: () => () => undefined },
      billing: { getBalance: () => balanceDeferred.promise, subscribe: () => () => undefined },
      chat: { listProviders: () => unsupportedResult(), subscribe: () => () => undefined },
    } as unknown as XingmangUiBridgeApi

    let state = createInitialHostState()
    const dispose = mountHostSession(bridge, {
      updateState(updater) {
        state = updater(state)
      },
      scheduleReadyFrame(cb) {
        cb()
        return () => undefined
      },
    })

    stateDeferred.resolve(uiOk({ platform: 'windows', maximized: false, theme: 'light' }))
    await flushMicrotasks()
    expect(state.maximized).toBe(false)

    // 余额仍挂起时用户最大化窗口，随后余额落定不得把窗口状态盖回非最大化。
    listeners.window?.({
      type: 'state-changed',
      state: { platform: 'windows', maximized: true, theme: 'dark' },
    })
    expect(state.maximized).toBe(true)
    expect(state.theme).toBe('dark')

    balanceDeferred.resolve(uiOk({
      siteId: 'xm',
      quota: 5_000_000,
      usedQuota: 0,
      quotaPerUnit: 500_000,
      quotaDisplayType: 'USD',
      usdExchangeRate: 1,
      displayAmount: 10,
    }))
    await flushMicrotasks()

    expect(state.maximized).toBe(true)
    expect(state.theme).toBe('dark')
    expect(state.balance).toBe('10.00')
    dispose()
  })

  it('discards stale account, balance, and provider bootstrap results after logout while balance is pending', async () => {
    const sessionDeferred = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['account']['getSession']>>>()
    const balanceDeferred = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['billing']['getBalance']>>>()
    const providersDeferred = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['chat']['listProviders']>>>()
    const listeners: { account: ((event: unknown) => void) | null } = { account: null }

    const bridge = {
      window: {
        getState: async () => uiOk({ platform: 'windows' as const, maximized: false, theme: 'light' as const }),
        reportReady: async () => uiOk({ recorded: true as const }),
        subscribe: () => () => undefined,
      },
      account: {
        getSession: () => sessionDeferred.promise,
        subscribe: (fn: (event: unknown) => void) => {
          listeners.account = fn
          return () => {
            listeners.account = null
          }
        },
      },
      billing: {
        getBalance: () => balanceDeferred.promise,
        subscribe: () => () => undefined,
      },
      chat: {
        listProviders: () => providersDeferred.promise,
        subscribe: () => () => undefined,
      },
    } as unknown as XingmangUiBridgeApi

    let state = createInitialHostState()
    const dispose = mountHostSession(bridge, {
      updateState(updater) {
        state = updater(state)
      },
      scheduleReadyFrame: () => () => undefined,
    })

    // 账号/余额/模型首屏请求尚未回来时先触发退出或切号重置，随后旧结果全部晚到均须作废。
    listeners.account?.({ type: 'account-scope-reset', sessionRevision: 2, lease: null })

    sessionDeferred.resolve(uiOk({
      authenticated: true,
      sessionRevision: 1,
      lease: null,
      account: { userId: 9, username: 'old', displayName: '旧账号', group: 'default' },
      restoring: null,
      expiredNotice: null,
      pendingTwoFactor: null,
      pendingNewPasswordSetup: false,
      sessionOnly: false,
      capabilities: {
        accountKind: 'xingmang' as const,
        supportsPasswordLogin: true,
        supportsVerificationCodeLogin: false,
        supportsRegistration: true,
        requiresRegistrationEmailCode: false,
        supportsPasswordReset: true,
        supportsTwoFactorLogin: true,
        supportsSavedAccountSwitch: true,
        supportsDisplayNameUpdate: true,
        supportsChangePassword: true,
        supportsPersistentSession: true,
        supportsRememberLogin: true,
        supportsLoginDevices: true,
        passwordMinLength: 8,
        passwordMaxLength: 64,
      },
    }))
    balanceDeferred.resolve(uiOk({
      siteId: 'xm',
      quota: 5_000_000,
      usedQuota: 0,
      quotaPerUnit: 500_000,
      quotaDisplayType: 'USD',
      usdExchangeRate: 1,
      displayAmount: 10,
    }))
    providersDeferred.resolve(uiOk(createCatalogSnapshotFixture('claude', 'sonnet')))
    await flushMicrotasks()

    expect(state.authenticated).toBe(false)
    expect(state.accountName).toBe('未登录')
    expect(state.balance).toBeNull()
    expect(state.providers).toEqual([])
    expect(state.providerId).toBe('')
    dispose()
  })

  it('never lets delayed window.getState or chat.listProviders overwrite newer domain subscription events', async () => {
    const slowWindow = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['window']['getState']>>>()
    const slowListeners: { window: ((event: unknown) => void) | null } = { window: null }
    const slowBridge = {
      window: {
        getState: () => slowWindow.promise,
        reportReady: async () => uiOk({ recorded: true as const }),
        subscribe: (fn: (event: unknown) => void) => {
          slowListeners.window = fn
          return () => {
            slowListeners.window = null
          }
        },
      },
      account: { getSession: () => unsupportedResult(), subscribe: () => () => undefined },
      billing: { getBalance: () => unsupportedResult(), subscribe: () => () => undefined },
      chat: { listProviders: () => unsupportedResult(), subscribe: () => () => undefined },
    } as unknown as XingmangUiBridgeApi

    let slowState = createInitialHostState()
    const disposeSlow = mountHostSession(slowBridge, {
      updateState(updater) {
        slowState = updater(slowState)
      },
      scheduleReadyFrame: () => () => undefined,
    })

    slowListeners.window?.({
      type: 'state-changed',
      state: { platform: 'windows', maximized: true, theme: 'dark' },
    })
    slowWindow.resolve(uiOk({ platform: 'windows', maximized: false, theme: 'light' }))
    await flushMicrotasks()

    expect(slowState.maximized).toBe(true)
    expect(slowState.theme).toBe('dark')
    disposeSlow()

    // chat.listProviders 晚于 providers-changed 返回时，不得覆盖最新模型目录。
    const chatDeferred = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['chat']['listProviders']>>>()
    const chatListeners: { chat: ((event: unknown) => void) | null } = { chat: null }
    const chatBridge = {
      ...slowBridge,
      window: {
        getState: () => unsupportedResult(),
        reportReady: async () => uiOk({ recorded: true as const }),
        subscribe: () => () => undefined,
      },
      chat: {
        listProviders: () => chatDeferred.promise,
        subscribe: (fn: (event: unknown) => void) => {
          chatListeners.chat = fn
          return () => {
            chatListeners.chat = null
          }
        },
      },
    } as unknown as XingmangUiBridgeApi

    let chatState = createInitialHostState()
    const disposeChat = mountHostSession(chatBridge, {
      updateState(updater) {
        chatState = updater(chatState)
      },
      scheduleReadyFrame: () => () => undefined,
    })

    chatListeners.chat?.({
      type: 'providers-changed',
      sessionRevision: 1,
      snapshot: createCatalogSnapshotFixture('codex', 'gpt-5'),
    })
    chatDeferred.resolve(uiOk(createCatalogSnapshotFixture('claude', 'sonnet')))
    await flushMicrotasks()

    expect(chatState.providerId).toBe('codex')
    expect(chatState.providers.map((provider) => provider.id)).toEqual(['codex'])
    disposeChat()

    // billing/account 触发 account-scope-reset 后，晚到的 chat.listProviders 不得回填旧模型列表。
    const resetChatDeferred = createDeferred<Awaited<ReturnType<XingmangUiBridgeApi['chat']['listProviders']>>>()
    const resetBillingListeners: { billing: ((event: unknown) => void) | null } = { billing: null }
    const resetChatBridge = {
      ...chatBridge,
      billing: {
        getBalance: () => unsupportedResult(),
        subscribe: (fn: (event: unknown) => void) => {
          resetBillingListeners.billing = fn
          return () => {
            resetBillingListeners.billing = null
          }
        },
      },
      chat: {
        listProviders: () => resetChatDeferred.promise,
        subscribe: () => () => undefined,
      },
    } as unknown as XingmangUiBridgeApi

    let resetChatState = createInitialHostState()
    const disposeResetChat = mountHostSession(resetChatBridge, {
      updateState(updater) {
        resetChatState = updater(resetChatState)
      },
      scheduleReadyFrame: () => () => undefined,
    })

    resetBillingListeners.billing?.({ type: 'account-scope-reset', sessionRevision: 3, lease: null })
    resetChatDeferred.resolve(uiOk(createCatalogSnapshotFixture('claude', 'sonnet')))
    await flushMicrotasks()

    expect(resetChatState.providerId).toBe('')
    expect(resetChatState.providers).toEqual([])
    disposeResetChat()
  })

  it('applies dark theme and maximized state immediately from window.getState while balance never resolves', async () => {
    const reportReady = vi.fn(async () => uiOk({ recorded: true as const }))
    const bridge = {
      window: {
        getState: async () => uiOk({ platform: 'windows' as const, maximized: true, theme: 'dark' as const }),
        reportReady,
        subscribe: () => () => undefined,
      },
      account: { getSession: () => unsupportedResult(), subscribe: () => () => undefined },
      billing: { getBalance: () => new Promise<never>(() => undefined), subscribe: () => () => undefined },
      chat: { listProviders: () => unsupportedResult(), subscribe: () => () => undefined },
    } as unknown as XingmangUiBridgeApi

    let state = createInitialHostState('?theme=light')
    const dispose = mountHostSession(bridge, {
      updateState(updater) {
        state = updater(state)
      },
      scheduleReadyFrame(cb) {
        cb()
        return () => undefined
      },
    })

    await flushMicrotasks()
    expect(state.theme).toBe('dark')
    expect(state.maximized).toBe(true)
    expect(reportReady).not.toHaveBeenCalled()
    dispose()
  })
})
