import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { readBoundedFileSync, readBoundedUtf8FileSync } from './bounded-file'
import { readDirectoryEntriesSync } from './bounded-directory'
import { isProviderId, isRetiredProviderId, type ProviderId } from './catalog'
import { isCodexAuthBroken } from './cli-config-health'
import { providerConfigRoot, type ProviderConfigRoots } from './codex-home'
import { classifyCodexConfigProfile, codexDeepSeekConfigSnapshotName, codexLegacyProfileSelected, inspectProviderConfig, providerConfigPaths } from './config-files'
import { assertSafeConfigPath, isJsonRecord, withoutByteOrderMark } from './config-files-context'
import { noteToolConfigWrite } from './config-read-cache'
import { installedPackageSite } from './installed-package-site'
import { accountSiteFor, type PackageSite } from './package-site'
import { resolveRelocatedPath } from './relocated-folders'
import { assertNoReparseComponents, ensureSafeDataDirectory, renameWithTransientRetrySync } from './safe-local-data'
import { measureDirectoryBytes } from './storage-usage'
import { removeTreeSync } from './remove-tree'

export type ConfigBackupReason = 'manual' | 'pre-save' | 'pre-restore'

export interface ConfigBackupFile {
  targetRelativePath: string
  backupRelativePath: string | null
  existed: boolean
  size: number
  sha256: string | null
}

export type ConfigBackupRootKind = 'user-home' | 'codex-home'

export interface ConfigBackupManifestV1 {
  version: 1
  id: string
  provider: ProviderId
  reason: ConfigBackupReason
  createdAt: string
  files: ConfigBackupFile[]
}

export interface ConfigBackupFileV2 extends ConfigBackupFile {
  targetRoot: ConfigBackupRootKind
}

/**
 * 备份那一刻配置里那把 Key 的归属。`digest` 是 Key 的 SHA-256：同目录的备份文件
 * 本来就存着 Key 明文，多存一份摘要不增加暴露面。Codex 还要核对生效的来源。
 * `accountId` / `accountName` 只在那把 Key 正是当时登录账号由本软件
 * 签发的那把时才记，缺省 = 不知道是谁的。旧版本读到这个字段会直接忽略。
 */
export interface ConfigBackupKeyRecord {
  digest: string | null
  accountId?: string
  accountName?: string
}

export interface ConfigBackupManifestV2 {
  version: 2
  id: string
  provider: ProviderId
  reason: ConfigBackupReason
  createdAt: string
  files: ConfigBackupFileV2[]
  key?: ConfigBackupKeyRecord
  /** 原地撤销和 DeepSeek 过渡备份的只读预览校验目录身份。普通迁移不要求这一项，清单不存绝对路径。 */
  sourceRootDigest?: string
}

export type ConfigBackupManifest = ConfigBackupManifestV1 | ConfigBackupManifestV2

/**
 * `current` = 当前账号由本软件签发的那把；`other` = 别的 Key（确认是本包同站账号时
 * 带上 `keyAccountName`）；`none` = 备份里没有 Key；`unknown` = 旧备份没记，或者
 * 没登录又说不出是谁的。
 */
export type ConfigBackupKeyOwnership = 'current' | 'other' | 'none' | 'unknown'

type CheckBackupOwner = (owner: ConfigBackupKeyOwnership) => void

export interface ConfigBackupPruneResult {
  removed: number
  /** 认得、但这次没删掉的（被占用、没权限、校验不过）。 */
  failed: number
  freedBytes: number
}

export interface ConfigBackupSummary {
  id: string
  provider: ProviderId | null
  reason: ConfigBackupReason | null
  createdAt: string | null
  fileCount: number
  existingFileCount: number
  totalSize: number
  valid: boolean
  error: string | null
  /** 缺省 = 旧行为（不标归属）。只有账号名，从不带 Key 或摘要（I3）。 */
  keyOwnership?: ConfigBackupKeyOwnership
  keyAccountName?: string | null
}

/**
 * 列表 / 预览 / 创建时由调用方（ipc.ts）按当前登录态读好传进来。`keyDigests`
 * 是本软件替这个账号签发过的 Key 的摘要；备份库本身不碰账号与 Key 缓存。
 */
export interface ConfigBackupAccountContext {
  accountId: string
  accountName: string
  keyDigests: ReadonlySet<string>
}

export interface ConfigBackupPreview extends ConfigBackupSummary {
  files: ConfigBackupFile[]
}

export interface ConfigRestoreResult {
  provider: ProviderId
  restoredBackupId: string
  preRestoreBackupId: string
  restoredFiles: string[]
  removedFiles: string[]
}

export interface ConfigBackupHooks {
  beforeBackupFile?: (targetPath: string, index: number) => void
  beforeRestoreCommit?: (targetPath: string, index: number) => void
}

interface ConfigBackupOrigin {
  provider: ProviderId
  sourceRoot: string
  includeDeepSeekSnapshot?: boolean
  /** Only undoing a restore of a DeepSeek switch reads a pre-restore. Everything else starts from a pre-save. */
  reason?: 'pre-restore'
}

type BackupAccess = 'read-only' | 'restore' | ConfigBackupOrigin

/** Only the in-place undo path opts in. Ordinary backup migration remains root-relative. */
export interface ConfigRestoreGuard extends ConfigBackupOrigin {
  preSaveFingerprint: string
  assertCurrent(): void
  assertFileVersion(targetPath: string): void
  /** Retire the undo record only when every file is verified and rollback is still possible. */
  commit?(): undefined
}

export interface ConfigBackupStoreOptions {
  userDataDirectory: string
  providerRoots?: ProviderConfigRoots
  // Legacy callers still provide one home. It implies the historical ~/.codex root.
  homeDirectory?: string
  now?: () => Date
  hooks?: ConfigBackupHooks
}

interface ValidatedBackup {
  directory: string
  manifest: ConfigBackupManifest
  targets: Array<ConfigBackupFile & {
    targetPath: string
    backupPath: string | null
    rootDirectory: string
  }>
}

interface RestorePlan {
  rootDirectory: string
  targetPath: string
  desiredExisted: boolean
  desiredSize: number
  desiredSha256: string | null
  backupPath: string | null
  temporaryPath: string | null
  temporarySnapshot: fs.BigIntStats | null
  rollbackPath: string
  rollbackCreated: boolean
  rollbackSnapshot: fs.BigIntStats | null
  previousSnapshot: fs.BigIntStats | null
  committedSnapshot: fs.BigIntStats | null | undefined
}

const BACKUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
// prune 的 200 条配额只统计 backupId() 产出的目录；宽松的 BACKUP_ID_PATTERN 会把
// corrupt-manifest 之类的字母目录也计入配额且永不清理，挤掉真实备份。
const RETAINED_BACKUP_ID_PATTERN = /^\d{17}-[0-9a-f-]{36}$/i
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_BACKUP_FILE_BYTES = 2 * 1024 * 1024
const MAX_BACKUP_ENTRIES = 2_000
// 低于 MAX_BACKUP_ENTRIES，保证目录不会增长到 list() 永久不可用。
export const MAX_RETAINED_BACKUPS = 200
const STALE_TEMPORARY_PATTERN = /^\..*\.tmp$/
const BACKUP_REASONS: readonly ConfigBackupReason[] = ['manual', 'pre-save', 'pre-restore']
const MAX_ACCOUNT_ID_LENGTH = 256
const MAX_ACCOUNT_NAME_LENGTH = 128

export function apiKeyDigest(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex')
}

/** 备份那一刻的归属只看 Key 本身：同一把 Key 在当时账号的签发名单里，才记账号。 */
export function buildBackupKeyRecord(
  apiKey: string,
  context: ConfigBackupAccountContext | null | undefined,
): ConfigBackupKeyRecord {
  if (!apiKey) return { digest: null }
  const digest = apiKeyDigest(apiKey)
  if (!context || !context.keyDigests.has(digest)) return { digest }
  return {
    digest,
    accountId: context.accountId.slice(0, MAX_ACCOUNT_ID_LENGTH),
    accountName: context.accountName.slice(0, MAX_ACCOUNT_NAME_LENGTH),
  }
}

