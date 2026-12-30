import type { ReactNode } from 'react'
import emptyBird from '../../../assets/illustrations/empty-bird.png'
import { classNames } from '../../../ui/class-names'
import { Button, IconButton } from '../../../ui/controls'
import { Icon, type IconName } from '../../../ui/Icon'

export function SearchBox({ placeholder, value, onChange }: { placeholder: string; value: string; onChange(value: string): void }) {
  return (
    <label className="rec-search">
      <Icon name="search" size={16} />
      <input placeholder={placeholder} aria-label={placeholder} value={value} autoComplete="off" spellCheck={false} onChange={(event) => onChange(event.target.value)} />
      {value !== '' && <IconButton icon="x" iconSize={14} label="清空" onClick={() => onChange('')} />}
    </label>
  )
}

export function ExportButton({ disabled, exporting, onExport }: { disabled: boolean; exporting?: boolean; onExport(): void }) {
  return <IconButton icon={exporting ? 'loader-circle' : 'download'} label={exporting ? '正在导出' : '导出'} className="rec-export" aria-busy={exporting || undefined} disabled={disabled || exporting} onClick={onExport} />
}

export function EmptyRecords({ title, short, failed, children }: { title: string; short?: boolean; failed?: boolean; children?: ReactNode }) {
  return (
    <div className={classNames('rec-card rec-empty', short && 'short')} data-records-failed={failed}>
      <img src={emptyBird} height={132} alt="" />
      <b>{title}</b>
      {children}
    </div>
  )
}

/** 按钮点下去以后的样子。 */
export function Working({ label }: { label: string }) {
  return <><Icon name="loader-circle" size={16} className="rec-working" />{label}</>
}

export interface RecordsFailure {
  status: 'failed'
  message?: string
}

export function RecordsFailed({ message, onRetry }: { message?: string; onRetry(): void }) {
  return <EmptyRecords failed title={message?.trim() || '暂时读不到，请稍后重试。'}><Button onClick={onRetry}><Icon name="refresh-cw" size={16} />重新读取</Button></EmptyRecords>
}

/** 只缺部分数据时保留页面和已选内容。 */
export function ReadNotice({ message, onRetry }: { message?: string; onRetry(): void }) {
  if (!message) return null
  return <div role="alert" className="settings-failure"><span>{message}</span><Button small onClick={onRetry}><Icon name="refresh-cw" size={16} />重新读取</Button></div>
}

const skeletonWidths = [150, 110, 180, 130]

export function RecordsSkeleton({ rows }: { rows: number }) {
  return (
    <div className="rec-card rec-skeleton" role="status" aria-busy="true" aria-label="加载中">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index}>
          <i style={{ width: 52 }} /><i style={{ width: skeletonWidths[index % 4] }} />
          <span className="xm-spacer" />
          <i style={{ width: 92 }} /><i style={{ width: 64 }} />
        </div>
      ))}
    </div>
  )
}

/** 一行记录。summary 里每一格都要对得上表头的列；details 只在展开时画。 */
export function RecordRow({ expanded, opensElsewhere, action, summary, details, onToggle }: {
  expanded: boolean
  /** 点了去另一页看，不在原地展开。 */
  opensElsewhere?: boolean
  action?: ReactNode
  summary: ReactNode
  details?: ReactNode
  onToggle(): void
}) {
  return (
    <div className={classNames('rec-row', expanded && 'open')}>
      <button type="button" className="rec-line" aria-expanded={opensElsewhere ? undefined : expanded} onClick={onToggle}>
        {summary}
        <Icon name="chevron-right" size={15} />
      </button>
      {action}
      {expanded && <div className="rec-details">{details}</div>}
    </div>
  )
}

export function RecordTableHead({ columns }: { columns: ReadonlyArray<string> }) {
  return <div className="rec-head">{columns.map((column) => <span key={column}>{column}</span>)}<span /></div>
}

/** 没有的那一项传 null，整格不画。 */
export function Facts({ items }: { items: ReadonlyArray<readonly [label: string, value: ReactNode]> }) {
  return (
    <div className="rec-facts">
      {items.filter(([, value]) => value !== null && value !== '').map(([label, value]) => <div key={label}><span>{label}</span><b>{value}</b></div>)}
    </div>
  )
}

export function CopyableText({ text, onCopy }: { text: string; onCopy(text: string): void }) {
  return (
    <button type="button" className="rec-copy" title="复制" aria-label={`复制 ${text}`} onClick={() => onCopy(text)}>
      <span className="xm-nowrap">{text}</span>
      <Icon name="copy" size={14} />
    </button>
  )
}

export type StateTone = 'success' | 'attention' | 'danger' | 'waiting' | 'passed' | 'off'

const stateIcons: Readonly<Record<StateTone, IconName>> = {
  success: 'circle-check',
  attention: 'hand',
  danger: 'triangle-alert',
  waiting: 'clock-3',
  passed: 'check',
  off: 'circle-minus',
}

export function StateLabel({ tone, label }: { tone: StateTone; label: string }) {
  return <span className={classNames('rec-state', tone)}><Icon name={stateIcons[tone]} size={16} />{label}</span>
}

export function SectionTitle({ title, onShowAll }: { title: string; onShowAll?(): void }) {
  return (
    <div className="rec-section">
      <b>{title}</b>
      <span className="xm-spacer" />
      {onShowAll && <Button variant="quiet" aria-label={`全部${title}`} onClick={onShowAll}>全部<Icon name="chevron-right" size={16} /></Button>}
    </div>
  )
}
