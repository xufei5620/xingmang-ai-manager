import { describe, expect, it } from 'vitest'
import { addToDraft } from './composer-draft'

describe('home draft', () => {
  it('fills an empty box and never replaces what the customer has written', () => {
    expect(addToDraft('', ' 画一只纸鹤 ')).toBe('画一只纸鹤')
    expect(addToDraft(' \n', '画一只纸鹤')).toBe('画一只纸鹤')
    expect(addToDraft('帮我写一封信，', '画一只纸鹤')).toBe('帮我写一封信，\n\n画一只纸鹤')
    expect(addToDraft('帮我写一封信', ' ')).toBe('帮我写一封信')
  })

  it('does not add the same words twice in a row', () => {
    const once = addToDraft('帮我写一封信', '画一只纸鹤')
    expect(addToDraft(once, '画一只纸鹤')).toBe(once)
    expect(addToDraft('画一只纸鹤', '画一只纸鹤')).toBe('画一只纸鹤')
  })
})
