import { useEffect, type Dispatch, type SetStateAction } from 'react'
import type { AppSettingsV2, XingmangApi } from '../../../../electron/ipc-contract'
import { useLatestRequest } from '../../latest-request'
import type { AppApi, Toolbox } from './runtime-context'

interface RelayRouteSyncOptions {
  native: XingmangApi
  app: AppApi
  boot: 'loading' | 'ready' | 'failed'
  toolbox: Toolbox
  setSettings: Dispatch<SetStateAction<AppSettingsV2 | null>>
  showRouteRestartHint(settings: AppSettingsV2): void
}

/**
 * 两个站的线路都由主进程跟随。线路定下和配置写完都可能通知一次，慢回来的旧地址不能盖掉新地址。
 * 客户端盘点本身也可能写配置，留给主进程，收到 onExternalClientsChanged 时 useToolbox 会重读。
 */
export function useRelayRouteSync({ native, app, boot, toolbox, setSettings, showRouteRestartHint }: RelayRouteSyncOptions) {
  const latest = useLatestRequest()
  const { refreshSavedConfig, refreshAntigravity } = toolbox
  useEffect(() => {
    if (boot !== 'ready') return
    const unsubscribe = native.onRelayRouteChanged?.(() => {
      const current = latest.begin()
      void refreshSavedConfig(current).catch(() => undefined)
      // 两张卡的「待连接」看写下的设置是不是当前这条线路。主进程改完后另发 antigravity:settings-followed。
      void refreshAntigravity()
      void app.readSettings().then((next) => {
        if (!current()) return
        setSettings(next)
        showRouteRestartHint(next)
      }).catch(() => undefined)
    })
    return () => { latest.invalidate(); unsubscribe?.() }
  }, [boot, native, app, refreshSavedConfig, refreshAntigravity, setSettings, showRouteRestartHint, latest])
}
