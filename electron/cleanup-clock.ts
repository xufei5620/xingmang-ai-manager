/** 和邮件汇报的心跳一样，给系统五分钟校准时间。 */
export const cleanupRecheckMs = 5 * 60_000
const dayMs = 86_400_000

interface Reading {
  readonly date: number
  readonly at: number
}

/**
 * 仅用于按日期清理，不能靠连续唤醒或拨快系统时间跳过等待。允许自然经过的时间和
 * 一天的日历边界偏差。没有上次日期（例如刚启动的退回服务）也先等一次复核。
 */
export function createCleanupClock(previousDateMs?: number): (dateMs: number) => boolean {
  let confirmed = previousDateMs === undefined ? undefined : { date: previousDateMs, at: performance.now() }
  let pending: Reading | undefined
  return (date) => {
    const at = performance.now()
    const drift = (reading: Reading) => date - reading.date - (at - reading.at)
    if (!confirmed || drift(confirmed) > dayMs) {
      if (!pending || at < pending.at || Math.abs(drift(pending)) > dayMs) pending = { date, at }
      if (at - pending.at < cleanupRecheckMs) return false
    }
    confirmed = { date, at }
    pending = undefined
    return true
  }
}
