import { describe, expect, it, vi } from 'vitest'
import { passwordChangeUnconfirmedMessage } from '../../../../electron/password-change-unconfirmed'
import { passwordChangeUnconfirmedNotice } from '../account/account-center'
import { runAccountPasswordChange } from '../account/AccountSecurity'
import { shouldReloadSignedInAccount } from '../../pages-account'
import { createVoluntaryLogoutTracker, sessionEndedNotice } from './voluntary-logout'

describe('voluntary-logout and password change session flow', () => {
  it('suppresses the session-ended warning during an explicit logout and restores it afterwards', async () => {
    const tracker = createVoluntaryLogoutTracker()
    let seenDuringLogout = false

    await tracker.runLogout(async () => {
      seenDuringLogout = tracker.consumeExpectedLogout()
    })

    expect(seenDuringLogout).toBe(true)
    expect(tracker.consumeExpectedLogout()).toBe(false)
  })

  it('recognizes Sub2API password-change sign-out emitted before IPC resolution and skips signed-out reloads', async () => {
    const tracker = createVoluntaryLogoutTracker()
    const onClose = vi.fn()
    const onChanged = vi.fn()
    const onLoggedOut = vi.fn()
    const warn = vi.fn()
    let expectedSignOut = false

    await runAccountPasswordChange({
      historical: true,
      form: {
        originalPassword: 'old-password-1',
        password: 'new-password-2',
        confirmPassword: 'new-password-2',
      },
      changePassword: async () => {
        expectedSignOut = tracker.consumeExpectedLogout()
        return { changed: true }
      },
      onClose,
      onChanged,
      onLoggedOut,
      warn,
      tracker,
    })

    expect(expectedSignOut).toBe(true)
    expect(onClose).toHaveBeenCalledOnce()
    expect(onChanged).not.toHaveBeenCalled()
    expect(onLoggedOut).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(tracker.consumeExpectedLogout()).toBe(false)
  })

  it('suppresses a slightly delayed Sub2API sign-out event arriving right after password-change resolution', async () => {
    const tracker = createVoluntaryLogoutTracker()
    const onClose = vi.fn()
    const onChanged = vi.fn()
    const onLoggedOut = vi.fn()
    const warn = vi.fn()

    await runAccountPasswordChange({
      historical: true,
      form: {
        originalPassword: 'old-password-1',
        password: 'new-password-2',
        confirmPassword: 'new-password-2',
      },
      changePassword: async () => ({ changed: true }),
      onClose,
      onChanged,
      onLoggedOut,
      warn,
      tracker,
    })

    expect(onClose).toHaveBeenCalledOnce()
    expect(onChanged).not.toHaveBeenCalled()
    expect(onLoggedOut).toHaveBeenCalledOnce()
    expect(warn).not.toHaveBeenCalled()
    // The trailing session-changed broadcast is consumed once and then cleared.
    expect(tracker.consumeExpectedLogout()).toBe(true)
    expect(tracker.consumeExpectedLogout()).toBe(false)
  })

  it('keeps Xingmang solov accounts signed in and refreshes account state in place', async () => {
    const tracker = createVoluntaryLogoutTracker()
    const onClose = vi.fn()
    const onChanged = vi.fn()
    const onLoggedOut = vi.fn()
    const warn = vi.fn()

    await runAccountPasswordChange({
      historical: false,
      form: {
        originalPassword: 'old-password-1',
        password: 'new-password-2',
        confirmPassword: 'new-password-2',
      },
      changePassword: async () => ({ changed: true }),
      onClose,
      onChanged,
      onLoggedOut,
      warn,
      tracker,
    })

    expect(onClose).toHaveBeenCalledOnce()
    expect(onChanged).toHaveBeenCalledOnce()
    expect(onLoggedOut).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(tracker.consumeExpectedLogout()).toBe(false)
  })

  it('surfaces a warning toast when password change fails while the session also ended', async () => {
    const tracker = createVoluntaryLogoutTracker()
    const warn = vi.fn()

    await expect(runAccountPasswordChange({
      historical: true,
      form: {
        originalPassword: 'old-password-1',
        password: 'new-password-2',
        confirmPassword: 'new-password-2',
      },
      changePassword: async () => {
        expect(tracker.consumeExpectedLogout()).toBe(true)
        throw new Error('登录已失效，请重新登录')
      },
      onClose: vi.fn(),
      onChanged: vi.fn(),
      warn,
      tracker,
    })).rejects.toThrow('登录已失效，请重新登录')

    expect(warn).toHaveBeenCalledExactlyOnceWith(sessionEndedNotice)

    warn.mockClear()
    await expect(runAccountPasswordChange({
      historical: true,
      form: {
        originalPassword: 'old-password-1',
        password: 'new-password-2',
        confirmPassword: 'new-password-2',
      },
      changePassword: async () => {
        expect(tracker.consumeExpectedLogout()).toBe(true)
        throw new Error(passwordChangeUnconfirmedMessage)
      },
      onClose: vi.fn(),
      onChanged: vi.fn(),
      warn,
      tracker,
    })).rejects.toThrow(passwordChangeUnconfirmedNotice)

    expect(warn).toHaveBeenCalledExactlyOnceWith(passwordChangeUnconfirmedNotice)
  })

  it.each(['success', 'failure'] as const)('does not pass a late %s or delayed logout through to the next login', async outcome => {
    const tracker = createVoluntaryLogoutTracker()
    const notify = vi.fn()
    const request = runAccountPasswordChange({
      historical: true,
      form: { originalPassword: 'old-password-1', password: 'new-password-2', confirmPassword: 'new-password-2' },
      changePassword: async () => {
        expect(tracker.consumeExpectedLogout()).toBe(true)
        tracker.startLogin()
        if (outcome === 'failure') throw new Error('请求超时')
        return { changed: true }
      },
      current: () => false, signedOut: notify, onClose: notify, onChanged: notify, onLoggedOut: notify, warn: notify, tracker,
    })
    if (outcome === 'failure') await expect(request).rejects.toThrow()
    else await request
    expect(notify).not.toHaveBeenCalled()
    expect(tracker.consumeExpectedLogout()).toBe(false)
  })

  it('does not let the previous logout release a new login’s pending logout', async () => {
    const tracker = createVoluntaryLogoutTracker()
    let finish = () => {}
    const old = tracker.runLogout(() => new Promise<void>(resolve => { finish = resolve }))
    tracker.startLogin()
    expect(tracker.consumeExpectedLogout()).toBe(false)
    await tracker.runLogout(async () => {
      finish()
      await old
      expect(tracker.consumeExpectedLogout()).toBe(true)
    })
    expect(tracker.consumeExpectedLogout()).toBe(false)
  })

  it('does not reload signed-in account details once the shell session is signed out', () => {
    expect(shouldReloadSignedInAccount(undefined)).toBe(true)
    expect(shouldReloadSignedInAccount({ authenticated: true, account: { userId: 9, username: 'alice', group: 'default', role: 1, quota: 0, usedQuota: 0 } })).toBe(true)
    expect(shouldReloadSignedInAccount({ authenticated: false, account: null })).toBe(false)
  })
})
