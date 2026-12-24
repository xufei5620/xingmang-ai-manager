import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createOrcaWorkbenchAdapter,
  ORCA_WORKBENCH_CONTRACT_VERSION,
  type OrcaAdapterLease,
  type OrcaAdapterSiteId,
  type OrcaDisposedHelperEvidence,
  type OrcaRemoteFeatureId,
  type OrcaWorkbenchAdapterOptions,
} from './adapters/orca'
import { redactDiagnosticText } from './diagnostics-redaction'
import { sameLocalPathIdentity } from './path-identity'
import { accountRealms, requireAccountRealm, requireRealmUserId, type AccountRealmId } from './realm-account'
import { maskEmailAddresses } from './redaction-patterns'
import { resolveRelocatedPath } from './relocated-folders'
import { assertNoReparseComponents } from './safe-local-data'

export type OrcaWorkbenchHostPhase =
  | 'unauthenticated'
  | 'disabled'
  | 'mounting'
  | 'ready'
  | 'missing-bundle'
  | 'failed'

export interface WorkbenchHelperState {
  readonly id: 'orca-backend'
  readonly runtime: 'utility-process'
  readonly pid: number | null
  readonly alive: boolean
  readonly decloudActive: boolean
  readonly blockedCloudAttempts: number | null
  readonly tenantStorageRelativePath: string
}

export interface WorkbenchStateSnapshot {
  readonly contractVersion: typeof ORCA_WORKBENCH_CONTRACT_VERSION
  readonly phase: OrcaWorkbenchHostPhase
  readonly lease: OrcaAdapterLease | null
  readonly tenantScopeLabel: string | null
  readonly helper: WorkbenchHelperState | null
  readonly bundlePresent: boolean
  readonly reason: string | null
  readonly updatedAt: number
}

export interface WorkbenchPingResult {
  readonly ok: boolean
  readonly phase: OrcaWorkbenchHostPhase
  readonly pid: number | null
  readonly latencyMs: number | null
  readonly uptimeMs: number | null
  readonly decloudActive: boolean
  readonly blockedCloudAttempts: number | null
  readonly dbOpen: boolean | null
  readonly message: string
}

export interface OrcaWorkbenchHostOptions {
  readonly appRoot: string
  readonly appVersion: string
  readonly userDataRoot: string
  readonly isFeatureEnabled: (featureId: OrcaRemoteFeatureId) => boolean
  readonly adapterOptions?: Partial<Omit<OrcaWorkbenchAdapterOptions, 'appRoot'>>
  readonly log?: (
    level: 'info' | 'warn' | 'error',
    event: string,
    message: string,
    detail?: Record<string, unknown>,
  ) => void
}

export type OrcaAccountLeaseInput = OrcaAdapterLease | null

export interface OrcaFsInspectOps {
  readonly realpathSync?: (target: string) => string
  readonly lstatSync?: (target: string, opts?: { bigint: true }) => fs.BigIntStats
  readonly mkdirSync?: (target: string, opts?: fs.MakeDirectoryOptions) => void
  readonly readdirSync?: (target: string) => string[]
}

const TENANT_SQLITE_COMPANION_PREFIX = 'profile-state.db'

export function orcaAdapterSiteIdFromRelaySite(siteId: unknown): OrcaAdapterSiteId {
  if (siteId === accountRealms['xm-account'].siteId) return 'xm'
  if (siteId === accountRealms['api-account'].siteId) return 'api'
  throw new Error('不支持的账号归属标识')
}

export function orcaRealmDirectoryName(siteId: unknown): AccountRealmId {
  if (siteId === 'xm') return requireAccountRealm('xm-account')
  if (siteId === 'api') return requireAccountRealm('api-account')
  throw new Error('不支持的工作台归属标识')
}

export function requireOrcaLeaseUserId(userId: unknown): number {
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error('非法的用户标识')
  }
  requireRealmUserId(String(userId))
  return userId
}

export function resolveOrcaAccountLeaseFromSession(
  siteId: unknown,
  state: { readonly authenticated?: boolean; readonly account?: { readonly userId: number } | null } | null | undefined,
  sessionRevision: number,
): OrcaAdapterLease | null {
  if (!state?.authenticated || !state.account) return null
  return {
    siteId: orcaAdapterSiteIdFromRelaySite(siteId),
    userId: requireOrcaLeaseUserId(state.account.userId),
    sessionRevision,
  }
}

export function resolveOrcaTenantScopeLabel(lease: OrcaAdapterLease): string {
  const realm = orcaRealmDirectoryName(lease.siteId)
  const userId = requireOrcaLeaseUserId(lease.userId)
  return `orca/${realm}/user-${userId}`
}

