import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { readDirectoryEntriesSync } from './bounded-directory'
import { sameLocalPathIdentity } from './path-identity'
import { activeRelocatedFolderPolicy, resolveRelocatedPath } from './relocated-folders'
import { readBoundedFile, readBoundedFileDigest, readBoundedFileSync } from './bounded-file'
import { assertNoReparseComponents, createReparseCheck, renameWithTransientRetrySync, unlinkWithTransientRetrySync } from './safe-local-data'
import { isRecoveryUuid, parseRecoveryRecord, parseRecoveryState, parseStrictJson, type RecoveryOwner, type RecoveryRecord } from './recovery-inbox-v1'

const label = '找回文件'
const jsonLimit = 64 * 1024
const imageLimit = 64 * 1024 * 1024
const videoLimit = 512 * 1024 * 1024
const windows = process.platform === 'win32'
const windowsDeviceName = /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i

function changed(): never {
  throw new Error('找回文件或所在目录已变化，请核对。')
}

function sameIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

function assertSnapshot(actual: fs.BigIntStats | null, expected: fs.BigIntStats): void {
  if (!actual || !sameIdentity(actual, expected) || actual.size !== expected.size
    || actual.nlink !== 1n || expected.nlink !== 1n || actual.mtimeNs !== expected.mtimeNs
    || actual.ctimeNs !== expected.ctimeNs || !actual.isFile()) changed()
}

