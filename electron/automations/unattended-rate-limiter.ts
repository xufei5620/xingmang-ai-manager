export interface UnattendedAcquireOptions {
  /** 这一次算几次生成：一批 8 张图算 8 次。默认 1。 */
  readonly units?: number
  readonly signal?: AbortSignal
  /** 要排队时叫一次，界面写「排队中」。 */
  readonly onQueued?: () => void
}

export interface UnattendedRateLimiter {
  acquire(options?: UnattendedAcquireOptions): Promise<void>
}

export interface UnattendedRateLimiterOptions {
  /** 只增不减的毫秒数。不用系统时间：客户把时间往回调，会一直排着。 */
  readonly now?: () => number
  readonly setTimer?: (callback: () => void, delayMs: number) => () => void
}

interface Waiter {
  readonly units: number
  readonly grant: () => void
}

export const UNATTENDED_WINDOW_MS = 60_000
export const UNATTENDED_MAX_UNITS = 12

function startTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  timer.unref()
  return () => clearTimeout(timer)
}

/**
 * 没人看着时 60 秒最多 12 次生成，多的排队，不拒绝。自动任务、Bot、画布工具和手机遥控共用
 * 同一个，由主进程建一次传进来；客户自己点的不走这里。
 */
export function createUnattendedRateLimiter(options: UnattendedRateLimiterOptions = {}): UnattendedRateLimiter {
  const now = options.now ?? (() => performance.now())
  const setTimer = options.setTimer ?? startTimer
  const waiters: Waiter[] = []
  let granted: { at: number; units: number }[] = []
  let cancelTimer: (() => void) | null = null

  function drain(): void {
    cancelTimer?.()
    cancelTimer = null
    const current = now()
    granted = granted.filter((entry) => current - entry.at < UNATTENDED_WINDOW_MS)
    let used = granted.reduce((total, entry) => total + entry.units, 0)
    // 只看排在最前面的：让后面的小份先走，前面的大份可能一直轮不到。
    while (waiters[0] && used + waiters[0].units <= UNATTENDED_MAX_UNITS) {
      const next = waiters.shift()!
      granted.push({ at: current, units: next.units })
      used += next.units
      next.grant()
    }
    if (waiters.length > 0) {
      cancelTimer = setTimer(drain, Math.max(1, granted[0].at + UNATTENDED_WINDOW_MS - current))
    }
  }

  return {
    acquire({ units = 1, signal, onQueued } = {}) {
      if (!Number.isInteger(units) || units < 1 || units > UNATTENDED_MAX_UNITS) {
        return Promise.reject(new RangeError('一次生成的数量不正确'))
      }
      if (signal?.aborted) return Promise.reject(signal.reason)
      return new Promise<void>((resolve, reject) => {
        function abort(): void {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          reject(signal?.reason)
          drain()
        }
        const waiter: Waiter = {
          units,
          grant() {
            signal?.removeEventListener('abort', abort)
            resolve()
          },
        }
        signal?.addEventListener('abort', abort, { once: true })
        waiters.push(waiter)
        drain()
        if (!waiters.includes(waiter)) return
        try {
          onQueued?.()
        } catch {
          // 「排队中」没显示出来，照样排着。这里报出去的话，叫的人以为没排上，那一份却还占着名额。
        }
      })
    },
  }
}

/** 整个软件只用这一份计数。只有用例才自己另建。 */
export const sharedUnattendedRateLimiter = createUnattendedRateLimiter()
