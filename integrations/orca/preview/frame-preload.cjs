const { ipcRenderer, contextBridge } = require('electron')
if (process.isMainFrame) {
  const present = (bounds) => ipcRenderer.send('xm-workbench:present', bounds)
  contextBridge.exposeInMainWorld('xingmangShell', { present })
  const resize = () => present({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight })
  window.addEventListener('DOMContentLoaded', resize, { once: true })
  window.addEventListener('resize', resize)
}
