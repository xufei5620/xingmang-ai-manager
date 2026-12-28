import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { assertNoReparseComponents, ensureSafeDataDirectory, localPathPresentSync, readSafeUtf8FileSync } from './safe-local-data'
import { resolveRelocatedPath } from './relocated-folders'
import { sameLocalPathIdentity } from './path-identity'

const label = '作品保存记录'
const maximumRecordBytes = 2_048
const active = new Map<string, Promise<void>>()
const recordWriteCodes = ['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EBUSY', 'EAGAIN', 'ETXTBSY'] as const
export type AssetPublicationWriteCode = typeof recordWriteCodes[number]
export type AssetPublicationWarning = (code: AssetPublicationWriteCode) => void

interface Destination {
  userId: number
  filePath: string
  publicationDirectory?: string
}

interface Staging extends Destination {
  temporaryPath: string
  onPublicationRecordUnavailable?: AssetPublicationWarning
  onPublished?: () => void
  onCleanupPending?: () => void
}

interface Publication extends Staging {
  parent: fs.BigIntStats
  source: fs.BigIntStats
  digest: string
  record?: string
  recordIdentity?: fs.BigIntStats
  unrecorded?: boolean
}

function changed(): never {
  throw new Error('保存中的作品文件已变化，无法确认归属')
}

// The media directory can belong to an imported project. A file found in
// that directory must never be its own authority to remove another name.
export function assetPublicationDirectory(injected?: string): string | undefined {
  if (!process.versions.electron) {
    if (injected === undefined) return undefined
    if (!path.isAbsolute(injected)) changed()
    return resolveRelocatedPath(injected)
  }
  const { app } = require('electron') as typeof import('electron')
  const root = app.getPath('userData')
  if (!root || !path.isAbsolute(root)) changed()
  return resolveRelocatedPath(path.join(root, 'asset-publications-v1'))
}

function sameIdentity(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
}

function inspect(file: string): fs.BigIntStats {
  assertNoReparseComponents(file, label)
  const stats = fs.lstatSync(file, { bigint: true })
  if (!stats.isFile() || stats.ino === 0n || !sameLocalPathIdentity(fs.realpathSync.native(file), resolveRelocatedPath(file))) changed()
  return stats
}

function parentOf(file: string): fs.BigIntStats {
  const parent = resolveRelocatedPath(path.dirname(file))
  assertNoReparseComponents(parent, label)
  const stats = fs.lstatSync(parent, { bigint: true })
  if (!stats.isDirectory() || stats.ino === 0n) changed()
  return stats
}

function recordFor(destination: Destination, source: fs.BigIntStats): string | undefined {
  if (!destination.publicationDirectory) return undefined
  // A second writer colliding on the same random id gets a different record.
  const key = createHash('sha256').update(JSON.stringify([
    destination.userId, path.resolve(destination.filePath), String(source.dev), String(source.ino),
  ])).digest('hex')
  return path.join(destination.publicationDirectory, key + '.json')
}

function encode(p: Publication): string {
  if (!p.recordIdentity) changed()
  return JSON.stringify({
    version: 1, userId: p.userId, target: path.basename(p.filePath), temp: path.basename(p.temporaryPath),
    recordDev: String(p.recordIdentity.dev), recordIno: String(p.recordIdentity.ino),
    dev: String(p.source.dev), ino: String(p.source.ino), directory: String(p.parent.ino),
    bytes: String(p.source.size), modified: String(p.source.mtimeNs), digest: p.digest,
  })
}

function assertExpected(p: Publication, actual: fs.BigIntStats, links: bigint): void {
  if (!actual.isFile() || actual.nlink !== links || !sameIdentity(p.source, actual)
    || actual.size !== p.source.size || actual.mtimeNs !== p.source.mtimeNs) changed()
}

function assertRecord(p: Publication): void {
  if (p.unrecorded && p.record) {
    assertNoReparseComponents(path.dirname(p.record), label)
    if (localPathPresentSync(p.record)) changed()
    return
  }
  if (p.record && (!p.recordIdentity || !sameIdentity(p.recordIdentity, inspect(p.record))
    || readSafeUtf8FileSync(p.record, label, maximumRecordBytes) !== encode(p))) changed()
}

function assertPair(p: Publication): void {
  if (!sameIdentity(parentOf(p.filePath), p.parent)) changed()
  assertRecord(p)
  assertExpected(p, inspect(p.filePath), 2n)
  assertExpected(p, inspect(p.temporaryPath), 2n)
}

