import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { dismissToast, emptyToastLine, receiveToast, shortenQuotedNames, Toast } from './Toast'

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

  it('keeps an undo until it goes away, then shows what came meanwhile one after the other', () => {
    const undo = { key: 1, text: '画布已删除', actionLabel: '撤销' }
    const first = { key: 2, text: '没有存上' }
    const second = { key: 3, text: '没有读到' }
    const line = [undo, first, second, { key: 4, text: '没有存上' }].reduce(receiveToast, emptyToastLine)
    expect(line).toEqual({ shown: undo, waiting: [first, second] })
    const next = dismissToast(line)
    expect(next).toEqual({ shown: first, waiting: [second] })
    const last = { key: 5, text: '已保存' }
    expect(receiveToast(next, last)).toEqual({ shown: first, waiting: [second, last] })
    expect(receiveToast(next, { key: 6, text: '没有存上' })).toBe(next)
    expect(dismissToast(dismissToast(next))).toEqual(emptyToastLine)
  })

  it('drops expired notices even while they are waiting behind an unrelated action', () => {
    const owner = new AbortController()
    const undo = { key: 1, text: '画布已删除', actionLabel: '撤销' }
    const failed = { key: 2, text: '保存失败', signal: owner.signal }
    const saved = { key: 3, text: '已保存' }
    const line = [undo, failed, saved].reduce(receiveToast, emptyToastLine)
    owner.abort()
    expect(dismissToast(line)).toEqual({ shown: saved, waiting: [] })
    expect(receiveToast(line, { ...undo, signal: owner.signal })).toBe(line)
  })

  it('shows anything newer at once when nothing would be lost', () => {
    const saved = { key: 1, text: '已保存' }
    const copied = { key: 2, text: '已复制' }
    const undo = { key: 3, text: '已删除', actionLabel: '撤销' }
    const newerUndo = { key: 4, text: '画布已删除', actionLabel: '撤销' }
    expect([saved, copied].reduce(receiveToast, emptyToastLine)).toEqual({ shown: copied, waiting: [] })
    expect([saved, undo].reduce(receiveToast, emptyToastLine).shown).toBe(undo)
    expect([undo, newerUndo].reduce(receiveToast, emptyToastLine).shown).toBe(newerUndo)
  })
})
