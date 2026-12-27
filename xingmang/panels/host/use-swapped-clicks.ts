import { useLayoutEffect } from 'react'

/** 点了会做事的东西。画布、文字这些不在里面，在它们上面连点照旧。 */
const controlSelector = 'button, a[href], summary, label, select, input:not([type=text]), [role=button], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option], [role=tab], [role=switch], [role=checkbox], [role=radio]'
/** 系统没当成双击的（点得慢一点，或者电脑上的双击设得短），在同一处这么快又点一下，也是连点。 */
const repeatMilliseconds = 500
/** 连点时手会稍微动一点。 */
const samePlacePixels = 5

interface ClickTarget {
  readonly control: Element | null
  readonly label: string
}

interface LastClick {
  readonly x: number
  readonly y: number
  readonly at: number
}

/**
 * 点完一下，原处换成了别的按钮（「发送」换成「停止」、「暂停」换成「恢复运行」、删掉一行后下一行补上来），
 * 双击的第二下会正好落在它上面，客户还没看见它是什么。在窗口最外面统一挡掉这一下：
 * 同一串连点里，点到的已经不是第一下那个，或者上面的字变了，就不算。
 * 按钮没换的照样算，翻页、加减数量可以连着点。用键盘按的不管。
 */
export function useSwappedClicks(): void {
  useLayoutEffect(() => {
    let first: ClickTarget | null = null
    let last: LastClick | null = null
    let ignored = false
    function onClick(event: MouseEvent): void {
      // 用键盘按下按钮，和点文字替按钮点的那一下，次数是 0。
      if (event.detail === 0 || !(event.target instanceof Element)) return
      const target = readTarget(event.target)
      const repeated = event.detail > 1 || (last !== null && isSamePlace(last, event) && event.timeStamp - last.at < repeatMilliseconds)
      last = { x: event.clientX, y: event.clientY, at: event.timeStamp }
      ignored = repeated && first !== null && !isSameTarget(first, target)
      if (ignored) return ignore(event)
      first = target
    }
    function onDoubleClick(event: MouseEvent): void {
      if (ignored) ignore(event)
    }
    window.addEventListener('click', onClick, true)
    window.addEventListener('dblclick', onDoubleClick, true)
    return () => {
      window.removeEventListener('click', onClick, true)
      window.removeEventListener('dblclick', onDoubleClick, true)
    }
  }, [])
}

function readTarget(element: Element): ClickTarget {
  const nearest = element.closest(controlSelector)
  // 点文字等于点它旁边的勾选框，两个算同一个。
  const control = nearest instanceof HTMLLabelElement ? nearest.control ?? nearest : nearest
  return { control, label: control ? control.getAttribute('aria-label') ?? control.textContent ?? '' : '' }
}

function isSameTarget(first: ClickTarget, second: ClickTarget): boolean {
  return first.control === second.control && first.label === second.label
}

function isSamePlace(last: LastClick, { clientX, clientY }: MouseEvent): boolean {
  return Math.hypot(clientX - last.x, clientY - last.y) <= samePlacePixels
}

function ignore(event: MouseEvent): void {
  event.preventDefault()
  event.stopImmediatePropagation()
}
