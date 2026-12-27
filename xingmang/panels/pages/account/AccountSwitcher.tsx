import { Avatar } from '../../ui/Avatar'
import { Button, IconButton, MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { PopoverCard } from '../../ui/Popover'
import type { SavedAccount } from './types'
import './account.css'

interface AccountSwitcherProps {
  accounts: ReadonlyArray<SavedAccount>
  /** 正在换到哪一个，换完之前不能再点。 */
  switchingId?: string
  failure?: string
  /** 跟在那句失败后面的按钮。 */
  failureAction?: { readonly label: string; onSelect(): void }
  /** 有对话正在回答，换账号会把它们停掉；有画布还没存上，换了就没了。先问一句。 */
  asking?: { runningTaskCount: number; unsavedBoardCount?: number; onConfirm(): void; onCancel(): void }
  onBack(): void
  onSwitch(id: string): void
  /** 当前这一个不能移除。 */
  onRemove(id: string): void
  onAdd(): void
}

/** 放在左下角的菜单里，跟账号菜单同一个位置。 */
export function AccountSwitcher({ accounts, switchingId, failure, failureAction, asking, onBack, onSwitch, onRemove, onAdd }: AccountSwitcherProps) {
  if (asking) {
    const { runningTaskCount, unsavedBoardCount = 0 } = asking
    return (
      <PopoverCard>
        <div className="account-switcher-ask" role="alertdialog" aria-label="切换账号" aria-describedby="account-switcher-ask">
          <p id="account-switcher-ask">
            {unsavedBoardCount > 0 && `有 ${unsavedBoardCount} 个画布还没存上，切换账号后就没了。`}
            {runningTaskCount > 0 && `${runningTaskCount} 个对话正在进行，切换账号后将停止。`}
          </p>
          <div><Button variant="quiet" autoFocus onClick={asking.onCancel}>取消</Button><Button variant="primary" onClick={asking.onConfirm}>继续切换</Button></div>
        </div>
      </PopoverCard>
    )
  }
  return (
    <>
      <div className="account-switcher-title"><button type="button" className="xm-button quiet" onClick={onBack}><Icon name="chevron-left" size={18} />切换账号</button></div>
      <PopoverCard>
        {accounts.map((account) => (
          <div key={account.id} className="account-switcher-row">
            <button type="button" role="menuitemradio" aria-checked={Boolean(account.current)} aria-busy={switchingId === account.id} disabled={switchingId !== undefined} className="xm-menu-row" onClick={() => account.current ? onBack() : onSwitch(account.id)}>
              <Avatar name={account.name} imageUrl={account.avatarUrl} size={36} />
              <span><b>{account.name}</b><small>{switchingId === account.id ? '正在切换' : account.expired ? '需要重新登录' : account.email}</small></span>
              {account.current && <Icon name="check" size={17} className="xm-menu-check" />}
            </button>
            {!account.current && <IconButton icon="x" iconSize={16} label={`移除账号 ${account.name}`} title="移除账号" disabled={switchingId !== undefined} onClick={() => onRemove(account.id)} />}
          </div>
        ))}
        {failure && <p className="account-switcher-failure" role="alert">{failure}{failureAction && <button type="button" className="xm-link" onClick={failureAction.onSelect}>{failureAction.label}</button>}</p>}
      </PopoverCard>
      <PopoverCard><MenuRow icon="user-plus" label="添加账号" onSelect={onAdd} /></PopoverCard>
    </>
  )
}
