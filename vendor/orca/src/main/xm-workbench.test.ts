import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveArtifactCloudApiUrl, allowsArtifactCloudAuthOverride } from './artifacts/artifact-cloud-config'
import { resolveConnectorOrigin } from './connector-cloud/connector-origin'
import {
  allowsPlaintextOrcaCloudSession,
  getOrcaCloudAuthConfig,
  isOrcaCloudDevAuthEnabled
} from './orca-profiles/cloud-auth/profile-cloud-auth-config'
import { resolvePushGatewayOrigin } from './runtime/push/push-gateway-origin'
import {
  assertTrustedTenantStorageAndPrepare,
  verifySqliteCompanionFiles
} from './xm-backend-entry'
import {
  installXmDecloudNetworkGuard,
  isBlockedOrcaCloudUrl,
  sanitizeOrcaChildEnv
} from './xm-decloud-guard'
import {
  cleanupLingeringHelpers,
  createUnexitedHelperTracker,
  mount,
  XM_WORKBENCH_CONTRACT_VERSION,
  XM_WORKBENCH_HELPER_REGISTRY,
  XM_WORKBENCH_SHUTDOWN_BUDGET_MS,
  type XmUtilityChildProcess,
  type XmWorkbenchMountContext
} from './xm-workbench'

class FakeUtilityChild extends EventEmitter implements XmUtilityChildProcess {
  public readonly pid: number
  public readonly postedMessages: unknown[] = []
  public killCount = 0
  public killReturnsFalse = false
  public throwOnKill: Error | null = null
  public suppressExitOnKill = false

  constructor(pid = 9100) {
    super()
    this.pid = pid
  }

  postMessage(message: unknown): void {
    this.postedMessages.push(message)
  }

  kill(): boolean {
    this.killCount += 1
    if (this.throwOnKill) {
      throw this.throwOnKill
    }
    if (this.killReturnsFalse) {
      return false
    }
    if (!this.suppressExitOnKill) {
      this.emit('exit', 1)
    }
    return true
  }
}

function makeReadyPayload(context: XmWorkbenchMountContext, pid: number, overrides: Record<string, unknown> = {}) {
  return {
    type: 'ready',
    helperId: 'orca-backend',
    pid,
    lease: { ...context.lease },
    decloudActive: true,
    dbOpen: true,
    blockedCloudAttempts: 0,
    tenantStorageRelativePath: 'profiles/default/profile-state.db',
    ...overrides
  }
}

const tempDirs: string[] = []

function makeTempEntry(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-orca-wb-test-'))
  tempDirs.push(dir)
  const entryPath = path.join(dir, 'xm-backend-entry.js')
  fs.writeFileSync(entryPath, '// test entry stub\n', 'utf8')
  return entryPath
}

