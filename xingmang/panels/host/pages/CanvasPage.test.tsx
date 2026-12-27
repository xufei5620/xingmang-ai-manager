import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { UiDomainApis, XingmangUiBridgeApi } from '../bridge'
import { HostApp } from '../HostApp'
import { createInitialHostState } from '../host-state'
import { canvasPage } from './CanvasPage'

function render(change: Partial<ReturnType<typeof createInitialHostState>>, readyDomains: readonly string[] = ['canvas', 'storage']): string {
  const bridge = { domains: { list: async () => ({ ok: true, data: { ready: ['canvas'], failed: [] } }), forSession: vi.fn(() => ({ canvas: {}, storage: {} }) as unknown as UiDomainApis) } } as unknown as XingmangUiBridgeApi
  return renderToStaticMarkup(
    <HostApp bridge={bridge} pages={[canvasPage]} initialState={{ ...createInitialHostState(), ...change }} initialReadyDomains={readyDomains} initialPageId="canvas" />,
  )
}

const signedIn = { phase: 'signed-in' as const, siteId: 'xm' as const, authenticated: true, accountName: '示例', accountUserId: 7, sessionRevision: 4 }

describe('canvas host page', () => {
  it('has no entry before the main process has the canvas and the folder it is stored in ready', () => {
    expect(render(signedIn, [])).not.toContain('无限画布')
    expect(render(signedIn, ['canvas'])).not.toContain('无限画布')
  })

  it('shows no tools while the last sign-in is still being restored', () => {
    const html = render({ phase: 'restoring', restoringMessage: '网络恢复后会自动登录' })
    expect(html).toContain('连上后自动登录')
    expect(html).not.toContain('生成图片')
  })

  it('shows no tool before it is known which ones work', () => {
    const html = render(signedIn)
    expect(html).toContain('全部画布')
    for (const label of ['生成图片', '商品套图', '生成视频', '高清放大', '提示词库', '画布模板']) expect(html).not.toContain(label)
  })
})
