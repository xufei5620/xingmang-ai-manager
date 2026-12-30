import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { sameLocalPathIdentity } from '../path-identity'
import { resolveRelocatedPath } from '../relocated-folders'
import { removeTree } from '../remove-tree'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import { isSafeRelativePath, referenceDirectoryName, resolveInside } from './file-rules'
import { scanFolder, throwIfCancelled } from './folder-scan'
import { GroupChatError, groupChatLimits } from './types'

/**
 * 一个群聊在磁盘上的样子：
 *
 *   base/                项目当时的样子，一份，准备好以后不再动
 *   work/<AI>/           这家 AI 干活的地方，对话一直开在这里，所以接着改时它记得前面说过什么
 *   versions/<AI>/<n>/   第 n 版：跟 base 不一样的文件，加一张清单。存好以后不再动
 *   adoptions/<编号>/    每次写入项目的账本和备份
 *
 * 版本只存不一样的部分：640 MB 的项目改三个文件，不必每一版再占 640 MB。
 */

export interface FileEntry {
  readonly path: string
  readonly size: number
  readonly sha256: string
}

/** 一版跟 base 的差别。files 是新增和改过的，deleted 是这一版里没有了的。 */
export interface VersionDelta {
  readonly files: readonly FileEntry[]
  readonly deleted: readonly string[]
}

export type FileIndex = ReadonlyMap<string, FileEntry>

interface FileStamp {
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

/** 刚放好时每个文件的时间和编号。没变过的不用再读一遍内容。 */
export type StampIndex = Map<string, FileStamp & { readonly sha256: string }>

const manifestBytes = 32 * 1024 ** 2
/** 成品可以比原项目大一些，但不能没边：AI 可能往文件夹里下载了一大堆东西。 */
const resultLimits = { maximumBytes: groupChatLimits.folderBytes * 2, maximumFiles: groupChatLimits.folderFiles * 2 } as const

export function indexFiles(files: readonly FileEntry[]): FileIndex {
  return new Map(files.map((file) => [file.path, file]))
}

export function applyDelta(base: FileIndex, delta: VersionDelta): FileIndex {
  const merged = new Map(base)
  for (const removed of delta.deleted) merged.delete(removed)
  for (const file of delta.files) merged.set(file.path, file)
  return merged
}

export function countDelta(base: FileIndex, delta: VersionDelta): { added: number; modified: number; deleted: number } {
  const modified = delta.files.filter((file) => base.has(file.path)).length
  return { added: delta.files.length - modified, modified, deleted: delta.deleted.length }
}

export function sameDelta(left: VersionDelta, right: VersionDelta): boolean {
  if (left.files.length !== right.files.length || left.deleted.length !== right.deleted.length) return false
  const files = indexFiles(right.files)
  const deleted = new Set(right.deleted)
  return left.files.every((file) => files.get(file.path)?.sha256 === file.sha256) && left.deleted.every((file) => deleted.has(file))
}

function assertPlainFile(stats: fs.BigIntStats): void {
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) throw new Error('项目文件必须是单链接普通文件')
}

function sameContentStamp(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  // ctime 不比：网盘文件第一次读会触发下载，内容没变，ctime 变了。
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs
}

export async function hashPlainFile(filePath: string): Promise<{ sha256: string; size: number; stats: fs.BigIntStats }> {
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const before = await handle.stat({ bigint: true })
    assertPlainFile(before)
    // Windows 没有 O_NOFOLLOW，打开的可能是链接指到的那个文件。
    const named = await fs.promises.lstat(filePath, { bigint: true })
    assertPlainFile(named)
    if (!sameContentStamp(before, named)) throw new Error('项目文件在打开期间发生变化')
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(Math.min(Math.max(Number(before.size), 1), 1024 * 1024))
    let offset = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (BigInt(offset) !== before.size || !sameContentStamp(before, after)) throw new Error('项目文件在读取过程中发生变化')
    return { sha256: hash.digest('hex'), size: offset, stats: after }
  } finally {
    await handle.close()
  }
}

/**
 * 逐个文件核一遍上级目录，在 Windows 上每个文件要几十次系统调用。改成一批文件前后各核一次：
 * 中途被换成链接的目录，后面这一次认得出来，整批作废。
 */
export async function assertPlainDirectories(folder: string, relativePaths: Iterable<string>): Promise<void> {
  // 客户自己搬过家的主目录按 I8 的例外跟过去，别的链接照样拒绝。
  const root = resolveRelocatedPath(folder)
  const directories = new Set<string>([root])
  for (const relativePath of relativePaths) directories.add(path.dirname(resolveInside(root, relativePath)))
  for (const directory of directories) {
    const stats = await fs.promises.lstat(directory)
    const resolved = await fs.promises.realpath(directory)
    if (!stats.isDirectory() || stats.isSymbolicLink() || !sameLocalPathIdentity(resolved, directory)) {
      throw new Error('工作文件夹不能经过符号链接或目录联接')
    }
  }
}

