import { useEffect, useState } from 'react'

/** 防晚回来的旧结果盖掉新的（AGENTS.md T6）。跟旧界面那份同名同用法，这边不能引用 src/，所以自己有一份。 */
export interface LatestRequest {
  /** 开始一次新请求。返回的函数只在这次仍是最后一次时为真。 */
  begin(): () => boolean
  /** 不开始新请求，只记下这一刻，之后有人 begin()、invalidate() 或组件卸载才变假。 */
  capture(): () => boolean
  /** 不发新请求，只把手上的全部作废。 */
  invalidate(): void
}

export function createLatestRequest(): LatestRequest {
  let sequence = 0
  function capture() {
    const id = sequence
    return () => id === sequence
  }
  return {
    begin() {
      sequence += 1
      return capture()
    },
    capture,
    invalidate() { sequence += 1 },
  }
}

/** 同一个组件里拿到的始终是同一份，卸载时自己作废。 */
export function useLatestRequest(): LatestRequest {
  const [latest] = useState(createLatestRequest)
  useEffect(() => latest.invalidate, [latest])
  return latest
}
