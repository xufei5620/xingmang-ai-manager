import path from 'node:path'
import { lstat } from 'node:fs/promises'
import { fork, spawn, type ChildProcess, type ForkOptions } from 'node:child_process'
import type { AccelerationApi, AccelerationConflictKind, AccelerationFailureReason, AccelerationMode, AccelerationProxyFailureCause, AccelerationState } from './acceleration-contract'
import { accelerationFailureReason, accelerationProxyFailureCause, isAccelerationConflictKind, isAccelerationFailureReason, isAccelerationProxyFailureCause, withAccelerationReason } from './acceleration-contract'
import { trustedCommandEnvironment } from './command-runner'
import { readSafeUtf8File } from './safe-local-data'
import { accelerationWorkerArgument } from './acceleration-worker-entry'
import { createAccelerationElectronProfile } from './acceleration-electron-profile'
import type { AccelerationStartFailureStage, AccelerationStopFailureStage } from './acceleration-development-backend'
import type { AccelerationDownloadRouteResult } from './download-acceleration'

export interface AccelerationDevelopmentConfig {
  version: 1
  corePath: string
  coreSha256: string
  profilePath: string
  profileSha256?: string
}

export interface AccelerationDevelopmentHost extends AccelerationApi {
  /** 软件替用户连的那种，不扣免费时长（见 backend 的同名方法）。不进 AccelerationApi。 */
  startAutomaticAcceleration(scope: string, mode: AccelerationMode, lineId?: string): Promise<AccelerationState>
  /** Replays a system-proxy lease left behind by a crash, without an account. */
  recover(): Promise<void>
  /**
   * 下载专用线路。刻意不放进 AccelerationApi：它不改系统代理、不上界面，
   * 渲染层也不需要知道它存在，所以 IPC 契约一行未动。
   */
  startDownloadRoute(scope: string): Promise<AccelerationDownloadRouteResult>
  stopDownloadRoute(scope: string): Promise<void>
  /**
   * 电脑睡眠 / 醒来。辅助进程没在跑就什么都不做——没有辅助进程就没有会话，
   * 为了一次睡眠把它拉起来反而多占一份内存。
   */
  suspend(): Promise<void>
  resume(): Promise<void>
  /**
   * 正在等上一个星芒交出网络设置（见 accelerationPreviousOwnerRetryAtMs），这期间的请求最多要跟着等半分钟。
   * 只想知道加速开没开的地方（要不要绕开系统代理、导出诊断）不陪着等，直接当「可能开着」，同以前当场报错时的结论。
   */
  awaitingPreviousOwner(): boolean
  dispose(): Promise<void>
}

/** The worker creates this directory on its first initialization and keeps the
 *  system-proxy recovery journal and lease in it. Both sides derive it here so
 *  the startup recovery check cannot drift away from where the worker writes. */
export function accelerationDevelopmentDirectory(dataDirectory: string): string {
  return path.join(dataDirectory, 'acceleration-development')
}

/** The recovery journal inside that directory; its lease sits beside it with a
 *  `.lock` suffix. The uninstall cleanup reads the same pair after the worker
 *  has been killed, and scripts/windows-acceleration-recovery.ps1 spells the
 *  same name out for support. */
export function accelerationProxyJournalPath(dataDirectory: string): string {
  return path.join(accelerationDevelopmentDirectory(dataDirectory), 'proxy-lease.json')
}

/** Whether a proxy was taken and not yet handed back. Startup asks this before
 *  anything reads the bundled kernel, so it must stay a pair of lstat calls on
 *  paths derived from the data directory alone. */
export async function hasAccelerationProxyRecoveryRecords(dataDirectory: string): Promise<boolean> {
  // The directory alone proves nothing: the worker creates it on its first
  // initialization, including the one a mere state read triggers, and keeps
  // the free-time ledger there. Only the journal or its lease means a proxy
  // was taken and not yet handed back. On macOS the native helper keeps its
  // lock elsewhere, so the journal is the one record there. lstat does not
  // follow links; anything but a clean ENOENT goes to the worker, which owns
  // the real check and refuses a redirected record (I8).
  const journalPath = accelerationProxyJournalPath(dataDirectory)
  for (const file of [journalPath, `${journalPath}.lock`]) {
    try {
      await lstat(file)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return true
    }
  }
  return false
}

