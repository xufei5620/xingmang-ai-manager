import path from 'node:path'
import { createInvoiceAdapter } from '../../adapters/invoice'
import { createInvoiceDefaultsStore } from '../../adapters/invoice-defaults-store'
import type { InvoiceDomainService } from '../../ui-bridge/core/invoice-contract'
import { createMainWindowDocumentSaver } from './document-saver'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

export function createInvoiceRuntime(environment: UiDomainEnvironment): UiDomainRuntime<InvoiceDomainService> | null {
  const authorize = environment.authorizeAccountRequest
  if (!authorize) return null
  const adapter = createInvoiceAdapter({
    client: environment.accountClient,
    assertReady() {
      if (!environment.captureAccount()) throw new Error('账号正在切换')
    },
    defaults: createInvoiceDefaultsStore(path.join(environment.userDataDirectory, 'invoice-defaults')),
    save: createMainWindowDocumentSaver(environment),
    fetch: environment.sessionFetch,
    authorize,
  })
  return {
    service: adapter.service,
    accountChanged: () => adapter.resetForAccountSwitch(),
    dispose: () => adapter.dispose(),
  }
}
