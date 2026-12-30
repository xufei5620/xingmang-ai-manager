import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { sameLocalPathIdentity, sameLocalPathIdentityAsync } from './path-identity'
import { resolveRelocatedPath } from './relocated-folders'

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.nlink === right.nlink
}

function sameFileSnapshot(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return sameFileIdentity(left, right)
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
}

export class MultipleLinksError extends Error {}

function assertSingleLinkRegularFile(stats: fs.BigIntStats, label: string): void {
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) {
    if (stats.isFile() && stats.nlink > 1n) throw new MultipleLinksError(`${label}必须是单链接普通文件`)
    throw new Error(`${label}必须是单链接普通文件`)
  }
}

function pathSnapshotSync(filePath: string, label: string): fs.BigIntStats {
  const before = fs.lstatSync(filePath, { bigint: true })
  assertSingleLinkRegularFile(before, label)
  const canonical = fs.realpathSync.native(filePath)
  const after = fs.lstatSync(filePath, { bigint: true })
  assertSingleLinkRegularFile(after, label)
  if (!sameFileSnapshot(before, after)) throw new Error(`${label}在路径校验期间发生变化`)
  if (!sameLocalPathIdentity(canonical, filePath)) {
    throw new Error(`${label}不能经过符号链接或目录联接`)
  }
  return after
}

async function pathSnapshot(filePath: string, label: string, asyncIdentity = false): Promise<fs.BigIntStats> {
  const before = await fs.promises.lstat(filePath, { bigint: true })
  assertSingleLinkRegularFile(before, label)
  const canonical = await fs.promises.realpath(filePath)
  const after = await fs.promises.lstat(filePath, { bigint: true })
  assertSingleLinkRegularFile(after, label)
  if (!sameFileSnapshot(before, after)) throw new Error(`${label}在路径校验期间发生变化`)
  if (!(asyncIdentity ? await sameLocalPathIdentityAsync(canonical, filePath) : sameLocalPathIdentity(canonical, filePath))) {
    throw new Error(`${label}不能经过符号链接或目录联接`)
  }
  return after
}

/** 项目里的文件按原路径检查，不跟随目录搬家。标记仅供显示，实际打开前须重新核对。 */
export async function inspectBoundedOriginal(filePath: string, label: string): Promise<{ size: number; identity: string }> {
  const stats = await pathSnapshot(filePath, label, true)
  return { size: Number(stats.size), identity: [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':') }
}

/** 只用于安排读取顺序和分配上限。真正读取时仍要重新核对路径、文件和大小。 */
export async function readBoundedFileSize(requestedPath: string, label: string): Promise<number> {
  const stats = await pathSnapshot(resolveRelocatedPath(requestedPath), label)
  return Number(stats.size)
}

function readBufferSize(stats: fs.BigIntStats, maximumBytes: number, label: string): number {
  if (stats.size > BigInt(maximumBytes)) {
    throw new Error(`${label}超过 ${Math.floor(maximumBytes / 1024)} KB 安全上限`)
  }
  return Number(stats.size)
}

export function readBoundedUtf8FileSync(
  requestedPath: string,
  maximumBytes: number,
  label: string,
): string {
  return readBoundedFileSync(requestedPath, maximumBytes, label).toString('utf8')
}

/**
 * The raw bytes behind readBoundedUtf8FileSync, for callers that must tell an
 * invalid UTF-8 file apart from one that merely contains U+FFFD: decoding
 * replaces bad sequences silently, and Codex refuses such a config outright.
 */
export function readBoundedFileSync(
  requestedPath: string,
  maximumBytes: number,
  label: string,
): Buffer {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    throw new Error(`${label}读取上限无效`)
  }
  const filePath = resolveRelocatedPath(requestedPath)
  const pathBeforeOpen = pathSnapshotSync(filePath, label)
  const descriptor = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  )
  try {
    const before = fs.fstatSync(descriptor, { bigint: true })
    assertSingleLinkRegularFile(before, label)
    if (!sameFileSnapshot(pathBeforeOpen, before)) throw new Error(`${label}在打开期间发生变化`)
    const buffer = Buffer.allocUnsafe(readBufferSize(before, maximumBytes, label))
    let offset = 0
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(descriptor, buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const after = fs.fstatSync(descriptor, { bigint: true })
    const pathAfterRead = pathSnapshotSync(filePath, label)
    if (
      offset !== buffer.length
      || !sameFileSnapshot(before, after)
      || !sameFileSnapshot(after, pathAfterRead)
    ) {
      throw new Error(`${label}在读取过程中发生变化`)
    }
    return buffer
  } finally {
    fs.closeSync(descriptor)
  }
}

