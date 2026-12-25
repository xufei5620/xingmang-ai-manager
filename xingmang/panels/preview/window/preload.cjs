const { contextBridge, ipcRenderer } = require('electron')

const platforms = { darwin: 'macos', win32: 'windows' }

contextBridge.exposeInMainWorld('xingmangPreview', {
  platform: platforms[process.platform] ?? 'linux',
  minimize: () => ipcRenderer.send('preview:minimize'),
  toggleMaximize: () => ipcRenderer.send('preview:toggle-maximize'),
  close: () => ipcRenderer.send('preview:close'),
})
