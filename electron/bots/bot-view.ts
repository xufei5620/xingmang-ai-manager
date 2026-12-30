import { createHash } from 'node:crypto'
import { nextRunAt } from '../automations/schedule'
import { CHAT_MODEL_UNAVAILABLE_MESSAGE } from '../ui-bridge/core/chat-contract'
import type { ModelFamilyOption } from '../unattended-model/client'
import { hasUnsettledTidy, type StoredBot, type StoredSite, type StoredTidy } from './bot-schema'
import type { ChatQuestionPromptRequest, CompanionCustomResult, CompanionDetail, CompanionDraft, CompanionNewsResult, CompanionProgress, CompanionRunRecord, CompanionSite, CompanionSourceFile, CompanionState, CompanionStopReason, CompanionSummary, CompanionTidyPlan } from './contract'
import { hasUnsavedOutput, missingOutputDetail } from './outputs'
import { identifyRun } from './run-identity'
import { sourceLimits } from './source-files'
import { folderDisplayName, type FolderGuardContext } from './tidy-folder'

/** 这会儿正在做什么。只在内存里，重新打开就没有了。 */
export interface BotActivity {
  readonly step: 'queued' | 'running' | 'moving' | 'restoring'
  readonly processed: number
  readonly progress: CompanionProgress | null
}

/** 总览和详情都要的。files 是最近一次看到的文件名单，在内存里，不存盘。 */
export interface SummaryContext {
  readonly sessionRevision: number
  readonly files: readonly CompanionSourceFile[]
  readonly pendingSave?: { readonly id: string; readonly message: string }
}

export interface ViewContext extends FolderGuardContext, SummaryContext {
  readonly questionRestored: boolean
  readonly now: Date
  readonly aiOptions: readonly ModelFamilyOption[]
  readonly tidyPlaces: CompanionDetail['tidyPlaces']
}

const stopLabels: Readonly<Record<CompanionStopReason, readonly [status: string, attention: string]>> = {
  customer: ['已停止', ''],
  'insufficient-balance': ['余额不足', '余额不足，充值后继续'],
  'subscription-limit': ['订阅额度暂不可用', '订阅额度暂不可用，已暂停'],
  'failed-repeatedly': ['3 次未完成，已暂停', '连续 3 次未完成，已暂停'],
  'ran-too-long': ['运行满 1 小时', '运行满 1 小时，已暂停'],
  'ai-unavailable': ['模型暂不可用，已暂停', CHAT_MODEL_UNAVAILABLE_MESSAGE],
  'folder-unavailable': ['找不到文件夹', '找不到文件夹，已暂停'],
  'result-unknown': ['没有收到 AI 的回复', '没有收到 AI 的回复，已暂停'],
}

export function isSetUp(bot: StoredBot): boolean {
  if (bot.kind === 'custom' && !bot.draft && bot.source?.selected.length === 0) return false
  if (bot.kind === 'news') return bot.news !== null && bot.news.topics.length > 0 && bot.sites.length > 0
  return bot.kind !== 'tidy' || bot.folder?.allowed === true
}

export function countPlanned(tidy: StoredTidy): { files: number; folders: number } {
  const targets = tidy.files.flatMap(({ targetFolderId }) => targetFolderId ?? [])
  return { files: targets.length, folders: new Set(targets).size }
}

export function resolveState(bot: StoredBot, activity: BotActivity | null): CompanionState {
  if (activity) return activity.step === 'queued' ? 'queued' : 'running'
  if (hasUnsettledTidy(bot.tidy)) return 'awaiting-confirmation'
  if (!isSetUp(bot)) return 'setup-required'
  if (bot.stopReason !== null) return 'stopped'
  if (bot.question) return 'awaiting-answer'
  if (bot.tidy?.phase === 'awaiting-confirmation') return 'awaiting-confirmation'
  return bot.paused ? 'paused' : 'idle'
}

export function describeTidy(tidy: StoredTidy): string {
  const moved = countPlanned(tidy).files - tidy.notMoved.length
  if (tidy.phase === 'moved') return tidy.notMoved.length > 0 ? '整理未完成' : `已整理 ${moved} 个文件`
  return tidy.phase === 'restored' ? `已还原 ${moved - tidy.notRestored.length} 个文件` : '整理方案待确认'
}

function describeIdle(bot: StoredBot): string {
  if (bot.last?.outcome === 'failed') return '上次未完成'
  if (bot.last?.outcome === 'stopped') return '已停止'
  if (bot.preset?.scheduleNeedsConfirmation) return '自动运行待确认'
  if (bot.tidy) return describeTidy(bot.tidy)
  if (!bot.last) return '等待运行'
  if (bot.last.outcome === 'few-results') return '内容较少'
  return bot.kind === 'news' ? '已更新' : '已完成'
}