function localPathParts(file: string): { root: string; segments: string[] } {
  const raw = windows ? file.replaceAll('/', '\\') : file
  const root = path.parse(raw).root
  const segments = raw === root ? [] : raw.slice(root.length).split(path.sep)
  if (!path.isAbsolute(raw) || (windows ? !/^[a-z]:\\$/i.test(root) : root !== '/')
    || segments.some((name) => !name || name === '.' || name === '..' || /[:\\\x00-\x1f]/.test(name)
      || (windows && (/[. ]$|[<>"|?*]/.test(name) || windowsDeviceName.test(name))))) {
    throw new Error('找回文件必须使用本地绝对路径。')
  }
  return { root, segments }
}

// Only the application's own data directory is eligible for the same-user home
// exception. Never resolve through either marker, a recovery file or a media root.
export function ownershipProbeRoot(userData: string): string {
  localPathParts(userData)
  const policy = activeRelocatedFolderPolicy()
  if (!policy) return userData
  const resolved = resolveRelocatedPath(userData, policy)
  if (!windows) {
    assertRecoveryPath(resolved)
    return resolved
  }
  if (!fs.lstatSync(resolved, { bigint: true, throwIfNoEntry: false })) {
    assertRecoveryPath(resolved)
    return resolved
  }
  // A real 8.3 alias or case variation has the same stable, link-free identity as its long name.
  const native = fs.realpathSync.native(resolved)
  if (!sameLocalPathIdentity(resolved, native)) changed()
  return native === resolved ? resolved : native
}

// Walk the *original* components before any helper that resolves a relocated
// home. A non-directory ancestor is an error even on Windows where a lookup
// below a regular file can report ENOENT. An offline volume is not an empty one.
function inspectPath(file: string, parent?: fs.BigIntStats, reparse?: ReturnType<typeof createReparseCheck>): fs.BigIntStats | null {
  const { root, segments } = localPathParts(file)
  let current = root
  let stats = fs.lstatSync(root, { bigint: true })
  for (let index = 0; ; index += 1) {
    if (stats.isSymbolicLink()) throw new Error('找回路径不能经过符号链接或目录联接。')
    const native = fs.realpathSync.native(current)
    if (windows ? native.toLowerCase() !== current.toLowerCase() : native !== current) changed()
    if (index > 0) reparse?.visit(current, stats)
    if (index === segments.length) {
      if (!stats.isDirectory() && (!stats.isFile() || stats.nlink !== 1n)) throw new Error('找回文件必须是单链接普通文件。')
      return stats
    }
    if (!stats.isDirectory()) throw new Error('找回文件的上级必须是普通目录。')
    if (parent && index === segments.length - 1 && !sameIdentity(stats, parent)) changed()
    current = path.join(current, segments[index])
    const child = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false })
    if (!child) return null
    stats = child
  }
}

// Only combine walks over identical components. A missing child still
// requires the independent identity check on its deepest existing ancestor.
function inspectWithReparseCheck(file: string): fs.BigIntStats | null {
  const reparse = createReparseCheck(label)
  const stats = inspectPath(file, undefined, reparse)
  reparse.finish()
  return stats
}

export function assertRecoveryPath(file: string): void {
  if (activeRelocatedFolderPolicy() || path.resolve(file) !== file) {
    inspectPath(file)
    assertNoReparseComponents(file, label)
  } else inspectWithReparseCheck(file)
}

function checkedSnapshot(file: string): fs.BigIntStats | null {
  if (path.resolve(file) !== file) {
    assertRecoveryPath(file)
    return inspectPath(file)
  }
  if (activeRelocatedFolderPolicy()) {
    // Never carry a snapshot across a policy callback. A redirect after the
    // original link-free walk means the path changed underneath us.
    inspectPath(file)
    if (resolveRelocatedPath(file) !== file) changed()
  }
  return inspectWithReparseCheck(file)
}

function directoryAt(dir: string, expected?: fs.BigIntStats): fs.BigIntStats {
  const stats = inspectPath(dir)
  if (!stats?.isDirectory() || (expected && !sameIdentity(stats, expected))) changed()
  return stats
}

export function recoveryDirectoryExists(dir: string, mode?: 'check-reparse'): boolean {
  const stats = mode === 'check-reparse' ? checkedSnapshot(dir) : inspectPath(dir)
  if (stats && !stats.isDirectory()) throw new Error('找回路径必须是普通目录。')
  return stats !== null
}

// File data is always fsynced. Node cannot open a Windows directory for
// fsync. On POSIX persist the directory entries as well, including new parents.
function syncDirectory(dir: string, expected: fs.BigIntStats): void {
  directoryAt(dir, expected)
  if (windows) return
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try {
    if (!sameIdentity(fs.fstatSync(fd, { bigint: true }), expected)) changed()
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

export function syncRecoveryDirectory(dir: string): void {
  syncDirectory(dir, directoryAt(dir))
}

export function ensureRecoveryDirectory(dir: string): void {
  if (recoveryDirectoryExists(dir)) return
  const parent = path.dirname(dir)
  ensureRecoveryDirectory(parent)
  const before = directoryAt(parent)
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (directoryAt(dir).dev !== before.dev) changed()
  syncDirectory(parent, before)
}

async function readChecked<T>(
  file: string, maxBytes: number, read: (expected: fs.BigIntStats) => Promise<T>, mode?: 'check-reparse',
): Promise<T | null> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('找回文件读取上限无效。')
  const before = mode === 'check-reparse' ? checkedSnapshot(file) : inspectPath(file)
  if (!before) return null
  if (!before.isFile()) throw new Error('找回文件必须是单链接普通文件。')
  const result = await read(before)
  assertSnapshot(inspectPath(file), before)
  return result
}

export function readRecoveryFile(file: string, maxBytes: number): Promise<Buffer | null> {
  return readChecked(file, maxBytes, () => readBoundedFile(file, maxBytes, label))
}

export function readRecoveryFileSnapshot(file: string, maxBytes: number): Promise<JsonSnapshot | null> {
  return readChecked(file, maxBytes, async (stats) => ({ stats, bytes: await readBoundedFile(file, maxBytes, label) }), 'check-reparse')
}

/**
 * For a file too large to hold in memory. The opened handle is proven to be the
 * file that passed the path checks, and what was read is refused when the file
 * was changed or exchanged meanwhile.
 */
export function withRecoveryFile<T>(
  file: string, maxBytes: number, use: (handle: fs.promises.FileHandle, bytes: number) => Promise<T>,
): Promise<T | null> {
  return readChecked(file, maxBytes, async (expected) => {
    if (expected.size <= 0n || expected.size > BigInt(maxBytes)) throw new Error('找回文件大小无效。')
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (windows ? 0 : fs.constants.O_NOFOLLOW))
    try {
      assertSnapshot(await handle.stat({ bigint: true }), expected)
      const result = await use(handle, Number(expected.size))
      assertSnapshot(await handle.stat({ bigint: true }), expected)
      return result
    } finally {
      await handle.close()
    }
  })
}

export function hashRecoveryFile(file: string, maxBytes: number): Promise<{ bytes: number; sha256: string; prefix: Buffer } | null> {
  return readChecked(file, maxBytes, async () => {
    const digest = await readBoundedFileDigest(file, maxBytes, label, 16)
    return { bytes: digest.size, sha256: digest.sha256, prefix: digest.head }
  })
}

// Node has no portable rename-without-replacement. link is the exclusive
// commit, never fall back to overwriting rename or copying into a visible name.
// Never read or yield while the two names coexist. An interruption leaves the
// object unreadable until its owner can prove and finish this exact operation.
function publishExclusive(source: string, target: string, parent: fs.BigIntStats, sourceStats: fs.BigIntStats): void {
  const dir = path.dirname(target)
  directoryAt(dir, parent)
  if (inspectPath(target)) throw new Error('找回目标已存在，请核对。')
  assertSnapshot(inspectPath(source), sourceStats)
  fs.linkSync(source, target)
  finishPublication(source, target, parent, sourceStats)
}

function finishPublication(source: string, target: string, parent: fs.BigIntStats, sourceStats: fs.BigIntStats): void {
  const dir = path.dirname(target)
  if (path.dirname(source) !== dir || source === target || sourceStats.dev !== parent.dev || sourceStats.ino === 0n) changed()
  // Persist the new directory entry before dropping the old one.
  syncDirectory(dir, parent)
  unlinkWithTransientRetrySync(source, () => {
    checkPublicationPair(source, target, parent, sourceStats)
  })
  syncDirectory(dir, parent)
  const result = inspectPath(target)
  if (!result?.isFile() || !sameIdentity(result, sourceStats) || result.size !== sourceStats.size
    || result.mtimeNs !== sourceStats.mtimeNs) changed()
}

// Verification is private to the interrupted commit. No ordinary read accepts
// more than one name. Even the verifier only sees a pinned, bounded record.
function checkPublicationPair(source: string, target: string, parent: fs.BigIntStats, expected: fs.BigIntStats): void {
  const dir = path.dirname(target)
  if (path.dirname(source) !== dir || source === target || expected.dev !== parent.dev || expected.ino === 0n) changed()
  directoryAt(dir, parent)
  for (const name of [target, source]) {
    const linked = fs.lstatSync(name, { bigint: true })
    if (!linked.isFile() || linked.nlink !== 2n || !sameIdentity(linked, expected)
      || linked.size !== expected.size || linked.mtimeNs !== expected.mtimeNs
      || (expected.nlink === 2n && linked.ctimeNs !== expected.ctimeNs)) changed()
    const native = fs.realpathSync.native(name)
    if (windows ? native.toLowerCase() !== name.toLowerCase() : native !== name) changed()
  }
}

function requirePendingIdentity(stat: fs.BigIntStats, pending: fs.BigIntStats): void {
  if (!stat.isFile() || stat.nlink !== 2n || !sameIdentity(stat, pending) || stat.size !== pending.size
    || stat.mtimeNs !== pending.mtimeNs || stat.ctimeNs !== pending.ctimeNs) changed()
}

function verifyPublication(
  source: string, target: string, parent: fs.BigIntStats, pending: fs.BigIntStats,
  limit: number, check: (chunk: Buffer) => void,
): void {
  checkPublicationPair(source, target, parent, pending)
  if (pending.size < 1n || pending.size > BigInt(limit)) changed()
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const checkHandle = () => requirePendingIdentity(fs.fstatSync(fd, { bigint: true }), pending)
    checkHandle()
    const chunk = Buffer.alloc(Math.min(Number(pending.size), jsonLimit))
    for (let offset = 0; offset < Number(pending.size);) {
      const length = Math.min(chunk.length, Number(pending.size) - offset)
      let count = 0
      while (count < length) {
        const bytes = fs.readSync(fd, chunk, count, length - count, offset + count)
        if (!bytes) changed()
        count += bytes
      }
      check(chunk.subarray(0, length))
      offset += length
    }
    checkHandle()
  } finally {
    fs.closeSync(fd)
  }
}

// A record and its first backup are published with a new temporary name.
// The writer cannot have replaced the record until the backup is a single
// link, so only an exact copy of the authenticated current record is eligible.
// Called with owner-specific parsers and the corresponding write lock held.
export function resumeAccountJson(
  file: string, assertCurrent: () => void, validate: (raw: Buffer) => void, backupOnly = false,
): void {
  prepareAccountPublication(file, assertCurrent, validate, backupOnly ? 'backup' : 'either')?.()
}

function prepareAccountPublication(
  file: string, assertCurrent: () => void, validate: (raw: Buffer) => void, kind: 'backup' | 'first' | 'either',
): (() => void) | undefined {
  const dir = path.dirname(file)
  const name = path.basename(file)
  const backup = path.join(dir, '.' + name + '.bak')
  const pendingAt = (target: string) => fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  const primary = kind === 'backup' ? undefined : pendingAt(file)
  const copy = pendingAt(backup)
  if (kind === 'first' && copy) changed()
  if (primary?.nlink !== 2n && copy?.nlink !== 2n) return
  assertCurrent()
  localPathParts(file)
  const parent = directoryAt(dir)
  const isBackup = copy?.nlink === 2n
  const target = isBackup ? backup : file
  const pending = isBackup ? copy : primary
  if (!pending?.isFile() || pending.nlink !== 2n || (!isBackup && copy)) changed()
  const prefix = '.' + path.basename(target) + '.'
  const part = readDirectoryEntriesSync(dir, 65_536, label).find(entry => {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.tmp')
      || !isRecoveryUuid(entry.name.slice(prefix.length, -4))) return false
    const candidate = pendingAt(path.join(dir, entry.name))
    return candidate?.isFile() && sameIdentity(candidate, pending)
  })
  if (!part) changed()
  const source = path.join(dir, part.name)
  const original = isBackup ? readJsonSnapshot(file) : null
  if (isBackup && !original) changed()
  verifyPublication(source, target, parent, pending, jsonLimit, bytes => {
    if (original && !original.bytes.equals(bytes)) changed()
    validate(bytes)
  })
  return () => {
    assertCurrent()
    if (original) assertUnchanged(file, original)
    else if (pendingAt(backup)) changed()
    finishPublication(source, target, parent, pending)
  }
}

