import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { V2Bridge } from './types'
import { AccountSwitcherDialog } from './App'
import { SavedAccountRemoveDialog, SavedAccounts, accountSwitchDesktopClientsHint, accountSwitchedTitle, defaultSyncSelection, savedAccountExpired, savedAccountLoginTarget, savedAccountSourceLabel } from './SavedAccounts'

describe('saved account list labels', () => {
  it('names the account source with the login page tab names instead of a hash fragment', () => {
    expect(savedAccountSourceLabel('https://xm.solov.cc')).toBe('星芒账号')
    expect(savedAccountSourceLabel('https://api.solov.cc')).toBe('历史账号')
  })
  it('never echoes an unrecognised origin back to the user', () => {
    for (const origin of ['https://api.solov.cc.evil.com', 'http://xm.solov.cc', ''])
      expect(savedAccountSourceLabel(origin)).toBe('账号来源无法识别')
  })
  it('points relogin at the saved account source and name, and leaves unknown sources to the default login', () => {
    expect(savedAccountLoginTarget({ origin: 'https://api.solov.cc', username: 'old@example.com' })).toEqual({ siteId: 'solov-api', identifier: 'old@example.com' })
    expect(savedAccountLoginTarget({ origin: 'https://xm.solov.cc', username: 'saved-user' })).toEqual({ siteId: 'solov', identifier: 'saved-user' })
    expect(savedAccountLoginTarget({ origin: 'https://api.solov.cc.evil.com', username: 'x' })).toBeUndefined()
  })
  it('leaves a legacy account relogin blank when the saved name is a nickname, so the remembered email can fill it', () => {
    expect(savedAccountLoginTarget({ origin: 'https://api.solov.cc', username: 'fixture-user' })).toEqual({ siteId: 'solov-api', identifier: '' })
    expect(savedAccountLoginTarget({ origin: 'https://xm.solov.cc', username: 'fixture-user' })).toEqual({ siteId: 'solov', identifier: 'fixture-user' })
  })
  it('says which account and which kind the switch landed on, and falls back when either is unknown', () => {
    expect(accountSwitchedTitle('peaker', 'https://xm.solov.cc')).toBe('已切换到「peaker」（星芒账号）')
    expect(accountSwitchedTitle('old@example.com', 'https://api.solov.cc')).toBe('已切换到「old@example.com」（历史账号）')
    expect(accountSwitchedTitle(undefined, 'https://xm.solov.cc')).toBe('账号已切换')
    expect(accountSwitchedTitle('peaker', 'https://xm.solov.cc.evil.com')).toBe('账号已切换')
  })
})

describe('saved account switch sync defaults', () => {
  const candidate = (provider: 'claude' | 'codex' | 'grok', reason: string, eligible = reason === '当前账号' || reason === '自己的密钥') =>
    ({ provider, name: provider, eligible, reason, model: '' })
  const candidates = [
    candidate('claude', '当前账号'),
    candidate('codex', '自己的密钥'),
    candidate('grok', '当前账号'),
  ]
  it('switches tools already on the account key along with the account unless the user unticks them', () => {
    expect(defaultSyncSelection(candidates, {})).toEqual(['claude', 'grok'])
    expect(defaultSyncSelection(candidates, { grok: false })).toEqual(['claude'])
  })
  it('leaves a hand-entered key alone by default but honours an explicit tick', () => {
    expect(defaultSyncSelection(candidates, { codex: true })).toEqual(['claude', 'codex', 'grok'])
  })
  it('requires an explicit tick for an unmatched account key', () => {
    const pending = [candidate('codex', '密钥待确认', true)]
    expect(defaultSyncSelection(pending, {})).toEqual([])
    expect(defaultSyncSelection(pending, { codex: true })).toEqual(['codex'])
  })
  it('never selects a tool that cannot be switched, whatever the stored choice says', () => {
    const withOfficial = [candidate('claude', '当前账号'), candidate('codex', '官方账号'), candidate('grok', '尚未安装')]
    expect(defaultSyncSelection(withOfficial, { codex: true, grok: true })).toEqual(['claude'])
  })
})