// 两个包共用备份目录。只有 backup-account-context.ts 写出的本站账号标识才能显示名字，退出后也一样。
function isBackupAccountForPackage(accountId: string | undefined, packageSite: PackageSite): boolean {
  if (!accountId) return false
  try {
    const owner: unknown = JSON.parse(accountId)
    return Array.isArray(owner) && owner.length === 2 && Number.isSafeInteger(owner[1]) && owner[1] > 0
      && accountId === JSON.stringify([accountSiteFor(packageSite), owner[1]])
  } catch {
    return false
  }
}

export function classifyBackupKey(
  record: ConfigBackupKeyRecord | undefined,
  context: ConfigBackupAccountContext | null | undefined,
  packageSite: PackageSite = installedPackageSite,
): { keyOwnership: ConfigBackupKeyOwnership, keyAccountName: string | null } {
  if (!record) return { keyOwnership: 'unknown', keyAccountName: null }
  if (record.digest === null) return { keyOwnership: 'none', keyAccountName: null }
  if (context?.keyDigests.has(record.digest)) return { keyOwnership: 'current', keyAccountName: null }
  // 记下来的是同一个账号、但名单里已经没有这把 Key（被删掉或换过）：说它是
  // 「当前账号的」会让用户恢复出一把已经作废的 Key，所以不带账号名。
  if (record.accountName && record.accountId !== context?.accountId) {
    const showName = isBackupAccountForPackage(record.accountId, packageSite)
      && (!context || isBackupAccountForPackage(context.accountId, packageSite))
    return { keyOwnership: 'other', keyAccountName: showName ? record.accountName : null }
  }
  return { keyOwnership: context ? 'other' : 'unknown', keyAccountName: null }
}

function parseKeyRecord(value: unknown): ConfigBackupKeyRecord | undefined {
  // 这个字段只用来显示，坏了就当旧备份没记，不能让整份备份变成「校验失败」。
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  if (input.digest === null) return { digest: null }
  if (typeof input.digest !== 'string' || !SHA256_PATTERN.test(input.digest)) return undefined
  const record: ConfigBackupKeyRecord = { digest: input.digest }
  if (
    typeof input.accountId === 'string' && input.accountId && input.accountId.length <= MAX_ACCOUNT_ID_LENGTH
    && typeof input.accountName === 'string' && input.accountName.trim()
    && input.accountName.length <= MAX_ACCOUNT_NAME_LENGTH
  ) {
    record.accountId = input.accountId
    record.accountName = input.accountName.trim()
  }
  return record
}

function normalizedPathKey(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function requireSafeId(value: string): string {
  if (!BACKUP_ID_PATTERN.test(value)) throw new Error('备份 ID 格式错误')
  return value
}

function requireSafeRelativePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.includes('\0')) {
    throw new Error(`${label}格式错误`)
  }
  const normalized = value.replaceAll('\\', '/')
  if (
    path.posix.isAbsolute(normalized)
    || path.win32.isAbsolute(value)
    || normalized.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error(`${label}不是安全的相对路径`)
  }
  return normalized
}

function relativeToRoot(targetPath: string, rootDirectory: string): string {
  const relative = path.relative(path.resolve(rootDirectory), path.resolve(targetPath))
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('配置目标不在指定根目录内')
  }
  return requireSafeRelativePath(relative.split(path.sep).join('/'), '配置目标')
}

function rootKindForProvider(provider: ProviderId): ConfigBackupRootKind {
  return provider === 'codex' ? 'codex-home' : 'user-home'
}

function rootForKind(kind: ConfigBackupRootKind, roots: ProviderConfigRoots): string {
  return kind === 'codex-home' ? roots.codexHome : roots.userHome
}

function rootRelativeTargetKey(kind: ConfigBackupRootKind, relativePath: string): string {
  return `${kind}:${normalizedPathKey(relativePath)}`
}

function assertSafeTargetPath(targetPath: string, rootDirectory: string): void {
  const root = path.resolve(rootDirectory)
  const target = path.resolve(targetPath)
  if (normalizedPathKey(target) === normalizedPathKey(root) || !isPathInside(target, root)) {
    throw new Error('配置目标越过 Provider 根目录')
  }
  assertNoReparseComponents(root, 'Provider 配置根目录')
  assertNoReparseComponents(target, '配置目标')
}

function backupRoot(userDataDirectory: string): string {
  if (!userDataDirectory.trim() || userDataDirectory.includes('\0')) throw new Error('userData 目录格式错误')
  return path.join(path.resolve(userDataDirectory), 'backups')
}

function backupDirectory(userDataDirectory: string, id: string): string {
  return path.join(backupRoot(userDataDirectory), requireSafeId(id))
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readBoundedFileSync(filePath, MAX_BACKUP_FILE_BYTES, '备份文件')).digest('hex')
}

function writeDurableJson(filePath: string, value: unknown): void {
  const descriptor = fs.openSync(filePath, 'wx', 0o600)
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8' })
    fs.fsyncSync(descriptor)
  } finally {
    fs.closeSync(descriptor)
  }
}

function copyDurable(sourcePath: string, targetPath: string): void {
  fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL)
  fs.chmodSync(targetPath, 0o600)
  const descriptor = fs.openSync(targetPath, 'r+')
  try {
    fs.fsyncSync(descriptor)
  } finally {
    fs.closeSync(descriptor)
  }
}

