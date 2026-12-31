import type {
  AutomationAiOption,
  AutomationFailureReason,
  AutomationFolder,
  AutomationOverview,
  AutomationPendingChange,
  AutomationRunView,
  AutomationSchedule,
  AutomationTaskDraft,
  AutomationTaskView,
} from '../../../core/automation-contract'
import type { CHAT_MODEL_UNAVAILABLE_MESSAGE } from '../../../core/chat-contract'
import type { DesktopPlatform } from '../../app/types'
import type { IconName } from '../../ui/Icon'
import type { ProviderLogoName } from '../../ui/ProviderLogo'
import type { AutomationTemplate } from './templates'
import type { AutomationNeed, UnfinishedTask } from './types'

export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7
export type Frequency = AutomationSchedule['frequency']

export const weekdays: ReadonlyArray<{ value: Weekday; label: string }> = [
  { value: 1, label: '一' }, { value: 2, label: '二' }, { value: 3, label: '三' }, { value: 4, label: '四' },
  { value: 5, label: '五' }, { value: 6, label: '六' }, { value: 7, label: '日' },
]

export const frequencyOptions: ReadonlyArray<{ value: Frequency; label: string }> = [
  { value: 'daily', label: '每天' }, { value: 'workdays', label: '工作日' }, { value: 'weekly', label: '每周' }, { value: 'monthly', label: '每月' },
]

/** 界面写 8:30，存的是 08:30。 */
export function showTime(time: string): string {
  return time.replace(/^0/, '')
}

export function describeFrequency(schedule: AutomationSchedule): string {
  switch (schedule.frequency) {
    case 'daily': return '每天'
    case 'workdays': return '工作日'
    case 'weekly': return `每周${weekdays.find(({ value }) => value === schedule.weekday)?.label ?? ''}`
    case 'monthly': return `每月 ${schedule.day} 日`
  }
}

export function describeSchedule(schedule: AutomationSchedule): string {
  return `${describeFrequency(schedule)} ${showTime(schedule.time)}`
}

export function changeFrequency(schedule: AutomationSchedule, frequency: Frequency): AutomationSchedule {
  if (schedule.frequency === frequency) return schedule
  const { time } = schedule
  switch (frequency) {
    case 'daily':
    case 'workdays': return { frequency, time }
    case 'weekly': return { frequency, weekday: 1, time }
    case 'monthly': return { frequency, day: 1, time }
  }
}

export function shiftTime(time: string, minutes: number): string {
  const [hour = 0, minute = 0] = time.split(':').map(Number)
  const total = (hour * 60 + minute + minutes + 1440) % 1440
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

export function shiftDay(day: number, step: number): number {
  return (day - 1 + step + 31) % 31 + 1
}

function startOfDay(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
}

function calendarDate(date: Date, now: Date): string {
  const day = `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()} 年 ${day}`
}

function localTime(date: Date): string {
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 月末、夏令时和补执行由主进程安排，页面只显示这次计划，不承诺一定在这一分钟开始。 */
export function describeNextRun(task: AutomationTaskView, now: Date): string {
  if (!task.enabled) return '已停用'
  const date = task.nextRunAt && new Date(task.nextRunAt)
  if (!date || Number.isNaN(date.getTime()) || date <= now) return '下次时间待确认'
  return `下次计划 ${calendarDate(date, now)} ${localTime(date)}`
}

/** 今天、昨天写到几点，再早只写日期。 */
export function describeMoment(iso: string, now: Date): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000)
  if (days === 0 || days === 1) return `${days === 0 ? '今天' : '昨天'} ${localTime(date)}`
  return calendarDate(date, now)
}

export type RunTone = 'success' | 'running' | 'attention' | 'failed' | 'idle'

export interface RunLook {
  tone: RunTone
  icon: IconName
  label: string
  /** 地方够的时候写得更清楚的一句。 */
  detail?: string
  /** 计划卡上已写了「已暂停」，还要告诉客户这次该怎么处理。 */
  pauseHint?: string
}

const changeLabels: Readonly<Record<AutomationPendingChange['action'], string>> = {
  create: '新建', modify: '修改', delete: '删除', move: '移动', several: '改动',
}

/** 只能拒绝的写在最前面：名字长的会被截断，这一点不能看不到。 */
function describePending({ pendingChange, declineOnly }: AutomationRunView): string | undefined {
  const lead = declineOnly ? '只能拒绝' : '待确认'
  if (!pendingChange) return declineOnly ? lead : undefined
  const { action, fileName, fileCount } = pendingChange
  return `${lead}：${changeLabels[action]} ${fileName}${fileCount > 1 ? ` 等 ${fileCount} 个文件` : ''}`
}

