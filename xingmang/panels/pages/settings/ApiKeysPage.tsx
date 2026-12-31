import { useEffect, useRef, useState, type ReactNode } from 'react'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { Button, IconButton, MenuRow } from '../../ui/controls'
import { useDeliberateClick } from '../../ui/deliberate-click'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { AccessKeyDialog, KeyQuotaDialog, NewKeyDialog, type AccessKeyHandlers, type KeyModelScope, type KeyQuota, type NewKeyRequest } from './ApiKeyDialogs'
import { SearchBox } from './records/RecordParts'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import { FailureLine, IconTile } from './SettingsParts'
import { SettingsSubdialog } from './SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'
import './records/records.css'

export interface AccessKeySummary {
  id: string
  name: string
  /** 只有末几位，完整的不进这里。认不出来是空的。 */
  tail: string
  /** 没读到就不给。 */
  usedLabel?: string
  usedAmount?: number | null
  remainingLabel?: string
  enabled: boolean
  createdAt?: string | null
  usage?: { readonly consumers: readonly string[]; readonly automatic: boolean }
  /** 手动停用仍可启用，已到期或额度用完的不能直接启用。 */
  stoppedReason?: 'expired' | 'exhausted'
  /** 一直有效的不给。 */
  expiryLabel?: string
}

const groups = [
  { id: 'local', name: '这台电脑在用的' },
  { id: 'other', name: '其他' },
  { id: 'stopped', name: '停用和过期的' },
] as const
type GroupId = typeof groups[number]['id']
export type AccessKeyExpandedGroups = Record<GroupId, boolean>
const previewCount = 5

interface ApiKeysPageProps extends AccessKeyHandlers {
  /** 还在读是 null。 */
  keys: ReadonlyArray<AccessKeySummary> | null
  loadFailure?: string
  refreshFailure?: string
  /** 没列全时在最下面写一句。 */
  note?: string
  expandedGroups?: AccessKeyExpandedGroups
  /** 从对话的「去启用」进来，只为这次打开临时展开停用组。 */
  showStoppedInitially?: boolean
  onExpandedGroupsChange?(next: AccessKeyExpandedGroups): void
  modelScopes: ReadonlyArray<KeyModelScope> | null
  scopeFailure?: string
  /** 打开新建或在弹窗里重试时，仅读取可选的模型。 */
  onOpenNew?(): void
  onCloseNew?(): void
  onReload(): void
  /** 成功时回新建的那一个，接着显示怎么用。 */
  onCreate(request: NewKeyRequest): Promise<{ ok: true; key?: AccessKeySummary } | Extract<SettingsActionResult, { ok: false }>>
  /** 能启用、停用哪几个动作由账号决定，不给就没有那个按钮。 */
  onEnable?(id: string): Promise<SettingsActionResult>
  onDisable?(id: string): Promise<SettingsActionResult>
  quota?: {
    sessionRevision: number
    rules?: { readonly unit: number | null; readonly historical: boolean }
    save(request: KeyQuota & { entryId: string; sessionRevision: number }): Promise<SettingsActionResult>
  }
  onDelete(id: string): Promise<SettingsActionResult>
  /** 客户自己在 DeepSeek 开放平台的密钥。不给就不显示这一段。 */
  ownDeepSeekKey?: { saved: boolean; onAdd(): void; onRemove(): void }
}

function describeKey({ tail, usedLabel, remainingLabel, expiryLabel }: AccessKeySummary): string {
  return [tail && `尾号 ${tail}`, usedLabel && `已使用 ${usedLabel}`, remainingLabel, expiryLabel].filter(Boolean).join('，')
}

function createdTime({ createdAt }: AccessKeySummary): number {
  const time = createdAt ? Date.parse(createdAt) : NaN
  return Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER
}

export function groupAccessKeys(keys: readonly AccessKeySummary[], search: string): Record<GroupId, AccessKeySummary[]> {
  const query = search.trim().toLowerCase()
  const result: Record<GroupId, AccessKeySummary[]> = { local: [], other: [], stopped: [] }
  for (const key of keys) {
    if (query && !key.name.toLowerCase().includes(query) && !key.tail.toLowerCase().includes(query)) continue
    if (!key.enabled) result.stopped.push(key)
    else if (key.usage?.consumers.length) result.local.push(key)
    else result.other.push(key)
  }
  // 同一时刻或读不到时间的保持服务端顺序，不能拿名字或尾号猜新旧。
  result.other.sort((a, b) => createdTime(b) - createdTime(a))
  return result
}

