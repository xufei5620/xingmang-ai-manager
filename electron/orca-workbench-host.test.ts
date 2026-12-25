import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OrcaRemoteFeatureId, OrcaWorkbenchBundleExports, OrcaWorkbenchMountContext } from './adapters/orca'
import {
  createOrcaWorkbenchHost,
  orcaAdapterSiteIdFromRelaySite,
  prepareVerifiedOrcaTenantDirectory,
  resolveOrcaAccountLeaseFromSession,
  resolveOrcaTenantScopeLabel,
  resolveOrcaTenantUserDataPath,
  sanitizeWorkbenchLogDetail,
  sanitizeWorkbenchUserMessage,
  type WorkbenchStateSnapshot,
} from './orca-workbench-host'
import { createRealmAccountService, type RealmAccountClientHandle } from './realm-account-service'
import { createSessionRealmAccountVault, type RealmAccountVault } from './realm-account-vault'
import type { RelayBackendClient } from './relay-backend'
import { acceptsWindowsRelocationTarget, configureRelocatedFolderAccess, setRelocatedFolderPolicy } from './relocated-folders'
import { createWindowLifecycle } from './window-lifecycle'
import type { NewApiAccountProfile, NewApiLoginInput, NewApiLoginResult, NewApiSessionState } from './new-api-client'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const tempDirs: string[] = []

