import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { parseProductBook, safeProductText } from './product-project'

describe('product project storage boundary', () => {
  it('fails closed on unknown records, incompatible formats and excessive payloads', () => {
    expect(parseProductBook(null)).toEqual({ version: 1, current: '', items: [] })
    const empty = { version: 1, current: '', items: [] }
    for (const extra of [{ version: 2 }, { current: 'missing' }, { items: [null] }, { attachments: [] }, { items: Array(100).fill({}) }]) {
      expect(() => parseProductBook(JSON.stringify({ ...empty, ...extra }))).toThrow()
    }
    expect(() => parseProductBook(' '.repeat(2_100_000) + JSON.stringify(empty))).toThrow()
    fc.assert(fc.property(fc.jsonValue(), value => {
      expect(() => parseProductBook(JSON.stringify({ ...empty, unknown: value }))).toThrow()
    }))
  })
  it('rejects paths, embedded image data, credential patterns and controls while keeping specifications', () => {
    for (const input of [String.raw`C:\shop\test.png`, '/tmp/a.png', String.raw`\\share\folder`, 'file:///bad',
      'data:image/png;base64,AAAA', 'https://example.invalid/', 'a'.repeat(150), 'token=sample-placeholder', 'foo\0bar']) {
      expect(safeProductText(input)).toBe(false)
    }
    for (const input of ['A-35 / 500 mL', '米白 · 304 不锈钢\n高 18 cm', '直径 7.5cm，保持 1:1', '棉/麻']) expect(safeProductText(input)).toBe(true)
  })
})
