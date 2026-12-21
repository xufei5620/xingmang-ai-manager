import path from 'node:path'
import type { IpcRegistrationOptions } from '../../../../electron/ipc'
import type { RuntimeLogStore } from '../../../../electron/runtime-log'
import type { OrcaRealm } from '../realm'

export interface OrcaToolsOptions extends Pick<OrcaRealm, 'accountService' | 'realmAccounts' | 'accountWork'
  | 'accountSessionReady' | 'settingsStore' | 'credentialPersistence' | 'routes'> {
  /** This flag is set by the desktop host, never by an IPC argument. */
  enabled: boolean
  dataDir: string
  appRoot: string
  runtimeLog: RuntimeLogStore
  onToolEvent?(channel: string, payload: unknown): void
  onSystemSnapshot?: IpcRegistrationOptions['onSystemSnapshot']
}

export type OrcaTools = Awaited<ReturnType<typeof import('./runtime').createToolsRuntime>>

/** Keep this import safe in preview, offline tests and the ordinary Orca startup path. */
export async function createOrcaTools(options: OrcaToolsOptions): Promise<OrcaTools> {
  if (options?.enabled !== true) throw new Error('尚未启用星芒工具服务。')
  if (![options.dataDir, options.appRoot].every((value) => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0'))) {
    throw new Error('请指定星芒工具的应用目录和独立数据目录。')
  }
  if (!options.accountService || options.realmAccounts?.client !== options.accountService
    || typeof options.accountService.getActiveSiteId !== 'function' || typeof options.accountService.getSessionRevision !== 'function'
    || typeof options.realmAccounts.withServiceAuthorization !== 'function' || typeof options.realmAccounts.assertReady !== 'function'
    || typeof options.accountWork?.run !== 'function' || typeof options.accountWork.whenIdle !== 'function'
    || typeof options.accountSessionReady?.then !== 'function' || typeof options.runtimeLog?.log !== 'function'
    || typeof options.settingsStore?.dataDirectory !== 'string' || path.resolve(options.settingsStore.dataDirectory) !== path.resolve(options.dataDir)
    || !['durable', 'session-only'].includes(options.credentialPersistence)
    || typeof options.routes?.sessionFetch !== 'function' || typeof options.routes.relayFetch !== 'function'
    || typeof options.routes.routedRelayFetch !== 'function' || typeof options.routes.systemProxyFetch !== 'function'
    || typeof options.routes.resolveProxy !== 'function' || typeof options.routes.resolveSystemProxy !== 'function'
    || typeof options.routes.reloadProxyConfig !== 'function' || typeof options.routes.relayRouting?.lines !== 'function'
    || typeof options.routes.relayRouteController?.lines !== 'function') {
    throw new Error('星芒工具缺少独立的账号、设置或下载服务。')
  }
  const { createToolsRuntime } = await import('./runtime')
  return createToolsRuntime(options)
}
