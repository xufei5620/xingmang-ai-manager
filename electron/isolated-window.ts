import path from 'node:path'
import type { WebContents } from 'electron'

/**
 * 显示外面内容、或者跑第三方前端代码的隔离窗口，`webPreferences` 里都带上这一份。
 * 大小写要一字不差，改动会被 isolated-window.test.ts 拦下。
 */
export const isolatedWindowArguments: readonly string[] = Object.freeze(['--blink-settings=dnsPrefetchingEnabled=false'])

/**
 * 每个小框里先跑的那一段，只拿走接口、什么都不给网页。浏览器会把带 sandbox 的小框放进单独的进程，
 * removeRealtimeCalls 管不到那里，靠它；反过来它管不到还没打开内容的空白小框，那些靠 removeRealtimeCalls。
 */
export const isolatedWindowPreload = Object.freeze({
  preload: path.join(__dirname, 'isolated-window-preload.js'),
  nodeIntegrationInSubFrames: true,
})

const removePeerConnections = 'delete globalThis.RTCPeerConnection; delete globalThis.webkitRTCPeerConnection'

/**
 * 作品、网页预览都用不到实时通话，在网页自己的脚本开始跑以前先拿掉。打开网页以前调用，等它做完再打开。
 * 不改网页别的行为，也不给网页任何东西。
 */
export async function removeRealtimeCalls(contents: Pick<WebContents, 'debugger' | 'loadURL'>): Promise<void> {
  const { debugger: inspector } = contents
  // 还没打开过任何东西的窗口没有网页进程，下面的设置会一直等不到回答。
  await contents.loadURL('about:blank')
  if (!inspector.isAttached()) inspector.attach('1.3')
  await inspector.sendCommand('Page.enable')
  await inspector.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: removePeerConnections })
}