const failureLabels: Readonly<Record<AutomationFailureReason, string>> = {
  network: '网络中断',
  'insufficient-balance': '余额不足',
  'chat-allowance-limit': '对话密钥额度不足',
  'subscription-limit': '订阅额度暂不可用',
  'model-unavailable': '这个模型暂时用不了，换一个模型试试' satisfies typeof CHAT_MODEL_UNAVAILABLE_MESSAGE,
  'ai-unavailable': '所选 AI 暂不可用',
  'ai-busy': '所选 AI 繁忙',
  'conversation-in-use': '这段对话正在 Codex 里打开着，请完全退出 Codex 后再试。',
  'tool-exited': 'AI 工具意外退出',
  'folder-unavailable': '找不到文件夹',
  'app-restarted': '星芒 AI 已重新打开',
  'account-switched': '账号已切换',
  other: '未完成',
}

function isTrialTimeout(run: AutomationRunView): boolean {
  return run.trigger === 'trial' && run.pauseReason === 'ran-too-long' && (run.status === 'paused' || run.status === 'unconfirmed')
}

/** `attention` 是这个任务此刻停着等客户的那一次，用来写清上次在等什么。 */
export function describeRun(run: AutomationRunView, attention?: AutomationRunView): RunLook {
  if (isTrialTimeout(run)) {
    return { tone: 'attention', icon: 'clock-3', label: run.status === 'unconfirmed' ? '试运行结果未确认' : '试运行已停止' }
  }
  switch (run.status) {
    case 'queued': return { tone: 'idle', icon: 'clock-3', label: '等待执行' }
    case 'running': return { tone: 'running', icon: 'loader-circle', label: '进行中' }
    case 'awaiting-answer': return { tone: 'attention', icon: 'message-circle-question-mark', label: '待回答' }
    case 'awaiting-confirmation': return { tone: 'attention', icon: 'hand', label: '待确认', detail: describePending(run) }
    case 'completed': return { tone: 'success', icon: 'circle-check', label: run.summary || '已完成' }
    case 'stopped': return run.updateInterrupted
      ? { tone: 'attention', icon: 'clock-3', label: '软件更新没装完，这个任务先停了' }
      : { tone: 'idle', icon: 'clock-3', label: '已停止' }
    case 'failed': return { tone: 'failed', icon: 'triangle-alert', label: failureLabels[run.failureReason ?? 'other'] }
    case 'paused': {
      if (run.pauseReason !== 'failed-repeatedly') return { tone: 'attention', icon: 'hand', label: '运行满 1 小时，已暂停' }
      const label = '连续 3 次未完成，已暂停'
      if (run.failureReason !== 'model-unavailable') return { tone: 'attention', icon: 'hand', label }
      const pauseHint = failureLabels[run.failureReason]
      return { tone: 'attention', icon: 'hand', label: `${label}。${pauseHint}`, pauseHint }
    }
    case 'unconfirmed': return {
      tone: 'attention', icon: 'hand',
      label: run.pauseReason === 'failed-repeatedly' ? '结果未确认，连续 3 次未完成，已暂停'
        : run.pauseReason === 'ran-too-long' ? '结果未确认，运行满 1 小时，已暂停' : '结果未确认，请查看对话',
    }
    case 'skipped': return { tone: 'idle', icon: 'clock-3', label: describeSkip(run, attention) }
  }
}

/** 回执和执行记录谁都可能先到。停止回执到了，不能再用上一份「进行中」盖回去。 */
export function latestTrial(accepted: AutomationRunView | undefined, runs: readonly AutomationRunView[]): AutomationRunView | undefined {
  if (!accepted) return undefined
  const listed = runs.find((run) => run.runId === accepted.runId)
  if (!listed) return accepted
  // 主进程在发送前先记一次。连点拿到的可能是这个暂记数，确认没发出去才退回零。
  if (accepted.status === 'running' && accepted.requestCount === 1 && listed.status === 'failed' && listed.requestCount === 0) return listed
  if (listed.requestCount < accepted.requestCount) return accepted
  if (listed.requestCount === accepted.requestCount && !isUnderway(accepted) && isUnderway(listed)) return accepted
  return listed
}

export function describeTrial(run: AutomationRunView): RunLook {
  const look = describeRun(run)
  if (isTrialTimeout(run)) return look
  switch (run.status) {
    case 'running': return { ...look, label: '试运行中' }
    case 'completed': return { ...look, label: run.summary ? `试运行已完成，${run.summary}` : '试运行已完成' }
    case 'failed': return { ...look, label: look.label === '未完成' ? '试运行未完成' : `试运行未完成，${look.label}` }
    case 'stopped': return { ...look, label: run.updateInterrupted ? '软件更新没装完，试运行已停止' : '试运行已停止' }
    default: return { ...look, label: `试运行${look.detail ?? look.label}` }
  }
}

