import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { OrcaRemoteFeatureId, OrcaWorkbenchBundleExports, OrcaWorkbenchMountContext } from './adapters/orca'
import {
  createOrcaWorkbenchHost,
  orcaAdapterSiteIdFromRelaySite,
  resolveOrcaTenantScopeLabel,
  resolveOrcaTenantUserDataPath,
  type WorkbenchStateSnapshot,
} from './orca-workbench-host'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('createOrcaWorkbenchHost', () => {
  const userDataRoot = path.join(os.tmpdir(), 'xingmang-wb-host-test')

  it('maps siteId to strict tenant paths without escaping userData/orca/<realm>/user-<userId>', () => {
    expect(orcaAdapterSiteIdFromRelaySite('solov')).toBe('xm')
    expect(orcaAdapterSiteIdFromRelaySite('solov-api')).toBe('api')
    expect(resolveOrcaTenantScopeLabel({ siteId: 'xm', userId: 42, sessionRevision: 1 })).toBe('orca/solov/user-42')
    expect(resolveOrcaTenantUserDataPath(userDataRoot, { siteId: 'xm', userId: 42, sessionRevision: 1 })).toBe(
      path.resolve(userDataRoot, 'orca', 'solov', 'user-42'),
    )
    expect(resolveOrcaTenantUserDataPath(userDataRoot, { siteId: 'api', userId: 9, sessionRevision: 2 })).toBe(
      path.resolve(userDataRoot, 'orca', 'solov-api', 'user-9'),
    )
    expect(() => resolveOrcaTenantUserDataPath(userDataRoot, { siteId: 'xm', userId: -1, sessionRevision: 1 })).toThrow()
  })

  it('keeps 0 helper processes before login, mounts on login, isolates account switches, and cleans up on logout/dispose', async () => {
    const disposes: string[] = []
    const contexts: OrcaWorkbenchMountContext[] = []
    const loadBundle = vi.fn((): OrcaWorkbenchBundleExports => ({
      mount(context) {
        contexts.push(context)
        const key = `${context.lease.siteId}:${context.lease.userId}#${context.lease.sessionRevision}`
        return {
          contractVersion: 1,
          lease: context.lease,
          getDiagnostics: () => ({
            helperId: 'orca-backend',
            pid: 1000 + context.lease.userId,
            alive: true,
            startedAt: 10,
            decloudActive: true,
            lease: context.lease,
            tenantStorageRelativePath: 'profiles/default/profile-state.db',
          }),
          ping: async () => ({
            ok: true,
            pid: 1000 + context.lease.userId,
            uptimeMs: 50,
            latencyMs: 2,
            decloudActive: true,
            blockedCloudAttempts: 0,
            dbOpen: true,
          }),
          dispose: async () => {
            disposes.push(key)
          },
        }
      },
    }))

    const disabledFeatures = new Set<OrcaRemoteFeatureId>()
    const events: WorkbenchStateSnapshot[] = []
    const host = createOrcaWorkbenchHost({
      appRoot: path.join(os.tmpdir(), 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: (id) => !disabledFeatures.has(id),
      adapterOptions: {
        exists: () => true,
        loadBundle,
      },
    })
    const unsubscribe = host.subscribe((state) => events.push(state))

    expect(host.getState().phase).toBe('unauthenticated')
    expect(loadBundle).not.toHaveBeenCalled()

    const mountedA = await host.syncAccount({ siteId: 'xm', userId: 101, sessionRevision: 1 })
    expect(mountedA.phase).toBe('ready')
    expect(mountedA.tenantScopeLabel).toBe('orca/solov/user-101')
    expect(mountedA.helper?.pid).toBe(1101)
    expect(contexts[0]?.userDataPath).toBe(path.resolve(userDataRoot, 'orca', 'solov', 'user-101'))

    const pingA = await host.ping()
    expect(pingA).toMatchObject({ ok: true, pid: 1101, dbOpen: true, decloudActive: true })

    // 同一租约不重复拉起新进程
    await host.syncAccount({ siteId: 'xm', userId: 101, sessionRevision: 1 })
    expect(loadBundle).toHaveBeenCalledTimes(1)

    // 切换到历史站账号 B：必须先销毁 A 再挂载 B
    const mountedB = await host.syncAccount({ siteId: 'api', userId: 202, sessionRevision: 2 })
    expect(disposes).toEqual(['xm:101#1'])
    expect(mountedB.phase).toBe('ready')
    expect(mountedB.tenantScopeLabel).toBe('orca/solov-api/user-202')
    expect(mountedB.helper?.pid).toBe(1202)

    // 远程开关关掉工作台：立即回收正在运行的助手进程并停留在 disabled
    disabledFeatures.add('orca-workbench')
    const disabledState = await host.syncRemoteFeatureEnabled()
    expect(disabledState.phase).toBe('disabled')
    expect(disposes).toEqual(['xm:101#1', 'api:202#2'])

    // 开关恢复后重新挂载
    disabledFeatures.delete('orca-workbench')
    const reenabledState = await host.syncRemoteFeatureEnabled()
    expect(reenabledState.phase).toBe('ready')
    expect(reenabledState.helper?.pid).toBe(1202)

    // 登出与销毁：全部清理
    await host.syncAccount(null)
    expect(host.getState().phase).toBe('unauthenticated')
    expect(disposes).toEqual(['xm:101#1', 'api:202#2', 'api:202#2'])

    await host.dispose()
    unsubscribe()
    expect(events.length).toBeGreaterThanOrEqual(4)
  })

  it('stays recoverable in missing-bundle when dist-orca/main/xm-workbench.js is absent', async () => {
    const host = createOrcaWorkbenchHost({
      appRoot: path.join(os.tmpdir(), 'missing-app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => false,
        loadBundle: vi.fn(),
      },
    })

    const state = await host.syncAccount({ siteId: 'xm', userId: 5, sessionRevision: 1 })
    expect(state.phase).toBe('missing-bundle')
    expect(state.bundlePresent).toBe(false)
    expect(state.helper).toBeNull()
    await expect(host.ping()).resolves.toMatchObject({ ok: false, phase: 'missing-bundle' })
    await host.dispose()
  })

  it('disposes a slow stale mount if quiesce or logout happens mid-flight', async () => {
    const mountEntered = deferred<void>()
    const gate = deferred<void>()
    let disposedStale = false
    const host = createOrcaWorkbenchHost({
      appRoot: path.join(os.tmpdir(), 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        loadBundle: () => ({
          async mount(context) {
            mountEntered.resolve()
            await gate.promise
            return {
              contractVersion: 1,
              lease: context.lease,
              dispose: () => {
                disposedStale = true
              },
            }
          },
        }),
      },
    })

    const pendingMount = host.syncAccount({ siteId: 'xm', userId: 88, sessionRevision: 1 })
    await mountEntered.promise
    const quiescing = host.quiesce()
    gate.resolve()
    await Promise.all([pendingMount, quiescing])

    expect(disposedStale).toBe(true)
    expect(host.getState().phase).toBe('unauthenticated')
  })
})
