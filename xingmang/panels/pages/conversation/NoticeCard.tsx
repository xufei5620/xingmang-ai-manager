import { Button } from '../../ui/controls'
import { classNames } from '../../ui/class-names'
import { Icon, type IconName } from '../../ui/Icon'

export interface NoticeCardAction {
  label: string
  primary: boolean
  onSelect(): void
}

interface NoticeCardProps {
  /** 出了错用红色，客户要做点什么用黄色，办好了用绿色，正在办用浅灰。 */
  tone: 'danger' | 'warning' | 'success' | 'busy'
  icon: IconName
  title: string
  detail?: string
  progressPercent?: number
  actions: ReadonlyArray<NoticeCardAction>
}

export function NoticeCard({ tone, icon, title, detail, progressPercent, actions }: NoticeCardProps) {
  const buttons = actions.map(({ label, primary, onSelect }) => <Button key={label} variant={primary ? 'primary' : 'plain'} onClick={onSelect}>{label}</Button>)
  return (
    <div className={classNames('conversation-notice', tone)} role="status">
      <div className={classNames('conversation-notice-title', detail && 'with-detail')}>
        <Icon name={icon} size={tone === 'busy' ? 20 : 21} className={classNames(tone === 'busy' && 'conversation-spin')} />
        <div className="xm-spacer"><b>{title}</b>{detail && <span>{detail}</span>}</div>
        {progressPercent !== undefined && <span className="xm-number faint">{progressPercent}%</span>}
        {!detail && buttons}
      </div>
      {progressPercent !== undefined && <div className="conversation-notice-track" role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}><i style={{ width: `${progressPercent}%` }} /></div>}
      {detail && buttons.length > 0 && <div className="conversation-notice-actions">{buttons}</div>}
    </div>
  )
}
