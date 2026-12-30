import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { sameLocalPathIdentity } from './path-identity'
import { resolveRelocatedPath } from './relocated-folders'

function existingPathIsReparsePoint(filePath: string): boolean {
  try {
    const realPath = fs.realpathSync(filePath)
    return !sameLocalPathIdentity(realPath, filePath)
  } catch {
    return true
  }
}

// One synchronous walk, including the existing prefix of a missing path.
// Windows checks the entire chain again in sameLocalPathIdentity at finish.
export function createReparseCheck(label: string) {
  let deepest: string | undefined
  function verify(component: string): void {
    if (existingPathIsReparsePoint(component)) throw new Error(`${label}不能经过符号链接或目录联接`)
  }
  return {
    visit(component: string, stats: fs.Stats | fs.BigIntStats): void {
      if (process.platform === 'win32') {
        if (stats.isSymbolicLink()) throw new Error(`${label}不能经过符号链接或目录联接`)
        deepest = component
      } else verify(component)
    },
    finish(): void {
      if (deepest !== undefined) verify(deepest)
    },
  }
}

export function assertNoReparseComponents(targetPath: string, label: string): void {
  const resolved = resolveRelocatedPath(targetPath)
  const { root } = path.parse(resolved)
  const check = createReparseCheck(label)
  let current = root
  for (const segment of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    let stats: fs.Stats
    try {
      stats = fs.lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw new Error(`${label}无法验证路径组件`)
    }
    check.visit(current, stats)
  }
  check.finish()
}

export interface ReparseComponent {
  /** 路径上第一个被重定向的那一级（原样，未解析）。 */
  component: string
  /** 它实际指向的位置；解析不出来（链接已失效）时为 null。 */
  target: string | null
}

/**
 * Read-only twin of `assertNoReparseComponents` for diagnostics: walks the same
 * components with the same test and reports the first one that would make the
 * assertion throw. It never relaxes or replaces the assertion — every writer
 * still goes through `assertNoReparseComponents`. A component that cannot be
 * inspected (other than a missing one) is reported with a null target, because
 * the assertion rejects that case too.
 */
export function findReparseComponent(targetPath: string): ReparseComponent | null {
  const resolved = path.resolve(targetPath)
  const parsed = path.parse(resolved)
  const relative = resolved.slice(parsed.root.length)
  let current = parsed.root
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    try {
      fs.lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      return { component: current, target: null }
    }
    if (existingPathIsReparsePoint(current)) {
      let target: string | null = null
      try {
        target = fs.realpathSync(current)
      } catch {
        // A dangling link: the assertion rejects it all the same.
      }
      return { component: current, target }
    }
  }
  return null
}

export function ensureSafeDataDirectory(requestedDirectory: string, label: string): void {
  const directory = resolveRelocatedPath(requestedDirectory)
  assertNoReparseComponents(path.dirname(directory), label)
  fs.mkdirSync(directory, { recursive: true })
  assertNoReparseComponents(directory, label)
  const stats = fs.lstatSync(directory)
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`${label}必须是普通目录`)
}

// The per-file half of assertSafeDataFile. Its realpath identity check resolves
// every ancestor too, so a directory swapped for a link after the caller walked
// it is still refused here.
function safeDataFileStats(filePath: string, label: string): fs.Stats | null {
  try {
    const stats = fs.lstatSync(filePath)
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
      throw new Error(`${label}必须是单链接普通文件`)
    }
    const realPath = fs.realpathSync(filePath)
    if (!sameLocalPathIdentity(realPath, filePath)) {
      throw new Error(`${label}不能经过符号链接或目录联接`)
    }
    return stats
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function assertSafeDataFile(requestedPath: string, label: string): boolean {
  const filePath = resolveRelocatedPath(requestedPath)
  assertNoReparseComponents(path.dirname(filePath), label)
  return safeDataFileStats(filePath, label) !== null
}

/**
 * 只问这个位置上有没有东西：不跟随最后一级的链接、不读内容。看不准的（没权限、上级是个文件）一律当有。
 * 给「从没配置过」这类判断用（决定单 D7）：说不准时宁可当有，什么都不替客户写。
 */
export function localPathPresentSync(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true
  }
  // Windows answers ENOENT, not ENOTDIR, for a path under a file. Only call the path absent
  // when the nearest ancestor that exists is a directory; links are followed here so a home
  // folder moved off C: by a junction still counts as a directory.
  for (let current = path.dirname(targetPath); ; current = path.dirname(current)) {
    try {
      return !fs.statSync(current).isDirectory()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true
    }
    if (path.dirname(current) === current) return false
  }
}