export async function readBoundedUtf8File(
  filePath: string,
  maximumBytes: number,
  label: string,
): Promise<string> {
  return (await readBoundedFile(filePath, maximumBytes, label)).toString('utf8')
}

interface OriginalReadGuard {
  readonly originalPath: true
  readonly asyncIdentity?: true
  assertCurrent(): void
}

export async function readBoundedFile(
  requestedPath: string,
  maximumBytes: number,
  label: string,
  options?: OriginalReadGuard,
): Promise<Buffer> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    throw new Error(`${label}读取上限无效`)
  }
  // Explicitly selected originals must be checked as supplied, before any
  // home relocation. A revoked reader may finish only its current chunk.
  options?.assertCurrent()
  const filePath = options?.originalPath ? requestedPath : resolveRelocatedPath(requestedPath)
  const pathBeforeOpen = await pathSnapshot(filePath, label, options?.asyncIdentity)
  options?.assertCurrent()
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  )
  try {
    options?.assertCurrent()
    const before = await handle.stat({ bigint: true })
    options?.assertCurrent()
    assertSingleLinkRegularFile(before, label)
    if (!sameFileSnapshot(pathBeforeOpen, before)) throw new Error(`${label}在打开期间发生变化`)
    const buffer = Buffer.allocUnsafe(readBufferSize(before, maximumBytes, label))
    let offset = 0
    while (offset < buffer.length) {
      const length = options ? Math.min(1024 * 1024, buffer.length - offset) : buffer.length - offset
      const { bytesRead } = await handle.read(buffer, offset, length, offset)
      options?.assertCurrent()
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    options?.assertCurrent()
    const pathAfterRead = await pathSnapshot(filePath, label, options?.asyncIdentity)
    if (
      offset !== buffer.length
      || !sameFileSnapshot(before, after)
      || !sameFileSnapshot(after, pathAfterRead)
    ) {
      throw new Error(`${label}在读取过程中发生变化`)
    }
    options?.assertCurrent()
    return buffer
  } finally {
    await handle.close()
  }
}

/**
 * The first maximumBytes of a file, with the same checks as readBoundedFile, for a file that may be
 * far larger than what the caller needs (a chat attachment reads only the start of a long log).
 */
export async function readBoundedFilePrefix(
  requestedPath: string,
  maximumBytes: number,
  label: string,
): Promise<{ bytes: Buffer; size: number; complete: boolean }> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    throw new Error(`${label}读取上限无效`)
  }
  const filePath = resolveRelocatedPath(requestedPath)
  const pathBeforeOpen = await pathSnapshot(filePath, label)
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  )
  try {
    const before = await handle.stat({ bigint: true })
    assertSingleLinkRegularFile(before, label)
    if (!sameFileSnapshot(pathBeforeOpen, before)) throw new Error(`${label}在打开期间发生变化`)
    const size = Number(before.size)
    const buffer = Buffer.allocUnsafe(Math.min(size, maximumBytes))
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    const pathAfterRead = await pathSnapshot(filePath, label)
    if (
      offset !== buffer.length
      || !sameFileSnapshot(before, after)
      || !sameFileSnapshot(after, pathAfterRead)
    ) {
      throw new Error(`${label}在读取过程中发生变化`)
    }
    return { bytes: buffer, size, complete: buffer.length === size }
  } finally {
    await handle.close()
  }
}

export interface BoundedFileDigest {
  sha256: string
  size: number
  /** The first `headBytes` bytes asked for, fewer when the file is shorter. */
  head: Buffer
}

