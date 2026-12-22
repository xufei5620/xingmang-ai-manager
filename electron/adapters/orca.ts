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

export interface OrcaWorkbenchHandle {
  readonly contractVersion: typeof ORCA_WORKBENCH_CONTRACT_VERSION
  readonly lease: OrcaAdapterLease
  dispose: () => Promise<void> | void
}

export interface OrcaWorkbenchBundleExports {
  mount: (context: OrcaWorkbenchMountContext) => Promise<OrcaWorkbenchHandle> | OrcaWorkbenchHandle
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
}

const ORCA_BUNDLE_RELATIVE_SEGMENTS = ['dist-orca', 'main', 'xm-workbench.js'] as const

function sameLease(a: OrcaAdapterLease, b: OrcaAdapterLease): boolean {
  return a.siteId === b.siteId && a.userId === b.userId && a.sessionRevision === b.sessionRevision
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
 * - 并发激活共享同一挂载 Promise；
 * - 子包缺失绝不回退到上游桌面启动器；
 * - 挂载异常立即回滚半注册状态；
 * - 切号（租约变更）先逆序销毁旧实例再挂载；
 * - dispose 多次调用幂等安全。
 */
export function createOrcaWorkbenchAdapter(options: OrcaWorkbenchAdapterOptions) {
  const bundlePath = resolveOrcaWorkbenchBundlePath(options.appRoot)
  const exists = options.exists ?? ((targetPath: string) => fs.existsSync(targetPath))
  const loadBundle = options.loadBundle ?? defaultLoadBundle

  let activeHandle: OrcaWorkbenchHandle | null = null
  let inFlightMount: { lease: OrcaAdapterLease; promise: Promise<OrcaWorkbenchMountOutcome> } | null = null
  let disposingPromise: Promise<void> | null = null

  async function disposeActive(): Promise<void> {
    if (disposingPromise) {
      await disposingPromise
      return
    }
    const target = activeHandle
    activeHandle = null
    if (!target) return
    disposingPromise = Promise.resolve()
      .then(() => target.dispose())
      .finally(() => {
        disposingPromise = null
      })
    await disposingPromise
  }

  async function mount(
    lease: OrcaAdapterLease,
    contextInput: Omit<OrcaWorkbenchMountContext, 'contractVersion' | 'lease'>,
  ): Promise<OrcaWorkbenchMountOutcome> {
    if (disposingPromise) {
      await disposingPromise
    }

    if (inFlightMount) {
      if (sameLease(inFlightMount.lease, lease)) {
        return inFlightMount.promise
      }
      await inFlightMount.promise.catch(() => undefined)
    }

    if (activeHandle) {
      if (sameLease(activeHandle.lease, lease)) {
        return { status: 'ok', handle: activeHandle, bundlePath, reused: true }
      }
      await disposeActive()
    }

    const run = (async (): Promise<OrcaWorkbenchMountOutcome> => {
      if (!exists(bundlePath)) {
        return {
          status: 'missing-bundle',
          bundlePath,
          reason: '未找到 dist-orca/main/xm-workbench.js，工作台子包尚未构建（安全停留在宿主可恢复界面）',
        }
      }

      const mountContext: OrcaWorkbenchMountContext = {
        contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
        lease,
        appVersion: contextInput.appVersion,
        userDataPath: contextInput.userDataPath,
        isFeatureEnabled: contextInput.isFeatureEnabled,
      }

      try {
        const mod = loadBundle(bundlePath)
        if (!mod || typeof mod.mount !== 'function') {
          throw new Error('工作台子包未导出合法的 mount(context) 入口')
        }
        const handle = await mod.mount(mountContext)
        if (!handle || typeof handle.dispose !== 'function') {
          throw new Error('工作台子包 mount 返回的句柄缺少 dispose() 方法')
        }
        if (handle.contractVersion !== ORCA_WORKBENCH_CONTRACT_VERSION) {
          await Promise.resolve(handle.dispose()).catch(() => undefined)
          throw new Error(`工作台子包契约版本不匹配：期望 ${ORCA_WORKBENCH_CONTRACT_VERSION}，实际 ${String(handle.contractVersion)}`)
        }
        activeHandle = handle
        return { status: 'ok', handle, bundlePath, reused: false }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        activeHandle = null
        await Promise.resolve(options.onRollback?.(lease, reason)).catch(() => undefined)
        return { status: 'failed', bundlePath, reason }
      }
    })()

    const wrapped = run.finally(() => {
      if (inFlightMount?.promise === wrapped) {
        inFlightMount = null
      }
    })
    inFlightMount = { lease, promise: wrapped }
    return wrapped
  }

  async function dispose(): Promise<void> {
    if (inFlightMount) {
      await inFlightMount.promise.catch(() => undefined)
    }
    await disposeActive()
  }

  function currentLease(): OrcaAdapterLease | null {
    return activeHandle?.lease ?? null
  }

  return {
    bundlePath,
    mount,
    dispose,
    currentLease,
  }
}
