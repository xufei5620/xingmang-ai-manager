import { useRef, useState } from 'react'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { Button, IconButton, MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { AccessKeyDialog, NewKeyDialog, type AccessKeyHandlers, type NewKeyRequest } from './ApiKeyDialogs'
import { SettingsCard, SettingsHeading, SettingsPage, SettingsRow } from './SettingsLayout'
import { FailureLine, IconTile } from './SettingsParts'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

export interface AccessKeySummary {
  id: string
  name: string
  /** 只有末几位，完整的不进这里。 */
  tail: string
  usedLabel: string
  enabled: boolean
  /** 一直有效的不给。 */
  expiryLabel?: string
}

interface ApiKeysPageProps extends AccessKeyHandlers {
  /** 还在读是 null。 */
  keys: ReadonlyArray<AccessKeySummary> | null
  loadFailure?: string
  onReload(): void
  /** 成功时回新建的那一个，接着显示怎么用。 */
  onCreate(request: NewKeyRequest): Promise<{ ok: true; key: AccessKeySummary } | Extract<SettingsActionResult, { ok: false }>>
  onEnabledChange(id: string, enabled: boolean): Promise<SettingsActionResult>
  onDelete(id: string): Promise<SettingsActionResult>
  /** 客户自己在 DeepSeek 开放平台的密钥。不给就不显示这一段。 */
  ownDeepSeekKey?: { saved: boolean; onAdd(): void; onRemove(): void }
}

export function ApiKeysPage(props: ApiKeysPageProps) {
  const { keys, ownDeepSeekKey } = props
  const [dialog, setDialog] = useState<{ kind: 'new' } | { kind: 'access'; key: AccessKeySummary }>()
  const [menuId, setMenuId] = useState<string>()
  const [deletingId, setDeletingId] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()
  const menuAnchor = useRef<HTMLButtonElement | null>(null)
  const menuKey = keys?.find(({ id }) => id === menuId)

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
              <span>{key.name}{!key.enabled && <em className="settings-tag">已停用</em>}</span>
              <small>尾号 {key.tail}，已使用 {key.usedLabel}{key.expiryLabel ? `，${key.expiryLabel}` : ''}</small>
            </div>
            {key.id === deletingId
              ? <><span className="settings-value small">使用中的软件将无法连接</span><Button variant="quiet" autoFocus disabled={pending} onClick={() => setDeletingId(undefined)}>取消</Button><Button variant="danger" disabled={pending} onClick={() => void submit(() => props.onDelete(key.id))}>删除</Button></>
              : (
                <>
                  {key.enabled
                    ? <Button aria-label={`${key.name} 的接入信息`} onClick={() => setDialog({ kind: 'access', key })}>接入信息</Button>
                    : <Button disabled={pending} aria-label={`启用 ${key.name}`} onClick={() => void submit(() => props.onEnabledChange(key.id, true))}>启用</Button>}
                  <IconButton
                    icon="ellipsis"
                    label={`更多 ${key.name}`}
                    title="更多"
                    aria-haspopup="menu"
                    aria-expanded={menuId === key.id}
                    onClick={(event) => {
                      menuAnchor.current = event.currentTarget
                      setMenuId(key.id)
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
    <SettingsPage section="api-keys" actions={<Button variant="primary" onClick={() => setDialog({ kind: 'new' })}><Icon name="plus" size={16} />新建</Button>}>
      <SettingsHeading>已创建</SettingsHeading>
      {renderKeys()}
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
        <Popover anchor={menuAnchor} width={176} label={`${menuKey.name} 的更多操作`} compact onClose={() => setMenuId(undefined)}>
          <PopoverCard>
            <MenuRow icon="copy" label="复制" onSelect={() => {
              setMenuId(undefined)
              void submit(() => props.onCopySecret(menuKey.id))
            }} />
            <MenuRow icon={menuKey.enabled ? 'circle-pause' : 'circle-play'} label={menuKey.enabled ? '停用' : '启用'} onSelect={() => {
              setMenuId(undefined)
              void submit(() => props.onEnabledChange(menuKey.id, !menuKey.enabled))
            }} />
            <div className="xm-menu-rule" />
            <div className="settings-menu-danger"><MenuRow icon="trash-2" label="删除" onSelect={() => {
              setMenuId(undefined)
              setDeletingId(menuKey.id)
            }} /></div>
          </PopoverCard>
        </Popover>
      )}
      {dialog?.kind === 'access' && <AccessKeyDialog accessKey={dialog.key} {...pickHandlers(props)} onClose={() => setDialog(undefined)} />}
      {dialog?.kind === 'new' && <NewKeyDialog takenNames={(keys ?? []).map(({ name }) => name)} onCreate={props.onCreate} {...pickHandlers(props)} onClose={() => setDialog(undefined)} />}
    </SettingsPage>
  )
}

function pickHandlers({ onReveal, onCopySecret, onCopyAddress, onTest }: AccessKeyHandlers): AccessKeyHandlers {
  return { onReveal, onCopySecret, onCopyAddress, onTest }
}
