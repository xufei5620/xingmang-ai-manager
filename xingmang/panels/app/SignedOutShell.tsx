import type { KeyboardEvent, ReactNode } from 'react'
import { classNames } from '../ui/class-names'
import type { ToastMessage } from '../ui/Toast'
import { ShellOverlayRoot } from './ShellOverlayRoot'
import type { DesktopPlatform } from './types'
import { WindowControls, type WindowActions } from './WindowControls'

export interface SignedOutShellProps {
  platform: DesktopPlatform
  theme: 'light' | 'dark'
  /** 顶上是整幅画面，窗口按钮改成浮在画上的样子。 */
  overHero?: boolean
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

const focusableSelector = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ')

function isHiddenByStyle(element: HTMLElement, boundary: HTMLElement): boolean {
  if (typeof getComputedStyle !== 'function') return false
  let current: HTMLElement | null = element
  while (current) {
    const style = getComputedStyle(current)
    if (style.display === 'none' || style.visibility === 'hidden') return true
    if (current === boundary) break
    current = current.parentElement
  }
  return false
}

export function getSignedOutFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(focusableSelector)].filter((element) => {
    if (element.tabIndex < 0) return false
    if (element.closest('[inert], [hidden], [aria-hidden="true"]')) return false
    return !isHiddenByStyle(element, container)
  })
}

export function resolveWrappedFocusTarget(
  focusables: ReadonlyArray<HTMLElement>,
  active: Element | null,
  shiftKey: boolean,
): HTMLElement | null {
  if (focusables.length === 0) return null
  const index = active instanceof HTMLElement ? focusables.indexOf(active) : -1
  if (shiftKey) {
    return index <= 0 ? focusables[focusables.length - 1] ?? null : null
  }
  return index === -1 || index >= focusables.length - 1 ? focusables[0] ?? null : null
}

export function containSignedOutKeyboardFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
  const focusables = getSignedOutFocusableElements(event.currentTarget)
  if (focusables.length === 0) {
    event.preventDefault()
    return
  }
  const active = typeof document !== 'undefined' ? document.activeElement : null
  const next = resolveWrappedFocusTarget(focusables, active, event.shiftKey)
  if (!next) return
  event.preventDefault()
  next.focus({ preventScroll: true })
}

export function SignedOutShell(props: SignedOutShellProps) {
  const macos = props.platform === 'macos'
  return (
    <ShellOverlayRoot
      platform={props.platform}
      theme={props.theme}
      signedOut
      overHero={props.overHero}
      windowActions={props.windowActions}
      maximized={props.maximized}
      fullScreen={props.fullScreen}
      overlays={props.overlays}
      toast={props.toast}
      onToastDismiss={props.onToastDismiss}
      onOpenPrivacy={props.onOpenPrivacy}
      onKeyDown={containSignedOutKeyboardFocus}
    >
      <main className={classNames('xm-signed-out', props.overHero && 'over-hero')}>
        <div className="xm-drag-strip" />
        {props.children}
        {!macos && <WindowControls actions={props.windowActions} maximized={props.maximized} />}
      </main>
    </ShellOverlayRoot>
  )
}
