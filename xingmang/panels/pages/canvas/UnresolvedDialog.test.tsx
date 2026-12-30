import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { OverlayRootContext } from '../../ui/Popover'
import { UnresolvedDialog } from './UnresolvedDialog'

// 弹窗画在另一层里，没有页面环境时那一层不存在：换成就地画。
vi.mock('react-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-dom')>(),
  createPortal: (children: ReactNode) => children,
}))

function render(failed?: boolean, charged?: boolean): string {
  return renderToStaticMarkup(
    <OverlayRootContext.Provider value={{} as HTMLElement}>
      <UnresolvedDialog failed={failed} charged={charged} onCancel={vi.fn()} onStartNew={vi.fn()} />
    </OverlayRootContext.Provider>,
  )
}

describe('the question before paying twice', () => {
  it('does not ask the customer to check a picture already proved to be charged', () => {
    const charged = render(false, true)
    expect(charged).toContain('上一次已扣费，再生成一次？')
    expect(charged).toContain('重新生成会再扣一次费用')
    expect(charged).not.toMatch(/可能已|还没核对|查询结果|用量明细/)
  })

  it('points at the check while the earlier result is unclear', () => {
    expect(render()).toContain('可以先点它上面的“查询结果”，查询不会再扣；重新生成会再扣一次费用。')
  })

  it('sends the customer to the usage details when the earlier one failed, and never calls it free', () => {
    const failed = render(true)
    expect(failed).toContain('<h2>上一次可能已经扣费，再生成一次？</h2>')
    expect(failed).toContain('上一次没有做成')
    expect(failed).toContain('请先到用量明细核对。重新生成会再扣一次费用。')
    expect(failed).not.toMatch(/查询结果|已退款|没有扣费|未扣费/)
  })
})