describe('saved account switch desktop clients', () => {
  it('tells Windows and Mac users which desktop clients follow the ticked tool and where to change the rest', () => {
    for (const os of ['win', 'mac'] as const) {
      const hint = accountSwitchDesktopClientsHint(os)
      expect(hint).toContain('勾选该工具即同步更换')
      expect(hint).not.toContain('历史账号')
      expect(hint).toContain('自行填写的密钥不会更换')
      expect(hint).toContain('「配置…」')
      expect(hint).toContain('「检测并保存」')
    }
  })
  it('says nothing on Linux, where the home page does not list those clients', () => {
    expect(accountSwitchDesktopClientsHint('linux')).toBeNull()
  })
})

describe('saved account expiry detection', () => {
  // 只靠这一句认出「保存的账号过期」、给出「重新登录该账号」那颗按钮（主进程 realm-account.ts 的 SAVED_EXPIRED）；那边改了说法这里要跟着认。
  it('recognises the main process saved-account expiry sentence, old and new wording alike', () => {
    expect(savedAccountExpired(new Error('该已保存账号的登录已失效，当前账号未变化。请点击「重新登录该账号」重新登录。'))).toBe(true)
    expect(savedAccountExpired(new Error('这个保存的账号登录已失效，当前账号没有变化。点「重新登录该账号」再登一次就行。'))).toBe(true)
  })
  it('does not mistake the current account expiring for a saved account', () => {
    expect(savedAccountExpired(new Error('登录已过期，请重新登录'))).toBe(false)
  })
})

describe('account switcher and saved-account removal busy guards', () => {
  it('locks the close and 完成 buttons on AccountSwitcherDialog while account sync is busy', () => {
    const busyHtml = renderToStaticMarkup(createElement(AccountSwitcherDialog, {
      open: true,
      busy: true,
      onClose: vi.fn(),
      children: createElement('p', null, '正在同步密钥'),
    }))
    expect(busyHtml).toMatch(/data-modal-close="true"[^>]*disabled=""/)
    expect(busyHtml).toMatch(/data-testid="account-switcher-done"[^>]*disabled=""/)

    const idleHtml = renderToStaticMarkup(createElement(AccountSwitcherDialog, {
      open: true,
      busy: false,
      onClose: vi.fn(),
      children: createElement('p', null, '空闲'),
    }))
    expect(idleHtml).not.toMatch(/data-modal-close="true"[^>]*disabled=""/)
    expect(idleHtml).not.toMatch(/data-testid="account-switcher-done"[^>]*disabled=""/)
  })

  it('locks the close and 取消 buttons on SavedAccountRemoveDialog while removal is running', () => {
    const busyHtml = renderToStaticMarkup(createElement(SavedAccountRemoveDialog, {
      open: true,
      busy: true,
      onClose: vi.fn(),
      onConfirm: vi.fn(),
    }))
    expect(busyHtml).toContain('data-testid="saved-account-remove-dialog"')
    expect(busyHtml).toMatch(/data-modal-close="true"[^>]*disabled=""/)
    expect(busyHtml).toMatch(/<button[^>]*disabled=""[^>]*><span>取消<\/span><\/button>/)
    expect(busyHtml).toContain('aria-busy="true"')
  })
})

describe('saved accounts dialog sticky footer layout', () => {
  const stubApi = {} as unknown as V2Bridge

  it('pins the add-account action into a dedicated sticky footer container in dialog mode', () => {
    const html = renderToStaticMarkup(createElement(SavedAccounts, { api: stubApi, variant: 'dialog' }))
    expect(html).toContain('class="v2-saved-accounts is-dialog"')
    expect(html).toContain('data-testid="saved-accounts-list"')
    expect(html).toContain('class="v2-saved-accounts-foot"')
    expect(html).toContain('data-testid="account-add"')
    expect(html).toContain('添加另一个账号')
  })

  it('keeps the regular card inset container when rendered inside a card', () => {
    const html = renderToStaticMarkup(createElement(SavedAccounts, { api: stubApi, variant: 'card' }))
    expect(html).toContain('class="v2-saved-accounts"')
    expect(html).not.toContain('v2-saved-accounts-foot')
    expect(html).toContain('data-testid="account-add"')
  })
})
