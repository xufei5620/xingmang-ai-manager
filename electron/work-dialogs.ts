import type { EventEmitter } from 'node:events'
import { dialog, type BrowserWindow, type MessageBoxOptions, type MessageBoxReturnValue, type WebContents } from 'electron'
import { isRecord } from './input-guards'

// 作品里的 alert、confirm 由 Electron 自己弹系统的小框，标题固定是软件的内部名字，没有公开的办法改。内部名字牵着
// 数据放在哪，不能动，所以只在作品这一层把“弹框”这件事接过来，别的都照 Electron 原来的做：问一句回一个是或否，
// 弹第二次起可以勾选不再显示，网页走了就收起来。它用的是 Electron 内部的事件，对不上时一律退回原来的框，
// 不能让作品里的提示弹不出来；换 Electron 版本要重新核对，由 work-dialogs.test.ts 看着。

/** 核对过的 Electron 大版本。换版本先用真的 Electron 看一眼作品里的 alert、confirm，再改这里。 */
export const checkedElectronMajor = 45

const runDialog = '-run-dialog'
const cancelDialogs = '-cancel-dialogs'
const title = '星芒 AI · 网页作品'
export const silenceLabel = '不再显示这个作品的提示框'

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

/** 接过来了回一个关作品时用的办法：收起小框，不再弹新的。这一版 Electron 对不上就回 null，什么都没动。 */
export function takeOverWorkDialogs(
  contents: WebContents,
  window: BrowserWindow,
  show: ShowMessageBox = (parent, options) => dialog.showMessageBox(parent, options),
): (() => void) | null {
  const events: EventEmitter = contents
  const builtIn = events.listeners(runDialog)
  if (builtIn.length !== 1) return null
  const [original] = builtIn
  const open = new Set<AbortController>()
  let shown = 0
  let silenced = false
  let leaving = false

  async function ask({ kind, message, answer }: PageDialog): Promise<void> {
    if (silenced || leaving || window.isDestroyed()) return answer(false, '')
    shown += 1
    const asking = new AbortController()
    open.add(asking)
    try {
      const { response, checkboxChecked } = await show(window, {
        title,
        message,
        noLink: true,
        signal: asking.signal,
        ...(shown > 1 ? { checkboxLabel: silenceLabel } : {}),
        ...(kind === 'confirm' ? { buttons: ['确定', '取消'], defaultId: 0, cancelId: 1 } : { buttons: ['确定'], defaultId: 0, cancelId: 0 }),
      })
      if (contents.isDestroyed()) return
      // 网页自己走了，没有人在等这个回答。是作品要关的，回一声，让它把离开时要存的存完。
      if (asking.signal.aborted) return leaving ? answer(false, '') : undefined
      if (checkboxChecked) silenced = true
      answer(response === 0, '')
    } finally {
      open.delete(asking)
    }
  }

  function closeAll(): void {
    for (const asking of open) asking.abort()
    open.clear()
  }

  events.removeAllListeners(runDialog)
  events.on(runDialog, (...args: unknown[]) => {
    const asked = readPageDialog(args)
    if (!asked) return Reflect.apply(original, contents, args)
    // 弹不出来也要回一声，不然网页一直停在那里。
    void ask(asked).catch(() => { if (!contents.isDestroyed()) asked.answer(false, '') })
  })
  events.on(cancelDialogs, closeAll)
  return () => {
    leaving = true
    closeAll()
  }
}
