import { useState } from 'react'
import type { InvoiceOrder, InvoiceOverview, InvoiceRequest, InvoiceType } from '../../../../core/invoice-contract'
import { classNames } from '../../../ui/class-names'
import { Button } from '../../../ui/controls'
import { Icon, type IconName } from '../../../ui/Icon'
import { BillingTabs } from '../orders/OrdersPage'
import { describeRecentDay, toLocalDay, toLocalTime, type Day } from '../records/calendar'
import { formatFen } from '../records/money'
import { CopyableText, EmptyRecords, Facts, ReadNotice, RecordRow, RecordTableHead, RecordsFailed, RecordsSkeleton, StateLabel, type RecordsFailure } from '../records/RecordParts'
import { SettingsPage } from '../../../app/SettingsDialog'
import { SettingsHeading, SettingsRow } from '../records/SettingsRows'
import { findProfile } from './invoice-draft'
import { hasIssuedNumber, invoiceStatuses, invoiceTypeLabels, listAvailableOrders, sumOrders, summarizeAvailableOrders } from './invoice-view'
import { InvoiceTypeChoice } from './InvoiceTypeChoice'
import '../records/records.css'
import './invoices.css'

export type InvoicesData =
  | { status: 'loading' }
  | RecordsFailure
  | { status: 'ready'; overview: InvoiceOverview; requests: ReadonlyArray<InvoiceRequest>; hasMore: boolean }

export interface InvoicesPageProps {
  data: InvoicesData
  today: Day
  expandedId: string | null
  /** 正在撤回、下载、发送的那一张，按钮先不让再点。 */
  busyRequestId: string | null
  loadingMore: boolean
  moreFailure?: string
  onExpand(id: string | null): void
  onShowOrders(): void
  onCreate(): void
  onManageProfiles(): void
  onChangeType(type: InvoiceType): void
  onChangeEmail(): void
  onDownload(request: InvoiceRequest): void
  onSendToEmail(request: InvoiceRequest): void
  onWithdraw(request: InvoiceRequest): void
  onResubmit(request: InvoiceRequest): void
  onReissue(request: InvoiceRequest): void
  onRepeat(request: InvoiceRequest): void
  onCopy(text: string): void
  onLoadMore(): void
  onRetry(): void
}

type RowActions = Pick<InvoicesPageProps, 'onDownload' | 'onSendToEmail' | 'onWithdraw' | 'onResubmit' | 'onReissue' | 'onRepeat'>

function InvoiceActions({ request, overview, busy, onDownload, onSendToEmail, onWithdraw, onResubmit, onReissue, onRepeat }: RowActions & { request: InvoiceRequest; overview: InvoiceOverview; busy: boolean }) {
  const { supportsReissue, supportsSendToEmail } = overview.capabilities
  const button = (label: string, act: (request: InvoiceRequest) => void, variant?: 'primary' | 'quiet', icon?: IconName) => (
    <Button variant={variant} disabled={busy} onClick={() => act(request)}>{icon && <Icon name={icon} size={16} />}{label}</Button>
  )
  switch (request.status) {
    case 'issued':
    case 'credit-noted':
      return (
        <>
          {request.hasDocument && button('下载 PDF', onDownload, 'primary', 'download')}
          {request.hasDocument && supportsSendToEmail && button('发送到邮箱', onSendToEmail, undefined, 'mail')}
          {request.status === 'issued' && supportsReissue && (request.reissueRequested ? <span className="invoice-reissued">已申请重开</span> : button('申请重开', onReissue, 'quiet'))}
        </>
      )
    case 'pending-review':
    case 'approved':
      return button('撤回申请', onWithdraw)
    case 'needs-changes':
      return button('修改并重新提交', onResubmit, 'primary')
    case 'rejected':
    case 'withdrawn':
    case 'voided':
      return button('重新申请', onRepeat, 'primary')
    case 'unknown':
      return null
  }
}

interface InvoiceRowProps extends RowActions {
  request: InvoiceRequest
  overview: InvoiceOverview
  showsType: boolean
  today: Day
  expanded: boolean
  busy: boolean
  onToggle(): void
  onCopy(text: string): void
}

function InvoiceRow({ request, overview, showsType, today, expanded, busy, onToggle, onCopy, ...actions }: InvoiceRowProps) {
  const { tone, label } = invoiceStatuses[request.status]
  return (
    <RecordRow
      expanded={expanded}
      onToggle={onToggle}
      summary={(
        <>
          <span className="faint">{describeRecentDay(toLocalDay(request.createdAt), today)}</span>
          <span className="title">{request.title}</span>
          {showsType && <span>{request.type ? invoiceTypeLabels[request.type] : '—'}</span>}
          <b>{formatFen(request.amountMinor)}</b>
          <StateLabel tone={tone} label={label} />
        </>
      )}
      details={(
        <>
          {request.reason && <div className="invoice-reason"><Icon name="triangle-alert" size={17} /><span>{request.reason}</span></div>}
          <Facts
            items={[
              ['订单', `${request.orderRefs.length} 笔`],
              ['税号', request.taxId],
              ['发票号码', hasIssuedNumber(request) && request.invoiceNumber ? <CopyableText text={request.invoiceNumber} onCopy={onCopy} /> : null],
              ['接收邮箱', request.email],
            ]}
          />
          <div className="rec-actions"><InvoiceActions request={request} overview={overview} busy={busy} {...actions} /></div>
        </>
      )}
    />
  )
}

