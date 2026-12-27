import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { cleanRecognizedText, joinSpokenText, limitTranscript, maximumTranscriptLength, textAfter } from './spoken-text'

describe('spoken text', () => {
  it.each([
    ['你好', '世界', '你好世界'],
    ['打开 Codex', '看一下', '打开 Codex看一下'],
    ['open the', 'file', 'open the file'],
    ['hello', ', world', 'hello, world'],
    ['今天。', 'OK', '今天。OK'],
    ['', '你好', '你好'],
    ['你好', '', '你好'],
  ])('joins %j and %j', (before, next, expected) => {
    expect(joinSpokenText(before, next)).toBe(expected)
  })

  it.each([
    ['今天天气很好。', '今天天气。', '很好。'],
    ['今天，天气很好', '今天天气。', '很好'],
    ['今天天气，很好。', '今天天气。', '很好。'],
    ['open the file.', 'Open the', ''],
    ['open the file.', 'open the.', 'file.'],
    ['今天天气。', '今天天气，', ''],
    ['今天天气', '明天天气', ''],
    ['今天', '今天天气', ''],
    ['今天天气', '', '今天天气'],
    ['今天天气，很好', '今天天气', '，很好'],
    ['open the file.', 'open the', 'file.'],
    ['一共3.5元。', '一共3。', '5元。'],
  ])('finds in %j what comes after %j', (whole, before, expected) => {
    expect(textAfter(whole, before)).toBe(expected)
  })

  it.each([
    ['一共3.5元。', '一共3'],
    ['气温-5度。', '气温'],
    ['涨了5%左右', '涨了5'],
  ])('keeps the sign that belongs to the number in %j when it was cut after %j', (whole, before) => {
    expect(joinSpokenText(before, textAfter(whole, before))).toBe(whole)
  })

  it('removes recognizer markers and control characters', () => {
    expect(cleanRecognizedText('<|zh|><|NEUTRAL|><|Speech|> 帮我\u0000看\n看 ')).toBe('帮我 看 看')
    expect(cleanRecognizedText('1 < 2 并且 3 > 2')).toBe('1 < 2 并且 3 > 2')
  })

  it('never cuts a character in half', () => {
    const limited = limitTranscript(`${'a'.repeat(maximumTranscriptLength - 1)}𠮷𠮷`)
    expect(limited).toBe('a'.repeat(maximumTranscriptLength - 1))
  })

  it('never lets a control character through, whatever the recognizer returns, with random inputs', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary' }), (text) => {
      expect(cleanRecognizedText(text)).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    }))
  })
})
