import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { copyBoundedFileExclusive, readBoundedFileDigest } from '../bounded-file'
import { resolveRelocatedPath } from '../relocated-folders'
import { assertSafeDataFile, renameWithTransientRetry, withTransientFileRetry } from '../safe-local-data'
import type { TaskRollbackFailureReason } from '../ui-bridge/core/task-rollback-contract'

/** 客户选的那个文件夹。AI 给的位置可能按客户看到的写，也可能按实际位置写，两种都认。 */
export interface ProjectFolder {
  readonly requested: string
  readonly real: string
}

export interface FolderFile {
  /** 相对文件夹的位置，一律用正斜杠，大小写按磁盘上的来。 */
  readonly relative: string
  readonly absolute: string
  /** 比较是不是同一个文件用，Windows 和 Mac 上不分大小写。 */
  readonly key: string
}

export interface FileFingerprint {
  readonly size: number
  readonly mtimeMs: number
  readonly mode: number
  /** 太大的不算，只比大小和修改时间。 */
  readonly sha256: string | null
}

export type FolderFileProblem = 'outside-folder' | 'unsafe-path' | 'not-a-file'

export class FolderFileError extends Error {
  constructor(readonly problem: FolderFileProblem) {
    super(`文件位置不可用（${problem}）`)
    this.name = 'FolderFileError'
  }
}

export class FileChangedError extends Error {
  constructor() {
    super('文件刚刚有变化')
    this.name = 'FileChangedError'
  }
}

const windowsReservedName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i

export function openProjectFolder(requestedPath: string): ProjectFolder {
  if (!path.isAbsolute(requestedPath) || requestedPath.includes('\0')) throw new FolderFileError('unsafe-path')
  const requested = path.resolve(requestedPath)
  const real = fs.realpathSync.native(resolveRelocatedPath(requested))
  if (!fs.statSync(real).isDirectory()) throw new FolderFileError('unsafe-path')
  return { requested, real }
}

/** 重开以后接着用当时那个位置。它要是被换成了链接，就不再认。 */
export function reopenProjectFolder(folder: ProjectFolder): ProjectFolder {
  if (!path.isAbsolute(folder.real) || fileKey(fs.realpathSync.native(folder.real)) !== fileKey(folder.real)) throw new FolderFileError('unsafe-path')
  return folder
}

export function fileKey(relative: string): string {
  return process.platform === 'linux' ? relative : relative.normalize('NFC').toLowerCase()
}

function relativeWithin(base: string, target: string): string | null {
  const relative = path.relative(base, target)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null
  return relative
}

// Windows gives these names a second meaning: `a.txt:x` is a hidden stream, `a.txt.`
// opens `a.txt`, and `con` is a device. Each would dodge the lock or backup of the
// file it really reaches.
function hasWindowsAlias(relative: string): boolean {
  return relative.split(path.sep).some((name) => name.includes(':') || /[. ]$/.test(name) || windowsReservedName.test(name))
}

/**
 * 把 AI 或存档里写的位置换成文件夹里的一个确定的文件。越出文件夹、经过链接的一律拒绝；
 * 存档在客户自己的目录里，别的程序改得到，所以每次动手前都要重新走一遍，不能只在记下的时候查。
 */
