import { useState, type ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { ProviderBadge, type ProviderLogoName } from '../../ui/ProviderLogo'

export interface BubbleAttachment {
  key: string
  icon: IconName
  name: string
}

interface UserBubbleProps {
  text: string
  attachments?: ReadonlyArray<BubbleAttachment>
  /** 气泡下面的一行，例如“未发送”。 */
  note?: ReactNode
}

/** 粘进来的长文字先收起，不然一句话就占满整个窗口。 */
function isLong(text: string): boolean {
  return text.length > 420 || text.split('\n').length > 8
}

export function UserBubble({ text, attachments = [], note }: UserBubbleProps) {
  const [expanded, setExpanded] = useState(false)
  const long = isLong(text)
  return (
    <div className="conversation-user">
      {attachments.length > 0 && (
        <div className="conversation-user-files">
          {attachments.map(({ key, icon, name }) => <span key={key} title={name}><Icon name={icon} size={15} /><span className="xm-nowrap">{name}</span></span>)}
        </div>
      )}
      {text && (
        <div className="conversation-user-message">
          <div className={classNames('conversation-user-text', long && !expanded && 'collapsed')}>{text}</div>
          {long && <Button variant="quiet" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开'}<Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={14} /></Button>}
        </div>
      )}
      {note}
    </div>
  )
}

export function AssistantRow({ logo, children }: { logo: ProviderLogoName; children: ReactNode }) {
  return (
    <div className="conversation-assistant">
      <ProviderBadge name={logo} />
      <div className="conversation-reply">{children}</div>
    </div>
  )
}
