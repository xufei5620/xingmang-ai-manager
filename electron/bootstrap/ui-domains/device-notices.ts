import path from 'node:path'
import { onAppSettingsWritten } from '../../app-settings'
import { runtimeRestartState, type RuntimeRestartState } from '../../runtime-restart-state'
import {
  createToolUpdateReminder,
  createToolUpdateReminderStore,
  resolveToolUpdates,
  type ToolUpdateReminderStore,
} from '../../tool-update-reminder'
import type { DeviceNotices, DeviceNoticesDomainService, DeviceNoticesEvent } from '../../ui-bridge/core/device-notices-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** 开机先让登录、首页跑完，再看工具有没有新版本。 */
const firstCheckDelayMs = 60_000
/** 一直开着的，隔半天再看一次。 */
const checkIntervalMs = 12 * 60 * 60 * 1000
/** 首页、应用中心刚检测过的直接用，不再起一轮。 */
const recentScanMs = 10 * 60 * 1000

export interface DeviceNoticesParts {
  readonly restartState?: RuntimeRestartState
  readonly store?: ToolUpdateReminderStore
}

export function createDeviceNoticesRuntime(
  environment: UiDomainEnvironment,
  parts: DeviceNoticesParts = {},
): UiDomainRuntime<DeviceNoticesDomainService> {
  const { systemService, hostOptions, runtimeLog } = environment
  const restartState = parts.restartState ?? runtimeRestartState
  const reminder = createToolUpdateReminder({
    store: parts.store ?? createToolUpdateReminderStore(environment.userDataDirectory),
    notify: (eventKey) => environment.notify({ activity: 'cliUpdate', eventKey }),
  })
  const listeners = new Set<(event: DeviceNoticesEvent) => void>()
  let disposed = false
  let restartPending = false
  let checking = false
  let timer: NodeJS.Timeout | null = null
  let last = readNotices()

  function readNotices(): DeviceNotices {
    return {
      restartRequired: restartState.pending(),
      closeBehavior: systemService.readStoredConfig().closeBehavior ?? 'ask',
    }
  }

  function publishChanges(): void {
    const next = readNotices()
    // 设置文件里别的内容也常改，只有这两样变了才说。
    if (next.restartRequired === last.restartRequired && next.closeBehavior === last.closeBehavior) return
    last = next
    for (const listener of listeners) listener({ type: 'changed', notices: next })
  }

  const stopSettings = onAppSettingsWritten(path.join(environment.userDataDirectory, 'settings.json'), publishChanges)
  const stopRestart = restartState.subscribe(publishChanges)

  async function checkToolUpdates(): Promise<void> {
    if (checking || disposed) return
    checking = true
    try {
      const snapshot = await (systemService.recentScan(recentScanMs) ?? systemService.scanSystem())
      // 上次存下来的结果不算：那时说的新版本可能早就更新过了。
      if (snapshot.cachedAt || disposed) return
      const clients = systemService.getLastExternalClients() ?? await systemService.scanExternalClients()
      if (!disposed) await reminder.observe(resolveToolUpdates(snapshot, clients))
    } catch (error) {
      runtimeLog.exception('main', 'tool-update-reminder.failed', error)
    } finally {
      checking = false
    }
  }

  function schedule(delayMs: number): void {
    if (disposed) return
    timer = setTimeout(() => {
      void checkToolUpdates().then(() => schedule(checkIntervalMs))
    }, delayMs)
    timer.unref?.()
  }

  void Promise.all([environment.accountSessionReady, hostOptions.startupQuiet?.whenOver()])
    .catch(() => undefined)
    .then(() => schedule(firstCheckDelayMs))

  return {
    service: {
      async getNotices() {
        return { ok: true, data: readNotices() }
      },
      async restartComputer() {
        if (disposed || restartPending) return { ok: true, data: { restarting: false } }
        restartPending = true
        try {
          // 按钮没有经典界面的重启框。队列占用时在这里说明，实际重启前仍由系统服务再核一次。
          const queue = systemService.inspectInstallationQueue()
          if (queue.activeKeys.length || queue.pendingKeys.length) {
            return { ok: false, error: { code: 'RESTART_FAILED', customerMessage: '有工具正在安装、卸载或打开，请等这些操作完成后再重启电脑。', retryable: true } }
          }
          if (!await hostOptions.confirmWindowsRestart?.() || disposed) return { ok: true, data: { restarting: false } }
          await systemService.restartWindows()
          return { ok: true, data: { restarting: true } }
        } catch (error) {
          runtimeLog.exception('main', 'restart-computer.failed', error)
          return { ok: false, error: { code: 'RESTART_FAILED', customerMessage: '没能重启电脑，请从系统菜单里重启', retryable: true } }
        } finally {
          restartPending = false
        }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    dispose() {
      disposed = true
      if (timer) clearTimeout(timer)
      stopSettings()
      stopRestart()
      listeners.clear()
    },
  }
}
