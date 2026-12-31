import { useLayoutEffect, useRef, type RefObject } from 'react'
import symbolDark from '../assets/brand/symbol-dark.svg'
import symbolStandard from '../assets/brand/symbol-standard.svg'
import wordmarkNavy from '../assets/brand/wordmark-navy.svg'
import wordmarkWhite from '../assets/brand/wordmark-white.svg'
import { Avatar } from '../ui/Avatar'
import { AppTile } from '../ui/AppTile'
import { classNames } from '../ui/class-names'
import { Button, IconButton } from '../ui/controls'
import { useDeliberateClick } from '../ui/deliberate-click'
import { Icon } from '../ui/Icon'
import { CountBadge } from '../ui/marks'
import { formatBalance } from './balance'
import { isPageOpen, type SidebarAppId } from './features'
import { useSidebarTooltip } from './use-sidebar-tooltip'
import type { SidebarApp, SidebarEntry, SidebarNotice, SidebarProps, SidebarUpdate } from './types'

interface SidebarRefs {
  accountRef?: RefObject<HTMLButtonElement | null>
  /** “AI 智能体”那一行，升级提示的箭头要指着它。 */
  agentsRef?: RefObject<HTMLButtonElement | null>
}

function Notice({ notice, collapsed, onAction }: { notice: SidebarNotice; collapsed: boolean; onAction?(): void }) {
  if (collapsed) {
    if (!onAction) {
      return <span className={classNames('xm-notice', notice.tone)} role="status" tabIndex={0} data-tip={notice.title} aria-label={notice.title}><Icon name={notice.icon} /></span>
    }
    const hint = `${notice.title}，${notice.actionLabel}`
    return (
      <button type="button" className={classNames('xm-notice', notice.tone)} data-tip={hint} aria-label={hint} onClick={onAction}>
        <Icon name={notice.icon} />
      </button>
    )
  }
  return (
    <div className={classNames('xm-notice', notice.tone)} role="status">
      <Icon name={notice.icon} />
      <span className="xm-spacer"><b>{notice.title}</b><small>{notice.detail}</small></span>
      {onAction && <button type="button" onClick={onAction}>{notice.actionLabel}</button>}
    </div>
  )
}

/** 收成图标时只剩那个圆角方块，停上去写着是哪一版。它是自己冒出来的，刚出来那半秒的点击是冲着别处去的，不能把软件重启了。 */
function UpdateRow({ update }: { update: SidebarUpdate }) {
  const press = useDeliberateClick()
  const label = `重启更新到 ${update.version}`
  return (
    <button type="button" className="xm-update" aria-label={label} data-tip={label} onClick={(event) => press(event, update.onRestart)}>
      <span className="mark"><Icon name="refresh-cw" size={16} /></span><b>重启更新</b><small>{update.version}</small>
    </button>
  )
}

