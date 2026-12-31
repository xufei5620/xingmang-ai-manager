import { useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { classNames } from '../ui/class-names'
import { isImeComposing } from '../ui/ime'
import type { ToastMessage } from '../ui/Toast'
import { isWorkPage } from './features'
import { KeyboardHint } from './KeyboardHint'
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
  /** 续登还要输验证码时，原页面留在下面，键盘和焦点只交给登录页。 */
  verificationScreen?: ReactNode
  /** 侧栏收放时，已经打开的账号菜单也要跟着换位置和内容。 */
  overlays?: ReactNode | ((sidebarCollapsed: boolean) => ReactNode)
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
  const main = useRef<HTMLElement>(null)
  const narrow = useSyncExternalStore(subscribeToWidth, readNarrow, readNarrowOnServer)
  const collapsed = Boolean(props.insideApp) || narrow
  const overlays = typeof props.overlays === 'function' ? props.overlays(collapsed) : props.overlays
  const macos = props.platform === 'macos'
  const verifying = Boolean(props.verificationScreen)
  const { onBack } = props
  const { activeId, onSearch } = props.sidebar

  useEffect(() => {
    if (verifying) return
    function runShortcut(event: KeyboardEvent) {
      // 弹窗开着时不再叠一个搜索上去，也不把底下的页面换掉。
      if (event.defaultPrevented || event.shiftKey || isImeComposing(event) || overlayRoot.current?.querySelector('[role="dialog"], [role="alertdialog"]')) return
      if (event.key === 'Escape') {
        if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || overlayRoot.current?.querySelector('[role="menu"]')) return
        if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest('input, textarea, select, [role="textbox"]'))) return
        // 网页作品不允许键盘退出。帮助文章等有自己的上一级，跟画面上那颗返回按钮走。
        if (isWorkPage(activeId) && !onBack) return
        const button = main.current?.querySelector<HTMLButtonElement>('button.xm-back')
        if (button && button.checkVisibility() && !button.closest('[inert]')) {
          event.preventDefault()
          button.click()
        } else if (!button && onBack) {
          event.preventDefault()
          onBack()
        }
        return
      }
      const command = macos ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      const back = macos ? command && !event.altKey && event.key === '[' : event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowLeft'
      const action = command && !event.altKey && event.key.toLowerCase() === 'k' ? onSearch : back ? onBack : undefined
      if (!action) return
      event.preventDefault()
      action()
    }
    window.addEventListener('keydown', runShortcut)
    return () => window.removeEventListener('keydown', runShortcut)
  }, [macos, activeId, onBack, onSearch, verifying])

  const workspace = (
    <ShellOverlayRoot
      platform={props.platform}
      theme={props.theme}
      collapsed={collapsed}
      windowActions={props.windowActions}
      maximized={props.maximized}
      fullScreen={props.fullScreen}
      overlayRef={overlayRoot}
      overlays={<>{overlays}<KeyboardHint main={main} /></>}
      toast={props.toast}
      onToastDismiss={props.onToastDismiss}
      onOpenPrivacy={props.onOpenPrivacy}
    >
      <Sidebar {...props.sidebar} accountRef={props.accountRef} agentsRef={props.agentsRef} collapsed={collapsed} theme={props.theme} searchShortcut={macos ? '⌘K' : 'Ctrl K'} />
      <TopBar {...props.topBar} platform={props.platform} messagesRef={props.messagesRef} windowActions={props.windowActions} maximized={props.maximized} />
      <main ref={main} className={classNames('xm-main', collapsed && 'wide')}>
        <div className="xm-drag-strip" />
        {props.children}
      </main>
      <VersionBar {...props.version} />
    </ShellOverlayRoot>
  )
  // 保留弹窗的挂载点，验证结束时输入框才不会被重建。
  return <><div hidden={verifying} inert={verifying}>{workspace}</div>{props.verificationScreen}</>
}
