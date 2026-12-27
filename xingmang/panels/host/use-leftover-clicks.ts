import { useLayoutEffect } from 'react'

/** 换画面以后多久之内的点击算是上一个画面留下的。 */
export const leftoverClickMilliseconds = 600
/** 还在连着点的，每点一下再多等这么久。 */
const repeatedClickMilliseconds = 400

const pointerEvents = ['pointerdown', 'mousedown', 'click', 'dblclick'] as const

/**
 * 点「登录」连点了几下，登录成功换成首页以后，多出来的几下会落到首页的卡片上。
 * 从登录画面换出来的头一小会儿不收鼠标点击，客户还在连着点就接着等；键盘不受影响。
 */
export function useLeftoverClicks(signingIn: boolean): void {
  useLayoutEffect(() => {
    if (!signingIn) return undefined
    // 离开登录画面的那一刻开始算，比新画面第一次能点到早。
    return ignoreLeftoverClicks
  }, [signingIn])
}

function ignoreLeftoverClicks(): void {
  let until = performance.now() + leftoverClickMilliseconds
  function swallow(event: Event): void {
    const now = performance.now()
    if (now >= until) return stop()
    // 用键盘按下按钮时也有 click，它的次数是 0。
    if (event.type === 'click' && event instanceof MouseEvent && event.detail === 0) return
    event.preventDefault()
    event.stopImmediatePropagation()
    until = Math.max(until, now + repeatedClickMilliseconds)
  }
  function stop(): void {
    for (const name of pointerEvents) window.removeEventListener(name, swallow, true)
  }
  for (const name of pointerEvents) window.addEventListener(name, swallow, true)
}