export function parseAccelerationDevelopmentConfig(value: unknown): AccelerationDevelopmentConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('本机加速配置无效。')
  const config = value as Record<string, unknown>
  if (config.version !== 1 || typeof config.corePath !== 'string' || typeof config.profilePath !== 'string'
    || !path.isAbsolute(config.corePath) || !path.isAbsolute(config.profilePath)
    || [config.corePath, config.profilePath].some((file) => file.length > 4096 || /[\x00-\x1f]/.test(file))
    || typeof config.coreSha256 !== 'string' || !/^[a-f\d]{64}$/i.test(config.coreSha256)
    || config.profileSha256 !== undefined && (typeof config.profileSha256 !== 'string' || !/^[a-f\d]{64}$/i.test(config.profileSha256))) {
    throw new Error('本机加速配置无效。')
  }
  return {
    version: 1, corePath: config.corePath, coreSha256: config.coreSha256.toLowerCase(), profilePath: config.profilePath,
    ...(typeof config.profileSha256 === 'string' ? { profileSha256: config.profileSha256.toLowerCase() } : {}),
  }
}

export function parseAccelerationEntitlementSource(value: unknown): 'local-device' | undefined {
  if (value === undefined || value === 'local-device') return value
  throw new Error('本机加速时长来源无效。')
}

/** No private configuration, environment switch or node file enables this in a release. */
export async function readAccelerationDevelopmentConfig(options: {
  isPackaged: boolean
  platform: string
  dataDirectory: string
}): Promise<AccelerationDevelopmentConfig | null> {
  if (options.isPackaged || !['win32', 'darwin'].includes(options.platform)) return null
  try {
    if (!path.isAbsolute(options.dataDirectory) || options.dataDirectory.length > 4096 || /[\x00-\x1f]/.test(options.dataDirectory)) throw new Error('invalid directory')
    const source = await readSafeUtf8File(path.join(options.dataDirectory, 'acceleration-development.json'), '本机加速配置', 16 * 1024)
    if (!source) return null
    return parseAccelerationDevelopmentConfig(JSON.parse(source) as unknown)
  } catch { throw new Error('本机加速配置无效。') }
}

/** Whoever reads the log should not have to open the source to learn what a
 *  stage name means. Exhaustive by construction: adding a stage without a
 *  sentence here is a compile error, and the accepted set below is derived
 *  from these keys so the two cannot drift apart. */
export const accelerationStartFailureDescriptions: Record<AccelerationStartFailureStage, string> = {
  'core-architecture': '加速内核与本机架构不一致',
  'core-integrity': '加速内核完整性校验未通过',
  'core-launch': '加速内核没有按时启动或控制接口不可用',
  'core-blocked': '系统拒绝运行加速内核（多半是安全软件拦截）',
  'core-exited': '加速内核启动后很快退出',
  'core-port': '加速内核本地端口分配失败',
  'core-storage': '加速运行目录或内核文件未通过本地安全检查',
  'line-unavailable': '没有可用的加速线路',
  'line-unreachable': '所选加速线路连不通',
  'runtime-invalid': '加速内核已启动但状态不可用',
  'ledger-write': '本机免费时长账本写入失败',
  'proxy-authorization': '系统代理授权未完成',
  'proxy-helper': '系统代理组件不可用',
  'proxy-enable': '系统代理设置失败',
  unknown: '未归类的失败',
}
/**
 * 系统代理还指着已经不在的本机端口时，整台电脑都上不了网，而开机那一次恢复
 * （或崩溃后那一次重拉）只要赶上临时目录建不出来、进程被杀毒软件拦一下、
 * 初始化途中崩掉，就再没有第二次机会，直到用户重开软件（#550）。所以失败后
 * 按这几个间隔再试，总共约四分钟；有上限，免得一台一直起不来的电脑被反复拉
 * 起一整份 Electron。
 */