// assertSafeDataFile for many files of one directory, for a caller that checks
// them all on every save (chat history: up to 200 conversation files, every
// couple of seconds while a reply streams). The directory's ancestors are walked
// once instead of once per file - on Windows that walk is dozens of synchronous
// lstat calls - and every per-file check above still runs for each file.
// Returns each file's size, or null where the file does not exist.
export function assertSafeDataFiles(requestedDirectory: string, names: readonly string[], label: string): Array<number | null> {
  const directory = resolveRelocatedPath(requestedDirectory)
  assertNoReparseComponents(directory, label)
  return names.map((name) => {
    if (!name || name === '.' || name === '..' || path.basename(name) !== name) throw new Error(`${label}文件名无效`)
    return safeDataFileStats(path.join(directory, name), label)?.size ?? null
  })
}

function validateReadLimit(maximumBytes: number | undefined, label: string): void {
  if (maximumBytes !== undefined && (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0)) {
    throw new Error(`${label}读取上限无效`)
  }
}

/** 只有核过已打开文件的实际大小，调用方才能按超限恢复，不能把读取失败当损坏。 */
export class SafeDataReadLimitError extends Error {}

function assertWithinReadLimit(size: number, maximumBytes: number | undefined, label: string): void {
  if (maximumBytes !== undefined && size > maximumBytes) {
    throw new SafeDataReadLimitError(`${label}超过 ${Math.floor(maximumBytes / 1024)} KB 安全上限`)
  }
}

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

