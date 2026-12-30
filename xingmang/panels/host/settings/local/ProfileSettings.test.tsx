import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountDomainService, AccountErrorCode } from '../../../../core/account-contract'
import { createFakeBridge, createFakeSession } from '../../fake-bridge'
import { uiOk } from '../result'
import { profileSettings } from './ProfileSettings'
import { SettingsDrafts, useSettingsDraft } from './settings-drafts'

// 服务端渲染不运行 effect。保留每次画面之间的状态，在画完后接上页面自己的订阅。
const hooks = vi.hoisted(() => {
  const slots: { value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }[] = []
  const pending: (() => void)[] = []
  let index = 0
  function slot() {
    return slots[index++] ??= {}
  }
  function changed(previous?: readonly unknown[], deps?: readonly unknown[]) {
    return !previous || !deps || deps.length !== previous.length || deps.some((value, i) => !Object.is(value, previous[i]))
  }
  return {
    render(draw: () => string) {
      index = 0
      const html = draw()
      for (const effect of pending.splice(0)) effect()
      return html
    },
    close() {
      for (const entry of slots.splice(0)) entry.cleanup?.()
      pending.length = 0
    },
    useState<T>(initial: T | (() => T)) {
      const entry = slot()
      if (!('value' in entry)) entry.value = typeof initial === 'function' ? (initial as () => T)() : initial
      return [entry.value, (next: T | ((previous: T) => T)) => {
        entry.value = typeof next === 'function' ? (next as (previous: T) => T)(entry.value as T) : next
      }]
    },
    useRef<T>(initial: T) {
      return slot().value ??= { current: initial }
    },
    useCallback<T>(callback: T, deps: readonly unknown[]) {
      const entry = slot()
      if (changed(entry.deps, deps)) Object.assign(entry, { deps, value: callback })
      return entry.value
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const entry = slot()
      if (changed(entry.deps, deps)) pending.push(() => {
        entry.cleanup?.()
        entry.deps = deps
        entry.cleanup = effect() || undefined
      })
    },
  }
})

vi.mock('react', async (importOriginal) => ({ ...await importOriginal<typeof import('react')>(), ...hooks }))

afterEach(() => {
  hooks.close()
  vi.unstubAllGlobals()
})

function failure(code: AccountErrorCode = 'NETWORK_ERROR', retryable = true, customerMessage = '读取失败') {
  return { ok: false, error: { code, retryable, customerMessage } } as const
}

function fixture() {
  const events = new EventTarget()
  vi.stubGlobal('window', events)
  const getSession = vi.fn<AccountDomainService['getSession']>().mockResolvedValue(uiOk(createFakeSession()))
  const getRememberedLogin = vi.fn<AccountDomainService['getRememberedLogin']>().mockResolvedValue(uiOk({ identifier: null, hasStoredCredential: false }))
  const profile = { userId: 7, username: '客户甲', displayName: null, email: null, group: null, updatedAt: '2026-12-27T00:00:00Z' }
  const getProfile = vi.fn<AccountDomainService['getProfile']>().mockResolvedValue(uiOk(profile))
  const listLoginDevices = vi.fn<AccountDomainService['listLoginDevices']>().mockResolvedValue(uiOk([]))
  const write = vi.fn(async () => failure())
  const { bridge, emit } = createFakeBridge({ account: {
    getSession, getRememberedLogin, getProfile, listLoginDevices,
    updateDisplayName: write, changePassword: write, revokeLoginDevice: write, revokeOtherLoginDevices: write, logout: write,
  } })
  const view = profileSettings.render({
    account: bridge.account, billing: bridge.billing, domains: bridge.domains.forSession(1),
    readyDomains: ['avatars'], platform: 'windows', dark: false, openFeatures: new Set(), intent: null,
    runningTaskCount: 0, unsaved: { count: () => 0, save: async () => undefined },
    showToast: vi.fn(), navigate: vi.fn(), openSection: vi.fn(),
  })
  let setName!: (value: string) => void
  function DraftEditor() {
    const [, setDraft] = useSettingsDraft('display-name')
    setName = setDraft
    return null
  }
  function draw() { return hooks.render(() => renderToStaticMarkup(<SettingsDrafts><DraftEditor />{view}</SettingsDrafts>)) }
  async function settled() {
    draw()
    await new Promise((done) => setTimeout(done, 0))
    return draw()
  }
  return { draw, settled, getSession, getRememberedLogin, getProfile, listLoginDevices, write,
    editName: (value: string) => setName(value),
    online: () => events.dispatchEvent(new Event('online')),
    profileChanged: () => emit.account({ type: 'profile-changed', sessionRevision: 1, profile }),
  }
}

