import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk } from '../../core/index'
import type { XingmangUiBridgeApi } from './bridge'
import { HostApp } from './HostApp'
import { createInitialHostState, mountHostSession, type HostUiState } from './host-state'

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
})
