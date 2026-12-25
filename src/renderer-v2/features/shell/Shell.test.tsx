import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Shell, commandShortcutHint, describeBackgroundCapsule, highlightCommandParts, parseCommandPrefix, prepareCommandPaletteResults } from './Shell'
import { searchCommands } from './command-search'
import { shellUpdateIndicator, updateSidebarEntry } from '../../registry/business'
import type { UpdateSnapshot } from '../../../../electron/ipc-contract'

function render(updatableCount?: number): string {
  return renderToStaticMarkup(createElement(Shell, {
    activePage: 'home',
    platform: 'win',
    account: { signedIn: true, displayName: '星芒用户' },
    adapter: {},
    updatableCount,
    children: null,
  }))
}

describe('renderer-v2 sidebar update badge', () => {
  it('carries the pending update count into the 「你的工具」entry', () => {
    const markup = render(2)
    expect(markup).toContain('data-testid="nav-home-updates"')
    expect(markup).toContain('>2</small>')
    // 侧栏收起来只剩图标，角标里的数字就是唯一的说明，读屏也要能听到。
    expect(markup).toContain('aria-label="首页，2 个工具可更新"')
  })

  it('keeps the entry unchanged when nothing can be updated', () => {
    for (const markup of [render(0), render()]) {
      expect(markup).not.toContain('nav-home-updates')
      expect(markup).toContain('aria-label="首页"')
    }
  })
})

describe('renderer-v2 sidebar update entry and settings dot', () => {
  function sidebar(props: Partial<Parameters<typeof Shell>[0]> = {}) {
    const markup = renderToStaticMarkup(createElement(Shell, { activePage: 'home', platform: 'win', account: { signedIn: true, displayName: '星芒用户' }, adapter: {}, children: null, ...props }))
    return markup.slice(markup.indexOf('data-testid="sidebar-pinned"'), markup.indexOf('data-testid="account-entry"'))
  }

  it('puts the gold entry right above 设置 and dots 设置 while a new version is around', () => {
    const markup = sidebar({ update: 'ready', updateEntry: { label: '重启并安装新版', title: '新版 v0.2.23 已下载，点击即可安装，安装完成后自动打开', install: true } })
    expect(markup).toMatch(/data-testid="nav-update"[^>]*>.*<span>重启并安装新版<\/span><\/button>.*data-testid="nav-settings"/)
    // 钉住的那段从上到下：充值、更新、设置；更新仍紧挨「设置」上面。
    expect([...markup.matchAll(/data-testid="nav-([a-z]+)"/g)].map((match) => match[1])).toEqual(['recharge', 'update', 'settings'])
    expect(markup).toContain('class="v2-nav-item v2-nav-update"')
    expect(markup).toContain('title="新版 v0.2.23 已下载，点击即可安装，安装完成后自动打开"')
    expect(markup).toContain('aria-label="设置，有新版本"')
    expect(markup).toContain('<i class="v2-nav-dot" title="有新版本" aria-hidden="true" data-testid="nav-settings-update"></i>')
  })

  it('skips the hover sentence when it only repeats the label', () => {
    const markup = sidebar({ update: 'available', updateEntry: { label: '有新版本 v0.2.23', title: '有新版本 v0.2.23', install: false } })
    expect(markup).toMatch(/<button[^>]*aria-label="有新版本 v0\.2\.23"[^>]*data-testid="nav-update"/)
    expect(markup).not.toMatch(/data-testid="nav-update"[^>]*title=/)
    expect(markup).not.toMatch(/<button[^>]*title="有新版本 v0\.2\.23"/)
  })

  it('leaves the sidebar as it was without a new version', () => {
    const markup = sidebar()
    expect(markup).not.toContain('nav-update')
    expect(markup).not.toContain('v2-nav-dot')
    expect(markup).toContain('aria-label="设置"')
  })
})