/** Only the locked inventory can match a first receipt against the earlier source independently. */
export async function resumeFirstReceipt(
  file: string, owner: RecoveryOwner, deliveryId: string, assertCurrent: () => void,
  confirm: (record: RecoveryRecord) => Promise<boolean>,
): Promise<void> {
  let candidate: RecoveryRecord | undefined
  const finish = prepareAccountPublication(file, assertCurrent, raw => {
    const record = parseRecoveryRecord(raw, owner, deliveryId)
    if (record.revision !== 1 || record.attempt !== null || record.reason === 'conflict'
      || !raw.equals(Buffer.from(JSON.stringify(record)))) changed()
    candidate = record
  }, 'first')
  if (!finish || !candidate || !await confirm(candidate)) changed()
  finish()
}

interface ExpectedMedia { bytes: number; sha256: string }

type MediaEvidence =
  | { kind: 'asset'; expected: ExpectedMedia }
  | { kind: 'stash'; inspect: (content: Buffer) => void }

// The stash can outlive the process that was about to record its digest. In
// that case run the same format check as discovery. Published media always
// has an independent digest; verify it in chunks before removing any name.
async function verifyMediaPublication(
  source: string, target: string, parent: fs.BigIntStats, pending: fs.BigIntStats,
  evidence: MediaEvidence, assertCurrent: () => void,
): Promise<void> {
  checkPublicationPair(source, target, parent, pending)
  const video = target.endsWith('.mp4')
  if (pending.size < 1n || pending.size > BigInt(video ? videoLimit : imageLimit)) changed()
  const size = Number(pending.size)
  if (evidence.kind === 'asset' && size !== evidence.expected.bytes) changed()
  const inspectBytes = evidence.kind === 'stash' ? (video ? Math.min(16, size) : size) : 0
  const length = inspectBytes || size
  const buffer = Buffer.alloc(inspectBytes || Math.min(size, 256 * 1024))
  const digest = createHash('sha256')
  const handle = await fs.promises.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const verifyHandle = async () => {
      const stat = await handle.stat({ bigint: true })
      assertCurrent()
      requirePendingIdentity(stat, pending)
    }
    await verifyHandle()
    for (let offset = 0; offset < length;) {
      const start = inspectBytes ? offset : 0
      const count = Math.min(256 * 1024, length - offset)
      const { bytesRead } = await handle.read(buffer, start, count, offset)
      assertCurrent()
      if (!bytesRead) changed()
      if (!inspectBytes) digest.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    await verifyHandle()
  } finally {
    await handle.close()
  }
  assertCurrent()
  if (evidence.kind === 'stash') evidence.inspect(buffer)
  else if (digest.digest('hex') !== evidence.expected.sha256) changed()
}

