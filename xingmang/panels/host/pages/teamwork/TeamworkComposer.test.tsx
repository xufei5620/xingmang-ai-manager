import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TeamworkComposer } from './TeamworkComposer'

const props = { prompt: '补充要求', canStop: true, onTextChange() {}, onPasteFiles() {}, onSend() {}, onStop() {} }

describe('teamwork follow-up composer', () => {
  it('allows typing while a receipt is pending without turning the send button into a stop button', () => {
    for (const text of ['', '下一句']) {
      const page = renderToStaticMarkup(<TeamworkComposer {...props} text={text} sending />)
      expect(page).toContain('正在发送')
      expect(page).toContain('aria-label="发送" disabled')
      expect(page).not.toContain('aria-label="停止"')
      expect(page).not.toMatch(/<textarea[^>]*(disabled|readOnly)/)
    }
  })

  it('shows a failed local save even if the attempted edit was clearing the field', () => {
    const page = renderToStaticMarkup(<TeamworkComposer {...props} text="" draftNotice="本机草稿未能清空" />)
    expect(page).toContain('role="status"')
    expect(page).toContain('本机草稿未能清空')
  })
})
