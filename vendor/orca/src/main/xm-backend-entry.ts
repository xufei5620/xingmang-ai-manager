import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type SyncDatabase from './sqlite/sync-database'
import {
  setAppEnvironment,
  type AppEnvironment,
  type AppPathName
} from '../shared/app-lifecycle/app-environment'
import { initOrcaProfilePaths, getOrcaProfileStateDatabaseFile } from './orca-profiles/profile-storage-paths'
import { initDataPath } from './persistence/loading-store/user-data-path'
import { openWritableProfileStateDatabase } from './persistence/profile-state/database/profile-state-database'
import {
  installXmDecloudNetworkGuard,
  type XmDecloudNetworkGuardHandle
} from './xm-decloud-guard'

export interface ParentPortMessageEvent {
  readonly data?: unknown
}

export interface ParentPortLike {
  on(event: 'message', listener: (event: ParentPortMessageEvent) => void): unknown
  postMessage(message: unknown): void
  start?: () => void
}

export interface BackendLeaseEnv {
  readonly siteId: 'xm' | 'api'
  readonly userId: number
  readonly sessionRevision: number
  readonly userDataPath: string
  readonly appVersion: string
  readonly packaged: boolean
}

export interface XmBackendStorageValidationOptions {
  readonly realpathSync?: (target: string) => string
  readonly nativeRealpathSync?: (target: string) => string
  readonly lstatSync?: (target: string, opts?: { bigint: true }) => fs.BigIntStats
  readonly statSync?: (target: string, opts?: { bigint: true }) => fs.BigIntStats
  readonly mkdirSync?: (target: string, opts?: fs.MakeDirectoryOptions) => void
  readonly readdirSync?: (target: string) => string[]
}

const DEFAULT_PROFILE_ID = 'default'
const TENANT_DB_RELATIVE_PATH = 'profiles/default/profile-state.db'
const COMPANION_FILE_PREFIX = 'profile-state.db'

function normalizedPathForCompare(value: string): string {
  const pathFlavor = process.platform === 'win32' ? path.win32 : path
  const resolved = pathFlavor.resolve(value).replace(/[\\/]$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function normalizedDarwinSystemAlias(value: string): string {
  for (const [alias, target] of [
    ['/var', '/private/var'],
    ['/tmp', '/private/tmp'],
    ['/etc', '/private/etc']
  ] as const) {
    if (value === alias || value.startsWith(`${alias}${path.sep}`)) {
      return `${target}${value.slice(alias.length)}`
    }
  }
  return value
}

function assertNotNetworkOrDevicePath(rawPath: string, label: string): void {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw new Error(`${label}必须为绝对路径`)
  }
  if (
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\0') ||
    trimmed.split(/[\\/]+/).includes('..')
  ) {
    throw new Error(`${label}不允许使用网络共享、设备前缀或相对跳转路径`)
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`${label}必须为绝对路径`)
  }
}

function expectedRealmDirForSite(siteId: 'xm' | 'api'): 'xm-account' | 'api-account' {
  return siteId === 'api' ? 'api-account' : 'xm-account'
}

function hasExpectedTenantSuffix(resolvedPath: string, siteId: 'xm' | 'api', userId: number): boolean {
  const expectedRealm = expectedRealmDirForSite(siteId)
  const expectedUserSegment = `user-${userId}`
  const segments = resolvedPath.split(/[\\/]+/).filter(Boolean)
  if (segments.length < 3) return false
  const tail = segments.slice(-3)
  return tail[0] === 'orca' && tail[1] === expectedRealm && tail[2] === expectedUserSegment
}

function sameLocalPathIdentity(
  left: string,
  right: string,
  ops: Required<XmBackendStorageValidationOptions>
): boolean {
  if (process.platform !== 'win32') {
    const l = normalizedPathForCompare(left)
    const r = normalizedPathForCompare(right)
    if (l === r) return true
    if (process.platform === 'darwin') {
      return normalizedDarwinSystemAlias(l) === normalizedDarwinSystemAlias(r)
    }
    return false
  }
  const sameStat = (a: fs.BigIntStats, b: fs.BigIntStats): boolean =>
    a.dev === b.dev && a.ino === b.ino && a.mode === b.mode
  const components = (value: string): string[] => {
    const resolved = path.win32.resolve(value)
    const parsedRoot = path.win32.parse(resolved).root
    const out = [parsedRoot]
    let cur = parsedRoot
    for (const seg of resolved.slice(parsedRoot.length).split(path.win32.sep).filter(Boolean)) {
      cur = path.win32.join(cur, seg)
      out.push(cur)
    }
    return out
  }
  const inspect = (value: string): { nativePath: string; stats: fs.BigIntStats } | null => {
    const nativePath = ops.nativeRealpathSync(value)
    let finalStats: fs.BigIntStats | null = null
    for (const comp of components(value)) {
      const before = ops.lstatSync(comp, { bigint: true })
      if (before.isSymbolicLink()) return null
      const deref = ops.statSync(comp, { bigint: true })
      const after = ops.lstatSync(comp, { bigint: true })
      if (after.isSymbolicLink() || !sameStat(before, deref) || !sameStat(before, after)) {
        return null
      }
      finalStats = after
    }
    return finalStats ? { nativePath, stats: finalStats } : null
  }
  try {
    const l = inspect(left)
    const r = inspect(right)
    return Boolean(
      l &&
        r &&
        sameStat(l.stats, r.stats) &&
        normalizedPathForCompare(l.nativePath) === normalizedPathForCompare(r.nativePath)
    )
  } catch {
    return false
  }
}