/**
 * readBoundedFile's checks without holding the whole file: the bundled
 * acceleration core is tens of megabytes, and all a caller looks at is its
 * digest and a few header bytes. Hashing in chunks also keeps each step on
 * the main thread short instead of one long digest of the whole buffer.
 */
export async function readBoundedFileDigest(
  requestedPath: string,
  maximumBytes: number,
  label: string,
  headBytes = 0,
  options?: OriginalReadGuard,
): Promise<BoundedFileDigest> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    throw new Error(`${label}读取上限无效`)
  }
  options?.assertCurrent()
  const filePath = options?.originalPath ? requestedPath : resolveRelocatedPath(requestedPath)
  const pathBeforeOpen = await pathSnapshot(filePath, label)
  options?.assertCurrent()
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  )
  try {
    options?.assertCurrent()
    const before = await handle.stat({ bigint: true })
    options?.assertCurrent()
    assertSingleLinkRegularFile(before, label)
    if (!sameFileSnapshot(pathBeforeOpen, before)) throw new Error(`${label}在打开期间发生变化`)
    const size = readBufferSize(before, maximumBytes, label)
    const hash = createHash('sha256')
    const head = Buffer.alloc(Math.min(Math.max(headBytes, 0), size))
    const buffer = Buffer.allocUnsafe(Math.min(Math.max(size, 1), 1024 * 1024))
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
      options?.assertCurrent()
      if (bytesRead === 0) break
      if (offset < head.length) buffer.copy(head, offset, 0, Math.min(bytesRead, head.length - offset))
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    options?.assertCurrent()
    const pathAfterRead = await pathSnapshot(filePath, label)
    if (
      offset !== size
      || !sameFileSnapshot(before, after)
      || !sameFileSnapshot(after, pathAfterRead)
    ) {
      throw new Error(`${label}在读取过程中发生变化`)
    }
    options?.assertCurrent()
    return { sha256: hash.digest('hex'), size, head }
  } finally {
    await handle.close()
  }
}

export async function copyBoundedFileExclusive(
  requestedSourcePath: string,
  targetPath: string,
  maximumBytes: number,
  label: string,
): Promise<number> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    throw new Error(`${label}复制上限无效`)
  }
  const sourcePath = resolveRelocatedPath(requestedSourcePath)
  const pathBeforeOpen = await pathSnapshot(sourcePath, label)
  const source = await fs.promises.open(
    sourcePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  )
  let target: fs.promises.FileHandle | undefined
  let targetCreated = false
  let completed = false
  try {
    const before = await source.stat({ bigint: true })
    assertSingleLinkRegularFile(before, label)
    if (!sameFileSnapshot(pathBeforeOpen, before)) throw new Error(`${label}在打开期间发生变化`)
    const size = readBufferSize(before, maximumBytes, label)
    target = await fs.promises.open(targetPath, 'wx', 0o600)
    targetCreated = true
    const buffer = Buffer.allocUnsafe(Math.min(Math.max(size, 1), 1024 * 1024))
    let offset = 0
    while (offset < size) {
      const length = Math.min(buffer.length, size - offset)
      const { bytesRead } = await source.read(buffer, 0, length, offset)
      if (bytesRead === 0) throw new Error(`${label}在复制过程中发生变化`)
      let written = 0
      while (written < bytesRead) {
        const result = await target.write(buffer, written, bytesRead - written, offset + written)
        if (result.bytesWritten === 0) throw new Error(`${label}复制写入失败`)
        written += result.bytesWritten
      }
      offset += bytesRead
    }
    await target.sync()
    const after = await source.stat({ bigint: true })
    const pathAfterRead = await pathSnapshot(sourcePath, label)
    if (!sameFileSnapshot(before, after) || !sameFileSnapshot(after, pathAfterRead)) {
      throw new Error(`${label}在复制过程中发生变化`)
    }
    completed = true
    return size
  } finally {
    await target?.close().catch(() => undefined)
    await source.close().catch(() => undefined)
    if (!completed && targetCreated) await fs.promises.rm(targetPath, { force: true }).catch(() => undefined)
  }
}
