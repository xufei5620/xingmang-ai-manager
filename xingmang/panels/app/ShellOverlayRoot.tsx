import { createContext, useCallback, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { classNames } from '../ui/class-names'
import { DialogWindowContext } from '../ui/Dialog'
import { OverlayRootContext } from '../ui/Popover'
import { Toast, type ToastMessage } from '../ui/Toast'
import { ProblemReportingNotice } from './ProblemReportingNotice'
import type { DesktopPlatform } from './types'
import { WindowControls, type WindowActions } from './WindowControls'

export const DesktopPlatformContext = createContext<DesktopPlatform | undefined>(undefined)

export interface ShellOverlayRootProps {
  platform: DesktopPlatform
  theme: 'light' | 'dark'
  collapsed?: boolean
  signedOut?: boolean
  overHero?: boolean
  windowActions: WindowActions
  maximized?: boolean
  fullScreen?: boolean
  overlayRef?: RefObject<HTMLDivElement | null>
  onKeyDown?(event: KeyboardEvent<HTMLDivElement>): void
  children: ReactNode
  overlays?: ReactNode
  toast?: ToastMessage & { key: number }
  onToastDismiss?(): void
  /** 打开「设置 › 数据隐私」。 */
  onOpenPrivacy?(): void
}

function ignoreDismiss() {}

export function ShellOverlayRoot(props: ShellOverlayRootProps) {
  const [overlayRoot, setOverlayRoot] = useState<HTMLDivElement | null>(null)
  const macos = props.platform === 'macos'
  const { overlayRef } = props

  const attachOverlayRoot = useCallback((node: HTMLDivElement | null) => {
    setOverlayRoot(node)
    if (overlayRef) overlayRef.current = node
  }, [overlayRef])

  const dialogWindow = (
    <div className={classNames('xm-dialog-window', props.overHero && 'over-hero')}>
      {!macos && <WindowControls actions={props.windowActions} maximized={props.maximized} />}
    </div>
  )

  return (
    <OverlayRootContext.Provider value={overlayRoot}>
      <DialogWindowContext.Provider value={dialogWindow}>
        <DesktopPlatformContext.Provider value={props.platform}>
          <div className="xm-app" data-theme={props.theme} data-platform={props.platform} data-full-screen={props.fullScreen || undefined} data-collapsed={props.collapsed} onKeyDown={props.onKeyDown}>
            {props.children}
            <div
              className="xm-overlay-root"
              ref={attachOverlayRoot}
              data-collapsed={props.collapsed}
              data-signed-out={props.signedOut ? 'true' : undefined}
            >
              {props.overlays}
              {props.toast
                ? <Toast key={props.toast.key} message={props.toast} onDismiss={props.onToastDismiss ?? ignoreDismiss} />
                : <ProblemReportingNotice onOpenPrivacy={props.onOpenPrivacy} />}
            </div>
          </div>
        </DesktopPlatformContext.Provider>
      </DialogWindowContext.Provider>
    </OverlayRootContext.Provider>
  )
}
