import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { allFeatures } from '../fixtures/open-features'
import { sidebarAccount } from '../fixtures/shell'
import { AccountMenu } from './AccountMenu'
import type { OpenFeatures } from './features'

function doNothing() {}

function render(openFeatures: OpenFeatures, showBalance = false): string {
  return renderToStaticMarkup(
    <AccountMenu
      openFeatures={openFeatures}
      account={sidebarAccount}
      showBalance={showBalance}
      rewardLabel="可用返利 ¥12.00"
      updateLabel="1.0.1 可更新"
      themeChoice="light"
      onThemeChange={doNothing}
      onOpen={doNothing}
      onSwitchAccount={doNothing}
      onSignOut={doNothing}
    />,
  )
}

function readRows(html: string): string[] {
  return [...html.matchAll(/<span class="xm-nowrap">([^<]*)<\/span>/g)].map(([, label = '']) => label)
}

describe('account menu', () => {
  it('lists everything in order once it is all open, with the balance only where the sidebar cannot show it', () => {
    expect(readRows(render(allFeatures))).toEqual(['订阅套餐', '用量明细', '订单发票', '邀请好友', '设置', '帮助与客服', '版本更新', '退出登录'])
    expect(readRows(render(allFeatures, true))[0]).toBe('余额充值')
  })

  it('always keeps the appearance and signing out, and drops a card with nothing left in it', () => {
    const html = render(new Set(), true)
    expect(readRows(html)).toEqual(['退出登录'])
    expect(html).toContain('aria-label="外观"')
    expect(html).toContain('Alex')
    expect(html).not.toContain('title="切换账号"')
    expect(html.match(/xm-popover-card/g)).toHaveLength(2)
    expect(render(allFeatures).match(/xm-popover-card/g)).toHaveLength(3)
  })
})
