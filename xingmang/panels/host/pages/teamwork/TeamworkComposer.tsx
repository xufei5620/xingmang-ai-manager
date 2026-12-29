import type { KeyboardEvent } from 'react'
import { Icon } from '../../../ui/Icon'
import '../../../pages/home/home.css'
import '../../../pages/conversation/conversation.css'

export interface TeamworkComposerProps {
  readonly text: string
  readonly prompt: string
  /** 现在不能发的原因。写着的字留着。 */
  readonly blockedBy?: string
  readonly loading?: boolean
  readonly sending?: boolean
  readonly draftNotice?: string
  readonly canStop: boolean
  onTextChange(text: string): void
  onSend(): void
  onStop(): void
}

/** 只跟主 AI 说话：型号、权限在首页就定了，这里不放换不了的菜单。做着的时候也能说，写了字按钮就是发送。 */
export function TeamworkComposer({ text, prompt, blockedBy, loading, sending, draftNotice, canStop, onTextChange, onSend, onStop }: TeamworkComposerProps) {
  const written = text.trim() !== ''
  const ready = written && !loading && !sending && blockedBy === undefined
  const progress = loading ? '正在读取草稿' : sending ? '正在发送，可以继续输入' : undefined
  const notice = [draftNotice, progress ?? (written ? blockedBy : undefined)].filter(Boolean).join(' ')

  function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    // 用输入法选字时也会按回车，那一下不能当成发送。
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (ready) onSend()
  }

  return (
    <div className="conversation-composer">
      <textarea rows={1} value={text} readOnly={loading} placeholder={prompt} aria-label={prompt} onChange={(event) => onTextChange(event.target.value)} onKeyDown={sendOnEnter} />
      {notice && <div className="composer-notice" role="status"><Icon name="info" size={15} />{notice}</div>}
      <div className="conversation-composer-toolbar">
        <span className="xm-spacer" />
        {canStop && !ready && !sending
          ? <button type="button" className="composer-send" title="停止" aria-label="停止" onClick={onStop}><i className="conversation-stop-mark" /></button>
          : <button type="button" className="composer-send" title={progress ?? blockedBy ?? '发送'} aria-label="发送" disabled={!ready} onClick={onSend}><Icon name="arrow-up" size={19} /></button>}
      </div>
    </div>
  )
}
