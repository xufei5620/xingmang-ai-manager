import type { CHAT_MODEL_UNAVAILABLE_MESSAGE } from '../../../core/chat-contract'
import type {
  COMPANION_LIMITS,
  CompanionAvatar,
  CompanionDetail,
  CompanionDraft,
  CompanionProgress,
  CompanionRunRecord,
  CompanionSchedule,
  CompanionSourceFile,
  CompanionSummary,
  CompanionTidyFile,
  CompanionTidyPlan,
} from '../../../core/companion-contract'
import type { IconName } from '../../ui/Icon'
import type { MarkStatus } from '../../ui/marks'

/** 界面只许从 xingmang/core 引类型，这里照抄一份；数对不上会编译不过。 */
export const limits: typeof COMPANION_LIMITS = {
  maxCompanions: 20,
  maxNameLength: 20,
  maxDescriptionLength: 200,
  maxRequestLength: 120,
  maxMemories: 200,
  maxMemoryLength: 80,
  maxTopics: 10,
  maxTopicLength: 20,
  maxSites: 20,
  maxSourceFiles: 20,
  maxTidyFiles: 500,
  maxTidyFolders: 12,
}

/** 样子就是状态：闭着眼是歇着，张开翅膀是在干活，叼着卡片是等客户。 */
export type BirdPose = 'rest' | 'fly' | 'hold'
export type BotTone = 'quiet' | 'running' | 'waiting' | 'failed'

export const avatars: ReadonlyArray<CompanionAvatar> = ['owl', 'crane', 'pink', 'mail', 'news', 'tidy']
/** 再多就挤在一起了，左栏里仍然全部列出。 */
export const maxBirdsOnBranch = 8

const weekdayNames = ['一', '二', '三', '四', '五', '六', '日'] as const
const failedReasons = new Set(['insufficient-balance', 'subscription-limit', 'failed-repeatedly', 'ai-unavailable', 'folder-unavailable', 'result-unknown'])
// 这些暂停保留了当前运行，继续时仍要用原来的材料。
const retainedRunReasons = new Set(['insufficient-balance', 'subscription-limit', 'ai-unavailable', 'result-unknown', 'ran-too-long'])

export function resolveTone(bot: Pick<CompanionSummary, 'state' | 'stopReason' | 'needsCustomer'>): BotTone {
  if (bot.state === 'running' || bot.state === 'queued') return 'running'
  if (bot.stopReason !== null && failedReasons.has(bot.stopReason)) return 'failed'
  return bot.needsCustomer ? 'waiting' : 'quiet'
}

export function resolvePose(tone: BotTone): BirdPose {
  if (tone === 'running') return 'fly'
  return tone === 'quiet' ? 'rest' : 'hold'
}

export function resolveMark(tone: BotTone): MarkStatus | null {
  return tone === 'quiet' ? null : tone
}

/** 名字右边的小标签。说不清要客户做什么的只画一个点。 */
export function resolveTag(bot: Pick<CompanionSummary, 'state' | 'newFiles'>): string | null {
  if (bot.state === 'save-pending') return '待保存'
  if (bot.state === 'awaiting-answer') return '待回答'
  return bot.state === 'awaiting-confirmation' || (bot.state === 'idle' && bot.newFiles.length > 0) ? '待确认' : null
}

export interface HeaderActions {
  readonly run: boolean
  readonly pause: boolean
  readonly resume: boolean
}

function hasPendingSheet(bot: CompanionDetail): boolean {
  return bot.result?.kind === 'custom' && bot.result.outputFiles.some((file) => file.unsaved)
}

export function canChangeFolder(bot: CompanionDetail): boolean {
  if (bot.kind === 'news' || bot.state === 'running' || bot.state === 'queued') return false
  if (bot.question || bot.state === 'awaiting-answer' || bot.state === 'awaiting-confirmation') return false
  if (bot.state === 'save-pending' || hasPendingSheet(bot)) return false
  if (bot.kind === 'custom' && (!bot.folder || (bot.stopReason && retainedRunReasons.has(bot.stopReason)))) return false
  const { result } = bot
  return result?.kind !== 'tidy' || result.phase === 'moved' || result.phase === 'restored'
}

