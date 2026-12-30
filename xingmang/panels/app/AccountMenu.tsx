import { useEffect, useState } from 'react'
import type { PendingSupportDraft } from '../../core/close-window-contract'
import { describeSupportLoss, useSupportWarning } from '../pages/account/SupportDraftWarning'
import { Avatar } from '../ui/Avatar'
import { Button, MenuRow, Segmented, type SegmentedOption } from '../ui/controls'
import { useDeliberateClick } from '../ui/deliberate-click'
import { Icon, type IconName } from '../ui/Icon'
import { PopoverCard } from '../ui/Popover'
import { useAccountLeave } from './account-leave'
import { formatBalance } from './balance'
import type { FeatureId, OpenFeatures } from './features'
import type { SidebarAccount, ThemeChoice } from './types'

export type AccountMenuTarget = Extract<FeatureId, 'recharge' | 'subscription' | 'usage' | 'orders' | 'invite' | 'settings' | 'help' | 'updates'>

interface AccountMenuProps {
  /** 没在里面的那一行不显示；一组全没有时整张卡片不显示。外观和退出登录一直都在。 */
  openFeatures: OpenFeatures
  account: SidebarAccount
  restoring?: boolean
  /** 左侧栏收成图标时看不到余额，菜单里补一行。 */
  showBalance: boolean
  subscriptionLabel?: string
  rewardLabel?: string
  updateLabel?: string
  themeChoice: ThemeChoice
  onThemeChange(theme: ThemeChoice): void
  onOpen(target: AccountMenuTarget): void
  onSwitchAccount(): void
  hasRunningConversations?: boolean
  /** 有别的内容也需要确认时，交给外壳一起问。 */
  needsCombinedWarning?(): Promise<boolean>
  onSignOut(warned?: PendingSupportDraft): void
}

const themeOptions: ReadonlyArray<SegmentedOption<ThemeChoice>> = [
  { value: 'light', label: '浅色', icon: 'sun' },
  { value: 'dark', label: '深色', icon: 'moon' },
  { value: 'auto', label: '跟随系统', icon: 'monitor' },
]

interface AccountMenuEntry {
  target: AccountMenuTarget
  icon: IconName
  label: string
  hint?: string
  accentHint?: boolean
}

export function AccountMenu(props: AccountMenuProps) {
  const { account, openFeatures } = props
  const { pending: supportDraft } = useSupportWarning()
  // 恢复登录中，截图和重新输入密码放到同一个退出确认框里。
  const pending = props.restoring ? undefined : supportDraft
  const { guard, question, cancelSignOut } = useAccountLeave('after-menu')
  const [asking, setAsking] = useState(false)
  const [checking, setChecking] = useState<Promise<boolean>>()
  const confirm = useDeliberateClick()
  useEffect(() => {
    if (!checking) return
    let current = true
    void checking.then((combined) => {
      if (!current) return
      setChecking(undefined)
      if (combined) signOut()
      else if (pending) setAsking(true)
    })
    return () => { current = false }
  }, [checking, pending])
  if (asking && !pending) setAsking(false)
  if (question) return question
  if (cancelSignOut) {
    return (
      <PopoverCard>
        <div className="account-switcher-ask" role="dialog" aria-label="退出登录" aria-describedby="sign-out-progress">
          <p id="sign-out-progress" role="status">正在保存 Bot 描述，请稍候。</p>
          <div><Button autoFocus onClick={cancelSignOut}>取消退出</Button></div>
        </div>
      </PopoverCard>
    )
  }

  function requestSignOut() {
    if (checking) return
    if (!pending || props.hasRunningConversations) return signOut()
    if (props.needsCombinedWarning) setChecking(props.needsCombinedWarning())
    else setAsking(true)
  }

  // 菜单里已经问过的内容不用再问。
  function signOut() {
    setAsking(false)
    guard(() => props.onSignOut(asking ? pending : undefined))
  }

  if (asking && pending) {
    return (
      <PopoverCard>
        <div className="account-switcher-ask" role="alertdialog" aria-label="退出登录" aria-describedby="support-sign-out">
          <p id="support-sign-out">{describeSupportLoss(pending, '退出登录')}</p>
          <div>
            <Button variant="quiet" autoFocus onClick={() => setAsking(false)}>取消</Button>
            <Button variant="danger" onClick={(event) => confirm(event, signOut)}>退出登录</Button>
          </div>
        </div>
      </PopoverCard>
    )
  }

  function renderRows(entries: ReadonlyArray<AccountMenuEntry>) {
    return entries.filter(({ target }) => openFeatures.has(target)).map(({ target, icon, label, hint = '', accentHint }) => (
      <MenuRow key={target} icon={icon} label={label} hint={hint} accentHint={accentHint} onSelect={() => props.onOpen(target)} />
    ))
  }

  const profile = <><Avatar name={account.name} size={38} imageUrl={account.avatarUrl} /><b>{account.name}</b></>
  const billingEntries: ReadonlyArray<AccountMenuEntry> = [
    { target: 'recharge', icon: 'wallet', label: '余额充值', hint: formatBalance(account.balance) },
    { target: 'subscription', icon: 'calendar-check', label: '订阅套餐', hint: props.subscriptionLabel },
    { target: 'usage', icon: 'chart-column', label: '用量明细' },
    { target: 'orders', icon: 'receipt', label: '订单发票' },
    { target: 'invite', icon: 'gift', label: '邀请好友', hint: props.rewardLabel },
  ]
  const billing = renderRows(billingEntries.filter(({ target }) => target !== 'recharge' || props.showBalance))
  return (
    <>
      {openFeatures.has('switch-account')
        ? <button type="button" className="xm-popover-card xm-account-switch" title="切换账号" onClick={props.onSwitchAccount}>{profile}<Icon name="chevrons-up-down" size={16} /></button>
        : <div className="xm-popover-card xm-account-switch">{profile}</div>}
      {billing.length > 0 && <PopoverCard>{billing}</PopoverCard>}
      <PopoverCard>
        {renderRows([{ target: 'settings', icon: 'settings', label: '设置' }])}
        <div className="xm-menu-row xm-theme-row">
          <Icon name="palette" size={18} />外观<span className="xm-spacer" />
          <Segmented label="外观" options={themeOptions} value={props.themeChoice} onChange={props.onThemeChange} />
        </div>
        {renderRows([
          { target: 'help', icon: 'life-buoy', label: '帮助与客服', hint: 'F1' },
          { target: 'updates', icon: 'refresh-cw', label: '版本更新', hint: props.updateLabel, accentHint: Boolean(props.updateLabel) },
        ])}
        <div className="xm-menu-rule" />
        <MenuRow icon="log-out" label="退出登录" hint="" onSelect={requestSignOut} />
      </PopoverCard>
    </>
  )
}
