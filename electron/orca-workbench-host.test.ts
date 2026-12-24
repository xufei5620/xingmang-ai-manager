import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempUserDataRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-wb-host-test-'))
  tempDirs.push(dir)
  return fs.realpathSync(dir)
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
      onUpdateQuitAborted: () => {
        void host.resumeAfterAbortedQuit(currentLease)
      },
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

    // 用户或更新器取消退出：自动恢复工作台，并支持继续切号/重登
    expect(lifecycle.abortUpdateQuit()).toBe(true)
    await vi.waitFor(() => {
      expect(host.getState().phase).toBe('ready')
    })
    expect(activeCount).toBe(1)

    currentLease = { siteId: 'xm', userId: 7, sessionRevision: ++sessionRev }
    const switched = await host.syncAccount(currentLease)
    expect(switched.phase).toBe('ready')
    expect(switched.lease?.sessionRevision).toBe(2)
    expect(activeCount).toBe(1)

    // 真正终局退出：永久 dispose，之后拒绝再挂载新租约
    await lifecycle.requestQuit()
    await host.dispose()
    expect(activeCount).toBe(0)
    const afterFinalDispose = await host.syncAccount({ siteId: 'xm', userId: 7, sessionRevision: 99 })
    expect(afterFinalDispose.phase).toBe('unauthenticated')
    expect(activeCount).toBe(0)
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
})
