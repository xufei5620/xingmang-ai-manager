import fs from 'node:fs'
import path from 'node:path'

// 与 xingmang/core/workbench-contract.ts 保持同构与版本一致（受 tsconfig.electron.json rootDir=electron 约束，
// 不能跨 rootDir 值导入 xingmang/；一致性由 scripts/verify-main-ownership.test.cjs 守卫）。
export const ORCA_WORKBENCH_CONTRACT_VERSION = 1 as const

export type OrcaAdapterSiteId = 'xm' | 'api'

export interface OrcaAdapterLease {
  readonly siteId: OrcaAdapterSiteId
  readonly userId: number
  readonly sessionRevision: number
}

export const orcaRemoteFeatureIds = [
  'orca-workbench',
  'canvas-runtime',
  'computer-use',
  'speech-local',
  'remote-control',
] as const

export type OrcaRemoteFeatureId = (typeof orcaRemoteFeatureIds)[number]

export interface OrcaWorkbenchMountContext {
  readonly contractVersion: typeof ORCA_WORKBENCH_CONTRACT_VERSION
  readonly lease: OrcaAdapterLease
  readonly appVersion: string
  readonly userDataPath: string
  readonly isFeatureEnabled: (featureId: OrcaRemoteFeatureId) => boolean
}

export interface OrcaWorkbenchPingSnapshot {
  readonly ok: boolean
  readonly pid: number | null
  readonly uptimeMs: number
  readonly latencyMs: number
  readonly decloudActive: boolean
  readonly blockedCloudAttempts: number | null
  readonly dbOpen: boolean | null
}

export interface OrcaWorkbenchDiagnosticsSnapshot {
  readonly helperId: string
  readonly pid: number | null
  readonly alive: boolean
  readonly startedAt: number
  readonly decloudActive: boolean
  readonly blockedCloudAttempts?: number | null
  readonly shutdownAckReceived?: boolean
  readonly shutdownAckConflict?: boolean
  readonly finalBlockedCloudAttempts?: number | null
  readonly finalDecloudActive?: boolean | null
  readonly lease: OrcaAdapterLease
  readonly tenantStorageRelativePath: string
}

export interface OrcaDisposedHelperEvidence {
  readonly verified: boolean
  readonly shutdownAckReceived: boolean
  readonly blockedCloudAttempts: number | null
  readonly decloudActive: boolean | null
  readonly reason: string | null
}

export interface OrcaWorkbenchExitDetail {
  readonly code: number | null
  readonly pid: number | null
}

export interface OrcaWorkbenchHandle {
  readonly contractVersion: typeof ORCA_WORKBENCH_CONTRACT_VERSION
  readonly lease: OrcaAdapterLease
  dispose: () => Promise<void> | void
  ping?: () => Promise<OrcaWorkbenchPingSnapshot>
  getDiagnostics?: () => OrcaWorkbenchDiagnosticsSnapshot
  onExit?: (listener: (detail: OrcaWorkbenchExitDetail) => void) => () => void
}

export interface OrcaWorkbenchBundleExports {
  mount: (context: OrcaWorkbenchMountContext) => Promise<OrcaWorkbenchHandle> | OrcaWorkbenchHandle
  cleanupLingeringHelpers?: () => Promise<void> | void
}

export type OrcaWorkbenchMountOutcome =
  | { status: 'ok'; handle: OrcaWorkbenchHandle; bundlePath: string; reused: boolean }
  | { status: 'missing-bundle'; bundlePath: string; reason: string }
  | { status: 'failed'; bundlePath: string; reason: string }

export interface OrcaWorkbenchAdapterOptions {
  readonly appRoot: string
  readonly exists?: (targetPath: string) => boolean
  readonly loadBundle?: (bundlePath: string) => OrcaWorkbenchBundleExports
  readonly onRollback?: (lease: OrcaAdapterLease, reason: string) => Promise<void> | void
  readonly onUnexpectedExit?: (lease: OrcaAdapterLease, detail: OrcaWorkbenchExitDetail) => void
}

const ORCA_BUNDLE_RELATIVE_SEGMENTS = ['dist-orca', 'main', 'xm-workbench.js'] as const

