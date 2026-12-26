import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { OverlayRootContext } from '../../ui/Popover'
import { OwnKeyDialog } from './OwnKeyDialog'

// 弹窗画在另一层里，没有页面环境时那一层不存在：换成就地画。
vi.mock('react-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-dom')>(),
  createPortal: (children: ReactNode) => children,
}))

function render(replacing: boolean) {
  return renderToStaticMarkup(
    <OverlayRootContext.Provider value={{} as HTMLElement}>
      <OwnKeyDialog toolName="Codex" replacing={replacing} onSave={vi.fn()} onClose={vi.fn()} />
    </OverlayRootContext.Provider>,
  )
}

describe('own key dialog', () => {
  it('starts with an empty hidden field, also when a key was saved before', () => {
    for (const replacing of [false, true]) {
      const markup = render(replacing)
      expect(markup).toContain('type="password"')
      expect(markup).toContain('value=""')
    }
    expect(render(true)).toContain('更换 API Key')
    expect(render(false)).toContain('保存后不能再查看，只能更换')
  })
})
