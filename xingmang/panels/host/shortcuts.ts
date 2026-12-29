import { useEffect, useRef } from 'react'
import type { WorkShortcut } from '../../core/works-contract'
import type { DesktopPlatform } from '../app/types'
import type { HostAccountPhase } from './host-state'

/** 新建对话就是回首页，跟点对话里、历史里的“新建对话”一样，写了一半没发的字还在。 */
export type ShortcutPage = 'settings' | 'home' | 'help'

export interface ShortcutState {
  readonly platform: DesktopPlatform
  readonly phase: HostAccountPhase
  /** 登录着又去登录页加一个账号，这时左侧栏和菜单都不在。 */
  readonly signingIn: boolean
  /** 打开着网页作品：去帮助会把它关掉，填了一半的字就没了。返回也一样，见 HostApp 给外壳的 onBack。 */
  readonly webWorkOpen: boolean
}

type KeyPress = Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'defaultPrevented' | 'isComposing' | 'key' | 'metaKey' | 'preventDefault' | 'repeat' | 'shiftKey'>

/** 「按键设置」那一页和账号菜单上写着的。搜索、返回由外壳自己接（`AppShell`），Esc 由弹窗自己接。 */
export function readPageShortcut(event: KeyPress, platform: DesktopPlatform): ShortcutPage | null {
  // 用输入法选字时，按键归输入法。
  if (event.isComposing || event.altKey || event.shiftKey) return null
  if (event.key === 'F1') return event.ctrlKey || event.metaKey ? null : 'help'
  const macos = platform === 'macos'
  const command = macos ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (!command) return null
  if (event.key.toLowerCase() === 'n') return 'home'
  // Mac 屏幕顶上菜单的“设置…”已经接了 ⌘,，这里再接一次就会开两回。
  return event.key === ',' && !macos ? 'settings' : null
}

/** 登录页和托盘一样能开本机设置。加账号和登录过期时先处理这一层，不换底下的页面。 */
export function runPageShortcut(event: KeyPress, state: ShortcutState, dialogOpen: boolean, open: (page: ShortcutPage) => void): void {
  const page = readPageShortcut(event, state.platform)
  if (page === null || (page === 'help' && state.webWorkOpen) || event.defaultPrevented || state.signingIn) return
  if (state.phase !== 'signed-in' && state.phase !== 'restoring' && !(state.phase === 'signed-out' && page === 'settings')) return
  event.preventDefault()
  // 按住不放只算一次；弹窗开着时不把底下的页面换掉。
  if (!event.repeat && !dialogOpen) open(page)
}

export function hasOpenDialog(except?: 'settings'): boolean {
  const dialog = except === 'settings' ? '[role="dialog"]:not(.xm-settings)' : '[role="dialog"]'
  return document.querySelector(`.xm-overlay-root ${dialog}, .xm-overlay-root [role="alertdialog"]`) !== null
}

/** 关窗确认、设置里的二级弹窗各自管理开关，关掉时外壳不一定会重新渲染。 */
export function watchDialogs(changed: () => void): () => void {
  const overlays = document.querySelector('.xm-overlay-root')
  const observer = new MutationObserver(changed)
  if (overlays) observer.observe(overlays, { childList: true, subtree: true })
  return () => observer.disconnect()
}

export function useHostShortcuts(state: ShortcutState, open: (page: ShortcutPage) => void): void {
  const latest = useRef({ state, open })
  useEffect(() => { latest.current = { state, open } })
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const { state: current, open: openPage } = latest.current
      runPageShortcut(event, current, hasOpenDialog(), openPage)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}

export interface WorkShortcutActions {
  openPage(page: ShortcutPage): void
  onSearch(): void
  onBack(): void
}

/** 光标在作品里时，主程序认出来的那几个，跟在主界面按做同一件事。 */
export function runWorkShortcut(shortcut: WorkShortcut, { openPage, onSearch, onBack }: WorkShortcutActions): void {
  if (shortcut === 'search') onSearch()
  else if (shortcut === 'back') onBack()
  else openPage(shortcut)
}
