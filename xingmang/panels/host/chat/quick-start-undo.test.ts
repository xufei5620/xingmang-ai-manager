import { describe, expect, it } from 'vitest'
import { buildQuickStart } from './quick-start-undo'

describe('home quick start', () => {
  it('offers nothing to undo for a blank draft or a sequence of untouched suggestions', () => {
    const first = buildQuickStart(' \n ', '第一张')
    expect(first.draft).toBeUndefined()
    expect(buildQuickStart(first.prompt, '第二张', first).draft).toBeUndefined()
  })

  it('keeps one original draft across repeated clicks instead of restoring the last suggestion', () => {
    const draft = '  第一行\n第二行  '
    const first = buildQuickStart(draft, '第一张')
    const second = buildQuickStart(first.prompt, '第二张', first)
    expect(second.draft).toBe(draft)
    expect(buildQuickStart(second.prompt, second.prompt, second).draft).toBe(draft)
    expect(buildQuickStart(second.prompt, draft, second).draft).toBeUndefined()
  })

  it('protects the latest words even if they match a card the customer did not click', () => {
    const first = buildQuickStart('旧内容', '第一张')
    expect(buildQuickStart('我补了一句', '第二张', first).draft).toBe('我补了一句')
    expect(buildQuickStart('第一张', '第二张').draft).toBe('第一张')
    expect(buildQuickStart('第一张', '第一张').draft).toBeUndefined()
  })
})
