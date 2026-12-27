import type { DesktopPlatform } from '../../app/types'

/** 存的和传的都用这几个名字，显示时再换成各系统自己的写法。 */
export type ShortcutModifier = 'Ctrl' | 'Alt' | 'Shift' | 'Meta'

export interface ShortcutKeyEvent {
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

const modifierKeys = new Set(['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'])
const macSymbols: Readonly<Record<string, string>> = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘', CommandOrControl: '⌘' }

/** 只按着 Ctrl 这类键时还不算一个组合，回 null。 */
export function readShortcut(event: ShortcutKeyEvent): ReadonlyArray<string> | null {
  if (modifierKeys.has(event.key) || event.key === 'Dead' || event.key === 'Process' || event.key === 'Unidentified') return null
  const modifiers = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta'].filter((name): name is ShortcutModifier => Boolean(name))
  // Option 加字母在 Mac 上打出来的是符号，按键盘上的位置认才对得上。
  const byPosition = event.code.match(/^(?:Key|Digit)([A-Z0-9])$/)?.[1]
  const key = byPosition ?? (event.code === 'Space' ? 'Space' : event.key.length === 1 ? event.key.toUpperCase() : event.key)
  return [...modifiers, key]
}

export function formatShortcut(keys: ReadonlyArray<string>, platform: DesktopPlatform): ReadonlyArray<string> {
  return keys.map((key) => {
    if (key === 'Space') return '空格'
    if (platform === 'macos') return macSymbols[key] ?? key
    if (key === 'CommandOrControl') return 'Ctrl'
    if (key === 'Meta') return platform === 'windows' ? 'Win' : 'Super'
    return key
  })
}

export interface ReservedShortcut {
  label: string
  /** 什么时候按了不管用。 */
  note?: string
  keys: ReadonlyArray<string>
}

function normalizeKeys(keys: ReadonlyArray<string>, platform: DesktopPlatform): string {
  return [...keys].map((key) => key === 'CommandOrControl' ? (platform === 'macos' ? 'Meta' : 'Ctrl') : key).sort().join('+')
}

/** 不能用时回一句原因，能用回 undefined。 */
export function findShortcutProblem(keys: ReadonlyArray<string>, reserved: ReadonlyArray<ReservedShortcut>, platform: DesktopPlatform): string | undefined {
  const strongModifier = keys.some((key) => key === 'Ctrl' || key === 'Alt' || key === 'Meta')
  const functionKey = /^F\d{1,2}$/.test(keys[keys.length - 1] ?? '')
  // 只加 Shift 就是打大写字母，做成快捷键会让客户打不出字。
  if (!strongModifier && !functionKey) return platform === 'macos' ? '请同时按下 ⌘、⌃ 或 ⌥' : '请同时按下 Ctrl 或 Alt'
  const taken = reserved.find((shortcut) => normalizeKeys(shortcut.keys, platform) === normalizeKeys(keys, platform))
  return taken ? `已用于“${taken.label}”` : undefined
}