// Only the owner retrying a generation may finish an interrupted publication.
// A generic read is deliberately never a cleanup operation.
export async function resumeGenerationPublication(
  target: string, assertCurrent: () => void, evidence: MediaEvidence | { kind: 'row'; expected: object },
): Promise<void> {
  const parts = localPathParts(target).segments
  const dir = path.dirname(target)
  const parent = directoryAt(dir)
  const pending = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  if (!pending?.isFile() || pending.nlink !== 2n) return
  const [folder, version, group, name] = parts.slice(-4)
  const id = path.parse(name).name
  if (!isRecoveryUuid(id)) changed()
  const media = /\.(?:png|jpg|webp|mp4)$/.test(name)
  const stash = media && parts.at(-5) === 'stash' && folder === 'v1' && isRecoveryUuid(version) && isRecoveryUuid(group)
  const asset = media && folder === 'assets' && version === 'v1' && isRecoveryUuid(group)
  const row = folder === 'objects' && version === 'v1' && group === id.slice(0, 2) && name === id + '.json'
  if (evidence.kind === 'stash' ? !stash : evidence.kind === 'asset' ? !asset : !row) changed()
  const prefix = '.' + name + '.'
  const part = stash ? id + '.part' : readDirectoryEntriesSync(dir, 65_536, label).find(entry => {
    if (!entry.isFile()) return false
    const temp = entry.name
    if (row ? !(temp.startsWith(prefix) && temp.endsWith('.tmp') && isRecoveryUuid(temp.slice(prefix.length, -4)))
      : !(temp.endsWith('.part') && isRecoveryUuid(temp.slice(0, -5)))) return false
    const stats = fs.lstatSync(path.join(dir, temp), { bigint: true, throwIfNoEntry: false })
    return stats?.isFile() && sameIdentity(stats, pending)
  })?.name
  if (!part) changed()
  const source = path.join(dir, part)
  assertCurrent()
  if (evidence.kind === 'row') {
    verifyPublication(source, target, parent, pending, jsonLimit, raw => {
      if (!isDeepStrictEqual(parseStrictJson(raw, jsonLimit), evidence.expected)) changed()
    })
  } else {
    await verifyMediaPublication(source, target, parent, pending, evidence, assertCurrent)
  }
  assertCurrent()
  finishPublication(source, target, parent, pending)
}