function removeIfPresent(filePath: string, recursiveDirectory = false): void {
  try {
    const stats = fs.lstatSync(filePath)
    if (stats.isDirectory() && !stats.isSymbolicLink() && !recursiveDirectory) {
      throw new Error(`拒绝将备份文件清理扩大为目录删除：${filePath}`)
    }
    if (recursiveDirectory) removeTreeSync(filePath)
    else fs.rmSync(filePath, { force: false })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function assertRegularFile(filePath: string, label: string): fs.Stats {
  const stats = fs.lstatSync(filePath)
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) throw new Error(`${label}必须是单链接普通文件`)
  return stats
}

function assertBackupFileMatches(filePath: string, size: number, sha256: string): void {
  assertNoReparseComponents(filePath, '备份文件')
  const stats = assertRegularFile(filePath, '备份文件')
  if (stats.size !== size || sha256File(filePath) !== sha256) {
    throw new Error('备份文件已损坏或被篡改')
  }
}

function fileSnapshotIfPresent(filePath: string, label: string): fs.BigIntStats | null {
  try {
    const stats = fs.lstatSync(filePath, { bigint: true })
    if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1n) throw new Error(`${label}必须是单链接普通文件`)
    return stats
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function sameFileSnapshot(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return sameFileContentIdentity(left, right)
    && left.ctimeNs === right.ctimeNs
}

function sameFileContentIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.nlink === right.nlink
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
}

function assertFileMatchesSnapshot(
  filePath: string,
  snapshot: fs.BigIntStats,
  label: string,
): fs.BigIntStats {
  const current = fileSnapshotIfPresent(filePath, label)
  if (!current || !sameFileSnapshot(current, snapshot)) {
    throw new Error(`${label}在恢复期间发生变化`)
  }
  return current
}

function assertPathAbsent(filePath: string, label: string): void {
  try {
    fs.lstatSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  throw new Error(`${label}在恢复期间发生变化`)
}

interface AllowedTarget {
  targetPath: string
  rootDirectory: string
}

function v2AllowedTargetMap(
  provider: ProviderId,
  roots: ProviderConfigRoots,
): Map<string, AllowedTarget> {
  const inspection = inspectProviderConfig(provider, roots)
  const targetRoot = rootKindForProvider(provider)
  const manifestRoot = rootForKind(targetRoot, roots)
  const providerRoot = providerConfigRoot(provider, roots)
  const result = new Map<string, AllowedTarget>()
  for (const file of inspection.files) {
    const relative = relativeToRoot(file.path, manifestRoot)
    assertSafeTargetPath(file.path, providerRoot)
    result.set(rootRelativeTargetKey(targetRoot, relative), {
      targetPath: path.resolve(file.path),
      rootDirectory: path.resolve(providerRoot),
    })
  }
  return result
}

function v1AllowedTargetMap(
  provider: ProviderId,
  roots: ProviderConfigRoots,
): Map<string, AllowedTarget> {
  const historicalRoots = {
    userHome: roots.userHome,
    codexHome: path.join(roots.userHome, '.codex'),
  }
  const inspection = inspectProviderConfig(provider, historicalRoots)
  const providerRoot = providerConfigRoot(provider, historicalRoots)
  const result = new Map<string, AllowedTarget>()
  for (const file of inspection.files) {
    const relative = relativeToRoot(file.path, historicalRoots.userHome)
    assertSafeTargetPath(file.path, providerRoot)
    result.set(normalizedPathKey(relative), {
      targetPath: path.resolve(file.path),
      rootDirectory: path.resolve(providerRoot),
    })
  }
  return result
}

function requireBackupRootKind(value: unknown): ConfigBackupRootKind {
  if (value !== 'user-home' && value !== 'codex-home') {
    throw new Error('配置目标根目录无效')
  }
  return value
}

function parseManifestValue(value: unknown): ConfigBackupManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('备份清单必须是 JSON 对象')
  const input = value as Record<string, unknown>
  if (input.version !== 1 && input.version !== 2) throw new Error('备份清单版本不受支持')
  const version = input.version
  if (typeof input.id !== 'string') throw new Error('备份清单缺少 ID')
  const id = requireSafeId(input.id)
  if (!isProviderId(input.provider)) throw new Error('备份清单的工具类型无效')
  if (!BACKUP_REASONS.includes(input.reason as ConfigBackupReason)) throw new Error('备份原因无效')
  if (typeof input.createdAt !== 'string' || !Number.isFinite(Date.parse(input.createdAt))) {
    throw new Error('备份时间无效')
  }
  if (!Array.isArray(input.files) || input.files.length > 16) throw new Error('备份文件列表无效')

  const targets = new Set<string>()
  const sources = new Set<string>()
  const files = input.files.map((entry, index): ConfigBackupFile | ConfigBackupFileV2 => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`备份文件 ${index + 1} 无效`)
    const item = entry as Record<string, unknown>
    const targetRelativePath = requireSafeRelativePath(item.targetRelativePath, '配置目标')
    const targetRoot = version === 2 ? requireBackupRootKind(item.targetRoot) : null
    const targetKey = targetRoot
      ? rootRelativeTargetKey(targetRoot, targetRelativePath)
      : normalizedPathKey(targetRelativePath)
    if (targets.has(targetKey)) throw new Error('备份清单包含重复配置目标')
    targets.add(targetKey)
    if (typeof item.existed !== 'boolean') throw new Error('备份文件 existed 无效')
    if (!Number.isSafeInteger(item.size) || (item.size as number) < 0) throw new Error('备份文件 size 无效')
    if ((item.size as number) > MAX_BACKUP_FILE_BYTES) {
      throw new Error('备份文件超过 2048 KB 安全上限')
    }

    if (!item.existed) {
      if (item.backupRelativePath !== null || item.sha256 !== null || item.size !== 0) {
        throw new Error('不存在文件的备份元数据不一致')
      }
      const file: ConfigBackupFile = {
        targetRelativePath,
        backupRelativePath: null,
        existed: false,
        size: 0,
        sha256: null,
      }
      return targetRoot ? { ...file, targetRoot } : file
    }

    const backupRelativePath = requireSafeRelativePath(item.backupRelativePath, '备份文件路径')
    if (!backupRelativePath.startsWith('files/')) throw new Error('备份文件必须位于 files 目录')
    const sourceKey = normalizedPathKey(backupRelativePath)
    if (sources.has(sourceKey)) throw new Error('备份清单包含重复文件')
    sources.add(sourceKey)
    if (typeof item.sha256 !== 'string' || !SHA256_PATTERN.test(item.sha256)) {
      throw new Error('备份文件 SHA-256 无效')
    }
    const file: ConfigBackupFile = {
      targetRelativePath,
      backupRelativePath,
      existed: true,
      size: item.size as number,
      sha256: item.sha256,
    }
    return targetRoot ? { ...file, targetRoot } : file
  })
  const common = {
    id,
    provider: input.provider,
    reason: input.reason as ConfigBackupReason,
    createdAt: new Date(input.createdAt).toISOString(),
  }
  if (version === 1) return { version, ...common, files: files as ConfigBackupFile[] }
  const key = parseKeyRecord(input.key)
  const sourceRootDigest = typeof input.sourceRootDigest === 'string' && SHA256_PATTERN.test(input.sourceRootDigest)
    ? input.sourceRootDigest : undefined
  return {
    version, ...common, files: files as ConfigBackupFileV2[], ...(key ? { key } : {}),
    ...(sourceRootDigest ? { sourceRootDigest } : {}),
  }
}

function readManifest(directory: string): ConfigBackupManifest {
  const manifestPath = path.join(directory, 'manifest.json')
  const stats = assertRegularFile(manifestPath, '备份清单')
  if (stats.size > MAX_MANIFEST_BYTES) throw new Error('备份清单过大')
  let parsed: unknown
  try {
    parsed = JSON.parse(readBoundedUtf8FileSync(
      manifestPath,
      MAX_MANIFEST_BYTES,
      '备份清单',
    )) as unknown
  } catch {
    throw new Error('备份清单不是有效 JSON')
  }
  return parseManifestValue(parsed)
}

function validateBackupDirectory(userDataDirectory: string, id: string): string {
  const root = backupRoot(userDataDirectory)
  ensureSafeDataDirectory(root, '配置备份目录')
  const directory = backupDirectory(userDataDirectory, id)
  if (!isPathInside(directory, root)) throw new Error('备份路径越界')
  assertNoReparseComponents(directory, '配置备份目录')
  const directoryStats = fs.lstatSync(directory)
  if (directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) throw new Error('备份目录无效')
  return directory
}

function allowedBackupTargets(
  manifest: ConfigBackupManifest,
  roots: ProviderConfigRoots,
  access: BackupAccess,
): Map<string, AllowedTarget> {
  if (typeof access !== 'string') return originalSnapshotTargets(manifest, roots, access, access.reason ?? 'pre-save')
  if (manifest.version === 1) return v1AllowedTargetMap(manifest.provider, roots)
  // A transition manifest can identify its extra file for display only. It must
  // never grant ordinary restore the right to overwrite or remove that file.
  if (access === 'read-only' && manifest.provider === 'codex'
    && (manifest.reason === 'pre-save' || manifest.reason === 'pre-restore')
    && manifest.files.some(file => file.targetRelativePath === codexDeepSeekConfigSnapshotName)) {
    const targets = originalSnapshotTargets(manifest, roots, {
      provider: 'codex', sourceRoot: roots.codexHome, includeDeepSeekSnapshot: true,
    }, manifest.reason)
    // Keep the live-file checks that ordinary previews get from inspectProviderConfig.
    for (const { targetPath, rootDirectory } of targets.values()) assertSafeConfigPath(targetPath, rootDirectory, 'file')
    return targets
  }
  return v2AllowedTargetMap(manifest.provider, roots)
}

