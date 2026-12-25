import fs from 'node:fs'
import path from 'node:path'
import { sanitizeOrcaChildEnv } from './xm-decloud-guard'

export const XM_WORKBENCH_CONTRACT_VERSION = 1 as const

export type XmWorkbenchSiteId = 'xm' | 'api'

export interface XmWorkbenchLease {
  readonly siteId: XmWorkbenchSiteId
  readonly userId: number
  readonly sessionRevision: number
}

export type XmWorkbenchRemoteFeatureId =
  | 'orca-workbench'
  | 'canvas-runtime'
  | 'computer-use'
  | 'speech-local'
  | 'remote-control'

export interface XmWorkbenchMountContext {
  readonly contractVersion: typeof XM_WORKBENCH_CONTRACT_VERSION
  readonly lease: XmWorkbenchLease
  readonly appVersion: string
  readonly userDataPath: string
  readonly isFeatureEnabled: (featureId: XmWorkbenchRemoteFeatureId) => boolean
}

export interface XmWorkbenchPingResult {
  readonly ok: boolean
  readonly pid: number | null
  readonly uptimeMs: number
  readonly latencyMs: number
  readonly decloudActive: boolean
  readonly blockedCloudAttempts: number
  readonly dbOpen: boolean
}

export interface XmWorkbenchDiagnostics {
  readonly helperId: 'orca-backend'
  readonly pid: number | null
  readonly alive: boolean
  readonly startedAt: number
  readonly decloudActive: boolean
  readonly blockedCloudAttempts: number
  readonly shutdownAckReceived: boolean
  readonly shutdownAckConflict: boolean
  readonly finalBlockedCloudAttempts: number | null
  readonly finalDecloudActive: boolean | null
  readonly lease: XmWorkbenchLease
  readonly tenantStorageRelativePath: string
}

export interface XmWorkbenchExitDetail {
  readonly code: number | null
  readonly pid: number | null
}

export interface XmWorkbenchHandle {
  readonly contractVersion: typeof XM_WORKBENCH_CONTRACT_VERSION
  readonly lease: XmWorkbenchLease
  ping: () => Promise<XmWorkbenchPingResult>
  getDiagnostics: () => XmWorkbenchDiagnostics
  onExit: (listener: (detail: XmWorkbenchExitDetail) => void) => () => void
  dispose: () => Promise<void>
}

export interface XmHelperRegistration {
  readonly id: 'orca-backend'
  readonly entryFile: 'xm-backend-entry.js'
  readonly runtime: 'utility-process'
  readonly owner: 'orca-workbench-host'
  readonly startedBeforeLogin: false
  readonly shutdownPolicy: 'graceful-then-kill'
  readonly decloudEnforced: true
  readonly tenantStorageRelativePath: 'profiles/default/profile-state.db'
}

export const XM_WORKBENCH_HELPER_REGISTRY: readonly XmHelperRegistration[] = Object.freeze([
  Object.freeze({
    id: 'orca-backend',
    entryFile: 'xm-backend-entry.js',
    runtime: 'utility-process',
    owner: 'orca-workbench-host',
    startedBeforeLogin: false,
    shutdownPolicy: 'graceful-then-kill',
    decloudEnforced: true,
    tenantStorageRelativePath: 'profiles/default/profile-state.db'
  })
])

export interface XmUtilityChildProcess {
  readonly pid?: number
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  on(event: 'error', listener: (...args: unknown[]) => void): unknown
  off?(event: 'message', listener: (message: unknown) => void): unknown
  off?(event: 'exit', listener: (code: number) => void): unknown
  off?(event: 'error', listener: (...args: unknown[]) => void): unknown
  removeListener?(event: 'message', listener: (message: unknown) => void): unknown
  removeListener?(event: 'exit', listener: (code: number) => void): unknown
  removeListener?(event: 'error', listener: (...args: unknown[]) => void): unknown
  postMessage(message: unknown): void
  kill(): boolean
}

export type XmProcessForker = (
  entryPath: string,
  env: NodeJS.ProcessEnv,
  serviceName: string
) => XmUtilityChildProcess

