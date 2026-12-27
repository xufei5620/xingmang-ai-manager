import type { EventEmitter } from 'node:events'
import { dialog, type BrowserWindow, type MessageBoxOptions, type MessageBoxReturnValue, type WebContents } from 'electron'
import { isRecord } from './input-guards'

// 作品里的 alert、confirm 由 Electron 自己弹系统的小框，标题固定是软件的内部名字，没有公开的办法改。内部名字牵着
// 数据放在哪，不能动，所以只在作品这一层把“弹框”这件事接过来：写明是网页作品里的提示，作品没露出来时先不弹，
// 弹第二次起可以勾选不再显示，网页走了就收起来。它用的是 Electron 内部的事件，对不上时一律退回原来的框，
// 不能让作品里的提示弹不出来；换 Electron 版本要重新核对，由 work-dialogs.test.ts 看着。

/** 核对过的 Electron 大版本。换版本先用真的 Electron 看一眼作品里的 alert、confirm，再改这里。 */
export const checkedElectronMajor = 45

const runDialog = '-run-dialog'
const cancelDialogs = '-cancel-dialogs'
const title = '星芒 AI · 网页作品'
/** Mac 上小框没有标题，所以里面也写一句。 */
const heading = '网页作品里的提示'
export const silenceLabel = '不再显示这个作品的提示框'

const maximumCharacters = 300
const maximumLines = 8

type ShowMessageBox = (window: BrowserWindow, options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
type Answer = (accepted: boolean, text: string) => void

interface PageDialog {
  readonly kind: 'alert' | 'confirm'
  readonly message: string
  readonly answer: Answer
}

/** 只认得出来的两种；prompt 这类 Electron 自己也不弹的，交还给它。 */
function readPageDialog(args: readonly unknown[]): PageDialog | null {
  const [info, answer] = args
  if (args.length !== 2 || !isRecord(info) || typeof answer !== 'function' || typeof info.messageText !== 'string') return null
  if (info.dialogType !== 'alert' && info.dialogType !== 'confirm') return null
  return { kind: info.dialogType, message: info.messageText, answer: (accepted, text) => { answer(accepted, text) } }
}

/** 网页自己的话整段放在引号里，里面的引号换成单的；看不见的字符和空行去掉，最多 8 行、300 个字，再长的截断。 */
export function quotePageWords(raw: string): string {
  const lines = raw.slice(0, 4_000)
    .replace(/\r\n?|[\v\f\x85\u2028\u2029]/g, '\n')
    .replace(/[\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufe00-\ufe0f\ufeff]/g, '')
    .replace(/[\0-\x09\x0e-\x1f\x7f-\x9f\u115f\u1160\u2800\u3164\uffa0]/g, ' ')
    .replace(/“/g, '‘')
    // 看着像右引号的都换掉，挨着的几个只留一个：两个单引号并排，看着又是一个双引号。
    .replace(/[”"＂❞〞″ˮʺ’]+/g, '’')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
  const characters = Array.from(lines.slice(0, maximumLines).join('\n'))
  const cut = raw.length > 4_000 || lines.length > maximumLines || characters.length > maximumCharacters
  const words = characters.slice(0, maximumCharacters).join('')
  return words === '' ? '' : `“${words}${cut ? '…' : ''}”`
}

export interface WorkDialogs {
  /** 作品露出来了没有。没露出来时先不弹，已经弹着的收起来，露出来再弹。 */
  setShowing(showing: boolean): void
  /** 要关作品了：没答的都当答了“否”，网页接着往下走，能把离开时要存的存完；不再弹新的。 */
  close(): void
}

interface Asking {
  readonly asked: PageDialog
  /** 这个作品第几次弹。收起来再弹出来的还算同一次。 */
  readonly turn: number
  /** 正弹着的那个框。作品没露出来时是 null。 */
  box: AbortController | null
}

/** 这一版 Electron 对不上就回 null，什么都没动。 */
export function takeOverWorkDialogs(
  contents: WebContents,
  window: BrowserWindow,
  show: ShowMessageBox = (parent, options) => dialog.showMessageBox(parent, options),
): WorkDialogs | null {
  const events: EventEmitter = contents
  const builtIn = events.listeners(runDialog)
  if (builtIn.length !== 1) return null
  const [original] = builtIn
  const waiting = new Set<Asking>()
  let turns = 0
  let showing = false
  let silenced = false
  let leaving = false

  function finish(asking: Asking, accepted: boolean): void {
    if (waiting.delete(asking) && !contents.isDestroyed()) asking.asked.answer(accepted, '')
  }

  function open(asking: Asking): void {
    if (window.isDestroyed()) return finish(asking, false)
    const { kind, message } = asking.asked
    const words = quotePageWords(message)
    const box = new AbortController()
    asking.box = box
    const answered = show(window, {
      title,
      message: heading,
      ...(words === '' ? {} : { detail: words }),
      noLink: true,
      signal: box.signal,
      ...(asking.turn > 1 ? { checkboxLabel: silenceLabel } : {}),
      ...(kind === 'confirm' ? { buttons: ['确定', '取消'], defaultId: 0, cancelId: 1 } : { buttons: ['确定'], defaultId: 0, cancelId: 0 }),
    })
    void answered.then(({ response, checkboxChecked }) => {
      // 是我们收起来的，不是客户答的。
      if (asking.box !== box) return
      if (checkboxChecked) silenced = true
      finish(asking, response === 0)
    }).catch(() => {
      // 弹不出来也要回一声，不然网页一直停在那里。
      if (asking.box === box) finish(asking, false)
    })
  }

  function putAway(asking: Asking): void {
    const { box } = asking
    asking.box = null
    box?.abort()
  }

  events.removeAllListeners(runDialog)
  events.on(runDialog, (...args: unknown[]) => {
    const asked = readPageDialog(args)
    if (!asked) return Reflect.apply(original, contents, args)
    // 没露出来时只留一个等着，再来的当答了“否”。
    if (silenced || leaving || window.isDestroyed() || (!showing && waiting.size > 0)) return asked.answer(false, '')
    turns += 1
    const asking: Asking = { asked, turn: turns, box: null }
    waiting.add(asking)
    if (showing) open(asking)
  })
  // 网页自己走了，没有人在等回答。
  events.on(cancelDialogs, () => {
    for (const asking of waiting) putAway(asking)
    waiting.clear()
  })
  return {
    setShowing(next) {
      if (leaving || next === showing) return
      showing = next
      for (const asking of [...waiting]) {
        if (next) open(asking)
        else putAway(asking)
      }
    },
    close() {
      leaving = true
      for (const asking of [...waiting]) {
        putAway(asking)
        finish(asking, false)
      }
    },
  }
}
