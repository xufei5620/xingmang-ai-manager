import fs from 'node:fs'
import path from 'node:path'
import {
  createOrcaWorkbenchAdapter,
  ORCA_WORKBENCH_CONTRACT_VERSION,
  type OrcaAdapterLease,
  type OrcaRemoteFeatureId,
  type OrcaWorkbenchAdapterOptions,
} from './adapters/orca'

export type OrcaWorkbenchHostPhase =
  | 'unauthenticated'
  | 'disabled'
  | 'mounting'
  | 'ready'
  | 'missing-bundle'
  | 'failed'

export interface WorkbenchHelperState {
  readonly id: 'orca-backend'
  readonly runtime: 'utility-process'
  readonly pid: number | null
  readonly alive: boolean
  readonly decloudActive: boolean
  readonly blockedCloudAttempts: number | null
  readonly tenantStorageRelativePath: string
}

export interface WorkbenchStateSnapshot {
  readonly contractVersion: typeof ORCA_WORKBENCH_CONTRACT_VERSION
  readonly phase: OrcaWorkbenchHostPhase
  readonly lease: OrcaAdapterLease | null
  readonly tenantScopeLabel: string | null
  readonly helper: WorkbenchHelperState | null
  readonly bundlePresent: boolean
  readonly reason: string | null
  readonly updatedAt: number
}

export interface WorkbenchPingResult {
  readonly ok: boolean
  readonly phase: OrcaWorkbenchHostPhase
  readonly pid: number | null
  readonly latencyMs: number | null
  readonly uptimeMs: number | null
  readonly decloudActive: boolean
  readonly blockedCloudAttempts: number | null
  readonly dbOpen: boolean | null
  readonly message: string
}

export interface OrcaWorkbenchHostOptions {
  readonly appRoot: string
  readonly appVersion: string
  readonly userDataRoot: string
  readonly isFeatureEnabled: (featureId: OrcaRemoteFeatureId) => boolean
  readonly adapterOptions?: Partial<Omit<OrcaWorkbenchAdapterOptions, 'appRoot'>>
  readonly log?: (
    level: 'info' | 'warn' | 'error',
    event: string,
    message: string,
    detail?: Record<string, unknown>,
  ) => void
}

export type OrcaAccountLeaseInput = OrcaAdapterLease | null

export function orcaAdapterSiteIdFromRelaySite(siteId: 'solov' | 'solov-api'): 'xm' | 'api' {
  return siteId === 'solov-api' ? 'api' : 'xm'
}

export function orcaRealmDirectoryName(siteId: 'xm' | 'api'): 'solov' | 'solov-api' {
  return siteId === 'api' ? 'solov-api' : 'solov'
}

export function resolveOrcaTenantScopeLabel(lease: OrcaAdapterLease): string {
  if (!Number.isInteger(lease.userId) || lease.userId <= 0) {
    throw new Error(`非法的用户标识：${String(lease.userId)}`)
  }
  return `orca/${orcaRealmDirectoryName(lease.siteId)}/user-${lease.userId}`
}

export function resolveOrcaTenantUserDataPath(userDataRoot: string, lease: OrcaAdapterLease): string {
  const normalizedRoot = path.resolve(userDataRoot)
  const orcaBase = path.resolve(normalizedRoot, 'orca')
  const realm = orcaRealmDirectoryName(lease.siteId)
  if (!Number.isInteger(lease.userId) || lease.userId <= 0) {
    throw new Error(`非法的用户标识：${String(lease.userId)}`)
  }
  const target = path.resolve(orcaBase, realm, `user-${lease.userId}`)
  const expectedParent = path.resolve(orcaBase, realm)
  if (path.dirname(target) !== expectedParent || !target.startsWith(orcaBase + path.sep)) {
    throw new Error('非法的 Orca 租户数据路径')
  }
  return target
}

function sameLease(left: OrcaAdapterLease | null, right: OrcaAdapterLease | null): boolean {
  if (!left || !right) return left === right
  return (
    left.siteId === right.siteId &&
    left.userId === right.userId &&
    left.sessionRevision === right.sessionRevision
  )
}

function cloneLease(lease: OrcaAdapterLease): OrcaAdapterLease {
  return {
    siteId: lease.siteId,
    userId: lease.userId,
    sessionRevision: lease.sessionRevision,
  }
}

