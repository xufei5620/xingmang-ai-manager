import { useRef, useState } from 'react'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { Button, IconButton, MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { AccessKeyDialog, KeyQuotaDialog, NewKeyDialog, type AccessKeyHandlers, type KeyModelScope, type KeyQuota, type NewKeyRequest } from './ApiKeyDialogs'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import { FailureLine, IconTile } from './SettingsParts'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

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
  /** 不能用的原因，不给写“已停用”。 */
  stoppedLabel?: string
  /** 一直有效的不给。 */
  expiryLabel?: string
}

interface ApiKeysPageProps extends AccessKeyHandlers {
  /** 还在读是 null。 */
  keys: ReadonlyArray<AccessKeySummary> | null
  loadFailure?: string
  /** 没列全时在最下面写一句。 */
  note?: string
  modelScopes: ReadonlyArray<KeyModelScope> | null
  /** 点了新建才去读可选的模型。 */
  onOpenNew?(): void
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

export function ApiKeysPage(props: ApiKeysPageProps) {
  const { keys, ownDeepSeekKey, onEnable, onDisable, quota } = props
  const [dialog, setDialog] = useState<{ kind: 'new' } | { kind: 'access'; key: AccessKeySummary } | { kind: 'quota'; id: string; sessionRevision: number }>()
  const [menu, setMenu] = useState<{ id: string; sessionRevision?: number }>()
  const menuId = menu?.sessionRevision === quota?.sessionRevision ? menu?.id : undefined
  const editing = dialog?.kind === 'quota' && dialog.sessionRevision === quota?.sessionRevision ? keys?.find(({ id }) => id === dialog.id) : undefined
  const [deletingId, setDeletingId] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()
  const menuAnchor = useRef<HTMLButtonElement | null>(null)
  const menuKey = keys?.find(({ id }) => id === menuId)
  const changeEnabled = menuKey?.enabled ? onDisable : onEnable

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
    if (props.loadFailure) return <div className="settings-card settings-keys-empty"><b>加载失败</b><span role="alert">{props.loadFailure}</span><Button onClick={props.onReload}><Icon name="refresh-cw" size={16} />重试</Button></div>
    if (!keys) return <div className="settings-card settings-keys-empty" role="status"><span>正在读取</span></div>
    if (keys.length === 0) return <div className="settings-card settings-keys-empty"><img src={emptyBird} height={96} alt="" /><b>暂无 API Key</b><span>用于在其他软件中使用当前账号</span></div>
    return (
      <SettingsCard>
        {keys.map((key) => (
          <div key={key.id} className="settings-row settings-key">
            <IconTile icon="key-round" dimmed={!key.enabled} />
            <div className="settings-row-text">
              <span>{key.name}{!key.enabled && <em className="settings-tag">{key.stoppedLabel ?? '已停用'}</em>}</span>
              <small>{describeKey(key)}</small>
            </div>
            {key.id === deletingId
              ? <><span className="settings-value small">使用中的软件将无法连接</span><Button variant="quiet" autoFocus disabled={pending} onClick={() => setDeletingId(undefined)}>取消</Button><Button variant="danger" disabled={pending} onClick={() => void submit(() => props.onDelete(key.id))}>删除</Button></>
              : (
                <>
                  {key.enabled
                    ? <Button aria-label={`${key.name} 的接入信息`} onClick={() => setDialog({ kind: 'access', key })}>接入信息</Button>
                    : onEnable && <Button disabled={pending} aria-label={`启用 ${key.name}`} onClick={() => void submit(() => onEnable(key.id))}>启用</Button>}
                  <IconButton
                    icon="ellipsis"
                    label={`更多 ${key.name}`}
                    title="更多"
                    aria-haspopup="menu"
                    aria-expanded={menuId === key.id}
                    onClick={(event) => {
                      menuAnchor.current = event.currentTarget
                      setMenu({ id: key.id, sessionRevision: quota?.sessionRevision })
                    }}
                  />
                </>
              )}
          </div>
        ))}
      </SettingsCard>
    )
  }

  return (
    <SettingsPage section="api-keys" actions={<Button variant="primary" onClick={openNew}><Icon name="plus" size={16} />新建</Button>}>
      <SettingsHeading>已创建</SettingsHeading>
      {renderKeys()}
      {props.note && <p className="settings-faint">{props.note}</p>}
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
              setDialog({ kind: 'quota', id: menuKey.id, sessionRevision: quota.sessionRevision })
            }} />}
            {changeEnabled && <MenuRow icon={menuKey.enabled ? 'circle-pause' : 'circle-play'} label={menuKey.enabled ? '停用' : '启用'} onSelect={() => {
              setMenu(undefined)
              void submit(() => changeEnabled(menuKey.id))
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
      {dialog?.kind === 'quota' && editing && quota && (
        <KeyQuotaDialog
          name={editing.name}
          current={describeKey(editing)}
          rules={quota.rules}
          usedAmount={editing.usedAmount}
          onSave={(value) => quota.save({ entryId: dialog.id, sessionRevision: dialog.sessionRevision, ...value })}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === 'new' && <NewKeyDialog takenNames={(keys ?? []).map(({ name }) => name)} modelScopes={props.modelScopes} onCreate={props.onCreate} {...pickHandlers(props)} onClose={() => setDialog(undefined)} />}
    </SettingsPage>
  )
}

function pickHandlers({ onReveal, onCopySecret, onCopyAddress, onTest }: AccessKeyHandlers): AccessKeyHandlers {
  return { onReveal, onCopySecret, onCopyAddress, onTest }
}
