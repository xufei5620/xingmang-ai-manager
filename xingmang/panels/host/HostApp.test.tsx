import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createFakeBridge } from './fake-bridge'
import { HostApp } from './HostApp'
import { createInitialHostState, expireSession, type HostUiState } from './host-state'
import { defineHostPage, type HostPage } from './pages/define'
import { tellAboutPage, type WorksApi } from './works/HostWork'
import * as works from './works/use-works'

const signedIn: HostUiState = { ...createInitialHostState(), platform: 'windows', phase: 'signed-in', accountName: '客户甲', authenticated: true, accountUserId: 7, siteId: 'xm', sessionRevision: 1, balance: '2.50' }

function draw(initialState: HostUiState, initialPageId?: 'home' | 'history'): string {
  return renderToStaticMarkup(<HostApp bridge={createFakeBridge().bridge} initialState={initialState} initialPageId={initialPageId} />)
}

describe('panels 1.0 host entry', () => {
  it('shows neither the login page nor the app before the sign-in is known', () => {
    const html = draw({ ...createInitialHostState(), platform: 'windows' })
    expect(html).not.toContain('想做什么，交给星芒')
    expect(html).not.toContain('xm-sidebar')
    expect(html).toContain('aria-label="关闭"')
  })

  it('shows no sidebar when signed out', () => {
    const html = draw({ ...signedIn, phase: 'signed-out', accountUserId: null, siteId: null })
    expect(html).not.toContain('想做什么，交给星芒')
    expect(html).not.toContain('客户甲')
  })

  it('shows the real account and none of the sample data', () => {
    const html = draw({ ...signedIn, maximized: true })
    expect(html).toContain('想做什么，交给星芒')
    expect(html).toContain('客户甲')
    expect(html).toContain('2.50')
    expect(html).toContain('aria-label="还原"')
    expect(html).not.toContain('Alex')
    expect(html).not.toContain('杭州')
    expect(html).not.toContain('陶艺课预约')
  })

  it('hides every entry that is not connected yet', () => {
    const html = draw(signedIn)
    expect(html).toContain('历史对话')
    for (const label of ['应用中心', '灵感广场', '自动任务', '技能插件', '智能编程', 'AI 智能体', '语音输入']) expect(html).not.toContain(label)
  })

  it('offers the app center only once an app in it is open, and lists that app under my apps', () => {
    const page = (id: 'apps' | 'mail', label: string): HostPage => ({ id, requires: ['appCenter'], entry: { label, icon: 'mail-open' }, render: () => <p>{label}</p> })
    const drawPages = (pages: readonly HostPage[]) => renderToStaticMarkup(
      <HostApp bridge={createFakeBridge().bridge} initialState={signedIn} pages={pages} initialReadyDomains={['appCenter']} />,
    )
    expect(drawPages([page('apps', '应用中心')])).not.toContain('应用中心')
    const html = drawPages([page('apps', '应用中心'), page('mail', '邮件汇报')])
    expect(html).toContain('应用中心')
    expect(html.split('>邮件汇报<')).toHaveLength(2)
    expect(html).not.toContain('智能编程')
  })

  it('says the AI list is still being read instead of asking the customer to choose', () => {
    expect(draw(signedIn)).toContain('正在读取可用的 AI')
  })

  it('opens the history page', () => {
    expect(draw(signedIn, 'history')).not.toContain('想做什么，交给星芒')
  })

  it('leaves visible and queued work notices behind when switching to the canvas, without losing undo', () => {
    const added = ['visible', 'queued', 'internet'].map((id) => ({ id, title: id, kind: 'web' as const, inSidebar: true }))
    const snapshot = vi.spyOn(works, 'useWorks').mockReturnValue({
      api: {} as WorksApi, overview: { status: 'ready', data: { added, recent: [], recentUnavailable: false } }, reload() {},
    })
    const pages = [defineHostPage({ id: 'canvas', requires: [], Page: () => <p>画布内容</p> })]
    try {
      for (const { id } of added) {
        const { bridge } = createFakeBridge()
        const queued = id === 'queued'
        const notice = id === 'internet' ? '网页里引用了网上的内容' : '填写的内容只保存在这台电脑上'
        // 静态渲染不运行 effect。沿着同一份外壳状态，依次走侧栏、作品打开时的提醒和切回画布。
        let step = 0
        function VisitWork() {
          const host = HostApp({ bridge, initialState: signedIn, initialPageId: 'canvas', pages })
          const shell = host.props.children // 公告暂停层里的 AppShell
          const { sidebar, children, toast, onToastDismiss } = shell.props
          const page = children.props.children.props.children.props.children.props.draw()
          switch (step++) {
            case 0:
              if (queued) page.props.showToast({ text: '画布已删除', actionLabel: '撤销' })
              sidebar.onNavigate(`work:${id}`)
              break
            case 1:
              expect(page.props.workId).toBe(id)
              tellAboutPage(id, id === 'internet', page.props.showToast)
              break
            case 2:
              expect(toast?.text).toContain(queued ? '画布已删除' : notice)
              sidebar.onNavigate('canvas')
              break
            case 3:
              if (queued) {
                expect(toast?.actionLabel).toBe('撤销')
                onToastDismiss()
              }
          }
          return shell
        }
        const html = renderToStaticMarkup(<VisitWork />)
        expect(html).toContain('画布内容')
        expect.soft(html.includes(notice), id).toBe(false)
      }
    } finally {
      snapshot.mockRestore()
    }
  })

  it('keeps the page and asks for the password when the sign-in expires', () => {
    const html = draw(expireSession(signedIn, null), 'history')
    expect(html).toContain('客户甲')
    expect(html).toContain('历史对话')
  })

  it('holds back the pages that need an account until the sign-in is back, and only those', () => {
    const restoring: HostUiState = { ...signedIn, phase: 'restoring', authenticated: false, accountUserId: null, siteId: null, sessionRevision: null }
    const pages: HostPage[] = [
      defineHostPage({ id: 'mail', requires: [], Page: () => <p>要账号的内容</p> }),
      defineHostPage({ id: 'help', requires: [], worksSignedOut: true, Page: () => <p>这台电脑的内容</p> }),
    ]
    const open = (state: HostUiState, id: 'mail' | 'help') => renderToStaticMarkup(<HostApp bridge={createFakeBridge().bridge} initialState={state} pages={pages} initialPageId={id} />)
    expect(open(restoring, 'mail')).toContain('正在恢复登录')
    const offline = open({ ...restoring, restoringMessage: '连不上' }, 'mail')
    expect(offline).toContain('连上后自动登录')
    expect(offline).not.toContain('要账号的内容')
    expect(open({ ...restoring, restoringMessage: '连不上' }, 'help')).toContain('这台电脑的内容')
    expect(open(signedIn, 'mail')).toContain('要账号的内容')
  })

  it('tells the customer when the last sign-in is waiting for the network', () => {
    const html = draw({ ...signedIn, phase: 'restoring', accountName: '正在登录', accountUserId: null, balance: null, restoringMessage: '网络恢复后会自动登录' })
    expect(html).toContain('连上后自动登录')
    expect(html).toContain('正在登录')
    expect(html).not.toContain('正在读取可用的 AI')
    expect(html).not.toContain('正在读取余额')
    expect(html.match(/>重试</g)).toHaveLength(2)
  })
})
