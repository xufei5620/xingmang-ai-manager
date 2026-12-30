import type { AnnouncementsSnapshot } from '../ui-bridge/core/announcements-contract'
import { AUTOMATION_QUOTA_FAILURE_MESSAGES, type AutomationFailureReason, type AutomationOverview, type AutomationRunView } from '../ui-bridge/core/automation-contract'
import { CHAT_CONVERSATION_IN_USE_MESSAGE, CHAT_MODEL_UNAVAILABLE_MESSAGE, type ChatConversationSummary, type ChatInteractiveRequest } from '../ui-bridge/core/chat-contract'
import type { UiResult } from '../ui-bridge/core/common'
import type { CompanionOverview, CompanionRunRecord } from '../ui-bridge/core/companion-contract'
import type { TeamworkListItem } from '../ui-bridge/core/teamwork-contract'
import type { GroupChatMemberView, GroupChatView } from '../group-chat/types'
import { identifyRun } from '../bots/run-identity'
import { describeAutomationPause } from '../automations/run-state'
import type { SourceMessage } from './types'

const runFailures: Readonly<Record<AutomationFailureReason, string>> = {
  network: '网络中断，任务未完成',
  'insufficient-balance': '余额不足，任务未完成',
  ...AUTOMATION_QUOTA_FAILURE_MESSAGES,
  'model-unavailable': CHAT_MODEL_UNAVAILABLE_MESSAGE,
  'ai-unavailable': '所选 AI 暂不可用，任务未完成',
  'ai-busy': '所选 AI 繁忙，任务未完成',
  'conversation-in-use': CHAT_CONVERSATION_IN_USE_MESSAGE,
  'tool-exited': 'AI 工具意外退出，任务未完成',
  'folder-unavailable': '找不到文件夹，任务未完成',
  'app-restarted': '星芒 AI 已重新打开，任务未完成',
  'account-switched': '账号已切换，任务未完成',
  other: '任务未完成',
}

export function unwrapMessages<TData, TCode extends string>(result: UiResult<TData, TCode>): TData {
  if (!result.ok) throw new Error(`这一块的消息没有读到（${result.error.code}）`)
  return result.data
}

function describeRun(run: AutomationRunView): Pick<SourceMessage, 'category' | 'detail'> | null {
  switch (run.status) {
    case 'awaiting-answer': return { category: 'waiting', detail: '待回答' }
    case 'awaiting-confirmation': return { category: 'waiting', detail: run.declineOnly ? '待确认，只能拒绝' : '待确认' }
    case 'paused': return { category: 'waiting', detail: describeAutomationPause(run) }
    case 'unconfirmed': return { category: run.pauseReason ? 'waiting' : 'task', detail: describeAutomationPause(run) }
    case 'completed': return { category: 'task', detail: run.summary || '任务已完成' }
    case 'failed': return { category: 'task', detail: runFailures[run.failureReason ?? 'other'] }
    // 正在跑的、客户自己停的、到点跳过的，任务页上都看得到，不算消息。
    default: return null
  }
}

export function buildAutomationMessages({ runs }: Pick<AutomationOverview, 'runs'>): readonly SourceMessage[] {
  return runs.flatMap((run) => {
    const described = describeRun(run)
    // 试运行时客户就在旁边看着，只有等他处理的才报。
    if (!described || (run.trigger === 'trial' && described.category === 'task')) return []
    return [{
      key: `${run.runId}:${run.status}:${run.pendingRequestId ?? run.requestCount}`,
      ...described,
      title: run.title,
      at: run.endedAt ?? run.startedAt,
      target: run.conversationId === null ? { kind: 'page', page: 'automations' } : { kind: 'conversation', conversationId: run.conversationId },
    }]
  })
}

const botResults: ReadonlySet<CompanionRunRecord['outcome']> = new Set(['completed', 'completed-late', 'few-results', 'failed'])

export function buildBotMessages(
  { companions, recentRuns }: Pick<CompanionOverview, 'companions' | 'recentRuns'>,
): readonly SourceMessage[] {
  const names = new Map(companions.map(({ companionId, name }) => [companionId, name]))
  const target = { kind: 'page', page: 'bots' } as const
  const waiting = companions.flatMap(({ companionId, name, needsCustomer, attentionText, waiting: stopped }): SourceMessage[] => {
    if (!needsCustomer || !stopped) return []
    return [{ key: `${companionId}:${stopped.id}`, category: 'waiting', title: name, detail: attentionText ?? '待处理', at: stopped.since, target }]
  })
  const waitingKeys = new Set(waiting.map(({ key }) => key))
  const askingRunIds = new Set(companions.flatMap(({ state, lastRun }) => state === 'awaiting-answer' && lastRun ? [lastRun.runId] : []))
  const results = recentRuns.flatMap((run): SourceMessage[] => {
    const { runId, companionId, outcome, startedAt, scheduledFor, summary, continued } = run
    const title = names.get(companionId)
    const at = startedAt ?? scheduledFor
    const key = `${companionId}:${identifyRun(run)}`
    // 正等着客户处理的，上面已经有一条了；后来又接着做的，前面那次停下不算结果。
    if (!title || !at || !botResults.has(outcome) || continued || waitingKeys.has(key) || askingRunIds.has(runId)) return []
    return [{
      key, category: 'task', title, detail: summary || (outcome === 'failed' ? '任务未完成' : '任务已完成'), at, target,
      ...(outcome === 'failed' ? { interrupted: true as const } : {}),
    }]
  })
  return [...waiting, ...results]
}

