import { ORCA_WORKBENCH_CONTRACT_VERSION } from '../../adapters/orca'
import type { WorkbenchPingResult, WorkbenchStateSnapshot } from '../../orca-workbench-host'
import type { IpcHandlerContext } from './context'

function unreadyStateSnapshot(): WorkbenchStateSnapshot {
  return {
    contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
    phase: 'unauthenticated',
    lease: null,
    tenantScopeLabel: null,
    helper: null,
    bundlePresent: false,
    reason: null,
    updatedAt: 0,
  }
}

function unreadyPingResult(): WorkbenchPingResult {
  return {
    ok: false,
    phase: 'unauthenticated',
    pid: null,
    latencyMs: null,
    uptimeMs: null,
    decloudActive: true,
    blockedCloudAttempts: null,
    dbOpen: null,
    message: '工作台宿主尚未就绪',
  }
}

export function registerWorkbenchHandlers(ctx: IpcHandlerContext): void {
  const { options, registerTrustedHandler } = ctx

  registerTrustedHandler('workbench:get-state', () => {
    return options.orcaWorkbenchHost?.getState() ?? unreadyStateSnapshot()
  })

  registerTrustedHandler('workbench:retry-mount', () => {
    return options.orcaWorkbenchHost?.retryMount() ?? Promise.resolve(unreadyStateSnapshot())
  })

  registerTrustedHandler('workbench:ping', () => {
    return options.orcaWorkbenchHost?.ping() ?? Promise.resolve(unreadyPingResult())
  })
}
