import {
  correctMark, latestSlot, nextSlot, startDelayMs,
  type AutomationSchedule, type LocalSlot, type ScheduledSlot, type SlotMark,
} from './schedule'

/** `after`：启用、恢复、改时间时传 localSlot(now)，领到一次就存成那一次的 slot。`before`：onClockCorrected 给过就一起传回来。 */
export interface ArmedTask extends SlotMark {
  readonly schedule: AutomationSchedule
}

export interface DueTask {
  readonly taskId: string
  readonly slot: LocalSlot
  /** 按哪一份时间算出来的。领号时拿它核对：客户可能刚好改了时间。 */
  readonly schedule: AutomationSchedule
  readonly scheduledFor: Date
  /** 关机、睡眠错过以后补的那一次。错过几次都只给最近一次。 */
  readonly late: boolean
}

/** retry 是领号没写进硬盘：不能开始，也不算跑过，过一会儿再来。 */
export type DueTaskOutcome = 'claimed' | 'retry'

export interface TaskScheduler {
  arm(taskId: string, task: ArmedTask): void
  cancel(taskId: string): void
  /** 联网、登录以后马上核对一遍，不等下一次心跳。刚睡醒时会等满半分钟再跑。 */
  wake(): void
  /** 系统说电脑刚醒来。睡得短的，光看定时器看不出来。 */
  resumed(): void
  /** 已经领过号的补收也要等网络恢复，和定时任务共用同一段等待时间。 */
  wakeGraceLeft(): number
  dispose(): void
}

export interface TaskSchedulerOptions {
  readonly now?: () => Date
  /** 返回取消函数。 */
  readonly setTimer?: (callback: () => void, delayMs: number) => () => void
  readonly startDelay?: (taskId: string) => number
  readonly onDue: (due: DueTask) => DueTaskOutcome | Promise<DueTaskOutcome>
  /** 发现电脑时间调错过，时间点换算过了：把 mark 的两项都存进硬盘，重启后原样传给 arm。没有 before 就把存着的那项去掉。 */
  readonly onClockCorrected?: (taskId: string, mark: SlotMark) => void | Promise<void>
  readonly onError?: (error: unknown) => void
}

// 定时器在睡眠时不走，系统时间也会被改。每分钟按当前时间重算一次，这两样都不用另外监听。
const HEARTBEAT_MS = 60_000
const LATE_AFTER_MS = 5 * 60_000
/** 定时器比该响的时候晚这么多，就是刚睡醒。电脑忙的时候也会晚一两秒，那不算。 */
const SLEPT_AFTER_MS = 10_000
/** 刚睡醒时网多半还没连上，马上补跑只会白白算一次没做成。 */
const WAKE_GRACE_MS = 30_000

function startTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  timer.unref()
  return () => clearTimeout(timer)
}

