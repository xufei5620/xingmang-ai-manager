import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { shortenQuotedNames, Toast } from './Toast'

const longName = `${'第三季度各门店销售明细汇总'.repeat(8)}.xlsx`

describe('Toast', () => {
  it('shortens the middle of a long file name, so its ending and the reason stay readable', () => {
    expect(shortenQuotedNames(`“${longName}”超过 512 KB。请将文件放入项目文件夹，再让 AI 读取。`))
      .toBe('“第三季度各门店销售明细汇总第三季度各门店销售明细…店销售明细汇总.xlsx”超过 512 KB。请将文件放入项目文件夹，再让 AI 读取。')
    expect(renderToStaticMarkup(<Toast message={{ text: `“${longName}”没有内容。` }} onDismiss={() => undefined} />)).toContain('.xlsx”没有内容。')
  })

  it('leaves names that fit, and words outside quotes, as they are', () => {
    for (const text of ['已复制', '“周报.xlsx”没有内容。', `“${'a'.repeat(40)}”没有内容。`, longName]) expect(shortenQuotedNames(text)).toBe(text)
  })

  it('never cuts an emoji in half', () => {
    expect(shortenQuotedNames(`“${'😀'.repeat(41)}”`)).toBe(`“${'😀'.repeat(24)}…${'😀'.repeat(12)}”`)
  })
})