async function hashFile(handle: fs.promises.FileHandle, before: fs.BigIntStats): Promise<string> {
  const digest = createHash('sha256')
  const size = Number(before.size)
  const chunk = Buffer.allocUnsafe(Math.min(size, 1024 * 1024))
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - offset), offset)
    if (!bytesRead) changed()
    digest.update(chunk.subarray(0, bytesRead))
    offset += bytesRead
  }
  const after = await handle.stat({ bigint: true })
  if (!sameIdentity(before, after) || before.nlink !== after.nlink || before.size !== after.size
    || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) changed()
  return digest.digest('hex')
}

// A failed wx open never confers ownership. Even a successful open only
// permits cleanup of that exact single-link file until publication starts.
function discard(file: string, owned: fs.BigIntStats): boolean {
  try {
    const current = inspect(file)
    if (current.nlink !== 1n || !sameIdentity(owned, current)) return false
    fs.unlinkSync(file)
    return true
  } catch { return false }
}

export async function discardAssetStage(file: string, handle: fs.promises.FileHandle): Promise<void> {
  const owned = await handle.stat({ bigint: true }).catch(() => null)
  await handle.close().catch(() => undefined)
  if (owned) discard(file, owned)
}

async function prepareRecord(p: Publication): Promise<void> {
  if (!p.record) return
  let record: fs.promises.FileHandle | undefined
  let step: 'directory' | 'write' | 'verify' = 'directory'
  try {
    ensureSafeDataDirectory(path.dirname(p.record), label)
    step = 'write'
    record = await fs.promises.open(p.record, 'wx', 0o600)
    step = 'verify'
    p.recordIdentity = await record.stat({ bigint: true })
    const contents = encode(p)
    step = 'write'
    await record.writeFile(contents)
    await record.sync()
    step = 'verify'
    const owned = await record.stat({ bigint: true })
    if (!sameIdentity(owned, inspect(p.record)) || owned.nlink !== 1n) changed()
    step = 'write'
    await record.close()
  } catch (error) {
    if (record) {
      await record.close().catch(() => undefined)
      if (!p.recordIdentity || !discard(p.record, p.recordIdentity)) throw error
    }
    // A full or read-only profile must not block another writable volume.
    // Never downgrade a failed identity check, a collision, or an ambiguous
    // partial write. Only this live writer can finish without a receipt.
    const reason = error as NodeJS.ErrnoException
    const code = recordWriteCodes.find(value => value === reason?.code)
    if (!code || step === 'verify' || (step === 'directory' && reason.syscall !== 'mkdir')) throw error
    p.recordIdentity = undefined
    p.unrecorded = true
    assertRecord(p)
    const warn = p.onPublicationRecordUnavailable
    try { await warn?.(code) } catch { /* The log can be on the same full disk. */ }
  }
}

function retireRecord(p: Publication): void {
  if (!p.record || !p.recordIdentity) return
  try {
    assertRecord(p)
    discard(p.record, p.recordIdentity)
  } catch { /* Never roll back a committed file for journal cleanup. */ }
}

async function verifyDigest(p: Publication, links: bigint): Promise<void> {
  if (links === 2n) assertPair(p)
  else assertExpected(p, inspect(p.filePath), 1n)
  const handle = await fs.promises.open(p.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    assertExpected(p, opened, links)
    if (links === 2n) assertPair(p)
    if (await hashFile(handle, opened) !== p.digest) changed()
  } finally {
    await handle.close()
  }
}

// Only the exact proven pair can pass this point. A normal media read still
// requires one link. Revalidate after each wait, including the last attempt.
async function finish(p: Publication, recovering: boolean): Promise<void> {
  if (recovering) await verifyDigest(p, 2n)
  const delays = [20, 40, 80, 160, 320, 500, 500]
  for (let attempt = 0; ; attempt++) {
    assertPair(p)
    try {
      await fs.promises.rm(p.temporaryPath)
      break
    } catch (error) {
      // An unlink can have committed even when its acknowledgement failed.
      if (!fs.lstatSync(p.temporaryPath, { throwIfNoEntry: false })) {
        if (p.digest) await verifyDigest(p, 1n)
        break
      }
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= delays.length || !['EPERM', 'EACCES', 'EBUSY', 'EAGAIN'].includes(code ?? '')) {
        // Only a durable receipt and the exact bytes this writer published
        // can stand in for a second copy. Recheck both names after the read.
        if (p.recordIdentity && p.onCleanupPending) {
          await verifyDigest(p, 2n)
          assertPair(p)
          p.onCleanupPending()
        }
        throw error
      }
      await new Promise(resolve => setTimeout(resolve, delays[attempt]))
    }
  }
  if (!sameIdentity(parentOf(p.filePath), p.parent)) changed()
  assertExpected(p, inspect(p.filePath), 1n)
  retireRecord(p)
}

