import { Avatar } from '../../ui/Avatar'
import { IconButton, MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { PopoverCard } from '../../ui/Popover'
import type { SavedAccount } from './types'
import './account.css'

interface AccountSwitcherProps {
  accounts: ReadonlyArray<SavedAccount>
  /** 正在换到哪一个，换完之前不能再点。 */
  switchingId?: string
  failure?: string
  onBack(): void
  onSwitch(id: string): void
  /** 当前这一个不能移除。 */
  onRemove(id: string): void
  onAdd(): void
}

/** 放在左下角的菜单里，跟账号菜单同一个位置。 */
export function AccountSwitcher({ accounts, switchingId, failure, onBack, onSwitch, onRemove, onAdd }: AccountSwitcherProps) {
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
        {failure && <p className="account-switcher-failure" role="alert">{failure}</p>}
      </PopoverCard>
      <PopoverCard><MenuRow icon="user-plus" label="添加账号" onSelect={onAdd} /></PopoverCard>
    </>
  )
}
