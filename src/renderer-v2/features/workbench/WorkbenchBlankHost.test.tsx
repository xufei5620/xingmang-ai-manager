import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { WorkbenchPingResult, WorkbenchStateSnapshot, XingmangApi } from '../../../../electron/ipc-contract'
import {
  createWorkbenchBlankHostController,
  sanitizeWorkbenchUiError,
  WorkbenchBlankHost,
  workbenchPhaseTitle,
  type WorkbenchBlankHostUiState,
} from './WorkbenchBlankHost'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeReadyState(siteId: 'xm' | 'api', userId: number, pid: number, sessionRevision = 1): WorkbenchStateSnapshot {
  const realm = siteId === 'api' ? 'api-account' : 'xm-account'
  return {
    contractVersion: 1,
    phase: 'ready',
    lease: { siteId, userId, sessionRevision },
    tenantScopeLabel: `orca/${realm}/user-${userId}`,
    helper: {
      id: 'orca-backend',
      runtime: 'utility-process',
      pid,
      alive: true,
      decloudActive: true,
      blockedCloudAttempts: 0,
      tenantStorageRelativePath: 'profiles/default/profile-state.db',
    },
    bundlePresent: true,
    reason: null,
    updatedAt: 1,
  }
}

function stubBridge(): XingmangApi {
  return {
    getWorkbenchState: vi.fn(),
    retryWorkbenchMount: vi.fn(),
    pingWorkbench: vi.fn(),
    onWorkbenchStateChanged: vi.fn(() => () => undefined),
  } as unknown as XingmangApi
}

