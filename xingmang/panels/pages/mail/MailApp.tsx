import { useState } from 'react'
import './mail.css'
import { AppLayout } from '../../app/AppLayout'
import type { BackTarget } from '../../ui/BackButton'
import { Button } from '../../ui/controls'
import type { ToastMessage } from '../../ui/Toast'
import { useLeaveGuard } from '../shared/unsaved-text'
import { showTime } from './mail-view'
import { MailColumn } from './MailColumn'
import { MailReportPage } from './MailReportPage'
import { MailSettings } from './MailSettings'
import { MailSetup } from './MailSetup'
import type { ReplyWorkStore } from './reply-work'
import type { MailActions, MailData, MailView } from './types'

interface MailAppProps {
  data: MailData
  view: MailView
  actions: MailActions
  replyWork: ReplyWorkStore
  back: BackTarget
  onView(view: MailView): void
  onRetryCleanup?(): void
  notify(message: ToastMessage): void
}

/** 还没点过“同意并开始”的，不管从哪里进来都停在设置的那几步；连好了邮箱的直接到最后一步。 */
export function settleMailView(view: MailView, state: MailData['state']): MailView {
  const first = state.mailboxes[0]
  if (first && state.enabled) return view.screen === 'setup' && view.from === 'setup' ? { screen: 'report', reportId: null, mailId: null } : view
  if (first) return { screen: 'setup', step: 'privacy', providerId: first.providerId, from: 'setup' }
  if (view.screen === 'setup') return view.step === 'privacy' ? { ...view, step: 'choose' } : view
  return { screen: 'setup', step: 'choose', providerId: 'qq', from: 'setup' }
}

/** 汇报还没显示出来的几种情形。正在读、没读到的时候都不给“立即更新”，免得客户白花一次钱。 */
function NoReport({ data, actions }: { data: MailData; actions: MailActions }) {
  const { state, reportFailure } = data
  if (reportFailure !== null) return <div className="mail-empty" role="alert"><p>{reportFailure}</p><Button onClick={actions.reloadReport}>重新读取</Button></div>
  if (state.reports.length > 0) return <div className="mail-empty" role="status"><p>正在读取汇报</p></div>
  return <div className="mail-empty"><p role="status">{state.historyNotice ?? `首份汇报将于 ${showTime(state.settings.dailyTime)} 生成`}</p><Button disabled={state.runningReportId !== null} onClick={actions.runNow}>立即更新</Button></div>
}

export function MailApp({ data, view: requested, actions, replyWork, back, onView, onRetryCleanup, notify }: MailAppProps) {
  const view = settleMailView(requested, data.state)
  const leave = useLeaveGuard()
  function switchView(next: MailView) {
    // 点击当前设置或已连接的邮箱，仍在同一张设置页，输入框不会消失。
    if (view.screen === 'settings' && next.screen === 'settings') return
    leave(() => onView(next))
  }
  // 立即更新会直接切到新汇报，重新分析会收起读信区，两种都绕过了 onView。
  const reportActions: MailActions = {
    ...actions,
    runNow: () => leave(actions.runNow),
    rerun: (reportId, family) => leave(() => actions.rerun(reportId, family)),
  }
  // 从设置里添加的，要回到设置才能换一家，所以记在这里，不记在那一页里。
  const [misplacedAddress, setMisplacedAddress] = useState('')
  // 断开最后一个邮箱会回到引导页，清理提示放在几屏共用的左栏。
  const column = (
    <>
      {data.state.cleanupNotice && (
        <div className="mail-notice">
          <span role="status">{data.state.cleanupNotice}</span>
          {onRetryCleanup && <div className="mail-notice-buttons"><Button small onClick={onRetryCleanup}>重试清理</Button></div>}
        </div>
      )}
      <MailColumn state={data.state} view={view} now={data.now} onView={switchView} />
    </>
  )
  return (
    <AppLayout appId="mail" back={back} column={!data.connectionCheck && column}>
      {view.screen === 'setup' ? <MailSetup data={data} view={view} actions={actions} onView={onView} onLeave={back.onBack} notify={notify} misplacedAddress={misplacedAddress} onMisplacedAddress={setMisplacedAddress} />
        : view.screen === 'settings' ? <MailSettings data={data} actions={actions} onView={switchView} notify={notify} />
          : data.report ? <MailReportPage key={data.report.reportId} data={data} report={data.report} mailId={view.mailId} actions={reportActions} replyWork={replyWork} onView={switchView} notify={notify} />
            : <NoReport data={data} actions={actions} />}
    </AppLayout>
  )
}
