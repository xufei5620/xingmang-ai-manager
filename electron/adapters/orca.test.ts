import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ORCA_WORKBENCH_CONTRACT_VERSION,
  createOrcaWorkbenchAdapter,
  resolveOrcaWorkbenchBundlePath,
  type OrcaAdapterLease,
} from './orca'

const leaseXm1: OrcaAdapterLease = { siteId: 'xm', userId: 1001, sessionRevision: 1 }
const leaseXm2: OrcaAdapterLease = { siteId: 'xm', userId: 1001, sessionRevision: 2 }
const leaseApi1: OrcaAdapterLease = { siteId: 'api', userId: 1001, sessionRevision: 1 }

const baseContext = {
  appVersion: '1.0.0',
  userDataPath: '/tmp/xingmang-test-userdata',
  isFeatureEnabled: () => true,
}

describe('createOrcaWorkbenchAdapter', () => {
  it('locks the bundle path strictly inside dist-orca/main/xm-workbench.js', () => {
    const appRoot = path.resolve('/app-root')
    const resolved = resolveOrcaWorkbenchBundlePath(appRoot)
    expect(resolved).toBe(path.join(appRoot, 'dist-orca', 'main', 'xm-workbench.js'))
  })

  it('returns missing-bundle safely without falling back to upstream index when sub-bundle does not exist', async () => {
    const loadBundle = vi.fn()
    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => false,
      loadBundle,
    })

    const outcome = await adapter.mount(leaseXm1, baseContext)
    expect(outcome.status).toBe('missing-bundle')
    expect(loadBundle).not.toHaveBeenCalled()
    expect(adapter.currentLease()).toBeNull()
  })

  it('shares a single in-flight initialization under concurrent mounts and reuses on second mount of same lease', async () => {
    const dispose = vi.fn()
    let releaseMount!: () => void
    const mountGate = new Promise<void>((resolve) => { releaseMount = resolve })
    const mountFn = vi.fn(async (ctx) => {
      await mountGate
      return { contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION, lease: ctx.lease, dispose }
    })

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      loadBundle: () => ({ mount: mountFn }),
    })

    const p1 = adapter.mount(leaseXm1, baseContext)
    const p2 = adapter.mount(leaseXm1, baseContext)
    releaseMount()
    const [r1, r2] = await Promise.all([p1, p2])

    expect(r1.status).toBe('ok')
    expect(r2.status).toBe('ok')
    expect(mountFn).toHaveBeenCalledTimes(1)

    const r3 = await adapter.mount(leaseXm1, baseContext)
    expect(r3.status).toBe('ok')
    if (r3.status === 'ok') expect(r3.reused).toBe(true)
    expect(mountFn).toHaveBeenCalledTimes(1)
  })

  it('rolls back partial initialization on failure and remains recoverable on retry', async () => {
    const onRollback = vi.fn()
    let shouldFail = true
    const dispose = vi.fn()
    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      onRollback,
      loadBundle: () => ({
        mount: async (ctx) => {
          if (shouldFail) throw new Error('boom-during-mount')
          return { contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION, lease: ctx.lease, dispose }
        },
      }),
    })

    const failed = await adapter.mount(leaseXm1, baseContext)
    expect(failed.status).toBe('failed')
    expect(onRollback).toHaveBeenCalledExactlyOnceWith(leaseXm1, 'boom-during-mount')
    expect(adapter.currentLease()).toBeNull()

    shouldFail = false
    const recovered = await adapter.mount(leaseXm1, baseContext)
    expect(recovered.status).toBe('ok')
    expect(adapter.currentLease()).toEqual(leaseXm1)
  })

  it('disposes the previous lease before mounting a new site or sessionRevision', async () => {
    const events: string[] = []
    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      loadBundle: () => ({
        mount: async (ctx) => {
          const key = `${ctx.lease.siteId}:${ctx.lease.userId}:${ctx.lease.sessionRevision}`
          events.push(`mount:${key}`)
          return {
            contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: ctx.lease,
            dispose: () => { events.push(`dispose:${key}`) },
          }
        },
      }),
    })

    await adapter.mount(leaseXm1, baseContext)
    await adapter.mount(leaseXm2, baseContext)
    await adapter.mount(leaseApi1, baseContext)

    expect(events).toEqual([
      'mount:xm:1001:1',
      'dispose:xm:1001:1',
      'mount:xm:1001:2',
      'dispose:xm:1001:2',
      'mount:api:1001:1',
    ])
  })

  it('makes repeated dispose() calls idempotent and safe', async () => {
    const dispose = vi.fn()
    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      loadBundle: () => ({
        mount: async (ctx) => ({ contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION, lease: ctx.lease, dispose }),
      }),
    })

    await adapter.mount(leaseXm1, baseContext)
    await adapter.dispose()
    await adapter.dispose()

    expect(dispose).toHaveBeenCalledTimes(1)
    expect(adapter.currentLease()).toBeNull()
  })
})