function assertExistingDirectoryNoReparse(
  dirPath: string,
  label: string,
  ops: Required<XmBackendStorageValidationOptions>
): void {
  const stats = ops.lstatSync(dirPath, { bigint: true })
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label}必须是普通目录（禁止符号链接或目录联接）`)
  }
  const realDir = ops.realpathSync(dirPath)
  if (!sameLocalPathIdentity(realDir, dirPath, ops)) {
    throw new Error(`${label}不能经过符号链接或目录联接`)
  }
}

function assertExistingAncestorsNoReparse(
  targetDir: string,
  label: string,
  ops: Required<XmBackendStorageValidationOptions>
): void {
  const resolved = path.resolve(targetDir)
  const parsed = path.parse(resolved)
  let current = parsed.root
  for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    try {
      ops.lstatSync(current, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw new Error(`${label}无法验证祖先路径组件`)
    }
    assertExistingDirectoryNoReparse(current, label, ops)
  }
}

function resolveFsOps(options: XmBackendStorageValidationOptions = {}): Required<XmBackendStorageValidationOptions> {
  return {
    realpathSync: options.realpathSync ?? ((t) => fs.realpathSync(t)),
    nativeRealpathSync:
      options.nativeRealpathSync ??
      ((t) => (typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(t) : fs.realpathSync(t))),
    lstatSync: options.lstatSync ?? ((t, opts) => fs.lstatSync(t, opts ?? { bigint: true })),
    statSync: options.statSync ?? ((t, opts) => fs.statSync(t, opts ?? { bigint: true })),
    mkdirSync: options.mkdirSync ?? ((t, opts) => {
      fs.mkdirSync(t, opts)
    }),
    readdirSync: options.readdirSync ?? ((t) => fs.readdirSync(t))
  }
}

function existsDirectoryWithOps(target: string, ops: Required<XmBackendStorageValidationOptions>): boolean {
  try {
    ops.lstatSync(target, { bigint: true })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export function verifySqliteCompanionFiles(
  databaseFile: string,
  options: XmBackendStorageValidationOptions = {}
): void {
  const ops = resolveFsOps(options)
  const dbDir = path.dirname(databaseFile)
  assertExistingDirectoryNoReparse(dbDir, 'Orca 租户数据库目录', ops)
  const realDbDir = normalizedPathForCompare(ops.realpathSync(dbDir))

  const fixedCandidates = new Set<string>([
    databaseFile,
    `${databaseFile}-wal`,
    `${databaseFile}-shm`,
    `${databaseFile}-journal`,
    `${databaseFile}.authority`
  ])
  for (const entry of ops.readdirSync(dbDir)) {
    if (entry.startsWith(COMPANION_FILE_PREFIX)) {
      fixedCandidates.add(path.join(dbDir, entry))
    }
  }

  for (const candidate of fixedCandidates) {
    let stats: fs.BigIntStats
    try {
      stats = ops.lstatSync(candidate, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw new Error('Orca 租户数据库文件无法校验')
    }
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== BigInt(1)) {
      throw new Error('Orca 租户数据库及伴随文件必须是单链接普通文件')
    }
    const realFile = ops.realpathSync(candidate)
    if (!sameLocalPathIdentity(realFile, candidate, ops)) {
      throw new Error('Orca 租户数据库及伴随文件禁止经过符号链接或联接')
    }
    if (normalizedPathForCompare(path.dirname(realFile)) !== realDbDir) {
      throw new Error('Orca 租户数据库文件越界')
    }
  }
}

export function assertTrustedTenantStorageAndPrepare(
  userDataPath: string,
  siteId: 'xm' | 'api',
  userId: number,
  options: XmBackendStorageValidationOptions = {}
): string {
  assertNotNetworkOrDevicePath(userDataPath, 'XM_ORCA_USER_DATA_PATH')
  const resolvedRoot = path.resolve(userDataPath)
  if (!hasExpectedTenantSuffix(resolvedRoot, siteId, userId)) {
    throw new Error('XM_ORCA_USER_DATA_PATH 租户作用域与当前账号站点/用户标识不匹配')
  }

  const ops = resolveFsOps(options)
  assertExistingAncestorsNoReparse(resolvedRoot, 'Orca 租户目录', ops)
  if (!existsDirectoryWithOps(resolvedRoot, ops)) {
    ops.mkdirSync(resolvedRoot, { recursive: true })
  }
  assertExistingDirectoryNoReparse(resolvedRoot, 'Orca 租户目录', ops)

  const realRoot = ops.realpathSync(resolvedRoot)
  const profilesDir = path.join(realRoot, 'profiles')
  ops.mkdirSync(profilesDir, { recursive: true })
  assertExistingDirectoryNoReparse(profilesDir, 'Orca profiles 目录', ops)

  const defaultProfileDir = path.join(profilesDir, DEFAULT_PROFILE_ID)
  ops.mkdirSync(defaultProfileDir, { recursive: true })
  assertExistingDirectoryNoReparse(defaultProfileDir, 'Orca 默认 Profile 目录', ops)

  const databaseFile = path.join(defaultProfileDir, `${COMPANION_FILE_PREFIX}`)
  verifySqliteCompanionFiles(databaseFile, ops)
  return databaseFile
}

export function parseBackendEnv(env: NodeJS.ProcessEnv = process.env): BackendLeaseEnv {
  const siteId = env.XM_ORCA_SITE_ID
  if (siteId !== 'xm' && siteId !== 'api') {
    throw new Error(`非法的 XM_ORCA_SITE_ID: ${String(siteId)}`)
  }
  const userId = Number(env.XM_ORCA_USER_ID)
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error(`非法的 XM_ORCA_USER_ID: ${String(env.XM_ORCA_USER_ID)}`)
  }
  const sessionRevision = Number(env.XM_ORCA_SESSION_REVISION)
  if (!Number.isInteger(sessionRevision) || sessionRevision < 0) {
    throw new Error(`非法的 XM_ORCA_SESSION_REVISION: ${String(env.XM_ORCA_SESSION_REVISION)}`)
  }
  const userDataPath = env.XM_ORCA_USER_DATA_PATH?.trim() ?? ''
  if (!userDataPath || !path.isAbsolute(userDataPath)) {
    throw new Error('XM_ORCA_USER_DATA_PATH 必须为绝对路径')
  }
  const appVersion = env.XM_ORCA_APP_VERSION?.trim() || '1.0.0-dev'
  const packaged = env.XM_ORCA_PACKAGED === '1'
  return {
    siteId,
    userId,
    sessionRevision,
    userDataPath: path.resolve(userDataPath),
    appVersion,
    packaged
  }
}

function createIsolatedBackendEnvironment(
  config: BackendLeaseEnv,
  willQuitHandlers: Array<() => void>,
  onExit: (code: number) => void
): AppEnvironment {
  return {
    getPath(name: AppPathName): string {
      switch (name) {
        case 'userData':
        case 'home':
        case 'appData':
          return config.userDataPath
        case 'logs':
          return path.join(config.userDataPath, 'logs')
        case 'downloads':
          return path.join(config.userDataPath, 'downloads')
        case 'temp':
          return os.tmpdir()
        case 'exe':
          return process.execPath
      }
    },
    getAppPath: () => __dirname,
    getVersion: () => config.appVersion,
    isPackaged: () => config.packaged,
    onWillQuit: (handler: () => void) => {
      willQuitHandlers.push(handler)
    },
    exit: (code = 0) => {
      onExit(code)
    },
    getAppMetrics: () => []
  }
}

function readParentPort(): ParentPortLike | null {
  const raw: unknown = Reflect.get(process, 'parentPort')
  if (
    raw &&
    typeof raw === 'object' &&
    typeof Reflect.get(raw, 'postMessage') === 'function' &&
    typeof Reflect.get(raw, 'on') === 'function'
  ) {
    return raw as ParentPortLike
  }
  return null
}

function sendControlMessage(parentPort: ParentPortLike | null, payload: unknown): void {
  if (parentPort) {
    parentPort.postMessage(payload)
    return
  }
  if (typeof process.send === 'function') {
    process.send(payload)
  }
}

export function startXmBackendProcess(): void {
  const guard: XmDecloudNetworkGuardHandle = installXmDecloudNetworkGuard()
  const config = parseBackendEnv(process.env)
  const startedAt = Date.now()
  const willQuitHandlers: Array<() => void> = []

  const verifiedDatabaseFile = assertTrustedTenantStorageAndPrepare(
    config.userDataPath,
    config.siteId,
    config.userId
  )

  let openedDb: SyncDatabase | null = null
  let schemaVersion = 0
  let shuttingDown = false
  const parentPort = readParentPort()

  const closeResources = (): void => {
    while (willQuitHandlers.length > 0) {
      const handler = willQuitHandlers.pop()
      try {
        handler?.()
      } catch {
        // Ignore teardown handler failures during exit
      }
    }
    if (openedDb) {
      try {
        openedDb.close()
      } catch {
        // Best-effort SQLite close during process exit
      }
      openedDb = null
    }
  }

  const exitCleanly = (code = 0): void => {
    if (shuttingDown) return
    shuttingDown = true
    closeResources()
    process.exit(code)
  }

  setAppEnvironment(createIsolatedBackendEnvironment(config, willQuitHandlers, exitCleanly))
  initDataPath()
  initOrcaProfilePaths()

  const databaseFile = getOrcaProfileStateDatabaseFile(DEFAULT_PROFILE_ID, config.userDataPath)
  if (normalizedPathForCompare(path.resolve(databaseFile)) !== normalizedPathForCompare(verifiedDatabaseFile)) {
    throw new Error('Orca 租户数据库计算路径与受信任目录不一致')
  }
  verifySqliteCompanionFiles(databaseFile)
  const opened = openWritableProfileStateDatabase(databaseFile, DEFAULT_PROFILE_ID)
  const activeDb = opened.db
  openedDb = activeDb
  try {
    verifySqliteCompanionFiles(databaseFile)
  } catch (error) {
    try {
      activeDb.close()
    } catch {
      // Ignore close error during validation rollback
    }
    openedDb = null
    throw error
  }
  const versionRow = activeDb.prepare('PRAGMA user_version').get()
  schemaVersion =
    versionRow && typeof versionRow === 'object' && 'user_version' in versionRow
      ? Number(Reflect.get(versionRow, 'user_version'))
      : 0

  const handleMessage = (rawMessage: unknown): void => {
    if (!rawMessage || typeof rawMessage !== 'object') return
    const type = Reflect.get(rawMessage, 'type')
    const requestId = Reflect.get(rawMessage, 'requestId')

    if (type === 'ping') {
      if (shuttingDown) return
      sendControlMessage(parentPort, {
        type: 'pong',
        requestId: typeof requestId === 'string' ? requestId : '',
        pid: process.pid,
        lease: {
          siteId: config.siteId,
          userId: config.userId,
          sessionRevision: config.sessionRevision
        },
        uptimeMs: Date.now() - startedAt,
        blockedCloudAttempts: guard.getBlockedAttempts().length,
        dbOpen: openedDb !== null,
        decloudActive: guard.isActive(),
        tenantStorageRelativePath: TENANT_DB_RELATIVE_PATH
      })
      return
    }

    if (type === 'shutdown') {
      if (shuttingDown) return
      shuttingDown = true
      closeResources()
      sendControlMessage(parentPort, {
        type: 'shutdown-ack',
        requestId: typeof requestId === 'string' ? requestId : '',
        blockedCloudAttempts: guard.getBlockedAttempts().length,
        decloudActive: guard.isActive()
      })
      setImmediate(() => process.exit(0))
      return
    }
  }

  if (parentPort) {
    parentPort.on('message', (event) => handleMessage(event?.data))
    parentPort.start?.()
  } else {
    process.on('message', handleMessage)
    process.on('disconnect', () => exitCleanly(0))
  }

  process.on('SIGTERM', () => exitCleanly(0))
  process.on('SIGINT', () => exitCleanly(0))

  sendControlMessage(parentPort, {
    type: 'ready',
    helperId: 'orca-backend',
    pid: process.pid,
    lease: {
      siteId: config.siteId,
      userId: config.userId,
      sessionRevision: config.sessionRevision
    },
    schemaVersion,
    decloudActive: guard.isActive(),
    dbOpen: openedDb !== null,
    blockedCloudAttempts: guard.getBlockedAttempts().length,
    tenantStorageRelativePath: TENANT_DB_RELATIVE_PATH
  })
}

const runningInUtilityPort = Boolean(readParentPort())
const isMainModule = typeof require !== 'undefined' && require.main === module

if (runningInUtilityPort || isMainModule) {
  try {
    startXmBackendProcess()
  } catch (error) {
    const parentPort = readParentPort()
    const message = error instanceof Error ? error.message : String(error)
    sendControlMessage(parentPort, { type: 'startup-error', message })
    process.exit(1)
  }
}
