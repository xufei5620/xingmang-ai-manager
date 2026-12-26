import type { ChatConversationSummary } from '../../../core/index'
import { describeStatus, type HistoryEntry } from '../../pages/history/history-list'
import { HistoryPage } from '../../pages/history/HistoryPage'
import type { ComposerProvider } from '../../pages/home/types'
import type { ChatSession, ChatSessionState } from './chat-session'
import { describeMissingProvider } from './provider-options'

export interface HostHistoryProps {
  readonly chat: ChatSession
  readonly state: ChatSessionState
  /** 不是一条对话、也该在历史里找得到的，例如几组分工。 */
  readonly others: ReadonlyArray<HistoryEntry>
  onOpen(id: string): void
  onNewConversation(): void
}

export function toHistoryEntry(summary: ChatConversationSummary, { providers, conversations }: Pick<ChatSessionState, 'conversations'> & { readonly providers: ReadonlyArray<ComposerProvider> }): HistoryEntry {
  const { conversationId, title, providerId, updatedAt } = summary
  const { name, logo } = providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)
  return {
    id: conversationId,
    title,
    provider: { id: providerId, name, logo },
    status: describeStatus(summary, conversations[conversationId]?.detail?.pendingRequest?.kind),
    updatedAt,
  }
}

export function HostHistory({ chat, state, others, onOpen, onNewConversation }: HostHistoryProps) {
  const { status, items, nextCursor, loadingMore } = state.list
  return (
    <HistoryPage
      state={status === 'ready' ? { status, entries: [...items.map((summary) => toHistoryEntry(summary, state)), ...others].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)), hasMore: nextCursor !== null } : { status }}
      loadingMore={loadingMore}
      actions={{
        onOpen,
        onNewConversation,
        onReload: () => void chat.reloadList(),
        onLoadMore: () => void chat.loadMore(),
      }}
    />
  )
}