/**
 * COPYFILE_FICLONE：Mac 的 APFS 和部分 Linux 文件系统上是快速克隆，不多占空间；别处自动退回照实复制。
 * 目标用 EXCL 新建，不会写进别人事先放好的文件或链接。
 */
export async function copyPlainFile(sourcePath: string, targetPath: string): Promise<void> {
  const before = await fs.promises.lstat(sourcePath, { bigint: true })
  assertPlainFile(before)
  await fs.promises.copyFile(sourcePath, targetPath, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
  try {
    const after = await fs.promises.lstat(sourcePath, { bigint: true })
    assertPlainFile(after)
    if (!sameContentStamp(before, after)) throw new Error('项目文件在复制过程中发生变化')
    // 只读属性会跟着复制过来，AI 改不了，以后也删不掉。
    if ((before.mode & 0o200n) === 0n) await fs.promises.chmod(targetPath, Number(before.mode & 0o777n) | 0o200)
  } catch (error) {
    await fs.promises.rm(targetPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export interface CopyTreeOptions {
  readonly signal?: AbortSignal
  onBytes?(bytes: number): void
}

async function createDirectories(root: string, relativePaths: Iterable<string>): Promise<void> {
  ensureSafeDataDirectory(root, '群聊文件夹')
  const made = new Set<string>()
  for (const relativePath of relativePaths) {
    const directory = path.dirname(resolveInside(root, relativePath))
    if (directory === root || made.has(directory)) continue
    made.add(directory)
    await fs.promises.mkdir(directory, { recursive: true })
  }
}

async function copyFiles(
  files: ReadonlyArray<{ readonly path: string; readonly size: number }>,
  resolveSource: (relativePath: string) => string,
  targetRoot: string,
  options: CopyTreeOptions,
): Promise<void> {
  const names = files.map((file) => file.path)
  await createDirectories(targetRoot, names)
  await assertPlainDirectories(targetRoot, names)
  for (const file of files) {
    throwIfCancelled(options.signal)
    await copyPlainFile(resolveSource(file.path), resolveInside(targetRoot, file.path))
    options.onBytes?.(file.size)
  }
  await assertPlainDirectories(targetRoot, names)
}

/** 把项目复制成 base，顺手记下每个文件的摘要。摘要算的是复制过来的那份，跟 AI 拿到的一字不差。 */
export async function createBase(
  sourceRoot: string,
  files: ReadonlyArray<{ readonly path: string; readonly size: number }>,
  baseRoot: string,
  options: CopyTreeOptions = {},
): Promise<FileIndex> {
  const names = files.map((file) => file.path)
  await assertPlainDirectories(sourceRoot, names)
  await copyFiles(files, (relativePath) => resolveInside(sourceRoot, relativePath), baseRoot, options)
  await assertPlainDirectories(sourceRoot, names)
  const index = new Map<string, FileEntry>()
  for (const file of files) {
    throwIfCancelled(options.signal)
    const { sha256, size } = await hashPlainFile(resolveInside(baseRoot, file.path))
    index.set(file.path, { path: file.path, size, sha256 })
  }
  return index
}

// 硬盘记时间一格一格的，Windows 上尤其粗：刚写完马上改成一样长的，时间可能一点没变。
// 记的时候还太新的就不记，以后照样读一遍内容。exFAT 一格是 2 秒。
const settledAfterNs = 3_000_000_000n

/** 把一整套文件放进 AI 干活的文件夹。文件夹本身留着：它是对话的工作目录，Windows 上可能正被占着。 */
export async function fillWorkFolder(
  files: FileIndex,
  resolveSource: (file: FileEntry) => string,
  workRoot: string,
  options: CopyTreeOptions = {},
): Promise<StampIndex> {
  ensureSafeDataDirectory(workRoot, '群聊文件夹')
  for (const name of await fs.promises.readdir(workRoot)) await removeTree(path.join(workRoot, name))
  await copyFiles([...files.values()], (relativePath) => {
    const file = files.get(relativePath)
    if (!file) throw new Error('文件位置无效')
    return resolveSource(file)
  }, workRoot, options)
  const stamps: StampIndex = new Map()
  for (const file of files.values()) {
    const stats = await fs.promises.lstat(resolveInside(workRoot, file.path), { bigint: true })
    const latest = stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs
    if (BigInt(Date.now()) * 1_000_000n - latest < settledAfterNs) continue
    stamps.set(file.path, { ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs, sha256: file.sha256 })
  }
  return stamps
}

async function hashUnlessUntouched(filePath: string, stamp: (FileStamp & { sha256: string }) | undefined): Promise<string> {
  if (stamp) {
    const stats = await fs.promises.lstat(filePath, { bigint: true })
    // 改过内容再把修改时间调回去，ctime 还是会变，所以这里要连它一起比。
    if (
      stats.isFile() && stats.nlink === 1n && stats.ino === stamp.ino && stats.size === stamp.size
      && stats.mtimeNs === stamp.mtimeNs && stats.ctimeNs === stamp.ctimeNs
    ) return stamp.sha256
  }
  return (await hashPlainFile(filePath)).sha256
}

/** 把 AI 做完的样子存成一版。跟 base 一模一样就返回空的差别，由调用方决定要不要算一版。 */
export async function captureVersion(
  workRoot: string,
  base: FileIndex,
  versionRoot: string,
  stamps: StampIndex | undefined,
): Promise<VersionDelta> {
  const scan = await scanFolder(workRoot, resultLimits)
  if (scan.tooLarge) throw new GroupChatError('FOLDER_TOO_LARGE', '生成的文件过大，无法保存为版本')
  const names = scan.files.map((file) => file.path)
  await assertPlainDirectories(workRoot, names)
  const changed: string[] = []
  for (const file of scan.files) {
    const digest = await hashUnlessUntouched(resolveInside(workRoot, file.path), stamps?.get(file.path))
    if (base.get(file.path)?.sha256 !== digest) changed.push(file.path)
  }
  const filesRoot = path.join(versionRoot, 'files')
  await createDirectories(filesRoot, changed)
  const files: FileEntry[] = []
  for (const relativePath of changed) {
    const target = resolveInside(filesRoot, relativePath)
    await copyPlainFile(resolveInside(workRoot, relativePath), target)
    const { sha256, size } = await hashPlainFile(target)
    files.push({ path: relativePath, size, sha256 })
  }
  await assertPlainDirectories(workRoot, names)
  const present = new Set(names)
  const delta: VersionDelta = { files, deleted: [...base.keys()].filter((name) => !present.has(name)) }
  await writeVersionDelta(versionRoot, delta)
  return delta
}

export function resolveVersionFile(baseRoot: string, versionRoot: string, delta: VersionDelta): (file: FileEntry) => string {
  const own = new Set(delta.files.map((file) => file.path))
  return (file) => own.has(file.path)
    ? resolveInside(path.join(versionRoot, 'files'), file.path)
    : resolveInside(baseRoot, file.path)
}

/** 让一家参考别家的某一版：只给那一版改过的文件，放在约定的文件夹里，别的位置一概不提。 */
export async function placeReference(workRoot: string, name: string, versionRoot: string, delta: VersionDelta): Promise<string> {
  const relativeRoot = `${referenceDirectoryName}/${name}`
  const targetRoot = resolveInside(workRoot, relativeRoot)
  await removeTree(targetRoot)
  ensureSafeDataDirectory(targetRoot, '群聊文件夹')
  await copyFiles(delta.files, (relativePath) => resolveInside(path.join(versionRoot, 'files'), relativePath), targetRoot, {})
  return relativeRoot
}

function isFileEntry(value: unknown): value is FileEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return isSafeRelativePath(entry.path)
    && Number.isSafeInteger(entry.size) && Number(entry.size) >= 0
    && typeof entry.sha256 === 'string' && /^[0-9a-f]{64}$/.test(entry.sha256)
}

async function readManifest(filePath: string): Promise<Record<string, unknown> | null> {
  const text = await readSafeUtf8File(filePath, '群聊清单', manifestBytes)
  if (text === null) return null
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('群聊清单无效')
  return parsed as Record<string, unknown>
}

export async function writeBaseIndex(groupRoot: string, base: FileIndex): Promise<void> {
  await writeAtomicSafeUtf8File(path.join(groupRoot, 'base.json'), JSON.stringify({ files: [...base.values()] }), '群聊清单')
}

/** 清单还没有就是 null，说明没复制完。读不出来是另一回事，照实报错。 */
export async function findBaseIndex(groupRoot: string): Promise<FileIndex | null> {
  const manifest = await readManifest(path.join(groupRoot, 'base.json'))
  if (manifest === null) return null
  const { files } = manifest
  if (!Array.isArray(files) || !files.every(isFileEntry)) throw new Error('群聊清单无效')
  return indexFiles(files)
}

export async function readBaseIndex(groupRoot: string): Promise<FileIndex> {
  const base = await findBaseIndex(groupRoot)
  if (base === null) throw new Error('群聊清单不存在')
  return base
}

async function writeVersionDelta(versionRoot: string, delta: VersionDelta): Promise<void> {
  await writeAtomicSafeUtf8File(path.join(versionRoot, 'version.json'), JSON.stringify(delta), '群聊清单')
}

export async function readVersionDelta(versionRoot: string): Promise<VersionDelta> {
  const { files, deleted } = await readManifest(path.join(versionRoot, 'version.json')) ?? {}
  if (!Array.isArray(files) || !files.every(isFileEntry)) throw new Error('群聊清单无效')
  if (!Array.isArray(deleted) || !deleted.every((name) => isSafeRelativePath(name))) throw new Error('群聊清单无效')
  return { files, deleted }
}
