import { describe, expect, it } from 'vitest'
import { createResultStream, readResultText } from './answer-block'

const id = 'a1b2c3d4e5f6'
const receipt = '[[XM-' + id + '\n{"summary":"简短说明"}\nXM-' + id + ']]'

describe('marked manuscripts', () => {
  it('keeps all consecutive streamed paragraphs when the writer omits both markers', () => {
    const stream = createResultStream()
    stream.append('a', '查资料')
    stream.append('b', '开头', true)
    stream.append('c', '中间')
    stream.append('d', '结尾')
    expect(stream.read(id, '结尾')).toBe('开头\n中间\n结尾')
  })

  it('preserves the start and the truncation notice for an oversized unmarked answer', () => {
    const stream = createResultStream()
    stream.append('a', '开头' + '中'.repeat(28_000))
    stream.append('b', receipt)
    const text = stream.read(id, receipt)
    expect(text.startsWith('开头中')).toBe(true)
    expect(text).toMatch(/已截断）$/)
  })

  it('keeps the marked draft across another interruption without resending a repeated full copy', () => {
    const stream = createResultStream()
    stream.append('a', '第二段')
    expect(stream.interrupted(id, '第一段')).toBe('第一段\n第二段')
    expect(stream.read(id, '[XM正文]\n第一段\n第二段\n第三段', '第一段\n第二段')).toBe('第一段\n第二段\n第三段')
  })

  it('keeps an unmarked draft after the last tool and joins only a new tail', () => {
    const stream = createResultStream()
    stream.append('intro', '先查资料')
    stream.append('a', '[XM步骤 1]\n    开', true)
    stream.append('a', '头')
    stream.append('b', '中间')
    const draft = stream.interrupted(id)
    expect(draft).toBe('    开头\n中间')
    const next = createResultStream()
    expect(next.read(id, '结尾', draft)).toBe('    开头\n中间\n结尾')
    expect(next.read(id, '    开头\n中间\n结尾', draft)).toBe('    开头\n中间\n结尾')
    expect(next.read(id, '[XM正文]\n新的全文', draft)).toBe('新的全文')
  })

  it('does not turn steps or receipts into drafts or discard a draft on an empty interruption', () => {
    const stream = createResultStream()
    stream.append('a', '[XM步骤 1]\n' + receipt)
    expect(stream.interrupted(id)).toBeUndefined()
    expect(stream.interrupted(id, '开头')).toBe('开头')
    const empty = createResultStream()
    empty.append('a', '[XM正文]\n')
    expect(empty.interrupted(id, '开头')).toBe('开头')
  })

  it('does not lose the second paragraph when completion only carries the receipt', () => {
    const stream = createResultStream()
    stream.append('a', '[XM正文]\n开头')
    stream.append('b', '结尾')
    expect(stream.read(id, receipt)).toBe('开头\n结尾')
  })

  it('keeps the first inline receipt and its metadata out of a repeated delivery', () => {
    expect(readResultText('成稿' + receipt + '\n' + receipt, id)).toBe('成稿')
  })

  it('extracts text after a misplaced leading receipt without copying the receipt', () => {
    expect(readResultText(receipt + '\n[XM正文]\n  甲\n[XM正文]\n乙', id)).toBe('  甲\n乙')
  })

  it('finds the manuscript after a very long introduction even if its mark straddles chunks', () => {
    const stream = createResultStream()
    stream.append('a', '前言'.repeat(18_000) + '\n[XM')
    stream.append('a', '正文]\n正文甲')
    stream.append('b', '正文乙')
    stream.append('c', receipt)
    expect(readResultText(receipt, id, stream.beforeLast())).toBe('正文甲\n正文乙')
  })

  it('does not lose an unmarked paragraph to a late tool event within the same message', () => {
    const stream = createResultStream()
    stream.append('a', '第一句')
    stream.append('a', '第二句', true)
    stream.append('b', receipt)
    expect(readResultText(receipt, id, stream.beforeLast())).toBe('第一句第二句')
  })
})
