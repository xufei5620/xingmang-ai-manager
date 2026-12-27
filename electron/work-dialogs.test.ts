import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { checkedElectronMajor, silenceLabel, takeOverWorkDialogs } from './work-dialogs'

vi.mock('electron', () => ({ dialog: {} }))

function createFakes(builtIns = 1) {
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
  const closeAll = takeOverWorkDialogs(contents as never, window as never, show)
  const ask = (dialogType: string, messageText = '保存成功') => {
    const answer = vi.fn()
    contents.emit('-run-dialog', { dialogType, messageText, defaultPromptText: '', frame: {} }, answer)
    return answer
  }
  return { ask, boxes, builtIn, closeAll, contents, show, window }
}

describe('dialogs of a work', () => {
  it('always says a web work is asking, not the app itself, and never shows the package name', async () => {
    const { ask, boxes, builtIn, show, window } = createFakes()
    const answer = ask('alert')
    expect(boxes[0].options).toMatchObject({ title: '星芒 AI · 网页作品', message: '保存成功', buttons: ['确定'] })
    expect(show.mock.calls[0][0]).toBe(window)
    await boxes[0].press(0)
    expect(answer.mock.calls).toEqual([[true, '']])
    expect(builtIn).not.toHaveBeenCalled()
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
    const { ask, boxes, closeAll, show } = createFakes()
    const answer = ask('confirm')
    closeAll?.()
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
      const { ask, builtIn, closeAll, show } = createFakes(count)
      expect(closeAll).toBeNull()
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
    // 红了不要只改数字：先在真的 Electron 里弹一次 alert 和 confirm，标题还是“星芒 AI · 网页作品”再改。
    expect(Number.parseInt(version, 10), `Electron ${version}`).toBe(checkedElectronMajor)
  })
})