export function createTaskScheduler(options: TaskSchedulerOptions): TaskScheduler {
  const now = options.now ?? (() => new Date())
  const setTimer = options.setTimer ?? startTimer
  const startDelay = options.startDelay ?? startDelayMs
  const tasks = new Map<string, ArmedTask>()
  const claiming = new Set<string>()
  const storing = new Map<string, Promise<void>>()
  let cancelTimer: (() => void) | null = null
  /** 定时器该在什么时候响，按电脑时间算。 */
  let expectedAt: number | null = null
  let wokeAt: number | null = null
  let disposed = false

  function schedule(delayMs: number): void {
    const current = now().getTime()
    // 重新定时之前先看一眼，不然刚睡醒就有人改任务，这一觉就看不出来了。
    noteSleep(current)
    cancelTimer?.()
    const active = !disposed && tasks.size > 0
    cancelTimer = active ? setTimer(check, delayMs) : null
    expectedAt = active ? current + delayMs : null
  }

  function noteSleep(current: number): void {
    if (expectedAt === null || current - expectedAt <= SLEPT_AFTER_MS) return
    wokeAt = current
    expectedAt = null
  }

  /** 刚睡醒还要等多久。等的时候电脑时间又往回拨了的，不再等，不然可能一等就是一年。 */
  function graceLeft(current: number): number {
    if (wokeAt === null || current < wokeAt || current >= wokeAt + WAKE_GRACE_MS) {
      wokeAt = null
      return 0
    }
    return wokeAt + WAKE_GRACE_MS - current
  }

  function findDue(taskId: string, task: ArmedTask, current: Date): ScheduledSlot | null {
    const found = latestSlot(task.schedule, current, startDelay(taskId))
    return found && found.slot > task.after ? found : null
  }

  async function claim(taskId: string, task: ArmedTask, found: ScheduledSlot, current: Date): Promise<void> {
    claiming.add(taskId)
    try {
      // 改正的时间点先存完再领号，不然它会晚一步写进硬盘，把刚领到的那一次盖回旧的，重启后又跑一遍。
      // 即使不用等写盘，也让这一轮的系统事件发完：线路监听可能先报联网，随后才报电脑唤醒。
      await storing.get(taskId)
      if (disposed || tasks.get(taskId) !== task || graceLeft(now().getTime()) > 0) return
      const outcome = await options.onDue({
        taskId,
        slot: found.slot,
        schedule: task.schedule,
        scheduledFor: found.at,
        late: current.getTime() - found.at.getTime() > LATE_AFTER_MS,
      })
      // 领号期间客户可能改了时间或关掉了任务，那时以新的为准。
      if (outcome === 'claimed' && tasks.get(taskId) === task) tasks.set(taskId, { ...task, after: found.slot })
    } catch (error) {
      options.onError?.(error)
    } finally {
      claiming.delete(taskId)
    }
  }

  function correct(taskId: string, task: ArmedTask, current: Date): ArmedTask {
    const mark = correctMark(task, current)
    if (mark === task) return task
    const next: ArmedTask = { ...mark, schedule: task.schedule }
    tasks.set(taskId, next)
    // 没存成也不要紧：这次打开期间以内存里的为准，重启后会再换算一次。
    // 轮到它写的时候客户已经改过任务，就不写了，别盖掉新的。
    const stored = (storing.get(taskId) ?? Promise.resolve())
      .then(() => (tasks.get(taskId) === next ? options.onClockCorrected?.(taskId, mark) : undefined))
      .catch((error: unknown) => options.onError?.(error))
      .finally(() => { if (storing.get(taskId) === stored) storing.delete(taskId) })
    storing.set(taskId, stored)
    return next
  }

  function check(): void {
    if (disposed) return
    const current = now()
    noteSleep(current.getTime())
    const grace = graceLeft(current.getTime())
    if (grace > 0) {
      schedule(grace)
      return
    }
    let delay = HEARTBEAT_MS
    const due: { taskId: string; task: ArmedTask; found: ScheduledSlot }[] = []
    for (const [taskId, armed] of tasks) {
      // 领号还没写完时不换算：换了以后这一次的结果对不上，会当成没领过，再跑一遍。下一次心跳再换算。
      const task = claiming.has(taskId) ? armed : correct(taskId, armed, current)
      const wait = startDelay(taskId)
      const upcoming = nextSlot(task.schedule, task.after, current, wait)
      if (upcoming) delay = Math.min(delay, Math.max(1, upcoming.at.getTime() + wait - current.getTime()))
      const found = claiming.has(taskId) ? null : findDue(taskId, task, current)
      if (found) due.push({ taskId, task, found })
    }
    schedule(delay)
    due.sort((left, right) => left.found.at.getTime() - right.found.at.getTime())
    for (const { taskId, task, found } of due) {
      // 前一个的回调里可能已经取消或改掉了后面的，也可能调了 wake，后面的已经在领了。
      if (!disposed && tasks.get(taskId) === task && !claiming.has(taskId)) void claim(taskId, task, found, current)
    }
  }

  return {
    arm(taskId, task) {
      if (disposed) return
      tasks.set(taskId, { schedule: task.schedule, after: task.after, before: task.before })
      schedule(1)
    },
    cancel(taskId) {
      tasks.delete(taskId)
      if (tasks.size === 0) schedule(HEARTBEAT_MS)
    },
    wake: check,
    wakeGraceLeft: () => graceLeft(now().getTime()),
    resumed() {
      const current = now().getTime()
      // 已经在等的接着等，不从头算。
      if (graceLeft(current) === 0) wokeAt = current
      check()
    },
    dispose() {
      disposed = true
      tasks.clear()
      schedule(HEARTBEAT_MS)
    },
  }
}
