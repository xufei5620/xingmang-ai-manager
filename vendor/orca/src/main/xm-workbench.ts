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
  readonly lease: XmWorkbenchLease
  readonly tenantStorageRelativePath: string
}

export interface XmWorkbenchHandle {
  readonly contractVersion: typeof XM_WORKBENCH_CONTRACT_VERSION
  readonly lease: XmWorkbenchLease
  ping: () => Promise<XmWorkbenchPingResult>
  getDiagnostics: () => XmWorkbenchDiagnostics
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

export interface XmMountInternalOptions {
  readonly forkProcess?: XmProcessForker
  readonly entryPath?: string
  readonly readyTimeoutMs?: number
  readonly pingTimeoutMs?: number
  readonly gracefulShutdownMs?: number
  readonly killWaitMs?: number
}

const DEFAULT_READY_TIMEOUT_MS = 15_000
const DEFAULT_PING_TIMEOUT_MS = 5_000
const DEFAULT_GRACEFUL_SHUTDOWN_MS = 3_000
const DEFAULT_KILL_WAIT_MS = 2_000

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

function readMessageType(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const rawType = Reflect.get(message, 'type')
  return typeof rawType === 'string' ? rawType : ''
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

  const childEnv = buildBackendEnv(context)
  const child = forker(entryPath, childEnv, 'xingmang-orca-workbench')

  let alive = true
  let exited = false
  let readyPid: number | null = typeof child.pid === 'number' ? child.pid : null
  let shutdownPromise: Promise<void> | null = null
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

  const rejectPendingPings = (reason: string): void => {
    for (const [id, entry] of pendingPings.entries()) {
      clearTimeout(entry.timer)
      pendingPings.delete(id)
      entry.reject(new Error(reason))
    }
  }

  const handleExit = (): void => {
    alive = false
    exited = true
    rejectPendingPings('工作台助手进程已退出')
    for (const resolveExit of exitWaiters) {
      resolveExit()
    }
    exitWaiters.clear()
  }

  child.on('exit', handleExit)

  const handleMessageForPings = (message: unknown): void => {
    const type = readMessageType(message)
    if (type !== 'pong' || !message || typeof message !== 'object') return
    const requestId = Reflect.get(message, 'requestId')
    if (typeof requestId !== 'string') return
    const pending = pendingPings.get(requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    pendingPings.delete(requestId)
    const reportedPid = Reflect.get(message, 'pid')
    pending.resolve({
      ok: true,
      pid: typeof reportedPid === 'number' ? reportedPid : readyPid,
      uptimeMs: Number(Reflect.get(message, 'uptimeMs') ?? 0),
      latencyMs: Date.now() - pending.startedAt,
      decloudActive: Boolean(Reflect.get(message, 'decloudActive')),
      blockedCloudAttempts: Number(Reflect.get(message, 'blockedCloudAttempts') ?? 0),
      dbOpen: Boolean(Reflect.get(message, 'dbOpen'))
    })
  }
  child.on('message', handleMessageForPings)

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

      const onReadyMessage = (message: unknown): void => {
        const type = readMessageType(message)
        if (type === 'ready') {
          const reportedPid =
            message && typeof message === 'object' ? Reflect.get(message, 'pid') : undefined
          if (typeof reportedPid === 'number') {
            readyPid = reportedPid
          } else if (typeof child.pid === 'number') {
            readyPid = child.pid
          }
          finish()
          return
        }
        if (type === 'startup-error') {
          const detail =
            message && typeof message === 'object' ? Reflect.get(message, 'message') : undefined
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
    try {
      child.kill()
    } catch {
      // Best-effort cleanup after failed mount
    }
    await waitForExit(killWaitMs)
    throw error
  }

  const leaseCopy: XmWorkbenchLease = {
    siteId: context.lease.siteId,
    userId: context.lease.userId,
    sessionRevision: context.lease.sessionRevision
  }

  const ping = (): Promise<XmWorkbenchPingResult> => {
    if (shutdownPromise || !alive || exited) {
      return Promise.reject(new Error('工作台助手进程尚未挂载或已退出'))
    }
    const requestId = `ping-${++sequence}`
    return new Promise<XmWorkbenchPingResult>((resolve, reject) => {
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
  }

  const getDiagnostics = (): XmWorkbenchDiagnostics => ({
    helperId: helper.id,
    pid: readyPid,
    alive: alive && !exited && shutdownPromise === null,
    startedAt,
    decloudActive: true,
    lease: { ...leaseCopy },
    tenantStorageRelativePath: helper.tenantStorageRelativePath
  })

  const dispose = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise
    shutdownPromise = (async () => {
      alive = false
      rejectPendingPings('工作台正在卸载，取消未完成探测')
      if (!exited) {
        try {
          child.postMessage({ type: 'shutdown', requestId: `shutdown-${++sequence}` })
        } catch {
          // Channel already closed; fall through to kill if process still alive
        }
        const closedGracefully = await waitForExit(gracefulShutdownMs)
        if (!closedGracefully && !exited) {
          try {
            child.kill()
          } catch {
            // Ignore kill failures on already exiting process
          }
          await waitForExit(killWaitMs)
        }
      }
    })()
    return shutdownPromise
  }

  return {
    contractVersion: XM_WORKBENCH_CONTRACT_VERSION,
    lease: { ...leaseCopy },
    ping,
    getDiagnostics,
    dispose
  }
}
