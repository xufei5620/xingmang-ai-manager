import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createSamplePhoneService } from '../../fixtures/phone'
import type { UiDomainApis, XingmangUiBridgeApi } from '../bridge'
import { HostApp } from '../HostApp'
import { createInitialHostState } from '../host-state'
import { readyHostPages } from './define'
import { phonePage } from './PhoneHostPage'
import * as registry from './registry'

const signedIn = { ...createInitialHostState(), phase: 'signed-in' as const, siteId: 'xm' as const, authenticated: true, accountName: '示例', accountUserId: 7, sessionRevision: 4 }

function render(readyDomains: readonly string[], forSession = vi.fn((_revision: number | null) => ({ remoteControl: createSamplePhoneService().service }) as unknown as UiDomainApis)) {
  const bridge = { domains: { list: async () => ({ ok: true, data: { ready: readyDomains, failed: [] } }), forSession } } as unknown as XingmangUiBridgeApi
  return {
    forSession,
    html: renderToStaticMarkup(<HostApp bridge={bridge} pages={[phonePage]} initialState={signedIn} initialReadyDomains={readyDomains} initialPageId="phone" />),
  }
}

describe('phone host page', () => {
  it('is registered and needs the remote control domain', () => {
    expect(Object.values(registry)).toContain(phonePage)
    expect(readyHostPages([phonePage], [])).toEqual([])
    expect(readyHostPages([phonePage], ['remoteControl'])).toEqual([phonePage])
  })

  it('has no entry and cannot be opened before the domain is connected', () => {
    const { html } = render([])
    expect(html).toContain('想做什么，交给星芒')
    expect(html).not.toContain('phone-page')
    expect(html).not.toContain('手机遥控')
  })

  it('opens with the domain bound to the sign-in on screen', () => {
    const { html, forSession } = render(['remoteControl'])
    expect(html).toContain('phone-page')
    expect(html).toContain('返回首页')
    expect(forSession).toHaveBeenCalledWith(4)
  })
})