// list() 高频调用，只做清单与存在性校验；SHA-256 留给 inspect()/restore()，避免同步全量哈希阻塞。
function validateBackupManifest(
  userDataDirectory: string,
  roots: ProviderConfigRoots,
  id: string,
  access: BackupAccess,
): ValidatedBackup {
  const directory = validateBackupDirectory(userDataDirectory, id)
  const manifest = readManifest(directory)
  if (manifest.id !== id) throw new Error('备份清单 ID 与目录不一致')
  if (
    manifest.version === 1
    && manifest.provider === 'codex'
    && normalizedPathKey(roots.codexHome) !== normalizedPathKey(path.join(roots.userHome, '.codex'))
  ) {
    throw new Error('旧版 Codex 备份仅可在默认 ~/.codex 根目录手动恢复')
  }
  const allowed = allowedBackupTargets(manifest, roots, access)
  const targets = manifest.files.map((file) => {
    const targetKey = manifest.version === 1
      ? normalizedPathKey(file.targetRelativePath)
      : rootRelativeTargetKey((file as ConfigBackupFileV2).targetRoot, file.targetRelativePath)
    const allowedTarget = allowed.get(targetKey)
    if (!allowedTarget) throw new Error('备份清单包含未授权的配置目标')
    const { targetPath, rootDirectory } = allowedTarget
    assertSafeTargetPath(targetPath, rootDirectory)
    if (!file.existed) return { ...file, targetPath, backupPath: null, rootDirectory }

    const backupPath = path.resolve(directory, ...file.backupRelativePath!.split('/'))
    if (!isPathInside(backupPath, path.join(directory, 'files'))) throw new Error('备份文件路径越界')
    assertNoReparseComponents(backupPath, '备份文件')
    const stats = assertRegularFile(backupPath, '备份文件')
    if (stats.size !== file.size) throw new Error('备份文件已损坏或被篡改')
    return { ...file, targetPath, backupPath, rootDirectory }
  })
  return { directory, manifest, targets }
}

function validateBackup(
  userDataDirectory: string,
  roots: ProviderConfigRoots,
  id: string,
  access: BackupAccess,
): ValidatedBackup {
  const validated = validateBackupManifest(userDataDirectory, roots, id, access)
  for (const target of validated.targets) {
    if (target.backupPath) {
      assertBackupFileMatches(target.backupPath, target.size, target.sha256!)
    }
  }
  return validated
}

// A new external CLI home may not exist yet. Bind both the lexical and the
// resolved paths even then. If it exists also bind its identity across renames.
function sourceRootDigest(root: string, missing = false): string {
  const resolved = resolveRelocatedPath(root)
  const stats = missing ? undefined : fs.lstatSync(resolved, { bigint: true, throwIfNoEntry: false })
  const identity = stats ? [String(stats.dev), String(stats.ino), String(stats.birthtimeNs)] : null
  return createHash('sha256').update(JSON.stringify([root, resolved, identity])).digest('hex')
}

// Never ask the migration mapper to discover targets under a potentially new
// home. Verify the original root first and require the complete fixed file set.
function originalSnapshotTargets(
  manifest: ConfigBackupManifest,
  roots: ProviderConfigRoots,
  { provider, sourceRoot, includeDeepSeekSnapshot }: ConfigBackupOrigin,
  reason: 'pre-save' | 'pre-restore',
): Map<string, AllowedTarget> {
  if (manifest.version !== 2 || manifest.provider !== provider || manifest.reason !== reason
    || sourceRoot !== providerConfigRoot(provider, roots)
    || (manifest.sourceRootDigest !== sourceRootDigest(sourceRoot)
      && (manifest.files.some(file => file.existed) || manifest.sourceRootDigest !== sourceRootDigest(sourceRoot, true)))) {
    throw new Error('原配置备份与接入时的工具或目录不一致，已停止恢复。')
  }
  const paths = providerConfigPaths(provider, roots)
  if (includeDeepSeekSnapshot) {
    if (provider !== 'codex') throw new Error('快照与工具不符。')
    paths.push(path.join(sourceRoot, codexDeepSeekConfigSnapshotName))
  }
  const kind = rootKindForProvider(provider)
  const manifestRoot = rootForKind(kind, roots)
  if (manifest.files.length !== paths.length || manifest.files.some((file, i) =>
    file.targetRoot !== kind || file.targetRelativePath !== relativeToRoot(paths[i], manifestRoot))) {
    throw new Error('原配置备份中的文件列表不一致，已停止恢复。')
  }
  return new Map(paths.map((targetPath, i) => [
    rootRelativeTargetKey(kind, manifest.files[i].targetRelativePath), { targetPath, rootDirectory: sourceRoot },
  ]))
}

/** 切换来源时存下的文件跟现在的对不上，不能放回去。现在的设置没有动过。 */
export class DeepSeekRestoreChangedError extends Error {
  constructor() {
    super('Codex 的来源或 DeepSeek 设置后来又改过，无法还原这份备份。当前设置没有改动。')
  }
}

function readCodexBytes(file: string, sha256?: string | null): Buffer {
  const bytes = readBoundedFileSync(file, MAX_BACKUP_FILE_BYTES, '备份文件')
  if (sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== sha256) throw new DeepSeekRestoreChangedError()
  return bytes
}

function readCodexProfile(file: string, sha256?: string | null) {
  const bytes = readCodexBytes(file, sha256)
  if (!isUtf8(bytes)) throw new DeepSeekRestoreChangedError()
  const text = withoutByteOrderMark(bytes.toString('utf8'))
  try {
    const parsed = TOML.parse(text)
    return { text, parsed, profile: classifyCodexConfigProfile(parsed, '') }
  } catch {
    // TOML errors can quote the customer's configuration.
    throw new DeepSeekRestoreChangedError()
  }
}

// Keep in step with carriesCodexProviderCredentials in config-files.ts. Never resolve
// an environment variable or execute a provider's auth command to infer ownership.
function usesCodexAuthFile(config: Record<string, unknown>): boolean {
  if (codexLegacyProfileSelected(config)
    || (config.cli_auth_credentials_store !== undefined && config.cli_auth_credentials_store !== 'file')
    || (config.forced_login_method !== undefined && config.forced_login_method !== 'api')) return false
  const name = config.model_provider ?? 'openai'
  const providers = config.model_providers ?? {}
  if (typeof name !== 'string' || !name || name.trim() !== name || !isJsonRecord(providers)) return false
  if (!Object.hasOwn(providers, name)) return name === 'openai'
  const active = providers[name]
  return isJsonRecord(active) && ![
    'env_key', 'env_key_instructions', 'experimental_bearer_token', 'auth', 'gateway_oauth', 'aws',
    'http_headers', 'env_http_headers', 'query_params', 'api_key',
  ].some(field => Object.hasOwn(active, field))
}

// Old manifests only recorded OPENAI_API_KEY. Check the saved pair, not the live
// settings or the inactive switch snapshot. An omitted record means "ask first".
function verifiedBackupKey(directory: string, manifest: ConfigBackupManifest): ConfigBackupKeyRecord | undefined {
  if (manifest.version !== 2 || !manifest.key) return
  if (manifest.provider !== 'codex') return manifest.key
  const config = manifest.files.find(file => file.targetRelativePath === 'config.toml')
  const auth = manifest.files.find(file => file.targetRelativePath === 'auth.json')
  if (!config || !auth) return
  try {
    if (config.backupRelativePath) {
      const { parsed } = readCodexProfile(path.join(directory, config.backupRelativePath), config.sha256)
      if (!usesCodexAuthFile(parsed)) return
    }
    let digest: string | null = null
    if (auth.backupRelativePath) {
      const bytes = readCodexBytes(path.join(directory, auth.backupRelativePath), auth.sha256)
      if (isCodexAuthBroken(bytes)) return
      const data: unknown = JSON.parse(bytes.toString('utf8'))
      if (!isJsonRecord(data) || data.tokens != null || (data.auth_mode != null && data.auth_mode !== 'apikey')) return
      if (typeof data.OPENAI_API_KEY === 'string' && data.OPENAI_API_KEY) digest = apiKeyDigest(data.OPENAI_API_KEY)
    }
    return manifest.key.digest === digest ? manifest.key : undefined
  } catch {
    // Parsing failures may include credentials. They must never reach the preview or logs.
    return undefined
  }
}

