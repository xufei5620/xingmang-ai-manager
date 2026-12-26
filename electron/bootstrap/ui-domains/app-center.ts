import path from 'node:path'
import { createAppChoiceStore } from '../../app-center/choice-store'
import { createAppCenterService } from '../../app-center/service'
import type { AppCenterDomainService } from '../../ui-bridge/core/app-center-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

export function createAppCenterRuntime(environment: UiDomainEnvironment): UiDomainRuntime<AppCenterDomainService> {
  const appCenter = createAppCenterService({
    store: createAppChoiceStore(path.join(environment.userDataDirectory, 'app-center')),
    captureAccount: () => environment.captureAccount(),
    connectedDomainIds: () => environment.connectedDomainIds(),
    readActivity: () => environment.readAppActivity(),
    noteReadFailure: (error) => environment.runtimeLog.exception('main', 'app-center.choice-read-failed', error),
  })
  return {
    service: appCenter.service,
    // 同一个人续期时草稿、停在哪一页都不动。
    accountChanged: ({ lease, userChanged }) => { if (userChanged) appCenter.resetForAccount(lease) },
    rendererReleased: () => appCenter.resetView(),
    dispose: () => appCenter.dispose(),
  }
}