describe('WorkbenchBlankHost', () => {
  it('renders unauthenticated, ready, disabled, missing-bundle, and failed states safely', () => {
    const native = stubBridge()
    const baseState: WorkbenchStateSnapshot = {
      contractVersion: 1,
      phase: 'unauthenticated',
      lease: null,
      tenantScopeLabel: null,
      helper: null,
      bundlePresent: true,
      reason: null,
      updatedAt: 1,
    }

    const guestMarkup = renderToStaticMarkup(
      createElement(WorkbenchBlankHost, { native, onBack: () => undefined, initialState: baseState }),
    )
    expect(guestMarkup).toContain('data-testid="workbench-blank-host"')
    expect(guestMarkup).toContain('data-testid="workbench-phase"')
    expect(guestMarkup).toContain('data-testid="workbench-ping"')
    expect(guestMarkup).toContain('data-testid="workbench-retry"')
    expect(guestMarkup).toContain('data-testid="workbench-back"')
    expect(guestMarkup).toContain(workbenchPhaseTitle('unauthenticated'))
    expect(guestMarkup).toContain('0 个进程')
    expect(guestMarkup).not.toMatch(/开发态|宿主页|后端产物|契约版本|当前租约|助手进程/)

    const readyMarkup = renderToStaticMarkup(
      createElement(WorkbenchBlankHost, {
        native,
        initialState: {
          ...baseState,
          phase: 'ready',
          lease: { siteId: 'xm', userId: 7, sessionRevision: 2 },
          tenantScopeLabel: 'orca/xm-account/user-7',
          helper: {
            id: 'orca-backend',
            runtime: 'utility-process',
            pid: 4242,
            alive: true,
            decloudActive: true,
            blockedCloudAttempts: 1,
            tenantStorageRelativePath: 'profiles/default/profile-state.db',
          },
        },
      }),
    )
    expect(readyMarkup).toContain(workbenchPhaseTitle('ready'))
    expect(readyMarkup).toContain('xm / user-7 / rev-2')
    expect(readyMarkup).toContain('orca/xm-account/user-7')
    expect(readyMarkup).toContain('PID 4242')
    expect(readyMarkup).toContain('已拦截 1 次')

    for (const phase of ['disabled', 'missing-bundle', 'failed'] as const) {
      const warningMarkup = renderToStaticMarkup(
        createElement(WorkbenchBlankHost, {
          native,
          initialState: {
            ...baseState,
            phase,
            bundlePresent: phase !== 'missing-bundle',
            reason: `工作台响应超时 (${phase})`,
          },
        }),
      )
      expect(warningMarkup).toContain(workbenchPhaseTitle(phase))
      expect(warningMarkup).toContain('响应超时')
      expect(warningMarkup).not.toMatch(/挂载|后端|守卫/)
    }
  })

  it('2632-11 & 2632-10: clears stale ping results on logout or account switch, guards against stale responses, and sanitizes errors', async () => {
    const pushListeners: Array<(state: WorkbenchStateSnapshot) => void> = []
    const emitPush = (next: WorkbenchStateSnapshot) => {
      pushListeners.slice().forEach((cb) => cb(next))
    }
    const initialDeferred = deferred<WorkbenchStateSnapshot>()
    const slowPingDeferred = deferred<WorkbenchPingResult>()
    const retryDeferred = deferred<WorkbenchStateSnapshot>()

    const stateA = makeReadyState('xm', 7, 1001, 1)
    const stateB = makeReadyState('api', 8, 2002, 2)
    const guestState: WorkbenchStateSnapshot = {
      contractVersion: 1,
      phase: 'unauthenticated',
      lease: null,
      tenantScopeLabel: null,
      helper: null,
      bundlePresent: true,
      reason: null,
      updatedAt: 9,
    }

    const native = {
      getWorkbenchState: vi
        .fn()
        .mockReturnValueOnce(initialDeferred.promise)
        .mockResolvedValueOnce(stateA),
      retryWorkbenchMount: vi.fn(() => retryDeferred.promise),
      pingWorkbench: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          phase: 'ready',
          pid: 1001,
          latencyMs: 5,
          uptimeMs: 100,
          decloudActive: true,
          blockedCloudAttempts: 0,
          dbOpen: true,
          message: '工作台连接正常',
        })
        .mockReturnValueOnce(slowPingDeferred.promise),
      onWorkbenchStateChanged: vi.fn((cb: (next: WorkbenchStateSnapshot) => void) => {
        pushListeners.push(cb)
        return () => {
          const idx = pushListeners.indexOf(cb)
          if (idx >= 0) pushListeners.splice(idx, 1)
        }
      }),
    }

    let latestUi: WorkbenchBlankHostUiState = {
      state: null,
      pingResult: null,
      busy: false,
      error: null,
    }
    const controller = createWorkbenchBlankHostController(native, (next) => {
      latestUi = next
    })

    // 1. 先收到实时推送 A，随后迟到的初始 getWorkbenchState(guest) 不能覆盖 A
    const loadPromise = controller.loadInitial()
    emitPush(stateA)
    expect(latestUi.state?.tenantScopeLabel).toBe('orca/xm-account/user-7')
    initialDeferred.resolve(guestState)
    await loadPromise
    expect(latestUi.state?.tenantScopeLabel).toBe('orca/xm-account/user-7')

    // 2. A 探测成功后，收到登出推送，必须立即清掉上一任助手的 pingResult
    await controller.ping()
    expect(latestUi.pingResult?.ok).toBe(true)
    expect(latestUi.pingResult?.pid).toBe(1001)
    emitPush(guestState)
    expect(latestUi.state?.phase).toBe('unauthenticated')
    expect(latestUi.pingResult).toBeNull()

    // 3. 重新挂到 A 并发起慢探测，期间切号到 B，迟到的 A 探测返回不得污染 B
    emitPush(stateA)
    const pendingSlowPing = controller.ping()
    emitPush(stateB)
    expect(latestUi.state?.lease?.siteId).toBe('api')
    expect(latestUi.pingResult).toBeNull()
    slowPingDeferred.resolve({
      ok: true,
      phase: 'ready',
      pid: 1001,
      latencyMs: 30,
      uptimeMs: 200,
      decloudActive: true,
      blockedCloudAttempts: 0,
      dbOpen: true,
      message: '工作台连接正常',
    })
    await pendingSlowPing
    expect(latestUi.state?.lease?.siteId).toBe('api')
    expect(latestUi.pingResult).toBeNull()

    // 4. retry 过程中收到更新推送时，旧 retry 返回不得回写覆盖；错误消息严格脱敏
    const retryPromise = controller.retry()
    emitPush(guestState)
    retryDeferred.resolve(stateB)
    await retryPromise
    expect(latestUi.state?.phase).toBe('unauthenticated')

    const sanitized = sanitizeWorkbenchUiError(
      new Error('sk-secret-123456 C:\\Users\\alice\\appdata\\secret user@example.com'),
      '默认脱敏提示',
    )
    expect(sanitized).toBe('默认脱敏提示')
    expect(sanitized).not.toContain('sk-secret')
    expect(sanitized).not.toContain('alice')
    expect(sanitized).not.toContain('user@example.com')

    const dirSanitized = sanitizeWorkbenchUiError(
      new Error('目录校验失败 sk-secret-999 C:\\Users\\alice\\dir'),
      '默认脱敏提示',
    )
    expect(dirSanitized).toBe('工作台本地数据目录安全校验未通过，请检查目录设置。')
    expect(dirSanitized).not.toContain('sk-secret')
    expect(dirSanitized).not.toContain('alice')

    controller.dispose()
  })

  it('2632-11: ignores stale retry failures after account switch or logout and blocks late loadInitial after retry/ping', async () => {
    const pushListeners: Array<(state: WorkbenchStateSnapshot) => void> = []
    const emitPush = (next: WorkbenchStateSnapshot) => {
      pushListeners.slice().forEach((cb) => cb(next))
    }
    const stateA = makeReadyState('xm', 7, 1001, 1)
    const stateB = makeReadyState('api', 8, 2002, 2)
    const guestState: WorkbenchStateSnapshot = {
      contractVersion: 1,
      phase: 'unauthenticated',
      lease: null,
      tenantScopeLabel: null,
      helper: null,
      bundlePresent: true,
      reason: null,
      updatedAt: 9,
    }

    const retrySwitchDeferred = deferred<WorkbenchStateSnapshot>()
    const retryLogoutDeferred = deferred<WorkbenchStateSnapshot>()
    const slowInitialForRetryDeferred = deferred<WorkbenchStateSnapshot>()
    const slowInitialForPingDeferred = deferred<WorkbenchStateSnapshot>()

    const native = {
      getWorkbenchState: vi
        .fn()
        .mockReturnValueOnce(slowInitialForRetryDeferred.promise)
        .mockReturnValueOnce(slowInitialForPingDeferred.promise)
        .mockResolvedValueOnce(stateA),
      retryWorkbenchMount: vi
        .fn()
        .mockReturnValueOnce(retrySwitchDeferred.promise)
        .mockReturnValueOnce(retryLogoutDeferred.promise)
        .mockResolvedValueOnce(stateA),
      pingWorkbench: vi.fn().mockResolvedValueOnce({
        ok: true,
        phase: 'ready',
        pid: 1001,
        latencyMs: 4,
        uptimeMs: 90,
        decloudActive: true,
        blockedCloudAttempts: 0,
        dbOpen: true,
        message: '工作台连接正常',
      }),
      onWorkbenchStateChanged: vi.fn((cb: (next: WorkbenchStateSnapshot) => void) => {
        pushListeners.push(cb)
        return () => {
          const idx = pushListeners.indexOf(cb)
          if (idx >= 0) pushListeners.splice(idx, 1)
        }
      }),
    }

    let latestUi: WorkbenchBlankHostUiState = {
      state: stateA,
      pingResult: null,
      busy: false,
      error: null,
    }
    const controller = createWorkbenchBlankHostController(
      native,
      (next) => {
        latestUi = next
      },
      stateA,
    )

    // 1. A 点击重试后切到 B，随后 A 的旧重试失败 -> 状态保持 B、error === null、busy === false
    const retry1 = controller.retry()
    expect(latestUi.busy).toBe(true)
    emitPush(stateB)
    retrySwitchDeferred.reject(new Error('工作台响应超时'))
    await retry1
    expect(latestUi.state?.lease?.siteId).toBe('api')
    expect(latestUi.state?.lease?.userId).toBe(8)
    expect(latestUi.error).toBeNull()
    expect(latestUi.busy).toBe(false)

    // 2. 点击重试后登出，随后旧重试失败 -> 状态保持 unauthenticated、error === null、busy === false
    const retry2 = controller.retry()
    expect(latestUi.busy).toBe(true)
    emitPush(guestState)
    retryLogoutDeferred.reject(new Error('工作台响应超时'))
    await retry2
    expect(latestUi.state?.phase).toBe('unauthenticated')
    expect(latestUi.error).toBeNull()
    expect(latestUi.busy).toBe(false)

    // 3. 慢初始加载未回时先触发 retry 并成功为 A（期间无推送），随后迟到 loadInitial 返回 guestState 不得覆盖 A
    const loadForRetry = controller.loadInitial()
    await controller.retry()
    expect(latestUi.state?.phase).toBe('ready')
    expect(latestUi.state?.lease?.userId).toBe(7)
    slowInitialForRetryDeferred.resolve(guestState)
    await loadForRetry
    expect(latestUi.state?.phase).toBe('ready')
    expect(latestUi.state?.lease?.userId).toBe(7)

    // 4. 慢初始加载未回时先触发 ping 成功，随后迟到 loadInitial 返回 guestState 不得覆盖 pingResult 或 state
    const loadForPing = controller.loadInitial()
    await controller.ping()
    expect(latestUi.pingResult?.ok).toBe(true)
    expect(latestUi.state?.phase).toBe('ready')
    slowInitialForPingDeferred.resolve(guestState)
    await loadForPing
    expect(latestUi.state?.phase).toBe('ready')
    expect(latestUi.pingResult?.ok).toBe(true)

    controller.dispose()
  })
})
