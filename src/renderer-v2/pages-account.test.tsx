import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { V2Bridge } from './types'
import { AccountPage, AccountTabBar, accountBackCopy } from './pages-account'

describe('AccountTabBar', () => {
  it('renders the shared sliding underline tabs with all account section labels and aria wiring', () => {
    const html = renderToStaticMarkup(createElement(AccountTabBar, {
      tabs: ['overview', 'usage', 'keys', 'recharge', 'security', 'invite'],
      value: 'recharge',
      onChange: () => undefined,
    }))
    expect(html).toContain('class="xm-tabs"')
    expect(html).not.toContain('xm-tabs-pill')
    expect(html).toContain('class="xm-choice-indicator"')
    expect(html).toContain('role="tablist"')
    expect(html).toContain('aria-label="个人中心分区"')
    expect(html).toContain('data-testid="account-tabs"')
    expect(html).toMatch(/class="is-active"[^>]*aria-selected="true"[^>]*aria-controls="v2-account-panel-recharge"[^>]*>充值订阅<\/button>/)
    expect(html).toMatch(/aria-selected="false"[^>]*>账号概览<\/button>/)
    expect(html).toMatch(/aria-selected="false"[^>]*>邀请返利<\/button>/)
  })
})

describe('AccountPage back button label', () => {
  const stubApi = {} as unknown as V2Bridge

  it('defaults to 回首页 when backLabel is omitted or blank and honours custom source labels', () => {
    expect(accountBackCopy()).toEqual({ label: '回首页', ariaLabel: '返回首页' })
    expect(accountBackCopy('   ')).toEqual({ label: '回首页', ariaLabel: '返回首页' })
    expect(accountBackCopy('返回创作')).toEqual({ label: '返回创作', ariaLabel: '返回创作' })

    const defaultHtml = renderToStaticMarkup(createElement(AccountPage, { api: stubApi, onBack: () => undefined }))
    expect(defaultHtml).toContain('data-testid="account-back"')
    expect(defaultHtml).toContain('title="回首页"')
    expect(defaultHtml).toContain('aria-label="返回首页"')
    expect(defaultHtml).toContain('>回首页</button>')

    const customHtml = renderToStaticMarkup(createElement(AccountPage, { api: stubApi, onBack: () => undefined, backLabel: '返回创作' }))
    expect(customHtml).toContain('data-testid="account-back"')
    expect(customHtml).toContain('title="返回创作"')
    expect(customHtml).toContain('aria-label="返回创作"')
    expect(customHtml).toContain('>返回创作</button>')
  })
})
