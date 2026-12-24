import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { commands, signals, ipcInvokeChannels, ipcEventChannels, versionsChannel } from '../contract'
import { guideChannels, type SetupBridge, type SetupView } from '../setup'

// Bundle into one sandboxed preload. Never pass the event, ipcRenderer, or a caller-supplied channel.
const api: Record<string, (...args: never[]) => unknown> = Object.create(null)
for (const method of commands) {
  const channel = ipcInvokeChannels[method]
  api[method] = (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)
}
for (const method of signals) {
  const channel = ipcEventChannels[method]
  api[method] = (receive: (payload: unknown) => void) => {
    const listener = (_event: IpcRendererEvent, payload: unknown) => receive(payload)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  }
}
if (process.contextIsolated && process.isMainFrame) {
  const setup: SetupBridge = {
    scroll: (revision, delta) => ipcRenderer.send(guideChannels.scroll, revision, delta),
    recharge: (revision) => ipcRenderer.send(guideChannels.recharge, revision),
    readBalance: (refresh) => ipcRenderer.invoke(guideChannels.balance, refresh),
    onBalance(receive) {
      const listener = (_event: IpcRendererEvent, amount: number | null) => receive(amount)
      ipcRenderer.on(guideChannels.balance, listener)
      return () => ipcRenderer.removeListener(guideChannels.balance, listener)
    },
    read: () => ipcRenderer.invoke(guideChannels.view),
    subscribe(receive) {
      const listener = (_event: IpcRendererEvent, value: SetupView) => receive(value)
      ipcRenderer.on(guideChannels.view, listener)
      return () => ipcRenderer.removeListener(guideChannels.view, listener)
    },
    rendered: (revision) => ipcRenderer.send(guideChannels.rendered, revision),
    report: (summary) => ipcRenderer.send(guideChannels.report, summary),
    measured: (revision, height) => ipcRenderer.send(guideChannels.measured, revision, height),
  }
  contextBridge.exposeInMainWorld('xmServices', {
    api,
    setup,
    readVersions: () => ipcRenderer.invoke(versionsChannel),
  })
}
