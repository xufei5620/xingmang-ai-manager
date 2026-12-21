import path from 'node:path'
import { app, type WebContents } from 'electron'
import { ensureSafeDataDirectory } from '../../../electron/safe-local-data'
import type { IpcRegistrationOptions } from '../../../electron/ipc'
import { RuntimeLogStore } from '../../../electron/runtime-log'
import { ipcEventChannels, signals } from '../contract'
import { createOrcaRealm } from './realm'
import { createOrcaTools, type OrcaTools } from './tools'
import { createVersionProbe } from './version-probe'
import { registerPanelHandlers } from './handlers'
import { createMeter, type MeterReader } from './meter'
import { hasWorkbenchAccess } from './access'

const outgoing = new Set<string>(signals.map((name) => ipcEventChannels[name]))

function unavailable(): never {
  throw new Error('当前星芒面板不提供这项功能。')
}

interface LiveOptions {
  bindMeter: (meter: MeterReader) => void
  accountChanged: () => void
  onAccess: (allowed: boolean) => void
  appRoot: string
  bundle: string
  packageSite: 'xm' | 'api'
  probeHash: string
}

export async function mountLiveServices(target: WebContents, documentUrl: string, options: LiveOptions) {
  const { appRoot, bundle, packageSite } = options
  const dataDir = path.join(app.getPath('userData'), 'xingmang-services', packageSite)
  ensureSafeDataDirectory(dataDir, '星芒服务数据目录')
  const runtimeLog = new RuntimeLogStore({
    directory: path.join(dataDir, 'logs'), appName: '星芒 AI', appVersion: app.getVersion(), packaged: app.isPackaged,
  })
  let closed = false
  function emit(channel: string, value: unknown) {
    if (closed || target.isDestroyed() || target.getURL() !== documentUrl || !outgoing.has(channel)) return
    target.send(channel, value)
  }
  let meter: MeterReader | undefined
  const realm = await createOrcaRealm({
    dataDir, runtimeLog, packageSite,
    onSessionChanged(state) {
      if (closed) return
      meter?.invalidate()
      options.onAccess(hasWorkbenchAccess(state))
      emit(ipcEventChannels.onAccountSessionChanged, state)
    },
    onPaymentTerminal: (event) => emit(ipcEventChannels.onAccountPaymentWindowTerminal, event),
  })
  let tools: OrcaTools | undefined
  let disconnect: (() => void) | undefined
  function dispose() {
    if (closed) return
    closed = true
    meter?.dispose()
    try {
      disconnect?.()
    } finally {
      try { tools?.dispose() } finally { realm.dispose() }
    }
  }

  try {
    meter = createMeter(realm, options.accountChanged)
    options.bindMeter(meter)
    tools = await createOrcaTools({ ...realm, dataDir, appRoot, runtimeLog, enabled: true, onToolEvent: emit })
    if (target.isDestroyed()) throw new Error('服务窗口已关闭。')
    const registration: IpcRegistrationOptions = {
      ...realm, ...tools, packageSite, runtimeLog,
      scopeManagedKeysToRequestedProviders: true,
      urlPolicy: { rendererRoot: path.join(bundle, 'panel') }, previewOnboarding: false,
      externalUrlAllowlist: [],
      // The shared registration type includes old host-only capabilities. They must stay unreachable.
      get diagnosticsService(): never { return unavailable() },
      get updaterService(): never { return unavailable() },
      broadcastUpdate: unavailable, setWindowMode: unavailable, setWindowTheme: unavailable,
      openCanvasWindow: unavailable,
    }
    const versions = createVersionProbe(path.join(bundle, 'native'), options.probeHash)
    disconnect = registerPanelHandlers(target, documentUrl, registration, versions)
    // A fresh profile has no vault entry and may never emit a session change.
    // Read the current in-memory state, not a snapshot captured before restoration.
    void realm.accountSessionReady.then(() => {
      if (!closed) options.onAccess(hasWorkbenchAccess(realm.accountService.getSessionState()))
    }).catch(() => {
      if (!closed) options.onAccess(false)
    })
    return dispose
  } catch (err) {
    dispose()
    throw err
  }
}
