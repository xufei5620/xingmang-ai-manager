import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { checkedElectronMajor, quotePageWords, silenceLabel, takeOverWorkDialogs } from './work-dialogs'

vi.mock('electron', () => ({ dialog: {} }))

function createFakes(builtIns = 1, showing = true) {
  const builtIn = vi.fn()
  const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  for (let index = 0; index < builtIns; index += 1) contents.on('-run-dialog', builtIn)
  const window = { isDestroyed: () => false }
  const boxes: Array<{ options: MessageBoxOptions; press(response: number, checkboxChecked?: boolean): Promise<void>; fail(): Promise<void> }> = []
  const show = vi.fn((_window: unknown, options: MessageBoxOptions) => new Promise<MessageBoxReturnValue>((resolve, reject) => {
    const settle = () => new Promise<void>((done) => { setImmediate(done) })
    boxes.push({
      options,
      press: (response, checkboxChecked = false) => { resolve({ response, checkboxChecked }); return settle() },
      fail: () => { reject(new Error('no window')); return settle() },
    })
  }))
  const dialogs = takeOverWorkDialogs(contents as never, window as never, show)
  if (showing) dialogs?.setShowing(true)
  const ask = (dialogType: string, messageText = '保存成功') => {
    const answer = vi.fn()
    contents.emit('-run-dialog', { dialogType, messageText, defaultPromptText: '', frame: {} }, answer)
    return answer
  }
  return { ask, boxes, builtIn, contents, dialogs, show, window }
}

