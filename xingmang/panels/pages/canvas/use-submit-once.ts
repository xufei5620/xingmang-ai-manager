import { useEffect, useRef, useState } from 'react'

const quietMilliseconds = 1000

/**
 * 会花钱的按钮都从这里过：连点、按住回车不放，只算一次。
 * 每多点一下就重新数一秒，停手以后才能再提交。
 */
export function acceptSubmit(lastAttempt: number, now: number): boolean {
  return now - lastAttempt >= quietMilliseconds
}

export function useSubmitOnce(submitting = false): (action: () => void) => void {
  const lastAttempt = useRef(-Infinity)
  return (action) => {
    const accepted = !submitting && acceptSubmit(lastAttempt.current, performance.now())
    lastAttempt.current = performance.now()
    if (accepted) action()
  }
}

interface SubmitOnceShown {
  /** 没到时候之前按钮要显示成灰的，不然点了没反应，客户以为坏了。 */
  ready: boolean
  submit(event: { readonly timeStamp: number }, action: () => void): void
}

/**
 * 弹窗里会花钱的按钮：弹窗出来满一秒才能点。
 * 连点把弹窗点出来的那个按钮时，第二下正好落在它上面，客户还没看见问的是什么。
 */
export function useSubmitOnceShown(): SubmitOnceShown {
  const [ready, setReady] = useState(false)
  const readyAt = useRef(Infinity)
  useEffect(() => {
    let timer: number | undefined
    // 过两帧，等它真的画出来了再数：画布大、电脑慢时要卡一会儿才画出来。
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        timer = window.setTimeout(() => {
          readyAt.current = performance.now()
          setReady(true)
        }, quietMilliseconds)
      })
    })
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [])
  return {
    ready,
    submit(event, action) {
      // 看的是手点下去的时候，不是轮到它的时候：电脑卡住时点的几下全排在后面，缓过来才一起到，那时按钮已经能点了。
      if (event.timeStamp < readyAt.current) return
      readyAt.current = event.timeStamp + quietMilliseconds
      action()
    },
  }
}
