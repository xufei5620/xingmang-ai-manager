import { describe, expect, it } from 'vitest'
import { describeDesktopKey, listDesktopKeys, resolveDesktopKey } from './keys'

describe('resolveDesktopKey', () => {
  it('accepts different spellings of a key on the list', () => {
    expect(resolveDesktopKey('Tab', 'win32')).toEqual({ keys: 'tab', effect: 'move' })
    expect(resolveDesktopKey('Control + A', 'win32')).toEqual({ keys: 'ctrl+a', effect: 'move' })
    expect(resolveDesktopKey('Return', 'win32')).toEqual({ keys: 'enter', effect: 'submit' })
    expect(resolveDesktopKey('Command+Shift+Z', 'darwin')).toEqual({ keys: 'shift+cmd+z', effect: 'edit' })
  })

  it('treats Backspace like Delete', () => {
    for (const platform of ['win32', 'darwin'] as const) expect(resolveDesktopKey('Backspace', platform)?.effect).toBe('delete')
  })

  it('has a Chinese name for every key the customer can be asked about', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      for (const keys of listDesktopKeys(platform)) {
        const key = resolveDesktopKey(keys, platform)
        if (key && key.effect !== 'move') expect(describeDesktopKey(key), keys).not.toBe('这个键')
      }
    }
  })

  it('round-trips every key on the list', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      for (const keys of listDesktopKeys(platform)) expect(resolveDesktopKey(keys, platform)?.keys, keys).toBe(keys)
    }
  })

  it('refuses everything that could run a program, switch windows or reach the clipboard', () => {
    const refused = [
      'win+r', 'super+r', 'meta+r', 'cmd+r', 'win', 'cmd', 'win+x', 'win+e', 'win+l', 'win+v', 'ctrl+alt+del', 'ctrl+alt+delete', 'ctrl+shift+esc', 'alt+f4', 'alt+tab', 'alt+f8', 'alt+f11', 'alt+space',
      'ctrl+c', 'ctrl+x', 'ctrl+v', 'shift+insert', 'shift+delete', 'esc', 'escape', 'printscreen', 'f1', 'f5', 'f12', 'apps', 'menu', 'ctrl+o', 'ctrl+n', 'ctrl+w', 'ctrl+p', 'ctrl+shift+a',
    ]
    for (const keys of refused) expect(resolveDesktopKey(keys, 'win32'), keys).toBeNull()
    for (const keys of ['cmd+space', 'cmd+q', 'cmd+tab', 'cmd+alt+esc', 'cmd+c', 'cmd+v', 'ctrl+cmd+q', 'esc', 'ctrl+a', 'f3']) expect(resolveDesktopKey(keys, 'darwin'), keys).toBeNull()
  })

  it('refuses padded, doubled and half-written combinations', () => {
    for (const keys of ['', '+', 'ctrl+', '+a', 'ctrl', 'ctrl+ctrl+a', 'a', 'a+b', 'tab+tab', 'tab\u200b', 'ｔａｂ', 'tab\n', 'tab;win+r', 'x'.repeat(50)]) {
      expect(resolveDesktopKey(keys, 'win32'), JSON.stringify(keys)).toBeNull()
    }
  })
})
