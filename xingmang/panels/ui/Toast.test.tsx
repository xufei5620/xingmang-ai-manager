import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createToastQueue, dismissToast, emptyToastLine, receiveToast, shortenQuotedNames, Toast } from './Toast'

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

  it('shows anything newer at once when nothing would be lost', () => {
    const saved = { key: 1, text: '已保存' }
    const copied = { key: 2, text: '已复制' }
    const undo = { key: 3, text: '已删除', actionLabel: '撤销' }
    const newerUndo = { key: 4, text: '画布已删除', actionLabel: '撤销' }
    expect([saved, copied].reduce(receiveToast, emptyToastLine)).toEqual({ shown: copied, waiting: [] })
    expect([saved, undo].reduce(receiveToast, emptyToastLine).shown).toBe(undo)
    expect([undo, newerUndo].reduce(receiveToast, emptyToastLine).shown).toBe(newerUndo)
  })

  it('keeps both important notices ahead of a routine success while giving undo priority', () => {
    const first = { key: 1, text: '请确认账号来源', important: true }
    const second = { key: 2, text: '文件夹为只读', important: true }
    const success = { key: 3, text: '已打开 Codex' }
    const undo = { key: 4, text: '画布已删除', actionLabel: '撤销' }
    const line = [first, second, success].reduce(receiveToast, emptyToastLine)
    expect(line).toEqual({ shown: first, waiting: [second, success] })
    const interrupted = receiveToast(line, undo)
    expect(interrupted.shown).toBe(undo)
    expect(dismissToast(interrupted)).toEqual(line)
    expect([undo, first, second].reduce(receiveToast, emptyToastLine)).toEqual({ shown: undo, waiting: [first, second] })
    expect([first, success, second].reduce(receiveToast, emptyToastLine)).toEqual(line)
  })

  it('expires only the originating notices, even behind undo or when the next customer sees the same words', () => {
    const visible: Array<string | undefined> = []
    const queue = createToastQueue((toast) => visible.push(toast?.text))
    const watchers = new Set<() => void>()
    function until(remove: () => void) {
      watchers.add(remove)
      return () => watchers.delete(remove)
    }
    queue.show({ text: '已删除', actionLabel: '撤销' })
    queue.show({ text: '请确认账号来源', important: true, until })
    queue.show({ text: '请确认账号来源' })
    queue.show({ text: '文件夹为只读', important: true, until })
    const old = [...watchers]
    for (const remove of old) remove()
    expect(watchers.size).toBe(0)
    expect(visible.at(-1)).toBe('已删除')
    queue.dismiss(1)
    expect(visible.at(-1)).toBe('请确认账号来源')
    queue.show({ text: '文件夹为只读', important: true, until })
    for (const remove of old) remove()
    queue.dismiss(3)
    expect(visible.at(-1)).toBe('文件夹为只读')
    queue.dispose()
    expect(watchers.size).toBe(0)
  })
})