function manifestFingerprint(manifest: ConfigBackupManifest): string {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
}

function summaryFromManifest(
  manifest: ConfigBackupManifest,
  key: ConfigBackupKeyRecord | undefined,
  context?: ConfigBackupAccountContext | null,
): ConfigBackupSummary {
  return {
    ...classifyBackupKey(key, context),
    id: manifest.id,
    provider: manifest.provider,
    reason: manifest.reason,
    createdAt: manifest.createdAt,
    fileCount: manifest.files.length,
    existingFileCount: manifest.files.filter((file) => file.existed).length,
    totalSize: manifest.files.reduce((sum, file) => sum + file.size, 0),
    valid: true,
    error: null,
  }
}

function backupId(now: Date): string {
  const timestamp = now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 17)
  return `${timestamp}-${randomUUID()}`
}

/**
 * backupId() 起的目录名里带着建备份的时刻（UTC，到毫秒）。清单读不出来时靠它说出是哪一天的那份，
 * 列表上那一行才认得出来（R2-2）；不是 backupId() 起的名字、或者时刻不成立的，返回 null。
 */
export function resolveBackupIdTime(id: string): string | null {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})-/.exec(id)
  if (!match || !RETAINED_BACKUP_ID_PATTERN.test(id)) return null
  const [, year, month, day, hour, minute, second, millisecond] = match.map(Number)
  const time = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond))
  // Date.UTC 会把 13 月、32 日之类顺延成别的日子；拼回去对不上的不认。
  if (Number.isNaN(time.getTime()) || time.toISOString().replace(/[-:TZ.]/g, '').slice(0, 17) !== id.slice(0, 17)) return null
  return time.toISOString()
}

/**
 * 校验没过的那一份在列表上照样占一行（R2-2）：界面上要看得见、能删，不能恢复。清单本身还读得出来的
 * （只是文件缺了、被改过、目标不认）就说出是哪个工具、什么时候、为什么存的，已下线的工具也由此照旧不列；
 * 清单读不出来的，时间退回目录名里的那个，工具留空。
 */
function brokenSummary(id: string, error: unknown, manifest: ConfigBackupManifest | null): ConfigBackupSummary {
  return {
    id,
    provider: manifest?.provider ?? null,
    reason: manifest?.reason ?? null,
    createdAt: manifest?.createdAt ?? resolveBackupIdTime(id),
    fileCount: 0,
    existingFileCount: 0,
    totalSize: 0,
    valid: false,
    error: error instanceof Error ? error.message : '备份无效',
  }
}

function readableManifest(userDataDirectory: string, id: string): ConfigBackupManifest | null {
  try {
    return readManifest(validateBackupDirectory(userDataDirectory, id))
  } catch {
    return null
  }
}

export class ConfigBackupStore {
  private readonly userDataDirectory: string
  private readonly providerRoots: ProviderConfigRoots
  private readonly now: () => Date
  private readonly hooks: ConfigBackupHooks

  constructor(options: ConfigBackupStoreOptions) {
    this.userDataDirectory = path.resolve(options.userDataDirectory)
    const userHome = path.resolve(
      options.providerRoots?.userHome ?? options.homeDirectory ?? os.homedir(),
    )
    this.providerRoots = {
      userHome,
      codexHome: path.resolve(options.providerRoots?.codexHome ?? path.join(userHome, '.codex')),
    }
    this.now = options.now ?? (() => new Date())
    this.hooks = options.hooks ?? {}
  }