const teamworkDetails: Readonly<Partial<Record<TeamworkListItem['status'], Pick<SourceMessage, 'category' | 'detail'>>>> = {
  'awaiting-start': { category: 'waiting', detail: '任务清单待确认' },
  'awaiting-customer': { category: 'waiting', detail: '待处理' },
  'plan-failed': { category: 'waiting', detail: '任务清单未能列出' },
  completed: { category: 'task', detail: '分工已完成' },
}

export function buildTeamworkMessages(items: readonly TeamworkListItem[]): readonly SourceMessage[] {
  return items.flatMap(({ teamworkId, conversationId, title, status, updatedAt, stopId }) => {
    const described = teamworkDetails[status]
    // 做完以后又说一句、再做完，是新的一条；等着的时候时间也会变，只认是哪一次停下来。
    const key = `${teamworkId}:${status}:${stopId ?? updatedAt}`
    return described ? [{ key, ...described, title, at: updatedAt, target: { kind: 'teamwork' as const, conversationId } }] : []
  })
}

export function buildAnnouncementMessages({ items }: Pick<AnnouncementsSnapshot, 'items'>): readonly SourceMessage[] {
  // 老式系统公告没写时间，不知道该排在哪一天；它们照旧由弹窗给客户看。
  return items.flatMap(({ id, title, preview, publishedAt, unread }) => publishedAt === null ? [] : [{
    key: id, category: 'announcement' as const, title, detail: preview, at: publishedAt, read: !unread, target: { kind: 'announcement' as const, announcementId: id },
  }])
}

function describeMember({ displayName, state, pendingRequest, finishedAt }: GroupChatMemberView, updatedAt: string): Pick<SourceMessage, 'key' | 'category' | 'detail' | 'at' | 'interrupted'> | null {
  if (pendingRequest && state === 'awaiting') {
    return { key: pendingRequest.requestId, category: 'waiting', detail: `${displayName} ${requestDetails[pendingRequest.kind]}`, at: pendingRequest.createdAt ?? updatedAt }
  }
  // 客户自己停的不算。做到一半软件退出了、断电了的也报：客户以为它还在做。
  if (finishedAt === undefined || (state !== 'ready' && state !== 'failed' && state !== 'interrupted')) return null
  const finished = { key: `${state}:${finishedAt}`, category: 'task' as const, at: finishedAt }
  return state === 'ready' ? { ...finished, detail: `${displayName} 已完成` } : { ...finished, detail: `${displayName} 未完成`, interrupted: true }
}

export function buildGroupChatMessages(groups: readonly Pick<GroupChatView, 'groupId' | 'title' | 'members' | 'updatedAt'>[]): readonly SourceMessage[] {
  return groups.flatMap(({ groupId, title, members, updatedAt }) => {
    const working = members.some(({ state }) => state === 'preparing' || state === 'running' || state === 'awaiting')
    const partial = !working && members.some(({ state }) => state === 'ready') && members.some(({ state }) => state === 'failed' || state === 'interrupted')
    return members.flatMap((member): SourceMessage[] => {
      const described = describeMember(member, updatedAt)
      if (!described) return []
      const together = described.category !== 'task' ? {} : working ? { quiet: true as const } : partial ? { partial: true as const } : {}
      return [{ ...described, ...together, key: `${groupId}:${member.providerId}:${described.key}`, title, target: { kind: 'group-chat', groupId } }]
    })
  })
}

const requestDetails: Readonly<Record<ChatInteractiveRequest['kind'], string>> = { permission: '待确认', question: '待回答', plan: '方案待确认' }

/** 首页和对话页里停着等客户的。`requests` 是这次打开以后收到、还没处理的。 */
export function buildChatMessages(
  conversations: readonly ChatConversationSummary[],
  requests: ReadonlyMap<string, Pick<ChatInteractiveRequest, 'requestId' | 'createdAt'>>,
): readonly SourceMessage[] {
  return conversations.flatMap(({ conversationId, title, hasPendingRequest, pendingRequestKind, activeTurnId, updatedAt }) => {
    if (!hasPendingRequest) return []
    const request = requests.get(conversationId)
    return [{
      key: `${conversationId}:${request?.requestId ?? activeTurnId ?? ''}`,
      category: 'waiting' as const,
      title,
      detail: requestDetails[pendingRequestKind ?? 'permission'],
      at: request?.createdAt ?? updatedAt,
      target: { kind: 'conversation' as const, conversationId },
    }]
  })
}
