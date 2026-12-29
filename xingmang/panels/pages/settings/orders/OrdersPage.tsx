import { Button, Segmented } from '../../../ui/controls'
import type { Day } from '../records/calendar'
import { DayRangeChip } from '../records/DayRangeMenu'
import { ChoiceMenu, FilterChip } from '../records/FilterMenu'
import { formatMoney } from '../records/money'
import { Pager } from '../records/Pager'
import { EmptyRecords, ExportButton, RecordTableHead, RecordsFailed, RecordsSkeleton, SearchBox } from '../records/RecordParts'
import { SettingsPage } from '../../../app/SettingsDialog'
import { SettingsCard, SettingsRow } from '../SettingsLayout'
import { OrderRow } from './OrderRow'
import { defaultOrdersFilter, isOrdersFiltered, orderKindLabels, orderStatuses, type OrderKind, type OrderRecord, type OrderStatus, type OrdersFilter, type OrdersSummary } from './orders-view'

export type OrdersData =
  | { status: 'loading' }
  | { status: 'failed'; message?: string }
  /** recentOnly：订单太多没读完，只有最近这么多笔。total 和 summary 算的是符合筛选条件的全部，orders 只是这一页。 */
  | { status: 'ready'; orders: ReadonlyArray<OrderRecord>; total: number; summary: OrdersSummary; hasAny: boolean; recentOnly?: number }

export function BillingTabs({ current, onChange }: { current: 'orders' | 'invoices'; onChange(tab: 'orders' | 'invoices'): void }) {
  return <Segmented label="订单发票" options={[{ value: 'orders', label: '订单' }, { value: 'invoices', label: '发票' }]} value={current} onChange={onChange} />
}

export interface OrdersPageProps {
  data: OrdersData
  historyReview?: { busy: boolean; onConfirm(): void }
  filter: OrdersFilter
  /** 筛选里列哪几种，不给就全列。站点查不到的那种不要列出来。 */
  kinds?: ReadonlyArray<OrderKind>
  /** 只有一部分账号才会有的状态，有的才列进筛选。 */
  extraStatuses?: ReadonlyArray<OrderStatus>
  today: Day
  earliest: Day
  expandedId: string | null
  onExpand(id: string | null): void
  onFilterChange(filter: OrdersFilter): void
  onShowInvoices(): void
  onRecharge(): void
  onContinuePayment(order: OrderRecord): void
  onOpenInvoice(order: OrderRecord): void
  /** 没有可用的客服入口就不给。 */
  onContactSupport?(order: OrderRecord): void
  onCopy(text: string): void
  /** 还不能导出就不给，按钮不出。 */
  onExport?(): void
  onRetry(): void
}

const allKinds = Object.keys(orderKindLabels) as ReadonlyArray<OrderKind>
const commonStatuses: ReadonlyArray<OrderStatus> = ['paid', 'pending', 'unknown', 'expired', 'failed']

export function OrdersPage({ data, historyReview, filter, kinds = allKinds, extraStatuses = [], today, earliest, expandedId, onExpand, onFilterChange, onShowInvoices, onRecharge, onContinuePayment, onOpenInvoice, onContactSupport, onCopy, onExport, onRetry }: OrdersPageProps) {
  const ready = data.status === 'ready' ? data : null
  const filtered = isOrdersFiltered(filter)
  const refine = (change: Partial<OrdersFilter>) => onFilterChange({ ...filter, ...change, page: 1 })
  const clear = () => onFilterChange({ ...defaultOrdersFilter, pageSize: filter.pageSize })
  const trailing = <BillingTabs current="orders" onChange={onShowInvoices} />
  const review = ready && historyReview && (
    <div className="settings-page" style={{ marginBottom: 16 }}>
      <SettingsCard>
        <SettingsRow
          className="wraps"
          title={<span className="settings-warning" role="status">本机付款记录有损坏，原件已保留。</span>}
          description="如有已付款但未到账的订单，请先联系客服，避免重复付款。确认后不会自动付款。"
        >
          <Button disabled={historyReview.busy} onClick={historyReview.onConfirm}>{historyReview.busy ? '正在确认…' : '我已核对，恢复付款'}</Button>
        </SettingsRow>
      </SettingsCard>
    </div>
  )
  if (ready && !ready.hasAny) {
    return (
      <SettingsPage section="orders" actions={trailing}>
        {review}
        <EmptyRecords title="暂无订单">{!historyReview && <Button onClick={onRecharge}>充值</Button>}</EmptyRecords>
      </SettingsPage>
    )
  }
  return (
    <SettingsPage section="orders" actions={trailing}>
      {review}
      <div className="rec-filters">
        <DayRangeChip allowAll range={filter.range} today={today} earliest={earliest} onChange={(range) => refine({ range })} />
        <FilterChip
          name="类型"
          label={filter.kind ? orderKindLabels[filter.kind] : '全部类型'}
          active={filter.kind !== null}
          menuWidth={180}
          menu={(close) => <ChoiceMenu options={[{ value: null, label: '全部类型' }, ...kinds.map((value) => ({ value, label: orderKindLabels[value] }))]} value={filter.kind} onChoose={(kind) => { close(); refine({ kind }) }} />}
        />
        <FilterChip
          name="状态"
          label={filter.status ? orderStatuses[filter.status].label : '全部状态'}
          active={filter.status !== null}
          menuWidth={180}
          menu={(close) => <ChoiceMenu options={[{ value: null, label: '全部状态' }, ...[...commonStatuses, ...extraStatuses].map((value) => ({ value, label: orderStatuses[value].label }))]} value={filter.status} onChoose={(status) => { close(); refine({ status }) }} />}
        />
        <SearchBox placeholder="搜索订单号" value={filter.search} onChange={(search) => refine({ search })} />
        {onExport && <ExportButton disabled={!ready?.total} onExport={onExport} />}
      </div>
      <div className="rec-summary">
        <b>{ready && ready.summary.paidAmount !== null ? formatMoney(ready.summary.paidAmount, ready.summary.paidCurrency ?? 'CNY') : '—'}</b>
        <span>{ready && `已支付 ${ready.summary.paidCount} 笔，共 ${ready.total} 笔订单${ready.recentOnly ? `（仅统计最近 ${ready.recentOnly} 笔）` : ''}`}{filtered && <Button variant="quiet" onClick={clear}>清除筛选</Button>}</span>
      </div>
      {data.status === 'loading' && <RecordsSkeleton rows={8} />}
      {data.status === 'failed' && <RecordsFailed message={data.message} onRetry={onRetry} />}
      {ready?.total === 0 && <EmptyRecords title="没有符合条件的订单">{filtered && <Button onClick={clear}>清除筛选</Button>}</EmptyRecords>}
      {ready && ready.total > 0 && (
        <>
          <div className="rec-card rec-table order-table">
            <RecordTableHead columns={['时间', '类型', '支付方式', '金额', '状态']} />
            {ready.orders.map((order) => (
              <OrderRow
                key={order.id}
                order={order}
                today={today}
                expanded={expandedId === order.id}
                onToggle={() => onExpand(expandedId === order.id ? null : order.id)}
                onContinuePayment={onContinuePayment}
                onOpenInvoice={onOpenInvoice}
                onContactSupport={onContactSupport}
                onCopy={onCopy}
              />
            ))}
          </div>
          <Pager total={ready.total} page={filter.page} pageSize={filter.pageSize} onChange={(page, pageSize) => onFilterChange({ ...filter, page, pageSize })} />
        </>
      )}
    </SettingsPage>
  )
}