  list(context?: ConfigBackupAccountContext | null): ConfigBackupSummary[] {
    const root = backupRoot(this.userDataDirectory)
    if (!fs.existsSync(root)) return []
    ensureSafeDataDirectory(root, '配置备份目录')
    const entries = readDirectoryEntriesSync(root, MAX_BACKUP_ENTRIES, '配置备份目录')
    return entries
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && BACKUP_ID_PATTERN.test(entry.name))
      .map((entry): ConfigBackupSummary => {
        try {
          const validated = validateBackupManifest(this.userDataDirectory, this.providerRoots, entry.name, 'read-only')
          return summaryFromManifest(validated.manifest, verifiedBackupKey(validated.directory, validated.manifest), context)
        } catch (error) {
          return brokenSummary(entry.name, error, readableManifest(this.userDataDirectory, entry.name))
        }
      })
      .sort((left, right) => (right.createdAt ?? '').localeCompare(left.createdAt ?? '') || right.id.localeCompare(left.id))
  }

  inspect(id: string, context?: ConfigBackupAccountContext | null): ConfigBackupPreview {
    const validated = validateBackup(this.userDataDirectory, this.providerRoots, id, 'read-only')
    const files = validated.manifest.files.map((file): ConfigBackupFile => ({
      targetRelativePath: file.targetRelativePath,
      backupRelativePath: file.backupRelativePath,
      existed: file.existed,
      size: file.size,
      sha256: file.sha256,
    }))
    return { ...summaryFromManifest(validated.manifest, verifiedBackupKey(validated.directory, validated.manifest), context), files }
  }

  preSaveFingerprint(id: string, provider: ProviderId, sourceRoot: string, includeDeepSeekSnapshot = false): string {
    const backup = validateBackup(this.userDataDirectory, this.providerRoots, id, { provider, sourceRoot, includeDeepSeekSnapshot })
    return manifestFingerprint(backup.manifest)
  }

  /** 这个工具有没有写过配置。没有的话备份出来是空的。 */
  hasConfig(provider: ProviderId): boolean {
    return inspectProviderConfig(provider, this.providerRoots).files.some((file) => fs.existsSync(file.path))
  }

  create(
    provider: ProviderId,
    reason: ConfigBackupReason = 'manual',
    protectId?: string,
    context?: ConfigBackupAccountContext | null,
    includeDeepSeekSnapshot = false,
    restoreGuard?: Pick<ConfigRestoreGuard, 'assertCurrent' | 'assertFileVersion'>,
  ): ConfigBackupSummary {
    if (!isProviderId(provider)) throw new Error('未知的配置类型')
    if (!BACKUP_REASONS.includes(reason)) throw new Error('未知的备份原因')
    const createdAt = this.now()
    const id = backupId(createdAt)
    const root = backupRoot(this.userDataDirectory)
    const finalDirectory = backupDirectory(this.userDataDirectory, id)
    const temporaryDirectory = path.join(root, `.${id}.${randomUUID()}.tmp`)
    const filesDirectory = path.join(temporaryDirectory, 'files')
    const inspection = inspectProviderConfig(provider, this.providerRoots)
    const targetRoot = rootKindForProvider(provider)
    const manifestRoot = rootForKind(targetRoot, this.providerRoots)
    const providerRoot = providerConfigRoot(provider, this.providerRoots)
    // Only the explicit external Codex transition may replace this extra file.
    // No renderer input or manifest field can name an additional target.
    const targets: { path: string }[] = [...inspection.files]
    if (includeDeepSeekSnapshot) {
      if (provider !== 'codex' || reason === 'manual' || (reason === 'pre-save' && !inspection.codexDeepSeek)) {
        throw new Error('无法确认 DeepSeek 配置的来源。')
      }
      targets.push({ path: path.join(providerRoot, codexDeepSeekConfigSnapshotName) })
    }
    const sourceDigest = reason === 'pre-save' || includeDeepSeekSnapshot ? sourceRootDigest(providerRoot) : undefined
    ensureSafeDataDirectory(root, '配置备份目录')
    fs.mkdirSync(filesDirectory, { recursive: true, mode: 0o700 })

    try {
      const files = targets.map((file, index): ConfigBackupFileV2 => {
        const targetRelativePath = relativeToRoot(file.path, manifestRoot)
        assertSafeTargetPath(file.path, providerRoot)
        if (!fs.existsSync(file.path)) {
          return {
            targetRoot,
            targetRelativePath,
            backupRelativePath: null,
            existed: false,
            size: 0,
            sha256: null,
          }
        }
        this.hooks.beforeBackupFile?.(file.path, index)
        assertSafeTargetPath(file.path, providerRoot)
        if (restoreGuard) {
          restoreGuard.assertCurrent()
          restoreGuard.assertFileVersion(resolveRelocatedPath(file.path))
        }
        const stats = assertRegularFile(file.path, '配置文件')
        if (stats.size > MAX_BACKUP_FILE_BYTES) {
          throw new Error('配置文件超过 2048 KB 备份安全上限')
        }
        const safeBaseName = path.basename(file.path).replace(/[^A-Za-z0-9._-]/g, '_') || 'config'
        const backupRelativePath = `files/${String(index).padStart(3, '0')}-${safeBaseName}`
        const targetPath = path.join(temporaryDirectory, ...backupRelativePath.split('/'))
        copyDurable(file.path, targetPath)
        const copiedStats = assertRegularFile(targetPath, '备份文件')
        if (stats.size !== copiedStats.size) throw new Error('配置文件在备份期间发生变化')
        return {
          targetRoot,
          targetRelativePath,
          backupRelativePath,
          existed: true,
          size: copiedStats.size,
          sha256: sha256File(targetPath),
        }
      })
      // 复制完再读一次：备份期间配置被改写，复制到的与开头读到的就可能不是同一把
      // Key。对不上宁可不记，列表显示成「未记录」，也不标一个错的账号。
      const copiedKey = inspectProviderConfig(provider, this.providerRoots).apiKey
      const manifest: ConfigBackupManifestV2 = {
        version: 2,
        id,
        provider,
        reason,
        createdAt: createdAt.toISOString(),
        files,
        ...(sourceDigest ? { sourceRootDigest: sourceDigest } : {}),
        ...(copiedKey === inspection.apiKey ? { key: buildBackupKeyRecord(inspection.apiKey, context) } : {}),
      }
      if (!verifiedBackupKey(temporaryDirectory, manifest)) delete manifest.key
      writeDurableJson(path.join(temporaryDirectory, 'manifest.json'), manifest)
      fs.mkdirSync(root, { recursive: true, mode: 0o700 })
      // Windows 上安全软件正扫着刚写进去的文件时，这个文件夹改不了名（EPERM），过一会儿就好
      // （第三十七批 C）。每次试之前照开头那样再查一遍备份目录，等的那一下它可能被换成了联接。
      renameWithTransientRetrySync(temporaryDirectory, finalDirectory, () => {
        ensureSafeDataDirectory(root, '配置备份目录')
        if (restoreGuard) {
          // A login may change while another file is being copied. Never publish
          // its credentials to the previous owner's backup pool, even on retry.
          restoreGuard.assertCurrent()
          files.forEach((file, index) => {
            const source = resolveRelocatedPath(targets[index].path)
            restoreGuard.assertFileVersion(source)
            if (file.existed) {
              assertBackupFileMatches(source, file.size, file.sha256!)
              assertBackupFileMatches(path.join(temporaryDirectory, file.backupRelativePath!), file.size, file.sha256!)
            } else assertPathAbsent(source, '配置目标')
          })
          restoreGuard.assertCurrent()
        }
      })
      this.prune(root, protectId)
      return summaryFromManifest(manifest, manifest.key, context)
    } catch (error) {
      removeIfPresent(temporaryDirectory, true)
      throw error
    }
  }

  delete(id: string): void {
    const directory = validateBackupDirectory(this.userDataDirectory, id)
    removeTreeSync(directory)
  }

  /** 所有备份放在哪个文件夹里；「星芒占用空间」量这一行的大小用，只读。 */
  rootDirectory(): string {
    return backupRoot(this.userDataDirectory)
  }

  /**
   * 「星芒占用空间」里的「清理旧备份」：`include` 认得的那些（界面上看得到的）按时间留最新的 `keep` 份，
   * 更早的删掉。和单条删除一样逐份校验目录（不跟链接、不越界）再删；一份接一份异步删，几百份也不卡窗口。
   * 删的时候别处（改配置前、恢复前自动存的那一份顺手清超过 200 份的）刚好删掉了同一份，算已经没了，不算没删掉。
   */
  async removeAllButNewest(keep: number, include: (backup: ConfigBackupSummary) => boolean): Promise<ConfigBackupPruneResult> {
    if (!Number.isSafeInteger(keep) || keep < 0) throw new Error('要留下的备份份数无效')
    const result: ConfigBackupPruneResult = { removed: 0, failed: 0, freedBytes: 0 }
    for (const backup of this.list().filter(include).slice(keep)) {
      try {
        const directory = validateBackupDirectory(this.userDataDirectory, backup.id)
        const bytes = await measureDirectoryBytes(directory)
        await fs.promises.rm(directory, { recursive: true, force: false })
        result.removed += 1
        result.freedBytes += bytes
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.failed += 1
      }
    }
    return result
  }

  private prune(root: string, keepId?: string): void {
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true })
      for (const entry of entries) {
        if (!STALE_TEMPORARY_PATTERN.test(entry.name)) continue
        const stalePath = path.join(root, entry.name)
        try {
          if (fs.lstatSync(stalePath).isSymbolicLink()) continue
          removeTreeSync(stalePath)
        } catch {
          // 单条清理失败（如并发竞态 ENOENT）不能中止其余清理。
        }
      }
      const retained = entries
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && RETAINED_BACKUP_ID_PATTERN.test(entry.name))
        .map((entry) => entry.name)
        .sort()
      for (const name of retained.slice(0, Math.max(0, retained.length - MAX_RETAINED_BACKUPS))) {
        // keepId 正在被 restore 读取：校验通过不等于文件还在，删掉它会让恢复中途 ENOENT 且数据丢失。
        if (name === keepId) continue
        try {
          removeTreeSync(path.join(root, name))
        } catch {
          // 单条清理失败（如并发竞态 ENOENT）不能中止其余清理。
        }
      }
    } catch {
      // 保留策略失败不能让已成功落盘的备份创建报错。
    }
  }

  /**
   * 1.0「查看备份」里撤销从 DeepSeek 到星芒的切换，或者再撤销那次还原（「还原前」）。
   * 两份都是三个文件，换过去、换回来都能走。普通还原仍不能写入第三个文件。
   */
  restoreDeepSeekSwitch(id: string, context?: ConfigBackupAccountContext | null, checkOwner?: CheckBackupOwner): ConfigRestoreResult {
    const sourceRoot = this.providerRoots.codexHome
    const reason = readManifest(validateBackupDirectory(this.userDataDirectory, id)).reason === 'pre-restore' ? 'pre-restore' : undefined
    const origin = { provider: 'codex', sourceRoot, includeDeepSeekSnapshot: true, reason } as const
    // originalSnapshotTargets binds a v2 backup to this exact directory and
    // the complete ordered set. Never take an additional path from the caller.
    const { manifest, targets } = validateBackup(this.userDataDirectory, this.providerRoots, id, origin)
    const [config, auth, snapshot] = targets
    // Custom DeepSeek providers can use env_key without auth.json. An explicit
    // absence lets restore() remove the switch's auth file within its rollback plan.
    if (!config.backupPath || (auth.existed && !auth.backupPath)) throw new DeepSeekRestoreChangedError()
    const saved = readCodexProfile(config.backupPath, config.sha256)
    const versions = new Map(targets.map(({ targetPath, rootDirectory }) => {
      const file = resolveRelocatedPath(targetPath)
      assertSafeTargetPath(file, resolveRelocatedPath(rootDirectory))
      return [file, fileSnapshotIfPresent(file, '当前配置文件')] as const
    }))
    const rootVersion = sourceRootDigest(sourceRoot)
    // Only replace the snapshot our switch would have written. The active
    // config is copied without its BOM and with a final newline on departure.
    let expected: string | undefined
    if (saved.profile === 'deepseek') {
      expected = createHash('sha256').update(saved.text.endsWith('\n') ? saved.text : saved.text + '\n').digest('hex')
    } else {
      const currentConfig = resolveRelocatedPath(config.targetPath)
      // Undoing the restore puts the account's config back, together with the snapshot the
      // switch left. That only makes sense while DeepSeek is the source in use. Codex may
      // have saved its own settings since, so its content need not match: the pre-restore
      // taken by restore() keeps the current three files.
      if (!reason || !snapshot.backupPath || readCodexProfile(snapshot.backupPath, snapshot.sha256).profile !== 'deepseek'
        || !versions.get(currentConfig) || readCodexProfile(currentConfig).profile !== 'deepseek') throw new DeepSeekRestoreChangedError()
    }
    const snapshotPath = resolveRelocatedPath(snapshot.targetPath)
    const currentSnapshot = versions.get(snapshotPath)
    if (expected && (!currentSnapshot || sha256File(snapshotPath) !== expected)) throw new DeepSeekRestoreChangedError()
    return this.restore(id, context, {
      ...origin,
      preSaveFingerprint: manifestFingerprint(manifest),
      assertCurrent() {
        if (sourceRootDigest(sourceRoot) !== rootVersion) throw new DeepSeekRestoreChangedError()
      },
      assertFileVersion(file) {
        const original = versions.get(file)
        if (original === undefined) throw new DeepSeekRestoreChangedError()
        if (original) assertFileMatchesSnapshot(file, original, '当前配置文件')
        else assertPathAbsent(file, '配置目标')
        if (expected && file === snapshotPath && (!original || sha256File(file) !== expected)) throw new DeepSeekRestoreChangedError()
      },
    }, checkOwner)
  }

  restore(
    id: string,
    context?: ConfigBackupAccountContext | null,
    guard?: ConfigRestoreGuard,
    checkOwner?: CheckBackupOwner,
  ): ConfigRestoreResult {
    const checkedBackup = () => {
      guard?.assertCurrent()
      const backup = validateBackup(this.userDataDirectory, this.providerRoots, id, guard ?? 'restore')
      if (guard && manifestFingerprint(backup.manifest) !== guard.preSaveFingerprint) {
        throw new Error('原配置备份已变化，已停止恢复。')
      }
      // Bind consent to the same validated bytes that will be staged, including
      // the second read after creating the pre-restore backup.
      checkOwner?.(classifyBackupKey(verifiedBackupKey(backup.directory, backup.manifest), context).keyOwnership)
      return backup
    }
    let validated = checkedBackup()
    const restoreProvider = validated.manifest.provider
    // 下线的工具（Gemini CLI）星芒不再改它的配置，以前留下的备份也不往回恢复。
    if (isRetiredProviderId(restoreProvider)) throw new Error('未知的配置类型')
    const preRestore = this.create(restoreProvider, 'pre-restore', id, context, guard?.includeDeepSeekSnapshot, guard)
    validated = checkedBackup()
    if (validated.manifest.provider !== restoreProvider) {
      throw new Error('备份清单在恢复期间发生变化')
    }
    const plans: RestorePlan[] = []
    const committed: RestorePlan[] = []
    // 回退 rename 失败时 rollbackPath 是用户当前配置的唯一副本，finally 绝不能清理它。
    const preserveRollback = new Set<RestorePlan>()
    noteToolConfigWrite()

    try {
      for (const entry of validated.targets) {
        // Keep rollback paths fixed even if an allowed home junction changes
        // after the first file has been moved aside.
        const target = guard ? {
          ...entry, rootDirectory: resolveRelocatedPath(entry.rootDirectory), targetPath: resolveRelocatedPath(entry.targetPath),
        } : entry
        guard?.assertCurrent()
        assertSafeTargetPath(target.targetPath, target.rootDirectory)
        // A concurrent edit during the pre-restore backup must stop the entire
        // transaction before any current target is moved aside.
        if (guard) guard.assertFileVersion(target.targetPath)
        else {
          fs.mkdirSync(path.dirname(target.targetPath), { recursive: true, mode: 0o700 })
          assertSafeTargetPath(target.targetPath, target.rootDirectory)
        }
        const previousSnapshot = fileSnapshotIfPresent(target.targetPath, '当前配置文件')
        const temporaryPath = target.existed
          ? `${target.targetPath}.xingmang-restore-${randomUUID()}.tmp`
          : null
        const plan: RestorePlan = {
          rootDirectory: target.rootDirectory,
          targetPath: target.targetPath,
          desiredExisted: target.existed,
          desiredSize: target.size,
          desiredSha256: target.sha256,
          backupPath: target.backupPath,
          temporaryPath,
          temporarySnapshot: null,
          rollbackPath: `${target.targetPath}.xingmang-rollback-${randomUUID()}.tmp`,
          rollbackCreated: false,
          rollbackSnapshot: null,
          previousSnapshot,
          committedSnapshot: undefined,
        }
        plans.push(plan)
        if (temporaryPath && target.backupPath) {
          assertSafeTargetPath(temporaryPath, target.rootDirectory)
          assertBackupFileMatches(target.backupPath, target.size, target.sha256!)
          copyDurable(target.backupPath, temporaryPath)
          assertSafeTargetPath(temporaryPath, target.rootDirectory)
          assertBackupFileMatches(temporaryPath, target.size, target.sha256!)
          plan.temporarySnapshot = fileSnapshotIfPresent(temporaryPath, '恢复临时文件')
        }
      }

      // Windows 上安全软件正扫着配置文件或刚写好的临时文件时，下面换文件那几步都可能被拒
      // （EPERM / EBUSY），过一会儿就好，所以都等一下再试（第三十七批 C）。每次试之前把原来
      // 那几项检查重做一遍：等的那一下，路径可能被换成联接，占着文件的程序也可能刚存了自己的改动。
      plans.forEach((plan, index) => {
        try {
          const assertMoveAsideAllowed = () => {
            assertSafeTargetPath(plan.targetPath, plan.rootDirectory)
            assertSafeTargetPath(plan.rollbackPath, plan.rootDirectory)
            if (plan.temporaryPath) assertSafeTargetPath(plan.temporaryPath, plan.rootDirectory)
            assertPathAbsent(plan.rollbackPath, '配置回滚路径')
            guard?.assertCurrent()
            guard?.assertFileVersion(plan.targetPath)
          }
          const previousSnapshot = plan.previousSnapshot
          if (previousSnapshot) {
            renameWithTransientRetrySync(plan.targetPath, plan.rollbackPath, () => {
              assertMoveAsideAllowed()
              assertFileMatchesSnapshot(plan.targetPath, previousSnapshot, '当前配置文件')
            })
            plan.rollbackCreated = true
            plan.rollbackSnapshot = fileSnapshotIfPresent(plan.rollbackPath, '配置回滚文件')
            if (
              !plan.rollbackSnapshot
              || !sameFileContentIdentity(plan.rollbackSnapshot, previousSnapshot)
            ) {
              throw new Error('配置回滚文件在移动期间发生变化')
            }
          } else {
            assertMoveAsideAllowed()
            assertPathAbsent(plan.targetPath, '配置目标')
          }
          assertPathAbsent(plan.targetPath, '配置目标')
          this.hooks.beforeRestoreCommit?.(plan.targetPath, index)
          const assertCommitAllowed = () => {
            assertSafeTargetPath(plan.targetPath, plan.rootDirectory)
            assertSafeTargetPath(plan.rollbackPath, plan.rootDirectory)
            assertPathAbsent(plan.targetPath, '配置目标')
            if (plan.rollbackSnapshot) {
              assertFileMatchesSnapshot(plan.rollbackPath, plan.rollbackSnapshot, '配置回滚文件')
            }
          }
          const temporaryPath = plan.temporaryPath
          if (plan.desiredExisted && temporaryPath) {
            renameWithTransientRetrySync(temporaryPath, plan.targetPath, () => {
              assertCommitAllowed()
              assertSafeTargetPath(temporaryPath, plan.rootDirectory)
              if (!plan.temporarySnapshot || !plan.desiredSha256) {
                throw new Error('恢复临时文件状态无效')
              }
              assertFileMatchesSnapshot(temporaryPath, plan.temporarySnapshot, '恢复临时文件')
              assertBackupFileMatches(temporaryPath, plan.desiredSize, plan.desiredSha256)
              guard?.assertCurrent()
            })
            const staged = plan.temporarySnapshot
            plan.temporarySnapshot = null
            plan.committedSnapshot = fileSnapshotIfPresent(plan.targetPath, '已恢复配置文件')
            if (!plan.committedSnapshot) throw new Error('恢复配置文件丢失')
            if (guard) {
              // Only our own renamed file may be removed during rollback. A
              // concurrent save can win before even this first post-rename stat.
              if (!staged || !sameFileContentIdentity(staged, plan.committedSnapshot)) {
                throw new Error('已恢复配置文件在提交期间发生变化')
              }
              assertBackupFileMatches(plan.targetPath, plan.desiredSize, plan.desiredSha256!)
            }
          } else {
            assertCommitAllowed()
            guard?.assertCurrent()
            plan.committedSnapshot = null
          }
          committed.push(plan)
        } catch (error) {
          // 第一步 rename 失败时 targetPath 仍是用户当前配置，绝不能删除。
          if (plan.rollbackCreated && plan.previousSnapshot && plan.rollbackSnapshot) {
            const rollbackSnapshot = plan.rollbackSnapshot
            try {
              renameWithTransientRetrySync(plan.rollbackPath, plan.targetPath, () => {
                assertSafeTargetPath(plan.targetPath, plan.rootDirectory)
                assertSafeTargetPath(plan.rollbackPath, plan.rootDirectory)
                assertFileMatchesSnapshot(plan.rollbackPath, rollbackSnapshot, '配置回滚文件')
                assertPathAbsent(plan.targetPath, '配置目标')
              })
              plan.rollbackCreated = false
              const restoredSnapshot = fileSnapshotIfPresent(plan.targetPath, '当前配置文件')
              if (!restoredSnapshot || !sameFileContentIdentity(restoredSnapshot, rollbackSnapshot)) {
                throw new Error('当前配置文件在回滚期间发生变化')
              }
              plan.rollbackSnapshot = null
            } catch {
              preserveRollback.add(plan)
              const primary = error instanceof Error ? error.message : String(error)
              throw new Error(`${primary}；当前配置已保留在 ${plan.rollbackPath}`)
            }
          }
          throw error
        }
      })

      if (guard) {
        // Another tool could save the first file while we commit the second.
        // Validate while rollback copies still exist; never erase a newer edit.
        guard.assertCurrent()
        for (const plan of committed) {
          assertSafeTargetPath(plan.targetPath, plan.rootDirectory)
          if (plan.committedSnapshot) assertFileMatchesSnapshot(plan.targetPath, plan.committedSnapshot, '已恢复配置文件')
          else assertPathAbsent(plan.targetPath, '配置目标')
        }
        guard.commit?.()
      }
      for (const plan of committed) {
        if (!plan.rollbackCreated || !plan.rollbackSnapshot) continue
        try {
          assertSafeTargetPath(plan.rollbackPath, plan.rootDirectory)
          assertFileMatchesSnapshot(plan.rollbackPath, plan.rollbackSnapshot, '配置回滚文件')
          removeIfPresent(plan.rollbackPath)
          plan.rollbackCreated = false
          plan.rollbackSnapshot = null
        } catch {
          // The restored configuration is already committed. A cleanup failure
          // must not start a rollback after earlier rollback files were removed.
        }
      }
      return {
        provider: restoreProvider,
        restoredBackupId: id,
        preRestoreBackupId: preRestore.id,
        restoredFiles: plans.filter((plan) => plan.desiredExisted).map((plan) => plan.targetPath),
        removedFiles: plans.filter((plan) => !plan.desiredExisted).map((plan) => plan.targetPath),
      }
    } catch (error) {
      const rollbackErrors: string[] = []
      for (const plan of [...committed].reverse()) {
        try {
          assertSafeTargetPath(plan.targetPath, plan.rootDirectory)
          if (plan.committedSnapshot) {
            assertFileMatchesSnapshot(plan.targetPath, plan.committedSnapshot, '已恢复配置文件')
          } else {
            assertPathAbsent(plan.targetPath, '配置目标')
          }
          if (plan.rollbackCreated && plan.rollbackSnapshot) {
            assertSafeTargetPath(plan.rollbackPath, plan.rootDirectory)
            assertFileMatchesSnapshot(plan.rollbackPath, plan.rollbackSnapshot, '配置回滚文件')
          }
          if (plan.committedSnapshot) removeIfPresent(plan.targetPath)
          if (plan.rollbackCreated && plan.rollbackSnapshot) {
            const rollbackSnapshot = plan.rollbackSnapshot
            // 这时原位置应当空着；等着重试的那一下若有程序在这儿新写了文件，
            // 不拿挪开的那份盖它（第三十七批 C）。
            renameWithTransientRetrySync(plan.rollbackPath, plan.targetPath, () => {
              assertSafeTargetPath(plan.targetPath, plan.rootDirectory)
              assertSafeTargetPath(plan.rollbackPath, plan.rootDirectory)
              assertFileMatchesSnapshot(plan.rollbackPath, rollbackSnapshot, '配置回滚文件')
              assertPathAbsent(plan.targetPath, '配置目标')
            })
            plan.rollbackCreated = false
            const restoredSnapshot = fileSnapshotIfPresent(plan.targetPath, '当前配置文件')
            if (!restoredSnapshot || !sameFileContentIdentity(restoredSnapshot, rollbackSnapshot)) {
              throw new Error('当前配置文件在回滚期间发生变化')
            }
            plan.rollbackSnapshot = null
          }
        } catch (rollbackError) {
          preserveRollback.add(plan)
          rollbackErrors.push(rollbackError instanceof Error ? rollbackError.message : String(rollbackError))
        }
      }
      if (rollbackErrors.length) {
        const primary = error instanceof Error ? error.message : String(error)
        throw new Error(`${primary}；回滚失败：${rollbackErrors.join('；')}`)
      }
      throw error
    } finally {
      for (const plan of plans) {
        if (plan.temporaryPath && plan.temporarySnapshot) {
          try {
            assertSafeTargetPath(plan.temporaryPath, plan.rootDirectory)
            assertFileMatchesSnapshot(plan.temporaryPath, plan.temporarySnapshot, '恢复临时文件')
            removeIfPresent(plan.temporaryPath)
            plan.temporarySnapshot = null
          } catch {
            // Never follow a path that became a reparse point during cleanup.
          }
        }
        if (plan.rollbackCreated && plan.rollbackSnapshot && !preserveRollback.has(plan)) {
          try {
            assertSafeTargetPath(plan.rollbackPath, plan.rootDirectory)
            assertFileMatchesSnapshot(plan.rollbackPath, plan.rollbackSnapshot, '配置回滚文件')
            removeIfPresent(plan.rollbackPath)
            plan.rollbackCreated = false
            plan.rollbackSnapshot = null
          } catch {
            // Never follow a path that became a reparse point during cleanup.
          }
        }
      }
      noteToolConfigWrite()
    }
  }
}