function safeNumericSize(size: bigint, label: string): number {
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${label}大小超出安全范围`)
  return Number(size)
}

function validateOpenedSafeDataFile(
  filePath: string,
  opened: fs.BigIntStats,
  label: string,
): void {
  const current = fs.lstatSync(filePath, { bigint: true })
  const realPath = fs.realpathSync(filePath)
  if (
    !opened.isFile()
    || !current.isFile()
    || current.isSymbolicLink()
    || opened.nlink !== 1n
    || current.nlink !== 1n
    || !sameFileIdentity(opened, current)
    || !sameLocalPathIdentity(realPath, filePath)
  ) {
    throw new Error(`${label}在打开期间发生变化`)
  }
}

function openSafeDataFileSync(filePath: string, label: string): number | null {
  if (!assertSafeDataFile(filePath, label)) return null
  const descriptor = fs.openSync(filePath, 'r')
  try {
    validateOpenedSafeDataFile(filePath, fs.fstatSync(descriptor, { bigint: true }), label)
    return descriptor
  } catch (error) {
    fs.closeSync(descriptor)
    throw error
  }
}

async function openSafeDataFile(filePath: string, label: string): Promise<fs.promises.FileHandle | null> {
  if (!assertSafeDataFile(filePath, label)) return null
  const handle = await fs.promises.open(filePath, 'r')
  try {
    validateOpenedSafeDataFile(filePath, await handle.stat({ bigint: true }), label)
    return handle
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

async function openSafeDataFileForAppend(
  filePath: string,
  label: string,
): Promise<{ handle: fs.promises.FileHandle; snapshot: fs.BigIntStats }> {
  assertNoReparseComponents(path.dirname(path.resolve(filePath)), label)
  const existed = assertSafeDataFile(filePath, label)
  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(filePath, existed ? 'r+' : 'wx', 0o600)
  } catch (error) {
    if (existed || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (!assertSafeDataFile(filePath, label)) throw error
    handle = await fs.promises.open(filePath, 'r+', 0o600)
  }
  try {
    const opened = await handle.stat({ bigint: true })
    validateOpenedSafeDataFile(filePath, opened, label)
    safeNumericSize(opened.size, label)
    return { handle, snapshot: opened }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

function openSafeDataFileForAppendSync(
  filePath: string,
  label: string,
): { descriptor: number; snapshot: fs.BigIntStats } {
  assertNoReparseComponents(path.dirname(path.resolve(filePath)), label)
  const existed = assertSafeDataFile(filePath, label)
  let descriptor: number
  try {
    descriptor = fs.openSync(filePath, existed ? 'r+' : 'wx', 0o600)
  } catch (error) {
    if (existed || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (!assertSafeDataFile(filePath, label)) throw error
    descriptor = fs.openSync(filePath, 'r+', 0o600)
  }
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true })
    validateOpenedSafeDataFile(filePath, opened, label)
    safeNumericSize(opened.size, label)
    return { descriptor, snapshot: opened }
  } catch (error) {
    fs.closeSync(descriptor)
    throw error
  }
}

export function readSafeUtf8FileSync(
  requestedPath: string,
  label: string,
  maximumBytes?: number,
): string | null {
  return readSafeFileBytesSync(requestedPath, label, maximumBytes)?.toString('utf8') ?? null
}

export function readSafeFileBytesSync(
  requestedPath: string,
  label: string,
  maximumBytes: number | undefined,
): Buffer | null {
  validateReadLimit(maximumBytes, label)
  const filePath = resolveRelocatedPath(requestedPath)
  const descriptor = openSafeDataFileSync(filePath, label)
  if (descriptor === null) return null
  try {
    const before = fs.fstatSync(descriptor, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n) throw new Error(`${label}在读取前发生变化`)
    const size = safeNumericSize(before.size, label)
    assertWithinReadLimit(size, maximumBytes, label)
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(descriptor, buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const after = fs.fstatSync(descriptor, { bigint: true })
    if (offset !== buffer.length || !sameFileSnapshot(before, after)) {
      throw new Error(`${label}在读取过程中发生变化`)
    }
    validateOpenedSafeDataFile(filePath, after, label)
    return buffer
  } finally {
    fs.closeSync(descriptor)
  }
}

export async function readSafeUtf8File(
  requestedPath: string,
  label: string,
  maximumBytes?: number,
): Promise<string | null> {
  const bytes = await readSafeFileBytes(requestedPath, label, maximumBytes)
  return bytes?.toString('utf8') ?? null
}

/** 需要核对编码的调用方必须在解码前拿到同一次安全读取的原始字节。 */
export async function readSafeFileBytes(
  requestedPath: string,
  label: string,
  maximumBytes: number | undefined,
): Promise<Buffer | null> {
  validateReadLimit(maximumBytes, label)
  const filePath = resolveRelocatedPath(requestedPath)
  const handle = await openSafeDataFile(filePath, label)
  if (!handle) return null
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n) throw new Error(`${label}在读取前发生变化`)
    const size = safeNumericSize(before.size, label)
    assertWithinReadLimit(size, maximumBytes, label)
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (offset !== buffer.length || !sameFileSnapshot(before, after)) {
      throw new Error(`${label}在读取过程中发生变化`)
    }
    validateOpenedSafeDataFile(filePath, after, label)
    return buffer
  } finally {
    await handle.close()
  }
}

export interface SafeAppendOptions {
  /** fsync before closing, for journals whose records must survive a crash. */
  durable?: boolean
}

export async function appendSafeUtf8File(
  requestedPath: string,
  content: string,
  label: string,
  options: SafeAppendOptions = {},
): Promise<void> {
  const filePath = resolveRelocatedPath(requestedPath)
  const { handle, snapshot } = await openSafeDataFileForAppend(filePath, label)
  try {
    const buffer = Buffer.from(content, 'utf8')
    const position = safeNumericSize(snapshot.size, label)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(
        buffer,
        offset,
        buffer.length - offset,
        position + offset,
      )
      if (bytesWritten === 0) throw new Error(`${label}追加写入不完整`)
      offset += bytesWritten
    }
    const after = await handle.stat({ bigint: true })
    if (
      !sameFileIdentity(snapshot, after)
      || after.size !== snapshot.size + BigInt(buffer.length)
    ) {
      throw new Error(`${label}在追加写入过程中发生变化`)
    }
    validateOpenedSafeDataFile(filePath, after, label)
    if (options.durable) await handle.sync()
  } finally {
    await handle.close()
  }
}

export function appendSafeUtf8FileSync(
  requestedPath: string,
  content: string,
  label: string,
  options: SafeAppendOptions = {},
): void {
  const filePath = resolveRelocatedPath(requestedPath)
  const { descriptor, snapshot } = openSafeDataFileForAppendSync(filePath, label)
  try {
    const buffer = Buffer.from(content, 'utf8')
    const position = safeNumericSize(snapshot.size, label)
    let offset = 0
    while (offset < buffer.length) {
      const bytesWritten = fs.writeSync(
        descriptor,
        buffer,
        offset,
        buffer.length - offset,
        position + offset,
      )
      if (bytesWritten === 0) throw new Error(`${label}追加写入不完整`)
      offset += bytesWritten
    }
    const after = fs.fstatSync(descriptor, { bigint: true })
    if (
      !sameFileIdentity(snapshot, after)
      || after.size !== snapshot.size + BigInt(buffer.length)
    ) {
      throw new Error(`${label}在追加写入过程中发生变化`)
    }
    validateOpenedSafeDataFile(filePath, after, label)
    if (options.durable) fs.fsyncSync(descriptor)
  } finally {
    fs.closeSync(descriptor)
  }
}

// A retry must not delete or move another writer's replacement, even if it
// too is a single-link regular file. False means there is no longer a file.
export function createUnchangedFileCheck(filePath: string, label: string): () => boolean {
  let original: fs.BigIntStats | undefined
  return () => {
    if (!assertSafeDataFile(filePath, label)) return false
    const current = fs.lstatSync(filePath, { bigint: true })
    if (original && !sameFileSnapshot(original, current)) throw new Error(`${label}在重试前发生变化`)
    original = current
    return true
  }
}

export async function removeSafeDataFile(requestedPath: string, label: string): Promise<void> {
  const filePath = resolveRelocatedPath(requestedPath)
  const canRemove = createUnchangedFileCheck(filePath, label)
  await withTransientFileRetry(async () => {
    if (canRemove()) await fs.promises.rm(filePath)
  })
}

export function removeSafeDataFileSync(requestedPath: string, label: string): void {
  const filePath = resolveRelocatedPath(requestedPath)
  const canRemove = createUnchangedFileCheck(filePath, label)
  withTransientRetrySync(() => {
    if (canRemove()) fs.rmSync(filePath)
  })
}

export async function writeAtomicSafeUtf8File(
  filePath: string,
  content: string,
  label: string,
  options: SafeAtomicWriteOptions = {},
): Promise<void> {
  return writeAtomicSafeFile(filePath, content, 'utf8', label, options)
}

export async function writeAtomicSafeBinaryFile(
  filePath: string,
  content: Buffer,
  label: string,
  options: SafeAtomicWriteOptions = {},
): Promise<void> {
  return writeAtomicSafeFile(filePath, content, null, label, options)
}

export interface SafeAtomicWriteOptions {
  /**
   * Compatibility escape hatch for callers that explicitly accept a
   * non-atomic replacement. Disabled by default for configuration/state data.
   */
  allowNonAtomicFallback?: boolean
  /**
   * Permission bits for the new file; default 0o600. Set explicitly after open so
   * the process umask cannot take bits away (a launcher has to stay executable).
   */
  mode?: number
  /**
   * The caller's last look at the target, run right before every replace
   * attempt (after the new content is on disk next to it). Throwing aborts the
   * write: the target keeps what it had and the temporary file is removed. A
   * synchronous check leaves no gap for another program to save in between;
   * an asynchronous one gives that gap back.
   */
  beforeReplace?: () => void | Promise<void>
}

const replaceAttempts = 5

function isTransientReplaceError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'EAGAIN'
}

function replaceRetryDelayMs(attempt: number): number {
  return 20 * (2 ** attempt)
}

function delayReplaceRetry(attempt: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, replaceRetryDelayMs(attempt))
  })
}

function delayReplaceRetrySync(attempt: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, replaceRetryDelayMs(attempt))
}

/**
 * `rename(tmp, dest)` is atomic on a quiet disk. Windows Defender and the
 * indexer often hold the destination for a few milliseconds, which surfaces
 * as EPERM and used to abort canvas autosave mid-keystroke. A transient error
 * is retried with backoff; anything else, or the last transient error, is
 * rethrown unchanged so every caller keeps its existing wording.
 *
 * Pass the caller's own checks as `beforeAttempt`. It runs right before every
 * attempt, the first one included, so nothing a check saw before the wait
 * vouches for the retried rename: a link may have been planted meanwhile, or
 * the program that held the file may have saved its own change.
 */
export async function renameWithTransientRetry(
  sourcePath: string,
  targetPath: string,
  beforeAttempt?: () => void | Promise<void>,
): Promise<void> {
  await withTransientFileRetry(() => fs.promises.rename(sourcePath, targetPath), beforeAttempt)
}

/** Retry a single filesystem operation only. Each attempt must check its paths anew. */
export async function withTransientFileRetry(
  action: () => Promise<void>,
  beforeAttempt?: () => void | Promise<void>,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const check = beforeAttempt?.()
    if (check) await check
    try {
      await action()
      return
    } catch (error) {
      if (!isTransientReplaceError(error) || attempt === replaceAttempts - 1) throw error
    }
    await delayReplaceRetry(attempt)
  }
}

/**
 * Synchronous twin for the configuration transaction, which cannot yield to
 * the event loop. It blocks only after a failed attempt, 300 ms in total.
 */
export function renameWithTransientRetrySync(
  sourcePath: string,
  targetPath: string,
  beforeAttempt?: () => void,
): void {
  withTransientRetrySync(() => fs.renameSync(sourcePath, targetPath), beforeAttempt)
}

export function unlinkWithTransientRetrySync(file: string, beforeAttempt: () => void): void {
  withTransientRetrySync(() => fs.unlinkSync(file), beforeAttempt)
}

function withTransientRetrySync(action: () => void, beforeAttempt?: () => void): void {
  for (let attempt = 0; ; attempt += 1) {
    beforeAttempt?.()
    try {
      action()
      return
    } catch (error) {
      if (!isTransientReplaceError(error) || attempt === replaceAttempts - 1) throw error
    }
    delayReplaceRetrySync(attempt)
  }
}

async function replaceSafeDataFile(
  temporaryPath: string,
  filePath: string,
  label: string,
  options: SafeAtomicWriteOptions,
): Promise<void> {
  // Neither a retry delay nor the caller's own asynchronous check can
  // guarantee that the destination still names a single regular file.
  async function beforeAttempt(): Promise<void> {
    assertSafeDataFile(filePath, label)
    if (options.beforeReplace) {
      await options.beforeReplace()
      assertSafeDataFile(filePath, label)
    }
  }
  let lastError: unknown
  try {
    await renameWithTransientRetry(temporaryPath, filePath, beforeAttempt)
    return
  } catch (error) {
    if (!isTransientReplaceError(error)) throw error
    lastError = error
  }
  if (options.allowNonAtomicFallback && assertSafeDataFile(filePath, label)) {
    try {
      await beforeAttempt()
      const before = fs.lstatSync(filePath, { bigint: true })
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) {
        throw new Error(`${label}替换前文件身份发生变化`)
      }
      await fs.promises.copyFile(temporaryPath, filePath)
      const after = fs.lstatSync(filePath, { bigint: true })
      if (!sameFileIdentity(before, after) || after.isSymbolicLink() || after.nlink !== 1n) {
        throw new Error(`${label}非原子回退期间文件身份发生变化`)
      }
      return
    } catch (error) {
      lastError = error
    }
  }
  const code = (lastError as NodeJS.ErrnoException | undefined)?.code
  if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
    throw new Error(`${label}写入被系统占用，请稍后重试`, { cause: lastError })
  }
  throw lastError
}

async function writeAtomicSafeFile(
  requestedPath: string,
  content: string | Buffer,
  encoding: BufferEncoding | null,
  label: string,
  options: SafeAtomicWriteOptions,
): Promise<void> {
  const filePath = resolveRelocatedPath(requestedPath)
  const directory = path.dirname(filePath)
  assertNoReparseComponents(directory, label)
  const directoryStats = fs.lstatSync(directory)
  if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
    throw new Error(`${label}所在目录不是普通目录`)
  }
  assertSafeDataFile(filePath, label)
  const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${randomUUID()}.tmp`)
  let handle: fs.promises.FileHandle | null = null
  try {
    handle = await fs.promises.open(temporaryPath, 'wx', 0o600)
    if (options.mode !== undefined) await handle.chmod(options.mode)
    await handle.writeFile(content, { encoding })
    await handle.sync()
    await handle.close()
    handle = null
    await replaceSafeDataFile(temporaryPath, filePath, label, options)
  } finally {
    await handle?.close().catch(() => undefined)
    await removeSafeDataFile(temporaryPath, `${label}临时文件`).catch(() => undefined)
  }
}
