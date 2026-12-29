import { createContext, useContext, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { classNames } from './class-names'
import { isRepeatedClick } from './deliberate-click'
import { OverlayRootContext } from './Popover'
import { useTopLayerKeys } from './use-top-layer-keys'

/** 弹窗开着时顶上那条拖动条和窗口按钮，由外壳给。画在变暗的底和卡片中间：点得到，又不会盖住卡片自己的按钮。 */
export const DialogWindowContext = createContext<ReactNode>(null)

interface DialogProps {
  label: string
  width: number
  /** 离窗口顶上多远，占窗口高度的百分比。不写就上下居中。 */
  topPercent?: number
  className?: string
  /** 没有底色，内容直接浮在变暗的窗口上。 */
  bare?: boolean
  /** 点空白处也能关。要客户做决定的弹窗不开。双击打开它的那第二下不算。 */
  closeOnScrim?: boolean
  /** 选中结果会换页时，解除背景的 inert 后把焦点交给新页面。取消时仍回到原处。 */
  returnFocus?: RefObject<HTMLElement | null>
  /** 不给就不能用 Esc 关。 */
  onClose?(): void
  children: ReactNode
}

// 先开的设置可能先关，此时遮住主页的更新窗口还在。只在最后一层关掉时恢复。
const backgroundLocks = new WeakMap<Element, number>()

function silenceBackground(root: HTMLElement): () => void {
  const silenced: Element[] = []
  for (const element of root.parentElement?.children ?? []) {
    if (element === root) continue
    const count = backgroundLocks.get(element) ?? 0
    // 外壳自己禁用的元素不归弹窗恢复。
    if (count === 0 && element.hasAttribute('inert')) continue
    if (count === 0) element.setAttribute('inert', '')
    backgroundLocks.set(element, count + 1)
    silenced.push(element)
  }
  return () => {
    for (const element of silenced) {
      const count = backgroundLocks.get(element)
      if (count === 1) {
        backgroundLocks.delete(element)
        element.removeAttribute('inert')
      } else if (count) backgroundLocks.set(element, count - 1)
    }
  }
}

export function Dialog({ label, width, topPercent, className, bare, closeOnScrim, returnFocus, onClose, children }: DialogProps) {
  const overlayRoot = useContext(OverlayRootContext)
  const windowStrip = useContext(DialogWindowContext)
  const layer = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  /** 从弹窗里再打开的弹窗和菜单画在这一层里：一定盖得住这个弹窗，也只让这个弹窗点不到。 */
  const [nestedRoot, setNestedRoot] = useState<HTMLElement | null>(null)

  useLayoutEffect(() => {
    if (!overlayRoot) return undefined
    const previous = document.activeElement
    const restore = silenceBackground(overlayRoot)
    const first = panel.current?.querySelector<HTMLElement>('[data-autofocus]') ?? panel.current
    first?.focus({ preventScroll: true })
    return () => {
      restore()
      const target = returnFocus?.current ?? previous
      if (target instanceof HTMLElement) target.focus({ preventScroll: true })
    }
  }, [overlayRoot, returnFocus])

  useTopLayerKeys(layer, overlayRoot !== null, () => onClose?.())

  function closeOnEscape(event: KeyboardEvent<HTMLDivElement>) {
    // 正在用输入法打字时，Esc 是取消拼音，不是关弹窗。
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    // 不能关的弹窗也要拦下来，不然会把垫在底下的那个关掉。
    event.stopPropagation()
    onClose?.()
  }

  if (!overlayRoot) return null
  const style: CSSProperties | undefined = topPercent === undefined ? undefined : { paddingTop: `${topPercent}cqb` }
  return createPortal(
    <div ref={layer} className={classNames('xm-dialog-layer', topPercent === undefined && 'centered')} style={style} onKeyDown={closeOnEscape}>
      {/* 点空白处不把焦点带走，正在填的输入框接着能打字。 */}
      <div className="xm-dialog-scrim" onMouseDown={(event) => event.preventDefault()} onClick={closeOnScrim ? (event) => { if (!isRepeatedClick(event)) onClose?.() } : undefined} />
      {windowStrip}
      <div ref={panel} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} className={classNames(!bare && 'xm-dialog', className)} style={{ width: `min(${width}px, 100% - 48px)` }}>
        <OverlayRootContext.Provider value={nestedRoot}>{children}</OverlayRootContext.Provider>
      </div>
      <div ref={setNestedRoot} className="xm-dialog-nested" />
    </div>,
    overlayRoot,
  )
}
