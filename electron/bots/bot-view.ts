import { nextRunAt } from '../automations/schedule'
import type { ModelFamilyOption } from '../unattended-model/client'
import type { StoredBot, StoredTidy } from './bot-schema'
import type { CompanionDetail, CompanionProgress, CompanionRunRecord, CompanionState, CompanionStopReason, CompanionSummary, CompanionTidyPlan } from './contract'
import { folderDisplayName, type FolderGuardContext } from './tidy-folder'

/** 这会儿正在做什么。只在内存里，重新打开就没有了。 */
export interface BotActivity {
  readonly step: 'queued' | 'running' | 'moving' | 'restoring'
  readonly processed: number
  readonly progress: CompanionProgress | null
}

export interface ViewContext extends FolderGuardContext {
  readonly now: Date
  readonly aiOptions: readonly ModelFamilyOption[]
  readonly tidyPlaces: CompanionDetail['tidyPlaces']
}

const stopLabels: Readonly<Record<CompanionStopReason, readonly [status: string, attention: string]>> = {
  customer: ['已停止', ''],
  'insufficient-balance': ['余额不足', '余额不足，充值后继续'],
  'failed-repeatedly': ['3 次未完成，已暂停', '连续 3 次未完成，已暂停'],
  'ran-too-long': ['运行满 1 小时', '运行满 1 小时，已暂停'],
  'ai-unavailable': ['所选 AI 暂不可用', '所选 AI 暂不可用，已暂停'],
  'folder-unavailable': ['找不到文件夹', '找不到文件夹，已暂停'],
  'result-unknown': ['没有收到 AI 的回复', '没有收到 AI 的回复，已暂停'],
}

export function isSetUp(bot: StoredBot): boolean {
  return bot.kind !== 'tidy' || bot.folder?.allowed === true
}

export function countPlanned(tidy: StoredTidy): { files: number; folders: number } {
  const targets = tidy.files.flatMap(({ targetFolderId }) => targetFolderId ?? [])
  return { files: targets.length, folders: new Set(targets).size }
}

export function resolveState(bot: StoredBot, activity: BotActivity | null): CompanionState {
  if (activity) return activity.step === 'queued' ? 'queued' : 'running'
  if (!isSetUp(bot)) return 'setup-required'
  if (bot.paused) return 'paused'
  if (bot.stopReason !== null) return 'stopped'
  return bot.tidy?.phase === 'awaiting-confirmation' ? 'awaiting-confirmation' : 'idle'
}

function describeTidy(tidy: StoredTidy): string {
  const moved = countPlanned(tidy).files - tidy.notMoved.length
  if (tidy.phase === 'moved') return tidy.notMoved.length > 0 ? '整理未完成' : `已整理 ${moved} 个文件`
  return tidy.phase === 'restored' ? `已还原 ${moved - tidy.notRestored.length} 个文件` : '整理方案待确认'
}

function describeIdle(bot: StoredBot): string {
  if (bot.last?.outcome === 'failed') return '上次未完成'
  if (bot.last?.outcome === 'stopped') return '已停止'
  if (bot.tidy) return describeTidy(bot.tidy)
  return bot.last ? '已完成' : '等待运行'
}

function describeStatus(bot: StoredBot, state: CompanionState, activity: BotActivity | null): string {
  switch (state) {
    case 'queued': return '排队中'
    case 'running':
      if (activity?.step === 'moving') return '整理中'
      if (activity?.step === 'restoring') return '还原中'
      return bot.kind === 'tidy' ? '分析文件中' : bot.kind === 'news' ? '检索中' : '运行中'
    case 'setup-required': return bot.kind === 'tidy' ? '未选择文件夹' : '未设置主题'
    case 'paused': return '已暂停'
    case 'stopped': return stopLabels[bot.stopReason ?? 'customer'][0]
    case 'awaiting-answer': return '待回答'
    case 'awaiting-confirmation': return '整理方案待确认'
    case 'idle': return describeIdle(bot)
  }
}

function describeAttention(bot: StoredBot, state: CompanionState): string | null {
  if (state === 'stopped' && bot.stopReason !== null && bot.stopReason !== 'customer') return stopLabels[bot.stopReason][1]
  if (state === 'awaiting-confirmation' && bot.tidy) {
    const { files, folders } = countPlanned(bot.tidy)
    return files === 0 ? '没有找到能归类的文件' : `将 ${files} 个文件整理到 ${folders} 个文件夹`
  }
  return state === 'idle' && bot.tidy?.phase === 'moved' && bot.tidy.notMoved.length > 0 ? `整理未完成，剩余 ${bot.tidy.notMoved.length} 个文件` : null
}

export function buildSummary(bot: StoredBot, activity: BotActivity | null): CompanionSummary {
  const state = resolveState(bot, activity)
  const attentionText = describeAttention(bot, state)
  return {
    companionId: bot.botId, kind: bot.kind, name: bot.name, avatar: bot.avatar,
    state, stopReason: activity ? null : bot.stopReason,
    statusLabel: describeStatus(bot, state, activity),
    needsCustomer: attentionText !== null, attentionText,
    newFiles: [], quickQuestion: null,
  }
}

function buildPlan(tidy: StoredTidy, activity: BotActivity | null): CompanionTidyPlan {
  return {
    kind: 'tidy', planId: tidy.planId, revision: tidy.revision, phase: tidy.phase,
    folders: tidy.folders,
    files: tidy.files.map(({ fileId, name, identity, targetFolderId, reason }) => ({ fileId, name, sizeBytes: identity.size, targetFolderId, reason })),
    processedCount: activity?.processed ?? (tidy.phase === 'awaiting-confirmation' ? 0 : countPlanned(tidy).files),
    notMoved: tidy.notMoved, notRestored: tidy.notRestored, remainingCount: tidy.remaining,
  }
}

export function buildDetail(bot: StoredBot, activity: BotActivity | null, context: ViewContext): CompanionDetail {
  const summary = buildSummary(bot, activity)
  const armed = bot.after !== null && !bot.paused && summary.state !== 'setup-required' && (bot.stopReason === null || bot.stopReason === 'customer')
  // 正在看文件夹里有什么的时候，上一份方案先不摆出来。
  const showsPlan = bot.tidy !== null && activity?.step !== 'running' && activity?.step !== 'queued'
  return {
    ...summary,
    description: bot.description, schedule: bot.schedule,
    nextRunAt: armed ? nextRunAt(bot.schedule, bot.after!, context.now) : null,
    ai: bot.ai, aiOptions: context.aiOptions,
    folder: bot.folder && { folderId: bot.folder.folderId, displayName: folderDisplayName(bot.folder.path, context), allowed: bot.folder.allowed },
    files: [], webAllowed: false, sites: [],
    memories: bot.memories, news: null,
    question: null, questionRestored: false,
    progress: activity?.progress ?? null,
    stopDetail: bot.stopDetail, currentRun: bot.last,
    tidyPlaces: bot.kind === 'tidy' && bot.folder === null ? context.tidyPlaces : [],
    result: showsPlan && bot.tidy ? buildPlan(bot.tidy, activity) : null,
    history: bot.history,
  }
}

export function listRecentRuns(bots: readonly StoredBot[]): readonly CompanionRunRecord[] {
  return bots.flatMap(({ last, history }) => last ? [last, ...history] : history)
    .sort((first, second) => (second.startedAt ?? second.scheduledFor ?? '').localeCompare(first.startedAt ?? first.scheduledFor ?? ''))
    .slice(0, 20)
}