// Everything in the staged directory is already synced. One rename makes the
// complete set visible, so an interrupted preparation leaves no partial state.
export function publishRecoveryDirectory(stage: string, target: string, assertCurrent: () => void): void {
  const dir = path.dirname(target)
  if (path.dirname(stage) !== dir) throw new Error('找回目录只能在同一位置启用。')
  const parent = directoryAt(dir)
  const staged = directoryAt(stage)
  renameWithTransientRetrySync(stage, target, () => {
    assertCurrent()
    directoryAt(dir, parent)
    directoryAt(stage, staged)
    // POSIX rename silently replaces an empty directory.
    if (inspectPath(target)) throw new Error('找回目录已存在，请核对。')
  })
  syncDirectory(dir, parent)
  directoryAt(target, staged)
}

interface JsonSnapshot {
  stats: fs.BigIntStats
  bytes: Buffer
}

function readJsonSnapshot(file: string): JsonSnapshot | null {
  const stats = inspectPath(file)
  if (!stats) return null
  const bytes = readBoundedFileSync(file, jsonLimit, label)
  assertSnapshot(inspectPath(file), stats)
  return { stats, bytes }
}

function assertUnchanged(file: string, expected: JsonSnapshot | null): void {
  const actual = readJsonSnapshot(file)
  if (!expected && !actual) return
  if (!expected || !actual || !actual.bytes.equals(expected.bytes)) changed()
  assertSnapshot(actual.stats, expected.stats)
}

