/**
 * 放行表：AI 能按的键就这些，表里没有的一律不按。
 *
 * 故意没有的几类，不要顺手加回来：
 * - 带 Win 键、Mac 上带空格的组合：Win+R、开始菜单、聚焦搜索打开以后能运行任何程序。
 * - Alt 组合：Alt+F4 关软件、Alt+Tab 换到别的窗口、Alt+F8 和 Alt+F11 运行宏。
 * - Ctrl+Alt+Del、任务管理器、锁屏、截屏键、菜单键。
 * - 复制、剪切、粘贴：剪贴板是客户的，里面可能是刚复制的密码，粘出来 AI 就看见了；填字不经过它。
 * - Esc：那是客户叫停用的，AI 按了就分不清是谁按的。
 */

export type DesktopKeyEffect =
  /** 只是移动、选中、查找。 */
  | 'move'
  /** 改正在编辑的字，能撤回。 */
  | 'edit'
  /** 空格：按下光标停着的那个按钮，或者勾一下。 */
  | 'press'
  /** 回车：聊天框里是发出去，弹窗里是点“确定”，跟光标停在哪没有必然关系。 */
  | 'submit'
  /** 退格和删除：在输入框里删一个字，在列表里可能是删一条。Mac 上列表里删一条按的正是退格。 */
  | 'delete'

export interface DesktopKey {
  /** 规整过的写法，发给助手的就是它。 */
  readonly keys: string
  readonly effect: DesktopKeyEffect
}

type KeyPlatform = 'win32' | 'darwin'

const sharedKeys: Readonly<Record<string, DesktopKeyEffect>> = {
  tab: 'move', 'shift+tab': 'move', up: 'move', down: 'move', left: 'move', right: 'move', home: 'move', end: 'move', pageup: 'move', pagedown: 'move',
  'shift+up': 'move', 'shift+down': 'move', 'shift+left': 'move', 'shift+right': 'move', 'shift+home': 'move', 'shift+end': 'move',
  backspace: 'delete', enter: 'submit', space: 'press', delete: 'delete',
}

const allowedKeys: Readonly<Record<KeyPlatform, ReadonlyMap<string, DesktopKeyEffect>>> = {
  win32: new Map(Object.entries({
    ...sharedKeys,
    f2: 'edit', 'ctrl+a': 'move', 'ctrl+f': 'move', 'ctrl+home': 'move', 'ctrl+end': 'move', 'ctrl+z': 'edit', 'ctrl+y': 'edit', 'ctrl+s': 'edit',
    'ctrl+enter': 'submit',
  })),
  darwin: new Map(Object.entries({
    ...sharedKeys,
    'cmd+a': 'move', 'cmd+f': 'move', 'cmd+up': 'move', 'cmd+down': 'move', 'cmd+z': 'edit', 'shift+cmd+z': 'edit', 'cmd+s': 'edit',
    'cmd+enter': 'submit',
  })),
}

const modifierNames: Readonly<Record<string, string>> = {
  ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', option: 'alt', opt: 'alt',
  cmd: 'cmd', command: 'cmd', meta: 'cmd', super: 'cmd', win: 'cmd', windows: 'cmd',
}

const keyNames: Readonly<Record<string, string>> = {
  return: 'enter', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right', del: 'delete', pgup: 'pageup', pgdn: 'pagedown',
  pagedn: 'pagedown', spacebar: 'space',
}

/** 组合里几个键的固定次序，写法不同也落到同一条上。 */
const modifierOrder: readonly string[] = ['ctrl', 'alt', 'shift', 'cmd']

/** 不在表里就给 null。只认普通英文字母写的名字，夹了别的字符的不去猜。 */
export function resolveDesktopKey(value: string, platform: KeyPlatform): DesktopKey | null {
  if (!/^[A-Za-z0-9+ ]{1,40}$/.test(value)) return null
  const parts = value.toLowerCase().split('+').map((part) => part.replaceAll(' ', ''))
  const modifiers = new Set<string>()
  let key = ''
  for (const part of parts) {
    const modifier = modifierNames[part]
    if (modifier) {
      if (modifiers.has(modifier)) return null
      modifiers.add(modifier)
    } else {
      if (!part || key) return null
      key = keyNames[part] ?? part
    }
  }
  if (!key) return null
  const keys = [...modifierOrder.filter((name) => modifiers.has(name)), key].join('+')
  const effect = allowedKeys[platform].get(keys)
  return effect ? { keys, effect } : null
}

const keyLabels: Readonly<Record<string, string>> = {
  enter: '回车', space: '空格', delete: '删除键', backspace: '退格键', f2: ' F2 ', z: '“撤销”', y: '“重做”', s: '“保存”',
}

/** 问客户时怎么叫这个键。 */
export function describeDesktopKey({ keys }: DesktopKey): string {
  if (keys === 'shift+cmd+z') return '“重做”'
  return keyLabels[keys.split('+').at(-1) ?? ''] ?? '这个键'
}

export function listDesktopKeys(platform: KeyPlatform): readonly string[] {
  return [...allowedKeys[platform].keys()]
}
