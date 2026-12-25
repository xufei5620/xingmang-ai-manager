import { useEffect, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { classNames } from '../ui/class-names'
import { OverlayRootContext } from '../ui/Popover'
import { Toast, type ToastMessage } from '../ui/Toast'
import { Sidebar } from './Sidebar'
import type { DesktopPlatform, SidebarProps } from './types'
import { WindowControls, type WindowActions } from './WindowControls'

interface AppShellProps {
  platform: DesktopPlatform
  theme: 'light' | 'dark'
  sidebar: Omit<SidebarProps, 'collapsed' | 'theme' | 'searchShortcut'>
  accountRef?: RefObject<HTMLButtonElement | null>
  messagesRef?: RefObject<HTMLButtonElement | null>
  /** 进到应用里面时左侧栏收成图标，给应用自己的左栏让位置。 */
  insideApp?: boolean
  /** 页面顶上是整幅画面，窗口按钮改成浮在画上的样子。 */
  overHero?: boolean
  windowActions: WindowActions
  maximized?: boolean
  children: ReactNode
  overlays?: ReactNode
  toast?: ToastMessage & { key: number }
  onToastDismiss?(): void
}

/** 比这个窄，左侧栏自动收成图标，主面板才放得下输入框。 */
export const narrowWindowQuery = '(max-width: 1179px)'

function subscribeToWidth(onChange: () => void): () => void {
  const query = window.matchMedia(narrowWindowQuery)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

function readNarrow(): boolean {
  return window.matchMedia(narrowWindowQuery).matches
}

function readNarrowOnServer(): boolean {
  return false
}

function ignoreDismiss() {}

export function AppShell(props: AppShellProps) {
  const [overlayRoot, setOverlayRoot] = useState<HTMLDivElement | null>(null)
  const narrow = useSyncExternalStore(subscribeToWidth, readNarrow, readNarrowOnServer)
  const collapsed = Boolean(props.insideApp) || narrow
  const macos = props.platform === 'macos'
  const { onSearch } = props.sidebar

  useEffect(() => {
    function openSearch(event: KeyboardEvent) {
      const command = macos ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      // 弹窗开着时不再叠一个搜索上去。
      if (!command || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k' || overlayRoot?.querySelector('[role="dialog"]')) return
      event.preventDefault()
      onSearch()
    }
    window.addEventListener('keydown', openSearch)
    return () => window.removeEventListener('keydown', openSearch)
  }, [macos, onSearch, overlayRoot])

  return (
    <OverlayRootContext.Provider value={overlayRoot}>
      <div className="xm-app" data-theme={props.theme} data-platform={props.platform}>
        <Sidebar {...props.sidebar} accountRef={props.accountRef} messagesRef={props.messagesRef} collapsed={collapsed} theme={props.theme} searchShortcut={macos ? '⌘K' : 'Ctrl K'} />
        <main className={classNames('xm-main', collapsed && 'wide', props.overHero && 'over-hero')}>
          <div className="xm-drag-strip" />
          {props.children}
          {!macos && <WindowControls actions={props.windowActions} maximized={props.maximized} />}
        </main>
        <div className="xm-overlay-root" ref={setOverlayRoot} data-collapsed={collapsed}>
          <div className={classNames('xm-dialog-window', props.overHero && 'over-hero')}>
            {!macos && <WindowControls actions={props.windowActions} maximized={props.maximized} />}
          </div>
          {props.overlays}
          {props.toast && <Toast key={props.toast.key} message={props.toast} onDismiss={props.onToastDismiss ?? ignoreDismiss} />}
        </div>
      </div>
    </OverlayRootContext.Provider>
  )
}