export function resolveHeaderActions(bot: CompanionDetail): HeaderActions {
  if (hasPendingSheet(bot) || bot.state === 'setup-required' || bot.state === 'save-pending') return { run: false, pause: false, resume: false }
  if (bot.schedulePaused || (bot.state === 'paused' && (bot.stopReason === null || bot.stopReason === 'customer'))) return { run: false, pause: false, resume: true }
  const tone = resolveTone(bot)
  if (tone === 'failed') return { run: false, pause: false, resume: false }
  const blocked = tone === 'running' || bot.state === 'paused' || bot.state === 'awaiting-answer' || bot.state === 'awaiting-confirmation' || bot.newFiles.length > 0
  return { run: !blocked, pause: true, resume: false }
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 接口里是 08:00，界面写 8:00。 */
export function formatTime(time: string): string {
  return time.replace(/^0(?=\d:)/, '')
}

export function shiftTime(time: string, minutes: number): string {
  const [hour = 0, minute = 0] = time.split(':').map(Number)
  const total = (hour * 60 + minute + minutes + 1440) % 1440
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`
}

export function describeFrequency(schedule: CompanionSchedule): string {
  if (schedule.frequency === 'weekly') return `每周${weekdayNames[schedule.weekday - 1]}`
  if (schedule.frequency === 'monthly') return `每月 ${schedule.day} 日`
  return schedule.frequency === 'daily' ? '每天' : '工作日'
}

/** 只有主进程知道上次停在什么时候，以及下一次实际排到了哪一天。 */
export function resolvePresetSchedule(bot: CompanionDetail) {
  const { news, schedule, nextRunAt } = bot
  const ready = bot.state !== 'setup-required' && (bot.kind === 'tidy'
    ? bot.folder?.allowed === true
    : news !== null && news.topics.length > 0 && (news.sites.length > 0 || (news.recommendedSources.available && news.recommendedSources.enabled)))
  // 旧版没有开关字段，能看到下一次运行时间就说明已经开着。
  const enabled = bot.scheduleEnabled ?? (ready && nextRunAt !== null)
  const when = `${describeFrequency(schedule)} ${formatTime(schedule.time)}`
  const next = nextRunAt ? new Date(nextRunAt) : null
  const hint = !enabled
    ? `开启后从明天起，${when} 自动运行，不补跑开启前的任务。`
    : next && Number.isFinite(next.getTime())
      ? `${when} 自动运行。下次运行 ${formatDate(next)} ${formatClock(next)}。`
      : `已设为${when} 自动运行，暂未安排下次运行。`
  return { ready, enabled, hint }
}

export function changeFrequency(schedule: CompanionSchedule, frequency: CompanionSchedule['frequency']): CompanionSchedule {
  if (schedule.frequency === frequency) return schedule
  const { time } = schedule
  if (frequency === 'weekly') return { frequency, weekday: 1, time }
  if (frequency === 'monthly') return { frequency, day: 1, time }
  return { frequency, time }
}

export const weekdayChoices = weekdayNames.map((name, index) => ({ name, weekday: (index + 1) as 1 | 2 | 3 | 4 | 5 | 6 | 7 }))

export function formatWeekday(date: Date): string {
  return `周${weekdayNames[(date.getDay() + 6) % 7]}`
}

export function formatDate(date: Date): string {
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`
}

export function formatClock(date: Date): string {
  return `${date.getHours()}:${pad(date.getMinutes())}`
}

/** “9:00”“昨天 21:30”“12 月 20 日”，再早的不写钟点。 */
export function formatRunTime(run: Pick<CompanionRunRecord, 'startedAt' | 'scheduledFor'>, now: Date): string {
  const value = run.startedAt ?? run.scheduledFor
  if (value === null) return ''
  const date = new Date(value)
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  // 夏令时那天不是整 24 小时，所以四舍五入。
  const daysAgo = Math.round((midnight - day) / 86_400_000)
  if (daysAgo === 0) return formatClock(date)
  return daysAgo === 1 ? `昨天 ${formatClock(date)}` : formatDate(date)
}

/** 眼前的结果不是最近这一次做的，写明是哪一次的。 */
export function describeOlderResult({ olderResult }: Pick<CompanionDetail, 'olderResult'>, now: Date): string | null {
  if (olderResult === null) return null
  const time = olderResult.at === null ? '' : formatRunTime({ startedAt: olderResult.at, scheduledFor: null }, now)
  return time === '' ? '以前的结果' : `${time} 的结果`
}

export function readRunDate(run: CompanionRunRecord | null): Date | null {
  const value = run?.scheduledFor ?? run?.startedAt
  return value ? new Date(value) : null
}

export type NoticeAction = 'continue' | 'stop' | 'abandon' | 'recharge' | 'change-ai' | 'change-folder' | 'allow-files' | 'ignore-files' | 'add-source'

export interface BotNotice {
  readonly tone: 'plain' | 'soft' | 'failed'
  readonly icon: IconName
  readonly title: string
  readonly detail: string | null
  /** 第一个是主按钮；primary 为 false 时都是普通按钮。 */
  readonly actions: ReadonlyArray<NoticeAction>
  readonly primary: boolean
}

const keptResults = '已完成的结果保留。'

function withDetail(detail: string | null, rest: string): string {
  return detail === null ? rest : `${detail}，${rest}`
}

/** 页面最上面那一条：为什么停了，客户能做什么。正常时没有。 */
export function resolveNotice(bot: CompanionDetail): BotNotice | null {
  const { currentRun, progress, stopDetail } = bot
  if (hasPendingSheet(bot)) {
    return {
      tone: 'failed', icon: 'folder', title: stopDetail ?? '表格未保存',
      detail: '结果已保留。点「保存并打开表格」可另选位置，无需再次生成。保存前不会自动运行。',
      actions: [], primary: false,
    }
  }
  if (bot.state === 'running' && bot.history[0]?.outcome === 'skipped-still-running') {
    return { tone: 'soft', icon: 'hourglass', title: '上次任务仍在运行，本次已跳过', detail: null, actions: ['stop'], primary: false }
  }
  if (bot.kind === 'custom' && bot.state === 'setup-required') {
    const detail = bot.folder?.allowed ? '请在「权限」里重新勾选文件并保存，保存前不会运行。' : '请先在「权限」里允许访问文件夹，再重新勾选文件。'
    return { tone: 'soft', icon: 'folder', title: '请选择要读取的文件', detail, actions: [], primary: false }
  }
  switch (bot.stopReason) {
    case 'insufficient-balance':
      return { tone: 'failed', icon: 'wallet', title: '余额不足，已暂停', detail: '充值后可从当前进度继续。', actions: ['recharge', 'continue'], primary: true }
    case 'subscription-limit':
      return { tone: 'failed', icon: 'triangle-alert', title: '订阅额度暂不可用，已暂停', detail: withDetail(stopDetail, keptResults), actions: ['continue'], primary: true }
    case 'ran-too-long':
      return { tone: 'soft', icon: 'clock', title: '运行满 1 小时，已暂停', detail: withDetail(stopDetail, keptResults), actions: ['continue', 'stop'], primary: true }
    case 'failed-repeatedly':
      return { tone: 'failed', icon: 'triangle-alert', title: progress ? `“${progress.currentLabel}”连续 3 次未完成，已暂停` : '连续 3 次未完成，已暂停', detail: `${stopDetail ? `${stopDetail}。` : ''}${keptResults}`, actions: ['continue', 'change-ai'], primary: true }
    case 'ai-unavailable':
      return {
        tone: 'failed', icon: 'triangle-alert', title: '这个模型暂时用不了，换一个模型试试' satisfies typeof CHAT_MODEL_UNAVAILABLE_MESSAGE,
        detail: `已暂停，${keptResults}`, actions: ['change-ai', 'continue'], primary: true,
      }
    case 'folder-unavailable':
      return {
        tone: 'failed', icon: 'folder', title: bot.folder ? `找不到“${bot.folder.displayName}”，已暂停` : '找不到文件夹，已暂停',
        detail: '文件夹可能已移动或改名，也可能是移动硬盘没有连接。',
        actions: canChangeFolder(bot) ? ['continue', 'change-folder'] : ['continue'], primary: true,
      }
    case 'result-unknown':
      return {
        tone: 'soft', icon: 'hourglass', title: '没有收到 AI 的回复，已暂停',
        detail: stopDetail ? withDetail(stopDetail, '重试可能再次扣费。') : '上一次请求可能已经扣费，继续会再请求一次。',
        actions: ['continue', 'abandon'], primary: false,
      }
    case 'customer':
      if (bot.state === 'paused') return { tone: 'soft', icon: 'pause', title: '已暂停', detail: null, actions: [], primary: false }
      break
    case null:
      break
  }
  if (bot.newFiles.length > 0) {
    const names = bot.newFiles.map(({ name }) => name).join('、')
    const failure = currentRun?.outcome === 'failed' ? `上次运行未完成，${stopDetail ?? currentRun.summary}。` : null
    return { tone: 'soft', icon: 'file-plus', title: `发现 ${bot.newFiles.length} 个新文件，是否允许读取？`, detail: failure === null ? names : `${failure}新文件：${names}`, actions: ['allow-files', 'ignore-files'], primary: true }
  }
  if (currentRun?.outcome === 'failed') {
    return { tone: 'failed', icon: 'triangle-alert', title: '上次运行未完成', detail: stopDetail ?? currentRun.summary, actions: [], primary: false }
  }
  if (currentRun?.outcome === 'few-results') {
    return { tone: 'soft', icon: 'rss', title: '今日资讯较少', detail: '现有来源中相关内容不足，建议添加来源。', actions: ['add-source'], primary: true }
  }
  // 资讯把补充生成的时间写在报头上，不再另起一条。
  if (currentRun?.outcome === 'completed-late' && currentRun.startedAt && currentRun.scheduledFor && bot.kind !== 'news') {
    const planned = new Date(currentRun.scheduledFor)
    return { tone: 'soft', icon: 'power', title: `${formatDate(new Date(currentRun.startedAt))} ${formatClock(new Date(currentRun.startedAt))} 补充运行`, detail: `计划时间 ${formatClock(planned)}，当时星芒没有打开。`, actions: [], primary: false }
  }
  return null
}

export interface TidyGroup {
  readonly folderId: string | null
  readonly name: string
  readonly files: ReadonlyArray<CompanionTidyFile>
}

/** 空文件夹也留着，客户还能把文件放进去；最后一组是暂不整理。 */
export function groupTidyFiles(plan: Pick<CompanionTidyPlan, 'folders' | 'files'>): ReadonlyArray<TidyGroup> {
  const known = new Set(plan.folders.map(({ folderId }) => folderId))
  return [
    ...plan.folders.map(({ folderId, name }) => ({ folderId, name, files: plan.files.filter((file) => file.targetFolderId === folderId) })),
    { folderId: null, name: '暂不整理', files: plan.files.filter(({ targetFolderId }) => targetFolderId === null || !known.has(targetFolderId)) },
  ]
}

export function countTidyFiles(plan: Pick<CompanionTidyPlan, 'folders' | 'files'>): { readonly files: number; readonly folders: number; readonly left: number } {
  const groups = groupTidyFiles(plan)
  const used = groups.filter(({ folderId, files }) => folderId !== null && files.length > 0)
  const files = used.reduce((total, group) => total + group.files.length, 0)
  return { files, folders: used.length, left: plan.files.length - files }
}

const folderIcons: ReadonlyArray<readonly [RegExp, IconName]> = [
  [/票|收据|账单/, 'receipt'],
  [/合同|报价|文档|资料表/, 'file-text'],
  [/照片|图片|截图|视频/, 'image'],
  [/课|学习|教程|作业/, 'graduation-cap'],
  [/安装|软件|压缩/, 'package'],
]

export function resolveFolderIcon(name: string): IconName {
  return folderIcons.find(([pattern]) => pattern.test(name))?.[1] ?? 'folder'
}

export interface FileLook {
  readonly icon: IconName
  readonly kind: 'image' | 'sheet' | 'package' | 'pdf' | 'document'
}

export function resolveFileLook(name: string): FileLook {
  if (/\.(jpe?g|png|webp|gif|heic|bmp)$/i.test(name)) return { icon: 'image', kind: 'image' }
  if (/\.(xlsx?|csv)$/i.test(name)) return { icon: 'sheet', kind: 'sheet' }
  if (/\.(exe|msi|dmg|pkg|zip|rar|7z)$/i.test(name)) return { icon: 'package', kind: 'package' }
  return { icon: 'file-text', kind: /\.pdf$/i.test(name) ? 'pdf' : 'document' }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function summarizeFiles(files: ReadonlyArray<CompanionSourceFile>): string {
  const selected = files.filter(({ selected: chosen }) => chosen)
  if (selected.length === 0) return '未选择文件'
  return `${selected.length} 个，${formatFileSize(selected.reduce((total, { sizeBytes }) => total + sizeBytes, 0))}`
}

export interface TrialReadiness {
  readonly ready: boolean
  /** 按钮旁边的话。要发出去什么，客户点之前就看得到。 */
  readonly hint: string
}

export function resolveTrialReadiness(draft: Pick<CompanionDraft, 'needsFolder' | 'folder' | 'files' | 'ai' | 'aiOptions' | 'webAllowed' | 'sites'>): TrialReadiness {
  const ai = draft.aiOptions.find(({ family }) => family === draft.ai)
  if (!ai?.available) return { ready: false, hint: '请选择可用的 AI' }
  if (draft.needsFolder && !draft.folder?.allowed) return { ready: false, hint: '请先授权文件夹' }
  const count = draft.folder?.allowed ? draft.files.filter(({ selected }) => selected).length : 0
  if (draft.needsFolder && count === 0) return { ready: false, hint: '请选择文件' }
  if (draft.webAllowed && draft.sites.length === 0) return { ready: false, hint: '请添加网站' }
  return { ready: true, hint: count > 0 ? `将向 ${ai.displayName} 发送 ${count} 个文件` : '' }
}

export type StepState = 'done' | 'current' | 'waiting'

export function resolveSteps(progress: CompanionProgress): ReadonlyArray<{ readonly label: string; readonly state: StepState }> {
  return progress.steps.map((label, index) => ({ label, state: index < progress.completedSteps ? 'done' : index === progress.completedSteps ? 'current' : 'waiting' }))
}

/** 只认网址的样子；能不能读由主程序再查。 */
export function normalizeSiteAddress(value: string): string | null {
  const address = value.trim().replace(/^https?:\/\//i, '')
  return /^[\p{L}\d-]+(\.[\p{L}\d-]+)+(\/\S*)?$/u.test(address) ? address : null
}

export function addTopic(topics: ReadonlyArray<string>, value: string): ReadonlyArray<string> {
  const topic = value.trim().slice(0, limits.maxTopicLength)
  return topic === '' || topics.includes(topic) || topics.length >= limits.maxTopics ? topics : [...topics, topic]
}
