type RefreshReason = 'initial' | 'interval' | 'activity' | 'foreground' | 'online'

const foregroundInterval = 60_000
const backgroundInterval = 10 * 60_000
const foregroundReuseWindow = 5_000
const activityDelay = 2_000
const maxActivityDelay = 10_000

export function createBillingRefreshClock(tick: (reason: RefreshReason) => Promise<void>) {
  let key: string | null = null
  let disposed = false
  let foreground = false
  let lastRead: { at: number; success: boolean } | undefined
  let pending: object | undefined
  let intervalTimer: ReturnType<typeof setTimeout> | undefined
  let activityTimer: ReturnType<typeof setTimeout> | undefined
  let activityDeadline = 0

  function clearIntervalTimer() {
    clearTimeout(intervalTimer)
    intervalTimer = undefined
  }

  function scheduleInterval() {
    clearIntervalTimer()
    if (!lastRead || pending) return
    const interval = foreground ? foregroundInterval : backgroundInterval
    const timer = setTimeout(() => {
      if (intervalTimer === timer) void refresh('interval')
    }, Math.max(0, Math.ceil(lastRead.at + interval - performance.now())))
    intervalTimer = timer
    timer.unref()
  }

  // 适配器只上报当前账号实际完成的读取，手动刷新和交易后的读取也从这一刻重新计时。
  function onRead(success: boolean) {
    if (!key) return
    pending = undefined
    lastRead = { at: performance.now(), success }
    scheduleInterval()
  }

  async function refresh(reason: RefreshReason) {
    if (!key) return
    clearIntervalTimer()
    const request = pending = {}
    try {
      await tick(reason)
    } catch { /* 读取失败也按原频率重试。 */ }
    // tick 可能在开始读取前就结束。只给尚未上报结果的这一次续排，不能覆盖新读取或复活旧账号。
    if (pending === request) onRead(false)
  }

  function bind(nextKey: string | null) {
    if (disposed || key === nextKey) return
    key = nextKey
    pending = undefined
    lastRead = undefined
    clearIntervalTimer()
    clearTimeout(activityTimer)
    activityTimer = undefined
    if (key) void refresh('initial')
  }

  function onUsage() {
    if (!key) return
    // 连续生成也要看到扣费，最后一次之后等两秒，但从第一条起最多等十秒。
    const now = performance.now()
    if (!activityTimer) activityDeadline = now + maxActivityDelay
    else if (now >= activityDeadline) return
    clearTimeout(activityTimer)
    const timer = setTimeout(() => {
      if (activityTimer !== timer) return
      activityTimer = undefined
      // 由适配器合并在途请求。它需要知道扣费发生了，才能在旧读取之后再补一次。
      void refresh('activity')
    }, Math.min(activityDelay, Math.ceil(activityDeadline - now)))
    activityTimer = timer
    timer.unref()
  }

  return {
    bind,
    onRead,
    onUsage,
    setForeground(next: boolean) {
      if (disposed || foreground === next) return
      foreground = next
      if (!key || pending) return
      if (foreground && (!lastRead?.success || performance.now() - lastRead.at >= foregroundReuseWindow)) {
        void refresh('foreground')
      } else {
        scheduleInterval()
      }
    },
    onOnline() { void refresh('online') },
    dispose() {
      bind(null)
      disposed = true
    },
  }
}
