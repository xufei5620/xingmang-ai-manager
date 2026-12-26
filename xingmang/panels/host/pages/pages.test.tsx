import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { UiResult, UiUnsubscribe } from '../../../core/index'
import type { UiDomainApi, UiDomainApis, XingmangUiBridgeApi } from '../bridge'
import { HostApp } from '../HostApp'
import { createInitialHostState } from '../host-state'
import { defineHostPage, readyHostPages, type HostPageProps } from './define'
import { resolveOpenFeatures } from './open-features'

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
  const bridge = { domains: { list: async () => ({ ok: true, data: ['example'] }), forSession } } as unknown as XingmangUiBridgeApi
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
