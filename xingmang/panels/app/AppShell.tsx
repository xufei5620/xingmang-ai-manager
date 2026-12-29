import { useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { classNames } from '../ui/class-names'
import type { ToastMessage } from '../ui/Toast'
import { ShellOverlayRoot } from './ShellOverlayRoot'
import { Sidebar } from './Sidebar'
import { TopBar, type TopBarProps } from './TopBar'
import type { DesktopPlatform, SidebarProps } from './types'
import { VersionBar, type VersionBarProps } from './VersionBar'
import type { WindowActions } from './WindowControls'

interface AppShellProps {
  platform: DesktopPlatform
  theme: 'light' | 'dark'
  sidebar: Omit<SidebarProps, 'collapsed' | 'theme' | 'searchShortcut'>
  accountRef?: RefObject<HTMLButtonElement | null>
  messagesRef?: RefObject<HTMLButtonElement | null>
  agentsRef?: RefObject<HTMLButtonElement | null>
  /** 进到应用里面时左侧栏收成图标，给应用自己的左栏让位置。 */
  insideApp?: boolean
  /** 页面上有返回按钮时给，快捷键跟按钮是同一个动作：Alt ←，Mac 上是 ⌘ [。打开着网页作品时不给，免得误按把它关掉。 */
  onBack?(): void
  topBar: TopBarProps
  version: VersionBarProps
  windowActions: WindowActions
  maximized?: boolean
  fullScreen?: boolean
  children: ReactNode
  overlays?: ReactNode
  toast?: ToastMessage & { key: number }
  onToastDismiss?(): void
  /** 打开「设置 › 数据隐私」。 */
  onOpenPrivacy?(): void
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

export function AppShell(props: AppShellProps) {
  const overlayRoot = useRef<HTMLDivElement | null>(null)
  const narrow = useSyncExternalStore(subscribeToWidth, readNarrow, readNarrowOnServer)
  const collapsed = Boolean(props.insideApp) || narrow
  const macos = props.platform === 'macos'
  const { onBack } = props
  const { onSearch } = props.sidebar

  useEffect(() => {
    function runShortcut(event: KeyboardEvent) {
      // 弹窗开着时不再叠一个搜索上去，也不把底下的页面换掉。
      if (event.shiftKey || overlayRoot.current?.querySelector('[role="dialog"]')) return
      const command = macos ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      const back = macos ? command && !event.altKey && event.key === '[' : event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowLeft'
      const action = command && !event.altKey && event.key.toLowerCase() === 'k' ? onSearch : back ? onBack : undefined
      if (!action) return
      event.preventDefault()
      action()
    }
    window.addEventListener('keydown', runShortcut)
    return () => window.removeEventListener('keydown', runShortcut)
  }, [macos, onBack, onSearch])

  return (
    <ShellOverlayRoot
      platform={props.platform}
      theme={props.theme}
      collapsed={collapsed}
      windowActions={props.windowActions}
      maximized={props.maximized}
      fullScreen={props.fullScreen}
      overlayRef={overlayRoot}
      overlays={props.overlays}
      toast={props.toast}
      onToastDismiss={props.onToastDismiss}
      onOpenPrivacy={props.onOpenPrivacy}
    >
      <Sidebar {...props.sidebar} accountRef={props.accountRef} agentsRef={props.agentsRef} collapsed={collapsed} theme={props.theme} searchShortcut={macos ? '⌘K' : 'Ctrl K'} />
      <TopBar {...props.topBar} platform={props.platform} messagesRef={props.messagesRef} windowActions={props.windowActions} maximized={props.maximized} />
      <main className={classNames('xm-main', collapsed && 'wide')}>
        <div className="xm-drag-strip" />
        {props.children}
      </main>
      <VersionBar {...props.version} />
    </ShellOverlayRoot>
  )
}
