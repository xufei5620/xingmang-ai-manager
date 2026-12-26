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
  /** 马上核对一遍，不等下一次心跳。唤醒、登录以后可以调，不调也会在一分钟内发现。 */
  wake(): void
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
  let disposed = false

  function schedule(delayMs: number): void {
    cancelTimer?.()
    cancelTimer = disposed || tasks.size === 0 ? null : setTimer(check, delayMs)
  }

  function findDue(taskId: string, task: ArmedTask, current: Date): ScheduledSlot | null {
    const found = latestSlot(task.schedule, current, startDelay(taskId))
    return found && found.slot > task.after ? found : null
  }

  async function claim(taskId: string, task: ArmedTask, found: ScheduledSlot, current: Date): Promise<void> {
    claiming.add(taskId)
    try {
      // 改正的时间点先存完再领号，不然它会晚一步写进硬盘，把刚领到的那一次盖回旧的，重启后又跑一遍。
      const stored = storing.get(taskId)
      if (stored) {
        await stored
        if (disposed || tasks.get(taskId) !== task) return
      }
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
    dispose() {
      disposed = true
      tasks.clear()
      schedule(HEARTBEAT_MS)
    },
  }
}
