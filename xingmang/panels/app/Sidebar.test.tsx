import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { allFeatures, firstReleaseFeatures } from '../fixtures/open-features'
import { loadingBalanceAccount, lowBalanceAccount, offlineNotice, sidebarAccount, sidebarApps, sidebarEntries, unreadBalanceAccount } from '../fixtures/shell'
import { Sidebar } from './Sidebar'
import type { SidebarProps } from './types'

function doNothing() {}

function render(change: Partial<SidebarProps> = {}): string {
  return renderToStaticMarkup(
    <Sidebar
      openFeatures={allFeatures}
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
      onNoticeAction={doNothing}
      {...change}
    />,
  )
}

/** 每个按钮读出来叫什么。 */
function readButtons(html: string): string[] {
  return [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map(([, attributes = '', content = '']) => /aria-label="([^"]*)"/.exec(attributes)?.[1] ?? content.replace(/<[^>]*>/g, ''))
}

describe('sidebar', () => {
  it('distinguishes running and waiting coding sessions on the icon and the expanded entry', () => {
    const codingActivity = { running: 2, waiting: 1, label: '2 条运行中，1 条待确认' }
    for (const collapsed of [true, false]) {
      const html = render({ collapsed, codingActivity })
      expect(readButtons(html)).toContain('智能编程，2 条运行中，1 条待确认')
      expect(html).toContain('data-tip="智能编程，2 条运行中，1 条待确认"')
      if (collapsed) {
        expect(html).toContain('class="xm-coding-running">2</span>')
        expect(html).toContain('class="xm-coding-waiting">1</span>')
      } else expect(html).toContain('>2 条运行中，1 条待确认<')
    }
    expect(render({ apps: sidebarApps.filter(({ id }) => id !== 'coding'), codingActivity })).not.toContain('2 条运行中')
  })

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

  it('offers a restart only once a new version is ready, and says which one even as an icon', () => {
    expect(render()).not.toContain('重启更新')
    const update = { version: '1.0.1', onRestart: doNothing }
    expect(readButtons(render({ update }))).toContain('重启更新到 1.0.1')
    expect(render({ update, collapsed: true })).toContain('data-tip="重启更新到 1.0.1"')
  })

  it('still warns about a low balance when collapsed, where the balance itself is hidden', () => {
    expect(render({ collapsed: true })).not.toContain('去充值')
    expect(render({ collapsed: true, account: lowBalanceAccount })).toContain('余额 $0.86，去充值')
    expect(render({ account: lowBalanceAccount })).toContain('余额不足')
  })

  it('shows a dash with a way to read again when the balance could not be read, never a zero or a low-balance warning', () => {
    const account = { ...unreadBalanceAccount, balanceLow: true }
    const html = render({ account })
    expect(html).toContain('<b class="xm-spacer">—</b>')
    expect(html).toContain('aria-label="余额读取失败，重新读取"')
    expect(html).not.toContain('$')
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

  it('shows a service notice with its action in both widths', () => {
    expect(render({ notice: offlineNotice })).toContain('正在重新连接')
    expect(render({ notice: offlineNotice, collapsed: true })).toContain('网络已断开，检测')
  })

  it('shows a notice without a button when nothing can be done about it', () => {
    const html = render({ notice: offlineNotice, onNoticeAction: undefined })
    expect(html).toContain('网络已断开')
    expect(html).not.toContain('检测')
    const collapsed = render({ notice: offlineNotice, collapsed: true, onNoticeAction: undefined })
    expect(collapsed).toContain('aria-label="网络已断开"')
    expect(collapsed).not.toContain('检测')
  })

  it('keeps only the brand, search, home and the account when nothing else is open', () => {
    expect(readButtons(render({ openFeatures: new Set() }))).toEqual(['星芒 AI，返回首页', '搜索', '首页', 'Alex 的账号'])
    expect(readButtons(render({ openFeatures: new Set(), collapsed: true, account: lowBalanceAccount }))).toEqual(['星芒 AI，返回首页', '搜索', '首页', 'Alex 的账号'])
    expect(render({ openFeatures: new Set() })).not.toContain('我的应用')
  })

  it('leaves the open entries in their usual order and the balance in place', () => {
    const html = render({ openFeatures: firstReleaseFeatures })
    expect(readButtons(html)).toEqual(['星芒 AI，返回首页', '搜索', '首页', '历史对话', '充值', 'Alex 的账号'])
    expect(html).toContain('$128.50')
    expect(readButtons(render({ openFeatures: new Set(['skills', 'mail', 'apps', 'coding']) }))).toEqual(['星芒 AI，返回首页', '搜索', '首页', '应用中心', '技能插件', '智能编程', '邮件汇报', 'Alex 的账号'])
  })

  it('shows how many things are waiting and says so to screen readers', () => {
    const html = render({ counts: { history: 1, bots: 120 } })
    expect(html).toContain('aria-label="历史对话，1 项待处理"')
    expect(html).toContain('>99+</i>')
    expect(html).not.toContain('自动任务，')
    expect(render()).not.toContain('项待处理')
  })
})
