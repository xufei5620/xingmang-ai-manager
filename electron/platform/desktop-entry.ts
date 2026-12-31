import path from 'node:path'
import fs from 'node:fs'
import { app, ipcMain, nativeTheme } from 'electron'
import { resolveActiveUiMode, type PackageUiMetadata } from '../package-ui'
import { setPageNamesUi } from '../ui-page-names'
import { readUiTrialPreferenceSync } from '../ui-trial-preference'
import { installPanelsFullscreen, installRendererV2Platform } from './renderer-v2'
import { installPlatformSystemApi } from './install-system-api'
import { platformAuditLogger } from './runtime-log-bridge'

const applicationPackage = require('../../package.json') as PackageUiMetadata
const trialPreference = readUiTrialPreferenceSync(app.getPath('userData'))
const uiMode = resolveActiveUiMode({
  isPackaged: app.isPackaged,
  metadata: applicationPackage,
  env: process.env,
  trialPreference,
})
setPageNamesUi(uiMode.activeUi)
const requestedRenderer = process.env.XINGMANG_RENDERER?.trim()
const usesDevServer = Boolean(process.env.VITE_DEV_SERVER_URL)
const builtWithV2 = !usesDevServer && fs.existsSync(path.join(__dirname, '..', '..', 'dist', 'renderer-v2.flag'))
// A file build must follow the renderer that was actually emitted. Only a
// live dev server can select its renderer from the current environment.
// 1.0 新界面自绘窗口按钮，不启用 renderer-v2 与 titleBarOverlay 平台层。
const rendererV2Enabled = uiMode.activeUi === 'classic' && (usesDevServer ? requestedRenderer !== 'legacy' : builtWithV2)
if (rendererV2Enabled) {
  installRendererV2Platform(app)
  installPlatformSystemApi({
    app, nativeTheme,
    renderer: {
      ipcMain,
      policy: () => ({
        rendererRoot: path.join(__dirname, '..', '..', 'dist'),
        devServerUrl: app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL,
        packagedBaseUrl: 'xingmang://app/',
      }),
    },
    log: platformAuditLogger(),
    onError: (error) => console.error('[renderer-v2 platform]', error instanceof Error ? error.message : 'Platform service failed'),
  })
} else if (uiMode.activeUi === '1.0') {
  // Mac 的全屏快捷键由系统菜单处理。这里只补主窗口的 F11，不接管 1.0 的缩放和标题栏。
  if (process.platform === 'win32' || process.platform === 'linux') installPanelsFullscreen(app)
  // 1.0 界面没有 platform/preload.js 那条桥，系统设置和系统通知照样要有。
  installPlatformSystemApi({
    app,
    nativeTheme,
    onError: (error) => console.error('[1.0 platform]', error instanceof Error ? error.message : 'Platform service failed'),
  })
}
require('../main')
