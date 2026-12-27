import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { UiResult, UiUnsubscribe } from '../../../core/index'
import type { UiDomainApi, UiDomainApis, XingmangUiBridgeApi } from '../bridge'
import { HostApp } from '../HostApp'
import { createInitialHostState } from '../host-state'
import { failedSettingsPages, type HostSettingsPage } from '../settings/define'
import * as shippedSettings from '../settings/registry'
import { defineHostPage, failedHostPages, readyHostPages, type HostPage, type HostPageProps } from './define'
import { resolveOpenFeatures } from './open-features'
import * as shippedPages from './registry'

interface ExampleDomainService {
  listItems(): Promise<UiResult<readonly string[], 'READ_FAILED'>>
  subscribe(listener: (event: { readonly type: 'changed'; readonly sessionRevision: number }) => void): UiUnsubscribe
}

declare module '../bridge' {
  interface UiDomainApis { readonly example: UiDomainApi<ExampleDomainService> }
}

function ExamplePage({ domains, signedIn }: HostPageProps<'example'>) {
  void domains.example.listItems()
  return <div data-testid="example-page">{signedIn ? '已登录' : '未登录'}</div>
}

const examplePage = defineHostPage({
  id: 'mail',
  requires: ['example'],
  entry: { label: '示例邮件', icon: 'mail' },
  Page: ExamplePage,
})

function createBridge() {
  const listItems = vi.fn(async () => ({ ok: true as const, data: [] }))
  const forSession = vi.fn((_revision: number | null) => ({ example: { listItems, subscribe: () => () => undefined } }) as unknown as UiDomainApis)
  const bridge = { domains: { list: async () => ({ ok: true, data: { ready: ['example'], failed: [] } }), forSession } } as unknown as XingmangUiBridgeApi
  return { bridge, forSession, listItems }
}

const signedInState = { ...createInitialHostState(), phase: 'signed-in' as const, siteId: 'xm' as const, authenticated: true, accountName: '示例', accountUserId: 7, sessionRevision: 4 }

describe('host pages', () => {
  it('opens a page only when every domain it needs is connected', () => {
    expect(readyHostPages([examplePage], [])).toEqual([])
    expect(readyHostPages([examplePage], ['example'])).toEqual([examplePage])
    expect([...resolveOpenFeatures([])]).toEqual(['history', 'recharge'])
    expect(resolveOpenFeatures([examplePage]).has('mail')).toBe(true)
  })

  it('orders pages like the sidebar design, not by export name', () => {
    const pages = (['mail', 'skills', 'help', 'automations', 'history'] as const).map((id) => ({ ...examplePage, id }))
    expect(readyHostPages(pages, ['example']).map(({ id }) => id)).toEqual(['history', 'automations', 'skills', 'mail', 'help'])
  })

  it('shows no entry for a page whose domain is not connected, even when asked to open it', () => {
    const { bridge } = createBridge()
    const html = renderToStaticMarkup(<HostApp bridge={bridge} pages={[examplePage]} initialState={signedInState} initialPageId="mail" />)
    expect(html).not.toContain('示例邮件')
    expect(html).not.toContain('example-page')
    expect(html).toContain('想做什么，交给星芒')
  })

  it('keeps the entry of a page whose domain failed to start and says what to do', () => {
    const { bridge, listItems } = createBridge()
    const html = renderToStaticMarkup(<HostApp bridge={bridge} pages={[examplePage]} initialState={signedInState} initialFailedDomains={['example']} initialPageId="mail" />)
    expect(html).toContain('aria-label="示例邮件"')
    expect(html).toContain('示例邮件暂时打不开')
    expect(html).toContain('请重新打开星芒，还不行请联系客服')
    expect(html).toContain('重新打开星芒')
    expect(html).toContain('联系客服')
    expect(html).not.toContain('去官网充值')
    expect(listItems).not.toHaveBeenCalled()
  })

  it('never brings out a page that is closed on purpose, even when something else it needs has failed', () => {
    const page = { ...examplePage, requires: ['example', 'closed'] }
    expect(failedHostPages([page], [], ['example'], () => <i />)).toEqual([])
    expect(failedHostPages([page], [], [], () => <i />)).toEqual([])
    expect(failedHostPages([page], ['closed'], ['example'], () => <i />)).toHaveLength(1)
    const { bridge } = createBridge()
    const html = renderToStaticMarkup(<HostApp bridge={bridge} pages={[page]} initialState={signedInState} initialFailedDomains={['example']} initialPageId="mail" />)
    expect(html).not.toContain('示例邮件')
    expect(html).not.toContain('暂时打不开')
  })

  it('names every shipped page the way its entry does', () => {
    const { bridge } = createBridge()
    const names = { agents: 'AI 智能体', messages: '消息中心', invite: '邀请好友', teamwork: '多 AI 分工', skills: '技能插件', canvas: '无限画布' } as const
    for (const [id, name] of Object.entries(names)) {
      const page = Object.values<HostPage>(shippedPages).find((candidate) => candidate.id === id)!
      const html = renderToStaticMarkup(<HostApp bridge={bridge} initialState={signedInState} initialFailedDomains={page.requires} initialPageId={page.id} />)
      expect(html, id).toMatch(new RegExp(`<h1>${name} ?暂时打不开</h1>`))
    }
  })

  it('keeps the settings sections of a domain that failed to start, and none of one that is closed on purpose', () => {
    const sections = Object.values<HostSettingsPage>(shippedSettings)
    const explain = () => <i />
    expect(failedSettingsPages(sections, [], ['payments'], explain).map(({ section }) => section).sort()).toEqual(['recharge', 'subscription'])
    expect(failedSettingsPages(sections, [], [], explain)).toEqual([])
    expect(failedSettingsPages(sections, [], ['updates'], explain)).toEqual([])
    // 没登录也打得开的那几页，没起来时照样打得开。
    expect(failedSettingsPages(sections, ['settings'], ['updates'], explain)).toMatchObject([{ section: 'updates', worksSignedOut: true }])
  })

  it('hands the page the domains bound to the sign-in on screen', () => {
    const { bridge, forSession, listItems } = createBridge()
    const html = renderToStaticMarkup(
      <HostApp bridge={bridge} pages={[examplePage]} initialState={signedInState} initialReadyDomains={['example']} initialPageId="mail" />,
    )
    expect(html).toContain('示例邮件')
    expect(html).toContain('已登录')
    expect(html).not.toContain('想做什么，交给星芒')
    expect(forSession).toHaveBeenCalledWith(4)
    expect(listItems).toHaveBeenCalledOnce()
  })
})
