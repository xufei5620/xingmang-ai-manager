const { app, BrowserWindow, nativeTheme, session } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const root = path.resolve(__dirname, '../../..')
const folder = path.join(root, '.cache', 'orca-preview', 'xingmang')
const smoke = process.argv.includes('--smoke')
const user = process.env.HOME
const demoRoot = path.join(root, '.cache', 'orca-offline')
if (!user || path.dirname(user) !== demoRoot || !/^run-[a-zA-Z0-9]{6}$/.test(path.basename(user))
    || user !== process.env.USERPROFILE || require(path.join(folder, 'mode.json')).flavor !== 'preview') {
  throw new Error('请从离线演示脚本启动。')
}
app.setPath('userData', user)
app.setPath('sessionData', user)
app.setAppUserModelId('cc.solov.xingmang.preview')
if (smoke) app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
const fail = (error) => {
  console.error(error)
  app.exit(1)
}
app.on('window-all-closed', () => app.quit())
app.whenReady().then(async () => {
  if (smoke) nativeTheme.themeSource = 'light'
  const frame = path.join(__dirname, 'frame.html')
  const sessionGuard = session.defaultSession
  sessionGuard.setPermissionRequestHandler((_target, _permission, reply) => reply(false))
  sessionGuard.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !d.url.startsWith('file:') }))
  const win = new BrowserWindow({
    useContentSize: true, width: 940, height: 780, minWidth: 356, minHeight: 420,
    autoHideMenuBar: true, show: false, backgroundColor: '#fafafa',
    webPreferences: {
      sandbox: true, nodeIntegration: false, contextIsolation: true, devTools: false,
      backgroundThrottling: false, preload: path.join(__dirname, 'frame-preload.cjs'),
    },
  })
  win.removeMenu()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  const release = require(path.join(folder, 'host.cjs')).attachXingmang(win, frame)
  await win.loadFile(frame)
  if (!smoke) {
    win.show()
    return
  }
  const evidence = path.join(demoRoot, 'evidence')
  fs.mkdirSync(evidence, { recursive: true })
  const timeout = setTimeout(() => fail(new Error('离线演示未在约定时间内结束。')), 60000)
  await require('./smoke.cjs')(win, evidence, nativeTheme, release)
  clearTimeout(timeout)
  console.log('PASS native-view preview', evidence)
  app.exit(0)
}).catch(fail)
