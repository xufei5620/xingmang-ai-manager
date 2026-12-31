import type { ConsentedFile, FileChangeKind, Teamwork, TeamworkFileChange, TeamworkProvider, TeamworkTask, TeamworkTaskStatus } from './types'

export type TaskTone = 'waiting' | 'stopped' | 'running' | 'attention' | 'reworking' | 'error' | 'done'

export interface TaskPresentation {
  tone: TaskTone
  label: string
  /** 0 到 1，只有正在做的才画进度。 */
  progress?: number
}

const attentionLabels: Partial<Record<TeamworkTaskStatus, string>> = {
  'awaiting-approval': '待确认',
  'awaiting-answer': '待回答',
  'needs-decision': '待处理',
}

export const fileChangeLabels: Readonly<Record<FileChangeKind, string>> = { created: '新建', modified: '修改', deleted: '删除', moved: '移动' }

/** 按第几步分组，步号不连续也不留空组。 */
export function groupByStage(tasks: ReadonlyArray<TeamworkTask>): ReadonlyArray<ReadonlyArray<TeamworkTask>> {
  const stages = new Map<number, TeamworkTask[]>()
  for (const task of tasks) {
    if (task.status === 'skipped') continue
    stages.set(task.stage, [...stages.get(task.stage) ?? [], task])
  }
  return [...stages].sort(([first], [second]) => first - second).map(([, stage]) => stage)
}

export function hasPassedReview(task: TeamworkTask): boolean {
  return !task.executionNotice && task.reviews.at(-1)?.verdict === 'passed'
}

export function describeTask(task: TeamworkTask, stages: ReadonlyArray<ReadonlyArray<TeamworkTask>>, reviewEnabled: boolean): TaskPresentation {
  const current = task.steps.findIndex(({ status }) => status === 'running')
  const progress = current < 0 || task.steps.length === 0 ? undefined : (current + .5) / task.steps.length
  if (task.status === 'running') return { tone: 'running', label: task.steps[current]?.title ?? '进行中', progress }
  if (task.status === 'checking') return { tone: 'running', label: '检查中' }
  if (task.status === 'reworking') return { tone: 'reworking', label: '已退回，修改中', progress }
  if (task.status === 'completed' && task.executionNotice) return { tone: 'attention', label: '有操作未获同意' }
  if (task.status === 'completed') return { tone: 'done', label: reviewEnabled && hasPassedReview(task) ? '检查通过' : '已完成' }
  if (task.status === 'interrupted') return { tone: 'error', label: task.phase === 'review' ? '检查未完成' : '连接中断' }
  if (task.status === 'stopped') return { tone: 'stopped', label: '已停止' }
  if (task.status === 'skipped') return { tone: 'waiting', label: '已跳过' }
  const attention = attentionLabels[task.status]
  if (attention) return { tone: 'attention', label: attention }
  const stage = stages.findIndex((tasks) => tasks.some(({ id }) => id === task.id))
  return { tone: 'waiting', label: stage > 0 ? `等待第 ${stage} 步` : '等待中' }
}

export function isTaskWorking({ status }: TeamworkTask): boolean {
  return status === 'running' || status === 'checking' || status === 'reworking'
}

/** 对话最下面正在闪的那一句。要客户处理、又没有别的在做时不写，免得看着像还在跑。 */
export function describeProgress({ phase, tasks, requests }: Pick<Teamwork, 'phase' | 'tasks' | 'requests'>): string | null {
  if (phase === 'summarizing') return '正在汇总结果'
  if (phase !== 'running') return null
  const working = tasks.filter(isTaskWorking).length
  if (working > 0) return `${working} 项任务进行中`
  if (requests.length > 0 || tasks.some(({ status }) => status === 'awaiting-answer' || status === 'awaiting-approval' || status === 'needs-decision' || status === 'interrupted')) return null
  return tasks.some(({ status }) => status === 'completed') ? '正在交接结果' : '正在分配任务'
}