// Rotation is permitted only over this record's preceding revision. If a
// previous commit stopped after backing up, reuse its exact copy unchanged.
function assertPreviousBackup(current: Buffer, backup: Buffer): void {
  const value = parseStrictJson(current, jsonLimit)
  if (typeof value !== 'object' || !value || !('siteId' in value) || !('userId' in value)
    || (value.siteId !== 'solov' && value.siteId !== 'solov-api') || typeof value.userId !== 'string') changed()
  const owner = { siteId: value.siteId, userId: value.userId } as const
  const deliveryId = 'deliveryId' in value ? value.deliveryId : undefined
  const parse = (bytes: Buffer) => typeof deliveryId === 'string'
    ? parseRecoveryRecord(bytes, owner, deliveryId)
    : parseRecoveryState(bytes, owner)
  const older = parse(backup)
  const newer = parse(current)
  if (older.revision + 1 !== newer.revision) changed()
  if ('source' in older && 'source' in newer && (older.source !== newer.source || older.imageSha256 !== newer.imageSha256
    || older.projectId !== newer.projectId || (older.taskId !== null && older.taskId !== newer.taskId)
    || (older.requestId !== null && older.requestId !== newer.requestId))) changed()
}

/** Proves that an existing backup belongs to the version before the current one. */
export type BackupCheck = (current: Buffer, backup: Buffer) => void

function installJson(
  file: string,
  parent: fs.BigIntStats,
  bytes: Buffer,
  previous: JsonSnapshot | null,
  assertCurrent: () => void,
): JsonSnapshot {
  const dir = path.dirname(file)
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + randomUUID() + '.tmp')
  directoryAt(dir, parent)
  const fd = fs.openSync(tmp, 'wx', 0o600)
  let owned: fs.BigIntStats | undefined
  let committed = false
  try {
    try {
      owned = fs.fstatSync(fd, { bigint: true })
      assertSnapshot(inspectPath(tmp), owned)
      fs.writeFileSync(fd, bytes)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    const staged = readJsonSnapshot(tmp)
    if (!staged || !sameIdentity(staged.stats, owned) || !staged.bytes.equals(bytes)) changed()
    const verify = () => {
      assertCurrent()
      directoryAt(dir, parent)
      assertUnchanged(tmp, staged)
      // For a first publication publishExclusive checks absence immediately
      // before the exclusive link. Replacements must match on every retry.
      if (previous) assertUnchanged(file, previous)
    }
    if (previous) {
      renameWithTransientRetrySync(tmp, file, verify)
      committed = true
      syncDirectory(dir, parent)
    } else {
      verify()
      publishExclusive(tmp, file, parent, staged.stats)
      committed = true
    }
    const saved = readJsonSnapshot(file)
    if (!saved || !sameIdentity(saved.stats, staged.stats) || !saved.bytes.equals(bytes)) changed()
    return saved
  } finally {
    if (!committed && owned) {
      try {
        directoryAt(dir, parent)
        const leftover = inspectPath(tmp)
        if (leftover && sameIdentity(leftover, owned)) fs.unlinkSync(tmp)
      } catch { /* Preserve unexpected files, including interrupted two-link publications. */ }
    }
  }
}

// Receipts are bounded to 64 KiB. Keep the final byte comparison, lock/session
// checks and rename synchronous so an account change cannot interleave.
export async function writeRecoveryJson(
  file: string, expected: Buffer | null, value: unknown, assertCurrent: () => void,
  assertBackup: BackupCheck = assertPreviousBackup,
): Promise<void> {
  writeRecoveryJsonSync(file, expected, value, assertCurrent, assertBackup)
}

/** Same commit without yielding, for a caller whose last check must still hold when the record appears. */
export function writeRecoveryJsonSync(
  file: string, expected: Buffer | null, value: unknown, assertCurrent: () => void,
  assertBackup: BackupCheck = assertPreviousBackup,
): void {
  const bytes = Buffer.from(JSON.stringify(value))
  if (bytes.length > jsonLimit) throw new Error('找回记录超过大小上限。')
  assertCurrent()
  const dir = path.dirname(file)
  const parent = directoryAt(dir)
  const current = readJsonSnapshot(file)
  if (expected === null ? current !== null : !current?.bytes.equals(expected)) changed()
  const backupFile = path.join(dir, '.' + path.basename(file) + '.bak')
  let backup = readJsonSnapshot(backupFile)
  if (!current && backup) changed()
  if (current && !backup?.bytes.equals(current.bytes)) {
    if (backup) assertBackup(current.bytes, backup.bytes)
    backup = installJson(backupFile, parent, current.bytes, backup, () => {
      assertCurrent()
      assertUnchanged(file, current)
    })
  }
  installJson(file, parent, bytes, current, () => {
    assertCurrent()
    assertUnchanged(backupFile, backup)
  })
}