describe('renderer-v2 shell keyboard landmarks', () => {
  it('does not build command results while the palette is closed', () => {
    const requestedTabs: string[] = []
    renderToStaticMarkup(createElement(Shell, {
      activePage: 'home', platform: 'win', account: { signedIn: true }, children: null,
      adapter: { accountTabVisible: (tab) => { requestedTabs.push(tab); return true } },
    }))
    expect(requestedTabs).toEqual([])
  })

  it('offers a skip link to a focusable main region and a polite page announcement', () => {
    const markup = render()
    expect(markup).toMatch(/<aside[^>]*data-testid="sidebar"[^>]*><a class="v2-skip-link" href="#v2-main"[^>]*>跳到正文<\/a>/)
    expect(markup).toMatch(/<main[^>]*id="v2-main"[^>]*tabindex="-1"/)
    expect(markup).toMatch(/<p class="v2-visually-hidden" role="status" aria-live="polite"[^>]*><\/p>/)
  })
})

function renderAccount(account: Parameters<typeof Shell>[0]['account'], adapter: Parameters<typeof Shell>[0]['adapter'] = {}): string {
  const markup = renderToStaticMarkup(createElement(Shell, { activePage: 'home', platform: 'win', account, adapter, children: null }))
  return markup.slice(markup.indexOf('data-testid="account-entry"'), markup.indexOf('</aside>'))
}

describe('renderer-v2 sidebar account card', () => {
  it('tags a historical account after its name and leaves the default account untagged', () => {
    expect(renderAccount({ signedIn: true, displayName: '星芒用户', sourceTag: '历史账号' })).toContain('data-testid="sidebar-account-tag">历史账号</small>')
    const plain = renderAccount({ signedIn: true, displayName: '星芒用户', balance: '$12.40' })
    expect(plain).not.toContain('sidebar-account-tag')
    expect(plain).not.toContain('星芒账号')
  })

  it('labels the amount 余额 and offers the refresh button only after a read failed', () => {
    const markup = renderAccount({ signedIn: true, displayName: '星芒用户', balance: '$12.40' }, { refreshBalance: () => undefined })
    expect(markup).toContain('<span>余额</span><strong><span class="xm-tabular-nums">$12.40</span></strong>')
    expect(markup).toContain('aria-label="个人中心：星芒用户，余额 $12.40"')
    expect(markup).not.toContain('sidebar-balance-refresh')
    // 充值挪到侧栏那一行，卡片里不再有自己的「充值」「切换账号」键。
    expect(markup).not.toContain('>充值<')
    expect(markup).not.toContain('切换账号')
    const negative = renderAccount({ signedIn: true, displayName: '星芒用户', balance: '-$0.03', balanceAmount: -0.03 })
    expect(negative).toContain('<span>余额</span><strong><span class="xm-tabular-nums">-$0.03</span></strong>')
    const failed = renderAccount({ signedIn: true, displayName: '星芒用户', balance: '$12.40', balanceError: '网络暂时不可用' }, { refreshBalance: () => undefined })
    expect(failed).toContain('data-testid="sidebar-balance-refresh"')
  })

  it('shows the plan, the runway meter and the days line, and turns them amber when money runs low', () => {
    const plenty = renderAccount({ signedIn: true, displayName: '星芒用户', balance: '$80.00', plan: '按量付费', runway: { usableUsd: 80, days: 20, low: false } })
    expect(plenty).toContain('data-testid="sidebar-account-plan"')
    expect(plenty).toContain('<span>按量付费</span>')
    expect(plenty).toContain('style="width:67%"')
    expect(plenty).toContain('data-testid="sidebar-account-days">按近期用量，预计可用 20 天</span>')
    expect(plenty).not.toContain('is-low')
    const low = renderShell({ account: { signedIn: true, displayName: '星芒用户', balance: '$3.00', runway: { usableUsd: 3, days: 2, low: true } } })
    expect(low).toContain('v2-account-entry is-low')
    expect(low).toContain('余额不足，预计可用 2 天')
    // 算不出天数（订阅不限额、最近没用量）就不画进度条和那行小字。
    const unknown = renderAccount({ signedIn: true, displayName: '星芒用户', balance: '$3.00', runway: { usableUsd: 3, days: null, low: true } })
    expect(unknown).not.toContain('v2-account-meter')
    expect(unknown).not.toContain('sidebar-account-days')
  })

  it('names the historical account in the card label', () => {
    expect(renderAccount({ signedIn: true, displayName: '星芒用户', sourceTag: '历史账号', balance: '$1.00' })).toContain('aria-label="个人中心：星芒用户（历史账号），余额 $1.00"')
    expect(renderAccount({ signedIn: true, displayName: '星芒用户' })).toContain('aria-label="个人中心：星芒用户"')
    expect(renderAccount({ signedIn: false })).toContain('aria-label="登录"')
  })

  it('writes a dash with a hint when the balance could not be read, and a placeholder while it is first read', () => {
    const unread = renderAccount({ signedIn: true, displayName: '星芒用户' })
    expect(unread).toContain('title="余额获取失败，请点击刷新重试"')
    expect(unread).toContain('>—</strong>')
    expect(unread).not.toContain('暂未读到</strong>')
    expect(renderAccount({ signedIn: true, displayName: '星芒用户', balanceLoading: true })).toContain('sidebar-balance-placeholder')
  })

  it('shows a blank spinning avatar and a placeholder amount while the saved login is restored', () => {
    const restoring = renderAccount({ signedIn: false, displayName: '正在恢复登录', email: '网络较慢时需稍候', restoring: 'pending' })
    expect(restoring).toContain('data-testid="sidebar-account-placeholder"')
    expect(restoring).toContain('xm-spin')
    expect(restoring).not.toContain('v2-local-avatar')
    expect(restoring).toContain('网络较慢时需稍候')
    expect(restoring).toContain('sidebar-balance-placeholder')
    const retrying = renderAccount({ signedIn: false, displayName: '暂时无法连接，登录状态已保留', email: '将自动重试，无需重新登录', restoring: 'retrying' })
    expect(retrying).toContain('data-testid="sidebar-account-placeholder"')
    expect(retrying).not.toContain('xm-spin')
  })

  it('keeps the signed-out note', () => {
    const markup = renderAccount({ signedIn: false })
    expect(markup).toContain('未登录')
    expect(markup).toContain('登录后自动配密钥')
  })
})

