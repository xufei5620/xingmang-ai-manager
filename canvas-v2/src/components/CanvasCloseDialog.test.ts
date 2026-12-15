import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CanvasCloseDialog } from './CanvasCloseDialog'

describe('CanvasCloseDialog', () => {
  it('says a submitted clip is still charged and comes back into the project library on its own', () => {
    const html = renderToStaticMarkup(createElement(CanvasCloseDialog, { phase: 'confirm', onChoose: () => undefined, onCancel: () => undefined }))
    expect(html).toContain('<p>停止本地任务不会取消已提交的视频，服务端仍会生成并扣费。已提交的视频会自动取回，存入本项目素材库。</p>')
    expect(html).not.toContain('任务记录')
  })
})
