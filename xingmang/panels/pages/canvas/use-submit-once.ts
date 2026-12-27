import { useEffect, useRef, type RefObject } from 'react'

const quietMilliseconds = 1000

/**
 * 会花钱的按钮都从这里过：连点、按住回车不放，只算一次。
 * 每多点一下就重新数一秒，停手以后才能再提交。
 */
export function acceptSubmit(lastAttempt: number, now: number): boolean {
  return now - lastAttempt >= quietMilliseconds
}

function submitWhenQuiet(lastAttempt: RefObject<number>, submitting: boolean, action: () => void): void {
  const accepted = !submitting && acceptSubmit(lastAttempt.current, performance.now())
  lastAttempt.current = performance.now()
  if (accepted) action()
}

export function useSubmitOnce(submitting = false): (action: () => void) => void {
  const lastAttempt = useRef(-Infinity)
  return (action) => submitWhenQuiet(lastAttempt, submitting, action)
}

/**
 * 弹窗里会花钱的按钮：弹窗出来就当点过一下，停手一秒才收。
 * 连点把弹窗点出来的那个按钮时，第二下正好落在它上面，客户还没看见问的是什么。
 * 就地换掉别的按钮的也用它；`replaces` 是 false 的没有顶替谁，一出来就收。
 */
export function useSubmitOnceShown(replaces = true, submitting = false): (action: () => void) => void {
  const lastAttempt = useRef(replaces ? Infinity : -Infinity)
  useEffect(() => {
    if (!replaces) return undefined
    // 过两帧，等它真的画出来了再数。画布大、电脑慢时要卡一会儿才画出来，卡着的时候点的几下全排在后面等着。
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => { lastAttempt.current = performance.now() })
    })
    return () => cancelAnimationFrame(frame)
  }, [replaces])
  return (action) => submitWhenQuiet(lastAttempt, submitting, action)
}
