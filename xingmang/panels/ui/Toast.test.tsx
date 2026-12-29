import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createToastQueue, dismissToast, emptyToastLine, readingMilliseconds, receiveToast, shortenQuotedNames, Toast, type ToastLine } from './Toast'

const longName = `${'第三季度各门店销售明细汇总'.repeat(8)}.xlsx`

describe('Toast', () => {
  it('keeps undo beside a stop action on the same adoption notice', () => {
    const stop = { text: '已保存', actionLabel: '停下其他 AI', onAction: () => undefined }
    const both = { ...stop, secondaryAction: { label: '撤销', onAction: () => undefined } }
    const html = renderToStaticMarkup(<Toast message={both} onDismiss={() => undefined} />)
    expect(html).toContain('>停下其他 AI</button>')
    expect(html).toContain('>撤销</button>')
    expect(readingMilliseconds(both)).toBeGreaterThan(readingMilliseconds(stop))
  })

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

  it('stays longer when there is more to read or something to press, but never for good', () => {
    const undo = { text: '画布已删除', actionLabel: '撤销' }
    expect(readingMilliseconds({ text: '已复制' })).toBe(4200)
    expect(readingMilliseconds(undo)).toBeGreaterThan(readingMilliseconds({ text: undo.text }))
    expect(readingMilliseconds({ text: '字'.repeat(40) })).toBe(7000)
    expect(readingMilliseconds({ text: '字'.repeat(20), detail: '字'.repeat(20) })).toBe(7000)
    expect(readingMilliseconds({ text: '字'.repeat(500), detail: '字'.repeat(500) })).toBe(12_000)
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

  it('keeps each action in arrival order even when labels and notices are identical', () => {
    const result: string[] = []
    let shown: ToastLine['shown']
    const queue = createToastQueue((message) => { shown = message })
    queue.show({ text: '没有存上', actionLabel: '重新保存', important: true, onAction: () => result.push('save') })
    queue.show({ text: '已复制' })
    queue.show({ text: '已删除', actionLabel: '撤销', onAction: () => result.push('first') })
    queue.show({ text: '请核对账号', important: true })
    queue.show({ text: '已删除', actionLabel: '撤销', onAction: () => result.push('second') })
    queue.show({ text: '订单已保留', actionLabel: '继续支付', onAction: () => result.push('pay') })
    for (const key of [1, 3, 5, 6]) {
      expect(shown?.key).toBe(key)
      shown?.onAction?.()
      queue.dismiss(key)
    }
    expect(result).toEqual(['save', 'first', 'second', 'pay'])
    expect(shown?.text).toBe('请核对账号')
    queue.dismiss(4)
    expect(shown?.text).toBe('已复制')
    queue.dispose()
  })

  it('skips a cancelled queued action without losing the next live one', () => {
    const owner = new AbortController()
    const save = { key: 1, text: '没有存上', actionLabel: '重新保存' }
    const undo = { key: 2, text: '已删除', actionLabel: '撤销', signal: owner.signal }
    const pay = { key: 3, text: '订单已保留', actionLabel: '继续支付' }
    const line = [save, undo, pay].reduce(receiveToast, emptyToastLine)
    owner.abort()
    expect(line.shown).toBe(save)
    expect(dismissToast(line)).toEqual({ shown: pay, waiting: [] })
  })

  it('shows anything newer at once when nothing would be lost', () => {
    const saved = { key: 1, text: '已保存' }
    const copied = { key: 2, text: '已复制' }
    const undo = { key: 3, text: '已删除', actionLabel: '撤销' }
    const newerUndo = { key: 4, text: '画布已删除', actionLabel: '撤销' }
    expect([saved, copied].reduce(receiveToast, emptyToastLine)).toEqual({ shown: copied, waiting: [] })
    expect([saved, undo].reduce(receiveToast, emptyToastLine).shown).toBe(undo)
    const both = [undo, newerUndo].reduce(receiveToast, emptyToastLine)
    expect(both).toEqual({ shown: undo, waiting: [newerUndo] })
    expect(dismissToast(both)).toEqual({ shown: newerUndo, waiting: [] })
  })

  it('updates a combined undo in place without replacing another action or keeping a stale callback', () => {
    const batch = Symbol()
    const first = { key: 1, text: '订单已保留', actionLabel: '继续支付' }
    const one = { key: 2, text: '已删除', actionLabel: '撤销', actionGroup: batch }
    const unrelated = { ...one, key: 3, actionGroup: Symbol() }
    const both = { ...one, key: 4, text: '已删除 2 个素材' }
    const line = [first, one, unrelated, both].reduce(receiveToast, emptyToastLine)
    expect(line).toEqual({ shown: first, waiting: [both, unrelated] })
    const more = { ...one, key: 5, text: '已删除 3 个素材' }
    expect(receiveToast(dismissToast(line), more)).toEqual({ shown: more, waiting: [unrelated] })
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

  it('keeps distinct next steps for the same check result, without clipping either part', () => {
    const text = `已保存。“${'请核对账号。'.repeat(7)}余额不足${'请查看用量。'.repeat(7)}”`
    const first = { key: 1, text, important: true, detail: '完全退出 Codex 再打开。' }
    const second = { ...first, key: 2, detail: '如果 Codex 正开着，完全退出后再打开。' }
    const line = [first, second, { ...second, key: 3 }].reduce(receiveToast, emptyToastLine)
    expect(line).toEqual({ shown: first, waiting: [second] })
    const html = renderToStaticMarkup(<Toast message={first} onDismiss={() => undefined} />)
    expect(html).toContain(text)
    expect(html).toContain(first.detail)
  })

  it('dismisses only the matching deletion notice and releases the next one once', () => {
    const shown: Array<string | undefined> = []
    const queue = createToastQueue((toast) => shown.push(toast?.text))
    queue.show({ text: '已删除', actionLabel: '撤销' })
    queue.show({ text: '没有存上' })
    queue.show({ text: '已删除 2 项', actionLabel: '撤销' })
    queue.dismiss(1)
    expect(shown.at(-1)).toBe('已删除 2 项')
    queue.dismiss(3)
    queue.dismiss(3)
    expect(shown.at(-1)).toBe('没有存上')
    expect(shown.filter((text) => text === '没有存上')).toHaveLength(1)
    queue.dispose()
  })

  it('withdraws a login’s entire queue without promoting its pending failure even once', () => {
    const seen: Array<string | undefined> = []
    const queue = createToastQueue((toast) => seen.push(toast?.text))
    const watchers = new Set<() => void>()
    function until(remove: () => void) {
      watchers.add(remove)
      return () => watchers.delete(remove)
    }
    queue.show({ text: '已保存', important: true, until })
    queue.show({ text: '未能切换', important: true, until })
    queue.show({ text: '已复制' })
    for (const remove of [...watchers]) remove()
    expect(seen).not.toContain('未能切换')
    expect(seen.at(-1)).toBe('已复制')
    expect(watchers.size).toBe(0)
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
