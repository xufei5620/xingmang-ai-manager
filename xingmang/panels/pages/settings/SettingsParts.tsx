import type { ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Icon, type IconName } from '../../ui/Icon'

export function ProgressBar({ percent, label }: { percent: number; label: string }) {
  const value = Math.max(0, Math.min(100, Math.round(percent)))
  return <div className="settings-progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}><i style={{ width: `${value}%` }} /></div>
}

export function KeyCaps({ keys, large }: { keys: ReadonlyArray<string>; large?: boolean }) {
  return <span className={classNames('settings-keys', large && 'large')}>{keys.map((key) => <kbd key={key}>{key}</kbd>)}</span>
}

export function IconTile({ icon, dimmed }: { icon: IconName; dimmed?: boolean }) {
  return <span className={classNames('settings-icon', dimmed && 'dimmed')}><Icon name={icon} size={18} /></span>
}

interface CheckRowProps {
  icon: IconName
  label: string
  description?: string
  trailing?: ReactNode
  checked: boolean
  disabled?: boolean
  onChange(checked: boolean): void
}

export function CheckRow({ icon, label, description, trailing, checked, disabled, onChange }: CheckRowProps) {
  return (
    <button type="button" role="checkbox" aria-checked={checked} aria-label={label} disabled={disabled} className="settings-row settings-check-row" onClick={() => onChange(!checked)}>
      <i className="settings-tick">{checked && <Icon name="check" size={14} />}</i>
      <IconTile icon={icon} />
      <span className="settings-row-text"><span>{label}</span>{description && <small>{description}</small>}</span>
      {trailing !== undefined && <small className="settings-faint">{trailing}</small>}
    </button>
  )
}

export function CheckLine({ checked, onChange, children }: { checked: boolean; onChange(checked: boolean): void; children: ReactNode }) {
  return (
    <button type="button" role="checkbox" aria-checked={checked} className="settings-check-line" onClick={() => onChange(!checked)}>
      <i><Icon name="check" size={13} /></i>{children}
    </button>
  )
}

export function FinishedNote({ title, children, actions }: { title: string; children: ReactNode; actions: ReactNode }) {
  return (
    <div className="settings-finished" role="status">
      <span><Icon name="check" size={30} /></span>
      <b>{title}</b>
      <p>{children}</p>
      <div>{actions}</div>
    </div>
  )
}

/** 按了按钮没成功时的一行说明。不占地方，出现时才撑开。 */
export function FailureLine({ message }: { message?: string }) {
  return message ? <p className="settings-failure" role="alert"><Icon name="circle-alert" size={16} />{message}</p> : null
}
