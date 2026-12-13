import path from 'node:path'
import fs from 'node:fs'
import { app, ipcMain, nativeTheme } from 'electron'

const requestedRenderer = process.env.XINGMANG_RENDERER?.trim()
const usesDevServer = Boolean(process.env.VITE_DEV_SERVER_URL)
const builtWithV2 = !usesDevServer && fs.existsSync(path.join(__dirname, '..', '..', 'dist', 'renderer-v2.flag'))
// A file build must follow the renderer that was actually emitted. Only a
// live dev server can select its renderer from the current environment.
const rendererV2Enabled = usesDevServer ? requestedRenderer !== 'legacy' : builtWithV2
// A second packaged launch only forwards argv to the first process. Do not
// load the desktop graph, read its settings or register IPC in that process.
if (rendererV2Enabled && app.isPackaged && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  if (rendererV2Enabled) {
    const { installRendererV2Platform } = require('./renderer-v2') as typeof import('./renderer-v2')
    const { installPlatformSystemApi } = require('./install-system-api') as typeof import('./install-system-api')
    const { platformAuditLogger } = require('./runtime-log-bridge') as typeof import('./runtime-log-bridge')
    installRendererV2Platform(app)
    installPlatformSystemApi({
      app, ipcMain, nativeTheme,
      policy: () => ({
        rendererRoot: path.join(__dirname, '..', '..', 'dist'),
        devServerUrl: app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL,
        packagedBaseUrl: 'xingmang://app/',
      }),
      log: platformAuditLogger(),
      onError: (error) => console.error('[renderer-v2 platform]', error instanceof Error ? error.message : 'Platform service failed'),
    })
  }
  require('../main')
}
