import { describe, expect, it } from 'vitest'
import { findShortcutProblem, formatShortcut, readShortcut } from './shortcut'

const nothingHeld = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }

describe('voice shortcut', () => {
  it('waits for a real key while only modifiers are held', () => {
    expect(readShortcut({ ...nothingHeld, key: 'Control', code: 'ControlLeft', ctrlKey: true })).toBeNull()
  })

  it('reads the key by its position, so Option plus a letter on a Mac is still that letter', () => {
    expect(readShortcut({ ...nothingHeld, key: '√', code: 'KeyV', altKey: true })).toEqual(['Alt', 'V'])
    expect(readShortcut({ ...nothingHeld, key: ' ', code: 'Space', ctrlKey: true })).toEqual(['Ctrl', 'Space'])
  })

  it('shows the names each system uses', () => {
    expect(formatShortcut(['Ctrl', 'Shift', 'V'], 'windows')).toEqual(['Ctrl', 'Shift', 'V'])
    expect(formatShortcut(['CommandOrControl', 'Shift', 'V'], 'macos')).toEqual(['⌘', '⇧', 'V'])
    expect(formatShortcut(['Meta', 'Space'], 'windows')).toEqual(['Win', '空格'])
  })

  it('refuses shortcuts that would stop the customer from typing', () => {
    expect(findShortcutProblem(['Shift', 'V'], [], 'windows')).toBe('请同时按下 Ctrl 或 Alt')
    expect(findShortcutProblem(['V'], [], 'macos')).toBe('请同时按下 ⌘、⌃ 或 ⌥')
    expect(findShortcutProblem(['F8'], [], 'windows')).toBeUndefined()
  })

  it('says what a taken shortcut is already used for, on either system', () => {
    const reserved = [{ label: '搜索', keys: ['CommandOrControl', 'K'] }]
    expect(findShortcutProblem(['Ctrl', 'K'], reserved, 'windows')).toBe('已用于“搜索”')
    expect(findShortcutProblem(['Meta', 'K'], reserved, 'macos')).toBe('已用于“搜索”')
    expect(findShortcutProblem(['Ctrl', 'K'], reserved, 'macos')).toBeUndefined()
  })
})