function describeUsage({ enabled, usage }: AccessKeySummary): string | undefined {
  if (usage?.consumers.length) return `${usage.automatic ? '星芒自动创建，' : ''}用于 ${usage.consumers.join('、')}`
  if (usage?.automatic) return enabled ? '星芒自动创建，可能是另一台电脑在用' : '星芒自动创建'
}

function canEnable(key: AccessKeySummary): boolean {
  return !key.enabled && !key.stoppedReason
}

const stoppedLabels = { expired: '已到期', exhausted: '额度已用完' }

interface GroupedKeysProps extends Pick<ApiKeysPageProps, 'expandedGroups' | 'onExpandedGroupsChange' | 'showStoppedInitially' | 'note'> {
  keys: readonly AccessKeySummary[]
  renderKey(key: AccessKeySummary): ReactNode
}

function GroupedKeys({ keys, renderKey, note, expandedGroups, onExpandedGroupsChange, showStoppedInitially }: GroupedKeysProps) {
  const [expanded, setExpanded] = useState(() => showStoppedInitially && keys.some((key) => !key.enabled)
    ? { local: false, other: false, stopped: true }
    : { local: true, other: true, stopped: false })
  const shown = showStoppedInitially ? expanded : expandedGroups ?? expanded
  const [showAll, setShowAll] = useState(false)
  const [search, setSearch] = useState('')
  const [beforeComposition, setBeforeComposition] = useState<string>()
  const [searchExpanded, setSearchExpanded] = useState<Partial<AccessKeyExpandedGroups>>({})
  const canSearch = keys.length > 10
  const query = canSearch ? (beforeComposition ?? search).trim() : ''
  const matching = groupAccessKeys(keys, query)

  function changeSearch(value: string) {
    setSearch(value)
    setSearchExpanded({})
  }

  function toggle(id: GroupId, open: boolean) {
    // 搜索时临时展开所有命中项，清空后还原搜索前的分组和预览。
    if (query) {
      setSearchExpanded({ ...searchExpanded, [id]: open })
      return
    }
    const next = { ...shown, [id]: open }
    setExpanded(next)
    if (!showStoppedInitially) onExpandedGroupsChange?.(next)
  }

  return (
    <>
      {canSearch && (
        <div
          onCompositionStart={() => setBeforeComposition(search)}
          onCompositionEnd={() => setBeforeComposition(undefined)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || !search) return
            event.stopPropagation()
            changeSearch('')
          }}
        >
          <SearchBox placeholder="搜索名称或尾号" value={search} onChange={changeSearch} />
        </div>
      )}
      {groups.map(({ id, name }) => {
        const rows = matching[id]
        if (!rows.length) return null
        const open = query ? searchExpanded[id] ?? true : shown[id]
        const limited = id === 'other' && !query && rows.length > previewCount
        const visible = limited && !showAll ? rows.slice(0, previewCount) : rows
        return (
          <section className="settings-key-group" key={id}>
            <SettingsHeading>
              <button type="button" aria-expanded={open} onClick={() => toggle(id, !open)}>
                <Icon name={open ? 'chevron-down' : 'chevron-right'} size={16} />
                {name}
                <span>{query ? '匹配 ' : note && '已读取 '}{rows.length} 把</span>
              </button>
            </SettingsHeading>
            {open && (
              <SettingsCard>
                {visible.map(renderKey)}
                {limited && (
                  <button type="button" className="settings-key-more" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
                    {showAll ? `只显示前 ${previewCount} 把` : '显示全部'}
                    <Icon name={showAll ? 'chevron-up' : 'chevron-down'} size={16} />
                  </button>
                )}
              </SettingsCard>
            )}
          </section>
        )
      })}
      {query && groups.every(({ id }) => !matching[id].length) && (
        <p className="settings-empty-list" role="status">{note ? '已读取的密钥中没有匹配项' : '没有匹配的密钥'}</p>
      )}
    </>
  )
}

interface DisableKeyDialogProps {
  entry: AccessKeySummary
  onDisable(id: string): Promise<SettingsActionResult>
  onClose(): void
}

