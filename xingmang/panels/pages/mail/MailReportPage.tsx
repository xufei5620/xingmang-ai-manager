import { useRef, useState } from 'react'
import type { MailAiFamily, MailItem, MailReport } from '../../../core/mail-contract'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { PageHeader } from '../../app/PageHeader'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { isImeComposing } from '../../ui/ime'
import { ScrollArea } from '../../ui/ScrollArea'
import type { ToastMessage } from '../../ui/Toast'
import {
  avatarColor, avatarLetter, countUnanalyzed, credentialGuides, describeDay, describeDeadline, formatReceivedAt, groupMails, hasAnalyzedMail, localDate, mailboxName, reportHeadline, reportTitle,
} from './mail-view'
import { MailLogo, ModelLogo } from './MailLogo'
import { confirmMailMark, MailReader, MarkImportantButton } from './MailReader'
import type { ReplyWorkStore } from './reply-work'
import type { MailActions, MailData, MailView } from './types'

interface MailReportPageProps {
  data: MailData
  report: MailReport
  mailId: string | null
  actions: MailActions
  replyWork: ReplyWorkStore
  onView(view: MailView): void
  notify(message: ToastMessage): void
}

function MailEntry({ mail, today, showMailbox, selected, onOpen }: { mail: MailItem; today: string; showMailbox: boolean; selected: boolean; onOpen(): void }) {
  const deadline = describeDeadline(mail, today)
  const day = mail.bucket === 'due' && mail.deadline?.date ? describeDay(mail.deadline.date) : undefined
  return (
    <button type="button" className={classNames('mail-entry', mail.done && 'done')} aria-current={selected || undefined} onClick={onOpen}>
      {day ? <span className="mail-date"><b>{day.day}</b><i>{day.weekday}</i></span>
        : <span className="mail-avatar" style={{ background: avatarColor(mail.senderName) }}>{mail.done ? <Icon name="check" size={19} /> : avatarLetter(mail.senderName)}</span>}
      <span className="mail-entry-text"><b>{mail.summary ?? mail.subject}</b><small>{mail.senderName}{showMailbox && <MailLogo providerId={mail.providerId} size={14} />}</small></span>
      {mail.done ? <em className="finished">已处理</em> : deadline && <em className={deadline.urgent && mail.bucket === 'reply' ? 'urgent' : undefined}>{deadline.text}</em>}
    </button>
  )
}

const filteredLabels = [['verification', '验证码与登录提醒'], ['bank', '银行与支付'], ['medical', '医疗与体检'], ['payroll', '工资、税务与社保'], ['custom', '指定的发件人和关键词']] as const