export const accelerationProxyRecoveryRetryDelaysMs: readonly number[] = [5_000, 15_000, 30_000, 60_000, 120_000]
/**
 * 上一个星芒退出时还没把网络设置改回去，这一个就起来了：退出只等两秒，「现在重开」随即拉起新进程，
 * Mac 上改回网络设置还要等他输电脑密码。那一个还握着恢复记录，这时拉起的辅助进程初始化只会报
 * 「另一实例」（proxy-owned），加速页上就是「请完全退出软件后重新打开」，可他刚重开过（2026-10-25
 * 客户 Mac）。所以先等它：每秒看一眼恢复记录，没了（它改回去了）就马上再拉；一直在，就在这几个点
 * 各再拉一次（它可能已经走了，只是把没改回的记录留了下来）。等满最后一个点还不行，照旧报错。
 */
export const accelerationPreviousOwnerRetryAtMs: readonly number[] = [5_000, 15_000, 30_000]
const previousOwnerPollMs = 1_000
const stopFailureStages: readonly string[] = ['proxy-restore', 'core-stop', 'ledger-write']

/** 只有用户当面点的这两个请求，才让新拉起的辅助进程在初始化时去问密码（见 recoveryQuiet）。 */
const askingOperations: readonly string[] = ['start', 'stop']

/** Same rule as the reason: non-enumerable, so it never rides along into a
 *  serialized error, and only a member of the closed set gets attached. */
function withProxyCause<T extends Error>(error: T, cause: unknown): T {
  if (isAccelerationProxyFailureCause(cause)) {
    Object.defineProperty(error, 'proxyCause', { value: cause, enumerable: false, configurable: true })
  }
  return error
}
const startFailureStages: readonly string[] = Object.keys(accelerationStartFailureDescriptions)