export function resolveFolderFile(folder: ProjectFolder, requestedPath: string): FolderFile {
  if (!requestedPath || requestedPath.includes('\0')) throw new FolderFileError('unsafe-path')
  const relative = path.isAbsolute(requestedPath)
    ? relativeWithin(folder.real, path.resolve(requestedPath)) ?? relativeWithin(folder.requested, path.resolve(requestedPath))
    : relativeWithin(folder.real, path.resolve(folder.real, requestedPath))
  if (relative === null) throw new FolderFileError('outside-folder')
  if (process.platform === 'win32' && hasWindowsAlias(relative)) throw new FolderFileError('unsafe-path')

  const names = relative.split(path.sep)
  let current = folder.real
  let existing = 0
  for (const [index, name] of names.entries()) {
    const next = path.join(current, name)
    let stats: fs.Stats
    try {
      stats = fs.lstatSync(next)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
    if (stats.isSymbolicLink()) throw new FolderFileError('unsafe-path')
    const last = index === names.length - 1
    if (last ? !stats.isFile() || stats.nlink !== 1 : !stats.isDirectory()) throw new FolderFileError('not-a-file')
    current = next
    existing += 1
  }
  // realpath also turns 8.3 short names and a different letter case into the name on
  // disk, so one file cannot be tracked twice under two spellings.
  const canonical = relativeWithin(folder.real, path.join(fs.realpathSync.native(current), ...names.slice(existing)))
  if (canonical === null || canonical.split(path.sep).length !== names.length) throw new FolderFileError('unsafe-path')
  const slashed = canonical.split(path.sep).join('/')
  return { relative: slashed, absolute: path.join(folder.real, canonical), key: fileKey(slashed) }
}

export async function statFolderFile(filePath: string): Promise<fs.Stats | null> {
  let stats: fs.Stats
  try {
    stats = await fs.promises.lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (!stats.isFile() || stats.nlink !== 1) throw new FolderFileError('not-a-file')
  return stats
}

/** null 表示那里没有文件。 */
export async function fingerprintFile(filePath: string, maximumHashBytes: number): Promise<FileFingerprint | null> {
  const stats = await statFolderFile(filePath)
  if (!stats) return null
  const sha256 = stats.size > maximumHashBytes ? null : (await readBoundedFileDigest(filePath, maximumHashBytes, '文件')).sha256
  return { size: stats.size, mtimeMs: stats.mtimeMs, mode: stats.mode & 0o777, sha256 }
}

export function sameContent(left: FileFingerprint | null, right: FileFingerprint | null): boolean {
  if (!left || !right) return left === right
  if (left.size !== right.size) return false
  return left.sha256 !== null && right.sha256 !== null ? left.sha256 === right.sha256 : left.mtimeMs === right.mtimeMs
}

/**
 * 现在磁盘上的还是不是当时那一份。大小和修改时间都没变也要比内容：Windows 上挨得很近的两次保存时间会一样，
 * 有的软件存完还会把时间改回去，只看这两样会把客户的改动当成没有，直接盖掉。太大、没算过内容的才只看时间。
 */
export async function matchesFingerprint(filePath: string, expected: FileFingerprint | null, maximumHashBytes: number): Promise<boolean> {
  const stats = await statFolderFile(filePath)
  if (!stats || !expected) return !stats && !expected
  if (stats.size !== expected.size) return false
  return sameContent(await fingerprintFile(filePath, maximumHashBytes), expected)
}

// The last look right before a replace. It is synchronous so that no other program can
// save between the look and the rename.
function assertUnchanged(filePath: string, expected: FileFingerprint | null): void {
  let stats: fs.Stats | null = null
  try {
    stats = fs.lstatSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const unchanged = expected
    ? stats?.isFile() && stats.nlink === 1 && stats.size === expected.size && stats.mtimeMs === expected.mtimeMs
    : !stats
  if (!unchanged) throw new FileChangedError()
}

function assertNoLinksAbove(folder: ProjectFolder, file: FolderFile): void {
  if (resolveFolderFile(folder, file.relative).key !== file.key) throw new FolderFileError('unsafe-path')
}

function assertSameFile(now: fs.BigIntStats, expected: fs.BigIntStats, match: 'identity' | 'version' = 'version'): void {
  if (!now.isFile() || now.nlink !== 1n || now.dev !== expected.dev || now.ino !== expected.ino) throw new FileChangedError()
  if (match === 'version' && (now.size !== expected.size || now.mtimeNs !== expected.mtimeNs
    || now.ctimeNs !== expected.ctimeNs || now.mode !== expected.mode)) throw new FileChangedError()
}

function checkCopyFile(filePath: string, expected: fs.BigIntStats, match: 'identity' | 'version' = 'version'): fs.BigIntStats {
  if (!assertSafeDataFile(filePath, '文件')) throw new FileChangedError()
  const now = fs.lstatSync(filePath, { bigint: true })
  assertSameFile(now, expected, match)
  return now
}

// Only the opened file may have its attributes changed. A path can be reused
// even during chmod, and Windows won't replace a destination we still hold open.
function setCopyMode(filePath: string, expected: fs.BigIntStats, mode: number, mtimeMs?: number): fs.BigIntStats {
  checkCopyFile(filePath, expected)
  const fd = fs.openSync(filePath, mtimeMs === undefined ? 'r' : 'r+')
  try {
    assertSameFile(fs.fstatSync(fd, { bigint: true }), expected)
    if (mtimeMs !== undefined) fs.futimesSync(fd, mtimeMs / 1000, mtimeMs / 1000)
    fs.fchmodSync(fd, mode)
    try {
      const updated = fs.fstatSync(fd, { bigint: true })
      checkCopyFile(filePath, updated)
      return updated
    } catch (error) {
      fs.fchmodSync(fd, Number(expected.mode & 0o777n))
      throw error
    }
  } finally {
    fs.closeSync(fd)
  }
}

async function discardTemporary(filePath: string, expected: fs.BigIntStats): Promise<void> {
  // Setting the time may have succeeded even when setting the mode failed.
  const staged = checkCopyFile(filePath, expected, 'identity')
  if (process.platform === 'win32' && !(staged.mode & 0o200n)) {
    setCopyMode(filePath, staged, 0o666)
  }
  await fs.promises.rm(filePath, { force: true })
}

/** 把副本放回原处。先写在旁边再替换，写到一半断电不会留下半个文件。 */
export async function placeCopy(options: {
  readonly folder: ProjectFolder
  readonly target: FolderFile
  readonly copyPath: string
  readonly original: FileFingerprint
  /** 动手前最后一次看到的样子，不一样就停。 */
  readonly current: FileFingerprint | null
  readonly maximumBytes: number
}): Promise<void> {
  const { folder, target, copyPath, original, current, maximumBytes } = options
  const directory = path.dirname(target.absolute)
  assertNoLinksAbove(folder, target)
  assertUnchanged(target.absolute, current)
  let destination = current && fs.lstatSync(target.absolute, { bigint: true })
  const readOnly = process.platform === 'win32' && current && !(current.mode & 0o200)
  if (current && destination && Number(destination.mode & 0o777n) !== current.mode) throw new FileChangedError()
  if (readOnly && (!destination?.ino || !current.sha256
    || (await readBoundedFileDigest(target.absolute, maximumBytes, '文件')).sha256 !== current.sha256)) throw new FileChangedError()
  await fs.promises.mkdir(directory, { recursive: true })
  const temporary = path.join(directory, `.${randomUUID()}.xingmang.tmp`)
  await copyBoundedFileExclusive(copyPath, temporary, maximumBytes, '副本')
  let staged = fs.lstatSync(temporary, { bigint: true })
  try {
    const copied = await readBoundedFileDigest(temporary, maximumBytes, '副本')
    if (copied.sha256 !== original.sha256) throw new Error('副本内容不完整')
    staged = setCopyMode(temporary, staged, original.mode, original.mtimeMs)
    const check = () => {
      checkCopyFile(temporary, staged)
      assertNoLinksAbove(folder, target)
      assertUnchanged(target.absolute, current)
      if (destination) checkCopyFile(target.absolute, destination)
    }
    let unlock = false
    await withTransientFileRetry(async () => {
      if (!unlock || !destination || !current) {
        try {
          return await fs.promises.rename(temporary, target.absolute)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          unlock = !!readOnly && (code === 'EPERM' || code === 'EACCES')
          throw error
        }
      }
      // 只在系统确实拒绝覆盖时临时去掉只读。每次失败都先恢复，重试等待期间也不留成可写。
      destination = setCopyMode(target.absolute, destination, current.mode | 0o200)
      try {
        check()
        await fs.promises.rename(temporary, target.absolute)
      } catch (error) {
        // Restore the bit even after an in-place save, but never retry over that save.
        const failed = checkCopyFile(target.absolute, destination, 'identity')
        const restored = setCopyMode(target.absolute, failed, current.mode)
        assertSameFile(failed, destination)
        destination = restored
        throw error
      }
    }, check)
  } catch (error) {
    // A failed exclusive copy owns its own cleanup. After a successful rename
    // the temporary name is free for reuse and must not be touched again.
    await discardTemporary(temporary, staged).catch(() => undefined)
    throw error
  }
}

export async function moveFile(folder: ProjectFolder, from: FolderFile, to: FolderFile, current: FileFingerprint): Promise<void> {
  assertNoLinksAbove(folder, to)
  await fs.promises.mkdir(path.dirname(to.absolute), { recursive: true })
  await renameWithTransientRetry(from.absolute, to.absolute, () => {
    assertNoLinksAbove(folder, from)
    assertNoLinksAbove(folder, to)
    assertUnchanged(from.absolute, current)
    assertUnchanged(to.absolute, null)
  })
}

export async function moveToRecycleBin(
  folder: ProjectFolder,
  file: FolderFile,
  current: FileFingerprint,
  trashItem: (filePath: string) => Promise<void>,
): Promise<void> {
  assertNoLinksAbove(folder, file)
  assertUnchanged(file.absolute, current)
  await trashItem(file.absolute)
  if (await statFolderFile(file.absolute)) throw new Error('文件没有放进回收站')
}

/**
 * Windows 上“正被 Excel 打开”和“没有权限”报的常是同一个错，要再问一句写不写得了才分得开。
 */
export function classifyFileFailure(error: unknown, filePath?: string): TaskRollbackFailureReason {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'insufficient-space'
  if (code === 'EBUSY' || code === 'ETXTBSY') return 'file-in-use'
  if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EROFS') return 'other'
  if (process.platform !== 'win32' || !filePath) return 'permission-denied'
  try {
    fs.accessSync(filePath, fs.constants.W_OK)
    return 'file-in-use'
  } catch {
    return 'permission-denied'
  }
}
