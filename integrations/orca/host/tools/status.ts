import path from 'node:path'
import { createCliModelHintsStore, resolveCliModelHints } from '../../../../electron/cli-model-hints-store'
import { createRemoteFeatureGate, type RemoteFeatureGate } from '../../../../electron/remote-feature-gate'
import { createServiceSwitchesStore } from '../../../../electron/service-switches-store'
import {
  createServiceStatusMonitor, pickServiceSwitches, readServiceStatus,
  resolveFeaturesOffFor, resolveHiddenPaymentMethodsFor, resolveReleasePlatforms,
} from '../../../../electron/service-status'
import { packagedUpdateFeed } from '../../../../electron/update-feed-route'
import type { RuntimeLogStore } from '../../../../electron/runtime-log'

interface StatusOptions {
  dataDir: string
  version: string
  macRunsArm64: boolean
  fetch: typeof fetch
  runtimeLog: Pick<RuntimeLogStore, 'exception'>
}

/** Use Xingmang's fixed status feed without installing an updater in the Orca process. */
export function createOrcaToolStatus(options: StatusOptions) {
  const { version, dataDir, runtimeLog } = options
  const platforms = resolveReleasePlatforms({ platform: process.platform, arch: process.arch, macRunsArm64: options.macRunsArm64 })
  const switchStore = createServiceSwitchesStore({ filePath: path.join(dataDir, 'service-switches.json') })
  const modelStore = createCliModelHintsStore({ filePath: path.join(dataDir, 'cli-model-hints.json') })
  const storedSwitches = switchStore.read()
  const storedModels = modelStore.read()
  let closed = false
  const gate = createRemoteFeatureGate({ settled: () => monitor.settled() })
  gate.update(resolveFeaturesOffFor(storedSwitches, version, platforms))
  const monitor = createServiceStatusMonitor({
    read: () => readServiceStatus({ url: packagedUpdateFeed().serviceStatusUrl, fetch: options.fetch }),
    onChange(status) {
      if (!status || closed) return
      gate.update(resolveFeaturesOffFor(status, version, platforms))
      void switchStore.write(pickServiceSwitches(status)).catch((error: unknown) => {
        runtimeLog.exception('updater', 'service-switches.save-failed', error)
      })
      void modelStore.write(status.cliModels ?? null).catch((error: unknown) => {
        runtimeLog.exception('updater', 'cli-models.save-failed', error)
      })
    },
  })
  const known = () => !closed && Boolean(monitor.lastKnown() ?? storedSwitches)
  const remoteFeatures: Pick<RemoteFeatureGate, 'assertOn' | 'isOff'> = {
    isOff(feature) { return !known() || gate.isOff(feature) },
    async assertOn(feature, message) {
      if (!known() && !closed) await monitor.refresh()
      if (!known()) throw new Error('无法确认星芒工具的服务状态，请稍后重试。')
      await gate.assertOn(feature, message)
      if (closed) throw new Error('星芒工具服务已关闭。')
    },
  }
  return {
    start: monitor.start,
    dispose() {
      closed = true
      monitor.dispose()
    },
    rewriteMode: () => monitor.lastKnown()?.toolRouteRewrite === 'merge' ? 'merge' as const : 'targeted' as const,
    ipc: {
      remoteFeatures,
      async accountGroupHints() {
        await monitor.settled()
        return monitor.lastKnown()?.accountGroups ?? null
      },
      peekAccountGroupHints() {
        const status = monitor.lastKnown()
        return status ? status.accountGroups ?? null : undefined
      },
      async cliModelHints() {
        await monitor.settled()
        return resolveCliModelHints(monitor.lastKnown(), storedModels)
      },
      async hiddenPaymentMethods() {
        await monitor.settled()
        return resolveHiddenPaymentMethodsFor(monitor.lastKnown() ?? storedSwitches, version, platforms)
      },
    },
  }
}