function describeStatus(bot: StoredBot, state: CompanionState, activity: BotActivity | null, newFiles: number): string {
  switch (state) {
    case 'save-pending': return '回答待保存'
    case 'queued': return '排队中'
    case 'running':
      if (activity?.step === 'moving') return '整理中'
      if (activity?.step === 'restoring') return '还原中'
      return bot.kind === 'tidy' ? '分析文件中' : bot.kind === 'news' ? '检索中' : '运行中'
    case 'setup-required':
      if (bot.kind === 'custom') return '请重新选择文件'
      return bot.kind === 'tidy' ? '未选择文件夹' : bot.news?.topics.length ? '未添加网站' : '未设置主题'
    case 'paused': return '已暂停'
    case 'stopped': return stopLabels[bot.stopReason ?? 'customer'][0]
    case 'awaiting-answer': return '待回答'
    case 'awaiting-confirmation':
      if (hasUnsettledTidy(bot.tidy)) return bot.tidy.phase === 'restoring' ? '还原记录待保存' : '整理记录待保存'
      return '整理方案待确认'
    case 'idle':
      if (hasUnsavedOutput(bot)) return '文件待保存'
      return newFiles > 0 ? `发现 ${newFiles} 个新文件` : describeIdle(bot)
  }
}

function describeAttention(bot: StoredBot, state: CompanionState, newFiles: number): Pick<CompanionSummary, 'attentionText' | 'attentionKind'> {
  if (hasUnsavedOutput(bot)) return { attentionKind: 'save-output', attentionText: '表格尚未保存，请选择保存位置' }
  if (state === 'setup-required' && bot.kind === 'custom') return { attentionText: '请在权限里选择要读取的文件' }
  if (state === 'awaiting-answer') return { attentionText: bot.question!.items[0]!.question }
  if (state === 'stopped' && bot.stopReason !== null && bot.stopReason !== 'customer') return { attentionText: stopLabels[bot.stopReason][1] }
  if (state === 'awaiting-confirmation' && bot.tidy) {
    if (hasUnsettledTidy(bot.tidy)) return { attentionText: '文件操作已停止。请检查磁盘空间和写入权限，重新保存只会补记结果。' }
    const { files, folders } = countPlanned(bot.tidy)
    return { attentionText: files === 0 ? '没有找到能归类的文件' : `将 ${files} 个文件整理到 ${folders} 个文件夹` }
  }
  // 停过以后又来了新文件，照样要问。
  if ((state === 'idle' || state === 'stopped') && newFiles > 0) {
    return { attentionKind: 'new-files', attentionText: `发现 ${newFiles} 个新文件，是否允许读取？` }
  }
  if (state === 'idle' && bot.kind === 'news' && bot.last?.outcome === 'few-results') return { attentionText: '资讯较少，建议添加来源' }
  if (state === 'idle' && bot.tidy?.phase === 'moved' && bot.tidy.notMoved.length > 0) {
    return { attentionText: `整理未完成，剩余 ${bot.tidy.notMoved.length} 个文件` }
  }
  return { attentionText: null }
}

/** 勾选以后才出现、能读的文件。客户点「忽略」以后就不再算新的。 */
export function findNewFiles(bot: StoredBot, files: readonly CompanionSourceFile[]): readonly CompanionSourceFile[] {
  if (bot.kind !== 'custom' || !bot.folder?.allowed || !bot.source || bot.source.selected.length === 0) return []
  const known = new Set(bot.source.known)
  return files.filter(({ name, unsupportedReason }) => unsupportedReason === null && !known.has(name))
}

function buildQuestion(bot: StoredBot, sessionRevision: number): ChatQuestionPromptRequest | null {
  return bot.question && bot.run
    ? { kind: 'question', requestId: bot.question.requestId, conversationId: bot.botId, turnId: bot.run.runId, sessionRevision, questions: bot.question.items, createdAt: bot.question.createdAt }
    : null
}

/**
 * 这一次停下来是为哪一件事。只有时间变了的，编号不变；点了「继续」又停下，开始时间会变，就换一个。
 * 因为结果停下的，编号跟那条结果一样，处理完以后不会再当成新的报一遍。
 */
