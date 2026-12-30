import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { PageHeader } from '../../app/PageHeader'
import emptyPicture from '../../assets/illustrations/empty-bird.png'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, MenuRow, Segmented, type SegmentedOption } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { isImeComposing } from '../../ui/ime'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { ScrollArea } from '../../ui/ScrollArea'
import { formatUpdatedAt, selectEntries, type HistoryEntry, type HistoryFilter, type HistoryStatus } from './history-list'
import { RemoveConversationDialog } from './RemoveConversationDialog'
import { RenameInput } from './RenameInput'
import { useLoadMore } from './use-load-more'
import './history.css'

export type HistoryState =
  | { status: 'loading' }
  /** `canStartOver`：记录坏了，重新读多少次都一样，只能留着旧的重新开始。 */
  | { status: 'failed'; canStartOver?: boolean; customerMessage?: string }
  | { status: 'ready'; entries: ReadonlyArray<HistoryEntry>; hasMore?: boolean; loadMoreFailed?: boolean }

export interface HistoryPageActions {
  onOpen(id: string): void
  onNewConversation(): void
  onReload(): void
  onStartOver?(): void
  /** 快翻到底时自动读，失败后只在客户点重试时再读。 */
  onLoadMore?(source: 'auto' | 'retry'): void
  /** 下面几样没给的不显示。 */
  onRename?(id: string, title: string): void
  onPin?(id: string, pinned: boolean): void
  onExport?(id: string): void
  isExporting?(id: string): boolean
  /** 只从星芒的列表里拿掉，工具自己的记录还在。确认框由这一页给，点了确认才叫。 */
  onRemove?(id: string): void
}

export interface HistoryPageProps {
  state: HistoryState
  loadingMore?: boolean
  actions: HistoryPageActions
  /** 只有截图比对时才给，平时用电脑的时间。 */
  now?(): Date
}

const filters: ReadonlyArray<SegmentedOption<HistoryFilter>> = [
  { value: 'all', label: '全部' },
  { value: 'waiting', label: '待处理' },
  { value: 'active', label: '进行中' },
  { value: 'finished', label: '已完成' },
]
const emptyLabels: Readonly<Record<HistoryFilter, string>> = { all: '暂无对话', waiting: '暂无待处理的对话', active: '暂无进行中的对话', finished: '暂无已完成的对话' }
const statusIcons: Readonly<Record<HistoryStatus['kind'], IconName>> = { waiting: 'hand', running: 'loader-circle', failed: 'triangle-alert', stopped: 'clock-3' }

/** 按钮只是打开那条对话：是继续还是重试、要不要先充值，进去以后那张卡片说得清。 */
function actionLabel(status: HistoryStatus | undefined): string | undefined {
  if (status?.kind === 'waiting') return status.answer ? '回答' : '查看'
  return status?.kind === 'failed' ? '继续' : undefined
}

function StatusLabel({ status }: { status: HistoryStatus }) {
  return <span className={classNames('history-status', status.kind)}><Icon name={status.kind === 'waiting' && status.answer ? 'message-circle-question-mark' : statusIcons[status.kind]} size={16} />{status.label}</span>
}

interface RowProps {
  entry: HistoryEntry
  updatedLabel: string
  renaming: boolean
  onRenamingChange(renaming: boolean): void
  /** 点了“从列表移除”，还没确认。 */
  onRemoving(): void
  actions: HistoryPageActions
}

/** 等客户回答的那一轮也还没完，移走以后就没地方回答了。 */
function readBusy(status: HistoryEntry['status']): 'waiting' | 'running' | undefined {
  return status?.kind === 'running' || status?.kind === 'waiting' ? status.kind : undefined
}

