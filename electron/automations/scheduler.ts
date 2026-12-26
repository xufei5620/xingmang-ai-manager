import {
  latestSlot, nextSlot, resolveAfter, startDelayMs,
  type AutomationSchedule, type LocalSlot, type ScheduledSlot,
} from './schedule'

export interface ArmedTask {
  readonly schedule: AutomationSchedule
  /** 只跑比它晚的时间点。启用、恢复、改时间时传 localSlot(now)，领到一次就存成那一次的 slot。 */
  readonly after: LocalSlot
}

export interface DueTask {
  readonly taskId: string
  readonly slot: LocalSlot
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
  let cancelTimer: (() => void) | null = null
  let disposed = false

  function schedule(delayMs: number): void {
    cancelTimer?.()
    cancelTimer = disposed || tasks.size === 0 ? null : setTimer(check, delayMs)
  }

  function findDue(taskId: string, task: ArmedTask, current: Date): ScheduledSlot | null {
    const found = latestSlot(task.schedule, current, startDelay(taskId))
    return found && found.slot > resolveAfter(task.after, current) ? found : null
  }

  async function claim(taskId: string, task: ArmedTask, found: ScheduledSlot, current: Date): Promise<void> {
    claiming.add(taskId)
    try {
      const outcome = await options.onDue({
        taskId,
        slot: found.slot,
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

  function check(): void {
    if (disposed) return
    const current = now()
    let delay = HEARTBEAT_MS
    const due: { taskId: string; task: ArmedTask; found: ScheduledSlot }[] = []
    for (const [taskId, task] of tasks) {
      const wait = startDelay(taskId)
      const upcoming = nextSlot(task.schedule, resolveAfter(task.after, current), current, wait)
      if (upcoming) delay = Math.min(delay, Math.max(1, upcoming.at.getTime() + wait - current.getTime()))
      const found = claiming.has(taskId) ? null : findDue(taskId, task, current)
      if (found) due.push({ taskId, task, found })
    }
    schedule(delay)
    due.sort((left, right) => left.found.at.getTime() - right.found.at.getTime())
    for (const { taskId, task, found } of due) {
      // 前一个的回调里可能已经取消或改掉了后面的。
      if (!disposed && tasks.get(taskId) === task) void claim(taskId, task, found, current)
    }
  }

  return {
    arm(taskId, task) {
      if (disposed) return
      tasks.set(taskId, { schedule: task.schedule, after: task.after })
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
