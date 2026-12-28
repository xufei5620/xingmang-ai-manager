import { Button } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import './history.css'

interface RemoveConversationDialogProps {
  title: string
  toolName: string
  /** 还没完的那一种。没给就能移除。 */
  busy?: 'waiting' | 'running'
  onClose(): void
  onConfirm(): void
}

// 确认框开着的时候，这段对话可能又开始回答，或者停下来等客户。
const busyNotes = { waiting: '该对话正在等待处理，完成后才能移除。', running: '该对话正在回答，停止后才能移除。' } as const

export function RemoveConversationDialog({ title, toolName, busy, onClose, onConfirm }: RemoveConversationDialogProps) {
  return (
    <Dialog label="从列表移除" width={420} className="history-remove-dialog" onClose={onClose}>
      <h2>从列表移除“{title}”？</h2>
      <p>仅从星芒 AI 的列表中移除，不会删除 {toolName} 中的记录。</p>
      {busy && <p className="history-remove-blocked" role="status"><Icon name="info" size={15} />{busyNotes[busy]}</p>}
      <div className="xm-dialog-actions">
        <Button data-autofocus onClick={onClose}>取消</Button>
        <Button variant="danger" disabled={busy !== undefined} onClick={onConfirm}>移除</Button>
      </div>
    </Dialog>
  )
}