describe('dialogs of a work', () => {
  it('always says it comes from a web work, and never shows the package name', async () => {
    const { ask, boxes, builtIn, show, window } = createFakes()
    const answer = ask('alert')
    expect(boxes[0].options).toMatchObject({ title: '星芒 AI · 网页作品', message: '网页作品里的提示', detail: '“保存成功”', buttons: ['确定'] })
    expect(show.mock.calls[0][0]).toBe(window)
    await boxes[0].press(0)
    expect(answer.mock.calls).toEqual([[true, '']])
    expect(builtIn).not.toHaveBeenCalled()
  })

  it('keeps the words of the page together under that line', async () => {
    const { ask, boxes } = createFakes()
    const long = `${'\n'.repeat(400)}今天记好了\r\n\r\n\u2028明天\u202e\u200b\t  再来`
    ask('alert', long)
    expect(boxes[0].options).toMatchObject({ message: '网页作品里的提示', detail: '“今天记好了\n明天 再来”' })
    expect(quotePageWords('点“保存”\n再关掉')).toBe('“点‘保存’\n再关掉”')
    expect(quotePageWords(Array.from({ length: 50 }, (_, index) => `第 ${index + 1} 行`).join('\n')).split('\n')).toEqual(['“第 1 行', '第 2 行', '第 3 行', '第 4 行', '第 5 行', '第 6 行', '第 7 行', '第 8 行…”'])
    expect(quotePageWords('长'.repeat(100_000))).toBe(`“${'长'.repeat(300)}…”`)
    expect(quotePageWords('🙂'.repeat(301))).toBe(`“${'🙂'.repeat(300)}…”`)
    // 什么都没写的，只留我们那一句。
    for (const empty of ['', ' \n\u3164\u200b ']) {
      ask('alert', empty)
      expect(boxes.at(-1)?.options).not.toHaveProperty('detail')
    }
  })

  it('puts single marks inside, whichever marks the page writes', () => {
    for (const mark of ['”', '"', '＂', '❞', '〞', '″', 'ˮ', 'ʺ']) expect(quotePageWords(`甲${mark}乙`), mark).toBe('“甲’乙”')
    // 两个挨着的单引号看着又像一个双引号，只留一个；中间夹着看不见的字符也一样。
    for (const marks of ['""', '’’', '"\u200b"', '＂\ufe0f”']) expect(quotePageWords(`甲${marks}乙`), marks).toBe('“甲’乙”')
    expect(quotePageWords('It’s “ok”')).toBe('“It’s ‘ok’”')
  })

  it('drops what cannot be seen', () => {
    for (const hidden of ['\u00ad', '\u200b', '\u2060', '\u2061', '\u2064', '\ufe00', '\ufe0f', '\ufeff']) {
      expect(quotePageWords(`保${hidden}存`), hidden.charCodeAt(0).toString(16)).toBe('“保存”')
      expect(quotePageWords(hidden)).toBe('')
    }
  })

  it('shows nothing while the work is covered, and asks once it is back', async () => {
    const { ask, boxes, dialogs, show } = createFakes(1, false)
    const answer = ask('confirm', '要清空吗')
    // 只留一个等着，别的当答了“否”，网页不会一直停着，也不会攒一堆。
    const more = [ask('alert'), ask('confirm'), ask('confirm')]
    expect(show).not.toHaveBeenCalled()
    expect(more.map((each) => each.mock.calls)).toEqual([[[false, '']], [[false, '']], [[false, '']]])
    dialogs?.setShowing(true)
    dialogs?.setShowing(true)
    expect(show).toHaveBeenCalledOnce()
    expect(boxes[0].options.detail).toBe('“要清空吗”')
    await boxes[0].press(0)
    expect(answer.mock.calls).toEqual([[true, '']])
  })

  it('puts an open box away when the work is covered, without answering for the customer', async () => {
    const { ask, boxes, dialogs } = createFakes()
    const answer = ask('confirm')
    dialogs?.setShowing(false)
    expect(boxes[0].options.signal?.aborted).toBe(true)
    // 收起来的框也会回一声，那不是客户点的。
    await boxes[0].press(1)
    expect(answer).not.toHaveBeenCalled()
    dialogs?.setShowing(true)
    expect(boxes).toHaveLength(2)
    expect(boxes[1].options).not.toHaveProperty('checkboxLabel')
    await boxes[1].press(0)
    expect(answer.mock.calls).toEqual([[true, '']])
  })

  it('counts a question that never got shown as a no when the work is closed or gone', () => {
    const closed = createFakes(1, false)
    const answer = closed.ask('confirm')
    closed.dialogs?.close()
    expect(answer.mock.calls).toEqual([[false, '']])
    closed.dialogs?.setShowing(true)
    expect(closed.show).not.toHaveBeenCalled()
    // 网页自己走了，没有人在等。
    const gone = createFakes(1, false)
    const nobody = gone.ask('confirm')
    gone.contents.emit('-cancel-dialogs')
    gone.dialogs?.setShowing(true)
    expect([nobody.mock.calls.length, gone.show.mock.calls.length]).toEqual([0, 0])
  })

  it('gives the page the answer that was picked', async () => {
    const { ask, boxes } = createFakes()
    const [yes, no] = [ask('confirm', '要清空吗'), ask('confirm', '要清空吗')]
    expect(boxes[0].options).toMatchObject({ title: '星芒 AI · 网页作品', buttons: ['确定', '取消'], cancelId: 1 })
    await boxes[0].press(0)
    await boxes[1].press(1)
    expect([yes.mock.calls, no.mock.calls]).toEqual([[[true, '']], [[false, '']]])
  })

  it('lets a page that keeps asking be silenced from the second one on', async () => {
    const { ask, boxes, show } = createFakes()
    ask('alert')
    expect(boxes[0].options).not.toHaveProperty('checkboxLabel')
    await boxes[0].press(0)
    ask('alert')
    expect(boxes[1].options.checkboxLabel).toBe(silenceLabel)
    await boxes[1].press(0, true)
    expect(ask('confirm').mock.calls).toEqual([[false, '']])
    expect(show).toHaveBeenCalledTimes(2)
  })

  it('puts the box away when the page goes, and answers nobody', async () => {
    const { ask, boxes, contents } = createFakes()
    const answer = ask('alert')
    contents.emit('-cancel-dialogs')
    expect(boxes[0].options.signal?.aborted).toBe(true)
    await boxes[0].press(0)
    expect(answer).not.toHaveBeenCalled()
  })

  it('lets the page go on when the work is closed over an open box, and shows no more of them', async () => {
    const { ask, boxes, dialogs, show } = createFakes()
    const answer = ask('confirm')
    dialogs?.close()
    expect(boxes[0].options.signal?.aborted).toBe(true)
    await boxes[0].press(0)
    expect(answer.mock.calls).toEqual([[false, '']])
    expect(ask('alert').mock.calls).toEqual([[false, '']])
    expect(show).toHaveBeenCalledOnce()
  })

  it('never leaves the page waiting when the box could not be shown', async () => {
    const { ask, boxes } = createFakes()
    const answer = ask('confirm')
    await boxes[0].fail()
    expect(answer.mock.calls).toEqual([[false, '']])
  })

  it('falls back to the box Electron shows itself when the inside of Electron is not what was checked', () => {
    // 名字改了、或者不是一个在听：什么都不动。
    for (const count of [0, 2]) {
      const { ask, builtIn, dialogs, show } = createFakes(count)
      expect(dialogs).toBeNull()
      ask('alert')
      expect([builtIn.mock.calls.length, show.mock.calls.length]).toEqual([count, 0])
    }
    // 名字没变、给的东西变了：原样交还。
    const { ask, builtIn, contents, show } = createFakes()
    ask('prompt')
    contents.emit('-run-dialog', { type: 'alert', text: 'x' }, vi.fn())
    contents.emit('-run-dialog', {}, { dialogType: 'alert', messageText: 'x' }, vi.fn())
    expect([builtIn.mock.calls.length, show.mock.calls.length]).toEqual([3, 0])
  })

  it('is checked again whenever Electron moves to another major version', () => {
    const { version } = JSON.parse(fs.readFileSync(path.resolve('node_modules/electron/package.json'), 'utf8')) as { version: string }
    // 红了不要只改数字：先在真的 Electron 里弹一次 alert 和 confirm，框里还写着“网页作品里的提示”再改。
    expect(Number.parseInt(version, 10), `Electron ${version}`).toBe(checkedElectronMajor)
  })
})