function identifyWaiting(bot: StoredBot, state: CompanionState, newFiles: readonly CompanionSourceFile[]): NonNullable<CompanionSummary['waiting']> {
  const { last, question, tidy } = bot
  if (last && hasUnsavedOutput(bot)) return { id: identifyRun(last), since: last.startedAt ?? last.scheduledFor }
  if (state === 'awaiting-answer' && question) {
    // 答案没送出去、退回来重新等同一个问题的，也是又停下一次。
    const startedAt = bot.run?.startedAt ?? last?.startedAt ?? ''
    return { id: `${question.requestId}:${startedAt}`, since: startedAt > question.createdAt ? startedAt : question.createdAt }
  }
  const since = last?.startedAt ?? last?.scheduledFor ?? null
  if (state === 'awaiting-confirmation' && tidy) return { id: hasUnsettledTidy(tidy) ? `${tidy.planId}:save:${tidy.revision}` : tidy.planId, since }
  if (newFiles.length > 0 && (state !== 'stopped' || bot.stopReason === 'customer')) {
    // 跟哪一次运行没关系，不然每天到点跑一次就天天算新的。什么时候来的说不准。
    return { id: `files:${createHash('sha256').update(newFiles.map(({ name }) => name).sort().join('\n')).digest('hex').slice(0, 16)}`, since: null }
  }
  if (!last) return { id: `${state}:${bot.stopReason ?? ''}`, since }
  const result = identifyRun(last)
  return { id: state === 'idle' && tidy ? `${result}:${tidy.notMoved.length}` : result, since }
}

export function buildSummary(bot: StoredBot, activity: BotActivity | null, { sessionRevision, files, pendingSave }: SummaryContext): CompanionSummary {
  const state = pendingSave ? 'save-pending' : resolveState(bot, activity)
  const newFiles = findNewFiles(bot, files)
  const attention = pendingSave ? { attentionText: pendingSave.message } : describeAttention(bot, state, newFiles.length)
  const question = state === 'awaiting-answer' ? buildQuestion(bot, sessionRevision) : null
  return {
    companionId: bot.botId, kind: bot.kind, name: bot.name, avatar: bot.avatar,
    state, schedulePaused: bot.paused, stopReason: activity ? null : bot.stopReason,
    statusLabel: describeStatus(bot, state, activity, newFiles.length),
    needsCustomer: attention.attentionText !== null, ...attention,
    newFiles: newFiles.slice(0, sourceLimits.listed), quickQuestion: question && question.questions[0]!.options.length <= 3 ? question : null,
    lastRun: bot.last,
    waiting: pendingSave ? { id: pendingSave.id, since: bot.run?.startedAt ?? null }
      : attention.attentionText === null ? null : identifyWaiting(bot, state, newFiles),
  }
}

function buildPlan(tidy: StoredTidy, activity: BotActivity | null): CompanionTidyPlan {
  const pending = !activity && hasUnsettledTidy(tidy)
  const total = countPlanned(tidy).files - (tidy.phase === 'restoring' || tidy.phase === 'restored' ? tidy.notMoved.length : 0)
  return {
    kind: 'tidy', planId: tidy.planId, revision: tidy.revision, phase: pending ? 'save-pending' : tidy.phase,
    folders: tidy.folders,
    files: tidy.files.map(({ fileId, name, identity, targetFolderId, reason }) => ({ fileId, name, sizeBytes: identity.size, targetFolderId, reason })),
    processedCount: pending || tidy.phase === 'awaiting-confirmation' ? 0 : Math.min(activity?.processed ?? total, total),
    notMoved: tidy.notMoved, notRestored: tidy.notRestored, remainingCount: tidy.remaining,
  }
}