/** 叫停以后写给客户的话。没确认停下的，AI 可能还在做、还在扣费，不能写「已停止」。 */
export function describeStop(run: AutomationRunView): string {
  return run.status === 'completed' ? '已完成' : describeRun(run).label
}

function describeSkip(run: AutomationRunView, attention: AutomationRunView | undefined): string {
  if (run.skipReason === 'still-running') return '未运行，上次仍在进行'
  if (run.skipReason === 'paused') return '未运行，任务已暂停'
  return attention?.status === 'awaiting-answer' ? '未运行，上次待回答' : '未运行，上次待处理'
}

/** 还在做，或者停下来等客户：同一件事这时不能再来一次。 */
export function isUnderway(run: AutomationRunView): boolean {
  return run.status === 'queued' || run.status === 'running' || run.status === 'awaiting-answer' || run.status === 'awaiting-confirmation'
}

export type RunAction = 'answer' | 'decline' | 'review' | 'continue' | 'retry' | 'stop' | 'view'

/** 一行右边的按钮，主要的在最后。要批准的只能在这里拒绝，允许得进对话看过内容。 */
export function runActions(run: AutomationRunView): ReadonlyArray<RunAction> {
  const open: ReadonlyArray<RunAction> = run.conversationId === null ? [] : ['view']
  switch (run.status) {
    case 'awaiting-answer': return run.conversationId === null ? [] : ['answer']
    case 'awaiting-confirmation': return [
      ...(run.pendingRequestId === null ? [] : ['decline' as const]),
      ...(run.conversationId === null ? [] : ['review' as const]),
    ]
    case 'queued':
    case 'running': return ['stop', ...open]
    // 排队时被更新打断的也写「继续」。是否发原文仍由主进程按实际进度决定。
    case 'stopped': return run.resume === null ? open : [...open, run.updateInterrupted ? 'continue' : run.resume]
    case 'failed':
    case 'paused': return run.resume === null ? open : [...open, run.resume]
    case 'completed':
    case 'unconfirmed': return open
    case 'skipped': return []
  }
}

export function describeRunNote(run: AutomationRunView, task?: AutomationTaskView): string {
  const notes: string[] = []
  if (isTrialTimeout(run)) {
    notes.push('满 1 小时')
    if (task?.nextRunAt) notes.push('计划照常执行')
  }
  if (run.folderName) notes.push(run.folderName)
  if (run.requestCount > 1) notes.push(`已发送 ${run.requestCount} 次`)
  return notes.join('，')
}

export function visibleTemplates(templates: ReadonlyArray<AutomationTemplate>, available: ReadonlySet<AutomationNeed>): ReadonlyArray<AutomationTemplate> {
  return templates.filter(({ needs }) => needs.every((need) => available.has(need)))
}

export interface TaskLook {
  icon: IconName
  background: string
}

const taskLooks: ReadonlyArray<{ words: RegExp } & TaskLook> = [
  { words: /报表|销售|统计|数据/, icon: 'chart-column', background: '#e4ecf6' },
  { words: /价格|报价|竞品/, icon: 'tag', background: '#e9e8f3' },
  { words: /照片|图片|截图/, icon: 'images', background: '#e6eef0' },
  { words: /订单|表格|库存/, icon: 'table-2', background: '#e4ecf6' },
]

/** 自己写的任务没有配图，按名字和内容挑一个认得出来的图标。 */
export function resolveTaskLook({ title, content }: Pick<AutomationTaskView, 'title' | 'content'>): TaskLook {
  const found = taskLooks.find(({ words }) => words.test(title)) ?? taskLooks.find(({ words }) => words.test(content))
  return found ? { icon: found.icon, background: found.background } : { icon: 'calendar-clock', background: '#e4ecf6' }
}

/** 名单里没有的工具不顶替成别家。 */
export function findAi(options: ReadonlyArray<AutomationAiOption>, providerId: string): AutomationAiOption | undefined {
  return options.find((option) => option.providerId === providerId)
}

const providerLogos: Readonly<Record<string, ProviderLogoName>> = {
  antigravity: 'antigravity', claude: 'claude-code', codex: 'openai', deepseek: 'deepseek', dsh: 'deepseek', grok: 'grok',
}

export function resolveAiLogo(providerId: string): ProviderLogoName | null {
  return Object.hasOwn(providerLogos, providerId) ? providerLogos[providerId] ?? null : null
}

export function createBlankDraft(overview: Pick<AutomationOverview, 'aiOptions'>): AutomationTaskDraft {
  return {
    templateId: null,
    title: '',
    content: '',
    schedule: { frequency: 'daily', time: '09:00' },
    providerId: overview.aiOptions.find(({ available }) => available)?.providerId ?? '',
    folderId: null,
    notifyOnCompletion: true,
  }
}

