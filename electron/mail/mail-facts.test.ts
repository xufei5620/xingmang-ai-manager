import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { buildDraftParts, maskUnknownFacts, numbersDiffer } from './mail-facts'

const mail = '计划为 12 间客房统一更换，共需 40 只。请在 1 月 5 日前报价，周五也可以。电话 138 0013 8000。'

/** 空写成 [价格]，方便对照。 */
function show(draft: string, sources: readonly string[] = [mail]): string {
  return buildDraftParts(draft, sources).map((part) => part.kind === 'text' ? part.text : `[${part.label}]`).join('')
}

describe('buildDraftParts', () => {
  it('keeps what the mail or the customer said, however it is written', () => {
    for (const draft of ['40 只可以做。', '四十只可以做。', '４０ 个都有。', '1 月 5 日前给您报价。', '5 日前给您。', '周五给您。', '请打 13800138000。', '12 间都换。']) expect(show(draft), draft).toBe(draft)
    expect(show('单价 58 元。', [mail, '单价 58'])).toBe('单价 58 元。')
    expect(show('We can do January 5.')).toBe('We can do January 5.')
  })

  it('empties every kind of fact nobody mentioned', () => {
    expect(show('单价 888 元。')).toBe('单价 [价格]。')
    expect(show('total $888, fine')).toBe('total [价格], fine')
    expect(show('一共五千八百元。')).toBe('一共[价格]。')
    expect(show('1 月 20 日前送达。')).toBe('[日期]前送达。')
    expect(show('2027 年 1 月 5 日前送达。')).toBe('[日期]前送达。')
    expect(show('下午 3 点见。')).toBe('[日期]见。')
    expect(show('明天给您。')).toBe('[日期]给您。')
    expect(show('可以做 60 只。')).toBe('可以做 [数量]。')
    expect(show('打 13900139000。')).toBe('打 [电话]。')
    expect(show('寄到幸福路 18 号 3 楼。')).toContain('[地址]')
    expect(show('转到 6222 0212 3456 7890 123。')).toBe('转到 [账号]。')
    expect(show('我的微信号是 abc_12345。')).toBe('我的[账号]。')
    expect(show('写到 a@b.test。')).toBe('写到 [账号]。')
    expect(show('见 https://example.invalid/pay。')).toBe('见 [链接]。')
    expect(show('见 example.invalid。')).toBe('见 [链接]。')
  })

  it('does not let a number stand in for something else', () => {
    expect(show('每只 40 元。')).toBe('每只 [价格]。')
    expect(show('1 月 12 日。')).toBe('[日期]。')
  })

  it('turns the blanks the model left into blanks, with an id each', () => {
    const parts = buildDraftParts('单价 {{价格}} 元，{{日期}} 前送到 XX，电话 ____。', [mail])
    expect(parts.flatMap((part) => part.kind === 'blank' ? [part.blank] : [])).toEqual(['price', 'date', 'quantity', 'quantity'])
    const ids = parts.flatMap((part) => part.kind === 'blank' ? [part.blankId] : [])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('makes one blank out of a date and time next to each other', () => {
    expect(show('2027 年 3 月 8 日 14:30 见')).toBe('[日期] 见')
  })

  it('never leaves an unknown digit in the draft', () => {
    const pieces = fc.array(fc.oneof(fc.constantFrom('元', '只', '月', '日', ' ', '，', '¥', '$', '{{', '}}', '点', '号', '路', '.', '-', '第', '@', 'a'), fc.nat(99_999).map(String), fc.string({ maxLength: 4 })), { maxLength: 30 }).map((parts) => parts.join(''))
    fc.assert(fc.property(pieces, (draft) => {
      const parts = buildDraftParts(draft, [])
      const text = parts.map((part) => part.kind === 'text' ? part.text : '').join('')
      expect(text.length).toBeLessThanOrEqual(draft.length)
      for (const [digits] of text.matchAll(/\d{2,}/g)) expect(draft).toMatch(new RegExp(`[a-z.]${digits}|${digits}\\.`, 'i'))
    }), { numRuns: 600 })
  })

  it('stays quick on input made to be slow', () => {
    const started = performance.now()
    for (const part of ['1', '1 ', '一', 'a.', 'a@', '1,', '路1', '{{', '___', '1 a ']) buildDraftParts(part.repeat(Math.floor(6_000 / part.length)), [part.repeat(Math.floor(4_000 / part.length))])
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

describe('maskUnknownFacts', () => {
  it('marks what the Chinese meaning made up', () => {
    const sources = ['We need permission to print the four photos by January 5.']
    expect(maskUnknownFacts('同意在 1 月 5 日前使用四张照片，费用 500 元。', sources)).toBe('同意在 1 月 5 日前使用四张照片，费用 （价格待填）。')
  })
})

describe('numbersDiffer', () => {
  it('compares amounts and forgives month names', () => {
    expect(numbersDiffer('by January 5, 9,600 yuan', '1 月 5 日前，9600 元')).toBe(false)
    expect(numbersDiffer('9,600 yuan', '9,800 元')).toBe(true)
    expect(numbersDiffer('hello', '你好 3 位')).toBe(true)
  })
})
