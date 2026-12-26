import type { MailAppState } from '../../../core/mail-contract'
import { ColumnEntry, ColumnHeading } from '../../app/AppLayout'
import { StatusMark } from '../../ui/marks'
import { describeDay, listReportDays, localDate, mailProviderIds, mailProviderNames, nameDay } from './mail-view'
import { MailLogo } from './MailLogo'
import type { MailView } from './types'

interface MailColumnProps {
  state: MailAppState
  view: MailView
  now: Date
  onView(view: MailView): void
}

function SetupColumn({ state, view, onView }: MailColumnProps) {
  if (view.screen !== 'setup') return null
  if (view.step === 'credential') {
    return (
      <div className="mail-column-setup">
        <ColumnHeading>我的邮箱</ColumnHeading>
        {mailProviderIds.map((id) => (
          <ColumnEntry key={id} media={<MailLogo providerId={id} size={18} />} label={mailProviderNames[id]} selected={id === view.providerId} onOpen={() => id !== view.providerId && onView({ screen: 'setup', step: 'credential', providerId: id, from: view.from })} />
        ))}
      </div>
    )
  }
  if (state.mailboxes.length === 0) return null
  return (
    <div className="mail-column-setup">
      <ColumnHeading>我的邮箱</ColumnHeading>
      {state.mailboxes.map(({ mailboxId, providerId }) => <div key={mailboxId} className="mail-column-box"><MailLogo providerId={providerId} size={18} /><span>{mailProviderNames[providerId]}</span></div>)}
    </div>
  )
}

/** 应用自己的左栏：每天的汇报、连着的邮箱、设置都摆出来，不用去菜单里找。 */
export function MailColumn(props: MailColumnProps) {
  const { state, view, now, onView } = props
  if (!state.enabled) return <SetupColumn {...props} />
  const today = localDate(now)
  const days = listReportDays(state.reports)
  const shownId = view.screen === 'report' ? view.reportId ?? days[0]?.reportId : undefined
  return (
    <>
      {days.length > 0 && <ColumnHeading>每日汇报</ColumnHeading>}
      {days.map(({ reportId, date, status, pendingReplyCount }) => (
        <ColumnEntry
          key={reportId}
          media={<i className="mail-day">{describeDay(date).day}</i>}
          label={nameDay(date, today)}
          selected={reportId === shownId}
          trailing={status === 'running' ? <StatusMark status="running" label="分析中" />
            : status !== 'ready' ? <StatusMark status="failed" label="未完成" />
              : date === today && reportId !== shownId && pendingReplyCount > 0 ? <StatusMark status="waiting" label={`${pendingReplyCount} 封待回复`} /> : undefined}
          onOpen={() => onView({ screen: 'report', reportId, mailId: null })}
        />
      ))}
      <ColumnHeading>我的邮箱</ColumnHeading>
      {state.mailboxes.map(({ mailboxId, providerId, maskedAddress, health }) => (
        <ColumnEntry
          key={mailboxId}
          media={<MailLogo providerId={providerId} size={18} />}
          label={mailProviderNames[providerId]}
          title={maskedAddress}
          trailing={health !== 'ok' && <em className="mail-column-failed">连接失败</em>}
          onOpen={() => onView(health === 'credential-invalid' ? { screen: 'setup', step: 'credential', providerId, mailboxId, from: 'report' } : { screen: 'settings' })}
        />
      ))}
      <ColumnEntry className="mail-column-foot" icon="sliders-horizontal" label="汇报设置" selected={view.screen === 'settings'} onOpen={() => onView({ screen: 'settings' })} />
    </>
  )
}
