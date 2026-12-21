import type { BrowserWindow } from 'electron'
import { attachSurface } from './surface'

declare const __XM_LIVE__: boolean
declare const __XM_PROBE_HASH__: string
declare const __XM_APP_ROOT__: string
declare const __XM_SITE__: 'xm' | 'api'

export function attachXingmang(parent: BrowserWindow, appFile: string, onAccessChanged?: (ready: boolean) => void) {
  return attachSurface(parent, {
    appFile, bundle: __dirname, onAccessChanged,
    createBackend: __XM_LIVE__ ? async (target, url, onAccess, bindMeter, accountChanged) => {
      const { mountLiveServices } = await import('./services')
      return mountLiveServices(target, url, {
        onAccess, bindMeter, accountChanged,
        appRoot: __XM_APP_ROOT__, bundle: __dirname, packageSite: __XM_SITE__, probeHash: __XM_PROBE_HASH__,
      })
    } : undefined,
  })
}