export function DisableKeyDialog({ entry, onDisable, onClose }: DisableKeyDialogProps) {
  const accept = useDeliberateClick()
  const { pending, run } = useSettingsAction()
  const [failure, setFailure] = useState<string>()
  const consumers = entry.usage?.consumers.join('、')
  const usedForChat = entry.usage?.consumers.some((name) => name.startsWith('首页对话') || name === 'AI 对话与画布')

  async function confirm() {
    setFailure(undefined)
    const result = await run(() => onDisable(entry.id))
    if (result?.ok) onClose()
    else if (result) setFailure(result.message)
  }

  return (
    <SettingsSubdialog
      label="停用密钥"
      width={440}
      top={240}
      className="small settings-key-disable"
      onClose={pending ? undefined : onClose}
      footer={<>
        <Button data-autofocus disabled={pending} onClick={onClose}>取消</Button>
        <Button variant="danger" disabled={pending} onClick={(event) => accept(event, () => void confirm())}>{pending ? '正在停用' : '确认停用'}</Button>
      </>}
    >
      <h2>停用密钥？</h2>
      <p>{entry.name}{entry.tail && `（尾号 ${entry.tail}）`}</p>
      <p>{consumers
        ? `停用后，${consumers} 和其他使用这把密钥的软件都将无法通过它连接。`
        : '停用后，所有使用这把密钥的软件都将无法通过它连接，包括其他电脑上的软件。'}</p>
      {usedForChat && <p>使用这把密钥的对话将暂停，不会自动换用新密钥。重新启用后，仍保留原来的额度限制和有效期。</p>}
      <FailureLine message={failure} />
    </SettingsSubdialog>
  )
}

export function ApiKeysPage(props: ApiKeysPageProps) {
  // 首次读到账号不算换人，客户可能已经在写新建草稿。以后换人仍连同确认框和旧操作一起作废。
  const revision = props.quota?.sessionRevision
  const first = useRef(revision)
  first.current ??= revision
  return <SessionKeysPage key={revision === first.current ? 'initial' : revision} {...props} />
}