export function draftFromTemplate(template: AutomationTemplate, overview: Pick<AutomationOverview, 'aiOptions'>): AutomationTaskDraft {
  return { ...createBlankDraft(overview), templateId: template.id, title: template.title, content: template.content, schedule: template.schedule }
}

export function draftFromTask(task: AutomationTaskView): AutomationTaskDraft {
  return {
    templateId: task.templateId,
    title: task.title,
    content: task.content,
    schedule: task.schedule,
    providerId: task.providerId,
    folderId: task.folder?.folderId ?? null,
    notifyOnCompletion: task.notifyOnCompletion,
  }
}

export interface NewTaskEntry {
  draft: AutomationTaskDraft
  folder?: AutomationFolder | null
  /** 刚打开时的样子。 */
  opened: AutomationTaskDraft
  /** 接着上次没填完的那份填。 */
  restored: boolean
}

/**
 * 只有一份新建草稿。给推荐任务选了文件夹、没改其他内容时，优先保留原稿。
 * 只有编号和眼前的文件夹对得上才留。下次试运行或创建时由主进程重新核实。
 */
export function keepUnfinished(kept: UnfinishedTask | null, { draft, folder, opened, restored }: NewTaskEntry): UnfinishedTask | null {
  const withFolder = folder && folder.folderId === draft.folderId ? { ...draft, folder } : null
  const left = { ...draft, folderId: null }
  const empty = !draft.title.trim() && !draft.content.trim()
  if (!restored && (empty || JSON.stringify(left) === JSON.stringify({ ...opened, folderId: null }))) return kept ?? withFolder
  return withFolder ?? (empty ? null : left)
}

/** 自动任务在各平台都要先问再写。Windows 上的 Codex 连只读命令也要先问。 */
export function describeWaiting(platform: DesktopPlatform | undefined, providerId: string): string | null {
  if (!platform || !providerId) return null
  const reads = platform === 'windows' && providerId === 'codex' ? '在 Windows 上，读取文件、' : ''
  return `${reads}修改文件、运行命令前会先询问，无人确认时会停下等待。`
}

// 自动任务只收到主进程给客户的提示。只有明确说要安装或重装的工具才引导安装。
function describeUnavailableAi({ displayName, unavailableReason }: AutomationAiOption) {
  const reason = unavailableReason?.trim().replace(/。$/, '') || '暂不可用'
  if (reason === '未安装' || reason.includes('尚未安装')) {
    const detail = reason.includes('缺少运行文件') ? '未安装或缺少运行文件' : '未安装'
    return { action: 'install', text: `${displayName} ${detail}` }
  }
  if (reason.startsWith('请在星芒里重新安装')) {
    return { action: 'reinstall', text: `${displayName} 需要重新安装` }
  }
  const noModel = reason === '当前账号没有可供这个工具使用的模型' || reason === '当前账号与这个工具没有共同可用的模型'
  return { action: null, text: `${displayName} ${noModel ? '在当前账号下没有可用模型' : reason}` }
}

/** 选择 AI 时可能还没填内容，安装入口和提交时的提示用同一份判断。 */
export function findToolProblem(options: ReadonlyArray<AutomationAiOption>): { field: 'install' | 'tools'; text: string } | null {
  if (!options.length || options.some(({ available }) => available)) return null
  const problems = options.map(describeUnavailableAi)
  if (problems.every(({ action }) => action === 'install')) {
    const names = options.map(({ displayName }) => displayName)
    const tools = names.length === 1 ? names[0] : `${names.slice(0, -1).join('、')} 或 ${names.at(-1)} 中的一个`
    return { field: 'install', text: `请先安装 ${tools}` }
  }
  return {
    field: problems.some(({ action }) => action !== null) ? 'install' : 'tools',
    text: problems.map(({ text }) => text).join('\n'),
  }
}

/** 不能保存、不能试运行时，提示客户缺什么。 */
export function findDraftProblem(draft: AutomationTaskDraft, options: ReadonlyArray<AutomationAiOption>): { field: 'content' | 'ai' | 'install' | 'tools'; text: string } | null {
  if (!draft.content.trim()) return { field: 'content', text: '请输入任务内容' }
  if (!options.length) return { field: 'ai', text: '暂时没有可用的 AI，请稍后重试' }
  const problem = findToolProblem(options)
  if (problem) return problem
  const ai = findAi(options, draft.providerId)
  if (!ai) return { field: 'ai', text: '请选择 AI' }
  if (!ai.available) return { field: 'ai', text: ai.unavailableReason ?? `${ai.displayName} 暂不可用` }
  return null
}
