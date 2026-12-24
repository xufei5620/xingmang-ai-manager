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

  it('serializes concurrent 1 -> 2 -> 3 switches with zero leaked instances and ends cleanly on 3', async () => {
    const leaseXm3: OrcaAdapterLease = { siteId: 'xm', userId: 1001, sessionRevision: 3 }
    const events: string[] = []
    let activeInstances = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      loadBundle: () => ({
        mount: async (ctx) => {
          const rev = ctx.lease.sessionRevision
          events.push(`start:${rev}`)
          if (rev === 1) await firstGate
          activeInstances += 1
          return {
            contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: ctx.lease,
            dispose: () => {
              events.push(`dispose:${rev}`)
              activeInstances -= 1
            },
          }
        },
      }),
    })

    const p1 = adapter.mount(leaseXm1, baseContext)
    const p2 = adapter.mount(leaseXm2, baseContext)
    const p3 = adapter.mount(leaseXm3, baseContext)
    releaseFirst()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])

    expect([r1.status, r2.status, r3.status]).toEqual(['ok', 'ok', 'ok'])
    expect(events).toEqual(['start:1', 'dispose:1', 'start:2', 'dispose:2', 'start:3'])
    expect(adapter.currentLease()).toEqual(leaseXm3)
    expect(activeInstances).toBe(1)

    await adapter.dispose()
    expect(events).toEqual(['start:1', 'dispose:1', 'start:2', 'dispose:2', 'start:3', 'dispose:3'])
    expect(adapter.currentLease()).toBeNull()
    expect(activeInstances).toBe(0)
  })

  it('coalesces concurrent 1 -> 2 -> 2 switches so lease 2 initializes only once and exits with zero active instances', async () => {
    const events: string[] = []
    let activeInstances = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      loadBundle: () => ({
        mount: async (ctx) => {
          const rev = ctx.lease.sessionRevision
          events.push(`start:${rev}`)
          if (rev === 1) await firstGate
          activeInstances += 1
          return {
            contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: ctx.lease,
            dispose: () => {
              events.push(`dispose:${rev}`)
              activeInstances -= 1
            },
          }
        },
      }),
    })

    const p1 = adapter.mount(leaseXm1, baseContext)
    const p2a = adapter.mount(leaseXm2, baseContext)
    const p2b = adapter.mount(leaseXm2, baseContext)
    releaseFirst()
    const [r1, r2a, r2b] = await Promise.all([p1, p2a, p2b])

    expect([r1.status, r2a.status, r2b.status]).toEqual(['ok', 'ok', 'ok'])
    expect(events).toEqual(['start:1', 'dispose:1', 'start:2'])
    expect(events.filter((e) => e === 'start:2')).toHaveLength(1)
    expect(adapter.currentLease()).toEqual(leaseXm2)
    expect(activeInstances).toBe(1)

    await adapter.dispose()
    expect(events).toEqual(['start:1', 'dispose:1', 'start:2', 'dispose:2'])
    expect(adapter.currentLease()).toBeNull()
    expect(activeInstances).toBe(0)
  })

  it('disposes handle and rolls back when mounted handle returns mismatched lease metadata', async () => {
    const onRollback = vi.fn()
    const wrongDispose = vi.fn()
    let activeInstances = 0

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      onRollback,
      loadBundle: () => ({
        mount: async (ctx) => {
          activeInstances += 1
          return {
            contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: { siteId: ctx.lease.siteId, userId: ctx.lease.userId, sessionRevision: 17 },
            dispose: () => {
              activeInstances -= 1
              wrongDispose()
            },
          }
        },
      }),
    })

    const outcome = await adapter.mount(leaseXm1, baseContext)
    expect(outcome.status).toBe('failed')
    if (outcome.status === 'failed') {
      expect(outcome.reason).toContain('返回的租约与请求不一致')
    }
    expect(wrongDispose).toHaveBeenCalledTimes(1)
    expect(onRollback).toHaveBeenCalledTimes(1)
    expect(onRollback.mock.calls[0][0]).toEqual(leaseXm1)
    expect(adapter.currentLease()).toBeNull()
    expect(activeInstances).toBe(0)
  })

  it('retains old handle and blocks remount across repeated switch retries after synchronous dispose throw until cleanup succeeds', async () => {
    let activeInstances = 0
    let disposeCallsFor1 = 0
    const mountCalls: number[] = []
    const onRollback = vi.fn()

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      onRollback,
      loadBundle: () => ({
        mount: async (ctx) => {
          const rev = ctx.lease.sessionRevision
          mountCalls.push(rev)
          activeInstances += 1
          return {
            contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: ctx.lease,
            dispose: () => {
              if (rev === 1) {
                disposeCallsFor1 += 1
                if (disposeCallsFor1 <= 2) {
                  throw new Error(`sync-dispose-fail-${disposeCallsFor1}`)
                }
              }
              activeInstances -= 1
            },
          }
        },
      }),
    })

    const m1 = await adapter.mount(leaseXm1, baseContext)
    expect(m1.status).toBe('ok')
    expect(activeInstances).toBe(1)

    const switchFail1 = await adapter.mount(leaseXm2, baseContext)
    expect(switchFail1.status).toBe('failed')
    expect(mountCalls).toEqual([1])
    expect(activeInstances).toBe(1)
    expect(adapter.currentLease()).toBeNull()

    const switchFail2 = await adapter.mount(leaseXm2, baseContext)
    expect(switchFail2.status).toBe('failed')
    expect(mountCalls).toEqual([1])
    expect(activeInstances).toBe(1)

    const switchOk = await adapter.mount(leaseXm2, baseContext)
    expect(switchOk.status).toBe('ok')
    expect(disposeCallsFor1).toBe(3)
    expect(mountCalls).toEqual([1, 2])
    expect(activeInstances).toBe(1)
    expect(adapter.currentLease()).toEqual(leaseXm2)

    await adapter.dispose()
    expect(activeInstances).toBe(0)
    expect(adapter.currentLease()).toBeNull()
  })

  it('retains old handle on async dispose rejection until dispose() retry succeeds, then mounts clean with zero leaks', async () => {
    let activeInstances = 0
    let failFirstDispose = true
    const mountCalls: number[] = []

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      loadBundle: () => ({
        mount: async (ctx) => {
          const rev = ctx.lease.sessionRevision
          mountCalls.push(rev)
          activeInstances += 1
          return {
            contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: ctx.lease,
            dispose: async () => {
              if (rev === 1 && failFirstDispose) {
                failFirstDispose = false
                throw new Error('async-dispose-reject')
              }
              activeInstances -= 1
            },
          }
        },
      }),
    })

    expect((await adapter.mount(leaseXm1, baseContext)).status).toBe('ok')
    expect(activeInstances).toBe(1)

    const switchFailed = await adapter.mount(leaseXm2, baseContext)
    expect(switchFailed.status).toBe('failed')
    expect(mountCalls).toEqual([1])
    expect(activeInstances).toBe(1)

    await adapter.dispose()
    expect(activeInstances).toBe(0)
    expect(adapter.currentLease()).toBeNull()

    const mounted2 = await adapter.mount(leaseXm2, baseContext)
    expect(mounted2.status).toBe('ok')
    expect(mountCalls).toEqual([1, 2])
    expect(activeInstances).toBe(1)

    await adapter.dispose()
    expect(activeInstances).toBe(0)
  })

  it('preserves mismatch reason when rejected handle cleanup fails and blocks remount until cleanup succeeds', async () => {
    let activeInstances = 0
    let remainingCleanupFailures = 2
    const mountCalls: number[] = []
    const rollbackReasons: string[] = []

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      onRollback: (_lease, reason) => {
        rollbackReasons.push(reason)
      },
      loadBundle: () => ({
        mount: async (ctx) => {
          const rev = ctx.lease.sessionRevision
          mountCalls.push(rev)
          activeInstances += 1
          return {
            contractVersion: (rev === 1
              ? ORCA_WORKBENCH_CONTRACT_VERSION + 1
              : ORCA_WORKBENCH_CONTRACT_VERSION) as typeof ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: ctx.lease,
            dispose: async () => {
              if (remainingCleanupFailures > 0) {
                remainingCleanupFailures -= 1
                throw new Error(`rejected-dispose-${remainingCleanupFailures}`)
              }
              activeInstances -= 1
            },
          }
        },
      }),
    })

    const mismatchFailed = await adapter.mount(leaseXm1, baseContext)
    expect(mismatchFailed.status).toBe('failed')
    if (mismatchFailed.status === 'failed') {
      expect(mismatchFailed.reason).toContain('契约版本不匹配')
      expect(mismatchFailed.reason).toContain('回收失败：rejected-dispose-1')
      expect(rollbackReasons).toEqual([mismatchFailed.reason])
    }
    expect(mountCalls).toEqual([1])
    expect(activeInstances).toBe(1)

    const blockedRemount = await adapter.mount(leaseXm2, baseContext)
    expect(blockedRemount.status).toBe('failed')
    expect(mountCalls).toEqual([1])
    expect(activeInstances).toBe(1)

    await adapter.dispose()
    expect(activeInstances).toBe(0)
    expect(adapter.currentLease()).toBeNull()

    const cleanMounted = await adapter.mount(leaseXm2, baseContext)
    expect(cleanMounted.status).toBe('ok')
    expect(mountCalls).toEqual([1, 2])
    expect(activeInstances).toBe(1)

    await adapter.dispose()
    expect(activeInstances).toBe(0)
  })

  it('catches synchronous onRollback throw, preserves original mount failure reason, and keeps queue usable', async () => {
    let activeInstances = 0

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      onRollback: () => {
        throw new Error('sync-rollback-boom')
      },
      loadBundle: () => ({
        mount: async (ctx) => {
          if (ctx.lease.sessionRevision === 1) {
            throw new Error('original-mount-error-sync-rollback')
          }
          activeInstances += 1
          return {
            contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: ctx.lease,
            dispose: async () => {
              activeInstances -= 1
            },
          }
        },
      }),
    })

    const failed = await adapter.mount(leaseXm1, baseContext)
    expect(failed.status).toBe('failed')
    if (failed.status === 'failed') {
      expect(failed.reason).toBe('original-mount-error-sync-rollback')
    }
    expect(adapter.currentLease()).toBeNull()

    const recovered = await adapter.mount(leaseXm2, baseContext)
    expect(recovered.status).toBe('ok')
    expect(adapter.currentLease()).toEqual(leaseXm2)
    expect(activeInstances).toBe(1)

    await adapter.dispose()
    expect(activeInstances).toBe(0)
  })

  it('catches asynchronous onRollback rejection, preserves original mount failure reason, and keeps queue usable', async () => {
    let activeInstances = 0

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      onRollback: async () => {
        throw new Error('async-rollback-boom')
      },
      loadBundle: () => ({
        mount: async (ctx) => {
          if (ctx.lease.sessionRevision === 1) {
            throw new Error('original-mount-error-async-rollback')
          }
          activeInstances += 1
          return {
            contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: ctx.lease,
            dispose: async () => {
              activeInstances -= 1
            },
          }
        },
      }),
    })

    const failed = await adapter.mount(leaseXm1, baseContext)
    expect(failed.status).toBe('failed')
    if (failed.status === 'failed') {
      expect(failed.reason).toBe('original-mount-error-async-rollback')
    }
    expect(adapter.currentLease()).toBeNull()

    const recovered = await adapter.mount(leaseXm2, baseContext)
    expect(recovered.status).toBe('ok')
    expect(adapter.currentLease()).toEqual(leaseXm2)
    expect(activeInstances).toBe(1)

    await adapter.dispose()
    expect(activeInstances).toBe(0)
  })

  it('2632-6: never reuses unexpectedly exited handle, invokes onUnexpectedExit, and refuses fake dbOpen when ping capability is absent', async () => {
    const mountCalls: number[] = []
    const exitListeners: Array<(detail: { code: number | null; pid: number | null }) => void> = []
    const unexpectedExits: Array<{ lease: OrcaAdapterLease; code: number | null; pid: number | null }> = []

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      onUnexpectedExit: (lease, detail) => {
        unexpectedExits.push({ lease, ...detail })
      },
      loadBundle: () => ({
        mount: async (ctx) => {
          const callNo = mountCalls.length + 1
          mountCalls.push(callNo)
          return {
            contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
            lease: ctx.lease,
            onExit: (listener) => {
              exitListeners.push(listener)
              return () => {
                const idx = exitListeners.indexOf(listener)
                if (idx >= 0) exitListeners.splice(idx, 1)
              }
            },
            getDiagnostics: () => ({
              helperId: 'orca-backend',
              pid: 3000 + callNo,
              alive: true,
              startedAt: 1,
              decloudActive: true,
              blockedCloudAttempts: 0,
              lease: ctx.lease,
              tenantStorageRelativePath: 'profiles/default/profile-state.db',
            }),
            dispose: () => undefined,
          }
        },
      }),
    })

    const m1 = await adapter.mount(leaseXm1, baseContext)
    expect(m1.status).toBe('ok')
    expect(adapter.isActiveHandleAlive()).toBe(true)

    // 没有 ping() 时不得伪造 ok: true / dbOpen: true
    await expect(adapter.ping()).resolves.toMatchObject({ ok: false, dbOpen: null })

    // 子进程意外退出：立刻清掉 activeLease 并通知宿主
    exitListeners.slice().forEach((listener) => listener({ code: 1, pid: 3001 }))
    expect(unexpectedExits).toEqual([{ lease: leaseXm1, code: 1, pid: 3001 }])
    expect(adapter.currentLease()).toBeNull()
    expect(adapter.isActiveHandleAlive()).toBe(false)

    // 同租约再次 mount 绝不能复用已退出句柄，必须重新启动新实例
    const m2 = await adapter.mount(leaseXm1, baseContext)
    expect(m2.status).toBe('ok')
    if (m2.status === 'ok') expect(m2.reused).toBe(false)
    expect(mountCalls).toEqual([1, 2])
    await adapter.dispose()
  })

  it('2632-3 (adapter): retains lingering startup helper cleanup across concurrent/retried dispose until exit succeeds', async () => {
    let killCleared = false
    let cleanupCalls = 0
    const mountFn = vi.fn(async () => {
      const err = new Error('启动超时（且旧助手进程未确认退出）')
      Object.defineProperty(err, 'disposeLingeringHelper', {
        enumerable: false,
        value: async () => {
          cleanupCalls += 1
          if (!killCleared) {
            throw new Error('kill() 返回 false 且进程未确认退出')
          }
        },
      })
      throw err
    })

    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      loadBundle: () => ({ mount: mountFn }),
    })

    const failedMount = await adapter.mount(leaseXm1, baseContext)
    expect(failedMount.status).toBe('failed')
    expect(adapter.hasPendingCleanup()).toBe(true)

    const [d1, d2] = await Promise.allSettled([adapter.dispose(), adapter.dispose()])
    expect(d1.status).toBe('rejected')
    expect(d2.status).toBe('rejected')
    expect(cleanupCalls).toBe(1)

    await expect(adapter.dispose()).rejects.toThrow(/未确认退出/)
    expect(cleanupCalls).toBe(2)

    // 残留未清空前禁止挂载下一个租约
    const blockedSwitch = await adapter.mount(leaseXm2, baseContext)
    expect(blockedSwitch.status).toBe('failed')
    expect(mountFn).toHaveBeenCalledTimes(1)

    killCleared = true
    await expect(adapter.dispose()).resolves.toBeUndefined()
    expect(adapter.hasPendingCleanup()).toBe(false)

    await expect(adapter.mount(leaseXm2, baseContext)).resolves.toMatchObject({ status: 'failed' })
    expect(mountFn).toHaveBeenCalledTimes(2)
  })

  it('2632-6 & 2632-8 (adapter): rejects ping when onExit fires before settling and validates shutdownAck evidence strictly', async () => {
    let exitCallback: ((detail: { code: number | null; pid: number | null }) => void) | null = null
    let withAck = false
    const adapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      loadBundle: () => ({
        mount: async (ctx) => ({
          contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
          lease: ctx.lease,
          onExit: (listener) => {
            exitCallback = listener
            return () => {
              if (exitCallback === listener) exitCallback = null
            }
          },
          getDiagnostics: () => ({
            helperId: 'orca-backend',
            pid: 8101,
            alive: true,
            startedAt: 1,
            decloudActive: true,
            blockedCloudAttempts: 0,
            shutdownAckReceived: withAck,
            finalBlockedCloudAttempts: withAck ? 3 : null,
            finalDecloudActive: withAck ? true : null,
            lease: ctx.lease,
            tenantStorageRelativePath: 'profiles/default/profile-state.db',
          }),
          ping: async () => {
            const res = {
              ok: true,
              pid: 8101,
              uptimeMs: 10,
              latencyMs: 1,
              decloudActive: true,
              blockedCloudAttempts: 0,
              dbOpen: true,
            }
            exitCallback?.({ code: 1, pid: 8101 })
            return res
          },
          dispose: async () => undefined,
        }),
      }),
    })

    await adapter.mount(leaseXm1, baseContext)
    await expect(adapter.ping()).rejects.toThrow(/已退出/)
    expect(adapter.currentLease()).toBeNull()

    // 重新挂载并无回执关停：evidence.verified 必须为 false 且 blockedCloudAttempts 为 null
    await adapter.mount(leaseXm1, baseContext)
    await adapter.dispose()
    expect(adapter.lastDisposedHelperEvidence()).toMatchObject({
      verified: false,
      shutdownAckReceived: false,
      blockedCloudAttempts: null,
    })
    expect(adapter.lastDisposedBlockedCloudAttempts()).toBeNull()

    // 收到合法 shutdown-ack 关停：evidence.verified 必须为 true 并返回最终计数 3
    withAck = true
    await adapter.mount(leaseXm2, baseContext)
    await adapter.dispose()
    expect(adapter.lastDisposedHelperEvidence()).toMatchObject({
      verified: true,
      shutdownAckReceived: true,
      blockedCloudAttempts: 3,
      decloudActive: true,
      reason: null,
    })
    expect(adapter.lastDisposedBlockedCloudAttempts()).toBe(3)

    // 冲突/倒退回执即使外层带着 shutdownAckReceived=true，也必须判 verified=false 并保留非零命中
    let conflictMode = false
    const conflictAdapter = createOrcaWorkbenchAdapter({
      appRoot: '/app-root',
      exists: () => true,
      loadBundle: () => ({
        mount: async (ctx) => ({
          contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
          lease: ctx.lease,
          getDiagnostics: () => ({
            helperId: 'orca-backend',
            pid: 8102,
            alive: false,
            startedAt: 1,
            decloudActive: true,
            blockedCloudAttempts: 2,
            shutdownAckReceived: !conflictMode,
            shutdownAckConflict: conflictMode,
            finalBlockedCloudAttempts: conflictMode ? 0 : 0,
            finalDecloudActive: true,
            lease: ctx.lease,
            tenantStorageRelativePath: 'profiles/default/profile-state.db',
          }),
          dispose: async () => undefined,
        }),
      }),
    })
    await conflictAdapter.mount(leaseXm1, baseContext)
    await conflictAdapter.dispose()
    expect(conflictAdapter.lastDisposedHelperEvidence()).toMatchObject({
      verified: false,
      shutdownAckReceived: false,
      blockedCloudAttempts: 2,
      decloudActive: true,
    })
    expect(conflictAdapter.lastDisposedBlockedCloudAttempts()).toBeNull()

    conflictMode = true
    await conflictAdapter.mount(leaseXm2, baseContext)
    await conflictAdapter.dispose()
    expect(conflictAdapter.lastDisposedHelperEvidence()).toMatchObject({
      verified: false,
      shutdownAckReceived: false,
      blockedCloudAttempts: 2,
    })
    expect(conflictAdapter.lastDisposedBlockedCloudAttempts()).toBeNull()
  })
})