export function createOrcaWorkbenchHost(options: OrcaWorkbenchHostOptions) {
  const exists = options.adapterOptions?.exists ?? ((targetPath: string) => fs.existsSync(targetPath))
  const adapter = createOrcaWorkbenchAdapter({
    appRoot: options.appRoot,
    exists,
    loadBundle: options.adapterOptions?.loadBundle,
    onRollback: (lease, reason) => {
      options.log?.('warn', 'workbench.mount.rollback', `Orca 工作台挂载回滚：${reason}`, {
        siteId: lease.siteId,
        userId: lease.userId,
        sessionRevision: lease.sessionRevision,
      })
      return options.adapterOptions?.onRollback?.(lease, reason)
    },
  })

  const listeners = new Set<(snapshot: WorkbenchStateSnapshot) => void>()
  let desiredLease: OrcaAdapterLease | null = null
  let desiredEpoch = 0
  let disposed = false
  let operationQueue: Promise<void> = Promise.resolve()

  let snapshot: WorkbenchStateSnapshot = {
    contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
    phase: 'unauthenticated',
    lease: null,
    tenantScopeLabel: null,
    helper: null,
    bundlePresent: exists(adapter.bundlePath),
    reason: null,
    updatedAt: Date.now(),
  }

  function cloneSnapshot(): WorkbenchStateSnapshot {
    return {
      ...snapshot,
      lease: snapshot.lease ? cloneLease(snapshot.lease) : null,
      helper: snapshot.helper ? { ...snapshot.helper } : null,
    }
  }

  function publish(next: Omit<WorkbenchStateSnapshot, 'contractVersion' | 'updatedAt' | 'bundlePresent'>): void {
    snapshot = {
      contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
      bundlePresent: exists(adapter.bundlePath),
      updatedAt: Date.now(),
      ...next,
      lease: next.lease ? cloneLease(next.lease) : null,
      helper: next.helper ? { ...next.helper } : null,
    }
    const emitted = cloneSnapshot()
    for (const listener of listeners) {
      try {
        listener(emitted)
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  async function converge(epoch: number, forceRemount = false): Promise<void> {
    if (disposed || epoch !== desiredEpoch) return

    const target = desiredLease ? cloneLease(desiredLease) : null
    if (!target) {
      await adapter.dispose()
      if (disposed || epoch !== desiredEpoch) return
      publish({
        phase: 'unauthenticated',
        lease: null,
        tenantScopeLabel: null,
        helper: null,
        reason: null,
      })
      return
    }

    const scopeLabel = resolveOrcaTenantScopeLabel(target)

    if (!options.isFeatureEnabled('orca-workbench')) {
      await adapter.dispose()
      if (disposed || epoch !== desiredEpoch) return
      publish({
        phase: 'disabled',
        lease: target,
        tenantScopeLabel: scopeLabel,
        helper: null,
        reason: '工作台功能当前已通过远程配置停用，恢复后可重新启用。',
      })
      return
    }

    if (forceRemount) {
      await adapter.dispose()
      if (disposed || epoch !== desiredEpoch) return
    }

    const currentLease = adapter.currentLease()
    if (!forceRemount && currentLease && sameLease(currentLease, target) && snapshot.phase === 'ready') {
      return
    }

    publish({
      phase: 'mounting',
      lease: target,
      tenantScopeLabel: scopeLabel,
      helper: null,
      reason: null,
    })

    const userDataPath = resolveOrcaTenantUserDataPath(options.userDataRoot, target)
    const outcome = await adapter.mount(target, {
      appVersion: options.appVersion,
      userDataPath,
      isFeatureEnabled: options.isFeatureEnabled,
    })

    if (disposed || epoch !== desiredEpoch || !options.isFeatureEnabled('orca-workbench')) {
      if (outcome.status === 'ok') {
        await adapter.dispose()
      }
      if (!disposed && epoch === desiredEpoch && !options.isFeatureEnabled('orca-workbench')) {
        publish({
          phase: 'disabled',
          lease: target,
          tenantScopeLabel: scopeLabel,
          helper: null,
          reason: '工作台功能当前已通过远程配置停用，恢复后可重新启用。',
        })
      }
      return
    }

    if (outcome.status === 'missing-bundle') {
      options.log?.('warn', 'workbench.mount.missing-bundle', outcome.reason, {
        siteId: target.siteId,
        userId: target.userId,
        sessionRevision: target.sessionRevision,
      })
      publish({
        phase: 'missing-bundle',
        lease: target,
        tenantScopeLabel: scopeLabel,
        helper: null,
        reason: outcome.reason,
      })
      return
    }

    if (outcome.status === 'failed') {
      options.log?.('error', 'workbench.mount.failed', `工作台挂载失败：${outcome.reason}`, {
        siteId: target.siteId,
        userId: target.userId,
        sessionRevision: target.sessionRevision,
      })
      publish({
        phase: 'failed',
        lease: target,
        tenantScopeLabel: scopeLabel,
        helper: null,
        reason: outcome.reason,
      })
      return
    }

    const diagnostics = adapter.currentDiagnostics()
    publish({
      phase: 'ready',
      lease: target,
      tenantScopeLabel: scopeLabel,
      helper: {
        id: 'orca-backend',
        runtime: 'utility-process',
        pid: diagnostics?.pid ?? null,
        alive: diagnostics?.alive ?? true,
        decloudActive: diagnostics?.decloudActive ?? true,
        blockedCloudAttempts: snapshot.helper?.blockedCloudAttempts ?? 0,
        tenantStorageRelativePath: diagnostics?.tenantStorageRelativePath ?? 'profiles/default/profile-state.db',
      },
      reason: null,
    })
    options.log?.('info', 'workbench.mount.ready', 'Orca 工作台隔离后端已挂载就绪', {
      siteId: target.siteId,
      userId: target.userId,
      sessionRevision: target.sessionRevision,
      pid: diagnostics?.pid ?? null,
      reused: outcome.reused,
    })
  }

  function schedule(forceRemount = false): Promise<WorkbenchStateSnapshot> {
    const epoch = ++desiredEpoch
    const run = operationQueue.then(() => converge(epoch, forceRemount))
    operationQueue = run.catch(() => undefined)
    return run.then(() => cloneSnapshot())
  }

  function syncAccount(nextLease: OrcaAccountLeaseInput): Promise<WorkbenchStateSnapshot> {
    if (disposed) return Promise.resolve(cloneSnapshot())
    const normalized = nextLease ? cloneLease(nextLease) : null
    if (sameLease(desiredLease, normalized) && (normalized === null ? snapshot.phase === 'unauthenticated' : true)) {
      return operationQueue.then(() => cloneSnapshot())
    }
    desiredLease = normalized
    return schedule(false)
  }

  function syncRemoteFeatureEnabled(): Promise<WorkbenchStateSnapshot> {
    if (disposed) return Promise.resolve(cloneSnapshot())
    const enabled = options.isFeatureEnabled('orca-workbench')
    if (!desiredLease) {
      return operationQueue.then(() => cloneSnapshot())
    }
    if (!enabled && snapshot.phase !== 'disabled') {
      return schedule(false)
    }
    if (enabled && snapshot.phase === 'disabled') {
      return schedule(false)
    }
    return operationQueue.then(() => cloneSnapshot())
  }

  async function quiesce(): Promise<void> {
    if (disposed) return
    desiredLease = null
    const epoch = ++desiredEpoch
    const run = operationQueue.then(async () => {
      await adapter.dispose()
      if (!disposed && epoch === desiredEpoch) {
        publish({
          phase: 'unauthenticated',
          lease: null,
          tenantScopeLabel: null,
          helper: null,
          reason: null,
        })
      }
    })
    operationQueue = run.catch(() => undefined)
    await run
  }

  function retryMount(): Promise<WorkbenchStateSnapshot> {
    if (disposed) return Promise.resolve(cloneSnapshot())
    if (!desiredLease) return Promise.resolve(cloneSnapshot())
    return schedule(true)
  }

  async function ping(): Promise<WorkbenchPingResult> {
    await operationQueue
    if (disposed || snapshot.phase !== 'ready' || !adapter.currentLease()) {
      return {
        ok: false,
        phase: snapshot.phase,
        pid: snapshot.helper?.pid ?? null,
        latencyMs: null,
        uptimeMs: null,
        decloudActive: true,
        blockedCloudAttempts: snapshot.helper?.blockedCloudAttempts ?? null,
        dbOpen: null,
        message: snapshot.reason ?? '工作台尚未挂载就绪',
      }
    }
    try {
      const result = await adapter.ping()
      if (snapshot.helper) {
        publish({
          phase: snapshot.phase,
          lease: snapshot.lease,
          tenantScopeLabel: snapshot.tenantScopeLabel,
          helper: {
            ...snapshot.helper,
            pid: result.pid ?? snapshot.helper.pid,
            alive: result.ok,
            decloudActive: result.decloudActive,
            blockedCloudAttempts: result.blockedCloudAttempts,
          },
          reason: snapshot.reason,
        })
      }
      return {
        ok: result.ok,
        phase: snapshot.phase,
        pid: result.pid,
        latencyMs: result.latencyMs,
        uptimeMs: result.uptimeMs,
        decloudActive: result.decloudActive,
        blockedCloudAttempts: result.blockedCloudAttempts,
        dbOpen: result.dbOpen,
        message: result.ok ? '工作台隔离后端连接正常' : '工作台隔离后端未响应',
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        phase: snapshot.phase,
        pid: snapshot.helper?.pid ?? null,
        latencyMs: null,
        uptimeMs: null,
        decloudActive: true,
        blockedCloudAttempts: snapshot.helper?.blockedCloudAttempts ?? null,
        dbOpen: false,
        message: reason,
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) {
      await operationQueue
      return
    }
    disposed = true
    desiredLease = null
    desiredEpoch += 1
    const run = operationQueue.then(async () => {
      await adapter.dispose()
      publish({
        phase: 'unauthenticated',
        lease: null,
        tenantScopeLabel: null,
        helper: null,
        reason: null,
      })
    })
    operationQueue = run.catch(() => undefined)
    await run
  }

  function getState(): WorkbenchStateSnapshot {
    return {
      ...cloneSnapshot(),
      bundlePresent: exists(adapter.bundlePath),
    }
  }

  function subscribe(listener: (state: WorkbenchStateSnapshot) => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    bundlePath: adapter.bundlePath,
    getState,
    subscribe,
    syncAccount,
    syncRemoteFeatureEnabled,
    quiesce,
    retryMount,
    ping,
    dispose,
  }
}

export type OrcaWorkbenchHost = ReturnType<typeof createOrcaWorkbenchHost>
