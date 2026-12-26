import { randomUUID } from 'node:crypto'
import { BrowserWindow } from 'electron'

/**
 * 打印 Bot 做出来的那一页（系统的打印窗口）。页面由 bots/outputs.ts 的 buildPrintPage 拼好，全部转义过；这里再关掉脚本、
 * 不给 preload、不许跳转和联网，内容里混进什么都做不了事。
 */
export async function printHtml(html: string, parent: BrowserWindow | null): Promise<void> {
  const window = new BrowserWindow({
    show: false,
    width: 800,
    height: 1_000,
    ...(parent ? { parent } : {}),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, webSecurity: true, partition: `xingmang-bot-print-${randomUUID()}` },
  })
  try {
    const { webContents } = window
    webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    webContents.on('will-navigate', (event) => event.preventDefault())
    webContents.session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false))
    webContents.session.webRequest.onBeforeRequest((details, answer) => answer({ cancel: !details.url.startsWith('data:text/html;') }))
    await window.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`)
    await new Promise<void>((resolve, reject) => {
      webContents.print({ printBackground: true }, (printed, reason) => {
        // 客户自己点了取消不算出错。
        if (printed || /cancel/i.test(reason)) resolve()
        else reject(new Error('打印没有完成'))
      })
    })
  } finally {
    if (!window.isDestroyed()) window.destroy()
  }
}