/** The worker owns the core and proxy lease. Parent IPC loss triggers its cleanup. */
export function createAccelerationDevelopmentHost(options: {
  config: AccelerationDevelopmentConfig
  dataDirectory: string
  packaged?: boolean
  entitlementSource?: 'local-device'
  /** cause：系统代理那一步没成的底层原因（封闭集合），只有 proxy-restore 才有。 */
  onDiagnostic?(stage: AccelerationStopFailureStage, cause?: AccelerationProxyFailureCause): void
  /**
   * 辅助进程初始化时那一次还原没去改系统代理：他在密码框上点了取消（declined），或者这一次不许
   * 弹框（deferred）。辅助进程照常起来，等他点开启或停止时再问。
   */
  onRecoveryWithheld?(cause: AccelerationProxyFailureCause): void
  onStartDiagnostic?(stage: AccelerationStartFailureStage): void
  onConflictDiagnostic?(kind: AccelerationConflictKind, ignored: boolean): void
  /** Both the closed reason and the error behind it. Unlike the worker-side
   *  callbacks above, this one fires in the main process, so it may carry the
   *  original error: the log redacts paths (I13) and nothing crosses a process
   *  boundary here. Without it a failed launch left no cause anywhere. */
  onHelperFailure?(reason: AccelerationFailureReason, error: unknown): void
  /** 加速中内核自己退出了，辅助进程已经先把网络设置改回去（结果看之后读到的状态）。 */
  onRuntimeExited?(): void
  /**
   * 辅助进程自己退出了（被杀毒软件、清理工具结束，或者崩了），不是本软件让它
   * 走的。系统代理可能还指着它的端口，所以这里已经自动重拉过一次，只为让新的
   * 那个在初始化时把网络设置改回去；`recovered` 就是这一次有没有成功。
   */
  onHelperExited?(recovered: boolean): void
  /**
   * 开机恢复或崩溃后重拉那一次没把网络设置改回去，之后按退避自动再试的每一次
   * 结果。`attempt` 从 1 数起；最多试 accelerationProxyRecoveryRetryDelaysMs 那么多次。
   */
  onProxyRecoveryRetry?(attempt: number, recovered: boolean): void
  /**
   * 等上一个星芒交出网络设置的结果（见 accelerationPreviousOwnerRetryAtMs）：`recovered` = 等到了、
   * 新的辅助进程已经起来；`waitedMs` 是等了多久。
   */
  onPreviousOwnerWait?(recovered: boolean, waitedMs: number): void
  /**
   * 辅助进程是一整个 Electron（约 100MB），登录后读一次加速状态就会拉起来。
   * 给了这个值，它在这么久没有新请求、且确认没在加速也没在给下载走线路时
   * 自己退掉，下次用到再拉。缺省不退（旧行为）。
   */
  idleExitMs?: number
}): AccelerationDevelopmentHost {
  const config = parseAccelerationDevelopmentConfig(options.config)
  const entitlementSource = parseAccelerationEntitlementSource(options.entitlementSource)
    ?? (options.packaged ? 'local-device' : undefined)
  if (options.packaged && !config.profileSha256) throw new Error('发布加速节点缺少完整性校验。')
  if (!path.isAbsolute(options.dataDirectory) || options.dataDirectory.length > 4096 || /[\x00-\x1f]/.test(options.dataDirectory)) {
    throw new Error('本机加速数据目录无效。')
  }
  let child: ChildProcess | null = null
  let ready: Promise<void> | null = null
  // 闲置退出的那一个还在收尾（macOS 上它的系统代理组件要先放掉锁），新的
  // 得等它真走了再拉，否则两个抢同一把锁，新的初始化会报「另一实例」。
  let retiring: Promise<void> | null = null
  let activity = 0
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  let disposal: Promise<void> | null = null
  let nextId = 0
  // 只有收到过「连接」请求的辅助进程才可能改过系统代理；它不是本软件让它走
  // 的却退出了，才需要替它还原。重拉出来的那个没连过加速，它再退出也不会被
  // 接着重拉，所以这里不会变成死循环。
  const leaseWorkers = new WeakSet<ChildProcess>()
  const releasedWorkers = new WeakSet<ChildProcess>()
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  let recoveryRetrying = false
  // 这次运行里还原已经没成过（被拒、不许问、或问了也没改成）：之后后台拉起的辅助进程初始化时
  // 都不弹框，只有他点「开启加速」「停止加速」拉起的那一个才问。以前每拉一个就问一次，客户 Mac
  // 隔几秒弹一次（2026-10-18）。哪一次初始化完整成功就清掉。
  let recoveryQuiet = false
  // 初始化照常完成、但那一次还原没去改的辅助进程：它的初始化成功不算「完整成功」。
  const withheldWorkers = new WeakSet<ChildProcess>()
  let recoveryRetryWait: { timer: ReturnType<typeof setTimeout>; resolve(): void } | null = null
  // 拉起辅助进程、上一个星芒还占着网络设置时就等它的那一整段：这期间来的请求都跟着它，不另拉。
  let launching: Promise<void> | null = null
  let previousOwnerPoll: { timer: ReturnType<typeof setTimeout>; resolve(): void } | null = null
  let waitingForPreviousOwner = false

  function failPending() {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(withAccelerationReason(new Error('本机加速进程已断开，请重新打开软件。'), 'helper-launch'))
    }
    pending.clear()
  }

  function disconnectWorker(worker: ChildProcess) {
    // Once asked to leave, the worker restores the proxy itself before exiting.
    releasedWorkers.add(worker)
    try { if (worker.connected) worker.disconnect() } catch { /* The worker may already be closing its IPC channel. */ }
    if (child === worker) failPending()
  }

  function rpc(operation: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    if (!child?.connected) return Promise.reject(withAccelerationReason(new Error('本机加速进程未就绪。'), 'helper-launch'))
    const id = ++nextId
    const worker = child
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        // Disconnect makes the worker unwind and restore its proxy lease. Do
        // not kill it while it may be restoring the user's previous settings.
        reject(withAccelerationReason(new Error('本机加速操作超时，正在恢复网络。'), 'helper-timeout'))
        disconnectWorker(worker)
      }, 90_000)
      timer.unref?.()
      pending.set(id, { resolve, reject, timer })
      const sendFailed = () => {
        const request = pending.get(id)
        if (!request) return
        clearTimeout(request.timer)
        pending.delete(id)
        request.reject(withAccelerationReason(new Error('本机加速进程通信失败。'), 'helper-launch'))
        disconnectWorker(worker)
      }
      try { worker.send({ id, operation, ...payload }, (error) => { if (error) sendFailed() }) }
      catch { sendFailed() }
    })
  }

  function clearIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
  }

  function scheduleIdleExit() {
    clearIdleTimer()
    const idleExitMs = options.idleExitMs
    if (disposed || !child || !idleExitMs || idleExitMs <= 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      void retireIfIdle()
    }, idleExitMs)
    idleTimer.unref?.()
  }

  async function retireIfIdle() {
    const worker = child
    if (disposed || !worker) return
    const seen = activity
    let idle = false
    // 只有辅助进程自己说得清有没有会话、下载线路或还没还原完的网络设置；
    // 问不到（超时、断开）就当它还在忙，留着。
    if (worker.connected && ready && pending.size === 0) {
      try {
        await ready
        idle = await rpc('idle') === true
      } catch { idle = false }
    }
    if (disposed || child !== worker) return
    if (!idle || activity !== seen || pending.size > 0) {
      scheduleIdleExit()
      return
    }
    const exited = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10_000)
      timer.unref?.()
      function done() { clearTimeout(timer); resolve() }
      worker.once('exit', done)
      worker.once('close', done)
    })
    retiring = exited
    void exited.then(() => { if (retiring === exited) retiring = null })
    // 和退出软件一样只断开 IPC：它自己停内核、还原代理再退，不会被当成崩溃重拉。
    disconnectWorker(worker)
    child = null
    ready = null
  }

  function ensureReady(): Promise<void> {
    if (disposed) return Promise.reject(withAccelerationReason(new Error('本机加速服务已关闭。'), 'helper-launch'))
    activity += 1
    if (launching) return launching
    if (ready) {
      scheduleIdleExit()
      return ready
    }
    if (retiring) {
      const waiting = retiring
      const relaunch = waiting.then(() => {
        if (ready === relaunch) ready = null
        return ensureReady()
      })
      ready = relaunch
      return relaunch
    }
    return launchAfterPreviousOwner()
  }

  function launchAfterPreviousOwner(): Promise<void> {
    const current = launch().catch((error: unknown) => {
      if (disposed || accelerationFailureReason(error) !== 'proxy-owned') throw error
      return waitForPreviousOwner(error)
    })
    launching = current
    void current.finally(() => { if (launching === current) launching = null }).catch(() => undefined)
    return current
  }

  function pollPreviousOwner(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        previousOwnerPoll = null
        resolve()
      }, previousOwnerPollMs)
      timer.unref?.()
      previousOwnerPoll = { timer, resolve }
    })
  }

  /** 见 accelerationPreviousOwnerRetryAtMs。只在初始化报 proxy-owned 之后进来。 */
  async function waitForPreviousOwner(failure: unknown): Promise<void> {
    waitingForPreviousOwner = true
    try {
      await waitForPreviousOwnerRelease(failure)
    } finally {
      waitingForPreviousOwner = false
    }
  }

  async function waitForPreviousOwnerRelease(failure: unknown): Promise<void> {
    const retryAt = accelerationPreviousOwnerRetryAtMs
    let last = failure
    let waitedMs = 0
    let checkpoint = 0
    // 记录从「在」变成「没了」才马上再拉：没了还报占用的，等下一个点，免得每秒拉起一整份 Electron。
    let recordsSeen = true
    function report(recovered: boolean) {
      try { options.onPreviousOwnerWait?.(recovered, waitedMs) } catch { /* Reporting must not change recovery. */ }
    }
    while (waitedMs < retryAt[retryAt.length - 1]) {
      await pollPreviousOwner()
      waitedMs += previousOwnerPollMs
      if (disposed) break
      // 刚才失败的那个辅助进程还在退场，它退之前也在试着改回：两个不能同时去抢同一份记录。
      if (child || ready) continue
      const due = checkpoint < retryAt.length && waitedMs >= retryAt[checkpoint]
      const records = await hasProxyRecoveryRecords()
      if (disposed) break
      const released = recordsSeen && !records
      if (records) recordsSeen = true
      if (!due && !released) continue
      try {
        await launch()
        report(true)
        return
      } catch (error) {
        last = error
        if (accelerationFailureReason(error) !== 'proxy-owned') throw error
        recordsSeen = false
        while (checkpoint < retryAt.length && retryAt[checkpoint] <= waitedMs) checkpoint += 1
      }
    }
    if (!disposed) report(false)
    throw last
  }

  function launch(): Promise<void> {
    const workerOptions: ForkOptions & { windowsHide: boolean } = {
      execPath: process.execPath,
      execArgv: [],
      // Windows puts ordinary children in the parent's kill-on-close Job. A
      // detached worker survives a parent crash long enough to receive IPC
      // disconnect, restore the proxy and stop its own core before exiting.
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...trustedCommandEnvironment(), ELECTRON_RUN_AS_NODE: '1' },
    }
    let profile: ReturnType<typeof createAccelerationElectronProfile> | undefined
    // 这两步以前共用一个 catch，于是「临时工作目录建不出来」和「进程拉不起来」
    // 在日志里长得一模一样：只有「本机加速进程启动失败。」，errno 和原文都没有。
    // 2026-09-22 一台客户机卡在这里，定位只能靠反编译压缩产物数字节。分开接住，
    // 归类就不用去猜 errno 到底是谁报的。
    function launchFailed(reason: AccelerationFailureReason, error: unknown): Promise<void> {
      profile?.cleanup()
      try { options.onHelperFailure?.(reason, error) } catch { /* Reporting must not change the launch result. */ }
      return Promise.reject(withAccelerationReason(new Error('本机加速进程启动失败。'), reason))
    }
    if (options.packaged) {
      let environment: NodeJS.ProcessEnv
      try {
        environment = trustedCommandEnvironment()
        for (const key of Object.keys(environment)) {
          if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete environment[key]
        }
        profile = createAccelerationElectronProfile()
      } catch (error) { return launchFailed('helper-temp', error) }
      try {
        // Run the integrity-protected application entry in a detached Electron
        // main process. Unlike a utility process, it survives parent IPC loss
        // long enough to restore the proxy without enabling the RunAsNode fuse.
        child = spawn(process.execPath, [accelerationWorkerArgument, profile.argument], {
          detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: environment,
        })
      } catch (error) { return launchFailed('helper-launch', error) }
    } else {
      try { child = fork(path.join(__dirname, 'acceleration-development-worker.js'), [], workerOptions) }
      catch (error) { return launchFailed('helper-launch', error) }
    }
    const worker = child
    child.on('message', (message: unknown) => {
      if (!message || typeof message !== 'object' || Array.isArray(message)) return
      const response = message as Record<string, unknown>
      if (response.type === 'acceleration-diagnostic') {
        if (child !== worker || Object.keys(response).some((key) => !['type', 'event', 'stage', 'ignored', 'cause'].includes(key))) return
        // The worker is the one process allowed to see the underlying error.
        // Only a member of the stage set it is allowed to report crosses here,
        // so a compromised or confused worker cannot turn this into a channel
        // for arbitrary text reaching the log.
        if (response.event === 'stop.failed' && stopFailureStages.includes(response.stage as string)
          && (response.cause === undefined || isAccelerationProxyFailureCause(response.cause))) {
          try {
            if (response.cause === undefined) options.onDiagnostic?.(response.stage as AccelerationStopFailureStage)
            else options.onDiagnostic?.(response.stage as AccelerationStopFailureStage, response.cause)
          } catch { /* Diagnostics must not interrupt recovery. */ }
          return
        }
        if (response.event === 'recover.withheld' && isAccelerationProxyFailureCause(response.stage) && response.cause === undefined) {
          recoveryQuiet = true
          withheldWorkers.add(worker)
          try { options.onRecoveryWithheld?.(response.stage) } catch { /* Diagnostics must not interrupt recovery. */ }
          return
        }
        if (response.event === 'start.failed' && startFailureStages.includes(response.stage as string)) {
          try { options.onStartDiagnostic?.(response.stage as AccelerationStartFailureStage) } catch { /* Diagnostics must not interrupt recovery. */ }
          return
        }
        if (response.event === 'start.conflict' && isAccelerationConflictKind(response.stage) && typeof response.ignored === 'boolean') {
          try { options.onConflictDiagnostic?.(response.stage, response.ignored) } catch { /* Diagnostics must not interrupt recovery. */ }
          return
        }
        if (response.event === 'runtime.exited' && response.stage === undefined && response.ignored === undefined) {
          try { options.onRuntimeExited?.() } catch { /* Diagnostics must not interrupt recovery. */ }
        }
        return
      }
      if (child !== worker) return
      if (typeof response.id !== 'number') return
      const request = pending.get(response.id)
      if (!request) return
      clearTimeout(request.timer)
      pending.delete(response.id)
      if (response.ok === true) request.resolve(response.value)
      else {
        // The worker never sends error text (it can carry a private path or
        // proxy detail, I13). It sends one member of the closed reason set, so
        // a confused worker cannot turn this into a channel for free text.
        const reason = isAccelerationFailureReason(response.reason) ? response.reason : 'unknown'
        request.reject(withProxyCause(withAccelerationReason(new Error('本机加速操作未完成，请重新检查线路。'), reason), response.cause))
      }
    })
    child.on('error', () => disconnectWorker(worker))
    const exited = () => {
      profile?.cleanup()
      if (child !== worker) return
      failPending()
      child = null
      ready = null
      if (disposed || releasedWorkers.has(worker) || !leaseWorkers.has(worker)) return
      recoverAfterCrash()
    }
    child.on('exit', exited)
    child.on('close', exited)
    child.on('disconnect', () => { if (child === worker) failPending() })
    ready = rpc('init', {
      config, dataDirectory: options.dataDirectory, ...(entitlementSource ? { entitlementSource } : {}),
      ...(recoveryQuiet ? { quietRecovery: true } : {}),
    }).then(() => { if (!withheldWorkers.has(worker)) recoveryQuiet = false }, (error: unknown) => {
      // Initialization can fail after acquiring or recovering a proxy lease.
      // Parent IPC loss tells the worker to retry its own cleanup before exit.
      disconnectWorker(worker)
      const reason = accelerationFailureReason(error) ?? 'unknown'
      if (reason === 'proxy-restore' || reason === 'proxy-declined') recoveryQuiet = true
      try { options.onHelperFailure?.(reason, error) } catch { /* Reporting must not change the launch result. */ }
      throw withProxyCause(withAccelerationReason(new Error('本机加速进程初始化未完成。'), reason), accelerationProxyFailureCause(error))
    })
    scheduleIdleExit()
    return ready
  }

  /**
   * 辅助进程被硬杀时来不及还原系统代理，内核也跟着没了：浏览器、微信这些
   * 走系统代理的程序会全部连不上，直到下次打开软件。这里当场补上开机时的
   * 那一步——拉起一个新的辅助进程，它初始化时就会按记录把网络设置改回去。
   * 只重拉，不重连加速。
   */
  function recoverAfterCrash() {
    void ensureReady().then(() => true, () => false).then((recovered) => {
      if (disposed) return
      try { options.onHelperExited?.(recovered) } catch { /* Reporting must not change recovery. */ }
      if (!recovered) void retryProxyRecovery()
    })
  }

  function waitForRecoveryRetry(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        recoveryRetryWait = null
        resolve()
      }, delayMs)
      timer.unref?.()
      recoveryRetryWait = { timer, resolve }
    })
  }

  // 每一次都先确认恢复记录还在：失败的辅助进程被要求退出时自己会再还原一次，
  // 那一次成功了记录就没了，不必再拉。ensureReady 会等上一个失败的辅助进程
  // 真正退出后才拉新的（在那之前它返回的仍是那次失败），所以不会有两个进程
  // 同时去抢同一份记录；中途别的请求已经拉起了健康的辅助进程，这里直接复用。
  async function retryProxyRecovery() {
    if (recoveryRetrying) return
    recoveryRetrying = true
    try {
      for (const [index, delayMs] of accelerationProxyRecoveryRetryDelaysMs.entries()) {
        await waitForRecoveryRetry(delayMs)
        if (disposed || !await hasProxyRecoveryRecords()) return
        const recovered = await ensureReady().then(() => true, () => false)
        if (disposed) return
        try { options.onProxyRecoveryRetry?.(index + 1, recovered) } catch { /* Reporting must not change recovery. */ }
        if (recovered) return
      }
    } finally { recoveryRetrying = false }
  }

  function hasProxyRecoveryRecords(): Promise<boolean> {
    return hasAccelerationProxyRecoveryRecords(options.dataDirectory)
  }

  async function request(operation: string, scope: string, mode?: string, lineId?: string, ignoreConflicts?: boolean): Promise<AccelerationState> {
    if (askingOperations.includes(operation)) recoveryQuiet = false
    await ensureReady()
    if ((operation === 'start' || operation === 'start-automatic') && child) leaseWorkers.add(child)
    // The service above this adapter validates and projects every returned field.
    return await rpc(operation, {
      scope, ...(mode ? { mode } : {}), ...(lineId ? { lineId } : {}), ...(ignoreConflicts ? { ignoreConflicts: true } : {}),
    }) as AccelerationState
  }

  return {
    // A crash while acceleration was on leaves the system proxy pointing at a
    // dead local port: the whole machine is offline until the worker replays
    // its journal. Recovery therefore cannot wait for an account-scoped call,
    // because signing in is exactly what the dead proxy prevents.
    async recover() {
      if (!await hasProxyRecoveryRecords()) return
      try { await ensureReady() } catch (error) {
        // 第一次的失败照常交给调用方记日志，重试在后台接着走。
        if (!disposed) void retryProxyRecovery()
        throw error
      }
    },
    getAccelerationState: (scope) => request('get', scope),
    startAcceleration: (scope, mode, lineId, ignoreConflicts) => request('start', scope, mode, lineId, ignoreConflicts),
    startAutomaticAcceleration: (scope, mode, lineId) => request('start-automatic', scope, mode, lineId),
    stopAcceleration: (scope) => request('stop', scope),
    redeemAccelerationCode: async (scope, code) => {
      await ensureReady()
      return await rpc('redeem-code', { scope, code }) as Awaited<ReturnType<NonNullable<AccelerationApi['redeemAccelerationCode']>>>
    },
    listAccelerationLines: async (scope) => {
      await ensureReady()
      return await rpc('list-lines', { scope }) as Awaited<ReturnType<NonNullable<AccelerationApi['listAccelerationLines']>>>
    },
    pingAccelerationLine: async (scope, lineId) => {
      await ensureReady()
      return await rpc('ping-line', { scope, lineId }) as Awaited<ReturnType<NonNullable<AccelerationApi['pingAccelerationLine']>>>
    },
    startDownloadRoute: async (scope) => {
      await ensureReady()
      return await rpc('download-start', { scope }) as AccelerationDownloadRouteResult
    },
    stopDownloadRoute: async (scope) => {
      await ensureReady()
      await rpc('download-stop', { scope })
    },
    suspend: async () => {
      if (disposed || !child?.connected || !ready) return
      await ready
      await rpc('suspend')
    },
    resume: async () => {
      if (disposed || !child?.connected || !ready) return
      await ready
      await rpc('resume')
    },
    awaitingPreviousOwner: () => waitingForPreviousOwner,
    dispose() {
      if (disposal) return disposal
      disposed = true
      clearIdleTimer()
      if (recoveryRetryWait) {
        clearTimeout(recoveryRetryWait.timer)
        recoveryRetryWait.resolve()
        recoveryRetryWait = null
      }
      if (previousOwnerPoll) {
        clearTimeout(previousOwnerPoll.timer)
        previousOwnerPoll.resolve()
        previousOwnerPoll = null
      }
      disposal = (async () => {
        if (!child) return
        const worker = child
        try {
          if (ready) {
            let readyTimer: ReturnType<typeof setTimeout> | undefined
            const readyOutcome = await Promise.race([
              ready.then(
                () => ({ state: 'ready' as const }),
                (error: unknown) => ({ state: 'rejected' as const, error }),
              ),
              new Promise<{ state: 'timeout' }>((resolve) => {
                readyTimer = setTimeout(() => resolve({ state: 'timeout' }), 1_500)
                readyTimer.unref?.()
              }),
            ])
            if (readyTimer) clearTimeout(readyTimer)
            if (readyOutcome.state === 'rejected') throw readyOutcome.error
            if (readyOutcome.state === 'ready' && worker.connected) {
              await rpc('dispose')
            }
          }
        } finally { disconnectWorker(worker) }
      })()
      void disposal.catch(() => { disposal = null })
      return disposal
    },
  }
}