// Register the writer before link can become visible. A concurrent preview
// waits for that same operation instead of cleaning up the writer's name.
function finishOnce(p: Publication, link?: () => Promise<void>): Promise<void> {
  const key = p.record ?? (p.filePath + ':' + p.source.ino)
  const running = active.get(key)
  if (running) {
    if (link) changed()
    return running
  }
  const pending = (link ? link().then(() => finish(p, false)) : finish(p, true)).finally(() => active.delete(key))
  active.set(key, pending)
  return pending
}

// The handle was opened with wx by this writer. Once link succeeds, never
// retract the final name, even if a scanner holds the old name for seconds.
export async function publishAssetStage(
  stage: Staging, handle: fs.promises.FileHandle, size: number, expectedDigest?: string,
): Promise<void> {
  let source: fs.BigIntStats | undefined
  let linked = false
  let prepared: Publication | undefined
  try {
    source = await handle.stat({ bigint: true })
    if (!source.isFile() || source.nlink !== 1n || source.size !== BigInt(size) || size < 1) changed()
    const digest = !stage.publicationDirectory ? '' : expectedDigest ?? await hashFile(handle, source)
    await handle.close()
    const closed = inspect(stage.temporaryPath)
    if (!sameIdentity(source, closed) || source.size !== closed.size || closed.nlink !== 1n) changed()
    const parent = parentOf(stage.filePath)
    if (parent.dev !== closed.dev || path.dirname(stage.filePath) !== path.dirname(stage.temporaryPath)) changed()
    const p = { ...stage, parent, source: closed, digest, record: recordFor(stage, closed) }
    await prepareRecord(p)
    prepared = p
    if (!sameIdentity(parentOf(p.filePath), parent)) changed()
    assertRecord(p)
    assertExpected(p, inspect(p.temporaryPath), 1n)
    await finishOnce(p, async () => {
      await fs.promises.link(p.temporaryPath, p.filePath)
      linked = true
      stage.onPublished?.()
    })
  } catch (error) {
    await handle.close().catch(() => undefined)
    if (!linked && source) {
      discard(stage.temporaryPath, source)
      if (prepared && !fs.existsSync(stage.temporaryPath)) retireRecord(prepared)
    }
    throw error
  }
}

export async function storeAssetBytes(stage: Staging, bytes: Buffer): Promise<void> {
  const handle = await fs.promises.open(stage.temporaryPath, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } catch (error) {
    await discardAssetStage(stage.temporaryPath, handle)
    throw error
  }
  const digest = stage.publicationDirectory ? createHash('sha256').update(bytes).digest('hex') : undefined
  await publishAssetStage(stage, handle, bytes.length, digest)
}

// This is only for paths selected by the owned store under user-N/date.
// Local imports and arbitrary read helpers can never finish a publication.
export async function resumeAssetPublication(destination: Destination, maximumBytes: number): Promise<void> {
  if (!destination.publicationDirectory) return
  const { filePath, userId } = destination
  const target = await fs.promises.lstat(filePath, { bigint: true }).catch(() => null)
  if (!target?.isFile() || target.nlink !== 2n || target.size < 1n || target.size > BigInt(maximumBytes)) return
  const record = recordFor(destination, target)
  if (!record) return
  const running = active.get(record)
  if (running) return running
  const raw = readSafeUtf8FileSync(record, label, maximumRecordBytes)
  if (!raw) return
  let data: { temp?: unknown; digest?: unknown }
  try { data = JSON.parse(raw) } catch { return changed() }
  const directory = path.dirname(filePath)
  const prefix = '.' + path.basename(filePath) + '.'
  if (path.basename(path.dirname(directory)) !== 'user-' + userId || !/^\d{4}-\d{2}-\d{2}$/.test(path.basename(directory))
    || typeof data?.temp !== 'string' || !data.temp.startsWith(prefix) || !/^(?:[0-9a-f]{32}|[0-9a-f]{64})\.tmp$/.test(data.temp.slice(prefix.length))
    || typeof data.digest !== 'string' || !/^[0-9a-f]{64}$/.test(data.digest)) changed()
  const p = {
    ...destination, temporaryPath: path.join(directory, data.temp), source: target, parent: parentOf(filePath),
    digest: data.digest, record, recordIdentity: inspect(record),
  }
  if (encode(p) !== raw) changed()
  await finishOnce(p)
}
