import { useLayoutEffect } from 'react'

/** 登录按钮，和点了就登的那几个存着的账号。 */
const signInButtons = 'button[type="submit"], .login-saved-account'
/** 点过登录以后，多久之内登上的算是这一下登上的。 */
const attemptMilliseconds = 10_000
/** 换画面以后多久之内的点击算是上一个画面留下的；还在连着点的，每点一下再多等一会儿。 */
const leftoverMilliseconds = 600
const repeatMilliseconds = 400
/** 连点时手会稍微动一点。 */
const samePlacePixels = 24

const pointerEvents = ['pointerdown', 'mousedown', 'click', 'dblclick'] as const

interface SignInClick {
  readonly x: number
  readonly y: number
  readonly at: number
}

/**
 * 连点「登录」，登录成功换成首页以后，多出来的几下会落到首页的卡片上。
 * 只挡这几下：点过「登录」、还点在原来那个位置的。点别处、用键盘、不是点「登录」登上的都不挡。
 */
export function useLeftoverClicks(signingIn: boolean): void {
  useLayoutEffect(() => {
    if (!signingIn) return undefined
    let last: SignInClick | null = null
    function remember(event: MouseEvent): void {
      if (event.detail > 0 && event.target instanceof Element && event.target.closest(signInButtons)) last = { x: event.clientX, y: event.clientY, at: performance.now() }
    }
    window.addEventListener('click', remember, true)
    return () => {
      window.removeEventListener('click', remember, true)
      if (last && performance.now() - last.at < attemptMilliseconds) ignoreLeftoverClicks(last)
    }
  }, [signingIn])
}

function ignoreLeftoverClicks({ x, y }: SignInClick): void {
  let until = performance.now() + leftoverMilliseconds
  function swallow(event: MouseEvent): void {
    const now = performance.now()
    if (now >= until) return stop()
    // 用键盘按下按钮时也有 click，它的次数是 0。
    if (event.type === 'click' && event.detail === 0) return
    if (Math.hypot(event.clientX - x, event.clientY - y) > samePlacePixels) return
    event.preventDefault()
    event.stopImmediatePropagation()
    until = Math.max(until, now + repeatMilliseconds)
  }
  function stop(): void {
    for (const name of pointerEvents) window.removeEventListener(name, swallow, true)
  }
  for (const name of pointerEvents) window.addEventListener(name, swallow, true)
}
