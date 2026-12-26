import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { UiDomainApis, XingmangUiBridgeApi } from '../bridge'
import { HostApp } from '../HostApp'
import { createInitialHostState } from '../host-state'
import { createFakeCanvas } from './canvas/canvas-api.test-support'
import { canvasPage } from './CanvasPage'

function render(change: Partial<ReturnType<typeof createInitialHostState>>, readyDomains: readonly string[] = ['canvas']): string {
  const { service } = createFakeCanvas()
  const bridge = { domains: { list: async () => ({ ok: true, data: ['canvas'] }), forSession: vi.fn(() => ({ canvas: service }) as unknown as UiDomainApis) } } as unknown as XingmangUiBridgeApi
  return renderToStaticMarkup(
    <HostApp bridge={bridge} pages={[canvasPage]} initialState={{ ...createInitialHostState(), ...change }} initialReadyDomains={readyDomains} initialPageId="canvas" />,
  )
}

const signedIn = { authenticated: true, accountName: '示例', accountUserId: 7, sessionRevision: 4 }

describe('canvas host page', () => {
  it('has no entry before the main process has the canvas ready', () => {
    expect(render(signedIn, [])).not.toContain('无限画布')
  })

  it('asks a signed-out customer to sign in and shows no tools', () => {
    const html = render({})
    expect(html).toContain('登录后使用无限画布')
    expect(html).not.toContain('生成图片')
  })

  it('shows no tool before it is known which ones work', () => {
    const html = render(signedIn)
    expect(html).toContain('全部画布')
    for (const label of ['生成图片', '商品套图', '生成视频', '高清放大', '提示词库', '画布模板']) expect(html).not.toContain(label)
  })
})