type PendingTail =
  | { kind: 'mount', lease: OrcaAdapterLease, promise: Promise<OrcaWorkbenchMountOutcome> }
  | { kind: 'dispose', promise: Promise<void> }

function sameLease(a: OrcaAdapterLease, b: OrcaAdapterLease): boolean {
  return a.siteId === b.siteId && a.userId === b.userId && a.sessionRevision === b.sessionRevision
}

function cloneLease(lease: OrcaAdapterLease): OrcaAdapterLease {
  return {
    siteId: lease.siteId,
    userId: lease.userId,
    sessionRevision: lease.sessionRevision,
  }
}

function isLeaseShape(value: unknown): value is OrcaAdapterLease {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    (record.siteId === 'xm' || record.siteId === 'api') &&
    typeof record.userId === 'number' &&
    Number.isFinite(record.userId) &&
    typeof record.sessionRevision === 'number' &&
    Number.isFinite(record.sessionRevision)
  )
}

function formatLease(value: unknown): string {
  if (!isLeaseShape(value)) return 'invalid'
  return `${value.siteId}:${value.userId}#${value.sessionRevision}`
}

function defaultLoadBundle(bundlePath: string): OrcaWorkbenchBundleExports {
  // 动态加载已构建的独立 CJS 工作台子包；禁止回落或直接导入 vendor/orca/src/main/index.ts。
  return require(bundlePath) as OrcaWorkbenchBundleExports
}

/**
 * 解析并锁定包内唯一允许的工作台子包入口路径（禁止外部路径与上游 index.ts 回退）。
 */
export function resolveOrcaWorkbenchBundlePath(appRoot: string): string {
  const normalizedRoot = path.resolve(appRoot)
  const expectedDir = path.resolve(normalizedRoot, 'dist-orca', 'main')
  const candidate = path.resolve(normalizedRoot, ...ORCA_BUNDLE_RELATIVE_SEGMENTS)
  if (path.dirname(candidate) !== expectedDir || path.basename(candidate) !== 'xm-workbench.js') {
    throw new Error('非法的 Orca 工作台子包路径')
  }
  return candidate
}

/**
 * 星芒宿主与 Orca 工作台 CJS 子包之间的唯一装配边界（M0-01 §3.2）：
 * - 通过串行队列严格串行化租约切换与销毁，连续相同租约的尾部请求自动合并只初始化一次；
 * - 子包缺失绝不回退到上游桌面启动器；
 * - 发布句柄前核对 contractVersion 与返回租约三元组，失配立即销毁句柄并回滚；
 * - 切号（租约变更）先逆序销毁旧实例再挂载；
 * - dispose 与挂载队列串行且多次调用幂等安全。
 */
