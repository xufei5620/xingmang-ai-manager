import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { historySummary, invitedSummary, nobodyYetSummary } from '../../fixtures/invite'
import { InvitePage } from './InvitePage'
import type { InviteState } from './types'

function doNothing() {}
async function doNothingLater() {}

function draw(state: InviteState): string {
  return renderToStaticMarkup(
    <InvitePage
      back={{ label: '首页', onBack: doNothing }}
      dark={false}
      name="Alex"
      balance={128.5}
      state={state}
      onCopyCode={doNothing}
      onCopyLink={doNothing}
      onCopyImage={doNothingLater}
      onSaveImage={doNothingLater}
      onImageFailed={doNothing}
      onTransfer={async () => ({ status: 'done' })}
      onTransferLost={doNothing}
      onReload={doNothing}
    />,
  )
}

/** 按钮上的字对应的那个按钮是不是灰的。 */
function isDisabled(markup: string, words: string): boolean {
  const button = [...markup.matchAll(/<button[^>]*>.*?<\/button>/g)].find(([html]) => html.includes(words))
  if (!button) throw new Error(`no button: ${words}`)
  return /^<button[^>]*\sdisabled=""/.test(button[0])
}

describe('invite page', () => {
  it('shows the code, the rebate and what can be transferred', () => {
    const markup = draw({ status: 'ready', summary: invitedSummary })
    expect(markup).toContain('XMAI2026')
    expect(markup).toContain('好友充值后，您可获得 10% 返利')
    expect(markup).toContain('$12.00')
    expect(isDisabled(markup, '转入余额')).toBe(false)
    expect(markup).toContain('返利规则')
    expect(markup).not.toContain('邀请记录')
  })

  it('does not pretend to know anything before the account has been read', () => {
    const markup = draw({ status: 'loading' })
    expect(markup).not.toContain('$0.00')
    expect(markup).not.toContain('0 人')
    expect(isDisabled(markup, '复制邀请链接')).toBe(true)
    expect(isDisabled(markup, '复制图片')).toBe(true)
    expect(markup).not.toMatch(/\d% 返利/)
  })

  it('offers to read again when reading failed', () => {
    expect(isDisabled(draw({ status: 'failed' }), '重新读取')).toBe(false)
    expect(draw({ status: 'failed' })).toContain('暂时读不到邀请数据')
    const message = '账号已变化，请重新打开这一页'
    const markup = draw({ status: 'failed', message })
    expect(markup).toContain(message)
    expect(markup).not.toContain('暂时读不到邀请数据')
    expect(isDisabled(markup, '重新读取')).toBe(false)
    expect(isDisabled(markup, '复制邀请链接')).toBe(true)
  })

  it('does not name a percentage when the server did not give one', () => {
    const markup = draw({ status: 'ready', summary: { ...invitedSummary, rebatePercent: null } })
    expect(markup).toContain('好友充值后，您可获得返利')
    expect(markup).toContain('每笔充值到账后计入返利')
    expect(markup.replace(/<[^>]*>/g, ' ')).not.toMatch(/\d%/)
  })

  it('lists invited friends only when the account has records', () => {
    const markup = draw({ status: 'ready', summary: historySummary })
    expect(markup).toContain('邀请记录')
    expect(markup).toContain('12 月 18 日 注册')
    expect(draw({ status: 'ready', summary: { ...historySummary, records: [] } })).toContain('返利规则')
  })

  it('has nothing to transfer before the first friend tops up', () => {
    const markup = draw({ status: 'ready', summary: nobodyYetSummary })
    expect(isDisabled(markup, '暂无返利')).toBe(true)
    expect(markup).toContain('已邀请 0 位好友')
  })
})