export function Sidebar(props: SidebarProps & SidebarRefs) {
  const { openFeatures, account, activeId, collapsed, theme, notice } = props
  const entries = props.entries.filter(({ id }) => isPageOpen(id, openFeatures))
  const apps = props.apps.filter(({ id }) => isPageOpen(id, openFeatures))
  const tooltip = useSidebarTooltip(collapsed)
  const dark = theme === 'dark'
  // 窗口矮的时候入口要滚着看，打开的那一个先滚出来。
  const scroller = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    scroller.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [activeId, collapsed])
  const balance = formatBalance(account.balance)
  const balanceLow = account.balance !== null && account.balanceLow
  const countOf = (id: SidebarAppId) => props.counts?.[id] ?? 0
  const describeEntry = ({ id, label }: SidebarEntry | SidebarApp) => {
    if (id === 'coding' && props.codingActivity) return `${label}，${props.codingActivity.label}`
    return countOf(id) > 0 ? `${label}，${countOf(id)} 项待处理` : label
  }
  const needsRecharge = balanceLow || (account.balance !== null && account.neverRecharged)
  return (
    <aside className={classNames('xm-sidebar', collapsed && 'collapsed')} {...tooltip.handlers}>
      <div className="xm-brand-row">
        <button type="button" className="xm-brand" title={collapsed ? undefined : '首页'} aria-label="星芒 AI，返回首页" data-tip="首页" onClick={props.onBrand}>
          <img src={dark ? symbolDark : symbolStandard} height={42} alt="" />
          <img src={dark ? wordmarkWhite : wordmarkNavy} height={32} alt="" className="xm-wordmark" />
        </button>
        <span className="xm-spacer" />
        <IconButton icon="search" label="搜索" title={`搜索 ${props.searchShortcut ?? 'Ctrl K'}`} onClick={props.onSearch} />
      </div>
      <div ref={scroller} className="xm-sidebar-scroll">
        <nav aria-label="页面">
          {entries.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className="xm-nav-item"
              aria-current={entry.id === activeId ? 'page' : undefined}
              aria-label={describeEntry(entry)}
              data-tip={entry.label}
              onClick={() => props.onNavigate(entry.id)}
            >
              <Icon name={entry.icon} /><span className="xm-nav-label">{entry.label}</span>{countOf(entry.id) > 0 && <CountBadge count={countOf(entry.id)} />}
            </button>
          ))}
        </nav>
        {apps.length > 0 && (
          <>
            <div className="xm-sidebar-heading"><span>我的应用</span></div>
            <nav aria-label="我的应用">
              {apps.map((app) => (
                <button
                  key={app.id}
                  type="button"
                  className="xm-nav-item app"
                  aria-current={app.id === activeId ? 'page' : undefined}
                  aria-label={describeEntry(app)}
                  data-tip={app.id === 'coding' ? describeEntry(app) : app.label}
                  title={!collapsed && app.id === 'coding' ? props.codingActivity?.label : undefined}
                  onClick={() => props.onNavigate(app.id)}
                >
                  <AppTile icon={app.icon} background={app.background} color={app.color} size={30} />
                  <span className="xm-nav-label">
                    {app.label}
                    {app.id === 'coding' && !collapsed && props.codingActivity && <small className="xm-coding-activity">{props.codingActivity.label}</small>}
                  </span>
                  {app.id === 'coding' && collapsed && props.codingActivity && (
                    <>
                      {props.codingActivity.running > 0 && <span className="xm-coding-running">{props.codingActivity.running}</span>}
                      {props.codingActivity.waiting > 0 && <span className="xm-coding-waiting">{props.codingActivity.waiting}</span>}
                    </>
                  )}
                  {countOf(app.id) > 0 && <CountBadge count={countOf(app.id)} />}
                </button>
              ))}
            </nav>
          </>
        )}
      </div>
      <span className="xm-spacer" />
      {notice && <Notice notice={notice} collapsed={collapsed} onAction={props.onNoticeAction} />}
      {props.update && <UpdateRow update={props.update} />}
      {openFeatures.has('agents') && (
        <button
          ref={props.agentsRef}
          type="button"
          className={classNames('xm-nav-item minor', props.agentsHighlighted && 'highlighted')}
          aria-current={activeId === 'agents' ? 'page' : undefined}
          aria-label="AI 智能体"
          data-tip="AI 智能体"
          onClick={() => props.onNavigate('agents')}
        >
          <Icon name="bot" size={18} /><span className="xm-nav-label">AI 智能体</span>
          {props.agentsMark && <span className="xm-nav-mark">{props.agentsMark}</span>}
        </button>
      )}
      {collapsed ? needsRecharge && openFeatures.has('recharge') && (
        <button type="button" className={classNames('xm-nav-item', balanceLow && 'low-balance')} data-tip={`余额 ${balance}，去充值`} aria-label={`余额 ${balance}，去充值`} onClick={props.onRecharge}>
          <Icon name="wallet" />
        </button>
      ) : (
        <div className={classNames('xm-wallet', balanceLow && 'low')}>
          <Icon name="wallet" className="xm-wallet-icon" />
          <b className="xm-spacer">{balance}{balanceLow && <small>余额不足</small>}</b>
          {account.balance === null && (account.balanceLoading
            ? <span className="loading" role="status" title="正在读取余额" aria-label="正在读取余额"><Icon name="loader-circle" size={16} /></span>
            : <IconButton icon="refresh-cw" iconSize={16} className="reload" label="余额读取失败，重新读取" onClick={props.onReloadBalance} />)}
          {openFeatures.has('recharge') && <Button variant={needsRecharge ? 'primary' : 'plain'} small onClick={props.onRecharge}><Icon name="plus" size={15} />充值</Button>}
        </div>
      )}
      <div className="xm-account-row">
        <button
          ref={props.accountRef}
          type="button"
          tabIndex={0}
          className="xm-nav-item account"
          aria-haspopup="menu"
          aria-expanded={props.accountOpen ?? false}
          aria-label={`${account.name} 的账号`}
          data-tip={`${account.name} 的账号`}
          onClick={props.onOpenAccount}
        >
          <Avatar name={account.name} size={36} imageUrl={account.avatarUrl} /><b className="xm-nav-label">{account.name}</b>
        </button>
      </div>
      {tooltip.element}
    </aside>
  )
}
