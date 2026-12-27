import { useRef, useState } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Segmented, type SegmentedOption } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ScrollArea } from '../../ui/ScrollArea'
import { PageEmpty, PageStatus } from '../shared/PageStatus'
import { useHostActions } from '../shared/use-host-actions'
import { everyLog, filterLogs, sourceLabel, type LogFilter } from './log-filter'
import type { LogEntry, LogLevel, LogsPageProps } from './types'
import './logs.css'

const levels: Readonly<Record<LogLevel, { readonly label: string; readonly icon: IconName }>> = {
  error: { label: '错误', icon: 'circle-x' },
  warning: { label: '警告', icon: 'triangle-alert' },
  info: { label: '信息', icon: 'info' },
}

const levelOptions: ReadonlyArray<SegmentedOption<LogFilter['level']>> = [
  { value: 'all', label: '全部' },
  { value: 'error', label: '错误' },
  { value: 'warning', label: '警告' },
  { value: 'info', label: '信息' },
]

interface LogRowProps {
  readonly entry: LogEntry
  readonly source: string
  readonly open: boolean
  readonly copying: boolean
  onToggle(): void
  onCopy(): void
}

function LogRow({ entry, source, open, copying, onToggle, onCopy }: LogRowProps) {
  const level = levels[entry.level]
  const content = (
    <>
      <time>{entry.timeLabel}</time>
      <span className={classNames('logs-level', entry.level)} role="img" aria-label={level.label} title={level.label}><Icon name={level.icon} size={17} /></span>
      <span className="logs-source">{source}</span>
      <span className="logs-message xm-nowrap">{entry.message}</span>
    </>
  )
  if (entry.detail === undefined) return <li><div className="logs-line" title={entry.message}>{content}</div></li>
  return (
    <li>
      <button type="button" className="logs-line" title={entry.message} aria-expanded={open} onClick={onToggle}>
        {content}<Icon name="chevron-down" size={16} className="logs-chevron" />
      </button>
      {open && (
        <div className="logs-detail">
          <pre className="page-code">{entry.detail}</pre>
          <Button disabled={copying} aria-label="复制这条日志的细节" onClick={onCopy}><Icon name="copy" size={15} />复制</Button>
        </div>
      )}
    </li>
  )
}

