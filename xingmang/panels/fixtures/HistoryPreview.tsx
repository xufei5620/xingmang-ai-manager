import { useState } from 'react'
import { HistoryPage, type HistoryState } from '../pages/history/HistoryPage'
import type { ToastMessage } from '../ui/Toast'
import { historyEntries, historyNow } from './history'

interface HistoryPreviewProps {
  initial?: HistoryState
  onOpen(): void
  onNewConversation(): void
  onNotify(message: ToastMessage): void
}

/** 用示例数据把历史对话跑起来：改名、置顶、删除都是真的改，只是不存。 */
export function HistoryPreview({ initial = { status: 'ready', entries: historyEntries }, onOpen, onNewConversation, onNotify }: HistoryPreviewProps) {
  const [state, setState] = useState(initial)

  function change(id: string, update: { title?: string; pinned?: boolean }) {
    setState((current) => current.status === 'ready' ? { ...current, entries: current.entries.map((entry) => entry.id === id ? { ...entry, ...update } : entry) } : current)
  }

  function remove(id: string) {
    setState((current) => current.status === 'ready' ? { ...current, entries: current.entries.filter((entry) => entry.id !== id) } : current)
    onNotify({ text: '已从列表移除' })
  }

  return (
    <HistoryPage
      state={state}
      now={() => historyNow}
      actions={{
        onOpen,
        onNewConversation,
        onReload: () => setState({ status: 'ready', entries: historyEntries }),
        onRename: (id, title) => change(id, { title }),
        onPin: (id, pinned) => change(id, { pinned }),
        onExport: () => onNotify({ text: '示例数据，不会真的导出' }),
        onRemove: remove,
      }}
    />
  )
}