describe('renderer-v2 sidebar pinned navigation', () => {
  // 「更多」里的几页在 v4 各有了去处，「更多」去掉了（第 10 批）。加了画布、视频剪辑以后窗口矮时最下面一组先滚出去，
  // 「充值」跟着看不见，于是它也钉在下面、「设置」上面（「充值改」）。
  it('pins 充值 and Settings outside the scrolling list, with no 更多 left', () => {
    const markup = render()
    const scroll = markup.slice(markup.indexOf('data-testid="sidebar-scroll"'), markup.indexOf('data-testid="sidebar-pinned"'))
    const pinned = markup.slice(markup.indexOf('data-testid="sidebar-pinned"'), markup.indexOf('data-testid="account-entry"'))
    expect(scroll).not.toContain('nav-settings')
    expect(scroll).not.toContain('nav-recharge')
    expect([...pinned.matchAll(/data-testid="nav-([a-z]+)"/g)].map((match) => match[1])).toEqual(['recharge', 'settings'])
    expect(markup).not.toContain('nav-more')
    expect(markup).not.toContain('更多')
  })

  it('names the search by what it does and shows the shortcut of this computer', () => {
    expect(render()).toContain('<span>搜索或跳转</span><kbd>Ctrl K</kbd>')
    expect(renderToStaticMarkup(createElement(Shell, { activePage: 'home', platform: 'mac', account: { signedIn: false }, adapter: {}, children: null }))).toContain('<kbd>⌘ K</kbd>')
  })
})

function renderShell(props: Partial<Parameters<typeof Shell>[0]> = {}): string {
  return renderToStaticMarkup(createElement(Shell, { activePage: 'home', platform: 'win', account: { signedIn: true, displayName: '星芒用户' }, adapter: {}, children: null, ...props }))
}

