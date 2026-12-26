import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { alipayApp, confirmOrders, enteredOrders, inventoryApp, missingRows } from '../../fixtures/desktop-control'
import { BlockedAppCard, DesktopRequestCard, MissingValuesForm } from './DesktopCards'
import { OperationBar } from './OperationOverlay'

const nothing = () => undefined

function bar(operation: Parameters<typeof OperationBar>[0]['operation']): string {
  return renderToStaticMarkup(<OperationBar operation={operation} provider={{ name: 'DeepSeek', logo: 'deepseek' }} appName="进销存" onPause={nothing} onResume={nothing} onStop={nothing} onConfirm={nothing} />)
}

describe('desktop control cards', () => {
  it('names the app and warns that mouse and keyboard are taken before asking', () => {
    const html = renderToStaticMarkup(<DesktopRequestCard requestId="1" app={inventoryApp} task="录入 40 笔出库单。" onAllowOnce={nothing} onAllowAlways={nothing} onRefuse={nothing} />)
    expect(html).toContain('允许操作“进销存”？')
    expect(html).toContain('操作时会占用鼠标和键盘')
    for (const label of ['允许本次', '始终允许', '不允许']) expect(html).toContain(label)
    expect(html).not.toMatch(/autofocus/i)
  })

  it('offers no way to allow a payment app', () => {
    const html = renderToStaticMarkup(<BlockedAppCard app={alipayApp} kind="payment" continueLabel="继续录入" onContinue={nothing} />)
    expect(html).toContain('无法操作“支付宝”')
    expect(html).not.toContain('允许本次')
    expect(html).not.toContain('始终允许')
  })

  it('drops the submit button once every missing value is filled in', () => {
    const form = (filled: boolean) => renderToStaticMarkup(<MissingValuesForm rows={missingRows.map((row) => ({ ...row, filled }))} submitLabel="补录" onSubmit={nothing} onNothingFilled={nothing} />)
    expect(form(false)).toContain('aria-label="第 17 行商品编号"')
    expect(form(true)).not.toContain('<button')
  })
})

describe('the bar on top of the customer desktop', () => {
  it('always has a way to stop, whatever it is doing', () => {
    expect(bar({ status: 'running', progress: enteredOrders(12) })).toContain('停止')
    expect(bar({ status: 'paused', progress: enteredOrders(12) })).toContain('停止')
    expect(bar(confirmOrders)).toContain('不提交')
  })

  it('names the button after what will happen, not a generic yes', () => {
    expect(bar({ status: 'confirming', kind: 'pay', question: '付款 86 元？' })).toContain('>付款<')
    expect(bar({ status: 'confirming', kind: 'delete', question: '删除 2 条记录？' })).toContain('>删除<')
  })
})