export function LogsPage(props: LogsPageProps) {
  const { entries, sources, onNotify } = props
  const actions = useHostActions(props.sessionRevision)
  const [filter, setFilter] = useState(everyLog)
  const [openId, setOpenId] = useState<string | null>(null)
  const [choosingSource, setChoosingSource] = useState(false)
  const sourceButton = useRef<HTMLButtonElement>(null)
  const shown = entries.status === 'ready' ? filterLogs(entries.data, filter) : []
  const nothingRecorded = entries.status === 'ready' && entries.data.length === 0
  const exporting = actions.isBusy('export')

  function change(next: Partial<LogFilter>) {
    setFilter((current) => ({ ...current, ...next }))
    if (next.query === undefined) setOpenId(null)
  }

  function chooseSource(sourceId: string | null) {
    setChoosingSource(false)
    change({ sourceId })
  }

  async function openFolder(open: NonNullable<LogsPageProps['onOpenFolder']>) {
    const result = await actions.run('folder', open, '没能打开日志文件夹，请重试')
    if (result) onNotify({ text: result.ok ? '已打开日志文件夹' : result.message })
  }

  async function openExported(open: NonNullable<LogsPageProps['onOpenExported']>) {
    const result = await actions.run('open-exported', open, '没能打开导出的文件')
    if (result) onNotify({ text: result.ok ? '已打开导出的文件' : result.message })
  }

  async function exportShown(save: NonNullable<LogsPageProps['onExport']>) {
    const result = await actions.run('export', () => save(shown.map(({ id }) => id)), '导出失败，请重试')
    if (!result) return
    if (!result.ok) {
      onNotify({ text: result.message })
      return
    }
    const { onOpenExported } = props
    onNotify({
      text: `已导出 ${result.count} 条日志到“${result.folderLabel}”文件夹`,
      ...onOpenExported && { actionLabel: '打开', onAction: () => void openExported(onOpenExported) },
    })
  }

  async function copy(entry: LogEntry) {
    const text = `${entry.timeLabel} ${levels[entry.level].label} ${sourceLabel(sources, entry.sourceId)}\n${entry.message}\n${entry.detail ?? ''}`
    const result = await actions.run('copy', () => props.onCopy(text, entry.id), '复制失败，请重试')
    if (result) onNotify({ text: result.ok ? '已复制' : result.message })
  }

  function renderList() {
    if (entries.status !== 'ready') return <PageStatus loading="正在读取日志" failure={entries.status === 'failed' ? entries.message ?? '日志读取失败' : undefined} onRetry={props.onReload} />
    if (shown.length === 0) return <div className="logs-empty"><PageEmpty title={nothingRecorded ? '暂无日志' : '没有符合条件的日志'} imageHeight={130} /></div>
    return (
      <ul className="logs-list">
        {shown.map((entry) => (
          <LogRow
            key={entry.id}
            entry={entry}
            source={sourceLabel(sources, entry.sourceId)}
            open={entry.id === openId}
            copying={actions.isBusy('copy')}
            onToggle={() => setOpenId((current) => current === entry.id ? null : entry.id)}
            onCopy={() => void copy(entry)}
          />
        ))}
      </ul>
    )
  }

  const { onOpenFolder, onExport } = props
  return (
    <div className="page-surface logs-page">
      <PageHeader title="运行日志" back={props.back}>
        <label className="logs-search">
          <Icon name="search" size={17} />
          <input aria-label="搜索日志" placeholder="搜索日志" value={filter.query} onChange={(event) => change({ query: event.target.value })} />
          {filter.query && <IconButton icon="x" iconSize={15} label="清空搜索" onClick={() => change({ query: '' })} />}
        </label>
        {onOpenFolder && <Button disabled={actions.isBusy('folder')} onClick={() => void openFolder(onOpenFolder)}><Icon name="folder-open" size={16} />打开文件夹</Button>}
        {onExport && <Button disabled={exporting || shown.length === 0} onClick={() => void exportShown(onExport)}><Icon name="download" size={16} />{exporting ? '正在导出' : '导出'}</Button>}
      </PageHeader>
      <div className="logs-filters">
        <Segmented label="日志级别" options={levelOptions} value={filter.level} onChange={(level) => change({ level })} />
        <button ref={sourceButton} type="button" className="logs-source-button" aria-haspopup="menu" aria-expanded={choosingSource} aria-label={`日志来源，当前：${filter.sourceId === null ? '全部来源' : sourceLabel(sources, filter.sourceId)}`} onClick={() => setChoosingSource(true)}>
          {filter.sourceId === null ? '全部来源' : sourceLabel(sources, filter.sourceId)}<Icon name="chevron-down" size={15} />
        </button>
      </div>
      {choosingSource && (
        <Popover anchor={sourceButton} width={190} label="日志来源" compact onClose={() => setChoosingSource(false)}>
          <PopoverCard>
            {[{ id: null, label: '全部来源' }, ...sources].map((source) => (
              <button key={source.id ?? ''} type="button" role="menuitemradio" aria-checked={filter.sourceId === source.id} className="xm-menu-row" onClick={() => chooseSource(source.id)}>
                <span className="xm-spacer">{source.label}</span>
                {filter.sourceId === source.id && <Icon name="check" size={16} className="xm-menu-check" />}
              </button>
            ))}
          </PopoverCard>
        </Popover>
      )}
      <div className="page-card logs-card"><ScrollArea>{renderList()}</ScrollArea></div>
    </div>
  )
}