export function findPrimaryTask({ tasks, primaryTaskId }: Pick<Teamwork, 'tasks' | 'primaryTaskId'>): TeamworkTask | undefined {
  const stages = groupByStage(tasks)
  return tasks.find(({ id, status }) => id === primaryTaskId && status !== 'skipped') ?? stages.at(-1)?.at(-1)
}

export function hasFileResult({ tasks, changes }: Pick<Teamwork, 'tasks' | 'changes'>): boolean {
  return changes.length > 0 || tasks.some((task) => task.status === 'completed' && task.artifact)
}

export function findProvider(providers: ReadonlyArray<TeamworkProvider>, id: string | undefined): TeamworkProvider | undefined {
  return providers.find((provider) => provider.id === id)
}

/** 同一家只画一次，按清单里的先后。 */
export function listProvidersInUse(tasks: ReadonlyArray<TeamworkTask>, providers: ReadonlyArray<TeamworkProvider>): ReadonlyArray<TeamworkProvider> {
  return [...new Set(tasks.filter(({ status }) => status !== 'skipped').map(({ providerId }) => providerId))].flatMap((id) => findProvider(providers, id) ?? [])
}

/** 做的人不能自己检查自己。 */
export function listReviewers(task: TeamworkTask, providers: ReadonlyArray<TeamworkProvider>): ReadonlyArray<TeamworkProvider> {
  return providers.filter(({ id, unavailableLabel }) => id !== task.providerId && unavailableLabel === undefined)
}

export interface UndoPlan {
  available: ReadonlyArray<TeamworkFileChange>
  blocked: ReadonlyArray<TeamworkFileChange>
  /** 打开时就选中的。客户后来改过的不替他选。 */
  selectedIds: ReadonlyArray<string>
}

export function planUndo(changes: ReadonlyArray<TeamworkFileChange>): UndoPlan {
  const remaining = changes.filter(({ undone }) => !undone)
  const available = remaining.filter(({ blockedReason }) => blockedReason === undefined)
  return {
    available,
    blocked: remaining.filter(({ blockedReason }) => blockedReason !== undefined),
    selectedIds: available.filter(({ editedByCustomer, editedLater }) => !editedByCustomer && !editedLater).map(({ id }) => id),
  }
}

export function describeUndone(changes: ReadonlyArray<TeamworkFileChange>, restoreCount?: number): string | null {
  const undone = restoreCount ?? changes.filter((change) => change.undone).length
  if (undone === 0) return null
  return undone < changes.length ? `已撤销 ${undone} 项修改` : '已撤销本次修改'
}

/** 点「开始」就等于同意写哪些文件。会动到客户原有的必须写出名字；新建的只有上面每行都写着名字时才只写个数。 */
export function describeConsent({ consentedFiles = [], tasks }: Pick<Teamwork, 'consentedFiles' | 'tasks'>): string | null {
  if (consentedFiles.length === 0) return null
  const join = (files: ReadonlyArray<ConsentedFile>) => files.map(({ location }) => location).join('、')
  if (consentedFiles.some(({ change }) => change === undefined)) return `开始后将写入：${join(consentedFiles)}`
  const modified = consentedFiles.filter(({ change }) => change === 'modify')
  const created = consentedFiles.filter(({ change }) => change === 'create')
  const shown = new Set(tasks.filter(({ status }) => status !== 'skipped').map(({ artifact }) => artifact?.name))
  const listedAbove = created.every(({ location }) => shown.has(location))
  const createdText = listedAbove ? `新建以上 ${created.length} 个文件` : `新建 ${join(created)}`
  if (modified.length === 0) return `将${createdText}`
  return `将修改 ${join(modified)}${created.length > 0 ? `，并${createdText}` : ''}`
}

export function countReturns(tasks: ReadonlyArray<TeamworkTask>): number {
  return tasks.reduce((total, { reviews }) => total + reviews.filter(({ verdict }) => verdict === 'returned').length, 0)
}