describe('renderer-v2 v4 sidebar', () => {
  // 0.2.25 起精选、外接工具、技能、插件合成一页「插件」，接在第一组最后，「扩展」小标题跟着没了（扩展合并方案第二版）。
  it('lists the pages in v4 order, with 插件 closing the first group and the last group set off by a line', () => {
    const markup = renderShell()
    const scroll = markup.slice(markup.indexOf('data-testid="sidebar-scroll"'), markup.indexOf('data-testid="sidebar-pinned"'))
    const order = [...scroll.matchAll(/data-testid="nav-([a-z]+)"/g)].map((match) => match[1])
    expect(order).toEqual(['home', 'chat', 'sessions', 'remote', 'extensions', 'tutorial', 'health', 'feedback'])
    expect(scroll).toContain('<span>插件</span>')
    expect(scroll).not.toContain('v2-nav-group-label')
    expect(scroll).toContain('<hr class="v2-nav-separator" aria-hidden="true"/>')
    expect(scroll).toContain('<span>反馈与客服</span>')
    // 聊天、画布、视频剪辑并成一项（融合第 1 步，yoyo 回「融合改」）：侧栏上没有往外开窗口的那一行了。
    expect(scroll).toContain('<span>创作</span>')
    expect(scroll).not.toContain('v2-nav-external')
    expect(scroll).not.toContain('↗')
  })

  it('leaves 充值 out for an account that cannot top up in the app', () => {
    expect(renderShell({ account: { signedIn: true, displayName: '星芒用户', supportsBilling: false } })).not.toContain('data-testid="nav-recharge"')
  })

  it('tags 充值 with 余额低 when the runway is short, and keeps sidebar highlight stable on the account card across account tabs', () => {
    const low = renderShell({ account: { signedIn: true, displayName: '星芒用户', runway: { usableUsd: 3, days: 2, low: true } } })
    expect(low).toContain('aria-label="充值，余额低"')
    expect(low).toContain('data-testid="nav-recharge-low">余额低</small>')
    // 钱包已经是 $0 的不再说「低」，首页顶上那条已经说了是 $0。
    const empty = renderShell({ account: { signedIn: true, displayName: '星芒用户', runway: { usableUsd: 0, days: 0, low: true, empty: true } } })
    expect(empty).toContain('aria-label="充值，余额为零"')
    expect(empty).toContain('data-testid="nav-recharge-low">余额为零</small>')
    expect(empty).toContain('余额已用尽，请充值后使用')
    const recharge = renderShell({ activePage: 'account', accountTab: 'recharge' })
    expect(recharge).toContain('v2-account-entry is-active')
    expect(recharge).not.toMatch(/class="v2-nav-item is-active"[^>]*data-testid="nav-recharge"/)
    expect(renderShell({ activePage: 'account', accountTab: 'overview' })).toContain('v2-account-entry is-active')
    const homeActive = renderShell({ activePage: 'home' })
    expect(homeActive).toMatch(/data-testid="nav-home"[^>]*>[^]*?<span class="v2-nav-active-pill"/)
    expect(homeActive).not.toMatch(/data-testid="nav-settings"[^>]*>[^]*?<span class="v2-nav-active-pill"/)
  })

  it('counts the environment issues on 检查', () => {
    const markup = renderShell({ environment: { tone: 'warn', label: '2 项需要处理', issues: 2 } })
    expect(markup).toContain('aria-label="检查，2 项需要处理"')
    expect(markup).toContain('data-testid="nav-health-issues">2</small>')
    expect(renderShell({ environment: { tone: 'ok', label: '环境正常', issues: 0 } })).not.toContain('nav-health-issues')
  })

  // 「安装卸载」页拆到首页和检查页（第 10 批），侧栏里没有它了。
  it('lists no 安装卸载 entry anywhere in the sidebar', () => {
    expect(renderShell()).not.toContain('data-testid="nav-maintenance"')
    expect(renderShell()).not.toContain('安装卸载')
  })
})