export function resolveOrcaTenantUserDataPath(userDataRoot: string, lease: OrcaAdapterLease): string {
  const trimmedRoot = userDataRoot?.trim() ?? ''
  if (!trimmedRoot || !path.isAbsolute(trimmedRoot) || trimmedRoot.startsWith('\\\\') || trimmedRoot.startsWith('//')) {
    throw new Error('工作台 userDataRoot 非法')
  }
  const normalizedRoot = path.resolve(trimmedRoot)
  const orcaBase = path.resolve(normalizedRoot, 'orca')
  const realm = orcaRealmDirectoryName(lease.siteId)
  const userId = requireOrcaLeaseUserId(lease.userId)
  const target = path.resolve(orcaBase, realm, `user-${userId}`)
  const expectedParent = path.resolve(orcaBase, realm)
  if (path.dirname(target) !== expectedParent || !target.startsWith(orcaBase + path.sep)) {
    throw new Error('非法的 Orca 租户数据路径')
  }
  return target
}

function normalizePathForCompare(value: string): string {
  const flavor = process.platform === 'win32' ? path.win32 : path
  const resolved = flavor.resolve(value).replace(/[\\/]$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function prepareVerifiedOrcaTenantDirectory(
  userDataRoot: string,
  lease: OrcaAdapterLease,
  opsInput: OrcaFsInspectOps = {},
): string {
  resolveOrcaTenantUserDataPath(userDataRoot, lease)
  const ops: Required<OrcaFsInspectOps> = {
    realpathSync: opsInput.realpathSync ?? ((t) => fs.realpathSync.native(t)),
    lstatSync: opsInput.lstatSync ?? ((t, opts) => fs.lstatSync(t, opts ?? { bigint: true })),
    mkdirSync: opsInput.mkdirSync ?? ((t, opts) => { fs.mkdirSync(t, opts) }),
    readdirSync: opsInput.readdirSync ?? ((t) => fs.readdirSync(t)),
  }

  const normalizedRoot = path.resolve(userDataRoot)
  let verifiedTargetRoot = normalizedRoot
  if (!opsInput.lstatSync) {
    // 2632-12：仅在 userDataRoot 自身及其祖先目录层面遵循 C 盘搬家联接策略（same-user 且在家目录线内）；
    // 一旦到达真实盘符上的目标根目录，后续 orca/ 及所有子目录/数据库文件均严格禁止任何联接或符号链接。
    const resolvedBefore = path.resolve(resolveRelocatedPath(normalizedRoot))
    assertNoReparseComponents(resolvedBefore, '工作台应用数据目录')
    fs.mkdirSync(resolvedBefore, { recursive: true })
    const resolvedAfter = path.resolve(resolveRelocatedPath(normalizedRoot))
    if (!sameLocalPathIdentity(resolvedBefore, resolvedAfter)) {
      throw new Error('工作台应用数据目录在准备期间发生变化')
    }
    assertNoReparseComponents(resolvedAfter, '工作台应用数据目录')
    verifiedTargetRoot = resolvedAfter
  } else {
    ops.mkdirSync(normalizedRoot, { recursive: true })
  }
  const rootStats = ops.lstatSync(verifiedTargetRoot, { bigint: true })
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error('工作台应用数据目录必须是普通目录')
  }

  const realRoot = ops.realpathSync(verifiedTargetRoot)
  if (!opsInput.lstatSync) {
    if (!sameLocalPathIdentity(realRoot, verifiedTargetRoot)) {
      throw new Error('工作台应用数据目录禁止经过符号链接或目录联接')
    }
    const postRootStats = ops.lstatSync(realRoot, { bigint: true })
    if (
      !postRootStats.isDirectory() ||
      postRootStats.isSymbolicLink() ||
      postRootStats.dev !== rootStats.dev ||
      postRootStats.ino !== rootStats.ino
    ) {
      throw new Error('工作台应用数据目录在验证期间发生变化')
    }
  }
  const realm = orcaRealmDirectoryName(lease.siteId)
  const userId = requireOrcaLeaseUserId(lease.userId)
  const ensureChildDir = (parentReal: string, segment: string, label: string): string => {
    const nextPath = path.join(parentReal, segment)
    let existed = true
    try {
      ops.lstatSync(nextPath, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') existed = false
      else throw new Error(`${label}无法访问`)
    }
    if (!existed) {
      ops.mkdirSync(nextPath, { recursive: true })
    }
    const stats = ops.lstatSync(nextPath, { bigint: true })
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(`${label}禁止经过符号链接或目录联接`)
    }
    const realNext = ops.realpathSync(nextPath)
    if (!sameLocalPathIdentity(realNext, nextPath)) {
      throw new Error(`${label}禁止经过符号链接或目录联接`)
    }
    if (normalizePathForCompare(path.dirname(realNext)) !== normalizePathForCompare(parentReal)) {
      throw new Error(`${label}目录越界`)
    }
    return realNext
  }

  const realOrca = ensureChildDir(realRoot, 'orca', 'Orca 根目录')
  const realRealm = ensureChildDir(realOrca, realm, 'Orca 账号域目录')
  const realTenant = ensureChildDir(realRealm, `user-${userId}`, 'Orca 租户目录')
  const realProfiles = ensureChildDir(realTenant, 'profiles', 'Orca profiles 目录')
  const realDefaultProfile = ensureChildDir(realProfiles, 'default', 'Orca 默认 Profile 目录')

  const checkRegularSingleLinkFile = (dirReal: string, fileName: string, label: string): void => {
    const filePath = path.join(dirReal, fileName)
    let stats: fs.BigIntStats
    try {
      stats = ops.lstatSync(filePath, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new Error(`${label}无法校验`)
    }
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== BigInt(1)) {
      throw new Error(`${label}必须是单链接普通文件`)
    }
    const realFile = ops.realpathSync(filePath)
    if (!sameLocalPathIdentity(realFile, filePath)) {
      throw new Error(`${label}禁止经过符号链接或联接`)
    }
    if (normalizePathForCompare(path.dirname(realFile)) !== normalizePathForCompare(dirReal)) {
      throw new Error(`${label}越界`)
    }
  }

  for (const name of ['orca-data.json', 'orca-profile-index.json']) {
    checkRegularSingleLinkFile(realTenant, name, 'Orca 租户元数据文件')
  }

  const dbCandidates = new Set<string>([
    TENANT_SQLITE_COMPANION_PREFIX,
    `${TENANT_SQLITE_COMPANION_PREFIX}-wal`,
    `${TENANT_SQLITE_COMPANION_PREFIX}-shm`,
    `${TENANT_SQLITE_COMPANION_PREFIX}-journal`,
    `${TENANT_SQLITE_COMPANION_PREFIX}.authority`,
  ])
  for (const entry of ops.readdirSync(realDefaultProfile)) {
    if (entry.startsWith(TENANT_SQLITE_COMPANION_PREFIX)) {
      dbCandidates.add(entry)
    }
  }
  for (const fileName of dbCandidates) {
    checkRegularSingleLinkFile(realDefaultProfile, fileName, 'Orca 租户数据库文件')
  }

  return realTenant
}

export function sanitizeWorkbenchUserMessage(input: unknown, fallback: string): string {
  const raw = input instanceof Error ? input.message : typeof input === 'string' ? input : ''
  if (!raw) return fallback
  if (raw.includes('尚未确认退出')) return '上一工作台助手进程尚未完全退出，请点击重新挂载。'
  if (raw.includes('未能确认退出') || raw.includes('未确认退出')) return '工作台助手退出异常，请点击重新挂载。'
  if (raw.includes('远端开关') || raw.includes('远程配置停用')) return '工作台功能当前已通过远程配置停用，恢复后可重新启用。'
  if (raw.includes('xm-workbench.js') || raw.includes('入口文件') || raw.includes('工作台后端产物') || raw.includes('工作台组件')) {
    return '工作台组件尚未就绪或文件缺失，请重新打开后再试。'
  }
  if (raw.includes('契约版本') || raw.includes('租约') || raw.includes('作用域')) return '工作台账号校验未通过，请重新挂载或重新登录。'
  if (raw.includes('目录') || raw.includes('路径') || raw.includes('符号链接') || raw.includes('联接') || raw.includes('单链接') || raw.includes('越界') || raw.includes('数据库')) {
    return '工作台本地数据目录安全校验未通过，已阻止访问外部位置，请检查目录设置。'
  }
  if (raw.includes('超时')) return '工作台隔离后端响应超时，请点击重新挂载。'
  if (raw.includes('断云守卫')) return '工作台隔离安全守卫未激活，已拒绝运行，请点击重新挂载。'
  if (raw.includes('意外退出') || raw.includes('已退出') || raw.includes('异常退出')) return '工作台隔离后端已退出，请点击重新挂载。'
  if (raw.includes('缺少探测能力') || raw.includes('无法验证数据库')) return '当前工作台助手缺少完整连通探测能力，无法确认数据库状态。'
  if (raw.includes('尚未挂载')) return '工作台尚未挂载就绪。'
  return fallback
}

export function sanitizeWorkbenchLogDetail(
  input: unknown,
  roots: { readonly appRoot: string; readonly userDataRoot: string },
): string {
  const raw = input instanceof Error ? input.message : typeof input === 'string' ? input : String(input ?? '')
  let cleaned = redactDiagnosticText(raw, {
    userHome: os.homedir(),
    sensitiveValues: [roots.appRoot, roots.userDataRoot].filter((v) => v.length >= 3),
  })
  cleaned = maskEmailAddresses(cleaned)
  cleaned = cleaned
    .replace(/[A-Za-z]:\\[^\s"'`<>|;,)]+/g, '[LOCAL_PATH]')
    .replace(/[A-Za-z]:\/[^\s"'`<>|;,)]+/g, '[LOCAL_PATH]')
    .replace(/\\\\[^\s"'`<>|;,)]+/g, '[LOCAL_PATH]')
    .replace(/(?:^|[\s(:=])(\/(?:Users|home|tmp|var|private|opt|etc)\/[^\s"'`<>|;,)]+)/g, (m, p1: string) => m.replace(p1, '[LOCAL_PATH]'))
    .replace(/[\r\n]+/g, ' ')
    .trim()
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned
}

function sameLease(left: OrcaAdapterLease | null, right: OrcaAdapterLease | null): boolean {
  if (!left || !right) return left === right
  return (
    left.siteId === right.siteId &&
    left.userId === right.userId &&
    left.sessionRevision === right.sessionRevision
  )
}

function cloneLease(lease: OrcaAdapterLease): OrcaAdapterLease {
  return {
    siteId: lease.siteId,
    userId: lease.userId,
    sessionRevision: lease.sessionRevision,
  }
}

export function createOrcaWorkbenchHost(options: OrcaWorkbenchHostOptions) {
  const exists = options.adapterOptions?.exists ?? ((targetPath: string) => fs.existsSync(targetPath))
  const logRoots = { appRoot: options.appRoot, userDataRoot: options.userDataRoot }

  const listeners = new Set<(snapshot: WorkbenchStateSnapshot) => void>()
  let desiredLease: OrcaAdapterLease | null = null
  let desiredEpoch = 0
  let disposed = false
  let disposedCleanly = false
  let inFlightDispose: Promise<void> | null = null
  let suspendedForQuit = false
  let operationQueue: Promise<void> = Promise.resolve()

  const adapter = createOrcaWorkbenchAdapter({
    appRoot: options.appRoot,
    exists,
    loadBundle: options.adapterOptions?.loadBundle,
    onRollback: (lease, reason) => {
      const safeDetail = sanitizeWorkbenchLogDetail(reason, logRoots)
      options.log?.('warn', 'workbench.mount.rollback', `Orca 工作台挂载回滚：${safeDetail}`, {
        siteId: lease.siteId,
        userId: lease.userId,
        sessionRevision: lease.sessionRevision,
      })
      return options.adapterOptions?.onRollback?.(lease, sanitizeWorkbenchUserMessage(reason, '工作台隔离后端挂载失败，请点击重新挂载。'))
    },
    onUnexpectedExit: (exitedLease, detail) => {
      if (disposed || suspendedForQuit) return
      if (!sameLease(snapshot.lease, exitedLease)) return
      if (snapshot.helper?.pid != null && detail.pid != null && snapshot.helper.pid !== detail.pid) return
      options.log?.('error', 'workbench.helper.unexpected-exit', '工作台隔离后端意外退出', {
        siteId: exitedLease.siteId,
        userId: exitedLease.userId,
        sessionRevision: exitedLease.sessionRevision,
        code: detail.code,
        pid: detail.pid,
      })
      publish({
        phase: 'failed',
        lease: snapshot.lease,
        tenantScopeLabel: snapshot.tenantScopeLabel,
        helper: snapshot.helper ? { ...snapshot.helper, alive: false } : null,
        reason: '工作台隔离后端意外退出，请点击重新挂载。',
      })
    },
  })

  let snapshot: WorkbenchStateSnapshot = {
    contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
    phase: 'unauthenticated',
    lease: null,
    tenantScopeLabel: null,
    helper: null,
    bundlePresent: exists(adapter.bundlePath),
    reason: null,
    updatedAt: Date.now(),
  }

  function cloneSnapshot(): WorkbenchStateSnapshot {
    return {
      ...snapshot,
      lease: snapshot.lease ? cloneLease(snapshot.lease) : null,
      helper: snapshot.helper ? { ...snapshot.helper } : null,
    }
  }

  function publish(next: Omit<WorkbenchStateSnapshot, 'contractVersion' | 'updatedAt' | 'bundlePresent'>): void {
    snapshot = {
      contractVersion: ORCA_WORKBENCH_CONTRACT_VERSION,
      bundlePresent: exists(adapter.bundlePath),
      updatedAt: Date.now(),
      ...next,
      lease: next.lease ? cloneLease(next.lease) : null,
      helper: next.helper ? { ...next.helper } : null,
    }
    const emitted = cloneSnapshot()
    for (const listener of listeners) {
      try {
        listener(emitted)
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  async function converge(epoch: number, forceRemount = false): Promise<void> {
    if (disposed || suspendedForQuit || epoch !== desiredEpoch) return

    const target = desiredLease ? cloneLease(desiredLease) : null
    if (!target) {
      try {
        await adapter.dispose()
      } catch (disposeError) {
        if (disposed || suspendedForQuit || epoch !== desiredEpoch) return
        options.log?.('error', 'workbench.dispose.failed', sanitizeWorkbenchLogDetail(disposeError, logRoots))
        publish({
          phase: 'failed',
          lease: null,
          tenantScopeLabel: null,
          helper: null,
          reason: sanitizeWorkbenchUserMessage(disposeError, '工作台助手退出异常，请点击重新挂载。'),
        })
        return
      }
      if (disposed || suspendedForQuit || epoch !== desiredEpoch) return
      publish({
        phase: 'unauthenticated',
        lease: null,
        tenantScopeLabel: null,
        helper: null,
        reason: null,
      })
      return
    }

    let scopeLabel: string
    try {
      scopeLabel = resolveOrcaTenantScopeLabel(target)
    } catch (scopeError) {
      options.log?.('error', 'workbench.scope.invalid', sanitizeWorkbenchLogDetail(scopeError, logRoots))
      publish({
        phase: 'failed',
        lease: target,
        tenantScopeLabel: null,
        helper: null,
        reason: sanitizeWorkbenchUserMessage(scopeError, '工作台账号校验未通过，请重新登录。'),
      })
      return
    }

    if (!options.isFeatureEnabled('orca-workbench')) {
      try {
        await adapter.dispose()
      } catch (disposeError) {
        if (disposed || suspendedForQuit || epoch !== desiredEpoch) return
        options.log?.('error', 'workbench.disable.dispose-failed', sanitizeWorkbenchLogDetail(disposeError, logRoots), {
          siteId: target.siteId,
          userId: target.userId,
          sessionRevision: target.sessionRevision,
        })
        publish({
          phase: 'failed',
          lease: target,
          tenantScopeLabel: scopeLabel,
          helper: null,
          reason: sanitizeWorkbenchUserMessage(disposeError, '工作台助手退出异常，请点击重新挂载。'),
        })
        return
      }
      if (disposed || suspendedForQuit || epoch !== desiredEpoch) return
      // 2632-7：若漫长卸载期间开关重新变为开启，继续收敛到挂载，不停留在 disabled
      if (!options.isFeatureEnabled('orca-workbench')) {
        publish({
          phase: 'disabled',
          lease: target,
          tenantScopeLabel: scopeLabel,
          helper: null,
          reason: '工作台功能当前已通过远程配置停用，恢复后可重新启用。',
        })
        return
      }
    }

    if (forceRemount) {
      try {
        await adapter.dispose()
      } catch (disposeError) {
        if (disposed || suspendedForQuit || epoch !== desiredEpoch) return
        options.log?.('error', 'workbench.remount.dispose-failed', sanitizeWorkbenchLogDetail(disposeError, logRoots), {
          siteId: target.siteId,
          userId: target.userId,
          sessionRevision: target.sessionRevision,
        })
        publish({
          phase: 'failed',
          lease: target,
          tenantScopeLabel: scopeLabel,
          helper: null,
          reason: sanitizeWorkbenchUserMessage(disposeError, '上一工作台助手进程尚未完全退出，请点击重新挂载。'),
        })
        return
      }
      if (disposed || suspendedForQuit || epoch !== desiredEpoch) return
    }

    const currentLease = adapter.currentLease()
    if (!forceRemount && currentLease && sameLease(currentLease, target) && adapter.isActiveHandleAlive() && snapshot.phase === 'ready') {
      return
    }

    publish({
      phase: 'mounting',
      lease: target,
      tenantScopeLabel: scopeLabel,
      helper: null,
      reason: null,
    })

    if (!exists(adapter.bundlePath)) {
      options.log?.('warn', 'workbench.mount.missing-bundle', '工作台后端子包缺失', {
        siteId: target.siteId,
        userId: target.userId,
        sessionRevision: target.sessionRevision,
      })
      publish({
        phase: 'missing-bundle',
        lease: target,
        tenantScopeLabel: scopeLabel,
        helper: null,
        reason: '工作台组件尚未就绪或文件缺失，请重新打开后再试。',
      })
      return
    }

    let userDataPath: string
    try {
      userDataPath = prepareVerifiedOrcaTenantDirectory(options.userDataRoot, target)
    } catch (storageError) {
      options.log?.('error', 'workbench.storage.rejected', sanitizeWorkbenchLogDetail(storageError, logRoots), {
        siteId: target.siteId,
        userId: target.userId,
        sessionRevision: target.sessionRevision,
      })
      publish({
        phase: 'failed',
        lease: target,
        tenantScopeLabel: scopeLabel,
        helper: null,
        reason: sanitizeWorkbenchUserMessage(storageError, '工作台本地数据目录安全校验未通过，已阻止访问外部位置，请检查目录设置。'),
      })
      return
    }

    const outcome = await adapter.mount(target, {
      appVersion: options.appVersion,
      userDataPath,
      isFeatureEnabled: options.isFeatureEnabled,
    })

    if (disposed || suspendedForQuit || epoch !== desiredEpoch || !options.isFeatureEnabled('orca-workbench')) {
      if (outcome.status === 'ok') {
        try {
          await adapter.dispose()
        } catch (disposeError) {
          if (!disposed && !suspendedForQuit && epoch === desiredEpoch && !options.isFeatureEnabled('orca-workbench')) {
            options.log?.('error', 'workbench.disable.dispose-failed', sanitizeWorkbenchLogDetail(disposeError, logRoots), {
              siteId: target.siteId,
              userId: target.userId,
              sessionRevision: target.sessionRevision,
            })
            publish({
              phase: 'failed',
              lease: target,
              tenantScopeLabel: scopeLabel,
              helper: null,
              reason: sanitizeWorkbenchUserMessage(disposeError, '工作台助手退出异常，请点击重新挂载。'),
            })
          }
          return
        }
      }
      if (!disposed && !suspendedForQuit && epoch === desiredEpoch && !options.isFeatureEnabled('orca-workbench')) {
        publish({
          phase: 'disabled',
          lease: target,
          tenantScopeLabel: scopeLabel,
          helper: null,
          reason: '工作台功能当前已通过远程配置停用，恢复后可重新启用。',
        })
      }
      return
    }

    if (outcome.status === 'missing-bundle') {
      options.log?.('warn', 'workbench.mount.missing-bundle', '工作台后端子包缺失', {
        siteId: target.siteId,
        userId: target.userId,
        sessionRevision: target.sessionRevision,
      })
      publish({
        phase: 'missing-bundle',
        lease: target,
        tenantScopeLabel: scopeLabel,
        helper: null,
        reason: sanitizeWorkbenchUserMessage(outcome.reason, '工作台组件尚未就绪或文件缺失，请重新打开后再试。'),
      })
      return
    }

    if (outcome.status === 'failed') {
      options.log?.('error', 'workbench.mount.failed', `工作台挂载失败：${sanitizeWorkbenchLogDetail(outcome.reason, logRoots)}`, {
        siteId: target.siteId,
        userId: target.userId,
        sessionRevision: target.sessionRevision,
      })
      publish({
        phase: 'failed',
        lease: target,
        tenantScopeLabel: scopeLabel,
        helper: null,
        reason: sanitizeWorkbenchUserMessage(outcome.reason, '工作台隔离后端挂载失败，请点击重新挂载。'),
      })
      return
    }

    const diagnostics = adapter.currentDiagnostics()
    if (diagnostics && (diagnostics.alive !== true || diagnostics.decloudActive !== true)) {
      await adapter.dispose().catch(() => undefined)
      publish({
        phase: 'failed',
        lease: target,
        tenantScopeLabel: scopeLabel,
        helper: null,
        reason: '工作台隔离后端就绪自检未通过，请点击重新挂载。',
      })
      return
    }

    publish({
      phase: 'ready',
      lease: target,
      tenantScopeLabel: scopeLabel,
      helper: {
        id: 'orca-backend',
        runtime: 'utility-process',
        pid: diagnostics?.pid ?? null,
        alive: diagnostics ? diagnostics.alive : adapter.isActiveHandleAlive(),
        decloudActive: diagnostics ? diagnostics.decloudActive : false,
        blockedCloudAttempts: diagnostics?.blockedCloudAttempts ?? null,
        tenantStorageRelativePath: diagnostics?.tenantStorageRelativePath ?? 'profiles/default/profile-state.db',
      },
      reason: null,
    })
    options.log?.('info', 'workbench.mount.ready', 'Orca 工作台隔离后端已挂载就绪', {
      siteId: target.siteId,
      userId: target.userId,
      sessionRevision: target.sessionRevision,
      pid: diagnostics?.pid ?? null,
      reused: outcome.reused,
    })
  }

  function schedule(forceRemount = false): Promise<WorkbenchStateSnapshot> {
    const epoch = ++desiredEpoch
    const run = operationQueue.then(() => converge(epoch, forceRemount))
    operationQueue = run.catch(() => undefined)
    return run.then(() => cloneSnapshot())
  }

  function syncAccount(nextLease: OrcaAccountLeaseInput): Promise<WorkbenchStateSnapshot> {
    if (disposed) return Promise.resolve(cloneSnapshot())
    const normalized = nextLease ? cloneLease(nextLease) : null
    if (suspendedForQuit) {
      desiredLease = normalized
      return operationQueue.then(() => cloneSnapshot())
    }
    const expectedEnabled = options.isFeatureEnabled('orca-workbench')
    const alreadyConverged =
      !adapter.hasPendingCleanup() &&
      sameLease(desiredLease, normalized) &&
      (normalized === null
        ? snapshot.phase === 'unauthenticated' && adapter.currentLease() === null
        : expectedEnabled
          ? snapshot.phase === 'ready' && adapter.isActiveHandleAlive()
          : snapshot.phase === 'disabled')
    if (alreadyConverged) {
      return operationQueue.then(() => cloneSnapshot())
    }
    desiredLease = normalized
    return schedule(false)
  }

  function syncRemoteFeatureEnabled(): Promise<WorkbenchStateSnapshot> {
    if (disposed || suspendedForQuit) return Promise.resolve(cloneSnapshot())
    if (!desiredLease) {
      return operationQueue.then(() => cloneSnapshot())
    }
    // 2632-7：禁止以陈旧 snapshot.phase 短路跳过；始终在串行队列中按最新开关与目标重新收敛
    return schedule(false)
  }

  async function quiesce(): Promise<void> {
    if (disposed) return
    desiredLease = null
    const epoch = ++desiredEpoch
    const run = operationQueue.then(async () => {
      try {
        await adapter.dispose()
      } catch (error) {
        if (!disposed && epoch === desiredEpoch) {
          options.log?.('error', 'workbench.quiesce.failed', sanitizeWorkbenchLogDetail(error, logRoots))
          publish({
            phase: 'failed',
            lease: null,
            tenantScopeLabel: null,
            helper: null,
            reason: sanitizeWorkbenchUserMessage(error, '工作台助手退出异常，请点击重新挂载。'),
          })
        }
        return
      }
      if (!disposed && epoch === desiredEpoch) {
        publish({
          phase: 'unauthenticated',
          lease: null,
          tenantScopeLabel: null,
          helper: null,
          reason: null,
        })
      }
    })
    operationQueue = run.catch(() => undefined)
    await run
  }

  async function suspendForQuit(): Promise<void> {
    if (disposed) return
    suspendedForQuit = true
    const epoch = ++desiredEpoch
    const run = operationQueue.then(async () => {
      try {
        await adapter.dispose()
      } catch (error) {
        if (!disposed && epoch === desiredEpoch) {
          options.log?.('error', 'workbench.suspend.failed', sanitizeWorkbenchLogDetail(error, logRoots))
          publish({
            phase: 'failed',
            lease: desiredLease ? cloneLease(desiredLease) : null,
            tenantScopeLabel: desiredLease ? resolveOrcaTenantScopeLabel(desiredLease) : null,
            helper: null,
            reason: sanitizeWorkbenchUserMessage(error, '工作台助手退出异常，请点击重新挂载。'),
          })
        }
        throw error
      }
      if (!disposed && epoch === desiredEpoch) {
        publish({
          phase: 'unauthenticated',
          lease: desiredLease ? cloneLease(desiredLease) : null,
          tenantScopeLabel: desiredLease ? resolveOrcaTenantScopeLabel(desiredLease) : null,
          helper: null,
          reason: null,
        })
      }
    })
    operationQueue = run.catch(() => undefined)
    await run
  }

  function resumeAfterAbortedQuit(nextLease?: OrcaAccountLeaseInput): Promise<WorkbenchStateSnapshot> {
    if (disposed) return Promise.resolve(cloneSnapshot())
    suspendedForQuit = false
    if (nextLease !== undefined) {
      desiredLease = nextLease ? cloneLease(nextLease) : null
    }
    return schedule(false)
  }

  function retryMount(): Promise<WorkbenchStateSnapshot> {
    if (disposed || suspendedForQuit) return Promise.resolve(cloneSnapshot())
    if (!desiredLease && snapshot.phase !== 'failed') return Promise.resolve(cloneSnapshot())
    return schedule(true)
  }

  async function ping(): Promise<WorkbenchPingResult> {
    await operationQueue
    const pingEpoch = desiredEpoch
    const pingLease = snapshot.lease ? cloneLease(snapshot.lease) : null
    const pingHandleToken = adapter.currentHandleToken()
    if (
      disposed ||
      suspendedForQuit ||
      snapshot.phase !== 'ready' ||
      !pingLease ||
      pingHandleToken === null ||
      !adapter.currentLease() ||
      !adapter.isActiveHandleAlive()
    ) {
      return {
        ok: false,
        phase: snapshot.phase,
        pid: snapshot.helper?.pid ?? null,
        latencyMs: null,
        uptimeMs: null,
        decloudActive: false,
        blockedCloudAttempts: snapshot.helper?.blockedCloudAttempts ?? null,
        dbOpen: null,
        message: sanitizeWorkbenchUserMessage(snapshot.reason, '工作台尚未挂载就绪'),
      }
    }
    try {
      const result = await adapter.ping()
      if (disposed || suspendedForQuit || desiredEpoch !== pingEpoch || !sameLease(snapshot.lease, pingLease)) {
        return {
          ok: false,
          phase: snapshot.phase,
          pid: snapshot.helper?.pid ?? null,
          latencyMs: null,
          uptimeMs: null,
          decloudActive: false,
          blockedCloudAttempts: snapshot.helper?.blockedCloudAttempts ?? null,
          dbOpen: null,
          message: '工作台账号或状态已变化，旧探测结果已丢弃。',
        }
      }
      if (snapshot.phase !== 'ready' || adapter.currentHandleToken() !== pingHandleToken || !adapter.isActiveHandleAlive()) {
        return {
          ok: false,
          phase: snapshot.phase,
          pid: snapshot.helper?.pid ?? null,
          latencyMs: null,
          uptimeMs: null,
          decloudActive: false,
          blockedCloudAttempts: snapshot.helper?.blockedCloudAttempts ?? null,
          dbOpen: false,
          message: sanitizeWorkbenchUserMessage(snapshot.reason, '工作台隔离后端已退出，请点击重新挂载。'),
        }
      }
      if (!result.ok || !result.decloudActive || result.dbOpen !== true) {
        const failureReason = !result.decloudActive
          ? '工作台隔离安全守卫未激活，已拒绝运行，请点击重新挂载。'
          : result.dbOpen === null
            ? '当前工作台助手缺少完整连通探测能力，无法确认数据库状态。'
            : '工作台隔离后端未响应或数据库未打开，请点击重新挂载。'
        const isAlive = result.ok && adapter.isActiveHandleAlive()
        publish({
          phase: 'failed',
          lease: snapshot.lease,
          tenantScopeLabel: snapshot.tenantScopeLabel,
          helper: snapshot.helper
            ? {
                ...snapshot.helper,
                pid: result.pid ?? snapshot.helper.pid,
                alive: isAlive,
                decloudActive: result.decloudActive,
                blockedCloudAttempts: result.blockedCloudAttempts,
              }
            : null,
          reason: failureReason,
        })
        return {
          ok: false,
          phase: 'failed',
          pid: result.pid,
          latencyMs: result.latencyMs,
          uptimeMs: result.uptimeMs,
          decloudActive: result.decloudActive,
          blockedCloudAttempts: result.blockedCloudAttempts,
          dbOpen: result.dbOpen,
          message: failureReason,
        }
      }

      if (snapshot.helper) {
        publish({
          phase: 'ready',
          lease: snapshot.lease,
          tenantScopeLabel: snapshot.tenantScopeLabel,
          helper: {
            ...snapshot.helper,
            pid: result.pid ?? snapshot.helper.pid,
            alive: true,
            decloudActive: result.decloudActive,
            blockedCloudAttempts: result.blockedCloudAttempts,
          },
          reason: null,
        })
      }
      return {
        ok: true,
        phase: 'ready',
        pid: result.pid,
        latencyMs: result.latencyMs,
        uptimeMs: result.uptimeMs,
        decloudActive: result.decloudActive,
        blockedCloudAttempts: result.blockedCloudAttempts,
        dbOpen: result.dbOpen,
        message: '工作台隔离后端连接正常',
      }
    } catch (error) {
      const stillSameTarget = !disposed && !suspendedForQuit && desiredEpoch === pingEpoch && sameLease(snapshot.lease, pingLease)
      const safeUserReason = sanitizeWorkbenchUserMessage(error, '工作台隔离后端探测失败，请点击重新挂载。')
      if (stillSameTarget && snapshot.phase === 'ready') {
        options.log?.('warn', 'workbench.ping.failed', `工作台探测失败：${sanitizeWorkbenchLogDetail(error, logRoots)}`, {
          siteId: pingLease.siteId,
          userId: pingLease.userId,
          sessionRevision: pingLease.sessionRevision,
        })
        publish({
          phase: 'failed',
          lease: snapshot.lease,
          tenantScopeLabel: snapshot.tenantScopeLabel,
          helper: snapshot.helper ? { ...snapshot.helper, alive: false } : null,
          reason: safeUserReason,
        })
      }
      return {
        ok: false,
        phase: snapshot.phase,
        pid: snapshot.helper?.pid ?? null,
        latencyMs: null,
        uptimeMs: null,
        decloudActive: false,
        blockedCloudAttempts: snapshot.helper?.blockedCloudAttempts ?? null,
        dbOpen: false,
        message: stillSameTarget && snapshot.phase !== 'ready'
          ? sanitizeWorkbenchUserMessage(snapshot.reason, safeUserReason)
          : safeUserReason,
      }
    }
  }

  function dispose(): Promise<void> {
    if (disposedCleanly) {
      return Promise.resolve()
    }
    if (inFlightDispose) {
      return inFlightDispose
    }
    disposed = true
    suspendedForQuit = false
    desiredLease = null
    desiredEpoch += 1
    const run = operationQueue.then(async () => {
      try {
        await adapter.dispose()
      } catch (error) {
        options.log?.('error', 'workbench.dispose.failed', sanitizeWorkbenchLogDetail(error, logRoots))
        publish({
          phase: 'failed',
          lease: null,
          tenantScopeLabel: null,
          helper: null,
          reason: sanitizeWorkbenchUserMessage(error, '工作台助手退出异常'),
        })
        throw error
      }
      disposedCleanly = true
      publish({
        phase: 'unauthenticated',
        lease: null,
        tenantScopeLabel: null,
        helper: null,
        reason: null,
      })
    })
    const trackedRun = run.finally(() => {
      if (inFlightDispose === trackedRun) {
        inFlightDispose = null
      }
    })
    inFlightDispose = trackedRun
    operationQueue = trackedRun.catch(() => undefined)
    return trackedRun
  }

  function getState(): WorkbenchStateSnapshot {
    return {
      ...cloneSnapshot(),
      bundlePresent: exists(adapter.bundlePath),
    }
  }

  function subscribe(listener: (state: WorkbenchStateSnapshot) => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function getLastDisposedHelperBlockedCloudAttempts(): number | null {
    return adapter.lastDisposedBlockedCloudAttempts()
  }

  function getLastDisposedHelperEvidence(): OrcaDisposedHelperEvidence | null {
    return adapter.lastDisposedHelperEvidence()
  }

  return {
    bundlePath: adapter.bundlePath,
    getState,
    subscribe,
    syncAccount,
    syncRemoteFeatureEnabled,
    quiesce,
    suspendForQuit,
    resumeAfterAbortedQuit,
    retryMount,
    ping,
    getLastDisposedHelperBlockedCloudAttempts,
    getLastDisposedHelperEvidence,
    dispose,
  }
}

export type OrcaWorkbenchHost = ReturnType<typeof createOrcaWorkbenchHost>
