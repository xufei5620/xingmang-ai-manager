import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  resolveBackupIdTime, type ConfigBackupAccountContext, type ConfigBackupStore,
  type ConfigRestoreGuard, type ConfigRestoreResult,
} from './backups'
import { readBoundedFileSync } from './bounded-file'
import { isActiveProviderId, type ActiveProviderId } from './catalog'
import { providerConfigRoot, type ProviderConfigRoots } from './codex-home'
import { codexDeepSeekConfigSnapshotName } from './config-files'
import { MAX_NATIVE_CONFIG_BYTES, providerConfigPaths } from './config-files-context'
import { sameLocalPathIdentity } from './path-identity'
import { resolveRelocatedPath } from './relocated-folders'
import { assertNoReparseComponents } from './safe-local-data'

/** Main-process only. This is evidence for comparison, never a source of write destinations. */
export interface WorkbenchConfigRestorePoint {
  readonly version: 1
  readonly provider: ActiveProviderId
  readonly root: string
  readonly preSaveBackupId: string
  readonly fingerprint: string
  readonly includeDeepSeekSnapshot?: true
}

interface WorkbenchConfigRestoreOptions {
  provider: ActiveProviderId
  backups: ConfigBackupStore
  providerRoots(): ProviderConfigRoots
  assertCurrent(): void
  env?(): NodeJS.ProcessEnv
}

const invalidPoint = '原配置恢复记录无效，已停止恢复。'
export const workbenchRestoreMessages = {
  changedRoot: '外部工具的配置目录已变化，请核对目录后重试。',
  changedConfig: '接入后配置或备份已变化，已停止恢复，请先核对当前配置。',
} as const
const { changedRoot, changedConfig } = workbenchRestoreMessages

function validBackupId(value: unknown): value is string {
  return typeof value === 'string'
    && /^\d{17}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
    && resolveBackupIdTime(value) !== null
}

function absoluteRoot(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32767 && !value.includes('\0')
    && path.isAbsolute(value) && path.resolve(value) === value && value !== path.parse(value).root
}

export function parseWorkbenchConfigRestorePoint(value: unknown): WorkbenchConfigRestorePoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== (Object.hasOwn(value, 'includeDeepSeekSnapshot') ? 6 : 5)
    || !['version', 'provider', 'root', 'preSaveBackupId', 'fingerprint'].every(key => Object.hasOwn(value, key))) {
    throw new Error(invalidPoint)
  }
  const { version, provider, root, preSaveBackupId, fingerprint } = value as Record<string, unknown>
  if (version !== 1 || !isActiveProviderId(provider) || !absoluteRoot(root) || !validBackupId(preSaveBackupId)
    || typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error(invalidPoint)
  if (Object.hasOwn(value, 'includeDeepSeekSnapshot')) {
    if (provider !== 'codex' || Reflect.get(value, 'includeDeepSeekSnapshot') !== true) throw new Error(invalidPoint)
    return { version, provider, root, preSaveBackupId, fingerprint, includeDeepSeekSnapshot: true }
  }
  return { version, provider, root, preSaveBackupId, fingerprint }
}

type WorkbenchRootOptions = Omit<WorkbenchConfigRestoreOptions, 'backups'>

/** Resolve the exact directory the CLI will use. Do not create anything for a preview. */
export function workbenchConfigTarget(options: WorkbenchRootOptions) {
  options.assertCurrent()
  const { provider } = options
  if (!isActiveProviderId(provider)) throw new Error(invalidPoint)
  const roots = options.providerRoots()
  if (!absoluteRoot(provider === 'codex' ? roots.codexHome : roots.userHome)) throw new Error(changedRoot)
  const sourceRoot = providerConfigRoot(provider, roots)
  // Claude's writer and backup store only support ~/.claude. Never silently
  // substitute that directory for a home selected by the external CLI.
  const env = options.env?.() ?? process.env
  const override = provider === 'claude' ? env.CLAUDE_CONFIG_DIR : provider === 'codex' ? env.CODEX_HOME : undefined
  if (override && (!path.isAbsolute(override) || path.resolve(override) !== sourceRoot)) throw new Error(changedRoot)
  const resolved = resolveRelocatedPath(sourceRoot)
  assertNoReparseComponents(resolved, '外部工具配置目录')
  let anchor = resolved
  let stats = fs.lstatSync(anchor, { bigint: true, throwIfNoEntry: false })
  while (!stats && path.dirname(anchor) !== anchor) {
    anchor = path.dirname(anchor)
    stats = fs.lstatSync(anchor, { bigint: true, throwIfNoEntry: false })
  }
  if (!stats?.isDirectory() || stats.isSymbolicLink()) throw new Error(changedRoot)
  const canonical = fs.realpathSync.native(anchor)
  const root = path.join(canonical, path.relative(anchor, resolved))
  if (!sameLocalPathIdentity(anchor, canonical) || !absoluteRoot(root) || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(root)) {
    throw new Error(changedRoot)
  }
  const exists = anchor === resolved
  const identity = JSON.stringify([sourceRoot, root, String(stats.dev), String(stats.ino), String(stats.birthtimeNs)])
  return { roots, sourceRoot, root, identity, exists }
}

function currentDirectory(options: WorkbenchRootOptions) {
  const target = workbenchConfigTarget(options)
  if (!target.exists) throw new Error(changedRoot)
  return target
}