export interface XmUnexitedHelperTracker {
  register(record: TrackedHelperProcess): void
  unregister(record: TrackedHelperProcess): void
  list(): readonly TrackedHelperProcess[]
}

export interface TrackedHelperProcess {
  readonly pid: number | null
  readonly isExited: () => boolean
  readonly terminateAndWait: (timeoutMs: number) => Promise<boolean>
}

export function createUnexitedHelperTracker(): XmUnexitedHelperTracker {
  const active = new Set<TrackedHelperProcess>()
  return {
    register: (record) => {
      active.add(record)
    },
    unregister: (record) => {
      active.delete(record)
    },
    list: () => [...active]
  }
}

const defaultUnexitedTracker = createUnexitedHelperTracker()

export interface XmMountInternalOptions {
  readonly forkProcess?: XmProcessForker
  readonly entryPath?: string
  readonly readyTimeoutMs?: number
  readonly pingTimeoutMs?: number
  readonly gracefulShutdownMs?: number
  readonly killWaitMs?: number
  readonly helperTracker?: XmUnexitedHelperTracker
}

const DEFAULT_READY_TIMEOUT_MS = 15_000
const DEFAULT_PING_TIMEOUT_MS = 5_000
// 合计 1_600ms (< 主进程 window-lifecycle.ts 的 quitCleanupBudgetMs = 2_000ms)
const DEFAULT_GRACEFUL_SHUTDOWN_MS = 900
const DEFAULT_KILL_WAIT_MS = 700
export const XM_WORKBENCH_SHUTDOWN_BUDGET_MS = DEFAULT_GRACEFUL_SHUTDOWN_MS + DEFAULT_KILL_WAIT_MS

function validateMountContext(context: XmWorkbenchMountContext): void {
  if (!context || typeof context !== 'object') {
    throw new Error('缺少有效的 Orca 工作台挂载上下文')
  }
  if (context.contractVersion !== XM_WORKBENCH_CONTRACT_VERSION) {
    throw new Error(
      `工作台契约版本不匹配：期望 ${XM_WORKBENCH_CONTRACT_VERSION}，实际 ${String(context.contractVersion)}`
    )
  }
  const { lease } = context
  if (
    !lease ||
    (lease.siteId !== 'xm' && lease.siteId !== 'api') ||
    !Number.isInteger(lease.userId) ||
    lease.userId <= 0 ||
    !Number.isInteger(lease.sessionRevision) ||
    lease.sessionRevision < 0
  ) {
    throw new Error('工作台挂载租约参数非法')
  }
  if (!context.userDataPath || !path.isAbsolute(context.userDataPath)) {
    throw new Error('工作台挂载的 userDataPath 必须为绝对路径')
  }
  if (typeof context.isFeatureEnabled !== 'function') {
    throw new Error('工作台挂载上下文缺少 isFeatureEnabled 回调')
  }
}

function defaultForkProcess(
  entryPath: string,
  env: NodeJS.ProcessEnv,
  serviceName: string
): XmUtilityChildProcess {
  // Lazy load electron only during mount() so require('xm-workbench.js') has zero Electron/app side effects at module evaluation time.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const electron = require('electron') as {
    utilityProcess?: {
      fork(
        modulePath: string,
        args?: string[],
        options?: {
          env?: NodeJS.ProcessEnv
          serviceName?: string
          allowLoadingUnsignedLibraries?: boolean
        }
      ): XmUtilityChildProcess
    }
  }
  if (!electron?.utilityProcess || typeof electron.utilityProcess.fork !== 'function') {
    throw new Error('当前运行时缺少 Electron utilityProcess.fork 能力')
  }
  return electron.utilityProcess.fork(entryPath, [], {
    env,
    serviceName,
    allowLoadingUnsignedLibraries: false
  })
}