type WriteChunk = (chunk: Buffer) => Promise<void>

// The transport must await each write. Never queue the whole video, certify
// a stream whose producer swallowed a write error, or close a busy handle.
async function receiveSequentially(receive: (write: WriteChunk) => Promise<unknown>, append: WriteChunk): Promise<void> {
  let pending: Promise<void> | undefined
  let failed = false
  let closed = false
  try {
    await receive((chunk) => {
      if (pending || failed || closed) {
        failed = true
        return Promise.reject(new Error('找回文件写入顺序无效。'))
      }
      const writing = append(chunk)
      pending = writing
      void writing.then(() => { pending = undefined }, () => {
        pending = undefined
        failed = true
      })
      return writing
    })
    if (pending || failed) changed()
  } finally {
    closed = true
    if (pending) await Promise.allSettled([pending])
  }
}

// The attempt id has already been recorded. On failure leave this exclusive
// name to the lock-owning recovery path, never delete an uncertain write.
async function writeRecoveryPart(
  file: string, maximum: number, receive: (write: WriteChunk) => Promise<unknown>, assertCurrent: () => void,
  observe?: (chunk: Buffer, offset: number) => void,
): Promise<number> {
  assertCurrent()
  if (path.extname(file) !== '.part') throw new Error('找回临时文件名无效。')
  const dir = path.dirname(file)
  const parent = directoryAt(dir)
  if (inspectPath(file)) throw new Error('找回临时文件已存在，请核对。')
  const handle = await fs.promises.open(file, 'wx', 0o600)
  let bytes = 0
  let written: fs.BigIntStats
  try {
    assertCurrent()
    written = fs.fstatSync(handle.fd, { bigint: true })
    if (written.size !== 0n || written.dev !== parent.dev) changed()
    assertSnapshot(inspectPath(file, parent), written)
    await receiveSequentially(receive, async (chunk) => {
      assertCurrent()
      if (!Buffer.isBuffer(chunk) || chunk.length > maximum - bytes) throw new Error('找回临时文件大小无效。')
      const windowBytes = 1024 * 1024
      for (let offset = 0; offset < chunk.length; offset += windowBytes) {
        if (offset) assertCurrent()
        assertSnapshot(inspectPath(file, parent), written)
        // The digest and prefix must describe the same bytes passed to disk,
        // even if a producer reuses its transport buffer while the write yields.
        const view = chunk.subarray(offset, offset + windowBytes)
        const data = observe ? Buffer.from(view) : view
        await handle.writeFile(data)
        assertCurrent()
        const next = fs.fstatSync(handle.fd, { bigint: true })
        if (!sameIdentity(written, next) || next.size !== BigInt(bytes + data.length)) changed()
        assertSnapshot(fs.lstatSync(file, { bigint: true }), next)
        observe?.(data, bytes)
        bytes += data.length
        written = next
      }
    })
    assertCurrent()
    if (!bytes) throw new Error('找回临时文件为空。')
    assertSnapshot(inspectPath(file, parent), written)
    await handle.sync()
    assertCurrent()
    assertSnapshot(fs.fstatSync(handle.fd, { bigint: true }), written)
    assertSnapshot(inspectPath(file, parent), written)
    syncDirectory(dir, parent)
  } finally {
    await handle.close()
  }
  assertCurrent()
  const closed = inspectPath(file, parent)
  // Windows can publish the final write timestamp only after the last close.
  if (!closed?.isFile() || !sameIdentity(closed, written) || closed.size !== written.size) changed()
  return bytes
}

