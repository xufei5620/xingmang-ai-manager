import { useRef } from 'react'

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
