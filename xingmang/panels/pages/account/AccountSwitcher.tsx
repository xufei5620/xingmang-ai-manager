import { useState } from 'react'
import { Avatar } from '../../ui/Avatar'
import { Button, IconButton, MenuRow } from '../../ui/controls'
import { isRepeatedClick, useDeliberateClick } from '../../ui/deliberate-click'
import { Icon } from '../../ui/Icon'
import { PopoverCard } from '../../ui/Popover'
import { ProblemCode } from '../../ui/ProblemCode'
import { describeSupportLoss, useSupportWarning } from './SupportDraftWarning'
import type { SavedAccount } from './types'
import './account.css'

interface AccountSwitcherProps {
  accounts: ReadonlyArray<SavedAccount>
  /** 正在换到哪一个，换完之前不能再点。 */
  switchingId?: string
  /** 还在等这次切换前的保存。null 表示选的是「添加账号」。 */
  savingFor?: string | null
  failure?: string
  problemCode?: string
  /** 跟在那句失败后面的按钮。 */
  failureAction?: { readonly label: string; onSelect(): void }
  /** 有任务还在进行、有写了一半的、画布还没存上时，先问一句。 */
  asking?: { runningTaskCount: number; runningTaskWarning?: string; draftWarning?: string; unsavedBoardCount?: number; onConfirm(): void; onCancel(): void }
  onBack(): void
  onSwitch(id: string): void
  /** 当前这一个不能移除。已经问过客户了。 */
  onRemove(id: string): void
  onAdd(): void
}

/** 移除以后剩下的往上挪，连点会落到别的账号上，所以先问，写清是哪一个。 */
function RemoveAccountAsk({ name, onConfirm, onCancel }: { name: string; onConfirm(): void; onCancel(): void }) {
  const accept = useDeliberateClick()
  return (
    <PopoverCard>
      <div className="account-switcher-ask" role="alertdialog" aria-label="移除账号" aria-describedby="account-switcher-remove">
        <p id="account-switcher-remove">移除账号“{name}”？下次使用时要重新登录，已记住的密码仍会保留。如需清除，请先切换到该账号，再前往「设置 › 账号资料」。</p>
        <div><Button variant="quiet" autoFocus onClick={onCancel}>取消</Button><Button variant="primary" onClick={(event) => accept(event, onConfirm)}>移除</Button></div>
      </div>
    </PopoverCard>
  )
}

/** 它压在「添加账号」和最后一个账号上，双击那两处，第二下正好落在「继续切换」上。 */
function SwitchAccountAsk({ runningTaskCount, runningTaskWarning, draftWarning, unsavedBoardCount = 0, onConfirm, onCancel }: NonNullable<AccountSwitcherProps['asking']>) {
  const accept = useDeliberateClick()
  const { pending } = useSupportWarning()
  return (
    <PopoverCard>
      <div className="account-switcher-ask" role="alertdialog" aria-label="切换账号" aria-describedby="account-switcher-ask">
        <p id="account-switcher-ask">
          {pending && describeSupportLoss(pending, '切换账号')}
          {unsavedBoardCount > 0 && `有 ${unsavedBoardCount} 个画布还没存上，切换账号后就没了。`}
          {draftWarning}
          {runningTaskCount > 0 && (runningTaskWarning ?? `${runningTaskCount} 个对话正在进行，切换账号后将停止。`)}
        </p>
        <div><Button variant="quiet" autoFocus onClick={onCancel}>取消</Button><Button variant="primary" onClick={(event) => accept(event, onConfirm)}>继续切换</Button></div>
      </div>
    </PopoverCard>
  )
}

/** 放在左下角的菜单里，跟账号菜单同一个位置。 */
export function AccountSwitcher({ accounts, switchingId, savingFor, failure, problemCode, failureAction, asking, onBack, onSwitch, onRemove, onAdd }: AccountSwitcherProps) {
  const [removingId, setRemovingId] = useState<string>()
  const busy = switchingId !== undefined || savingFor !== undefined
  const target = switchingId ?? savingFor
  const removing = accounts.find(({ id }) => id === removingId)
  function renderScreen() {
    if (asking) return <SwitchAccountAsk {...asking} />
    if (removing) {
      return (
        <RemoveAccountAsk
          name={removing.name}
          onConfirm={() => {
            setRemovingId(undefined)
            onRemove(removing.id)
          }}
          onCancel={() => setRemovingId(undefined)}
        />
      )
    }
    return (
      <>
        <div className="account-switcher-title"><button type="button" className="xm-button quiet" onClick={onBack}><Icon name="chevron-left" size={18} />切换账号</button></div>
        <PopoverCard>
          {accounts.map((account) => (
            <div key={account.id} className="account-switcher-row">
              <button type="button" role="menuitemradio" aria-checked={Boolean(account.current)} aria-busy={target === account.id} disabled={busy} className="xm-menu-row" onClick={() => account.current ? onBack() : onSwitch(account.id)}>
                <Avatar name={account.name} imageUrl={account.avatarUrl} size={36} />
                <span><b title={account.name}>{account.name}</b><small title={target === account.id || account.expired ? undefined : account.email}>{savingFor === account.id ? '正在保存' : switchingId === account.id ? '正在切换' : account.expired ? '需要重新登录' : account.email}</small></span>
                {account.current && <Icon name="check" size={17} className="xm-menu-check" />}
              </button>
              {!account.current && <IconButton icon="x" iconSize={16} label={`移除账号 ${account.name}`} title="移除账号" disabled={busy} onClick={() => setRemovingId(account.id)} />}
            </div>
          ))}
          {failure && (
            <p className="account-switcher-failure" role="alert">
              {failure}
              {failureAction && <button type="button" className="xm-link" onClick={failureAction.onSelect}>{failureAction.label}</button>}
              <ProblemCode code={problemCode} />
            </p>
          )}
        </PopoverCard>
        <PopoverCard><MenuRow icon="user-plus" label="添加账号" disabled={busy} hint={savingFor === null ? '正在保存' : undefined} onSelect={onAdd} /></PopoverCard>
      </>
    )
  }
  return (
    // 换了一屏以后，双击的第二下会落在别的账号、「添加账号」、「取消」上，这里一概不收。
    <div className="account-switcher" onClickCapture={(event) => { if (isRepeatedClick(event)) event.stopPropagation() }}>{renderScreen()}</div>
  )
}
