import { classNames } from '../ui/class-names'
import { AppTile } from '../ui/AppTile'
import { Button } from '../ui/controls'
import { Icon, type IconName } from '../ui/Icon'
import { PopoverCard } from '../ui/Popover'

export interface MessageItem {
  id: string
  title: string
  detail: string
  timeLabel: string
  unread?: boolean
  icon: IconName
  /** project 用项目自己的底色，app 用应用图标的渐变，system 是蓝色。 */
  tone: 'project' | 'app' | 'system'
  background?: string
}

interface MessagesPanelProps {
  messages: ReadonlyArray<MessageItem>
  onOpen(id: string): void
  onReadAll(): void
  onShowAll(): void
}

/** 消息中心里也画它，那边大一号。 */
export function MessageIcon({ message, large = false }: { message: Pick<MessageItem, 'icon' | 'tone' | 'background'>; large?: boolean }) {
  if (message.tone === 'app') return <AppTile icon={message.icon} background={message.background ?? ''} size={large ? 42 : 36} />
  return <span className={classNames('xm-message-icon', message.tone)} style={{ background: message.background }}><Icon name={message.icon} size={large ? 20 : 17} /></span>
}

export function MessagesPanel({ messages, onOpen, onReadAll, onShowAll }: MessagesPanelProps) {
  return (
    <>
      <div className="xm-messages-title">
        <b>消息</b>
        {messages.some(({ unread }) => unread) && <Button variant="quiet" small onClick={onReadAll}>全部标为已读</Button>}
      </div>
      <PopoverCard>
        {messages.map((message) => (
          <button key={message.id} type="button" className={classNames('xm-message', message.unread && 'unread')} onClick={() => onOpen(message.id)}>
            <MessageIcon message={message} />
            <span className="xm-spacer">
              <span className="xm-message-heading"><b>{message.title}</b><em>{message.timeLabel}</em></span>
              <small>{message.detail}</small>
            </span>
          </button>
        ))}
      </PopoverCard>
      <Button variant="quiet" className="xm-messages-all" onClick={onShowAll}>查看全部消息</Button>
    </>
  )
}
