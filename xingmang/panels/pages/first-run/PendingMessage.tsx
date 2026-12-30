import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import type { PendingMessageView } from './types'
import { usePendingAction } from './use-pending-action'

/** 只有正式窗口需要在离开账号时提醒。退出编辑就撤下提醒，不把原话交出去。 */
export const PendingEditTracker = createContext<(() => () => void) | null>(null)

export interface PendingMessageActions {
  /** 开始改：主程序从这一刻起不发，装好了也等着。 */
  onEdit(): void | Promise<void>
  onSaveEdit(text: string): void | Promise<void>
  onCancelEdit(): void | Promise<void>
  /** 撤回以后，原话和文件都回到首页的输入框里。 */
  onWithdraw(): void | Promise<void>
}

interface PendingMessageProps extends PendingMessageActions {
  message: PendingMessageView
  editing: boolean
  /** 工具已经就绪：改完一保存就会发出去，按钮上要写明。 */
  sendsOnSave: boolean
  /** 发不出去或装不上：写“未发送”。 */
  stopped: boolean
  /** 已经在往外发了，这时候改和撤回都来不及。 */
  sending: boolean
}

function MessageEditor({ text, saveLabel, onSave, onCancel }: { text: string; saveLabel: string; onSave(text: string): void | Promise<void>; onCancel(): void | Promise<void> }) {
  const [draft, setDraft] = useState(text)
  const input = useRef<HTMLTextAreaElement>(null)
  const { pending, run } = usePendingAction()
  const track = useContext(PendingEditTracker)
  const edited = draft !== text
  useLayoutEffect(() => edited ? track?.() : undefined, [edited, track])

  useEffect(() => {
    const element = input.current
    if (!element) return
    element.focus()
    element.setSelectionRange(element.value.length, element.value.length)
  }, [])

  function save() {
    if (!draft.trim()) {
      input.current?.focus()
      return
    }
    run(() => onSave(draft.trim()))
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    // 输入法选字时的回车和 Esc 是给输入法的。
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.stopPropagation()
      run(onCancel)
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      save()
    }
  }

  return (
    <div className="first-run-editor">
      <textarea ref={input} rows={3} readOnly={pending} value={draft} aria-label="修改内容" onChange={(event) => setDraft(event.target.value)} onKeyDown={handleKey} />
      <span>
        <Button aria-disabled={pending || undefined} onClick={() => run(onCancel)}>取消</Button>
        <Button variant="primary" aria-disabled={pending || !draft.trim() || undefined} onClick={save}>{saveLabel}</Button>
      </span>
    </div>
  )
}

/** 还没发出去的那一条，虚线框。始终只有这一条，能改，能撤回。 */
export function PendingMessage(props: PendingMessageProps) {
  const { message, editing, sendsOnSave, stopped, sending } = props
  const unconfirmed = message.failure === 'unconfirmed'
  const attached = [
    ...message.attachments.map(({ id, name, image }) => ({ id, name, icon: image ? 'image' : 'file-text' }) as const),
    ...(message.skillNames ?? []).map((name) => ({ id: `skill:${name}`, name, icon: 'wand-sparkles' }) as const),
  ]
  const { pending, run } = usePendingAction()
  const editButton = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(editing)

  // 改完以后光标回到“修改”，不然键盘用户会掉回页面最上面。
  useEffect(() => {
    if (wasEditing.current && !editing) editButton.current?.focus()
    wasEditing.current = editing
  }, [editing])

  return (
    <>
      {message.sampleLabel && <span className="first-run-sample"><Icon name="flask-conical" size={15} /><span>{message.sampleLabel}</span></span>}
      <div className="first-run-message">
        {editing ? <MessageEditor text={message.text} saveLabel={sendsOnSave ? '保存并发送' : '保存'} onSave={props.onSaveEdit} onCancel={props.onCancelEdit} /> : (
          <>
            <div className="first-run-bubble">
              {message.text}
              {attached.length > 0 && (
                <span className="first-run-files">
                  {attached.map(({ id, name, icon }) => <span key={id} title={name}><Icon name={icon} size={15} /><span>{name}</span></span>)}
                </span>
              )}
            </div>
            <div className="first-run-message-actions">
              <span className={stopped ? 'stopped' : undefined} role="status">{sending ? '正在发送' : unconfirmed ? '未能确认' : stopped ? '未发送' : '待发送'}</span>
              {!sending && (
                <>
                  <i />
                  {!unconfirmed && <button ref={editButton} type="button" aria-disabled={pending || undefined} onClick={() => run(props.onEdit)}>修改</button>}
                  <button type="button" aria-disabled={pending || undefined} onClick={() => run(props.onWithdraw)}>{unconfirmed ? '放回输入框' : '撤回'}</button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </>
  )
}