afterEach(() => {
  delete process.env.XINGMANG_ORCA_DECLOUD
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('xm-decloud-guard & opt-in hooks', () => {
  it('blocks Orca Cloud config/endpoints when XINGMANG_ORCA_DECLOUD=1 without altering default behavior', () => {
    delete process.env.XINGMANG_ORCA_DECLOUD
    expect(resolveConnectorOrigin({}, false)).toBe('https://connector.orca.dev')
    expect(resolvePushGatewayOrigin({}, false)).toBe('https://push.onorca.dev')
    expect(resolveArtifactCloudApiUrl(undefined, {}, false)).toBe('https://share.onorca.dev')

    process.env.XINGMANG_ORCA_DECLOUD = '1'
    expect(getOrcaCloudAuthConfig(process.env, true, true)).toEqual({
      configured: false,
      setupMessage: 'Orca Cloud auth is disabled in Xingmang desktop build.'
    })
    expect(allowsPlaintextOrcaCloudSession({ ...process.env, ORCA_CLOUD_ALLOW_PLAINTEXT_SESSION: '1' }, false)).toBe(false)
    expect(isOrcaCloudDevAuthEnabled({ ...process.env, ORCA_CLOUD_DEV_AUTH: '1' }, false)).toBe(false)
    expect(() => resolveConnectorOrigin(process.env, false)).toThrow(/disabled/)
    expect(() => resolvePushGatewayOrigin(process.env, false)).toThrow(/disabled/)
    expect(() => resolveArtifactCloudApiUrl(undefined, process.env, false)).toThrow(/disabled/)
    expect(allowsArtifactCloudAuthOverride(process.env, false)).toBe(false)
  })

  it('sanitizes child environment variables and preserves safe basics', () => {
    const clean = sanitizeOrcaChildEnv({
      PATH: '/usr/bin',
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      ORCA_CLOUD_API_URL: 'https://api.orca.dev',
      ORCA_CONNECTOR_URL: 'https://connector.orca.dev',
      ORCA_PUSH_GATEWAY_URL: 'https://push.onorca.dev',
      ORCA_ARTIFACTS_API_URL: 'https://share.onorca.dev',
      POSTHOG_API_KEY: 'phc_secret',
      CLERK_SECRET_KEY: 'sk_test_clerk'
    })
    expect(clean.PATH).toBe('/usr/bin')
    expect(clean.XINGMANG_ORCA_DECLOUD).toBe('1')
    expect(clean.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(clean.NODE_OPTIONS).toBeUndefined()
    expect(clean.ORCA_CLOUD_API_URL).toBeUndefined()
    expect(clean.ORCA_CONNECTOR_URL).toBeUndefined()
    expect(clean.ORCA_PUSH_GATEWAY_URL).toBeUndefined()
    expect(clean.ORCA_ARTIFACTS_API_URL).toBeUndefined()
    expect(clean.POSTHOG_API_KEY).toBeUndefined()
    expect(clean.CLERK_SECRET_KEY).toBeUndefined()
  })

  it('blocks outbound fetch and http/https requests to Orca Cloud domains', async () => {
    const guard = installXmDecloudNetworkGuard()
    try {
      expect(isBlockedOrcaCloudUrl('https://api.orca.dev/v1/auth')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://stably.ai/pricing')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://push.onorca.dev/register')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://app.clerk.accounts.dev/v1/client')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://us.posthog.com/capture')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://www.google.com/s2/favicons?domain=example.com')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://github.com/stablyai/orca/releases')).toBe(true)
      expect(isBlockedOrcaCloudUrl('https://xm.solov.cc/api/status')).toBe(false)

      await expect(fetch('https://api.orca.dev/v1/session')).rejects.toThrow(/Blocked Orca cloud/)
      expect(() => https.get('https://connector.orca.dev/ws')).toThrow(/Blocked Orca cloud/)
      expect(() => http.request({ hostname: 'push.onorca.dev', path: '/health' })).toThrow(/Blocked Orca cloud/)
      expect(guard.getBlockedAttempts().length).toBe(3)
    } finally {
      guard.uninstall()
    }
  })
})

describe('xm-workbench entry contract and lifecycle', () => {
  it('registers helper processes explicitly with startedBeforeLogin=false and does not import upstream index.ts', () => {
    expect(XM_WORKBENCH_CONTRACT_VERSION).toBe(1)
    expect(XM_WORKBENCH_HELPER_REGISTRY).toHaveLength(1)
    expect(XM_WORKBENCH_HELPER_REGISTRY[0]).toMatchObject({
      id: 'orca-backend',
      entryFile: 'xm-backend-entry.js',
      runtime: 'utility-process',
      owner: 'orca-workbench-host',
      startedBeforeLogin: false,
      shutdownPolicy: 'graceful-then-kill',
      decloudEnforced: true
    })

    const workbenchSource = fs.readFileSync(path.join(__dirname, 'xm-workbench.ts'), 'utf8')
    expect(workbenchSource).not.toMatch(/from\s+['"]\.\/index['"]/)
    expect(workbenchSource).not.toMatch(/require\(['"]\.\/index['"]\)/)
  })

  it('mounts via injected helper fork, handles ping and idempotent shutdown, and forces kill on timeout', async () => {
    expect(XM_WORKBENCH_SHUTDOWN_BUDGET_MS).toBeLessThan(2_000)
    const entryPath = makeTempEntry()
    const tracker = createUnexitedHelperTracker()
    const child = new FakeUtilityChild(4321)
    let capturedEnv: NodeJS.ProcessEnv = {}

    const baseContext: XmWorkbenchMountContext = {
      contractVersion: 1,
      lease: { siteId: 'xm', userId: 77, sessionRevision: 3 },
      appVersion: '1.0.0-test',
      userDataPath: path.dirname(entryPath),
      isFeatureEnabled: () => true
    }

    const mountPromise = mount(baseContext, {
      entryPath,
      helperTracker: tracker,
      forkProcess: (_path, env) => {
        capturedEnv = env
        queueMicrotask(() => {
          child.emit('message', makeReadyPayload(baseContext, 4321))
        })
        return child
      }
    })

    const handle = await mountPromise
    expect(handle.lease).toEqual({ siteId: 'xm', userId: 77, sessionRevision: 3 })
    expect(capturedEnv.XINGMANG_ORCA_DECLOUD).toBe('1')
    expect(capturedEnv.XM_ORCA_SITE_ID).toBe('xm')
    expect(capturedEnv.XM_ORCA_USER_ID).toBe('77')
    expect(capturedEnv.XM_ORCA_SESSION_REVISION).toBe('3')

    const pingPromise = handle.ping()
    const sentPing = child.postedMessages[0] as { type: string; requestId: string }
    expect(sentPing.type).toBe('ping')
    child.emit('message', {
      type: 'pong',
      requestId: sentPing.requestId,
      pid: 4321,
      lease: { ...baseContext.lease },
      uptimeMs: 120,
      decloudActive: true,
      blockedCloudAttempts: 0,
      dbOpen: true
    })
    await expect(pingPromise).resolves.toMatchObject({
      ok: true,
      pid: 4321,
      decloudActive: true,
      dbOpen: true
    })

    child.on('exit', () => {})
    const firstDispose = handle.dispose()
    const shutdownMsg = child.postedMessages[1] as { type: string }
    expect(shutdownMsg.type).toBe('shutdown')
    child.emit('exit', 0)
    await expect(Promise.all([firstDispose, handle.dispose()])).resolves.toEqual([undefined, undefined])
    expect(handle.getDiagnostics().alive).toBe(false)
  })

  it('rejects disabled feature flag and kills hung helper process on dispose timeout', async () => {
    const entryPath = makeTempEntry()
    await expect(
      mount({
        contractVersion: 1,
        lease: { siteId: 'xm', userId: 1, sessionRevision: 1 },
        appVersion: '1.0.0',
        userDataPath: path.dirname(entryPath),
        isFeatureEnabled: vi.fn(() => false)
      }, { entryPath })
    ).rejects.toThrow(/orca-workbench/)

    const slowChild = new FakeUtilityChild(8888)
    const tracker = createUnexitedHelperTracker()
    const slowContext: XmWorkbenchMountContext = {
      contractVersion: 1,
      lease: { siteId: 'api', userId: 9, sessionRevision: 2 },
      appVersion: '1.0.0',
      userDataPath: path.dirname(entryPath),
      isFeatureEnabled: () => true
    }
    const handle = await mount(slowContext, {
      entryPath,
      helperTracker: tracker,
      gracefulShutdownMs: 25,
      killWaitMs: 100,
      forkProcess: () => {
        queueMicrotask(() => slowChild.emit('message', makeReadyPayload(slowContext, 8888)))
        return slowChild
      }
    })

    await handle.dispose()
    expect(slowChild.killCount).toBe(1)
  })

  it('2632-3: fails dispose when kill returns false or throws without exit, prevents overlapping mount, and recovers after late exit', async () => {
    const entryPath = makeTempEntry()
    const tracker = createUnexitedHelperTracker()
    const zombie = new FakeUtilityChild(7711)
    zombie.killReturnsFalse = true
    const ctx: XmWorkbenchMountContext = {
      contractVersion: 1,
      lease: { siteId: 'xm', userId: 12, sessionRevision: 1 },
      appVersion: '1.0.0',
      userDataPath: path.dirname(entryPath),
      isFeatureEnabled: () => true
    }

    const handle = await mount(ctx, {
      entryPath,
      helperTracker: tracker,
      gracefulShutdownMs: 15,
      killWaitMs: 20,
      forkProcess: () => {
        queueMicrotask(() => zombie.emit('message', makeReadyPayload(ctx, 7711)))
        return zombie
      }
    })

    await expect(handle.dispose()).rejects.toThrow(/kill\(\) 返回 false/)
    expect(zombie.killCount).toBe(1)

    // 第二次 dispose 仍会继续强杀并报错（不能伪装成功）
    zombie.killReturnsFalse = false
    zombie.throwOnKill = new Error('EPERM kill failed')
    await expect(handle.dispose()).rejects.toThrow(/EPERM kill failed/)
    expect(zombie.killCount).toBe(2)

    // 未确认退出前禁止拉起下一个实例
    const forkerNext = vi.fn(() => new FakeUtilityChild(7722))
    await expect(
      mount(
        { ...ctx, lease: { siteId: 'xm', userId: 13, sessionRevision: 2 } },
        {
          entryPath,
          helperTracker: tracker,
          gracefulShutdownMs: 15,
          killWaitMs: 20,
          forkProcess: forkerNext
        }
      )
    ).rejects.toThrow(/尚未确认退出/)
    expect(forkerNext).not.toHaveBeenCalled()

    // 迟到的 exit 到来后，dispose 与后续 mount 自动恢复
    zombie.emit('exit', 0)
    await expect(handle.dispose()).resolves.toBeUndefined()
    expect(tracker.list()).toHaveLength(0)

    const nextChild = new FakeUtilityChild(7733)
    const nextCtx: XmWorkbenchMountContext = {
      ...ctx,
      lease: { siteId: 'xm', userId: 13, sessionRevision: 2 }
    }
    const nextHandle = await mount(nextCtx, {
      entryPath,
      helperTracker: tracker,
      forkProcess: () => {
        queueMicrotask(() => nextChild.emit('message', makeReadyPayload(nextCtx, 7733)))
        return nextChild
      }
    })
    expect(nextHandle.getDiagnostics().pid).toBe(7733)
    await nextHandle.dispose()
  })

  it('2632-3: tracks pre-ready stuck helper and blocks spawning another until exited', async () => {
    const entryPath = makeTempEntry()
    const tracker = createUnexitedHelperTracker()
    const stuckChild = new FakeUtilityChild(6611)
    stuckChild.killReturnsFalse = true
    const ctx: XmWorkbenchMountContext = {
      contractVersion: 1,
      lease: { siteId: 'xm', userId: 21, sessionRevision: 1 },
      appVersion: '1.0.0',
      userDataPath: path.dirname(entryPath),
      isFeatureEnabled: () => true
    }

    let preReadyErr: unknown = null
    try {
      await mount(ctx, {
        entryPath,
        helperTracker: tracker,
        readyTimeoutMs: 20,
        killWaitMs: 20,
        forkProcess: () => stuckChild
      })
    } catch (err) {
      preReadyErr = err
    }
    expect(preReadyErr).toBeInstanceOf(Error)
    expect((preReadyErr as Error).message).toMatch(/未确认退出/)
    expect(tracker.list()).toHaveLength(1)

    const lingeringDispose = Reflect.get(preReadyErr as object, 'disposeLingeringHelper')
    expect(typeof lingeringDispose).toBe('function')
    await expect((lingeringDispose as () => Promise<void>)()).rejects.toThrow(/未能确认退出/)
    await expect(cleanupLingeringHelpers({ helperTracker: tracker, killWaitMs: 20 })).rejects.toThrow(/未能确认退出/)

    const secondFork = vi.fn(() => new FakeUtilityChild(6622))
    await expect(
      mount(ctx, {
        entryPath,
        helperTracker: tracker,
        killWaitMs: 20,
        forkProcess: secondFork
      })
    ).rejects.toThrow(/尚未确认退出/)
    expect(secondFork).not.toHaveBeenCalled()

    stuckChild.emit('exit', 1)
    expect(tracker.list()).toHaveLength(0)
    await expect((lingeringDispose as () => Promise<void>)()).resolves.toBeUndefined()
    await expect(cleanupLingeringHelpers({ helperTracker: tracker, killWaitMs: 20 })).resolves.toBeUndefined()
  })

  it('2632-6: rejects pong missing lease and synchronous pong-then-exit without returning ok', async () => {
    const entryPath = makeTempEntry()
    const tracker = createUnexitedHelperTracker()
    const child = new FakeUtilityChild(5601)
    const ctx: XmWorkbenchMountContext = {
      contractVersion: 1,
      lease: { siteId: 'xm', userId: 34, sessionRevision: 1 },
      appVersion: '1.0.0',
      userDataPath: path.dirname(entryPath),
      isFeatureEnabled: () => true
    }

    const handle = await mount(ctx, {
      entryPath,
      helperTracker: tracker,
      forkProcess: () => {
        queueMicrotask(() => child.emit('message', makeReadyPayload(ctx, 5601)))
        return child
      }
    })

    // 缺少 lease 字段的 pong 必须拒绝
    const pMissingLease = handle.ping()
    const req1 = child.postedMessages[0] as { requestId: string }
    child.emit('message', {
      type: 'pong',
      requestId: req1.requestId,
      pid: 5601,
      uptimeMs: 10,
      decloudActive: true,
      blockedCloudAttempts: 0,
      dbOpen: true
    })
    await expect(pMissingLease).rejects.toThrow(/租约/)

    // 同调用栈先发正常 pong 再立刻 exit：handle.ping() 必须拒绝，绝不返回 ok: true
    const pSyncExit = handle.ping()
    const req2 = child.postedMessages[1] as { requestId: string }
    child.emit('message', {
      type: 'pong',
      requestId: req2.requestId,
      pid: 5601,
      lease: { ...ctx.lease },
      uptimeMs: 20,
      decloudActive: true,
      blockedCloudAttempts: 0,
      dbOpen: true
    })
    child.emit('exit', 1)
    await expect(pSyncExit).rejects.toThrow(/已退出/)
    expect(handle.getDiagnostics().alive).toBe(false)
  })

  it('2632-8: distinguishes verified shutdown-ack final counts from exit without ack', async () => {
    const entryPath = makeTempEntry()
    const tracker = createUnexitedHelperTracker()
    const ctx: XmWorkbenchMountContext = {
      contractVersion: 1,
      lease: { siteId: 'xm', userId: 35, sessionRevision: 1 },
      appVersion: '1.0.0',
      userDataPath: path.dirname(entryPath),
      isFeatureEnabled: () => true
    }

    const childAck = new FakeUtilityChild(5701)
    const handleAck = await mount(ctx, {
      entryPath,
      helperTracker: tracker,
      forkProcess: () => {
        queueMicrotask(() => childAck.emit('message', makeReadyPayload(ctx, 5701)))
        return childAck
      }
    })
    const pAck = handleAck.dispose()
    const shutdownMsg = childAck.postedMessages[0] as { type: string; requestId: string }
    expect(shutdownMsg.type).toBe('shutdown')
    childAck.emit('message', {
      type: 'shutdown-ack',
      requestId: shutdownMsg.requestId,
      blockedCloudAttempts: 1,
      decloudActive: true
    })
    childAck.emit('exit', 0)
    await expect(pAck).resolves.toBeUndefined()
    expect(handleAck.getDiagnostics()).toMatchObject({
      shutdownAckReceived: true,
      finalBlockedCloudAttempts: 1,
      finalDecloudActive: true
    })

    const childNoAck = new FakeUtilityChild(5702)
    const handleNoAck = await mount(ctx, {
      entryPath,
      helperTracker: tracker,
      gracefulShutdownMs: 20,
      killWaitMs: 20,
      forkProcess: () => {
        queueMicrotask(() => childNoAck.emit('message', makeReadyPayload(ctx, 5702)))
        return childNoAck
      }
    })
    await expect(handleNoAck.dispose()).resolves.toBeUndefined()
    expect(handleNoAck.getDiagnostics()).toMatchObject({
      shutdownAckReceived: false,
      shutdownAckConflict: false,
      finalBlockedCloudAttempts: null,
      finalDecloudActive: null
    })

    // 2632-8 补强 1：关停发出前提前伪造/到达的 shutdown-ack（即使猜中 shutdown-1）必须忽略，无实际回执仍判未验证
    const childEarlyAck = new FakeUtilityChild(5703)
    const handleEarlyAck = await mount(ctx, {
      entryPath,
      helperTracker: tracker,
      gracefulShutdownMs: 20,
      killWaitMs: 20,
      forkProcess: () => {
        queueMicrotask(() => childEarlyAck.emit('message', makeReadyPayload(ctx, 5703)))
        return childEarlyAck
      }
    })
    childEarlyAck.emit('message', {
      type: 'shutdown-ack',
      requestId: 'shutdown-1',
      blockedCloudAttempts: 0,
      decloudActive: true
    })
    await expect(handleEarlyAck.dispose()).resolves.toBeUndefined()
    expect(handleEarlyAck.getDiagnostics()).toMatchObject({
      shutdownAckReceived: false,
      shutdownAckConflict: false,
      finalBlockedCloudAttempts: null,
      finalDecloudActive: null
    })

    // 2632-8 补强 2：同一次关停请求先后收到矛盾计数（1 -> 0 与 0 -> 1）或 decloudActive 翻转，判为冲突未验证且保留非零命中
    const childConflictDown = new FakeUtilityChild(5704)
    const handleConflictDown = await mount(ctx, {
      entryPath,
      helperTracker: tracker,
      forkProcess: () => {
        queueMicrotask(() => childConflictDown.emit('message', makeReadyPayload(ctx, 5704)))
        return childConflictDown
      }
    })
    const pConflictDown = handleConflictDown.dispose()
    const msgDown = childConflictDown.postedMessages[0] as { requestId: string }
    childConflictDown.emit('message', {
      type: 'shutdown-ack',
      requestId: msgDown.requestId,
      blockedCloudAttempts: 1,
      decloudActive: true
    })
    childConflictDown.emit('message', {
      type: 'shutdown-ack',
      requestId: msgDown.requestId,
      blockedCloudAttempts: 0,
      decloudActive: true
    })
    childConflictDown.emit('exit', 0)
    await expect(pConflictDown).resolves.toBeUndefined()
    expect(handleConflictDown.getDiagnostics()).toMatchObject({
      shutdownAckReceived: false,
      shutdownAckConflict: true,
      finalBlockedCloudAttempts: 1,
      blockedCloudAttempts: 1,
      finalDecloudActive: true
    })

    const childConflictUp = new FakeUtilityChild(5705)
    const handleConflictUp = await mount(ctx, {
      entryPath,
      helperTracker: tracker,
      forkProcess: () => {
        queueMicrotask(() => childConflictUp.emit('message', makeReadyPayload(ctx, 5705)))
        return childConflictUp
      }
    })
    const pConflictUp = handleConflictUp.dispose()
    const msgUp = childConflictUp.postedMessages[0] as { requestId: string }
    childConflictUp.emit('message', {
      type: 'shutdown-ack',
      requestId: msgUp.requestId,
      blockedCloudAttempts: 0,
      decloudActive: true
    })
    childConflictUp.emit('message', {
      type: 'shutdown-ack',
      requestId: msgUp.requestId,
      blockedCloudAttempts: 1,
      decloudActive: false
    })
    childConflictUp.emit('exit', 0)
    await expect(pConflictUp).resolves.toBeUndefined()
    expect(handleConflictUp.getDiagnostics()).toMatchObject({
      shutdownAckReceived: false,
      shutdownAckConflict: true,
      finalBlockedCloudAttempts: 1,
      blockedCloudAttempts: 1,
      finalDecloudActive: false
    })

    // 2632-8 补强 3：pong 已记录 1 次拦截后，shutdown-ack 上报 0 必须判冲突且保留 1；requestId 不符被忽略
    const childPongThenZero = new FakeUtilityChild(5706)
    const handlePongThenZero = await mount(ctx, {
      entryPath,
      helperTracker: tracker,
      forkProcess: () => {
        queueMicrotask(() => childPongThenZero.emit('message', makeReadyPayload(ctx, 5706)))
        return childPongThenZero
      }
    })
    const pPing = handlePongThenZero.ping()
    const pingMsg = childPongThenZero.postedMessages[0] as { requestId: string }
    childPongThenZero.emit('message', {
      type: 'pong',
      requestId: pingMsg.requestId,
      pid: 5706,
      lease: { ...ctx.lease },
      uptimeMs: 15,
      decloudActive: true,
      blockedCloudAttempts: 1,
      dbOpen: true
    })
    await expect(pPing).resolves.toMatchObject({ ok: true, blockedCloudAttempts: 1 })
    const pZeroAck = handlePongThenZero.dispose()
    const shutdownMsg6 = childPongThenZero.postedMessages[1] as { requestId: string }
    childPongThenZero.emit('message', {
      type: 'shutdown-ack',
      requestId: 'wrong-shutdown-id',
      blockedCloudAttempts: 0,
      decloudActive: true
    })
    childPongThenZero.emit('message', {
      type: 'shutdown-ack',
      requestId: shutdownMsg6.requestId,
      blockedCloudAttempts: 0,
      decloudActive: true
    })
    childPongThenZero.emit('exit', 0)
    await expect(pZeroAck).resolves.toBeUndefined()
    expect(handlePongThenZero.getDiagnostics()).toMatchObject({
      shutdownAckReceived: false,
      shutdownAckConflict: true,
      finalBlockedCloudAttempts: 1,
      blockedCloudAttempts: 1,
      finalDecloudActive: true
    })
  })

  it('2632-6: rejects incomplete or mismatched ready/pong payloads and notifies on unexpected exit', async () => {
    const entryPath = makeTempEntry()
    const tracker = createUnexitedHelperTracker()
    const ctx: XmWorkbenchMountContext = {
      contractVersion: 1,
      lease: { siteId: 'xm', userId: 33, sessionRevision: 1 },
      appVersion: '1.0.0',
      userDataPath: path.dirname(entryPath),
      isFeatureEnabled: () => true
    }

    // 缺少 dbOpen / decloudActive / lease 不匹配全部拒绝启动
    for (const badOverride of [
      { dbOpen: false },
      { decloudActive: false },
      { helperId: 'wrong-helper' },
      { lease: { siteId: 'api', userId: 33, sessionRevision: 1 } }
    ]) {
      const badChild = new FakeUtilityChild(5501)
      await expect(
        mount(ctx, {
          entryPath,
          helperTracker: tracker,
          killWaitMs: 50,
          forkProcess: () => {
            queueMicrotask(() => badChild.emit('message', makeReadyPayload(ctx, 5501, badOverride)))
            return badChild
          }
        })
      ).rejects.toThrow()
      expect(badChild.killCount).toBe(1)
    }

    // 意外退出触发 onExit 并拒绝后续 ping
    const liveChild = new FakeUtilityChild(5502)
    const handle = await mount(ctx, {
      entryPath,
      helperTracker: tracker,
      forkProcess: () => {
        queueMicrotask(() => liveChild.emit('message', makeReadyPayload(ctx, 5502)))
        return liveChild
      }
    })
    const exits: Array<{ code: number | null; pid: number | null }> = []
    handle.onExit((detail) => exits.push(detail))
    liveChild.emit('exit', 137)
    expect(exits).toEqual([{ code: 137, pid: 5502 }])
    expect(handle.getDiagnostics().alive).toBe(false)
    await expect(handle.ping()).rejects.toThrow(/已退出/)
  })

  it('2632-5: enforces I8 tenant directory and SQLite companion checks without touching external files', () => {
    const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-orca-i8-test-'))
    tempDirs.push(tempBase)
    const realBase = fs.realpathSync(tempBase)

    // 合法目录正常通过
    const validUserData = path.join(realBase, 'orca', 'xm-account', 'user-7')
    const validDb = assertTrustedTenantStorageAndPrepare(validUserData, 'xm', 7)
    expect(validDb).toBe(path.join(validUserData, 'profiles', 'default', 'profile-state.db'))

    // 非法站点/租户目录或网络共享路径直接拒绝
    expect(() =>
      assertTrustedTenantStorageAndPrepare(path.join(realBase, 'orca', 'solov', 'user-7'), 'xm', 7)
    ).toThrow(/不匹配/)
    expect(() => assertTrustedTenantStorageAndPrepare('\\\\evil-share\\orca\\xm-account\\user-7', 'xm', 7)).toThrow(
      /网络共享/
    )
    expect(() => assertTrustedTenantStorageAndPrepare('//evil-share/orca/xm-account/user-7', 'xm', 7)).toThrow(
      /网络共享/
    )

    // 伴随文件如 -wal 为硬链接或符号链接时直接拒绝，且外部金丝雀文件不被改写
    const canary = path.join(realBase, 'external-canary.txt')
    fs.writeFileSync(canary, 'UNTOUCHED-CANARY', 'utf8')
    const walPath = `${validDb}-wal`
    fs.linkSync(canary, walPath)
    expect(() => verifySqliteCompanionFiles(validDb)).toThrow(/单链接普通文件/)
    expect(fs.readFileSync(canary, 'utf8')).toBe('UNTOUCHED-CANARY')

    // 真实目录联接反例：将 profiles/default 挂成指向外部目录的 junction（Windows 非管理员可建）或目录符号链接
    const outsideDir = path.join(realBase, 'outside-target')
    fs.mkdirSync(outsideDir, { recursive: true })
    const outsideFile = path.join(outsideDir, 'CANARY-OUTSIDE.txt')
    fs.writeFileSync(outsideFile, 'REAL-JUNCTION-UNTOUCHED', 'utf8')
    const realJunctionParent = path.join(realBase, 'real-junction', 'orca', 'xm-account', 'user-9', 'profiles')
    fs.mkdirSync(realJunctionParent, { recursive: true })
    fs.symlinkSync(outsideDir, path.join(realJunctionParent, 'default'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(() =>
      assertTrustedTenantStorageAndPrepare(path.join(realBase, 'real-junction', 'orca', 'xm-account', 'user-9'), 'xm', 9)
    ).toThrow(/普通目录|符号链接|联接/)
    expect(fs.readdirSync(outsideDir)).toEqual(['CANARY-OUTSIDE.txt'])
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('REAL-JUNCTION-UNTOUCHED')

    // 当 api-account 已存在且为目录联接（isSymbolicLink() === true）时在创建子级前直接拒绝
    const linkRealmDir = path.join(realBase, 'orca', 'api-account')
    fs.mkdirSync(linkRealmDir, { recursive: true })
    const linkUserData = path.join(linkRealmDir, 'user-8')
    expect(() =>
      assertTrustedTenantStorageAndPrepare(linkUserData, 'api', 8, {
        lstatSync: (target) => {
          const base = fs.lstatSync(target, { bigint: true })
          if (path.resolve(target) === path.resolve(linkRealmDir)) {
            return {
              ...base,
              isDirectory: () => true,
              isFile: () => false,
              isSymbolicLink: () => true
            } as fs.BigIntStats
          }
          return base
        }
      })
    ).toThrow(/普通目录|符号链接/)
    expect(fs.existsSync(linkUserData)).toBe(false)
    expect(fs.readFileSync(canary, 'utf8')).toBe('UNTOUCHED-CANARY')
  })
})
