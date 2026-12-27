// 临时：用 Electron 主进程走软件自己的那几步，看文件夹归谁，核完就删
const { app } = require('electron')
const path = require('node:path')
app.whenReady().then(async () => {
  const load = (name) => require(path.join(__dirname, '..', 'dist-electron', `${name}.js`))
  const { ensureTrustedDirectory } = load('trusted-temp')
  const paths = load('managed-cli-paths')
  for (const root of [paths.managedProductRoot(), paths.managedCliRoot(), paths.managedNativeRoot(), paths.managedNativeProviderRoot('codex')]) await ensureTrustedDirectory(root)
  require('node:fs').writeFileSync(path.join(paths.managedNativeProviderRoot('codex'), 'x.exe'), 'x')
}).then(() => app.exit(0), (error) => { console.error(error.message); app.exit(1) })