describe('account settings on reconnect', () => {
  it('only offers to clear a remembered login while the current account has one', async () => {
    const page = fixture()
    page.getRememberedLogin.mockResolvedValueOnce(uiOk({ identifier: 'alice@example.test', hasStoredCredential: true }))
    const own = await page.settled()
    expect(own).toContain('清除已记住的密码')
    expect(own).not.toContain('alice@example.test')
    page.profileChanged()
    const empty = await page.settled()
    expect(empty).toContain('下次登录时勾选')
    expect(empty).not.toContain('清除已记住的密码')
    expect(empty).not.toContain('这台电脑已记住密码')
    expect(page.listLoginDevices).toHaveBeenCalledOnce()
  })

  it('retries only the failed profile read once and leaves successful reads alone', async () => {
    const page = fixture()
    page.getProfile.mockResolvedValueOnce(failure())
    expect(await page.settled()).toContain('读取失败')
    page.online()
    page.online()
    expect(await page.settled()).toContain('客户甲')
    page.online()
    expect(page.getProfile).toHaveBeenCalledTimes(2)
    expect(page.getSession).toHaveBeenCalledOnce()
    expect(page.getRememberedLogin).toHaveBeenCalledOnce()
    expect(page.listLoginDevices).toHaveBeenCalledOnce()
    expect(page.write).not.toHaveBeenCalled()
  })

  it('keeps the profile and replaces only the device error when a retry fails', async () => {
    const page = fixture()
    const first = '网络连接中断，请检查网络后重试。'
    const second = '连接超时，请稍后重试。'
    page.listLoginDevices.mockResolvedValueOnce(failure('NETWORK_ERROR', true, first)).mockResolvedValueOnce(failure('NETWORK_ERROR', true, second))
    await page.settled()
    const failed = await page.settled()
    expect(failed).toContain('客户甲')
    expect(failed).toContain(first)
    page.online()
    const retried = await page.settled()
    expect(retried).toContain('客户甲')
    expect(retried).toContain(second)
    expect(retried).not.toContain(first)
    expect(retried).not.toContain('本机')
    page.online()
    const recovered = await page.settled()
    expect(recovered).toContain('本机')
    expect(recovered).not.toContain(second)
    expect(page.getProfile).toHaveBeenCalledOnce()
    expect(page.listLoginDevices).toHaveBeenCalledTimes(3)
    expect(page.write).not.toHaveBeenCalled()
  })

  it('recovers the device list without reloading the account or replaying an action', async () => {
    const page = fixture()
    page.listLoginDevices.mockResolvedValueOnce(failure())
    page.draw()
    page.editName('尚未保存')
    await page.settled()
    expect(await page.settled()).toContain('登录设备读取失败')
    expect(page.draw()).toContain('value="尚未保存"')
    page.online()
    expect(page.draw()).toContain('value="尚未保存"')
    const recovered = await page.settled()
    expect(recovered).toContain('本机')
    expect(recovered).toContain('value="尚未保存"')
    page.online()
    expect(page.listLoginDevices).toHaveBeenCalledTimes(2)
    expect(page.getProfile).toHaveBeenCalledOnce()
    expect(page.write).not.toHaveBeenCalled()
  })

  it.each([failure('SESSION_EXPIRED'), failure('UNSUPPORTED'), failure('SERVER_ERROR'), failure('NETWORK_ERROR', false)])('does not replay $error.code when retryable is $error.retryable', async (error) => {
    const page = fixture()
    page.getProfile.mockResolvedValueOnce(error)
    expect(await page.settled()).toContain('读取失败')
    page.online()
    expect(page.getProfile).toHaveBeenCalledOnce()
  })

  it('does not retry the local session even if it reports a network error', async () => {
    const page = fixture()
    page.getSession.mockResolvedValueOnce(failure())
    expect(await page.settled()).toContain('读取失败')
    page.online()
    expect(page.getSession).toHaveBeenCalledOnce()
    expect(page.getProfile).toHaveBeenCalledOnce()
    expect(page.listLoginDevices).not.toHaveBeenCalled()
  })

  it('does not retry a refused device query', async () => {
    const page = fixture()
    page.listLoginDevices.mockResolvedValueOnce(failure('UNAUTHENTICATED'))
    await page.settled()
    expect(await page.settled()).toContain('登录设备读取失败')
    page.online()
    expect(page.listLoginDevices).toHaveBeenCalledOnce()
    expect(page.write).not.toHaveBeenCalled()
  })

  it('stops after a failed automatic attempt and waits for the next reconnect', async () => {
    const page = fixture()
    page.getProfile.mockResolvedValueOnce(failure()).mockResolvedValueOnce(failure())
    await page.settled()
    page.online()
    page.online()
    expect(await page.settled()).toContain('读取失败')
    expect(page.getProfile).toHaveBeenCalledTimes(2)
    page.online()
    expect(await page.settled()).toContain('客户甲')
    expect(page.getProfile).toHaveBeenCalledTimes(3)
  })

  it('handles a late network failure without starting overlapping reads', async () => {
    const page = fixture()
    let finish!: (result: ReturnType<typeof failure>) => void
    page.getProfile.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    page.draw()
    page.online()
    expect(page.getProfile).toHaveBeenCalledOnce()
    finish(failure())
    expect(await page.settled()).toContain('客户甲')
    expect(page.getProfile).toHaveBeenCalledTimes(2)
  })

  it('ignores superseded errors and stops listening when the page closes', async () => {
    const page = fixture()
    let finish!: (result: ReturnType<typeof failure>) => void
    page.getProfile.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    page.draw()
    page.profileChanged()
    finish(failure())
    expect(await page.settled()).toContain('客户甲')
    page.online()
    expect(page.getProfile).toHaveBeenCalledTimes(2)
    page.getProfile.mockResolvedValueOnce(failure())
    page.profileChanged()
    await page.settled()
    hooks.close()
    page.online()
    expect(page.getProfile).toHaveBeenCalledTimes(3)
  })
})
