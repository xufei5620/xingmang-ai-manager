import { useContext, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { classNames } from './class-names'
import { OverlayRootContext } from './Popover'

interface DialogProps {
  label: string
  width: number
  /** 离窗口顶上多远，占窗口高度的百分比。不写就上下居中。 */
  topPercent?: number
  className?: string
  /** 没有底色，内容直接浮在变暗的窗口上。 */
  bare?: boolean
  /** 点空白处也能关。要客户做决定的弹窗不开。 */
  closeOnScrim?: boolean
  /** 不给就不能用 Esc 关。 */
  onClose?(): void
  children: ReactNode
}

/** 弹窗后面的内容要点不到、也念不到。只收回自己加上的 inert，叠着开两个弹窗时互不影响。 */
function silenceBackground(root: HTMLElement): () => void {
  const silenced = [...(root.parentElement?.children ?? [])].filter((element) => element !== root && !element.hasAttribute('inert'))
  for (const element of silenced) element.setAttribute('inert', '')
  return () => {
    for (const element of silenced) element.removeAttribute('inert')
  }
}

export function Dialog({ label, width, topPercent, className, bare, closeOnScrim, onClose, children }: DialogProps) {
  const overlayRoot = useContext(OverlayRootContext)
  const panel = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const root = overlayRoot?.current
    if (!root) return undefined
    const previous = document.activeElement
    const restore = silenceBackground(root)
    const first = panel.current?.querySelector<HTMLElement>('[data-autofocus]') ?? panel.current
    first?.focus({ preventScroll: true })
    return () => {
      restore()
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true })
    }
  }, [overlayRoot])

  function closeOnEscape(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || !onClose) return
    event.stopPropagation()
    onClose()
  }

  if (!overlayRoot?.current) return null
  const style: CSSProperties = topPercent === undefined ? { justifyContent: 'center' } : { paddingTop: `${topPercent}cqb` }
  return createPortal(
    <div className="xm-dialog-layer" style={style} onKeyDown={closeOnEscape}>
      <div className="xm-dialog-scrim" onClick={closeOnScrim ? onClose : undefined} />
      <div ref={panel} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} className={classNames(!bare && 'xm-dialog', className)} style={{ width: `min(${width}px, 100% - 48px)` }}>
        {children}
      </div>
    </div>,
    overlayRoot.current,
  )
}
