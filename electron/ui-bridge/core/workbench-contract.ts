// 不要改这里。这一份抄自 xingmang/core/workbench-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
/**
 * 星芒 AI 1.0 纯无 Node 依赖核心契约层（M0-01 / M0-02 / M0-06 / M0-08）。
 * 本目录严禁导入任何 Node 内置模块或 Electron 运行时。
 */

export const WORKBENCH_CONTRACT_VERSION = 1 as const

export type WorkbenchSiteId = 'xm' | 'api'

export interface WorkbenchAccountLease {
  readonly siteId: WorkbenchSiteId
  readonly userId: number
  readonly sessionRevision: number
}

/**
 * 1.0 远端紧急熔断开关定稿名（主控裁定 O-06-02 / M0-08 统一口径）。
 */
export const V1_REMOTE_FEATURE_IDS = [
  'orca-workbench',
  'canvas-runtime',
  'computer-use',
  'speech-local',
  'remote-control',
] as const

export type V1RemoteFeatureId = (typeof V1_REMOTE_FEATURE_IDS)[number]

export interface WorkbenchMountContext {
  readonly contractVersion: typeof WORKBENCH_CONTRACT_VERSION
  readonly lease: WorkbenchAccountLease
  readonly appVersion: string
  readonly userDataPath: string
  readonly isFeatureEnabled: (featureId: V1RemoteFeatureId) => boolean
}

export interface WorkbenchMountHandle {
  readonly contractVersion: typeof WORKBENCH_CONTRACT_VERSION
  readonly lease: WorkbenchAccountLease
  dispose: () => Promise<void> | void
}

export type WorkbenchMountResult =
  | { status: 'ok'; handle: WorkbenchMountHandle; bundlePath: string }
  | { status: 'missing-bundle'; bundlePath: string; reason: string }
  | { status: 'failed'; bundlePath: string; reason: string }
