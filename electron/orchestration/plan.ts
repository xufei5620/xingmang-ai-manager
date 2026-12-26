import fs from 'node:fs'
import path from 'node:path'
import { FolderFileError, resolveFolderFile, type FolderFile, type ProjectFolder } from '../task-rollback/file-state'
import { cleanLine, cleanLines } from './answer-block'
import { TEAMWORK_LIMITS } from '../ui-bridge/core/teamwork-contract'
import { isHiddenPath } from './permission'

const maximumFilesPerTask = 40

export interface PlannedFile {
  readonly relative: string
  readonly key: string
  /** 列清单时磁盘上已经有这个文件：会改动原有的，不是新建。 */
  readonly exists: boolean
}

export interface PlannedTask {
  readonly taskId: string
  readonly title: string
  readonly goal: string
  readonly requirements: ReadonlyArray<string>
  readonly steps: ReadonlyArray<string>
  readonly reads: ReadonlyArray<string>
  /** 清单里写明、核对过确实在文件夹里的那几个。 */
  readonly writes: ReadonlyArray<PlannedFile>
  /** 有写不清的，排先后时当作整个文件夹都占着。 */
  readonly writesAnywhere: boolean
  readonly after: ReadonlyArray<string>
  readonly suggestedProviderId: string | null
}

export interface TeamworkPlan {
  readonly title: string
  readonly primaryTaskId: string | null
  readonly tasks: ReadonlyArray<PlannedTask>
}

export type PlanReading =
  | { readonly ok: true; readonly plan: TeamworkPlan }
  | { readonly ok: false; readonly problem: string }

interface WriteReading {
  readonly files: ReadonlyArray<PlannedFile>
  readonly unclear: boolean
  readonly outside: boolean
}