describe('renderer-v2 v4 top bar', () => {
  it('says where you are: the page, or 个人中心 and its tab', () => {
    expect(renderShell()).toContain('data-testid="window-titlebar"><strong>首页</strong></div>')
    expect(renderShell({ activePage: 'account', accountTab: 'recharge' })).toContain('data-testid="window-titlebar">个人中心<span aria-hidden="true">/</span><strong>充值订阅</strong></div>')
  })

  it('shows the theme key only when it can switch, and the other theme’s icon', () => {
    expect(renderShell()).not.toContain('shell-theme-toggle')
    const dark = renderShell({ theme: 'dark', adapter: { toggleTheme: () => undefined } })
    expect(dark).toContain('aria-label="切换深浅色"')
    expect(dark).toContain('lucide-sun')
    expect(renderShell({ theme: 'light', adapter: { toggleTheme: () => undefined } })).toContain('lucide-moon')
  })

  it('keeps announcements and help as icon buttons, and tells whether the announcement box is open', () => {
    const markup = renderShell({ unread: true, announcementOpen: true })
    expect(markup).toMatch(/aria-label="公告"[^>]*aria-expanded="true"[^>]*data-testid="announcement-open"/)
    expect(markup).toContain('<span class="v2-unread"></span>')
    expect(markup).toContain('aria-label="帮助与客服"')
    expect(markup).not.toContain('>帮助与客服</')
    expect(renderShell({ account: { signedIn: true, displayName: '星芒用户', supportsAnnouncements: false } })).not.toContain('announcement-open')
  })
})

describe('renderer-v2 v4 status bar', () => {
  function bar(props: Partial<Parameters<typeof Shell>[0]> = {}) {
    const markup = renderShell(props)
    return markup.slice(markup.indexOf('data-testid="shell-statusbar"'))
  }

  it('lists the environment, Node.js, the tools installed and the version with its update state', () => {
    const markup = bar({ environment: { tone: 'ok', label: '环境正常', issues: 0, node: 'Node.js 24.11.0' }, installedCount: 3, version: '0.2.19', update: 'available' })
    expect(markup).toContain('data-testid="statusbar-node">Node.js 24.11.0</span>')
    expect(markup).toContain('data-testid="statusbar-tools">已装 3 个工具</button>')
    expect(markup).toContain('data-testid="statusbar-version">v0.2.19 · 有新版本</button>')
    // 下好了不说「重启后更新」：缩在托盘的人关窗口不算重启（「侧栏改」第 3 条）。
    expect(bar({ version: '0.2.19', update: 'ready' })).toContain('v0.2.19 · 新版本已下载，点击安装')
    expect(bar({ version: '0.2.19' })).toContain('>v0.2.19</button>')
  })

  it('says 网络正常 with the country, and the line while game acceleration runs', () => {
    expect(bar({ network: { region: 'outside-mainland-china', countryCode: 'jp', publicIp: '203.0.113.9', checkedAt: '2026-10-15T00:00:00.000Z', error: null } })).toContain('网络正常 · 日本')
    expect(bar({ accelerationLine: '东京 2' })).toContain('加速中 · 东京 2')
  })

  it('shows 遥控中 only while a phone remote channel is on', () => {
    expect(bar({ remoteActive: true })).toMatch(/data-testid="statusbar-remote"[^>]*>.*遥控中<\/button>/)
    expect(bar({ remoteActive: true })).not.toContain('手机遥控')
    expect(bar()).not.toContain('statusbar-remote')
  })
})

describe('renderer-v2 status bar account label', () => {
  function statusbar(account: { signedIn: boolean; displayName?: string; email?: string }): string {
    const markup = renderToStaticMarkup(createElement(Shell, { activePage: 'home', platform: 'mac', account, adapter: {}, children: null }))
    return markup.slice(markup.indexOf('data-testid="shell-statusbar"'))
  }

  it('says the same thing as the sidebar card while a saved login waits for a retry', () => {
    // 开机恢复联不上时左下角写「暂时无法连接，登录状态已保留」，状态栏不能同时写「未登录」。
    const markup = statusbar({ signedIn: false, displayName: '暂时无法连接，登录状态已保留', email: '将自动重试，无需重新登录' })
    expect(markup).toContain('暂时无法连接，登录状态已保留')
    expect(markup).not.toContain('未登录')
  })

  it('keeps 未登录 and 已登录 for the plain states', () => {
    expect(statusbar({ signedIn: false })).toContain('未登录')
    expect(statusbar({ signedIn: true, displayName: '星芒用户' })).toContain('已登录 星芒用户')
  })
})

