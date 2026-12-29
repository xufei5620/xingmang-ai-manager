import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** 原生 title 只在鼠标悬停时出现。键盘提示放在弹出层，避免被工具栏和滚动区裁掉。 */
export function KeyboardHint({ main }: { main: RefObject<HTMLElement | null> }) {
  const [button, setButton] = useState<HTMLButtonElement | null>(null)
  useEffect(() => {
    const area = main.current?.parentElement
    if (!area) return
    function show(event: FocusEvent) {
      const item = event.target
      if (!(item instanceof HTMLButtonElement) || !item.matches(':focus-visible') || !item.closest('.xm-main, .xm-overlay-root')) return
      if (!item.textContent?.trim() && item.querySelector('svg')) setButton(item)
    }
    function hide() { setButton(null) }
    area.addEventListener('focusin', show)
    area.addEventListener('focusout', hide)
    area.addEventListener('pointerdown', hide)
    return () => {
      area.removeEventListener('focusin', show)
      area.removeEventListener('focusout', hide)
      area.removeEventListener('pointerdown', hide)
    }
  }, [main])

  const text = button?.title || button?.ariaLabel
  return button && text ? <HintLabel button={button} text={text} /> : null
}

function HintLabel({ button, text }: { button: HTMLButtonElement; text: string }) {
  const hint = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    function place() {
      const label = hint.current
      const root = label?.parentElement
      if (!label || !root) return
      const box = button.getBoundingClientRect()
      const bounds = root.getBoundingClientRect()
      // 优先放在按钮下方，避免挡住输入框里的字和上一行选项。靠近窗口底边时再翻到上方。
      const gap = 8
      const height = label.offsetHeight
      const below = bounds.bottom - box.bottom >= height + gap * 2
      const left = box.left - bounds.left + (box.width - label.offsetWidth) / 2
      const top = below ? box.bottom + gap + height / 2 : box.top - gap - height / 2
      label.style.left = Math.max(gap, Math.min(left, bounds.width - label.offsetWidth - gap)) + 'px'
      label.style.top = top - bounds.top + 'px'
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [button, text])

  return <div ref={hint} className="xm-tooltip xm-nowrap" style={{ maxWidth: 'calc(100% - 16px)' }} aria-hidden="true">{text}</div>
}
