import fc from 'fast-check'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import { closeUnfinished, splitMarkdown } from './markdown-chunks'

function render(text: string): string {
  return renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, text)).replace(/>\s+</g, '><').trim()
}

describe('splitting an answer into independent parts', () => {
  it('splits paragraphs but not code, lists, or their continuation', () => {
    expect(splitMarkdown('一\n\n二')).toHaveLength(2)
    expect(splitMarkdown('```py\na\n\nb\n```\n\n二')).toHaveLength(2)
    expect(splitMarkdown('1. 一\n\n2. 二\n\n   续')).toHaveLength(1)
    expect(splitMarkdown('[a][1]\n\n二\n\n[1]: https://example.com')).toHaveLength(1)
  })

  it.each([
    ['backticks', '```md\n[1]: https://example.com\n```\n\n结尾', 3],
    ['tildes and CRLF', '~~~md\r\n[1]: https://example.com\r\n~~~\r\n\r\n结尾', 3],
    ['an unfinished longer fence', '````md\n```\n\n[1]: https://example.com', 2],
  ] as const)('keeps splitting around reference examples inside %s', (_kind, example, count) => {
    const text = '[文档][1]\n\n' + example
    const chunks = splitMarkdown(text)
    expect(chunks).toHaveLength(count)
    expect(chunks.map(render).join('')).toBe(render(text))
  })

  it('keeps real reference definitions after a code block with their links', () => {
    const text = '[文档][1]\n\n```md\n[1]: https://example.com/sample\n```\n\n[1]: https://example.com/real'
    expect(splitMarkdown(text)).toEqual([text])
    expect(render(text)).toContain('href="https://example.com/real"')
    expect(splitMarkdown('[文档][a b]\n\n[a\nb]: https://example.com')).toHaveLength(1)
  })

  it('looks exactly like the unsplit answer, with random inputs', () => {
    const line = fc.constantFrom('', '', '文字 **粗** `码`', '# 标题', '- 项', '1. 序', '  续行', '    缩进', '```', '```py', '~~~', '````', '> 引用', '---', '| a | b |', '|---|---|', '| 1 | 2 |', '* 点', '<b>x</b>', '[a]: https://example.com')
    fc.assert(fc.property(fc.array(line, { maxLength: 14 }), (lines) => {
      const text = lines.join('\n')
      expect(splitMarkdown(text).map(render).join('')).toBe(render(text))
    }), { numRuns: 1500 })
  })
})

describe('the part that is still being written', () => {
  it('never shows bare backticks or pipes', () => {
    expect(closeUnfinished('说明\n``')).toBe('说明')
    expect(render(closeUnfinished('| 客户 | 订'))).toContain('<th>订</th>')
    expect(render(closeUnfinished('| 客户 | 订单 |\n|--'))).toContain('<th>订单</th>')
    expect(render(closeUnfinished('| 客户 | 订单 |\n|---|---:|\n| 木南'))).toContain('木南')
    expect(closeUnfinished('|')).toBe('')
  })

  it('leaves pipes inside an open code block alone', () => {
    const code = '```sh\ncat a.txt \\\n| sort'
    expect(closeUnfinished(code)).toBe(code)
    expect(closeUnfinished('```\n|')).toBe('```\n|')
    expect(closeUnfinished('```\n| a | b |\n``')).toBe('```\n| a | b |')
    expect(closeUnfinished('```\n| a |\n```\n| 客户')).toContain('| --- |')
  })

  it('shows a table from its first cell on, at every point of being written', () => {
    const table = '| 客户 | 订单 |\n|:---|---:|\n| 木南花艺 | 38 |\n| 青山窑 | 31 |'
    for (let length = 1; length <= table.length; length += 1) {
      expect(render(closeUnfinished(table.slice(0, length))), table.slice(0, length)).not.toContain('|')
    }
  })
})
