import type { ChatConversationSummary, ChatTurnStopReason } from '../../../core/chat-contract'
import type { IconName } from '../../ui/Icon'
import type { ProviderLogoName } from '../../ui/ProviderLogo'

/** 一条对话现在怎么样。做完了的不写。 */
export type HistoryStatus =
  | { kind: 'waiting'; label: string; answer: boolean }
  | { kind: 'running'; label: string }
  | { kind: 'failed'; label: string }
  | { kind: 'stopped'; label: string }

export interface HistoryEntry {
  id: string
  title: string
  /** 标题下面那一行，一般是客户说的第一句话。没有就不显示。 */
  summary?: string
  provider: { id: string; name: string; logo: ProviderLogoName }
  /** 不写就用统一的那个。 */
  icon?: IconName
  background?: string
  status?: HistoryStatus
  updatedAt: string
  pinned?: boolean
  /** 不归对话管的那几条（多 AI 分工）改不了名、置不了顶、也移不走，不给「更多」。 */
  menu?: false
}

export type HistoryFilter = 'all' | 'waiting' | 'active' | 'finished'

export interface HistoryQuery {
  filter: HistoryFilter
  /** 空的就是全部。 */
  providerId?: string
  text: string
}

function matchesFilter({ status }: HistoryEntry, filter: HistoryFilter): boolean {
  switch (filter) {
    case 'all': return true
    case 'waiting': return status?.kind === 'waiting'
    // 中断、停下的还没做完，跟正在做的放在一起。
    case 'active': return status !== undefined && status.kind !== 'waiting'
    case 'finished': return status === undefined
  }
}

/** 置顶的在前，其余保持主程序给的先后。 */
export function selectEntries(entries: ReadonlyArray<HistoryEntry>, { filter, providerId, text }: HistoryQuery): ReadonlyArray<HistoryEntry> {
  const words = text.trim().toLocaleLowerCase()
  return entries
    .filter((entry) => matchesFilter(entry, filter) && (providerId === undefined || entry.provider.id === providerId) && `${entry.title}\n${entry.summary ?? ''}`.toLocaleLowerCase().includes(words))
    .sort((left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned)))
}

const stopLabels: Readonly<Record<ChatTurnStopReason, string>> = {
  'user-stopped': '已停止',
  'network-disconnected': '网络中断',
  'tool-exited': '意外中断',
  'app-restarted': '意外中断',
  'insufficient-balance': '余额不足',
  'context-full': '上下文已满',
}

type SummaryState = Pick<ChatConversationSummary, 'runState' | 'hasPendingRequest' | 'lastStopReason'>

/** 没说在等什么时只写“待处理”，不猜。 */
export function describeStatus({ runState, hasPendingRequest, lastStopReason }: SummaryState, pending?: 'permission' | 'plan' | 'question'): HistoryStatus | undefined {
  if (hasPendingRequest || runState === 'awaiting-answer') {
    const answer = pending === 'question'
    return { kind: 'waiting', label: answer ? '待回答' : pending === undefined ? '待处理' : '待确认', answer }
  }
  if (runState === 'running') return { kind: 'running', label: '进行中' }
  if (runState === 'stopping') return { kind: 'running', label: '正在停止' }
  if (lastStopReason === 'user-stopped') return { kind: 'stopped', label: stopLabels[lastStopReason] }
  if (lastStopReason) return { kind: 'failed', label: stopLabels[lastStopReason] }
  return runState === 'failed' ? { kind: 'failed', label: '未完成' } : undefined
}

/** 摘要只有一行，不排版。回答里的排版符号去掉，截断后只剩半边的也一样；乘号、文件名里的下划线不动。 */
export function readPreview(text: string): string {
  return text
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}|>|[-*+])\s+/gm, '')
    .replace(/```\w*|`/g, '')
    .replace(/\*\*(?=\S)|(?<=\S)\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 主程序给的一条对话，变成列表里的一行。 */
export function buildHistoryEntry(summary: ChatConversationSummary, provider: HistoryEntry['provider']): HistoryEntry {
  return {
    id: summary.conversationId,
    title: summary.title,
    summary: readPreview(summary.lastMessagePreview ?? '') || undefined,
    provider,
    status: describeStatus(summary, summary.pendingRequestKind),
    updatedAt: summary.updatedAt,
    pinned: summary.pinned,
  }
}

function dayNumber(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
}

/** 刚刚、几分钟前、今天、昨天，再早写日期；不是今年的写上年份。 */
export function formatUpdatedAt(updatedAt: string, now: Date): string {
  const date = new Date(updatedAt)
  if (Number.isNaN(date.getTime())) return ''
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const days = dayNumber(now) - dayNumber(date)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  const day = `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()} 年 ${day}`
}

export const maximumTitleLength = 60

/** 没改、改成空的都当没改。 */
export function readNewTitle(written: string, current: string): string | undefined {
  const title = written.replace(/\s+/g, ' ').trim().slice(0, maximumTitleLength)
  return title === '' || title === current ? undefined : title
}
