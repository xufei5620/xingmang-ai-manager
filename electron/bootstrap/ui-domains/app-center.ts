import path from 'node:path'
import { createAppChoiceStore } from '../../app-center/choice-store'
import { createAppCenterService } from '../../app-center/service'
import { createAppWaiting } from '../../app-center/waiting'
import type { AppCenterDomainService } from '../../ui-bridge/core/app-center-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

export function createAppCenterRuntime(environment: UiDomainEnvironment): UiDomainRuntime<AppCenterDomainService> {
  const waiting = createAppWaiting({
    sources: () => environment.messageSources(),
    onReadFailed: (source, error) => environment.runtimeLog.exception('main', 'app-center.waiting-read-failed', error, { source }),
    onChange: (appId) => {
      void appCenter.activityChanged(appId).catch((error: unknown) => {
        environment.runtimeLog.exception('main', 'app-center.activity-update-failed', error, { appId })
      })
    },
  })
  const appCenter = createAppCenterService({
    store: createAppChoiceStore(path.join(environment.userDataDirectory, 'app-center')),
    captureAccount: () => environment.captureAccount(),
    connectedDomainIds: () => environment.connectedDomainIds(),
    async readActivity() {
      const reported = environment.readAppActivity()
      const { items, failedDomainIds } = await waiting.read()
      return { items: [...reported.items, ...items], failedDomainIds: [...reported.failedDomainIds, ...failedDomainIds] }
    },
    noteReadFailure: (error) => environment.runtimeLog.exception('main', 'app-center.choice-read-failed', error),
  })
  return {
    service: appCenter.service,
    // 同一个人续期时草稿、停在哪一页都不动。
    accountChanged: ({ lease, userChanged }) => { if (userChanged) appCenter.resetForAccount(lease) },
    rendererReleased: () => appCenter.resetView(),
    dispose() {
      waiting.dispose()
      appCenter.dispose()
    },
  }
}