export function workbenchFileVersion(file: string): string | null {
  return checkedFileVersion(file)
}

function checkedFileVersion(file: string, expected?: string): string | null {
  const stats = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stats && expected !== undefined) throw new Error(changedConfig)
  if (!stats) return null
  const bytes = readBoundedFileSync(file, MAX_NATIVE_CONFIG_BYTES, '外部工具配置文件')
  if (expected !== undefined && !bytes.equals(Buffer.from(expected, 'utf8'))) throw new Error(changedConfig)
  const after = fs.lstatSync(file, { bigint: true })
  if (stats.dev !== after.dev || stats.ino !== after.ino || stats.size !== after.size
    || stats.mtimeNs !== after.mtimeNs || stats.ctimeNs !== after.ctimeNs || after.nlink !== 1n) throw new Error(changedConfig)
  // A failed transaction moves the same file back. That changes ctime on
  // rename, so check it during a read but do not invalidate a completed undo.
  return createHash('sha256')
    .update([stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.birthtimeNs, stats.mode, stats.uid, stats.gid].join(':') + '\0')
    .update(bytes).digest('hex')
}

interface WorkbenchWriteProof {
  expected: ReadonlyMap<string, string>
  backupVersion: string
}

function checkedSnapshot(
  options: WorkbenchConfigRestoreOptions,
  preSaveBackupId: string,
  expectedRoot?: string,
  includeDeepSeekSnapshot = false,
  proof?: WorkbenchWriteProof,
) {
  if (!validBackupId(preSaveBackupId)) throw new Error(invalidPoint)
  const { provider, backups } = options
  const { roots, root, sourceRoot, identity } = currentDirectory(options)
  if (expectedRoot !== undefined && root !== expectedRoot) throw new Error(changedRoot)
  const versions = new Map<string, string | null>()
  const paths = [...providerConfigPaths(provider, roots)]
  if (includeDeepSeekSnapshot) {
    if (provider !== 'codex') throw new Error(invalidPoint)
    paths.push(path.join(sourceRoot, codexDeepSeekConfigSnapshotName))
  }
  // Validate the very same bytes we fingerprint. A preceding check alone
  // could admit an unrelated edit into the new undo record.
  if (proof && proof.expected.size !== paths.length) throw new Error(changedConfig)
  for (const file of paths) {
    const target = resolveRelocatedPath(file)
    const expected = proof?.expected.get(path.join(root, path.basename(file)))
    if (proof && expected === undefined) throw new Error(changedConfig)
    versions.set(target, checkedFileVersion(target, expected))
  }
  if (![...versions.values()].some(version => version !== null)) throw new Error(changedConfig)
  const preSaveFingerprint = backups.preSaveFingerprint(preSaveBackupId, provider, sourceRoot, includeDeepSeekSnapshot)
  if (proof && preSaveFingerprint !== proof.backupVersion) throw new Error(changedConfig)
  const fingerprint = createHash('sha256').update(JSON.stringify([identity, preSaveFingerprint, [...versions]])).digest('hex')
  const point: WorkbenchConfigRestorePoint = {
    version: 1, provider, root, preSaveBackupId, fingerprint,
    ...(includeDeepSeekSnapshot ? { includeDeepSeekSnapshot: true } : {}),
  }
  const guard: ConfigRestoreGuard = {
    provider, sourceRoot, preSaveFingerprint, includeDeepSeekSnapshot,
    assertCurrent() {
      if (currentDirectory(options).identity !== identity) throw new Error(changedRoot)
    },
    assertFileVersion(targetPath) {
      if (!versions.has(targetPath) || versions.get(targetPath) !== workbenchFileVersion(targetPath)) throw new Error(changedConfig)
    },
  }
  guard.assertCurrent()
  return { point, guard }
}

/** Caller owns serializeConfigWrite through the successful write and capture. */
export function captureWorkbenchConfigRestore(
  options: WorkbenchConfigRestoreOptions & { preSaveBackupId: string; includeDeepSeekSnapshot?: boolean; proof?: WorkbenchWriteProof },
): WorkbenchConfigRestorePoint {
  return checkedSnapshot(options, options.preSaveBackupId, undefined, options.includeDeepSeekSnapshot, options.proof).point
}

type WorkbenchRestoreRequest = WorkbenchConfigRestoreOptions & { point: unknown }

function checkedRestore(options: WorkbenchRestoreRequest) {
  const point = parseWorkbenchConfigRestorePoint(options.point)
  if (point.provider !== options.provider) throw new Error(invalidPoint)
  const current = checkedSnapshot(options, point.preSaveBackupId, point.root, point.includeDeepSeekSnapshot)
  if (point.fingerprint !== current.point.fingerprint) throw new Error(changedConfig)
  return current
}

/** Read-only. A preview guard must never authorize a write after consent or a queue wait. */
export function assertWorkbenchConfigRestorable(options: WorkbenchRestoreRequest): void {
  checkedRestore(options)
}

/** Called under the same write queue. The backup store rechecks at each commit, including retries. */
export function restoreWorkbenchConfig(
  options: WorkbenchRestoreRequest & {
    context?: ConfigBackupAccountContext | null
    retirePoint?: () => undefined
  },
): ConfigRestoreResult {
  const { point, guard } = checkedRestore(options)
  return options.backups.restore(point.preSaveBackupId, options.context, { ...guard, commit: options.retirePoint })
}
