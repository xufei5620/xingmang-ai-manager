import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { cleanRecognizedText, joinSpokenText, limitTranscript, maximumTranscriptLength } from './spoken-text'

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