function OtherMails({ report, others, marking, markFailure, onOpen, onImportant, onFilters }: Pick<MailData, 'marking' | 'markFailure'> & { report: MailReport; others: ReadonlyArray<MailItem>; onOpen(mailId: string): void; onImportant(mail: MailItem): void; onFilters(): void }) {
  const [open, setOpen] = useState(false)
  const count = countUnanalyzed(report.filtered)
  const failed = markFailure && others.find((mail) => mail.mailId === markFailure.mailId)
  return (
    <section className="mail-card mail-panel mail-others" aria-label="其他邮件">
      <h2>其他邮件</h2>
      {failed && <div className="mail-notice failed" role="alert"><span>{failed.senderName}：{markFailure.message}</span></div>}
      <div className="mail-others-list">
        <ScrollArea>
          <div>
            {others.map((mail) => (
              <div key={mail.mailId}>
                <button type="button" onClick={() => onOpen(mail.mailId)}><span>{mail.senderName}</span><span className={mail.suspicious ? 'suspicious' : undefined}>{mail.subject}</span></button>
                {mail.suspicious ? <em>疑似诈骗</em> : mail.needsLook && !mail.done ? <em className="unclear">请查看原文</em>
                  : <MarkImportantButton inList mail={mail} marking={marking?.has(mail.mailId) ?? false} onImportant={() => onImportant(mail)} />}
              </div>
            ))}
            {others.length === 0 && <p>没有其他邮件</p>}
          </div>
        </ScrollArea>
      </div>
      {count > 0 && (
        <div className="mail-unanalyzed">
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="lock" size={17} /><b>{count} 封未分析</b><Icon name={open ? 'chevron-up' : 'chevron-down'} size={16} /></button>
          {open && (
            <div>
              {filteredLabels.map(([key, label]) => report.filtered[key] > 0 && <div key={key}><span>{label}</span><span>{report.filtered[key]} 封</span></div>)}
              <Button variant="quiet" onClick={onFilters}>管理隐私过滤</Button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

const stoppedCopy: Partial<Record<MailReport['status'], { title: (model: string) => string; text: string }>> = {
  'model-busy': { title: (model) => `${model} 服务繁忙`, text: '邮件已收取，请更换模型或稍后重试。' },
  'model-unavailable': { title: (model) => `${model} 暂时无法使用`, text: '邮件已收取，请更换模型。' },
  'subscription-limit': { title: () => '订阅额度暂不可用', text: '邮件已收取，请检查订阅或调整扣费顺序。' },
  'insufficient-balance': { title: () => '余额不足', text: '邮件已收取，充值后可继续分析。' },
  'result-unknown': { title: () => '未收到分析结果', text: '邮件已收取，请重新分析。' },
  'analysis-failed': { title: () => '分析未完成', text: '邮件已收取，请重新分析。' },
}

const chargedNote = '上次分析可能已扣费，重新分析会再次扣费。'

function StoppedNotice({ data, report, actions }: { data: MailData; report: MailReport; actions: MailActions }) {
  const [picking, setPicking] = useState(false)
  const [asking, setAsking] = useState<MailAiFamily>()
  const copy = stoppedCopy[report.status]
  if (!copy) return null
  const { reportId, aiFamily, rerun } = report
  const nameOf = (wanted: MailAiFamily | null | undefined) => data.state.aiOptions.find(({ family }) => family === wanted)?.displayName ?? '所选模型'
  const others = data.state.aiOptions.filter(({ family, available }) => available && family !== aiFamily)
  const charged = report.status === 'result-unknown' || (rerun.kind !== 'none' && rerun.mayHaveCharged)
  function send(family: MailAiFamily) {
    setAsking(undefined)
    setPicking(false)
    actions.rerun(reportId, family)
  }
  return (
    <div className="mail-notice failed" role="status">
      <div><Icon name={report.status === 'insufficient-balance' ? 'wallet' : 'hourglass'} size={21} /><div><b>{copy.title(nameOf(aiFamily))}</b><span>{charged ? chargedNote : copy.text}</span></div></div>
      {picking ? (
        <div className="mail-model-list">
          {others.map(({ family, displayName }) => <button key={family} type="button" onClick={() => setAsking(family)}><span className="xm-provider-badge"><ModelLogo family={family} size={20} /></span><b>{displayName}</b></button>)}
        </div>
      ) : (
        <div className="mail-notice-buttons">
          {report.status === 'insufficient-balance' && <Button variant="primary" onClick={actions.recharge}>去充值</Button>}
          {rerun.kind === 'any-model' && others.length > 0 && <Button variant="primary" onClick={() => setPicking(true)}>更换模型</Button>}
          {rerun.kind !== 'none' && aiFamily && report.status !== 'model-unavailable' && <Button onClick={() => send(aiFamily)}>{report.status === 'model-busy' && !charged ? '重试' : '重新分析'}</Button>}
        </div>
      )}
      {asking && (
        <Dialog label={`更换为 ${nameOf(asking)}`} width={420} className="mail-confirm" onClose={() => setAsking(undefined)}>
          <h2>更换为 {nameOf(asking)}？</h2>
          <p>这批邮件的标题和正文将经星芒服务器发送给 {nameOf(asking)} 分析。{charged && chargedNote}</p>
          <div><Button data-autofocus onClick={() => setAsking(undefined)}>取消</Button><Button variant="primary" onClick={() => send(asking)}>发送并分析</Button></div>
        </Dialog>
      )}
    </div>
  )
}

function reportBanner(report: MailReport, hasPending: boolean, today: string) {
  const { status, receivedCount, skippedCount, undatedCount = 0 } = report
  if (status === 'running' || skippedCount === 0) return { headline: reportHeadline(report) }

  const allSkipped = status === 'ready' && receivedCount === 0
  const headline = allSkipped ? `${skippedCount} 封邮件未处理`
    : status === 'ready' && !hasPending ? `已收取 ${receivedCount} 封新邮件` : reportHeadline(report)
  const prefix = receivedCount > 0 ? '另有 ' : ''
  let note = allSkipped ? '' : `${prefix}${skippedCount} 封未处理。`
  if (undatedCount === skippedCount) {
    note = allSkipped ? '无法确认收件日期。' : `${prefix}${undatedCount} 封无法确认收件日期，暂未处理。`
  } else if (undatedCount > 0) {
    note += `其中 ${undatedCount} 封无法确认收件日期。`
  }
  // 历史汇报保留生成时的数量，后续的汇报可能已经补收。
  if (report.date < today) return allSkipped ? { headline: `当时有 ${headline}`, note } : { headline, note: `当时${note}` }
  return { headline, note: `${note}可点“立即更新”重试。` }
}

export function MailReportPage({ data, report, mailId, actions, replyWork, onView, notify }: MailReportPageProps) {
  const { state, now, body, bodyFailure } = data
  const today = localDate(now)
  const day = describeDay(report.date)
  const running = report.status === 'running'
  const stopped = report.status !== 'ready' && !running
  const hidden = running || (stopped && !hasAnalyzedMail(report))
  const { reply, due, other } = groupMails(report.items)
  const hasPending = report.items.some(({ done, bucket, needsLook, suspicious }) => !done && (bucket !== 'other' || needsLook || suspicious))
  const nothingLeft = reply.length + due.length === 0 && !hasPending
  const { headline, note } = reportBanner(report, hasPending, today)
  const page = useRef<HTMLDivElement>(null)
  const failed = state.mailboxes.filter(({ mailboxId }) => report.failedMailboxIds.includes(mailboxId))
  const recovered = failed.length > 0 && failed.every(({ health }) => health === 'ok')
  const recoveryText = report.date < today ? '当时未能收取邮件'
    : state.runningReportId !== null ? '正在补收邮件' : '可点“立即更新”补收邮件'
  const waitingText = running ? '正在分析邮件'
    : report.status !== 'mailbox-failed' ? '分析完成后可查看原文'
      : recovered ? recoveryText : '重新连接后可查看邮件'
  const mail = hidden ? undefined : report.items.find((item) => item.mailId === mailId)
  const selectedMailbox = state.mailboxes.find(({ mailboxId }) => mailboxId === mail?.mailboxId)
  const open = (id: string | null) => onView({ screen: 'report', reportId: report.reportId, mailId: id })
  function markImportant(chosen: MailItem, close?: () => void) {
    const mailRef = { reportId: report.reportId, mailId: chosen.mailId }
    void confirmMailMark((important) => actions.setImportant(mailRef, important), `已将“${chosen.senderName}”设为重要发件人`, notify, close)
  }
  function closeMail() {
    open(null)
    // 关掉以后焦点留在这一页，不掉到窗口最外面。
    page.current?.focus({ preventScroll: true })
  }
  const list = (mails: ReadonlyArray<MailItem>) => (
    <div className="mail-list">
      {mails.map((item) => <MailEntry key={item.mailId} mail={item} today={today} showMailbox={state.mailboxes.length > 1} selected={item.mailId === mail?.mailId} onOpen={() => open(item.mailId === mail?.mailId ? null : item.mailId)} />)}
    </div>
  )

  return (
    <>
      <PageHeader title={reportTitle(report.date, today)}>
        <Button disabled={state.runningReportId !== null} onClick={actions.runNow}>{state.runningReportId !== null ? <><Icon name="loader-circle" size={17} className="mail-spin" />分析中</> : <><Icon name="refresh-cw" size={16} />立即更新</>}</Button>
      </PageHeader>
      <div ref={page} tabIndex={-1} className={classNames('mail-report', mail && 'reading')} onKeyDown={(event) => {
        if (event.key !== 'Escape' || !mail || isImeComposing(event.nativeEvent)) return
        event.stopPropagation()
        closeMail()
      }}>
        <div className="mail-main">
          <ScrollArea>
            <div className="mail-main-body">
              <div className="mail-banner">
                <div><b>{day.monthDay}</b><span>{day.weekday}</span>{report.lateGeneratedAt && <em><Icon name="power" size={14} />{formatReceivedAt(report.lateGeneratedAt, now).split(' ').at(-1)} 补充生成</em>}</div>
                <h1 aria-live="polite">{headline}</h1>
                {note && <p>{note}</p>}
              </div>
              {state.historyNotice && <div className="mail-notice" role="status"><span>{state.historyNotice}</span></div>}
              {failed.map(({ mailboxId, providerId, health, maskedAddress }) => health === 'ok' ? (
                <div key={mailboxId} className="mail-notice" role="status">
                  <div><Icon name="check" size={21} /><div><b>{mailboxName(providerId, maskedAddress)}已重新连接</b><span>{recoveryText}。</span></div></div>
                </div>
              ) : (
                <div key={mailboxId} className="mail-notice" role="status">
                  <div>
                    <Icon name="unplug" size={21} />
                    <div><b>{mailboxName(providerId, maskedAddress)}连接失败</b><span>{health === 'credential-invalid' ? `${credentialGuides[providerId].credentialName}已失效，请重新获取。` : '请检查网络后重试。'}</span></div>
                    {health === 'credential-invalid' ? <Button variant="primary" onClick={() => onView({ screen: 'setup', step: 'credential', providerId, mailboxId, from: 'report' })}>重新连接</Button> : <Button disabled={state.runningReportId !== null} onClick={actions.runNow}>重试</Button>}
                  </div>
                </div>
              ))}
              <StoppedNotice key={report.status} data={data} report={report} actions={actions} />
              {running && <div className="mail-skeleton" aria-hidden="true"><i /><i /><i /><i /><i /></div>}
              {!hidden && (
                <>
                  {reply.length > 0 && <><h2>待回复</h2>{list(reply)}</>}
                  {due.length > 0 && <><h2>即将到期</h2>{list(due)}</>}
                  {nothingLeft && !stopped && failed.length === 0 && <div className="mail-quiet"><img src={emptyBird} height={170} alt="" /></div>}
                </>
              )}
            </div>
          </ScrollArea>
        </div>
        <div className="mail-side">
          {hidden ? <div className="mail-card mail-panel mail-waiting"><Icon name="mail-open" size={30} /><span>{waitingText}</span></div>
            : mail ? <MailReader key={mail.mailId} mail={mail} mailboxLabel={mailboxName(mail.providerId, selectedMailbox?.maskedAddress ?? '')} reportId={report.reportId}
                body={body?.mailId === mail.mailId ? body : null} bodyFailure={bodyFailure} now={now} actions={actions} replyWork={replyWork} notify={notify} onClose={closeMail}
                marking={data.marking?.has(mail.mailId) ?? false} markFailure={data.markFailure?.mailId === mail.mailId ? data.markFailure.message : undefined} onImportant={() => markImportant(mail, closeMail)} />
              : <OtherMails report={report} others={other} marking={data.marking} markFailure={data.markFailure} onOpen={open} onImportant={markImportant} onFilters={() => onView({ screen: 'settings' })} />}
        </div>
      </div>
    </>
  )
}