function toSite({ siteId, name, url }: StoredSite): CompanionSite {
  return { siteId, name, address: url.replace(/^https:\/\//, '').replace(/\/$/, '') }
}

function buildFiles(bot: StoredBot, files: readonly CompanionSourceFile[]): readonly CompanionSourceFile[] {
  const selected = new Set(bot.source?.selected)
  return bot.folder?.allowed ? files.slice(0, sourceLimits.listed).map((file) => ({ ...file, selected: selected.has(file.name) })) : []
}

function buildResult(bot: StoredBot): CompanionCustomResult | CompanionNewsResult | null {
  const { result, memories } = bot
  if (result === null) return null
  if (result.kind === 'custom') {
    const unsaved = hasUnsavedOutput(bot)
    return {
      kind: 'custom', blocks: result.blocks,
      outputFiles: result.outputs.map(({ fileId, name, path }) => ({ fileId, name, ...(unsaved && path === null && { unsaved: true as const }) })),
      printable: result.blocks.some(({ type }) => type === 'exercises' || type === 'table'),
    }
  }
  return {
    ...result,
    items: result.items.map(({ url: _url, reducedBy, ...item }) => ({ ...item, reduced: memories.some(({ memoryId }) => memoryId === reducedBy) })),
  }
}

export function buildDraft(bot: StoredBot, activity: BotActivity | null, context: ViewContext): CompanionDraft {
  const draft = bot.draft!
  return {
    draftId: bot.botId, revision: draft.revision, phase: draft.phase, request: draft.request, failedAt: draft.failedAt,
    name: bot.name, avatar: bot.avatar, description: bot.description, schedule: bot.schedule, ai: bot.ai, aiOptions: context.aiOptions,
    needsFolder: draft.needsFolder,
    folder: bot.folder && { folderId: bot.folder.folderId, displayName: folderDisplayName(bot.folder.path, context), allowed: bot.folder.allowed },
    files: buildFiles(bot, context.files), webAllowed: bot.webAllowed, sites: bot.sites.map(toSite),
    progress: activity?.progress ?? null,
    result: activity || draft.phase !== 'reviewing' ? null : buildResult(bot) as CompanionCustomResult | null,
    failureMessage: draft.failureMessage, stopReason: bot.stopReason,
  }
}

export function buildDetail(bot: StoredBot, activity: BotActivity | null, context: ViewContext): CompanionDetail {
  const summary = buildSummary(bot, activity, context)
  const unsaved = hasUnsavedOutput(bot)
  const armed = !context.pendingSave && bot.after !== null && !bot.paused && !unsaved && !hasUnsettledTidy(bot.tidy)
    && summary.state !== 'setup-required' && (bot.stopReason === null || bot.stopReason === 'customer')
  // 正在看文件夹里有什么的时候，上一份方案先不摆出来。
  const showsPlan = bot.tidy !== null && activity?.step !== 'running' && activity?.step !== 'queued'
  return {
    ...summary,
    description: bot.description, schedule: bot.schedule,
    ...(bot.kind !== 'custom' && { scheduleEnabled: bot.after !== null }),
    ...(bot.preset?.scheduleNeedsConfirmation && { scheduleNeedsConfirmation: true }),
    nextRunAt: armed ? nextRunAt(bot.schedule, bot.after!, context.now) : null,
    ai: bot.ai, aiOptions: context.aiOptions,
    folder: bot.folder && { folderId: bot.folder.folderId, displayName: folderDisplayName(bot.folder.path, context), allowed: bot.folder.allowed },
    files: buildFiles(bot, context.files), webAllowed: bot.webAllowed, sites: bot.kind === 'custom' ? bot.sites.map(toSite) : [],
    memories: bot.memories,
    news: bot.news && { topics: bot.news.topics, sites: bot.sites.map(toSite), recommendedSources: { available: false, enabled: false } },
    question: activity ? null : buildQuestion(bot, context.sessionRevision), questionRestored: !activity && context.questionRestored,
    progress: activity?.progress ?? null,
    stopDetail: bot.stopDetail ?? (unsaved ? missingOutputDetail : null), currentRun: bot.last, olderResult: findOlderResult(bot),
    tidyPlaces: bot.kind === 'tidy' && !showsPlan ? context.tidyPlaces : [],
    result: context.pendingSave ? null : showsPlan && bot.tidy ? buildPlan(bot.tidy, activity) : activity || bot.question ? null : buildResult(bot),
    history: markRestorable(bot),
  }
}

const finishedOutcomes = new Set<CompanionRunRecord['outcome']>(['completed', 'completed-late', 'few-results'])

/** 最近一次没做成时，眼前摆着的是更早那一次的结果，要写明是哪一次的。 */
function findOlderResult({ result, last, history }: StoredBot): CompanionDetail['olderResult'] {
  if (result === null || last === null || finishedOutcomes.has(last.outcome)) return null
  return { at: history.find(({ outcome }) => finishedOutcomes.has(outcome))?.startedAt ?? null }
}

function markRestorable({ history, undo }: StoredBot): readonly CompanionRunRecord[] {
  const plans = new Set(undo.map(({ planId }) => planId))
  return history.map((record) => plans.has(record.runId) ? { ...record, restorable: true as const } : record)
}

export function listRecentRuns(bots: readonly StoredBot[]): readonly CompanionRunRecord[] {
  return bots.flatMap(({ run, last, history }) => {
    // 点「继续」沿用原来的运行编号，前面停下的那几次就不算结果了。
    const continued = new Set(run && !last ? [run.runId] : [])
    return (last ? [last, ...history] : history).map((record) => {
      if (continued.has(record.runId)) return { ...record, continued: true as const }
      continued.add(record.runId)
      return record
    })
  })
    .sort((first, second) => (second.startedAt ?? second.scheduledFor ?? '').localeCompare(first.startedAt ?? first.scheduledFor ?? ''))
    .slice(0, 20)
}