function SessionKeysPage(props: ApiKeysPageProps) {
  const { keys, ownDeepSeekKey, onEnable, onDisable, quota } = props
  const [dialog, setDialog] = useState<{ kind: 'new' } | { kind: 'access'; key: AccessKeySummary } | { kind: 'quota' | 'disable'; id: string }>()
  const [menuId, setMenu] = useState<string>()
  const editing = dialog && 'id' in dialog ? keys?.find(({ id }) => id === dialog.id) : undefined
  const [deletingId, setDeletingId] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()
  const menuAnchor = useRef<HTMLButtonElement | null>(null)
  const menuKey = keys?.find(({ id }) => id === menuId)

  // 别处先停用或删除后必须丢弃确认，日后同一把重新启用也不能弹回旧问题。
  useEffect(() => {
    if (dialog?.kind === 'disable' && (!editing?.enabled || !onDisable)) setDialog(undefined)
  }, [dialog, editing?.enabled, onDisable])

  function openNew() {
    props.onOpenNew?.()
    setDialog({ kind: 'new' })
  }

  async function submit(action: () => Promise<SettingsActionResult>) {
    setFailure(undefined)
    const result = await run(action)
    if (!result) return
    if (result.ok) setDeletingId(undefined)
    else setFailure(result.message)
  }

  function renderKeys() {
    if (props.loadFailure !== undefined) return <div className="settings-card settings-keys-empty"><b role="alert">{props.loadFailure || '暂时无法读取 API Key，请稍后重试'}</b><Button onClick={props.onReload}><Icon name="refresh-cw" size={16} />重新读取</Button></div>
    if (!keys) return <div className="settings-card settings-keys-empty" role="status"><span>正在读取</span></div>
    if (keys.length === 0) return <div className="settings-card settings-keys-empty"><img src={emptyBird} height={96} alt="" /><b>暂无 API Key</b><span>用于在其他软件中使用当前账号</span></div>
    return <GroupedKeys keys={keys} renderKey={renderKey} note={props.note} expandedGroups={props.expandedGroups} onExpandedGroupsChange={props.onExpandedGroupsChange} showStoppedInitially={props.showStoppedInitially} />
  }

  function renderKey(key: AccessKeySummary) {
    const usage = describeUsage(key)
    return (
      <div key={key.id} className="settings-row settings-key">
        <IconTile icon="key-round" dimmed={!key.enabled} />
        <div className="settings-row-text">
          <span>{key.name}{!key.enabled && <em className="settings-tag">{key.stoppedReason ? stoppedLabels[key.stoppedReason] : '已停用'}</em>}</span>
          {usage && <small className="settings-key-usage">{usage}</small>}
          <small>{describeKey(key)}</small>
          {key.id === deletingId && <small className="settings-key-warning">使用中的软件将无法连接</small>}
        </div>
        {key.id === deletingId
          ? (
            <>
              <Button variant="quiet" autoFocus disabled={pending} onClick={() => setDeletingId(undefined)}>取消</Button>
              <Button variant="danger" disabled={pending} onClick={() => void submit(() => props.onDelete(key.id))}>删除</Button>
            </>
          )
          : (
            <>
              {key.enabled && <Button aria-label={`${key.name} 的接入信息`} onClick={() => setDialog({ kind: 'access', key })}>接入信息</Button>}
              {canEnable(key) && onEnable && <Button disabled={pending} aria-label={`启用 ${key.name}`} onClick={() => void submit(() => onEnable(key.id))}>启用</Button>}
              {key.stoppedReason === 'exhausted' && quota && <Button disabled={pending} aria-label={`先改额度 ${key.name}`} onClick={() => setDialog({ kind: 'quota', id: key.id })}>先改额度</Button>}
              <IconButton
                icon="ellipsis"
                label={`更多 ${key.name}`}
                title="更多"
                disabled={pending}
                aria-haspopup="menu"
                aria-expanded={menuId === key.id}
                onClick={(event) => {
                  menuAnchor.current = event.currentTarget
                  setMenu(key.id)
                }}
              />
            </>
          )}
      </div>
    )
  }

  return (
    <SettingsPage section="api-keys" actions={<Button variant="primary" onClick={openNew}><Icon name="plus" size={16} />新建</Button>}>
      {props.refreshFailure && (
        <div className="settings-key-refresh">
          <FailureLine message={props.refreshFailure} />
          <Button onClick={props.onReload}><Icon name="refresh-cw" size={16} />重新读取</Button>
        </div>
      )}
      {renderKeys()}
      {props.note && <p className="settings-faint settings-keys-note">{props.note}</p>}
      <FailureLine message={failure} />
      {ownDeepSeekKey && (
        <>
          <SettingsHeading>自有密钥</SettingsHeading>
          <SettingsCard>
            <SettingsRow title="DeepSeek API Key" description="费用由 DeepSeek 收取">
              {ownDeepSeekKey.saved ? <Button variant="quiet" className="danger" onClick={ownDeepSeekKey.onRemove}>移除</Button> : <Button onClick={ownDeepSeekKey.onAdd}>添加</Button>}
            </SettingsRow>
          </SettingsCard>
        </>
      )}
      {menuKey && (
        <Popover anchor={menuAnchor} width={176} label={`${menuKey.name} 的更多操作`} compact onClose={() => setMenu(undefined)}>
          <PopoverCard>
            <MenuRow icon="copy" label="复制" onSelect={() => {
              setMenu(undefined)
              void submit(() => props.onCopySecret(menuKey.id))
            }} />
            {quota && <MenuRow icon="wallet" label="改额度" onSelect={() => {
              setMenu(undefined)
              setDialog({ kind: 'quota', id: menuKey.id })
            }} />}
            {menuKey.enabled && onDisable && <MenuRow icon="circle-pause" label="停用" onSelect={() => {
              setMenu(undefined)
              setDialog({ kind: 'disable', id: menuKey.id })
            }} />}
            {canEnable(menuKey) && onEnable && <MenuRow icon="circle-play" label="启用" onSelect={() => {
              setMenu(undefined)
              void submit(() => onEnable(menuKey.id))
            }} />}
            <div className="xm-menu-rule" />
            <div className="settings-menu-danger"><MenuRow icon="trash-2" label="删除" onSelect={() => {
              setMenu(undefined)
              setDeletingId(menuKey.id)
            }} /></div>
          </PopoverCard>
        </Popover>
      )}
      {dialog?.kind === 'access' && <AccessKeyDialog accessKey={dialog.key} {...pickHandlers(props)} onClose={() => setDialog(undefined)} />}
      {dialog?.kind === 'disable' && editing?.enabled && onDisable && (
        <DisableKeyDialog entry={editing} onDisable={onDisable} onClose={() => setDialog(undefined)} />
      )}
      {dialog?.kind === 'quota' && editing && quota && (
        <KeyQuotaDialog
          name={editing.name}
          current={describeKey(editing)}
          rules={quota.rules}
          usedAmount={editing.usedAmount}
          onSave={(value) => quota.save({ entryId: dialog.id, sessionRevision: quota.sessionRevision, ...value })}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === 'new' && (
        <NewKeyDialog
          takenNames={(keys ?? []).map(({ name }) => name)}
          historical={quota?.rules?.historical}
          modelScopes={props.modelScopes}
          scopeFailure={props.scopeFailure}
          onReloadScopes={props.onOpenNew}
          onCreate={props.onCreate}
          {...pickHandlers(props)}
          onClose={() => { props.onCloseNew?.(); setDialog(undefined) }}
        />
      )}
    </SettingsPage>
  )
}

function pickHandlers({ onReveal, onCopySecret, onCopyAddress, onTest }: AccessKeyHandlers): AccessKeyHandlers {
  return { onReveal, onCopySecret, onCopyAddress, onTest }
}