describe('renderer-v2 sidebar pages per computer', () => {
  it('drops game acceleration from the sidebar when this computer has none (Linux)', () => {
    const linux = renderToStaticMarkup(createElement(Shell, {
      activePage: 'home',
      platform: 'linux',
      account: { signedIn: true, displayName: '星芒用户' },
      adapter: { pageVisible: (page) => page !== 'acceleration' },
      children: null,
    }))
    expect(linux).not.toContain('data-testid="nav-acceleration"')
    expect(linux).toContain('data-testid="nav-health"')
    expect(linux).toContain('data-testid="nav-home"')
    expect(linux).toContain('data-testid="nav-tutorial"')
  })

  it('keeps every page when nothing says otherwise', () => {
    const markup = renderShell()
    for (const id of ['home', 'chat', 'sessions', 'remote', 'extensions', 'recharge', 'tutorial', 'health', 'feedback', 'settings']) expect(markup).toContain(`data-testid="nav-${id}"`)
    for (const id of ['featured', 'mcp', 'skills', 'plugins']) expect(markup).not.toContain(`data-testid="nav-${id}"`)
  })

  // 融合第 1 步：「聊天」「画布 ↗」「视频剪辑」三项换成「创作」一项，画布项目和视频都在那一页左边那一列里。
  it('has one 创作 entry where chat, the canvas and the video studio used to be', () => {
    const markup = renderShell()
    expect(markup).toMatch(/data-testid="nav-chat"[^>]*>[^]*?<span>创作<\/span>/)
    expect(markup).not.toContain('data-testid="nav-canvas"')
    expect(markup).not.toContain('data-testid="nav-video"')
    for (const gone of ['<span>聊天</span>', '<span>画布</span>', '<span>视频剪辑</span>']) expect(markup).not.toContain(gone)
  })

  // 游戏加速、备份、更新并进了设置（v4 批09），安装卸载拆到首页和检查页（第 10 批）。
  it('leaves the pages that moved elsewhere out of the sidebar', () => {
    const markup = renderShell()
    for (const id of ['acceleration', 'backups', 'updates', 'maintenance']) expect(markup).not.toContain(`data-testid="nav-${id}"`)
  })

  // #1104 第 12 条：第二步讲的是首页的工具卡片，开在别的页上就先不放。
  it('shows the interface tour only on the home page', () => {
    expect(renderShell({ tourOpen: true })).toContain('data-testid="shell-guide-tip"')
    for (const activePage of ['chat', 'account', 'settings'] as const) expect(renderShell({ tourOpen: true, activePage })).not.toContain('data-testid="shell-guide-tip"')
  })
})

describe('command palette shortcut hints', () => {
  it('shows the same Ctrl/Cmd number the app shortcut launches, per platform', () => {
    const open = (tool: string) => ({ key: `tool:openTool:${tool}`, group: 'tool' as const, label: tool, page: 'home' as const, action: 'openTool' as const, tool })
    expect(commandShortcutHint(open('claude'), 'win')).toBe('Ctrl+1')
    expect(commandShortcutHint(open('codexDesktop'), 'win')).toBe('Ctrl+3')
    expect(commandShortcutHint(open('grok'), 'mac')).toBe('⌘4')
    // Linux has no Codex desktop, so Grok moves up to 3.
    expect(commandShortcutHint(open('grok'), 'linux')).toBe('Ctrl+3')
    expect(commandShortcutHint(open('gemini'), 'win')).toBeUndefined()
    expect(commandShortcutHint(open('opencode'), 'win')).toBeUndefined()
  })
})