export async function createRecoveryPart(file: string, bytes: Buffer, assertCurrent: () => void): Promise<void> {
  const maximum = bytes.length >= 16 && bytes.toString('latin1', 4, 8) === 'ftyp' ? videoLimit : imageLimit
  if (!bytes.length || bytes.length > maximum) throw new Error('找回临时文件大小无效。')
  await writeRecoveryPart(file, maximum, (write) => write(bytes), assertCurrent)
}

export async function streamRecoveryVideoPart(
  file: string, receive: (writeChunk: WriteChunk) => Promise<Buffer>, assertCurrent: () => void,
): Promise<{ bytes: number; sha256: string; prefix: Buffer }> {
  const hash = createHash('sha256')
  const prefix = Buffer.alloc(64)
  const bytes = await writeRecoveryPart(file, videoLimit, receive, assertCurrent, (chunk, offset) => {
    hash.update(chunk)
    if (offset < prefix.length) chunk.copy(prefix, offset, 0, prefix.length - offset)
  })
  return { bytes, sha256: hash.digest('hex'), prefix: prefix.subarray(0, bytes) }
}

export async function publishRecoveryFile(part: string, final: string, assertCurrent: () => void): Promise<void> {
  assertCurrent()
  const dir = path.dirname(part)
  if (dir !== path.dirname(final)) throw new Error('找回文件只能在同一目录内发布。')
  const parent = directoryAt(dir)
  const before = inspectPath(part)
  const limit = path.extname(final) === '.mp4' ? videoLimit : imageLimit
  if (!before?.isFile() || before.size <= 0n || before.size > BigInt(limit) || before.dev !== parent.dev) changed()
  if (inspectPath(final)) throw new Error('找回目标已存在，请核对。')
  const fd = fs.openSync(part, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    assertSnapshot(fs.fstatSync(fd, { bigint: true }), before)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  assertCurrent()
  publishExclusive(part, final, parent, before)
}

// Called under the attempt, root and inbox locks with a confirmed prepared
// receipt. Only the part named in that receipt can be the other directory entry.
export async function resumePreparedPublication(
  target: string, attemptId: string, expected: ExpectedMedia, assertCurrent: () => void,
): Promise<void> {
  const [folder, version, deliveryId, name] = localPathParts(target).segments.slice(-4)
  if (folder !== 'recovered' || version !== 'v1' || !isRecoveryUuid(deliveryId) || !isRecoveryUuid(attemptId)
    || !/^asset\.(?:png|jpg|webp|mp4)$/.test(name)) changed()
  const dir = path.dirname(target)
  const parent = directoryAt(dir)
  const pending = fs.lstatSync(target, { bigint: true })
  if (!pending.isFile() || pending.nlink !== 2n) changed()
  const source = path.join(dir, attemptId + '.part')
  assertCurrent()
  await verifyMediaPublication(source, target, parent, pending, { kind: 'asset', expected }, assertCurrent)
  assertCurrent()
  finishPublication(source, target, parent, pending)
}

// Caller holds the pending attempt, root and inbox locks and has revalidated
// the original generation and receipt. Never infer ownership from file age or
// remove an entire directory. A zero-byte part is possible after open('wx').
export async function discardRecoveryPart(file: string, attemptId: string, assertCurrent: () => void): Promise<void> {
  const [folder, version, deliveryId, name] = localPathParts(file).segments.slice(-4)
  if (folder !== 'recovered' || version !== 'v1' || !isRecoveryUuid(deliveryId)
    || !isRecoveryUuid(attemptId) || name !== attemptId + '.part') changed()
  const dir = path.dirname(file)
  const parent = directoryAt(dir)
  const before = inspectPath(file)
  if (!before?.isFile() || before.dev !== parent.dev || before.size > BigInt(videoLimit)) changed()
  assertCurrent()
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try {
    assertSnapshot(fs.fstatSync(fd, { bigint: true }), before)
    assertCurrent()
    directoryAt(dir, parent)
    const [only] = readDirectoryEntriesSync(dir, 1, label)
    if (!only?.isFile() || only.name !== name) changed()
    directoryAt(dir, parent)
    assertSnapshot(fs.fstatSync(fd, { bigint: true }), before)
    assertSnapshot(inspectPath(file), before)
    fs.unlinkSync(file)
  } finally {
    fs.closeSync(fd)
  }
  syncDirectory(dir, parent)
  if (inspectPath(file)) changed()
}