function SupportCredits({ label, adjustments }: { label: string; adjustments: ReadonlyArray<InvoiceOrder> }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="invoice-credits">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {label}
        <span>{expanded ? '收起明细' : '查看明细'}<Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={16} /></span>
      </button>
      {expanded && (
        <>
          <p>客服入账不计入「订单」页的已支付笔数。</p>
          <ul aria-label="客服入账明细">
            {adjustments.map(({ orderRef, occurredAt, amountMinor }) => (
              <li key={orderRef}>
                <time dateTime={occurredAt}>{toLocalDay(occurredAt)} {toLocalTime(occurredAt, true)}</time>
                <b>{formatFen(amountMinor)}</b>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

export function InvoicesPage({ data, today, expandedId, busyRequestId, loadingMore, moreFailure, onExpand, onShowOrders, onCreate, onManageProfiles, onChangeType, onChangeEmail, onLoadMore, onRetry, ...rowActions }: InvoicesPageProps) {
  const trailing = <BillingTabs current="invoices" onChange={onShowOrders} />
  if (data.status === 'loading') return <SettingsPage section="orders" actions={trailing}><RecordsSkeleton rows={8} /></SettingsPage>
  if (data.status === 'failed') return <SettingsPage section="orders" actions={trailing}><RecordsFailed message={data.message} onRetry={onRetry} /></SettingsPage>

  const { overview, requests, hasMore } = data
  const { capabilities, defaults, minimumMinor, profiles } = overview
  const available = listAvailableOrders(overview.orders)
  const total = sumOrders(available)
  const enough = available.length > 0 && total >= minimumMinor
  const { label, adjustments } = summarizeAvailableOrders(available, enough)
  const profile = findProfile(profiles, defaults.profileId)
  const offersTypes = capabilities.types.length > 1
  /** 以后服务端只留一种，以前开过的另一种也要认得出来。 */
  const showsType = offersTypes || requests.some(({ type }) => type !== 'ordinary')
  return (
    <SettingsPage section="orders" actions={trailing}>
      <div className="rec-card">
        <div className="invoice-available">
          <span className="invoice-mark large"><Icon name="receipt" size={23} /></span>
          <div><small>可开票金额</small><b>{formatFen(total)}</b></div>
          {!enough && <span>{available.length > 0 ? `还差 ${formatFen(minimumMinor - total)} 可开票` : '暂无可开票订单'}</span>}
          {enough && adjustments.length === 0 && <span>{label}</span>}
          <Button variant="primary" disabled={!enough} onClick={onCreate}>开发票</Button>
        </div>
        {adjustments.length > 0 && <SupportCredits label={label} adjustments={adjustments} />}
      </div>
      <SettingsHeading>开票设置</SettingsHeading>
      <div className="rec-card">
        <SettingsRow title="发票抬头"><span className="invoice-setting">{profile?.title ?? '未设置'}</span><Button onClick={onManageProfiles}>管理</Button></SettingsRow>
        {offersTypes && <SettingsRow title="发票类型"><InvoiceTypeChoice types={capabilities.types} value={defaults.type} businessProfile={profile?.kind === 'business'} onChange={onChangeType} /></SettingsRow>}
        <SettingsRow title="接收邮箱"><span className="invoice-setting">{defaults.email ?? '未设置'}</span><Button onClick={onChangeEmail}>更改</Button></SettingsRow>
      </div>
      <SettingsHeading>开票记录</SettingsHeading>
      {requests.length === 0
        ? <EmptyRecords title="暂无开票记录" short />
        : (
            <div className={classNames('rec-card rec-table invoice-table', !showsType && 'untyped')}>
              <RecordTableHead columns={['时间', '发票抬头', ...(showsType ? ['类型'] : []), '金额', '状态']} />
              <div>
                {requests.map((request) => (
                  <InvoiceRow
                    key={request.id}
                    request={request}
                    overview={overview}
                    showsType={showsType}
                    today={today}
                    expanded={expandedId === request.id}
                    busy={busyRequestId === request.id}
                    onToggle={() => onExpand(expandedId === request.id ? null : request.id)}
                    {...rowActions}
                  />
                ))}
              </div>
            </div>
          )}
      {moreFailure ? <ReadNotice message={moreFailure} onRetry={onLoadMore} />
        : hasMore && <Button className="invoice-more" disabled={loadingMore} onClick={onLoadMore}>{loadingMore ? '正在加载' : '更早的记录'}</Button>}
    </SettingsPage>
  )
}
