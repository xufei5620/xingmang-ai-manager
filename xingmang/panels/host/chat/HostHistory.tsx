import type { ChatConversationSummary } from '../../../core/index'
import { buildHistoryEntry, type HistoryEntry } from '../../pages/history/history-list'
import { HistoryPage } from '../../pages/history/HistoryPage'
import { useHostActions } from '../../pages/shared/use-host-actions'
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
  const { conversationId, providerId } = summary
  const { name, logo } = providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)
  const pendingRequestKind = summary.pendingRequestKind ?? conversations[conversationId]?.detail?.pendingRequest?.kind
  return buildHistoryEntry({ ...summary, pendingRequestKind }, { id: providerId, name, logo })
}

export function HostHistory({ chat, state, others, onOpen, onNewConversation }: HostHistoryProps) {
  const { status, items, nextCursor, loadingMore, loadMoreFailed, unreadable, failedMessage } = state.list
  // 搜索会把一行暂时移出列表。导出跟着对话编号走，不跟着那一行的菜单走。
  const exports = useHostActions()
  return (
    <HistoryPage
      state={status === 'ready' ? { status, entries: [...items.map((summary) => toHistoryEntry(summary, state)), ...others].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)), hasMore: nextCursor !== null, loadMoreFailed } : status === 'failed' ? { status, canStartOver: unreadable, customerMessage: failedMessage } : { status }}
      loadingMore={loadingMore}
      actions={{
        onRename: (id, title) => void chat.rename(id, title),
        onPin: (id, pinned) => void chat.pin(id, pinned),
        isExporting: exports.isBusy,
        onExport: (id) => void exports.run(id, async () => {
          await chat.exportConversation(id)
          return { ok: true }
        }, '对话未能导出，请稍后重试。'),
        onRemove: (id) => void chat.remove(id),
        onStartOver: () => void chat.startOver(),
        onOpen,
        onNewConversation,
        onReload: () => void chat.reloadList(),
        onLoadMore: (source) => void chat.loadMore(source),
      }}
    />
  )
}