/** 说的是不是一个确定的文件。带通配、写成文件夹、现在就是文件夹的，都不算。 */
function readPlannedFile(folder: ProjectFolder, value: unknown): FolderFile | 'unclear' | 'outside' {
  if (typeof value !== 'string' || !value.trim() || value.length > 1_000 || /[*?<>|"\p{Cc}\p{Cf}]/u.test(value)) return 'unclear'
  const text = value.trim()
  if (/[\\/]$/.test(text) || !path.extname(text) || /^(?:~|%|\$)/.test(text)) return 'unclear'
  try {
    const file = resolveFolderFile(folder, text)
    return isHiddenPath(file.relative) ? 'unclear' : file
  } catch (error) {
    return error instanceof FolderFileError && error.problem === 'outside-folder' ? 'outside' : 'unclear'
  }
}

function readWrites(folder: ProjectFolder, value: unknown): WriteReading {
  if (value === undefined) return { files: [], unclear: true, outside: false }
  if (!Array.isArray(value)) return { files: [], unclear: true, outside: false }
  const files = new Map<string, PlannedFile>()
  let unclear = value.length > maximumFilesPerTask
  let outside = false
  for (const item of value.slice(0, maximumFilesPerTask)) {
    const file = readPlannedFile(folder, item)
    if (file === 'unclear') unclear = true
    else if (file === 'outside') outside = true
    else files.set(file.key, { relative: file.relative, key: file.key, exists: fs.existsSync(file.absolute) })
  }
  return { files: [...files.values()], unclear, outside }
}

function hasCycle(tasks: ReadonlyArray<PlannedTask>): boolean {
  const done = new Set<string>()
  let left = [...tasks]
  while (left.length > 0) {
    const ready = left.filter(({ after }) => after.every((id) => done.has(id)))
    if (ready.length === 0) return true
    for (const { taskId } of ready) done.add(taskId)
    left = left.filter(({ taskId }) => !done.has(taskId))
  }
  return false
}

/** 主 AI 交上来的清单逐项核对。少写一样就整份不算，不替它补。 */
export function readPlan(value: Readonly<Record<string, unknown>> | null, folder: ProjectFolder): PlanReading {
  if (!value || !Array.isArray(value.tasks)) return { ok: false, problem: '任务清单未能生成，请重新生成。' }
  if (value.tasks.length === 0) return { ok: false, problem: '任务清单是空的，请补充要求后重新生成。' }
  if (value.tasks.length > TEAMWORK_LIMITS.maxTasks) return { ok: false, problem: `任务超过 ${TEAMWORK_LIMITS.maxTasks} 项，请缩小范围后重新生成。` }
  const tasks: PlannedTask[] = []
  for (const [index, item] of value.tasks.entries()) {
    if (typeof item !== 'object' || item === null) return { ok: false, problem: '任务清单不完整，请重新生成。' }
    const raw = item as Record<string, unknown>
    const title = cleanLine(raw.title, 40)
    const goal = cleanLine(raw.goal, 1_000)
    const requirements = cleanLines(raw.requirements, 20, 500)
    if (!title || !goal || requirements.length === 0) return { ok: false, problem: '任务清单不完整，请重新生成。' }
    const writes = readWrites(folder, raw.writes)
    if (writes.outside) return { ok: false, problem: `「${title}」要修改所选文件夹以外的文件，请调整要求后重新生成。` }
    const after: string[] = []
    for (const number of Array.isArray(raw.after) ? raw.after : []) {
      if (!Number.isInteger(number) || number < 1 || number > value.tasks.length || number === index + 1) return { ok: false, problem: '任务的先后顺序有误，请重新生成。' }
      if (!after.includes(`t${number}`)) after.push(`t${number}`)
    }
    tasks.push({
      taskId: `t${index + 1}`,
      title,
      goal,
      requirements,
      steps: cleanLines(raw.steps, 6, 40),
      reads: cleanLines(raw.reads, maximumFilesPerTask, 500),
      writes: writes.files,
      writesAnywhere: writes.unclear,
      after,
      suggestedProviderId: cleanLine(raw.provider, 64) || null,
    })
  }
  if (hasCycle(tasks)) return { ok: false, problem: '任务的先后顺序有误，请重新生成。' }
  const primary = value.main
  return {
    ok: true,
    plan: {
      title: cleanLine(value.title, 40) || tasks[0].title,
      primaryTaskId: Number.isInteger(primary) && tasks[(primary as number) - 1] ? `t${primary as number}` : null,
      tasks,
    },
  }
}

export interface SchedulableTask {
  readonly taskId: string
  readonly writes: ReadonlyArray<Pick<PlannedFile, 'key'>>
  readonly writesAnywhere: boolean
  readonly after: ReadonlyArray<string>
}

function mayCollide(left: SchedulableTask, right: SchedulableTask): boolean {
  if (left.writesAnywhere && (right.writesAnywhere || right.writes.length > 0)) return true
  if (right.writesAnywhere && left.writes.length > 0) return true
  const keys = new Set(left.writes.map(({ key }) => key))
  return right.writes.some(({ key }) => keys.has(key))
}

export interface TaskSchedule {
  /** 要等这几项做完才开始。 */
  readonly blockedBy: Readonly<Record<string, ReadonlyArray<string>>>
  /** 从 1 开始，同一个数字的同时做。 */
  readonly stages: Readonly<Record<string, number>>
}

/** 会改同一个文件的排成先后：先看主 AI 说的顺序，没说的按清单里的顺序。 */
export function buildSchedule(tasks: ReadonlyArray<SchedulableTask>): TaskSchedule {
  const known = new Set(tasks.map(({ taskId }) => taskId))
  const ordered: SchedulableTask[] = []
  const left = [...tasks]
  while (left.length > 0) {
    const index = left.findIndex(({ after }) => after.every((id) => !known.has(id) || ordered.some(({ taskId }) => taskId === id)))
    if (index < 0) throw new Error('任务的先后顺序有误')
    ordered.push(...left.splice(index, 1))
  }
  const blockedBy: Record<string, string[]> = {}
  const stages: Record<string, number> = {}
  for (const [index, task] of ordered.entries()) {
    const earlier = ordered.slice(0, index).filter((other) => task.after.includes(other.taskId) || mayCollide(task, other)).map(({ taskId }) => taskId)
    blockedBy[task.taskId] = earlier
    stages[task.taskId] = 1 + Math.max(0, ...earlier.map((id) => stages[id]))
  }
  return { blockedBy, stages }
}

export type VerdictReading = { readonly verdict: 'passed' | 'returned'; readonly summary: string } | null

export function readVerdict(value: Readonly<Record<string, unknown>> | null): VerdictReading {
  if (!value) return null
  const summary = cleanLine(value.summary, 200)
  if (value.passed === true) return { verdict: 'passed', summary }
  // 退回要说得出理由，说不出就没法改。
  return value.passed === false && summary ? { verdict: 'returned', summary } : null
}

export interface RoutingReading {
  readonly reply: string
  readonly taskIds: ReadonlyArray<string>
}

export function readRouting(value: Readonly<Record<string, unknown>> | null, taskIds: ReadonlyArray<string>): RoutingReading | null {
  if (!value || !Array.isArray(value.tasks)) return null
  const reply = cleanLine(value.reply, 500)
  const wanted = value.tasks.map((number) => `t${String(number)}`)
  if (!reply || wanted.some((id) => !taskIds.includes(id))) return null
  return { reply, taskIds: [...new Set(wanted)] }
}
