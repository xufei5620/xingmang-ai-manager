import { describe, expect, it, vi } from 'vitest'
import { appShortcuts } from '../pages/settings/KeyboardPage'
import { readPageShortcut, runPageShortcut, runWorkShortcut, type ShortcutState } from './shortcuts'

type Press = Parameters<typeof readPageShortcut>[0]

function press(key: string, held: Partial<Press> = {}) {
  return { key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, repeat: false, defaultPrevented: false, ...held, preventDefault: vi.fn<() => void>() }
}

const signedIn: ShortcutState = { platform: 'windows', phase: 'signed-in', signingIn: false, webWorkOpen: false }

function run(event: Press, state: Partial<ShortcutState> = {}, dialogOpen = false): readonly string[] {
  const opened: string[] = []
  runPageShortcut(event, { ...signedIn, ...state }, dialogOpen, (page) => opened.push(page))
  return opened
}

describe('page shortcuts of the 1.0 host', () => {
  it('opens settings, a new conversation and help, each once', () => {
    for (const platform of ['windows', 'linux'] as const) {
      const comma = press(',', { ctrlKey: true })
      expect(run(comma, { platform })).toEqual(['settings'])
      expect(comma.preventDefault).toHaveBeenCalledOnce()
      expect(run(press('n', { ctrlKey: true }), { platform })).toEqual(['home'])
      expect(run(press('N', { ctrlKey: true }), { platform })).toEqual(['home'])
      expect(run(press('F1'), { platform })).toEqual(['help'])
    }
  })

  it('uses the command key on a Mac and leaves settings to the menu at the top of the screen', () => {
    expect(run(press('n', { metaKey: true }), { platform: 'macos' })).toEqual(['home'])
    expect(run(press('F1'), { platform: 'macos' })).toEqual(['help'])
    const comma = press(',', { metaKey: true })
    expect(run(comma, { platform: 'macos' })).toEqual([])
    expect(comma.preventDefault).not.toHaveBeenCalled()
    expect(run(press('n', { ctrlKey: true }), { platform: 'macos' })).toEqual([])
    expect(run(press('n', { metaKey: true }))).toEqual([])
  })

  it('leaves every other key alone', () => {
    for (const event of [press(','), press('n'), press('F2'), press('b', { ctrlKey: true }), press(',', { ctrlKey: true, altKey: true }), press('N', { ctrlKey: true, shiftKey: true }), press('F1', { ctrlKey: true }), press('n', { ctrlKey: true, metaKey: true })]) {
      expect(run(event), event.key).toEqual([])
      expect(event.preventDefault, event.key).not.toHaveBeenCalled()
    }
    // 编程工具、画布自己已经用掉的，不再做第二件事。
    expect(run(press('n', { ctrlKey: true, defaultPrevented: true }))).toEqual([])
  })

  it('opens only device settings from the sign-in page', () => {
    const state = { phase: 'signed-out' } as const
    for (const platform of ['windows', 'linux'] as const) {
      expect(run(press(',', { ctrlKey: true }), { ...state, platform })).toEqual(['settings'])
      expect(run(press('n', { ctrlKey: true }), { ...state, platform })).toEqual([])
      expect(run(press('F1'), { ...state, platform })).toEqual([])
    }
    expect(run(press(',', { metaKey: true }), { ...state, platform: 'macos' })).toEqual([])
    expect(run(press(',', { ctrlKey: true }), state, true)).toEqual([])
    expect(run(press(',', { ctrlKey: true, repeat: true }), state)).toEqual([])
  })

  it('blocks shortcuts during startup and when adding another account', () => {
    for (const state of [{ phase: 'starting' }, { signingIn: true }] as const) {
      for (const event of [press(',', { ctrlKey: true }), press('n', { ctrlKey: true }), press('F1')]) expect(run(event, state)).toEqual([])
    }
    // 登录还在恢复时菜单点得动，由打开的那一步说“正在恢复登录”。
    expect(run(press(',', { ctrlKey: true }), { phase: 'restoring' })).toEqual(['settings'])
  })

  it('does nothing once the sign-in has expired', () => {
    for (const event of [press(',', { ctrlKey: true }), press('n', { ctrlKey: true }), press('F1')]) expect(run(event, { phase: 'expired' })).toEqual([])
  })

  it('does not change the page behind an open dialog', () => {
    const event = press('n', { ctrlKey: true })
    expect(run(event, {}, true)).toEqual([])
    expect(event.preventDefault).toHaveBeenCalledOnce()
  })

  it('leaves the keys to the input method while a word is being picked', () => {
    const event = press(',', { ctrlKey: true, isComposing: true })
    expect(run(event)).toEqual([])
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(run(press('Process', { ctrlKey: true }))).toEqual([])
  })

  it('counts a held key once', () => {
    expect([...run(press('F1')), ...run(press('F1', { repeat: true })), ...run(press('F1', { repeat: true }))]).toEqual(['help'])
  })

  it('does not leave an open web work for help, where half-written text would be lost', () => {
    const help = press('F1')
    expect(run(help, { webWorkOpen: true })).toEqual([])
    expect(help.preventDefault).not.toHaveBeenCalled()
    expect(run(press(',', { ctrlKey: true }), { webWorkOpen: true })).toEqual(['settings'])
  })

  it('keeps a web work open when the main window receives the new chat shortcut', () => {
    for (const platform of ['windows', 'linux', 'macos'] as const) {
      const event = press('n', platform === 'macos' ? { metaKey: true } : { ctrlKey: true })
      expect(run(event, { platform, webWorkOpen: true })).toEqual([])
      expect(event.preventDefault).not.toHaveBeenCalled()
    }
  })

  it('does the same for a key pressed inside a work', () => {
    const did: string[] = []
    const actions = { openPage: (page: string) => did.push(page), onSearch: () => did.push('搜索'), onBack: () => did.push('返回') }
    for (const shortcut of ['settings', 'search', 'help', 'back'] as const) runWorkShortcut(shortcut, actions)
    expect(did).toEqual(['settings', '搜索', 'help', '返回'])
  })

  it('has every shortcut the settings page promises', () => {
    // 那一页写了新的，这里没有就红：以前写着的有三个按了没反应。
    expect(appShortcuts.map(({ keys }) => keys.join('+'))).toEqual(['CommandOrControl+N', 'CommandOrControl+K', 'CommandOrControl+,', 'F1', 'Esc'])
    // 在作品里不管用的两个，那一页照实写。
    expect(appShortcuts.flatMap(({ keys, note }) => note ? [`${keys.join('+')} ${note}`] : [])).toEqual(['CommandOrControl+N 打开网页作品或光标在作品里时除外', 'F1 打开网页作品时除外'])
  })
})
