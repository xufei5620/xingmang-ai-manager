import { useRef, type ReactNode } from 'react'
import type { SettingsSectionId } from '../../app/settings'
import { SettingsPage as SettingsPageFrame } from '../../app/SettingsDialog'
import { classNames } from '../../ui/class-names'
import { useKeepFocus } from './use-keep-focus'
import './settings.css'

interface SettingsPageProps {
  section: SettingsSectionId
  /** 标题右边的按钮或切换。 */
  actions?: ReactNode
  children: ReactNode
}

/** 设置里的一页。标题和外边距用公用的外框，这里多管一样：行里的按钮换掉以后，焦点不丢到弹窗外面。 */
export function SettingsPage({ section, actions, children }: SettingsPageProps) {
  const body = useRef<HTMLDivElement>(null)
  useKeepFocus(body)
  return <SettingsPageFrame section={section} actions={actions}><div ref={body} className="settings-page" tabIndex={-1}>{children}</div></SettingsPageFrame>
}

/** 一组设置上面的小标题。这一页最上面的那一个，上面不再留空。 */
export function SettingsHeading({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) {
  return <div className="settings-heading"><h2>{children}</h2>{trailing}</div>
}

export function SettingsCard({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={classNames('settings-card', className)}>{children}</div>
}

interface SettingsRowProps {
  title: ReactNode
  description?: ReactNode
  leading?: ReactNode
  className?: string
  children?: ReactNode
}

export function SettingsRow({ title, description, leading, className, children }: SettingsRowProps) {
  return (
    <div className={classNames('settings-row', className)}>
      {leading}
      <div className="settings-row-text">
        <span>{title}</span>
        {description !== undefined && description !== '' && <small>{description}</small>}
      </div>
      {children}
    </div>
  )
}
