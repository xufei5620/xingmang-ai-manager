import { Avatar } from '../ui/Avatar'
import { MenuRow, Segmented, type SegmentedOption } from '../ui/controls'
import { Icon } from '../ui/Icon'
import { PopoverCard } from '../ui/Popover'
import { formatBalance } from './balance'
import type { SidebarAccount, ThemeChoice } from './types'

export type AccountMenuTarget = 'recharge' | 'subscription' | 'usage' | 'orders' | 'invite' | 'settings' | 'help' | 'updates'

interface AccountMenuProps {
  account: SidebarAccount
  /** 左侧栏收成图标时看不到余额，菜单里补一行。 */
  showBalance: boolean
  subscriptionLabel?: string
  rewardLabel?: string
  updateLabel?: string
  themeChoice: ThemeChoice
  onThemeChange(theme: ThemeChoice): void
  onOpen(target: AccountMenuTarget): void
  onSwitchAccount(): void
  onSignOut(): void
}

const themeOptions: ReadonlyArray<SegmentedOption<ThemeChoice>> = [
  { value: 'light', label: '浅色', icon: 'sun' },
  { value: 'dark', label: '深色', icon: 'moon' },
  { value: 'auto', label: '跟随系统', icon: 'monitor' },
]

export function AccountMenu(props: AccountMenuProps) {
  const { account, onOpen } = props
  return (
    <>
      <button type="button" className="xm-popover-card xm-account-switch" title="切换账号" onClick={props.onSwitchAccount}>
        <Avatar name={account.name} size={38} imageUrl={account.avatarUrl} />
        <b>{account.name}</b>
        <Icon name="chevrons-up-down" size={16} />
      </button>
      <PopoverCard>
        {props.showBalance && <MenuRow icon="wallet" label="余额充值" hint={formatBalance(account.balance)} onSelect={() => onOpen('recharge')} />}
        <MenuRow icon="calendar-check" label="订阅套餐" hint={props.subscriptionLabel ?? ''} onSelect={() => onOpen('subscription')} />
        <MenuRow icon="chart-column" label="用量明细" hint="" onSelect={() => onOpen('usage')} />
        <MenuRow icon="receipt" label="订单发票" hint="" onSelect={() => onOpen('orders')} />
        <MenuRow icon="gift" label="邀请好友" hint={props.rewardLabel ?? ''} onSelect={() => onOpen('invite')} />
      </PopoverCard>
      <PopoverCard>
        <MenuRow icon="settings" label="设置" hint="" onSelect={() => onOpen('settings')} />
        <div className="xm-menu-row xm-theme-row">
          <Icon name="palette" size={18} />外观<span className="xm-spacer" />
          <Segmented label="外观" options={themeOptions} value={props.themeChoice} onChange={props.onThemeChange} />
        </div>
        <MenuRow icon="life-buoy" label="帮助与客服" hint="F1" onSelect={() => onOpen('help')} />
        <MenuRow icon="refresh-cw" label="版本更新" hint={props.updateLabel ?? ''} accentHint={Boolean(props.updateLabel)} onSelect={() => onOpen('updates')} />
        <div className="xm-menu-rule" />
        <MenuRow icon="log-out" label="退出登录" hint="" onSelect={props.onSignOut} />
      </PopoverCard>
    </>
  )
}
