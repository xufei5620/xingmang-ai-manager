// 把新界面装进真的软件窗口里看：只用示例数据，不联网，不碰星芒现有的主进程。
// 用法：npx vite build -c xingmang/panels/vite.config.ts && npx electron xingmang/panels/preview/window/main.cjs
const { app, BrowserWindow, ipcMain, session } = require('electron')
const path = require('node:path')

const page = path.resolve(__dirname, '../../../../dist-panels/index.html')
const channels = { minimize: 'preview:minimize', toggleMaximize: 'preview:toggle-maximize', close: 'preview:close' }

function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 560,
    show: false,
    backgroundColor: '#edf2f8',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 20, y: 16 } } : { frame: false }),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  })
  window.once('ready-to-show', () => window.show())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  void window.loadFile(page, { search: process.env.XINGMANG_PREVIEW_QUERY ?? '' })
  return window
}

function windowOf(event) {
  return BrowserWindow.fromWebContents(event.sender)
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(?:file|devtools|blob|data):/.test(details.url) }))
  ipcMain.on(channels.minimize, (event) => windowOf(event)?.minimize())
  ipcMain.on(channels.toggleMaximize, (event) => {
    const window = windowOf(event)
    if (window?.isMaximized()) window.unmaximize()
    else window?.maximize()
  })
  ipcMain.on(channels.close, (event) => windowOf(event)?.close())
  createWindow()
})
app.on('window-all-closed', () => app.quit())
