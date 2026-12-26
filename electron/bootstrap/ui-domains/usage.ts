import { createUsageAdapter } from '../../adapters/usage'
import type { UsageDomainService } from '../../ui-bridge/core/usage-contract'
import { createMainWindowDocumentSaver } from './document-saver'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

export function createUsageRuntime(environment: UiDomainEnvironment): UiDomainRuntime<UsageDomainService> {
  const adapter = createUsageAdapter({
    client: environment.accountClient,
    assertReady() {
      if (!environment.captureAccount()) throw new Error('账号正在切换')
    },
    save: createMainWindowDocumentSaver(environment),
  })
  return {
    service: adapter.service,
    accountChanged: () => adapter.resetForAccountSwitch(),
    dispose: () => adapter.dispose(),
  }
}