function RowMenu({ entry: { id, title, pinned, status, menu }, onRenamingChange, onRemoving, actions }: Omit<RowProps, 'updatedLabel' | 'renaming'>) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const { onRename, onPin, onExport, onRemove } = actions
  const exporting = actions.isExporting?.(id)
  if (menu === false || (!onRename && !onPin && !onExport && !onRemove)) return null
  function choose(action: () => void) {
    setOpen(false)
    action()
  }
  return (
    <>
      <IconButton ref={anchor} className="history-more" icon="ellipsis" label="更多" aria-label={`${title}，更多`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
      {open && (
        <Popover compact anchor={anchor} width={196} label="更多" onClose={() => setOpen(false)}>
          <PopoverCard>
            {onRename && <MenuRow icon="pencil" label="重命名" onSelect={() => choose(() => onRenamingChange(true))} />}
            {onPin && <MenuRow icon={pinned ? 'pin-off' : 'pin'} label={pinned ? '取消置顶' : '置顶'} onSelect={() => choose(() => onPin(id, !pinned))} />}
            {onExport && <MenuRow icon="download" label={exporting ? '正在导出' : '导出对话'} disabled={exporting} onSelect={() => choose(() => onExport(id))} />}
            {onRemove && (
              <div className="history-remove">
                <MenuRow icon="trash-2" label="从列表移除" disabled={readBusy(status) !== undefined} hint={readBusy(status) && status?.label} onSelect={() => choose(onRemoving)} />
              </div>
            )}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

function Row(props: RowProps) {
  const { entry, updatedLabel, renaming, onRenamingChange, onRemoving, actions } = props
  const { id, title, summary, provider, icon = 'message-circle', background, status, pinned } = entry
  const action = actionLabel(status)
  const opener = useRef<HTMLButtonElement>(null)
  const wasRenaming = useRef(renaming)

  // 改完名字，光标回到这一行，键盘才能接着往下走。
  useEffect(() => {
    if (wasRenaming.current && !renaming && document.activeElement === document.body) opener.current?.focus()
    wasRenaming.current = renaming
  }, [renaming])

  return (
    <li className="history-row">
      <span className="history-tile" style={{ background }}><Icon name={icon} size={22} /><i title={provider.name}><ProviderLogo name={provider.logo} size={13} /></i></span>
      <span className="history-name">
        {renaming
          ? <RenameInput title={title} label="对话名称" className="history-rename" onFinish={(renamed) => {
            onRenamingChange(false)
            if (renamed !== undefined) actions.onRename?.(id, renamed)
          }} />
          : <button ref={opener} type="button" className="history-open" title={title} onClick={() => actions.onOpen(id)}><b>{title}</b>{pinned && <Icon name="pin" size={14} />}</button>}
        {summary && <small>{summary}</small>}
      </span>
      <span className="xm-spacer" />
      {actions.isExporting?.(id) && <span className="history-status running" role="status"><Icon name="loader-circle" size={16} />正在导出</span>}
      {status && <StatusLabel status={status} />}
      {action && <Button aria-label={`${action} ${title}`} onClick={() => actions.onOpen(id)}>{action}</Button>}
      <time className="history-time" dateTime={entry.updatedAt}>{updatedLabel}</time>
      <RowMenu entry={entry} onRenamingChange={onRenamingChange} onRemoving={onRemoving} actions={actions} />
    </li>
  )
}

interface ProviderMenuProps {
  providers: ReadonlyArray<HistoryEntry['provider']>
  providerId?: string
  onChange(providerId: string | undefined): void
}

function ProviderMenu({ providers, providerId, onChange }: ProviderMenuProps) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const chosen = providers.find(({ id }) => id === providerId)
  function choose(id: string | undefined) {
    setOpen(false)
    onChange(id)
  }
  return (
    <>
      <button ref={anchor} type="button" className="history-provider" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{chosen && <ProviderLogo name={chosen.logo} size={16} />}{chosen?.name ?? '全部 AI'}<Icon name="chevron-down" size={15} /></button>
      {open && (
        <Popover compact anchor={anchor} boundary={anchor} width={210} label="按 AI 筛选" onClose={() => setOpen(false)}>
          <PopoverCard>
            {[undefined, ...providers].map((provider) => {
              const selected = provider?.id === chosen?.id
              return (
                <button key={provider?.id ?? 'all'} type="button" role="menuitemradio" aria-checked={selected} className="xm-menu-row" onClick={() => choose(provider?.id)}>
                  {provider ? <ProviderLogo name={provider.logo} size={18} /> : <Icon name="bot" size={18} />}<span className="xm-spacer">{provider?.name ?? '全部 AI'}</span>{selected && <Icon name="check" size={16} className="history-chosen" />}
                </button>
              )
            })}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

function Empty({ label, onStart }: { label: string; onStart?(): void }) {
  return <div className="history-empty"><img src={emptyPicture} height={150} alt="" /><b>{label}</b>{onStart && <><small>在首页写下想做的事，发送后会保存在这里</small><Button onClick={onStart}>开始对话</Button></>}</div>
}

const skeletonRows = 6

export function HistoryPage({ state, loadingMore = false, actions, now = () => new Date() }: HistoryPageProps) {
  const [filter, setFilter] = useState<HistoryFilter>('all')
  const [providerId, setProviderId] = useState<string>()
  const [text, setText] = useState('')
  const [renamingId, setRenamingId] = useState<string>()
  const [removing, setRemoving] = useState<HistoryEntry>()
  const end = useRef<HTMLDivElement>(null)
  const searchId = useId()
  const entries = state.status === 'ready' ? state.entries : undefined
  const providers = useMemo(() => [...new Map((entries ?? []).map(({ provider }) => [provider.id, provider])).values()], [entries])
  // 选中的那家最后一条删掉以后，菜单里已经没有它，筛选也跟着回到全部，不然列表空着又没法取消。真的清掉，撤销以后也不再跳回去。
  if (entries && providerId !== undefined && !providers.some(({ id }) => id === providerId)) setProviderId(undefined)
  const shown = useMemo(() => entries && selectEntries(entries, { filter, providerId, text }), [entries, filter, providerId, text])
  const hasMore = state.status === 'ready' && Boolean(state.hasMore)
  const loadMoreFailed = state.status === 'ready' && state.loadMoreFailed
  useLoadMore(end, hasMore && !loadingMore && !loadMoreFailed, () => actions.onLoadMore?.('auto'))
  const current = now()
  const beingRemoved = removing && (entries?.find(({ id }) => id === removing.id) ?? removing)

  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Chromium 会用 Esc 清空整个搜索框。选字时需要保留之前已经输入的字。
    if (event.key === 'Escape' && isImeComposing(event.nativeEvent)) event.preventDefault()
  }

  return (
    <div className="history">
      <PageHeader title="历史对话">
        <label className="history-search" htmlFor={searchId}><Icon name="search" size={17} /><input id={searchId} type="search" autoComplete="off" placeholder="搜索对话" aria-label="搜索对话" value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onSearchKeyDown} /></label>
        <Button variant="primary" onClick={actions.onNewConversation}><Icon name="plus" size={16} />新建对话</Button>
      </PageHeader>
      <div className="history-filters">
        <Segmented<HistoryFilter> label="状态" options={filters} value={filter} onChange={setFilter} />
        <span className="xm-spacer" />
        {providers.length > 1 && <ProviderMenu providers={providers} providerId={providerId} onChange={setProviderId} />}
      </div>
      <div className="history-body">
        <ScrollArea>
          <div className="history-content">
            {state.status === 'loading' && <div className="history-card history-skeleton" role="status" aria-label="正在读取历史对话">{Array.from({ length: skeletonRows }, (_, index) => <div key={index} className="history-row"><i /><span><i /><i /></span></div>)}</div>}
            {state.status === 'failed' && (
              <div className="history-card history-empty" role="alert">
                <Icon name="message-circle-x" size={30} /><b>历史对话读取失败</b>
                {state.customerMessage && <small>{state.customerMessage}</small>}
                {state.canStartOver && actions.onStartOver && <><small>重新开始后，列表从空白开始。旧记录和未发送的草稿仍保留在这台电脑上。</small><Button onClick={actions.onStartOver}>重新开始</Button></>}
                <Button variant="primary" onClick={actions.onReload}><Icon name="refresh-cw" size={16} />重新读取</Button>
              </div>
            )}
            {shown && (
              <div className="history-card">
                {shown.length > 0
                  ? <ul>{shown.map((entry) => <Row key={entry.id} entry={entry} updatedLabel={formatUpdatedAt(entry.updatedAt, current)} renaming={renamingId === entry.id} onRenamingChange={(renaming) => setRenamingId(renaming ? entry.id : undefined)} onRemoving={() => setRemoving(entry)} actions={actions} />)}</ul>
                  : !hasMore && <Empty label={text.trim() ? '未找到相关对话' : emptyLabels[filter]} onStart={!text.trim() && filter === 'all' ? actions.onNewConversation : undefined} />}
              </div>
            )}
            {hasMore && (loadMoreFailed
              ? <div className="history-loading" role="status">读取失败<Button onClick={() => actions.onLoadMore?.('retry')}>重试</Button></div>
              : <div ref={end} className="history-loading" role="status"><Icon name="loader-circle" size={16} />正在读取更早的对话</div>)}
          </div>
        </ScrollArea>
      </div>
      {beingRemoved && <RemoveConversationDialog title={beingRemoved.title} toolName={beingRemoved.provider.name} busy={readBusy(beingRemoved.status)} onClose={() => setRemoving(undefined)} onConfirm={() => {
        setRemoving(undefined)
        actions.onRemove?.(beingRemoved.id)
      }} />}
    </div>
  )
}
