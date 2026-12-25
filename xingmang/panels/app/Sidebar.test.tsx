import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { loadingBalanceAccount, lowBalanceAccount, offlineNotice, sidebarAccount, sidebarApps, sidebarEntries, unreadBalanceAccount } from '../fixtures/shell'
import { Sidebar } from './Sidebar'
import type { SidebarProps } from './types'

function doNothing() {}

function render(change: Partial<SidebarProps> = {}): string {
  return renderToStaticMarkup(
    <Sidebar
      entries={sidebarEntries}
      apps={sidebarApps}
      account={sidebarAccount}
      activeId="home"
      collapsed={false}
      theme="light"
      onNavigate={doNothing}
      onBrand={doNothing}
      onSearch={doNothing}
      onRecharge={doNothing}
      onReloadBalance={doNothing}
      onOpenAccount={doNothing}
      onOpenMessages={doNothing}
      {...change}
    />,
  )
}

describe('sidebar', () => {
  it('lists entries only, with no way to create anything from here', () => {
    const html = render()
    for (const { label } of [...sidebarEntries, ...sidebarApps]) expect(html).toContain(`aria-label="${label}"`)
    expect(html).not.toContain('新建')
  })

  it('marks only the current page', () => {
    expect(render({ activeId: 'canvas' }).match(/aria-current="page"/g)).toHaveLength(1)
    expect(render({ activeId: '' })).not.toContain('aria-current="page"')
  })

  it('keeps every entry reachable by name once it is collapsed to icons', () => {
    const html = render({ collapsed: true })
    for (const { label } of [...sidebarEntries, ...sidebarApps]) expect(html).toContain(`data-tip="${label}"`)
    expect(html).toContain('aria-label="Alex 的账号"')
  })

  it('still warns about a low balance when collapsed, where the balance itself is hidden', () => {
    expect(render({ collapsed: true })).not.toContain('去充值')
    expect(render({ collapsed: true, account: lowBalanceAccount })).toContain('余额 ¥0.86，去充值')
    expect(render({ account: lowBalanceAccount })).toContain('余额不足')
  })

  it('shows a dash with a way to read again when the balance could not be read, never a zero or a low-balance warning', () => {
    const account = { ...unreadBalanceAccount, balanceLow: true }
    const html = render({ account })
    expect(html).toContain('<b class="xm-spacer">—</b>')
    expect(html).toContain('aria-label="余额读取失败，重新读取"')
    expect(html).not.toContain('¥')
    expect(html).not.toContain('余额不足')
    expect(render({ account, collapsed: true })).not.toContain('去充值')
    expect(render()).not.toContain('重新读取')
  })

  it('tells a balance that is still being read from one that could not be read, and keeps a known balance while it refreshes', () => {
    const html = render({ account: loadingBalanceAccount })
    expect(html).toContain('<b class="xm-spacer">—</b>')
    expect(html).toContain('role="status" title="正在读取余额"')
    expect(html).not.toContain('读取失败')
    expect(render({ account: { ...sidebarAccount, balanceLoading: true } })).toBe(render())
  })

  it('announces unread messages and caps the badge', () => {
    expect(render()).toContain('aria-label="消息，2 条未读"')
    expect(render({ account: { ...sidebarAccount, unreadCount: 120 } })).toContain('99+')
    expect(render({ account: { ...sidebarAccount, unreadCount: 0 } })).toContain('aria-label="消息"')
  })

  it('shows a service notice with its action in both widths', () => {
    expect(render({ notice: offlineNotice })).toContain('正在重新连接')
    expect(render({ notice: offlineNotice, collapsed: true })).toContain('网络已断开，检测')
  })
})
