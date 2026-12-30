import { describe, expect, it } from 'vitest'
import { addToDraft, fitToDraft, maximumDraftLength } from './composer-draft'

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

  it('keeps the kept draft untouched when the joined words would no longer be saved', () => {
    const draft = '首页写了一半的十六个字还没有发出去'
    const room = maximumDraftLength - draft.length - 2
    expect(fitToDraft(draft, '长'.repeat(room))).toHaveLength(maximumDraftLength)
    expect(fitToDraft(draft, '长'.repeat(room + 1))).toBeNull()
    expect(fitToDraft('长'.repeat(maximumDraftLength + 5), '  ')).toHaveLength(maximumDraftLength + 5)
  })
})
