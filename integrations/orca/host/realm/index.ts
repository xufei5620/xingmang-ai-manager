import path from 'node:path'
import type { AccountPaymentWindowTerminalEvent, AccountSessionState } from '../../../../electron/ipc-contract'
import type { PackageSite } from '../../../../electron/package-site'
import type { RuntimeLogStore } from '../../../../electron/runtime-log'

export interface OrcaRealmOptions {
  /** Supplied by the main process. Never derive a path or a site from a renderer request. */
  dataDir: string
  runtimeLog: RuntimeLogStore
  packageSite?: PackageSite
  onSessionChanged(session: AccountSessionState): void
  onBeforeAccountChange?(): Promise<void>
  onPaymentTerminal?(event: AccountPaymentWindowTerminalEvent): void
  onVaultRecovered?(): void
}

export type OrcaRealm = ReturnType<typeof import('./runtime').createRealmRuntime>
export type OrcaRealmRoutes = OrcaRealm['routes']

/** Importing the bridge alone must not touch Electron, a credential file or the network. */
export async function createOrcaRealm(options: OrcaRealmOptions): Promise<OrcaRealm> {
  if (typeof options?.dataDir !== 'string' || !path.isAbsolute(options.dataDir) || options.dataDir.includes('\0')) {
    throw new Error('请为星芒账号指定独立的数据目录。')
  }
  const { createRealmRuntime } = await import('./runtime')
  return createRealmRuntime(options)
}