export function createOrcaWorkbenchAdapter(options: OrcaWorkbenchAdapterOptions) {
  const bundlePath = resolveOrcaWorkbenchBundlePath(options.appRoot)
  const exists = options.exists ?? ((targetPath: string) => fs.existsSync(targetPath))
  const loadBundle = options.loadBundle ?? defaultLoadBundle

  let activeHandle: OrcaWorkbenchHandle | null = null
  let activeLease: OrcaAdapterLease | null = null
  let activeHandleExited = false
  let activeHandleToken = 0
  let detachActiveExitListener: (() => void) | null = null
  let pendingCleanupHandle: OrcaWorkbenchHandle | null = null
  let lastLoadedBundle: OrcaWorkbenchBundleExports | null = null
  const pendingLingeringCleanups = new Set<() => Promise<void>>()
  let lastDisposedBlockedAttempts: number | null = null
  let lastDisposedEvidence: OrcaDisposedHelperEvidence | null = null
  let queue: Promise<void> = Promise.resolve()
  let pendingTail: PendingTail | null = null

  function isHandleAlive(target: OrcaWorkbenchHandle | null): boolean {
    if (!target) return false
    if (target === activeHandle && activeHandleExited) return false
    const diag = target.getDiagnostics?.()
    if (diag && diag.alive !== true) return false
    return true
  }

  async function disposeHandleWithRetention(target: OrcaWorkbenchHandle): Promise<void> {
    if (target === activeHandle && detachActiveExitListener) {
      detachActiveExitListener()
      detachActiveExitListener = null
    }
    pendingCleanupHandle = target
    lastDisposedEvidence = null
    lastDisposedBlockedAttempts = null
    await Promise.resolve().then(() => target.dispose())
    const diagAfter = target.getDiagnostics?.()
    const priorBlocked = typeof diagAfter?.blockedCloudAttempts === 'number'
      && Number.isInteger(diagAfter.blockedCloudAttempts)
      && diagAfter.blockedCloudAttempts >= 0
      ? diagAfter.blockedCloudAttempts
      : null
    const finalBlocked = typeof diagAfter?.finalBlockedCloudAttempts === 'number'
      && Number.isInteger(diagAfter.finalBlockedCloudAttempts)
      && diagAfter.finalBlockedCloudAttempts >= 0
      ? diagAfter.finalBlockedCloudAttempts
      : null
    const hasCountRegression = priorBlocked !== null && finalBlocked !== null && finalBlocked < priorBlocked
    const hasConflict = diagAfter?.shutdownAckConflict === true || hasCountRegression

    if (
      !hasConflict &&
      diagAfter?.shutdownAckReceived === true &&
      finalBlocked !== null &&
      diagAfter.finalDecloudActive === true
    ) {
      lastDisposedEvidence = {
        verified: true,
        shutdownAckReceived: true,
        blockedCloudAttempts: finalBlocked,
        decloudActive: true,
        reason: null,
      }
      lastDisposedBlockedAttempts = finalBlocked
    } else if (hasConflict) {
      const retainedBlocked = priorBlocked === null && finalBlocked === null
        ? null
        : Math.max(priorBlocked ?? 0, finalBlocked ?? 0)
      lastDisposedEvidence = {
        verified: false,
        shutdownAckReceived: false,
        blockedCloudAttempts: retainedBlocked,
        decloudActive: typeof diagAfter?.finalDecloudActive === 'boolean'
          ? diagAfter.finalDecloudActive
          : null,
        reason: '助手关停回执存在冲突计数，最终出网证据未验证',
      }
      lastDisposedBlockedAttempts = null
    } else {
      lastDisposedEvidence = {
        verified: false,
        shutdownAckReceived: Boolean(diagAfter?.shutdownAckReceived),
        blockedCloudAttempts: finalBlocked,
        decloudActive: typeof diagAfter?.finalDecloudActive === 'boolean'
          ? diagAfter.finalDecloudActive
          : null,
        reason: diagAfter?.shutdownAckReceived
          ? '助手关停回执缺少有效断云或计数证据'
          : '助手退出前未收到关停回执（shutdown-ack），最终出网计数未验证',
      }
      lastDisposedBlockedAttempts = null
    }
    if (pendingCleanupHandle === target) {
      pendingCleanupHandle = null
    }
  }

  async function disposeRejectedHandle(target: OrcaWorkbenchHandle, mismatchReason: string): Promise<never> {
    try {
      await disposeHandleWithRetention(target)
    } catch (cleanupError) {
      const cleanupReason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      throw new Error(`${mismatchReason}（回收失败：${cleanupReason}）`)
    }
    throw new Error(mismatchReason)
  }

  async function disposeActive(): Promise<void> {
    const target = pendingCleanupHandle ?? activeHandle
    if (detachActiveExitListener) {
      detachActiveExitListener()
      detachActiveExitListener = null
    }
    activeHandle = null
    activeLease = null
    activeHandleExited = false
    activeHandleToken += 1

    let firstError: unknown = null
    const captureError = (error: unknown): void => {
      if (firstError === null) firstError = error
    }

    if (target) {
      try {
        await disposeHandleWithRetention(target)
      } catch (error) {
        captureError(error)
      }
    }

    for (const cleanup of [...pendingLingeringCleanups]) {
      try {
        await cleanup()
        pendingLingeringCleanups.delete(cleanup)
      } catch (error) {
        captureError(error)
      }
    }

    if (firstError === null && typeof lastLoadedBundle?.cleanupLingeringHelpers === 'function') {
      try {
        await Promise.resolve().then(() => lastLoadedBundle!.cleanupLingeringHelpers!())
      } catch (error) {
        captureError(error)
      }
    }

    if (firstError !== null) {
      throw firstError
    }
  }

  async function executeMount(
    requestedLease: OrcaAdapterLease,
    contextInput: Omit<OrcaWorkbenchMountContext, 'contractVersion' | 'lease'>,
  ): Promise<OrcaWorkbenchMountOutcome> {
    try {
      if (pendingCleanupHandle || pendingLingeringCleanups.size > 0) {
        await disposeActive()
      }

      if (activeHandle && activeLease && sameLease(activeLease, requestedLease) && isHandleAlive(activeHandle)) {
        return { status: 'ok', handle: activeHandle, bundlePath, reused: true }
      }

      if (activeHandle) {
        await disposeActive()
      }

      if (!exists(bundlePath)) {
        return {
          status: 'missing-bundle',
          bundlePath,
          reason: '未找到 dist-orca/main/xm-workbench.js，工作台子包尚未构建（安全停留在宿主可恢复界面）',
        }
      }

      const mountContext: OrcaWorkbenchMountContext = {
        contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
        lease: cloneLease(requestedLease),
        appVersion: contextInput.appVersion,
        userDataPath: contextInput.userDataPath,
        isFeatureEnabled: contextInput.isFeatureEnabled,
      }

      const mod = loadBundle(bundlePath)
      if (!mod || typeof mod.mount !== 'function') {
        throw new Error('工作台子包未导出合法的 mount(context) 入口')
      }
      lastLoadedBundle = mod
      const handle = await mod.mount(mountContext)
      if (!handle || typeof handle.dispose !== 'function') {
        throw new Error('工作台子包 mount 返回的句柄缺少 dispose() 方法')
      }
      if (handle.contractVersion !== ORCA_WORKBENCH_CONTRACT_VERSION) {
        await disposeRejectedHandle(
          handle,
          `工作台子包契约版本不匹配：期望 ${ORCA_WORKBENCH_CONTRACT_VERSION}，实际 ${String(handle.contractVersion)}`,
        )
      }
      if (!isLeaseShape(handle.lease) || !sameLease(handle.lease, requestedLease)) {
        await disposeRejectedHandle(
          handle,
          `工作台子包返回的租约与请求不一致：期望 ${formatLease(requestedLease)}，实际 ${formatLease(handle.lease)}`,
        )
      }
      const diag = handle.getDiagnostics?.()
      if (diag) {
        if (diag.alive !== true) {
          await disposeRejectedHandle(handle, '工作台子包挂载后诊断显示助手未处于存活状态')
        }
        if (diag.decloudActive !== true) {
          await disposeRejectedHandle(handle, '工作台子包断云守卫未处于激活状态')
        }
        if (!isLeaseShape(diag.lease) || !sameLease(diag.lease, requestedLease)) {
          await disposeRejectedHandle(handle, '工作台子包诊断租约与请求不一致')
        }
      }

      activeHandle = handle
      activeLease = cloneLease(requestedLease)
      activeHandleExited = false
      activeHandleToken += 1
      detachActiveExitListener = typeof handle.onExit === 'function'
        ? handle.onExit((detail) => {
            if (activeHandle !== handle || pendingCleanupHandle === handle) return
            const exitedLease = activeLease ? cloneLease(activeLease) : cloneLease(requestedLease)
            activeHandleExited = true
            activeHandleToken += 1
            if (detachActiveExitListener) {
              detachActiveExitListener()
              detachActiveExitListener = null
            }
            activeHandle = null
            activeLease = null
            options.onUnexpectedExit?.(exitedLease, detail)
          })
        : null
      return { status: 'ok', handle, bundlePath, reused: false }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const lingeringFn =
        error && typeof error === 'object' ? Reflect.get(error, 'disposeLingeringHelper') : undefined
      if (typeof lingeringFn === 'function') {
        pendingLingeringCleanups.add(() =>
          Promise.resolve().then(() => (lingeringFn as () => Promise<void> | void)()),
        )
      }
      activeHandle = null
      activeLease = null
      activeHandleExited = false
      activeHandleToken += 1
      await Promise.resolve()
        .then(() => options.onRollback?.(cloneLease(requestedLease), reason))
        .catch(() => undefined)
      return { status: 'failed', bundlePath, reason }
    }
  }

  function mount(
    lease: OrcaAdapterLease,
    contextInput: Omit<OrcaWorkbenchMountContext, 'contractVersion' | 'lease'>,
  ): Promise<OrcaWorkbenchMountOutcome> {
    const requestedLease = cloneLease(lease)
    if (pendingTail?.kind === 'mount' && sameLease(pendingTail.lease, requestedLease)) {
      return pendingTail.promise
    }

    let entry: PendingTail | null = null
    const promise = queue.then(async () => {
      try {
        return await executeMount(requestedLease, contextInput)
      } finally {
        if (pendingTail === entry) pendingTail = null
      }
    })
    entry = { kind: 'mount', lease: requestedLease, promise }
    pendingTail = entry
    queue = promise.then(() => undefined, () => undefined)
    return promise
  }

  function dispose(): Promise<void> {
    if (pendingTail?.kind === 'dispose') {
      return pendingTail.promise
    }

    let entry: PendingTail | null = null
    const promise = queue.then(async () => {
      try {
        await disposeActive()
      } finally {
        if (pendingTail === entry) pendingTail = null
      }
    })
    entry = { kind: 'dispose', promise }
    pendingTail = entry
    queue = promise.then(() => undefined, () => undefined)
    return promise
  }

  function currentLease(): OrcaAdapterLease | null {
    return activeLease && isHandleAlive(activeHandle) ? cloneLease(activeLease) : null
  }

  function isActiveHandleAlive(): boolean {
    return isHandleAlive(activeHandle)
  }

  function currentDiagnostics(): OrcaWorkbenchDiagnosticsSnapshot | null {
    if (!activeHandle || typeof activeHandle.getDiagnostics !== 'function') return null
    return activeHandle.getDiagnostics()
  }

  function lastDisposedBlockedCloudAttempts(): number | null {
    return lastDisposedBlockedAttempts
  }

  function lastDisposedHelperEvidence(): OrcaDisposedHelperEvidence | null {
    return lastDisposedEvidence ? { ...lastDisposedEvidence } : null
  }

  function currentHandleToken(): number | null {
    return activeHandle && isHandleAlive(activeHandle) ? activeHandleToken : null
  }

  function hasPendingCleanup(): boolean {
    return Boolean(pendingCleanupHandle || pendingLingeringCleanups.size > 0)
  }

  async function ping(): Promise<OrcaWorkbenchPingSnapshot> {
    const targetHandle = activeHandle
    const targetToken = activeHandleToken
    if (!targetHandle || !isHandleAlive(targetHandle)) {
      throw new Error('工作台尚未挂载或已退出')
    }
    if (typeof targetHandle.ping !== 'function') {
      const diagnostics = targetHandle.getDiagnostics?.()
      return {
        ok: false,
        pid: diagnostics?.pid ?? null,
        uptimeMs: 0,
        latencyMs: 0,
        decloudActive: diagnostics?.decloudActive === true,
        blockedCloudAttempts: diagnostics?.blockedCloudAttempts ?? null,
        dbOpen: null,
      }
    }
    const result = await targetHandle.ping()
    if (activeHandle !== targetHandle || activeHandleToken !== targetToken || !isHandleAlive(targetHandle)) {
      throw new Error('工作台助手进程已退出')
    }
    if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean' || typeof result.decloudActive !== 'boolean') {
      throw new Error('工作台子包探测返回格式无效')
    }
    return result
  }

  return {
    bundlePath,
    mount,
    dispose,
    currentLease,
    currentHandleToken,
    hasPendingCleanup,
    isActiveHandleAlive,
    currentDiagnostics,
    lastDisposedBlockedCloudAttempts,
    lastDisposedHelperEvidence,
    ping,
  }
}