function buildBackendEnv(context: XmWorkbenchMountContext): NodeJS.ProcessEnv {
  const clean = sanitizeOrcaChildEnv(process.env)
  clean.XM_ORCA_SITE_ID = context.lease.siteId
  clean.XM_ORCA_USER_ID = String(context.lease.userId)
  clean.XM_ORCA_SESSION_REVISION = String(context.lease.sessionRevision)
  clean.XM_ORCA_USER_DATA_PATH = path.resolve(context.userDataPath)
  clean.XM_ORCA_APP_VERSION = context.appVersion || '1.0.0-dev'
  clean.XINGMANG_ORCA_DECLOUD = '1'
  return clean
}

function sameLeaseExact(a: unknown, b: XmWorkbenchLease): boolean {
  if (!a || typeof a !== 'object') return false
  return (
    Reflect.get(a, 'siteId') === b.siteId &&
    Reflect.get(a, 'userId') === b.userId &&
    Reflect.get(a, 'sessionRevision') === b.sessionRevision
  )
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && Number.isSafeInteger(value)
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function removeChildListener(
  child: XmUtilityChildProcess,
  event: 'message' | 'exit' | 'error',
  listener: ((message: unknown) => void) | ((code: number) => void) | ((...args: unknown[]) => void)
): void {
  if (typeof child.off === 'function') {
    if (event === 'message') child.off('message', listener as (message: unknown) => void)
    else if (event === 'exit') child.off('exit', listener as (code: number) => void)
    else child.off('error', listener as (...args: unknown[]) => void)
  } else if (typeof child.removeListener === 'function') {
    if (event === 'message') child.removeListener('message', listener as (message: unknown) => void)
    else if (event === 'exit') child.removeListener('exit', listener as (code: number) => void)
    else child.removeListener('error', listener as (...args: unknown[]) => void)
  }
}

export async function mount(
  context: XmWorkbenchMountContext,
  internal: XmMountInternalOptions = {}
): Promise<XmWorkbenchHandle> {
  validateMountContext(context)

  if (!context.isFeatureEnabled('orca-workbench')) {
    throw new Error('工作台远端开关（orca-workbench）当前已关闭')
  }

  const helper = XM_WORKBENCH_HELPER_REGISTRY[0]
  const entryPath = internal.entryPath ?? path.join(__dirname, helper.entryFile)
  if (!fs.existsSync(entryPath)) {
    throw new Error(`缺少工作台助手入口文件: ${helper.entryFile}`)
  }

  const startedAt = Date.now()
  const readyTimeoutMs = internal.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  const pingTimeoutMs = internal.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS
  const gracefulShutdownMs = internal.gracefulShutdownMs ?? DEFAULT_GRACEFUL_SHUTDOWN_MS
  const killWaitMs = internal.killWaitMs ?? DEFAULT_KILL_WAIT_MS
  const forker = internal.forkProcess ?? defaultForkProcess
  const tracker = internal.helperTracker ?? defaultUnexitedTracker

  // 若存在未确认退出的上一任助手，先逐一尝试强杀并等待退出；仍未退出则阻止启动新实例
  for (const lingering of tracker.list()) {
    if (lingering.isExited()) {
      tracker.unregister(lingering)
      continue
    }
    const closed = await lingering.terminateAndWait(killWaitMs)
    if (closed || lingering.isExited()) {
      tracker.unregister(lingering)
    } else {
      throw new Error('上一工作台助手进程尚未确认退出，已阻止拉起新实例')
    }
  }

  const childEnv = buildBackendEnv(context)
  const child = forker(entryPath, childEnv, 'xingmang-orca-workbench')

  let alive = true
  let exited = false
  let readyCompleted = false
  let shuttingDown = false
  let shutdownSent = false
  let readyPid: number | null = typeof child.pid === 'number' ? child.pid : null
  let lastBlockedCloudAttempts = 0
  let expectedShutdownRequestId: string | null = null
  let shutdownAckReceived = false
  let shutdownAckConflict = false
  let shutdownAckBlockedCloudAttempts: number | null = null
  let shutdownAckDecloudActive: boolean | null = null
  let inFlightShutdown: Promise<void> | null = null
  let inFlightKill: Promise<{ closed: boolean; killError: string | null }> | null = null
  let sequence = 0

  const pendingPings = new Map<
    string,
    {
      startedAt: number
      resolve: (result: XmWorkbenchPingResult) => void
      reject: (error: Error) => void
      timer: NodeJS.Timeout
    }
  >()
  const exitWaiters = new Set<() => void>()
  const exitListeners = new Set<(detail: XmWorkbenchExitDetail) => void>()

  const rejectPendingPings = (reason: string): void => {
    for (const [id, entry] of pendingPings.entries()) {
      clearTimeout(entry.timer)
      pendingPings.delete(id)
      entry.reject(new Error(reason))
    }
  }

  const waitForExit = (timeoutMs: number): Promise<boolean> => {
    if (exited) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const done = (closed: boolean): void => {
        clearTimeout(timer)
        exitWaiters.delete(onExited)
        resolve(closed)
      }
      const onExited = (): void => done(true)
      exitWaiters.add(onExited)
      const timer = setTimeout(() => done(false), timeoutMs)
      timer.unref?.()
    })
  }

  let trackedRecord: TrackedHelperProcess
  const killAndAwaitExit = (timeoutMs: number): Promise<{ closed: boolean; killError: string | null }> => {
    if (exited) return Promise.resolve({ closed: true, killError: null })
    if (inFlightKill) return inFlightKill
    const run = (async (): Promise<{ closed: boolean; killError: string | null }> => {
      let killError: string | null = null
      let killReturnedFalse = false
      try {
        const killed = child.kill()
        if (killed === false) {
          killReturnedFalse = true
        }
      } catch (err) {
        killError = err instanceof Error ? err.message : String(err)
      }
      const closed = await waitForExit(timeoutMs)
      if (closed) {
        return { closed: true, killError: null }
      }
      if (killError) {
        return { closed: false, killError }
      }
      if (killReturnedFalse) {
        return { closed: false, killError: 'kill() 返回 false 且进程未确认退出' }
      }
      return { closed: false, killError: `等待进程退出超时（>${timeoutMs}ms）` }
    })().finally(() => {
      if (inFlightKill === run) {
        inFlightKill = null
      }
    })
    inFlightKill = run
    return run
  }

  trackedRecord = {
    get pid() {
      return readyPid
    },
    isExited: () => exited,
    terminateAndWait: async (timeoutMs: number) => {
      const res = await killAndAwaitExit(timeoutMs)
      return res.closed
    }
  }
  tracker.register(trackedRecord)

  const handleExit = (code?: number): void => {
    alive = false
    exited = true
    tracker.unregister(trackedRecord)
    rejectPendingPings('工作台助手进程已退出')
    for (const resolveExit of exitWaiters) {
      resolveExit()
    }
    exitWaiters.clear()
    if (readyCompleted && !shuttingDown) {
      const detail: XmWorkbenchExitDetail = {
        code: typeof code === 'number' ? code : null,
        pid: readyPid
      }
      for (const listener of exitListeners) {
        try {
          listener(detail)
        } catch {
          // Ignore subscriber errors on unexpected child exit
        }
      }
    }
  }

  child.on('exit', handleExit)

  const handleMessageForControl = (message: unknown): void => {
    if (!message || typeof message !== 'object') return
    const type = Reflect.get(message, 'type')
    if (type === 'shutdown-ack') {
      if (!shutdownSent || expectedShutdownRequestId === null) {
        return
      }
      const ackRequestId = Reflect.get(message, 'requestId')
      if (typeof ackRequestId !== 'string' || ackRequestId !== expectedShutdownRequestId) {
        return
      }
      const blocked = Reflect.get(message, 'blockedCloudAttempts')
      const ackDecloudActive = Reflect.get(message, 'decloudActive')
      if (
        typeof blocked !== 'number' ||
        !Number.isSafeInteger(blocked) ||
        blocked < 0 ||
        typeof ackDecloudActive !== 'boolean'
      ) {
        shutdownAckConflict = true
        if (shutdownAckBlockedCloudAttempts === null || lastBlockedCloudAttempts > shutdownAckBlockedCloudAttempts) {
          shutdownAckBlockedCloudAttempts = lastBlockedCloudAttempts
        }
        return
      }
      if (blocked < lastBlockedCloudAttempts) {
        shutdownAckConflict = true
        shutdownAckBlockedCloudAttempts = Math.max(
          shutdownAckBlockedCloudAttempts ?? 0,
          lastBlockedCloudAttempts,
          blocked
        )
        if (shutdownAckDecloudActive === null) {
          shutdownAckDecloudActive = ackDecloudActive
        } else if (shutdownAckDecloudActive !== ackDecloudActive) {
          shutdownAckDecloudActive = false
        }
        return
      }
      if (shutdownAckReceived || shutdownAckConflict) {
        if (shutdownAckBlockedCloudAttempts !== blocked || shutdownAckDecloudActive !== ackDecloudActive) {
          shutdownAckConflict = true
          shutdownAckBlockedCloudAttempts = Math.max(
            shutdownAckBlockedCloudAttempts ?? 0,
            lastBlockedCloudAttempts,
            blocked
          )
          lastBlockedCloudAttempts = Math.max(lastBlockedCloudAttempts, blocked)
          if (shutdownAckDecloudActive !== ackDecloudActive) {
            shutdownAckDecloudActive = false
          }
        }
        return
      }
      shutdownAckReceived = true
      shutdownAckBlockedCloudAttempts = blocked
      shutdownAckDecloudActive = ackDecloudActive
      lastBlockedCloudAttempts = Math.max(lastBlockedCloudAttempts, blocked)
      return
    }
    if (type !== 'pong') return
    const requestId = Reflect.get(message, 'requestId')
    if (typeof requestId !== 'string') return
    const pending = pendingPings.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    pendingPings.delete(requestId)

    if (exited || shuttingDown || !alive) {
      pending.reject(new Error('工作台助手进程已退出'))
      return
    }

    const reportedPid = Reflect.get(message, 'pid')
    const uptimeMs = Reflect.get(message, 'uptimeMs')
    const decloudActive = Reflect.get(message, 'decloudActive')
    const blockedCloudAttempts = Reflect.get(message, 'blockedCloudAttempts')
    const dbOpen = Reflect.get(message, 'dbOpen')
    const reportedLease = Reflect.get(message, 'lease')

    if (!isPositiveSafeInt(reportedPid) || (readyPid !== null && reportedPid !== readyPid)) {
      pending.reject(new Error('工作台助手 pong PID 校验失败'))
      return
    }
    if (
      !isNonNegativeFinite(uptimeMs) ||
      typeof decloudActive !== 'boolean' ||
      typeof dbOpen !== 'boolean' ||
      !isNonNegativeFinite(blockedCloudAttempts) ||
      !Number.isInteger(blockedCloudAttempts)
    ) {
      pending.reject(new Error('工作台助手 pong 载荷缺少必需字段或类型非法'))
      return
    }
    if (!sameLeaseExact(reportedLease, context.lease)) {
      pending.reject(new Error('工作台助手 pong 缺少有效租约或租约不匹配'))
      return
    }
    if (!decloudActive) {
      pending.reject(new Error('工作台助手断云守卫未处于激活状态'))
      return
    }

    lastBlockedCloudAttempts = Math.max(lastBlockedCloudAttempts, blockedCloudAttempts)
    pending.resolve({
      ok: dbOpen,
      pid: reportedPid,
      uptimeMs,
      latencyMs: Date.now() - pending.startedAt,
      decloudActive,
      blockedCloudAttempts,
      dbOpen
    })
  }
  child.on('message', handleMessageForControl)

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        removeChildListener(child, 'message', onReadyMessage)
        removeChildListener(child, 'exit', onEarlyExit)
        removeChildListener(child, 'error', onError)
        if (error) reject(error)
        else resolve()
      }

      const validateReadyPayload = (message: unknown): Error | null => {
        if (!message || typeof message !== 'object') {
          return new Error('工作台助手就绪消息格式无效')
        }
        if (Reflect.get(message, 'helperId') !== helper.id) {
          return new Error('工作台助手就绪消息 helperId 不匹配')
        }
        const reportedPid = Reflect.get(message, 'pid')
        if (!isPositiveSafeInt(reportedPid)) {
          return new Error('工作台助手就绪消息缺少有效 pid')
        }
        if (typeof child.pid === 'number' && child.pid > 0 && reportedPid !== child.pid) {
          return new Error('工作台助手就绪消息 pid 与子进程不一致')
        }
        if (!sameLeaseExact(Reflect.get(message, 'lease'), context.lease)) {
          return new Error('工作台助手就绪消息租约与当前请求不匹配')
        }
        if (Reflect.get(message, 'decloudActive') !== true) {
          return new Error('工作台助手就绪检查失败：断云守卫未启用')
        }
        if (Reflect.get(message, 'dbOpen') !== true) {
          return new Error('工作台助手就绪检查失败：租户数据库未打开')
        }
        if (Reflect.get(message, 'tenantStorageRelativePath') !== helper.tenantStorageRelativePath) {
          return new Error('工作台助手就绪消息存储相对路径不匹配')
        }
        readyPid = reportedPid
        const blocked = Reflect.get(message, 'blockedCloudAttempts')
        if (typeof blocked === 'number' && Number.isInteger(blocked) && blocked >= 0) {
          lastBlockedCloudAttempts = Math.max(lastBlockedCloudAttempts, blocked)
        }
        return null
      }

      const onReadyMessage = (message: unknown): void => {
        if (!message || typeof message !== 'object') return
        const type = Reflect.get(message, 'type')
        if (type === 'ready') {
          const invalid = validateReadyPayload(message)
          if (invalid) {
            finish(invalid)
            return
          }
          finish()
          return
        }
        if (type === 'startup-error') {
          const detail = Reflect.get(message, 'message')
          finish(new Error(typeof detail === 'string' ? detail : '工作台助手进程初始化失败'))
        }
      }

      const onEarlyExit = (code: number): void => {
        finish(new Error(`工作台助手进程启动阶段异常退出（退出码 ${String(code)}）`))
      }

      const onError = (err: unknown): void => {
        const detail = err instanceof Error ? err.message : String(err)
        finish(new Error(`工作台助手进程启动错误：${detail}`))
      }

      const timer = setTimeout(() => {
        finish(new Error(`工作台助手进程启动超时（>${readyTimeoutMs}ms）`))
      }, readyTimeoutMs)
      timer.unref?.()

      child.on('message', onReadyMessage)
      child.on('exit', onEarlyExit)
      child.on('error', onError)
    })
  } catch (error) {
    shuttingDown = true
    alive = false
    const killResult = await killAndAwaitExit(killWaitMs)
    if (killResult.closed || exited) {
      tracker.unregister(trackedRecord)
      throw error
    }
    const baseMsg = error instanceof Error ? error.message : String(error)
    const lingeringError = new Error(
      `${baseMsg}（且旧助手进程未确认退出：${killResult.killError ?? '未收到 exit'}）`
    )
    Object.defineProperty(lingeringError, 'disposeLingeringHelper', {
      enumerable: false,
      value: async () => {
        if (exited) {
          tracker.unregister(trackedRecord)
          return
        }
        const res = await killAndAwaitExit(killWaitMs)
        if (!res.closed && !exited) {
          throw new Error(`工作台助手进程未能确认退出：${res.killError ?? '未收到 exit'}`)
        }
        tracker.unregister(trackedRecord)
      }
    })
    throw lingeringError
  }

  readyCompleted = true

  const leaseCopy: XmWorkbenchLease = {
    siteId: context.lease.siteId,
    userId: context.lease.userId,
    sessionRevision: context.lease.sessionRevision
  }

  const ping = (): Promise<XmWorkbenchPingResult> => {
    if (shuttingDown || !alive || exited) {
      return Promise.reject(new Error('工作台助手进程尚未挂载或已退出'))
    }
    const requestId = `ping-${++sequence}`
    const requestPromise = new Promise<XmWorkbenchPingResult>((resolve, reject) => {
      const startedPingAt = Date.now()
      const timer = setTimeout(() => {
        pendingPings.delete(requestId)
        reject(new Error(`工作台助手进程心跳超时（>${pingTimeoutMs}ms）`))
      }, pingTimeoutMs)
      timer.unref?.()
      pendingPings.set(requestId, {
        startedAt: startedPingAt,
        resolve,
        reject,
        timer
      })
      try {
        child.postMessage({ type: 'ping', requestId })
      } catch (error) {
        clearTimeout(timer)
        pendingPings.delete(requestId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    return requestPromise.then((res) => {
      if (exited || shuttingDown || !alive) {
        throw new Error('工作台助手进程已退出')
      }
      return res
    })
  }

  const getDiagnostics = (): XmWorkbenchDiagnostics => {
    const ackValid = shutdownAckReceived && !shutdownAckConflict
    return {
      helperId: helper.id,
      pid: readyPid,
      alive: alive && !exited && !shuttingDown,
      startedAt,
      decloudActive: true,
      blockedCloudAttempts: lastBlockedCloudAttempts,
      shutdownAckReceived: ackValid,
      shutdownAckConflict,
      finalBlockedCloudAttempts: shutdownAckReceived || shutdownAckConflict ? shutdownAckBlockedCloudAttempts : null,
      finalDecloudActive: shutdownAckReceived || shutdownAckConflict ? shutdownAckDecloudActive : null,
      lease: { ...leaseCopy },
      tenantStorageRelativePath: helper.tenantStorageRelativePath
    }
  }

  const onExit = (listener: (detail: XmWorkbenchExitDetail) => void): (() => void) => {
    exitListeners.add(listener)
    return () => {
      exitListeners.delete(listener)
    }
  }

  const dispose = (): Promise<void> => {
    if (exited) {
      tracker.unregister(trackedRecord)
      return Promise.resolve()
    }
    if (inFlightShutdown) return inFlightShutdown

    shuttingDown = true
    alive = false
    rejectPendingPings('工作台正在卸载，取消未完成探测')

    inFlightShutdown = (async () => {
      if (!exited && !shutdownSent) {
        shutdownSent = true
        const shutdownRequestId = `shutdown-${++sequence}`
        expectedShutdownRequestId = shutdownRequestId
        try {
          child.postMessage({ type: 'shutdown', requestId: shutdownRequestId })
        } catch {
          // 未成功发出关停请求时清空期望 ID，不认可后续到达的任意回执
          expectedShutdownRequestId = null
        }
        await waitForExit(gracefulShutdownMs)
      }
      if (!exited) {
        const killOutcome = await killAndAwaitExit(killWaitMs)
        if (!killOutcome.closed && !exited) {
          throw new Error(`工作台助手进程未能确认退出：${killOutcome.killError ?? '未知原因'}`)
        }
      }
      tracker.unregister(trackedRecord)
    })().finally(() => {
      inFlightShutdown = null
    })
    return inFlightShutdown
  }

  return {
    contractVersion: XM_WORKBENCH_CONTRACT_VERSION,
    lease: { ...leaseCopy },
    ping,
    getDiagnostics,
    onExit,
    dispose
  }
}

export async function cleanupLingeringHelpers(
  internal: {
    readonly helperTracker?: XmUnexitedHelperTracker
    readonly killWaitMs?: number
  } = {}
): Promise<void> {
  const tracker = internal.helperTracker ?? defaultUnexitedTracker
  const killWaitMs = internal.killWaitMs ?? DEFAULT_KILL_WAIT_MS
  let firstFailure: string | null = null
  for (const lingering of tracker.list()) {
    if (lingering.isExited()) {
      tracker.unregister(lingering)
      continue
    }
    const closed = await lingering.terminateAndWait(killWaitMs)
    if (closed || lingering.isExited()) {
      tracker.unregister(lingering)
    } else if (!firstFailure) {
      firstFailure = '存在尚未退出的残留助手进程'
    }
  }
  if (firstFailure) {
    throw new Error(`工作台助手进程未能确认退出：${firstFailure}`)
  }
}
