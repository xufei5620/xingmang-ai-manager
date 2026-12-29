import { useLayoutEffect, useRef, useState } from 'react'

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

export interface SubmitOnceShown {
  /** 没到时候之前按钮要显示成灰的，不然点了没反应，客户以为坏了。 */
  ready: boolean
  submit(event: { readonly timeStamp: number }, action: () => void): void
}

/**
 * 弹窗里会花钱的按钮：默认弹窗出来满一秒才能点。settleMs 只管刚换上来时等多久。
 * 连点把弹窗点出来的那个按钮时，第二下正好落在它上面，客户还没看见问的是什么。
 * 就地换掉别的按钮的也用它；`replaces` 是 false 的没有顶替谁，一出来就收。
 * 点过以后按钮还留着的，跟 `useSubmitOnce` 一样停手一秒才再收。`place` 变了就当又换了一次，重新数。
 */
export function useSubmitOnceShown({ replaces = true, submitting = false, place = '', settleMs = quietMilliseconds } = {}): SubmitOnceShown {
  const [ready, setReady] = useState(!replaces)
  const readyAt = useRef(replaces ? Infinity : -Infinity)
  const lastAttempt = useRef(-Infinity)
  useLayoutEffect(() => {
    if (!replaces) return undefined
    readyAt.current = Infinity
    setReady(false)
    let timer: number | undefined
    // 过两帧，等它真的画出来了再数：画布大、电脑慢时要卡一会儿才画出来。
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        timer = window.setTimeout(() => {
          readyAt.current = performance.now()
          setReady(true)
        }, settleMs)
      })
    })
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [replaces, place, settleMs])
  return {
    ready,
    submit({ timeStamp }, action) {
      // 看的是手点下去的时候，不是轮到它的时候：电脑卡住时点的几下全排在后面，缓过来才一起到，那时按钮已经能点了。
      if (timeStamp < readyAt.current) return
      const accepted = !submitting && acceptSubmit(lastAttempt.current, timeStamp)
      lastAttempt.current = timeStamp
      if (accepted) action()
    },
  }
}

/**
 * 一片会增减、会换按钮的地方：`place` 写明现在的排法，跟刚打开时不一样以后，每变一次都要等它停稳才收。
 * 一打开就在那里、还没变过的，一点就收。
 */
export function useSubmitOnceSettled(place: string, settleMs = quietMilliseconds): SubmitOnceShown {
  const [firstPlace] = useState(place)
  const [moved, setMoved] = useState(false)
  if (!moved && place !== firstPlace) setMoved(true)
  return useSubmitOnceShown({ replaces: moved, place, settleMs })
}