afterEach(() => {
  setRelocatedFolderPolicy(null)
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempUserDataRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-wb-host-test-'))
  tempDirs.push(dir)
  return fs.realpathSync.native(dir)
}

describe('createOrcaWorkbenchHost', () => {
  const staticUserDataRoot = path.join(os.tmpdir(), 'xingmang-wb-host-test')

  it('2632-4: aligns tenant directories with docs/1.0/04 (xm-account / api-account), isolates same userId, and rejects invalid site/userId', () => {
    expect(orcaAdapterSiteIdFromRelaySite('solov')).toBe('xm')
    expect(orcaAdapterSiteIdFromRelaySite('solov-api')).toBe('api')
    expect(() => orcaAdapterSiteIdFromRelaySite('sub2api')).toThrow()
    expect(() => orcaAdapterSiteIdFromRelaySite('unknown-site')).toThrow()
    expect(resolveOrcaTenantScopeLabel({ siteId: 'xm', userId: 7, sessionRevision: 1 })).toBe('orca/xm-account/user-7')
    expect(resolveOrcaTenantScopeLabel({ siteId: 'api', userId: 7, sessionRevision: 1 })).toBe('orca/api-account/user-7')
    expect(resolveOrcaTenantUserDataPath(staticUserDataRoot, { siteId: 'xm', userId: 7, sessionRevision: 1 })).toBe(
      path.resolve(staticUserDataRoot, 'orca', 'xm-account', 'user-7'),
    )
    expect(resolveOrcaTenantUserDataPath(staticUserDataRoot, { siteId: 'api', userId: 7, sessionRevision: 2 })).toBe(
      path.resolve(staticUserDataRoot, 'orca', 'api-account', 'user-7'),
    )
    expect(() => resolveOrcaTenantUserDataPath(staticUserDataRoot, { siteId: 'xm', userId: -1, sessionRevision: 1 })).toThrow()
    expect(() => resolveOrcaTenantUserDataPath(staticUserDataRoot, { siteId: 'xm', userId: 0, sessionRevision: 1 })).toThrow()
    expect(() => resolveOrcaTenantUserDataPath(staticUserDataRoot, { siteId: 'xm', userId: 1.5, sessionRevision: 1 })).toThrow()
    expect(() => resolveOrcaTenantUserDataPath('relative/path', { siteId: 'xm', userId: 7, sessionRevision: 1 })).toThrow()
  })

  it('keeps 0 helper processes before login, mounts on login, isolates account switches, and cleans up on logout/dispose', async () => {
    const userDataRoot = makeTempUserDataRoot()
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
    expect(mountedA.tenantScopeLabel).toBe('orca/xm-account/user-101')
    expect(mountedA.helper?.pid).toBe(1101)
    expect(contexts[0]?.userDataPath).toBe(path.resolve(userDataRoot, 'orca', 'xm-account', 'user-101'))

    const pingA = await host.ping()
    expect(pingA).toMatchObject({ ok: true, pid: 1101, dbOpen: true, decloudActive: true })

    // 同一租约不重复拉起新进程
    await host.syncAccount({ siteId: 'xm', userId: 101, sessionRevision: 1 })
    expect(loadBundle).toHaveBeenCalledTimes(1)

    // 切换到历史站账号 B：必须先销毁 A 再挂载 B
    const mountedB = await host.syncAccount({ siteId: 'api', userId: 202, sessionRevision: 2 })
    expect(disposes).toEqual(['xm:101#1'])
    expect(mountedB.phase).toBe('ready')
    expect(mountedB.tenantScopeLabel).toBe('orca/api-account/user-202')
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
    const userDataRoot = makeTempUserDataRoot()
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
    const userDataRoot = makeTempUserDataRoot()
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
              getDiagnostics: () => ({
                helperId: 'orca-backend',
                pid: 9088,
                alive: true,
                startedAt: 1,
                decloudActive: true,
                blockedCloudAttempts: 0,
                lease: context.lease,
                tenantStorageRelativePath: 'profiles/default/profile-state.db',
              }),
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

  it('2632-1: real RealmAccountService wiring recovers workbench on failed/no-op switches and tears down on logout', async () => {
    const userDataRoot = makeTempUserDataRoot()
    let activeCount = 0
    let sessionRev = 0
    let failLogin = false
    let failVaultActivate = false

    const baseVault = createSessionRealmAccountVault()
    const vault: RealmAccountVault = {
      ...baseVault,
      activate: async (saved, identifier) => {
        if (failVaultActivate) throw new Error('disk write failed')
        await baseVault.activate(saved, identifier)
      },
    }
    await baseVault.activate(
      {
        version: 2,
        realmId: 'xm-account',
        userId: '2',
        origin: 'https://xm.solov.cc',
        username: 'expired-user',
        credential: { kind: 'new-api', cookies: ['session=expired'] },
      },
      'expired-user',
    )
    // 切换当前焦点但不移除已保存账号（signOut 会删掉当前活跃账号）
    await baseVault.activate(
      {
        version: 2,
        realmId: 'xm-account',
        userId: '3',
        origin: 'https://xm.solov.cc',
        username: 'dummy-active',
        credential: { kind: 'new-api', cookies: ['session=dummy'] },
      },
      'dummy-active',
    )

    const host = createOrcaWorkbenchHost({
      appRoot: path.join(os.tmpdir(), 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        loadBundle: () => ({
          mount(context) {
            activeCount += 1
            return {
              contractVersion: 1,
              lease: context.lease,
              getDiagnostics: () => ({
                helperId: 'orca-backend',
                pid: 4000 + context.lease.userId,
                alive: true,
                startedAt: 1,
                decloudActive: true,
                blockedCloudAttempts: 0,
                lease: context.lease,
                tenantStorageRelativePath: 'profiles/default/profile-state.db',
              }),
              dispose: () => {
                activeCount -= 1
              },
            }
          },
        }),
      },
    })

    const accounts = createRealmAccountService({
      vault,
      createClient: (_siteId, onSessionChange): RealmAccountClientHandle => {
        let state: NewApiSessionState = {
          authenticated: false,
          account: null,
        }
        return {
          client: {
            getSessionState: () => state,
            getSessionRevision: () => sessionRev,
            login: async (input: NewApiLoginInput) => {
              if (failLogin) throw new Error('bad credentials')
              sessionRev += 1
              const account: NewApiAccountProfile = {
                userId: 1,
                username: input.username,
                group: 'default',
                role: 1,
                quota: 0,
                usedQuota: 0,
              }
              state = { authenticated: true, account }
              const result: NewApiLoginResult = {
                account,
                accessExpiresAt: null,
              }
              return result
            },
            logout: async () => {
              sessionRev += 1
              state = { authenticated: false, account: null }
              onSessionChange(null)
            },
          } as unknown as RelayBackendClient,
          restore: async () => false,
          getSavedAccount: () =>
            state.authenticated && state.account
              ? {
                  version: 2,
                  realmId: 'xm-account',
                  userId: String(state.account.userId),
                  origin: 'https://xm.solov.cc',
                  username: state.account.username,
                  credential: { kind: 'new-api', cookies: ['session=fresh-1'] },
                }
              : null,
        }
      },
      quiesce: async () => {
        await host.quiesce()
      },
      onChanged: (siteId, session) => {
        void host.syncAccount(resolveOrcaAccountLeaseFromSession(siteId, session, accounts.client.getSessionRevision!()))
      },
      onTransitionSettled: () => {
        const lease = resolveOrcaAccountLeaseFromSession(
          accounts.getSiteId(),
          accounts.client.getSessionState(),
          accounts.client.getSessionRevision!(),
        )
        void host.syncAccount(lease)
      },
    })

    // 1. 首次登录 user-1
    await accounts.login({ username: 'alice', password: 'ok', siteId: 'solov' })
    await vi.waitFor(() => {
      expect(host.getState().phase).toBe('ready')
    })
    expect(activeCount).toBe(1)

    // 2. 点击当前账号（不触发 onChanged）-> onTransitionSettled 恢复当前账号且只有 1 个助手
    const savedBefore = await accounts.listSavedAccounts()
    const currentId = savedBefore.find((entry) => entry.userId === 1)!.id
    const expiredId = savedBefore.find((entry) => entry.userId === 2)!.id
    await accounts.switchSavedAccount(currentId)
    await vi.waitFor(() => {
      expect(host.getState().phase).toBe('ready')
    })
    expect(activeCount).toBe(1)

    // 3. 输入错误密码 -> 登录失败，原账号有效，工作台恢复 1 个助手
    failLogin = true
    await expect(accounts.login({ username: 'other', password: 'wrong', siteId: 'solov' })).rejects.toThrow()
    await vi.waitFor(() => {
      expect(host.getState().phase).toBe('ready')
    })
    expect(activeCount).toBe(1)
    failLogin = false

    // 4. 切换到已过期保存账号 -> restore 返回 false 抛错，工作台仍恢复原账号 1 个助手
    await expect(accounts.switchSavedAccount(expiredId)).rejects.toThrow()
    await vi.waitFor(() => {
      expect(host.getState().phase).toBe('ready')
    })
    expect(activeCount).toBe(1)

    // 5. 登录时本机写入失败 -> 失败但原账号仍在，工作台恢复 1 个助手
    failVaultActivate = true
    await expect(accounts.login({ username: 'other', password: 'ok', siteId: 'solov' })).rejects.toThrow()
    await vi.waitFor(() => {
      expect(host.getState().phase).toBe('ready')
    })
    expect(activeCount).toBe(1)
    failVaultActivate = false

    // 6. 真正登出 -> 工作台收口为 0 助手
    await accounts.logout()
    await vi.waitFor(() => {
      expect(host.getState().phase).toBe('unauthenticated')
    })
    expect(activeCount).toBe(0)
    await host.dispose()
  })

  it('2632-2: real createWindowLifecycle wiring suspends on cancelable quit, restores on abort, supports switches, and permanently disposes on final quit', async () => {
    const userDataRoot = makeTempUserDataRoot()
    let activeCount = 0
    let sessionRev = 1
    let currentLease = { siteId: 'xm' as const, userId: 7, sessionRevision: sessionRev }
    const host = createOrcaWorkbenchHost({
      appRoot: path.join(os.tmpdir(), 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        loadBundle: () => ({
          mount(context) {
            activeCount += 1
            return {
              contractVersion: 1,
              lease: context.lease,
              getDiagnostics: () => ({
                helperId: 'orca-backend',
                pid: 5000 + context.lease.sessionRevision,
                alive: true,
                startedAt: 1,
                decloudActive: true,
                blockedCloudAttempts: 0,
                lease: context.lease,
                tenantStorageRelativePath: 'profiles/default/profile-state.db',
              }),
              dispose: () => {
                activeCount -= 1
              },
            }
          },
        }),
      },
    })

    const lifecycle = createWindowLifecycle({
      readPreference: () => 'quit',
      trayAvailable: () => false,
      requestCloseDecision: async () => 'quit',
      prepareToQuit: async () => {
        await host.suspendForQuit()
      },
      onUpdateQuitAborted: () => undefined,
      flushWindowState: async () => undefined,
      show: () => undefined,
      hide: () => undefined,
      quit: () => {
        void host.dispose()
      },
      onError: () => undefined,
    })

    await host.syncAccount(currentLease)
    expect(host.getState().phase).toBe('ready')
    expect(activeCount).toBe(1)

    // 准备更新退出（可撤销阶段）：工作台暂停（0 助手），但宿主未永久销毁
    await lifecycle.prepareUpdateQuit()
    expect(activeCount).toBe(0)
    expect(host.getState().phase).toBe('unauthenticated')

    // 用户或更新器取消退出（按 main.ts:3949-3959 在 abort 返回 true 后恢复）：自动恢复工作台，并支持继续切号/重登
    expect(lifecycle.abortUpdateQuit()).toBe(true)
    await host.resumeAfterAbortedQuit(currentLease)
    expect(host.getState().phase).toBe('ready')
    expect(activeCount).toBe(1)

    currentLease = { siteId: 'xm', userId: 7, sessionRevision: ++sessionRev }
    const switched = await host.syncAccount(currentLease)
    expect(switched.phase).toBe('ready')
    expect(switched.lease?.sessionRevision).toBe(2)
    expect(activeCount).toBe(1)

    // 真正终局退出：quit 回调触发真实清理，必须在测试补调 dispose 之前已收口且拒绝新租约
    await lifecycle.requestQuit()
    await vi.waitFor(() => {
      expect(activeCount).toBe(0)
      expect(host.getState().phase).toBe('unauthenticated')
    })
    const afterFinalDispose = await host.syncAccount({ siteId: 'xm', userId: 7, sessionRevision: 99 })
    expect(afterFinalDispose.phase).toBe('unauthenticated')
    expect(activeCount).toBe(0)
    await host.dispose()
    lifecycle.dispose()
  })

  it('2632-3 (host): prevents spawning next account helper when prior dispose rejects, stays failed, and recovers via retryMount once unblocked', async () => {
    const userDataRoot = makeTempUserDataRoot()
    let failOldDispose = true
    let activeHelpers = 0
    const mountCalls: number[] = []
    const host = createOrcaWorkbenchHost({
      appRoot: path.join(userDataRoot, 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        loadBundle: () => ({
          mount(context) {
            mountCalls.push(context.lease.userId)
            activeHelpers += 1
            return {
              contractVersion: 1,
              lease: context.lease,
              getDiagnostics: () => ({
                helperId: 'orca-backend',
                pid: 7000 + context.lease.userId,
                alive: true,
                startedAt: 1,
                decloudActive: true,
                blockedCloudAttempts: 0,
                lease: context.lease,
                tenantStorageRelativePath: 'profiles/default/profile-state.db',
              }),
              dispose: () => {
                if (context.lease.userId === 1 && failOldDispose) {
                  throw new Error('旧助手进程尚未确认退出')
                }
                activeHelpers -= 1
              },
            }
          },
        }),
      },
    })

    expect((await host.syncAccount({ siteId: 'xm', userId: 1, sessionRevision: 1 })).phase).toBe('ready')
    expect(mountCalls).toEqual([1])
    expect(activeHelpers).toBe(1)

    // 切号到 user-2，因 user-1 未确认退出必须停留在 failed 且禁止启动 user-2
    const switchBlocked = await host.syncAccount({ siteId: 'xm', userId: 2, sessionRevision: 2 })
    expect(switchBlocked.phase).toBe('failed')
    expect(mountCalls).toEqual([1])
    expect(activeHelpers).toBe(1)

    // 允许 user-1 退出后，通过 retryMount() 正常销毁 user-1 并挂载 user-2（只留 1 个助手）
    failOldDispose = false
    const recovered = await host.retryMount()
    expect(recovered.phase).toBe('ready')
    expect(recovered.lease?.userId).toBe(2)
    expect(mountCalls).toEqual([1, 2])
    expect(activeHelpers).toBe(1)
    await host.dispose()
    expect(activeHelpers).toBe(0)
  })

  it('2632-3 (host): cleans up pre-ready lingering helpers on host.dispose and propagates failure to concurrent/retried disposes until exit', async () => {
    const userDataRoot = makeTempUserDataRoot()
    let lingeringExited = false
    let cleanupAttempts = 0

    // ① ready 前失败留存助手：dispose() 未确认退出前必须拒绝并停留在 failed，exit 后才成功转为 unauthenticated
    const stuckHost = createOrcaWorkbenchHost({
      appRoot: path.join(userDataRoot, 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        loadBundle: () => ({
          mount: () => {
            const err = new Error('工作台助手进程启动超时（且旧助手进程未确认退出）')
            Object.defineProperty(err, 'disposeLingeringHelper', {
              enumerable: false,
              value: async () => {
                cleanupAttempts += 1
                if (!lingeringExited) {
                  throw new Error('工作台助手进程未能确认退出：kill() 返回 false')
                }
              },
            })
            throw err
          },
        }),
      },
    })

    const failedMount = await stuckHost.syncAccount({ siteId: 'xm', userId: 10, sessionRevision: 1 })
    expect(failedMount.phase).toBe('failed')

    await expect(stuckHost.dispose()).rejects.toThrow(/未能确认退出/)
    expect(stuckHost.getState().phase).toBe('failed')
    expect(cleanupAttempts).toBe(1)

    await expect(stuckHost.dispose()).rejects.toThrow(/未能确认退出/)
    expect(stuckHost.getState().phase).toBe('failed')
    expect(cleanupAttempts).toBe(2)

    lingeringExited = true
    await expect(stuckHost.dispose()).resolves.toBeUndefined()
    expect(stuckHost.getState().phase).toBe('unauthenticated')
    expect(cleanupAttempts).toBe(3)

    // ② 正常挂载后强制关闭失败无 exit：并发 dispose 全拒绝（且仅调用一次），顺序重试仍清理并拒绝，释放 exit 后成功且后续幂等
    let allowMountedDispose = false
    let mountedDisposeCalls = 0
    const disposeGate = deferred<void>()
    let enteredDispose = false

    const mountedHost = createOrcaWorkbenchHost({
      appRoot: path.join(userDataRoot, 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        loadBundle: () => ({
          mount: (context) => ({
            contractVersion: 1,
            lease: context.lease,
            getDiagnostics: () => ({
              helperId: 'orca-backend',
              pid: 7101,
              alive: true,
              startedAt: 1,
              decloudActive: true,
              blockedCloudAttempts: 0,
              lease: context.lease,
              tenantStorageRelativePath: 'profiles/default/profile-state.db',
            }),
            dispose: async () => {
              mountedDisposeCalls += 1
              if (!enteredDispose) {
                enteredDispose = true
                await disposeGate.promise
              }
              if (!allowMountedDispose) {
                throw new Error('kill() 返回 false 且进程未确认退出')
              }
            },
          }),
        }),
      },
    })

    expect((await mountedHost.syncAccount({ siteId: 'xm', userId: 11, sessionRevision: 1 })).phase).toBe('ready')
    const pConcurrent = Promise.allSettled([mountedHost.dispose(), mountedHost.dispose()])
    disposeGate.resolve()
    const [r1, r2] = await pConcurrent
    expect(r1.status).toBe('rejected')
    expect(r2.status).toBe('rejected')
    expect(mountedDisposeCalls).toBe(1)
    expect(mountedHost.getState().phase).toBe('failed')

    await expect(mountedHost.dispose()).rejects.toThrow(/未确认退出|未能确认退出/)
    expect(mountedDisposeCalls).toBe(2)

    allowMountedDispose = true
    await expect(mountedHost.dispose()).resolves.toBeUndefined()
    expect(mountedDisposeCalls).toBe(3)
    expect(mountedHost.getState().phase).toBe('unauthenticated')

    await expect(mountedHost.dispose()).resolves.toBeUndefined()
    expect(mountedDisposeCalls).toBe(3)
  })

  it('2632-6 (host): rejects synchronous pong-then-exit and slow ping after replacement without restoring ready/alive', async () => {
    const userDataRoot = makeTempUserDataRoot()
    const slowPingGate = deferred<void>()
    let mountCount = 0
    const exitMap = new Map<number, (detail: { code: number | null; pid: number | null }) => void>()

    const host = createOrcaWorkbenchHost({
      appRoot: path.join(userDataRoot, 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        loadBundle: () => ({
          mount: (context) => {
            mountCount += 1
            const idx = mountCount
            const pid = 8200 + idx
            let localAlive = true
            return {
              contractVersion: 1,
              lease: context.lease,
              onExit: (listener) => {
                exitMap.set(idx, listener)
                return () => {
                  exitMap.delete(idx)
                }
              },
              getDiagnostics: () => ({
                helperId: 'orca-backend',
                pid,
                alive: localAlive,
                startedAt: 1,
                decloudActive: true,
                blockedCloudAttempts: 0,
                lease: context.lease,
                tenantStorageRelativePath: 'profiles/default/profile-state.db',
              }),
              ping: async () => {
                if (idx === 1) {
                  // 同调用栈内先准备好看似成功的 pong，紧接触发 exit
                  const okSnapshot = {
                    ok: true,
                    pid,
                    uptimeMs: 10,
                    latencyMs: 1,
                    decloudActive: true,
                    blockedCloudAttempts: 0,
                    dbOpen: true,
                  }
                  localAlive = false
                  exitMap.get(idx)?.({ code: 1, pid })
                  return okSnapshot
                }
                await slowPingGate.promise
                return {
                  ok: true,
                  pid,
                  uptimeMs: 20,
                  latencyMs: 2,
                  decloudActive: true,
                  blockedCloudAttempts: 0,
                  dbOpen: true,
                }
              },
              dispose: () => {
                localAlive = false
              },
            }
          },
        }),
      },
    })

    // ① pong 返回同栈触发 exit：host.ping() 必须返回 ok=false，状态维持 failed 且 alive=false
    expect((await host.syncAccount({ siteId: 'xm', userId: 12, sessionRevision: 1 })).phase).toBe('ready')
    const syncExitPing = await host.ping()
    expect(syncExitPing.ok).toBe(false)
    expect(syncExitPing.phase).toBe('failed')
    expect(host.getState().phase).toBe('failed')
    expect(host.getState().helper?.alive).toBe(false)

    // ② 慢 ping 在途时发生退出或重挂：迟到成功回复不得覆盖已知退出或新句柄
    expect((await host.retryMount()).phase).toBe('ready')
    expect(host.getState().helper?.pid).toBe(8202)
    const pendingSlowPing = host.ping()
    await new Promise((r) => setTimeout(r, 0))
    exitMap.get(2)?.({ code: 137, pid: 8202 })
    expect(host.getState().phase).toBe('failed')
    expect(host.getState().helper?.alive).toBe(false)
    slowPingGate.resolve()
    const slowPingOutcome = await pendingSlowPing
    expect(slowPingOutcome.ok).toBe(false)
    expect(host.getState().phase).toBe('failed')
    expect(host.getState().helper?.alive).toBe(false)

    await host.dispose()
  })

  it('2632-7 & 2632-6 & 2632-10 & 2632-5: handles slow off->on remote toggle, real junction & hardlink rejection, unexpected exit, failed ping, and I13 redaction', async () => {
    const realBase = makeTempUserDataRoot()

    // 2632-5：真实文件系统目录联接（junction / dir symlink）反例 + 硬链接伴随文件反例（外部金丝雀不被修改）
    const outsideDir = path.join(realBase, 'outside-secret-dir')
    fs.mkdirSync(outsideDir, { recursive: true })
    const outsideCanary = path.join(outsideDir, 'CANARY-UNTOUCHED.txt')
    fs.writeFileSync(outsideCanary, 'CANARY-INTACT', 'utf8')

    const junctionRealmParent = path.join(realBase, 'junction-host', 'orca', 'xm-account')
    fs.mkdirSync(junctionRealmParent, { recursive: true })
    const junctionUserDir = path.join(junctionRealmParent, 'user-7')
    fs.symlinkSync(outsideDir, junctionUserDir, process.platform === 'win32' ? 'junction' : 'dir')

    const hostBlockedByJunction = createOrcaWorkbenchHost({
      appRoot: path.join(realBase, 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot: path.join(realBase, 'junction-host'),
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        loadBundle: vi.fn(),
      },
    })
    const junctionMountResult = await hostBlockedByJunction.syncAccount({ siteId: 'xm', userId: 7, sessionRevision: 1 })
    expect(junctionMountResult.phase).toBe('failed')
    expect(junctionMountResult.reason).toContain('安全校验未通过')
    expect(fs.readdirSync(outsideDir)).toEqual(['CANARY-UNTOUCHED.txt'])
    expect(fs.readFileSync(outsideCanary, 'utf8')).toBe('CANARY-INTACT')
    await hostBlockedByJunction.dispose()

    const validLease = { siteId: 'xm' as const, userId: 7, sessionRevision: 1 }
    const dbDir = path.join(realBase, 'orca', 'xm-account', 'user-7', 'profiles', 'default')
    prepareVerifiedOrcaTenantDirectory(realBase, validLease)
    const canary = path.join(realBase, 'secret-outside.txt')
    fs.writeFileSync(canary, 'KEEP-INTACT', 'utf8')
    fs.linkSync(canary, path.join(dbDir, 'profile-state.db-wal'))
    expect(() => prepareVerifiedOrcaTenantDirectory(realBase, validLease)).toThrow(/单链接普通文件/)
    expect(fs.readFileSync(canary, 'utf8')).toBe('KEEP-INTACT')

    // 2632-7 + 2632-6 + 2632-10
    const disposeEntered = deferred<void>()
    const releaseSlowDispose = deferred<void>()
    let enabled = true
    const exitListeners: Array<(detail: { code: number | null; pid: number | null }) => void> = []
    let failPingOnce = false
    const logged: Array<{ level: string; event: string; message: string }> = []
    let mounts = 0

    const host = createOrcaWorkbenchHost({
      appRoot: path.join(realBase, 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot: realBase,
      isFeatureEnabled: () => enabled,
      log: (level, event, message) => {
        logged.push({ level, event, message })
      },
      adapterOptions: {
        exists: () => true,
        loadBundle: () => ({
          mount(context) {
            mounts += 1
            const idx = mounts
            if (context.lease.userId === 999) {
              throw new Error(`secret sk-abc12345678 at ${realBase}\\bad alice@test.example`)
            }
            return {
              contractVersion: 1,
              lease: context.lease,
              onExit: (listener) => {
                exitListeners.push(listener)
                return () => {
                  const pos = exitListeners.indexOf(listener)
                  if (pos >= 0) exitListeners.splice(pos, 1)
                }
              },
              getDiagnostics: () => ({
                helperId: 'orca-backend',
                pid: 6000 + idx,
                alive: true,
                startedAt: 1,
                decloudActive: true,
                blockedCloudAttempts: 0,
                lease: context.lease,
                tenantStorageRelativePath: 'profiles/default/profile-state.db',
              }),
              ping: async () => {
                if (failPingOnce) {
                  throw new Error(`ping failed with sk-987654321 at ${realBase}\\secret`)
                }
                return {
                  ok: true,
                  pid: 6000 + idx,
                  uptimeMs: 10,
                  latencyMs: 1,
                  decloudActive: true,
                  blockedCloudAttempts: 0,
                  dbOpen: true,
                }
              },
              dispose: async () => {
                if (idx === 1) {
                  disposeEntered.resolve()
                  await releaseSlowDispose.promise
                }
              },
            }
          },
        }),
      },
    })

    // 1. 删除硬链后挂载合法 user-7
    fs.unlinkSync(path.join(dbDir, 'profile-state.db-wal'))
    expect((await host.syncAccount(validLease)).phase).toBe('ready')

    // 2. 2632-7：在慢 dispose 执行 off -> on，开关最终为 enabled=true，必须收敛到 ready 而非停在 disabled
    enabled = false
    const turnOffPromise = host.syncRemoteFeatureEnabled()
    await disposeEntered.promise
    enabled = true
    const turnOnPromise = host.syncRemoteFeatureEnabled()
    releaseSlowDispose.resolve()
    await Promise.all([turnOffPromise, turnOnPromise])
    expect(host.getState().phase).toBe('ready')

    // 3. 2632-6：ping 抛错后立刻更新状态为 failed + alive=false，且错误已按 I13 脱敏（2632-10）
    failPingOnce = true
    const pingFailRes = await host.ping()
    expect(pingFailRes.ok).toBe(false)
    expect(host.getState().phase).toBe('failed')
    expect(host.getState().helper?.alive).toBe(false)
    expect(host.getState().reason).not.toContain('sk-987654321')
    failPingOnce = false

    // 4. 2632-6：retry 后恢复并只保留 1 实例，随后模拟意外退出，状态立刻落为 failed + alive=false
    const retried = await host.retryMount()
    expect(retried.phase).toBe('ready')
    exitListeners.slice().forEach((listener) => listener({ code: 1, pid: retried.helper?.pid ?? null }))
    expect(host.getState().phase).toBe('failed')
    expect(host.getState().helper?.alive).toBe(false)

    // 5. 2632-10：含密钥/本机路径/邮箱的挂载异常在快照与日志中 0 明文泄露
    const events: WorkbenchStateSnapshot[] = []
    const unsub = host.subscribe((s) => events.push(s))
    const badMount = await host.syncAccount({ siteId: 'xm', userId: 999, sessionRevision: 5 })
    unsub()
    expect(badMount.phase).toBe('failed')
    expect(badMount.reason).not.toContain('sk-abc12345678')
    expect(badMount.reason).not.toContain(realBase)
    expect(badMount.reason).not.toContain('alice@test.example')
    expect(events.some((e) => (e.reason ?? '').includes('sk-abc'))).toBe(false)
    for (const entry of logged) {
      expect(entry.message).not.toContain('sk-abc12345678')
      expect(entry.message).not.toContain('sk-987654321')
      expect(entry.message).not.toContain('alice@test.example')
      expect(entry.message).not.toContain(realBase)
    }
    expect(sanitizeWorkbenchLogDetail(`token=sk-xyz12345 C:\\Users\\bob\\secret`, { appRoot: realBase, userDataRoot: realBase })).not.toContain('sk-xyz12345')
    expect(sanitizeWorkbenchUserMessage(new Error('raw internal path'), '工作台操作失败')).toBe('工作台操作失败')
    await host.dispose()
  })

  it('2632-12: follows relocated home folders only in same-user mode, preserves orca/ strictness, and keeps customer-friendly wording', async () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const base = makeTempUserDataRoot()
    const validLease = { siteId: 'xm' as const, userId: 7, sessionRevision: 1 }

    // 1. 构造「C 盘搬家」拓扑：家目录下 AppData 联接到本地搬家盘符目录，且包含 userDataRoot 本身为联接的情况
    const homeDir = path.join(base, 'Users', 'alice')
    const movedAppData = path.join(base, 'RelocatedDrive', 'alice-AppData')
    fs.mkdirSync(homeDir, { recursive: true })
    fs.mkdirSync(path.join(movedAppData, 'Roaming'), { recursive: true })
    const linkedAppData = path.join(homeDir, 'AppData')
    fs.symlinkSync(movedAppData, linkedAppData, linkType)
    const relocatedUserDataRoot = path.join(linkedAppData, 'Roaming', 'xingmang-app')

    // 2. same-user 策略生效时：祖先搬家联接与叶级搬家联接均放行，并返回已解耦的真实磁盘路径（供 xm-backend-entry 无联接校验使用）
    setRelocatedFolderPolicy({
      homeDirectories: [homeDir],
      acceptsTarget: (target) => {
        if (process.platform === 'win32') return acceptsWindowsRelocationTarget(target)
        const s = fs.lstatSync(target)
        return s.isDirectory() && !s.isSymbolicLink()
      },
    })
    const preparedFromAncestor = prepareVerifiedOrcaTenantDirectory(relocatedUserDataRoot, validLease)
    const expectedRealRoot = path.join(fs.realpathSync.native(movedAppData), 'Roaming', 'xingmang-app')
    const expectedRealTenant = path.join(expectedRealRoot, 'orca', 'xm-account', 'user-7')
    expect(preparedFromAncestor).toBe(expectedRealTenant)
    expect(fs.existsSync(path.join(expectedRealTenant, 'profiles', 'default'))).toBe(true)

    const movedLeafTarget = path.join(base, 'RelocatedDrive', 'leaf-target')
    fs.mkdirSync(movedLeafTarget, { recursive: true })
    const leafLinkRoot = path.join(homeDir, 'DirectUserDataLink')
    fs.symlinkSync(movedLeafTarget, leafLinkRoot, linkType)
    const preparedFromLeaf = prepareVerifiedOrcaTenantDirectory(leafLinkRoot, validLease)
    expect(preparedFromLeaf).toBe(path.join(fs.realpathSync.native(movedLeafTarget), 'orca', 'xm-account', 'user-7'))

    if (process.platform === 'win32') {
      setRelocatedFolderPolicy(null)
      const activeWinSameUser = configureRelocatedFolderAccess('same-user', { homeDirectory: homeDir })
      expect(activeWinSameUser).not.toBeNull()
      expect(prepareVerifiedOrcaTenantDirectory(relocatedUserDataRoot, validLease)).toBe(expectedRealTenant)
    }

    // 3. trusted-only 或未开启搬家策略：同样路径必须严格拒绝
    configureRelocatedFolderAccess('trusted-only', { homeDirectory: homeDir, geteuid: () => 1000 })
    expect(() => prepareVerifiedOrcaTenantDirectory(relocatedUserDataRoot, validLease)).toThrow(/符号链接|目录联接/)
    setRelocatedFolderPolicy(null)
    expect(() => prepareVerifiedOrcaTenantDirectory(relocatedUserDataRoot, validLease)).toThrow(/符号链接|目录联接/)

    // 4. 非家目录系统位置（如 SharedRoot）即使在 same-user 下也不得跟随搬家联接
    setRelocatedFolderPolicy({
      homeDirectories: [homeDir],
      acceptsTarget: () => true,
    })
    const systemSharedParent = path.join(base, 'ProgramData')
    const outsideTarget = path.join(base, 'RelocatedDrive', 'system-outside')
    fs.mkdirSync(systemSharedParent, { recursive: true })
    fs.mkdirSync(outsideTarget, { recursive: true })
    const outsideJunction = path.join(systemSharedParent, 'xingmang-shared')
    fs.symlinkSync(outsideTarget, outsideJunction, linkType)
    expect(() => prepareVerifiedOrcaTenantDirectory(outsideJunction, validLease)).toThrow(/符号链接|目录联接/)

    // 5. same-user 下搬家目标内部（orca/ 及以下目录或伴随文件）出现任何联接或硬链接，必须严格拒绝
    const poisonedLeaf = path.join(base, 'RelocatedDrive', 'poisoned-target')
    const externalDecoy = path.join(base, 'RelocatedDrive', 'external-orca')
    fs.mkdirSync(poisonedLeaf, { recursive: true })
    fs.mkdirSync(externalDecoy, { recursive: true })
    fs.symlinkSync(externalDecoy, path.join(poisonedLeaf, 'orca'), linkType)
    const poisonedHomeLink = path.join(homeDir, 'PoisonedAppData')
    fs.symlinkSync(poisonedLeaf, poisonedHomeLink, linkType)
    expect(() => prepareVerifiedOrcaTenantDirectory(poisonedHomeLink, validLease)).toThrow(/符号链接|目录联接/)

    // 6. 宿主通过 relocated userDataRoot 挂载时，传入 bundle 的 userDataPath 为真实无联接租户目录
    const mountedPaths: string[] = []
    const hostRelocated = createOrcaWorkbenchHost({
      appRoot: path.join(base, 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot: relocatedUserDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        loadBundle: () => ({
          mount(context) {
            mountedPaths.push(context.userDataPath)
            return {
              contractVersion: 1,
              lease: context.lease,
              getDiagnostics: () => ({
                helperId: 'orca-backend',
                pid: 9901,
                alive: true,
                startedAt: 1,
                decloudActive: true,
                blockedCloudAttempts: 0,
                lease: context.lease,
                tenantStorageRelativePath: 'profiles/default/profile-state.db',
              }),
              dispose: () => undefined,
            }
          },
        }),
      },
    })
    const hostReady = await hostRelocated.syncAccount(validLease)
    expect(hostReady.phase).toBe('ready')
    expect(mountedPaths).toEqual([expectedRealTenant])
    await hostRelocated.dispose()

    // 7. 缺包与错误脱敏文案绝不暴露 dist-orca/main/xm-workbench.js 或开发态术语
    const hostMissing = createOrcaWorkbenchHost({
      appRoot: path.join(base, 'missing-app'),
      appVersion: '1.0.0-test',
      userDataRoot: expectedRealRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => false,
        loadBundle: vi.fn(),
      },
    })
    const missingState = await hostMissing.syncAccount(validLease)
    expect(missingState.phase).toBe('missing-bundle')
    expect(missingState.reason).toBe('工作台组件尚未就绪或文件缺失，请重新打开后再试。')
    expect(missingState.reason).not.toMatch(/dist-orca|xm-workbench\.js|产物|后端/)
    expect(sanitizeWorkbenchUserMessage(new Error('未找到 dist-orca/main/xm-workbench.js，工作台后端产物缺失'), '回退')).toBe(
      '工作台组件尚未就绪或文件缺失，请重新打开后再试。',
    )
    await hostMissing.dispose()
  })

  it('2652-2: uses 重新连接 consistently across host user-facing messages and keeps 挂载/后端/守卫 out of customer copy', async () => {
    const technicalCopyPattern = /挂载|后端|守卫/
    const retryableSamples = [
      '上一进程尚未确认退出',
      '子进程未能确认退出',
      '租约校验失败',
      '操作超时',
      '断云守卫未激活',
      '子进程意外退出',
    ]
    for (const rawInput of retryableSamples) {
      const msg = sanitizeWorkbenchUserMessage(new Error(rawInput), '工作台启动失败，请点击重新连接。')
      expect(msg).toContain('重新连接')
      expect(msg).not.toMatch(technicalCopyPattern)
    }
    const nonRetryableSamples = [
      '已被远程配置停用',
      '未找到 dist-orca/main/xm-workbench.js，工作台后端产物缺失',
      '工作台目录符号链接不允许',
      '缺少探测能力',
      '尚未挂载',
      '未名异常',
    ]
    for (const rawInput of nonRetryableSamples) {
      const msg = sanitizeWorkbenchUserMessage(new Error(rawInput), '工作台尚未连接就绪。')
      expect(msg).not.toMatch(technicalCopyPattern)
    }

    const userDataRoot = makeTempUserDataRoot()
    const validLease = { siteId: 'xm' as const, userId: 19, sessionRevision: 1 }
    const collectedMessages: string[] = []

    // 1. 缺包 host：unauthenticated ping 与 missing-bundle reason
    const hostMissing = createOrcaWorkbenchHost({
      appRoot: path.join(userDataRoot, 'missing-app'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: { exists: () => false, loadBundle: vi.fn() },
    })
    const guestPing = await hostMissing.ping()
    collectedMessages.push(guestPing.message)
    const missingSnapshot = await hostMissing.syncAccount(validLease)
    if (missingSnapshot.reason) collectedMessages.push(missingSnapshot.reason)
    await hostMissing.dispose()

    // 2. 启动失败（含 onRollback）与自检失败
    let allowReady = false
    let diagDecloudActive = false
    let pingMode: 'ok' | 'decloud-off' | 'db-null' | 'db-closed' | 'throw' = 'ok'
    let failDispose = false
    const exitListeners: Array<(detail: { code: number | null; pid: number | null }) => void> = []
    const rollbackMessages: string[] = []

    const hostMounted = createOrcaWorkbenchHost({
      appRoot: path.join(userDataRoot, 'app-root'),
      appVersion: '1.0.0-test',
      userDataRoot,
      isFeatureEnabled: () => true,
      adapterOptions: {
        exists: () => true,
        onRollback: (_lease, reason) => {
          rollbackMessages.push(reason)
        },
        loadBundle: () => ({
          mount: (context) => {
            if (!allowReady) {
              throw new Error('raw launch error')
            }
            return {
              contractVersion: 1,
              lease: context.lease,
              onExit: (listener) => {
                exitListeners.push(listener)
                return () => {
                  const pos = exitListeners.indexOf(listener)
                  if (pos >= 0) exitListeners.splice(pos, 1)
                }
              },
              getDiagnostics: () => ({
                helperId: 'orca-backend',
                pid: 4099,
                alive: true,
                startedAt: 1,
                decloudActive: diagDecloudActive,
                blockedCloudAttempts: 0,
                lease: context.lease,
                tenantStorageRelativePath: 'profiles/default/profile-state.db',
              }),
              ping: async () => {
                if (pingMode === 'throw') throw new Error('raw ping error')
                return {
                  ok: true,
                  pid: 4099,
                  uptimeMs: 10,
                  latencyMs: 1,
                  decloudActive: pingMode !== 'decloud-off',
                  blockedCloudAttempts: 0,
                  dbOpen: pingMode === 'db-null' ? null : pingMode !== 'db-closed',
                }
              },
              dispose: async () => {
                if (failDispose) throw new Error('raw dispose error')
              },
            }
          },
        }),
      },
    })

    const mountFailed = await hostMounted.syncAccount(validLease)
    expect(mountFailed.phase).toBe('failed')
    expect(mountFailed.reason).toContain('重新连接')
    collectedMessages.push(mountFailed.reason ?? '')

    allowReady = true
    diagDecloudActive = false
    const selfCheckFailed = await hostMounted.retryMount()
    expect(selfCheckFailed.phase).toBe('failed')
    expect(selfCheckFailed.reason).toContain('重新连接')
    collectedMessages.push(selfCheckFailed.reason ?? '')

    diagDecloudActive = true
    expect((await hostMounted.retryMount()).phase).toBe('ready')
    const okPing = await hostMounted.ping()
    expect(okPing.ok).toBe(true)
    expect(okPing.message).toBe('工作台连接正常')
    collectedMessages.push(okPing.message)

    for (const mode of ['decloud-off', 'db-null', 'db-closed', 'throw'] as const) {
      expect((await hostMounted.retryMount()).phase).toBe('ready')
      pingMode = mode
      const pingRes = await hostMounted.ping()
      expect(pingRes.ok).toBe(false)
      collectedMessages.push(pingRes.message)
      if (hostMounted.getState().reason) collectedMessages.push(hostMounted.getState().reason!)
      if (mode !== 'db-null') {
        expect(pingRes.message).toContain('重新连接')
      }
    }
    pingMode = 'ok'

    expect((await hostMounted.retryMount()).phase).toBe('ready')
    expect(exitListeners.length).toBeGreaterThan(0)
    exitListeners.slice().forEach((listener) => listener({ code: 1, pid: 4099 }))
    expect(hostMounted.getState().phase).toBe('failed')
    expect(hostMounted.getState().reason).toContain('重新连接')
    collectedMessages.push(hostMounted.getState().reason ?? '')

    expect((await hostMounted.retryMount()).phase).toBe('ready')
    failDispose = true
    await hostMounted.quiesce()
    expect(hostMounted.getState().phase).toBe('failed')
    expect(hostMounted.getState().reason).toContain('重新连接')
    collectedMessages.push(hostMounted.getState().reason ?? '')

    failDispose = false
    await hostMounted.dispose()

    for (const text of [...collectedMessages, ...rollbackMessages]) {
      expect(text).not.toMatch(technicalCopyPattern)
    }

    // 3. 源码静态 AST 扫描：主机端返回给用户的文案、reason/message/fallback 以及渲染层 UI 提示均不得含「挂载/后端/守卫」
    const collectStringLiterals = (node: ts.Node, source: ts.SourceFile, sink: Array<{ line: number; text: string }>) => {
      const visit = (cur: ts.Node) => {
        if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur) || ts.isTemplateHead(cur) || ts.isTemplateMiddle(cur) || ts.isTemplateTail(cur)) {
          sink.push({ line: source.getLineAndCharacterOfPosition(cur.getStart(source)).line + 1, text: cur.text })
        }
        ts.forEachChild(cur, visit)
      }
      visit(node)
    }

    const inspectUserCopyAst = (relativePath: string): string[] => {
      const absPath = path.resolve(__dirname, '..', relativePath)
      const sourceText = fs.readFileSync(absPath, 'utf8')
      const source = ts.createSourceFile(absPath, sourceText, ts.ScriptTarget.Latest, true)
      const hits: Array<{ line: number; text: string }> = []

      const walk = (node: ts.Node) => {
        if (
          ts.isFunctionDeclaration(node)
          && (node.name?.text === 'sanitizeWorkbenchUserMessage' || node.name?.text === 'sanitizeWorkbenchUiError')
        ) {
          const findReturns = (sub: ts.Node) => {
            if (ts.isReturnStatement(sub) && sub.expression) {
              collectStringLiterals(sub.expression, source, hits)
            }
            ts.forEachChild(sub, findReturns)
          }
          findReturns(node)
        }
        if (
          ts.isPropertyAssignment(node)
          && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
          && (node.name.text === 'reason' || node.name.text === 'message')
        ) {
          collectStringLiterals(node.initializer, source, hits)
        }
        if (
          ts.isCallExpression(node)
          && ts.isIdentifier(node.expression)
          && (node.expression.text === 'sanitizeWorkbenchUserMessage' || node.expression.text === 'sanitizeWorkbenchUiError')
          && node.arguments.length >= 2
        ) {
          collectStringLiterals(node.arguments[1], source, hits)
        }
        if (ts.isJsxText(node)) {
          const trimmed = node.getText(source).trim()
          if (trimmed) hits.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, text: trimmed })
        }
        if (ts.isJsxAttribute(node) && node.initializer && ['title', 'body', 'aria-label'].includes(node.name.getText(source))) {
          collectStringLiterals(node.initializer, source, hits)
        }
        ts.forEachChild(node, walk)
      }
      walk(source)

      return hits
        .filter((item) => technicalCopyPattern.test(item.text))
        .map((item) => `${relativePath}:${item.line} ${item.text}`)
    }

    expect(inspectUserCopyAst('electron/orca-workbench-host.ts')).toEqual([])
    expect(inspectUserCopyAst('src/renderer-v2/features/workbench/WorkbenchBlankHost.tsx')).toEqual([])
  })
})