describe('Raycast command palette helpers and Arc background task capsule', () => {
  it('parses > action and / page prefixes cleanly', () => {
    expect(parseCommandPrefix('充值')).toEqual({ mode: 'all', term: '充值' })
    expect(parseCommandPrefix('> 检查')).toEqual({ mode: 'action', term: '检查' })
    expect(parseCommandPrefix('＞深色')).toEqual({ mode: 'action', term: '深色' })
    expect(parseCommandPrefix('/ 设置')).toEqual({ mode: 'page', term: '设置' })
    expect(parseCommandPrefix('／创作')).toEqual({ mode: 'page', term: '创作' })
  })

  it('deduplicates overlapping recharge results, prioritizes core empty entries, and filters by prefix', () => {
    const empty = prepareCommandPaletteResults(searchCommands(''), '', [])
    const actions = empty.filter((item) => item.group === 'action')
    expect(actions[0]?.key).toBe('action:recharge')
    expect(actions[actions.length - 1]?.key).toBe('action:log')
    const pages = empty.filter((item) => item.group === 'page')
    expect(pages.slice(0, 4).map((item) => item.page)).toEqual(['home', 'chat', 'extensions', 'settings'])

    const rechargeHits = prepareCommandPaletteResults(searchCommands('充值'), '充值', [])
    expect(rechargeHits.some((item) => item.key === 'action:recharge')).toBe(true)
    expect(rechargeHits.some((item) => item.key === 'account:recharge')).toBe(false)

    const subscriptionHits = prepareCommandPaletteResults(searchCommands('充值 订阅'), '充值 订阅', [])
    expect(subscriptionHits.some((item) => item.key === 'account:recharge')).toBe(true)

    const onlyPages = prepareCommandPaletteResults(searchCommands('设置'), '/ 设置', [])
    expect(onlyPages.length).toBeGreaterThan(0)
    expect(onlyPages.every((item) => item.group === 'page')).toBe(true)

    const onlyActions = prepareCommandPaletteResults(searchCommands('检查'), '> 检查', [])
    expect(onlyActions.length).toBeGreaterThan(0)
    expect(onlyActions.every((item) => item.group === 'action' || item.group === 'tool')).toBe(true)
  })

  it('highlights matching query substrings case-insensitively without altering text content', () => {
    const parts = highlightCommandParts('打开 Claude Code', 'claude')
    expect(parts).toEqual([
      { text: '打开 ', hit: false },
      { text: 'Claude', hit: true },
      { text: ' Code', hit: false },
    ])
    expect(parts.map((part) => part.text).join('')).toBe('打开 Claude Code')
  })

  it('shows the Arc background task capsule only when work runs on another page', () => {
    expect(describeBackgroundCapsule([], 'home')).toBeNull()
    expect(describeBackgroundCapsule(['chat'], 'chat')).toBeNull()
    expect(describeBackgroundCapsule(['chat'], 'home')).toEqual({
      label: 'AI 正在生成内容',
      count: 1,
      page: 'chat',
    })
    expect(describeBackgroundCapsule(['chat', 'video-compose'], 'settings')).toEqual({
      label: '正在合成视频成片 · 等 2 项',
      count: 2,
      page: 'chat',
    })
  })

  it('keeps stale below-required downloads out of Shell status bar and sidebar', () => {
    const staleDownloaded: UpdateSnapshot = {
      phase: 'downloaded',
      currentVersion: '1.0.0',
      availableVersion: '1.0.2',
      requiredVersion: '1.0.3',
      releaseName: null,
      releaseNotesText: null,
      checkedAt: null,
      progress: null,
      error: null,
      development: false,
      rollback: false,
    }
    const staleHtml = renderToStaticMarkup(createElement(Shell, {
      activePage: 'home',
      platform: 'win',
      version: '1.0.0',
      account: { signedIn: true, displayName: '星芒用户' },
      adapter: {},
      update: shellUpdateIndicator(staleDownloaded),
      updateEntry: updateSidebarEntry(staleDownloaded),
      children: null,
    }))
    expect(staleHtml).not.toContain('新版本已下载，点击安装')
    expect(staleHtml).not.toContain('有新版本')
    expect(staleHtml).not.toContain('data-testid="nav-update"')
    expect(staleHtml).toContain('v1.0.0')

    const lowered = { ...staleDownloaded, requiredVersion: null }
    const readyHtml = renderToStaticMarkup(createElement(Shell, {
      activePage: 'home',
      platform: 'win',
      version: '1.0.0',
      account: { signedIn: true, displayName: '星芒用户' },
      adapter: {},
      update: shellUpdateIndicator(lowered),
      updateEntry: updateSidebarEntry(lowered),
      children: null,
    }))
    expect(readyHtml).toContain('新版本已下载，点击安装')
    expect(readyHtml).toContain('data-testid="nav-update"')
  })
})
