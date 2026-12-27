import { useCallback, useEffect, useRef, type MouseEvent } from 'react'

// 点「安装」后正在装的卡片会换位置、大卡上那颗会换成「取消」，鼠标没动、隔一两秒再点一下，
// 点到的已经是别的按钮。这一下算点空；鼠标挪过、滚过，或者过了几秒再点，照常。

export interface ClickSpot {
  x: number
  y: number
  /** 点到的按钮（data-testid）。 */
  button: string
  /** 毫秒，两次点击用同一把钟。 */
  at: number
}

export const strayClickWindowMs = 3_000
/** 按下去时手会带一点，这么近算没动。 */
const stillPixels = 4

export function samePlace(first: Pick<ClickSpot, 'x' | 'y'>, second: Pick<ClickSpot, 'x' | 'y'>): boolean {
  return Math.abs(first.x - second.x) <= stillPixels && Math.abs(first.y - second.y) <= stillPixels
}

export function isStrayClick(last: ClickSpot | null, next: ClickSpot): boolean {
  return last !== null && last.button !== next.button && next.at - last.at < strayClickWindowMs && samePlace(last, next)
}

/** 工具卡片右下那颗和大卡那颗，写着「安装」的时候。 */
function startsInstall(button: HTMLElement, id: string): boolean {
  return /^(tool-.+-primary|home-hero-install)$/.test(id) && Boolean(button.textContent?.includes('安装'))
}

/** 挂在首页最外层的 onClickCapture。键盘和读屏的点击 detail 是 0，不拦。 */
export function useStrayClickGuard(): (event: MouseEvent<HTMLElement>) => void {
  const last = useRef<ClickSpot | null>(null)
  useEffect(() => {
    const moved = (event: PointerEvent) => {
      if (last.current && !samePlace(last.current, { x: event.clientX, y: event.clientY })) last.current = null
    }
    const scrolled = () => { last.current = null }
    window.addEventListener('pointermove', moved, true)
    window.addEventListener('wheel', scrolled, { capture: true, passive: true })
    return () => {
      window.removeEventListener('pointermove', moved, true)
      window.removeEventListener('wheel', scrolled, true)
    }
  }, [])
  return useCallback((event: MouseEvent<HTMLElement>) => {
    // 首页弹出来的菜单、弹窗也会冒泡到这里，它们不归这条管。
    if (event.detail === 0 || !(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return
    const button = event.target.closest<HTMLElement>('button')
    const id = button?.dataset.testid
    if (!button || !id) return
    const next = { x: event.clientX, y: event.clientY, button: id, at: event.timeStamp }
    if (isStrayClick(last.current, next)) {
      event.preventDefault()
      event.stopPropagation()
    } else last.current = startsInstall(button, id) ? next : null
  }, [])
}
