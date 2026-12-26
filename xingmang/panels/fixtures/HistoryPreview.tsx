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
    if (state.status !== 'ready') return
    const index = state.entries.findIndex((entry) => entry.id === id)
    const removed = state.entries[index]
    if (!removed) return
    setState({ ...state, entries: state.entries.filter((entry) => entry.id !== id) })
    // 只把删掉的放回去，删完以后改的名、置的顶都留着。
    const restore = () => setState((current) => current.status === 'ready' ? { ...current, entries: [...current.entries.slice(0, index), removed, ...current.entries.slice(index)] } : current)
    onNotify({ text: `${removed.title} 已删除`, actionLabel: '撤销', onAction: restore })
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
        onDelete: remove,
      }}
    />
  )
}
