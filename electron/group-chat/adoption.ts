import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveRelocatedPath } from '../relocated-folders'
import { removeTree } from '../remove-tree'
import {
  assertNoReparseComponents,
  assertSafeDataFile,
  ensureSafeDataDirectory,
  readSafeUtf8File,
  renameWithTransientRetry,
  writeAtomicSafeUtf8File,
} from '../safe-local-data'
import { readActualRelativePath } from './actual-path'
import { buildCopyPath, isVersionControlPath, isSafeRelativePath, resolveInside } from './file-rules'
import {
  GroupChatError,
  isOutOfSpaceError,
  type GroupChatConflict,
  type GroupChatConflictChoice,
  type GroupChatDeletion,
  type GroupChatUndoPreview,
  type GroupChatUndoResult,
} from './types'
import { copyPlainFile, hashPlainFile, type FileEntry, type FileIndex } from './workspace'

/**
 * 「采用此版本」：把一版写进客户的项目。全程由程序做，不经过 AI。
 *
 * 判断谁改过只看内容摘要，不看修改时间。每个位置上有四样东西可比：
 *   base     开始那一刻的样子
 *   version  要写进去的这一版
 *   written  上次由我们写进去的样子（没写过就没有这一项）
 *   target   现在的样子
 * target 等于 base 或 written，就是客户没碰过，可以换；否则是客户改过，得问。
 */

/** null 表示那个位置上没有文件。 */
export type Fingerprint = string | null

export interface AdoptionLedger {
  /** 上次写进去以后每个位置的样子。 */
  readonly written: Readonly<Record<string, Fingerprint>>
  /** 客户已经就这一版的这个文件做过决定，同样的内容不再问第二遍。 */
  readonly settled: Readonly<Record<string, Fingerprint>>
}

export const emptyLedger: AdoptionLedger = { written: {}, settled: {} }

export interface AdoptionWrite {
  readonly path: string
  readonly file: FileEntry
  /** 看的时候那里是什么样，动手前要还是这样。 */
  readonly before: Fingerprint
}

export interface AdoptionPlan {
  readonly writes: readonly AdoptionWrite[]
  readonly conflicts: ReadonlyArray<GroupChatConflict & { readonly file: FileEntry; readonly before: Fingerprint }>
  readonly deletions: ReadonlyArray<GroupChatDeletion & { readonly before: string }>
}

function lookup(record: Readonly<Record<string, Fingerprint>>, key: string): Fingerprint | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

export type PathVerdict = 'skip' | 'write' | 'conflict' | 'delete' | 'delete-edited'

/** 一个位置该怎么办。纯函数，随机输入的用例盯着它：客户改过的绝不会得到 write 或 delete。 */
export function judgePath(input: {
  readonly base: Fingerprint
  readonly version: Fingerprint
  readonly target: Fingerprint
  readonly written: Fingerprint | undefined
  readonly settled: Fingerprint | undefined
}): PathVerdict {
  const { base, version, target, written, settled } = input
  if (version === target) return 'skip'
  const untouched = target === base || (written !== undefined && target === written)
  if (version === null) {
    // base 和 written 都没有它，是客户自己后来加的，跟这一版无关。
    if (target === null || (base === null && (written ?? null) === null)) return 'skip'
    if (settled === null) return 'skip'
    return untouched ? 'delete' : 'delete-edited'
  }
  if (untouched) return 'write'
  if (version === base || settled === version) return 'skip'
  return 'conflict'
}

/**
 * 写之前按磁盘上真正的名字再看一遍：跟要写的不是同一个名字、或者落在版本管理的位置里，就不写。
 * 只差大小写的是改名，不算。
 */
function assertWritableName(root: string, relativePath: string): void {
  const actual = readActualRelativePath(root, resolveInside(root, relativePath))
  if (foldName(actual) !== foldName(relativePath) || isVersionControlPath(actual)) {
    throw new GroupChatError('STORAGE_FAILED', `“${relativePath}”与项目中已有的位置冲突，无法采用此版本`)
  }
}

function isLockedError(error: unknown): boolean {
  return ['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')
}

/** 出错时说出是哪个位置。只说「保存失败」，客户不知道该动哪个文件。 */
async function locate<TResult>(root: string, relativePath: string, work: () => Promise<TResult>): Promise<TResult> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof GroupChatError || isOutOfSpaceError(error)) throw error
    if (isLockedError(error)) {
      throw new GroupChatError('FILE_IN_USE', `“${relativePath}”正被其他软件占用，或没有读写权限，请处理后重试`)
    }
    if ((error as NodeJS.ErrnoException).code === 'ENAMETOOLONG') throw new GroupChatError('STORAGE_FAILED', `“${relativePath}”的名称或所在位置过长，无法采用此版本`)
    const stats = fs.lstatSync(resolveInside(root, relativePath), { throwIfNoEntry: false })
    if (stats?.isDirectory()) throw new GroupChatError('STORAGE_FAILED', `项目中已有名为“${relativePath}”的文件夹，无法采用此版本`)
    throw new GroupChatError('STORAGE_FAILED', `项目中“${relativePath}”的位置是链接或无法读取，无法采用此版本`)
  }
}

async function fingerprint(root: string, relativePath: string): Promise<{ digest: Fingerprint; modifiedAt: string | null }> {
  const target = resolveInside(root, relativePath)
  assertNoReparseComponents(path.dirname(target), '项目文件')
  assertWritableName(root, relativePath)
  try {
    const { sha256, stats } = await hashPlainFile(target)
    return { digest: sha256, modifiedAt: new Date(Number(stats.mtimeMs)).toISOString() }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // 上级是个文件：那个位置上确实没有这个文件，真要写时建目录会失败并全部退回。
    if (code === 'ENOENT' || code === 'ENOTDIR') return { digest: null, modifiedAt: null }
    throw error
  }
}

function isPresent(filePath: string): boolean {
  try {
    fs.lstatSync(filePath)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    // 看不出有没有的不能当成有，不然找空名字时会一直找下去。
    throw error
  }
}

const mostCopies = 1000

function findCopyPath(root: string, relativePath: string, displayName: string, taken: ReadonlySet<string>): string {
  for (let index = 1; index <= mostCopies; index += 1) {
    const candidate = buildCopyPath(relativePath, displayName, index)
    if (!taken.has(foldName(candidate)) && !isPresent(resolveInside(root, candidate))) return candidate
  }
  throw new GroupChatError('STORAGE_FAILED', `“${relativePath}”的副本过多，请整理工作文件夹后重试`)
}

export async function planAdoption(input: {
  readonly targetRoot: string
  readonly displayName: string
  readonly base: FileIndex
  readonly version: FileIndex
  readonly ledger: AdoptionLedger
}): Promise<AdoptionPlan> {
  const { targetRoot, base, version, ledger } = input
  const writes: AdoptionWrite[] = []
  const conflicts: Array<GroupChatConflict & { file: FileEntry; before: Fingerprint }> = []
  const deletions: Array<GroupChatDeletion & { before: string }> = []
  // 这一版自己也可能带着同样的名字，要写进去的位置都先占上。
  const takenNames = new Set([...version.keys()].map(foldName))
  const baseNames = groupByFoldedName([...new Set([...base.keys(), ...Object.keys(ledger.written)])])
  const names = [...new Set([...base.keys(), ...version.keys(), ...Object.keys(ledger.written)])].sort()
  for (const name of names) {
    if (isVersionControlPath(name)) continue
    const file = version.get(name)
    // 只改了大小写的，磁盘上还是原来那个文件，照原来的名字找它的来历。
    const origin = file ? findRenamedFrom(targetRoot, name, baseNames, version) ?? name : name
    const baseDigest = base.get(origin)?.sha256 ?? null
    const written = lookup(ledger.written, name) ?? lookup(ledger.written, origin)
    // 这一版没动过、我们也没写过的，不管客户现在是什么样都不碰，不用去读。
    if ((file?.sha256 ?? null) === baseDigest && written === undefined) continue
    const { digest: target, modifiedAt } = await locate(targetRoot, name, () => fingerprint(targetRoot, name))
    const verdict = judgePath({ base: baseDigest, version: file?.sha256 ?? null, target, written, settled: lookup(ledger.settled, name) ?? lookup(ledger.settled, origin) })
    if (verdict === 'write' && file) {
      writes.push({ path: name, file, before: target })
    } else if (verdict === 'conflict' && file) {
      const copyName = await locate(targetRoot, name, async () => findCopyPath(targetRoot, name, input.displayName, takenNames))
      takenNames.add(foldName(copyName))
      conflicts.push({
        relativePath: name,
        reason: target === null ? 'removed' : baseDigest === null && written === undefined ? 'exists' : 'edited',
        modifiedAt,
        copyName,
        file,
        before: target,
      })
    } else if ((verdict === 'delete' || verdict === 'delete-edited') && target !== null) {
      deletions.push({ relativePath: name, editedByCustomer: verdict === 'delete-edited', before: target })
    }
  }
  const keptNames = groupByFoldedName(version.keys())
  return { writes, conflicts, deletions: deletions.filter(({ relativePath }) => !isKeptUnderAnotherName(targetRoot, relativePath, keptNames)) }
}

/**
 * Windows and macOS usually ignore case, and macOS also ignores how accents are composed. Renaming
 * Readme.md to readme.md then shows up as one new and one deleted file although only one exists on
 * disk, so deleting the "old" one would delete the only copy.
 */
function isKeptUnderAnotherName(root: string, name: string, keptNames: ReadonlyMap<string, readonly string[]>): boolean {
  const others = (keptNames.get(foldName(name)) ?? []).filter((kept) => kept !== name)
  if (others.length === 0) return false
  const identity = readIdentity(resolveInside(root, name))
  return identity !== null && others.some((kept) => readIdentity(resolveInside(root, kept)) === identity)
}

/** 原来叫什么。名字本来就认得、这一版还留着原来那个、或者磁盘上不是同一个文件的，都不算改名。 */
function findRenamedFrom(root: string, name: string, known: ReadonlyMap<string, readonly string[]>, version: FileIndex): string | null {
  const others = known.get(foldName(name)) ?? []
  if (others.includes(name)) return null
  const candidates = others.filter((other) => !version.has(other))
  if (candidates.length === 0) return null
  const identity = readIdentity(resolveInside(root, name))
  if (identity === null) return null
  return candidates.find((other) => readIdentity(resolveInside(root, other)) === identity) ?? null
}

function groupByFoldedName(names: Iterable<string>): Map<string, string[]> {
  const grouped = new Map<string, string[]>()
  for (const name of names) {
    const folded = foldName(name)
    const same = grouped.get(folded)
    if (same) same.push(name)
    else grouped.set(folded, [name])
  }
  return grouped
}

function foldName(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

function readIdentity(filePath: string): string | null {
  const stats = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
  return stats ? `${stats.dev}/${stats.ino}` : null
}

/**
 * 工作文件夹是哪一个。同一个位置可能换了别的文件夹：客户删了重建、拷回一份、插了另一块盘。
 * 设备号不记，移动硬盘每次接上都可能不一样。
 */
export interface FolderIdentity {
  readonly number: string
  /** 什么时候建的，纳秒。有的盘不记，是 0。 */
  readonly createdAt: string
}

/** same：就是原来那个；unsure：认不准，要客户点了才动；other：换了别的；gone：不在。后两种一个文件都不碰。 */
export type FolderVerdict = 'same' | 'unsure' | 'other' | 'gone'

export function compareFolders(recorded: FolderIdentity | undefined, found: FolderIdentity): Exclude<FolderVerdict, 'gone'> {
  // 以前记的没有这一项。
  if (!recorded) return 'unsure'
  if (recorded.createdAt === '0' || found.createdAt === '0') return 'unsure'
  // 编号会被后来新建的文件夹用上，所以编号一样、时间不一样的是另一个。反过来有的盘重新接上编号会变。
  if (recorded.createdAt !== found.createdAt) return 'other'
  return recorded.number === found.number ? 'same' : 'unsure'
}

function readFolderIdentity(directory: string): FolderIdentity | null {
  try {
    // 工作文件夹本身可能搬过家，准备副本和写入都跟过去了，退回也要跟过去。
    const stats = fs.lstatSync(resolveRelocatedPath(directory), { bigint: true })
    return stats.isDirectory() ? { number: String(stats.ino), createdAt: String(stats.birthtimeNs) } : null
  } catch {
    return null
  }
}

/** 写到一半客户可能把文件夹改了名、换了别的。动每个文件以前都看一眼，不在原位再建一个空的。 */
function isStillThere(directory: string, expected: FolderIdentity): boolean {
  const now = readFolderIdentity(directory)
  return now !== null && (now.number === expected.number || compareFolders(expected, now) !== 'other')
}

/** undoing 是客户点了撤销、还没退完：断在这里，下次打开接着退。 */
type JournalPhase = 'applying' | 'applied' | 'reverted' | 'undoing' | 'undone'

interface JournalOperation {
  readonly path: string
  readonly before: Fingerprint
  readonly after: Fingerprint
  /** 备份在 backup/ 里叫什么；原来没有文件就是 null。 */
  readonly backup: string | null
  /** 原来那份的权限。备份放开过只读，退回去时照这个恢复。以前记的没有这一项。 */
  readonly mode?: number
  /** 写和退这个文件时用的临时文件叫什么，跟它在同一个文件夹里。断电留下的照这个名字清，别的一个不碰。 */
  readonly temporary?: string
}

export interface AdoptionJournal {
  readonly adoptionId: string
  readonly targetRoot: string
  /** 写进去的是哪一个文件夹。以前记的没有这一项，当作认不准。 */
  readonly targetFolder?: FolderIdentity
  readonly phase: JournalPhase
  readonly operations: readonly JournalOperation[]
  /** 只撤销了一部分时，断电后也只能继续这几项。原清单要留着，受阻的下次重新确认。 */
  readonly undoSelection?: { readonly indices: readonly number[]; readonly retry: boolean }
  /** 预览时就没看清的几项。即使其他文件已经退回，也要等重新预览确认，不能自动处理。 */
  readonly pendingPreview?: readonly number[]
  /** 为这次写入新建的文件夹，撤销时空了就收掉。 */
  readonly createdDirectories: readonly string[]
  /** 老记录只有名字，不能用它认领后来出现在同一位置的文件夹。 */
  readonly directoryIdentities?: Readonly<Record<string, FolderIdentity>>
  readonly ledgerBefore: AdoptionLedger
  readonly ledgerAfter: AdoptionLedger
}

const journalBytes = 32 * 1024 ** 2
const temporarySuffix = '.xingmang.tmp'
const temporaryName = /^\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.xingmang\.tmp$/

function isFingerprint(value: unknown): value is Fingerprint {
  return value === null || (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))
}

export function isLedger(value: unknown): value is AdoptionLedger {
  if (typeof value !== 'object' || value === null) return false
  const { written, settled } = value as Record<string, unknown>
  return [written, settled].every((record) => typeof record === 'object' && record !== null && !Array.isArray(record)
    && Object.entries(record).every(([name, digest]) => isSafeRelativePath(name) && isFingerprint(digest)))
}

function isOperation(value: unknown): value is JournalOperation {
  if (typeof value !== 'object' || value === null) return false
  const operation = value as Record<string, unknown>
  return isSafeRelativePath(operation.path) && isFingerprint(operation.before) && isFingerprint(operation.after)
    && (operation.backup === null ? operation.before === null : typeof operation.backup === 'string' && /^\d+$/.test(operation.backup))
    && (operation.temporary === undefined || (typeof operation.temporary === 'string' && temporaryName.test(operation.temporary)))
    && (operation.mode === undefined || (Number.isInteger(operation.mode) && Number(operation.mode) >= 0 && Number(operation.mode) <= 0o777))
}

function isFolderIdentity(value: unknown): value is FolderIdentity {
  if (typeof value !== 'object' || value === null) return false
  const { number, createdAt } = value as Record<string, unknown>
  return [number, createdAt].every((part) => typeof part === 'string' && /^-?\d{1,40}$/.test(part))
}

function isDirectoryIdentityMap(value: unknown): value is Readonly<Record<string, FolderIdentity>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.entries(value).every(([name, identity]) => isSafeRelativePath(name) && isFolderIdentity(identity))
}

/** 写入记录读得到、内容却坏了，再读多少次也一样。被占用读不了的不算。 */
export class DamagedJournalError extends GroupChatError {
  constructor() {
    super('STORAGE_FAILED', '写入记录已损坏，无法继续写入或撤销。请删除该群聊后重新开始')
  }
}

function parseJournal(text: string): Partial<AdoptionJournal> | null {
  try {
    return JSON.parse(text) as Partial<AdoptionJournal> | null
  } catch {
    throw new DamagedJournalError()
  }
}

function isOperationList(indices: unknown, count: number): indices is readonly number[] {
  return Array.isArray(indices) && indices.every((index, i) =>
    Number.isSafeInteger(index) && index >= 0 && index < count && (i === 0 || index > indices[i - 1]))
}

export async function readJournal(adoptionRoot: string): Promise<AdoptionJournal | null> {
  const text = await readSafeUtf8File(path.join(adoptionRoot, 'journal.json'), '写入记录', journalBytes)
  if (text === null) return null
  const value = parseJournal(text)
  if (
    !value || typeof value.adoptionId !== 'string' || typeof value.targetRoot !== 'string' || !path.isAbsolute(value.targetRoot)
    || !(value.targetFolder === undefined || isFolderIdentity(value.targetFolder))
    || !['applying', 'applied', 'reverted', 'undoing', 'undone'].includes(String(value.phase))
    || !Array.isArray(value.operations) || !value.operations.every(isOperation)
    || !Array.isArray(value.createdDirectories) || !value.createdDirectories.every((name) => isSafeRelativePath(name))
    || !(value.directoryIdentities === undefined || isDirectoryIdentityMap(value.directoryIdentities))
    || !isLedger(value.ledgerBefore) || !isLedger(value.ledgerAfter)
  ) throw new DamagedJournalError()
  const { undoSelection: selection, pendingPreview } = value
  const count = value.operations.length
  if (selection !== undefined) {
    if (value.phase !== 'undoing' || !selection || typeof selection.retry !== 'boolean'
      || !isOperationList(selection.indices, count)
    ) throw new DamagedJournalError()
  }
  if (pendingPreview !== undefined) {
    if (!isOperationList(pendingPreview, count) || pendingPreview.length === 0) throw new DamagedJournalError()
    if (value.phase !== 'applied') {
      if (!selection?.retry) throw new DamagedJournalError()
      const confirmed = new Set(selection.indices)
      if (pendingPreview.some((index) => confirmed.has(index))) throw new DamagedJournalError()
    }
  }
  return value as AdoptionJournal
}

async function writeJournal(adoptionRoot: string, journal: AdoptionJournal): Promise<void> {
  await writeAtomicSafeUtf8File(path.join(adoptionRoot, 'journal.json'), JSON.stringify(journal), '写入记录')
  await flushDirectory(adoptionRoot)
}

/** 从 relativePath 往上，哪几级文件夹现在还没有。由浅到深。 */
function missingDirectories(root: string, relativePath: string): string[] {
  const missing: string[] = []
  for (let directory = path.posix.dirname(relativePath); directory !== '.'; directory = path.posix.dirname(directory)) {
    if (isPresent(resolveInside(root, directory))) break
    missing.unshift(directory)
  }
  return missing
}

/** A missing path is not proof of ownership. Only a successful, non-recursive mkdir can claim one level. */
function createProjectDirectory(root: string, name: string): FolderIdentity | null {
  const directory = resolveInside(root, name)
  assertNoReparseComponents(path.dirname(directory), '工作文件夹')
  assertWritableName(root, name)
  try {
    fs.mkdirSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null
    throw error
  }
  assertNoReparseComponents(directory, '工作文件夹')
  return readFolderIdentity(directory)
}

function matchesCreatedDirectory(journal: AdoptionJournal, name: string): boolean {
  const { targetRoot, directoryIdentities } = journal
  if (!directoryIdentities || !Object.hasOwn(directoryIdentities, name)) return false
  try {
    const directory = resolveInside(targetRoot, name)
    assertNoReparseComponents(directory, '工作文件夹')
    assertWritableName(targetRoot, name)
    const found = readFolderIdentity(directory)
    return found !== null && found.number !== '0' && compareFolders(directoryIdentities[name], found) === 'same'
  } catch {
    return false
  }
}

async function assertUnchanged(root: string, relativePath: string, expected: Fingerprint): Promise<fs.BigIntStats | null> {
  const target = resolveInside(root, relativePath)
  assertNoReparseComponents(path.dirname(target), '项目文件')
  assertWritableName(root, relativePath)
  let found: { sha256: string; stats: fs.BigIntStats } | null = null
  try {
    found = await hashPlainFile(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
  if ((found?.sha256 ?? null) !== expected) throw new GroupChatError('FILE_CHANGED')
  return found?.stats ?? null
}

/** 换上去之前的最后一眼。同步做，中间不给别的软件留保存的空当。 */
function assertSameFileSync(filePath: string, expected: fs.BigIntStats | null): void {
  if (!assertSafeDataFile(filePath, '项目文件')) {
    if (expected === null) return
    throw new GroupChatError('FILE_CHANGED')
  }
  const now = fs.lstatSync(filePath, { bigint: true })
  if (
    expected === null || now.ino !== expected.ino || now.size !== expected.size
    || now.mtimeNs !== expected.mtimeNs || now.ctimeNs !== expected.ctimeNs
  ) throw new GroupChatError('FILE_CHANGED')
}

async function flushFile(filePath: string): Promise<void> {
  const handle = await fs.promises.open(filePath, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Windows 上 Node 打不开文件夹去落盘；别的系统要连文件夹一起，断电后才找得到里面的文件。 */
async function flushDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await fs.promises.open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** 改名、删除记在文件夹里。先让它们落盘，再把这一笔记成做完，断电以后账和文件才对得上。 */
async function flushTouchedDirectories(root: string, operations: readonly JournalOperation[]): Promise<void> {
  const touched = new Set(['.'])
  for (const operation of operations) {
    for (let directory = path.posix.dirname(operation.path); directory !== '.'; directory = path.posix.dirname(directory)) touched.add(directory)
  }
  for (const directory of touched) {
    // 有的网盘不支持给文件夹落盘，退回时空文件夹也已经收掉了。做不到的不算没写成。
    await flushDirectory(directory === '.' ? root : resolveInside(root, directory)).catch(() => undefined)
  }
}

function createTemporaryName(): string {
  return `.${randomUUID()}${temporarySuffix}`
}

/** 把 source 放到项目里的 relativePath 上，那里必须还是 expected 的样子。 */
async function placeFile(root: string, { path: relativePath, temporary: temporaryFile = createTemporaryName() }: JournalOperation, source: string, digest: string, expected: Fingerprint, restoredMode?: number): Promise<void> {
  const target = resolveInside(root, relativePath)
  const before = await assertUnchanged(root, relativePath, expected)
  const temporary = path.join(path.dirname(target), temporaryFile)
  const mode = before ? Number(before.mode & 0o777n) : restoredMode
  const readOnly = mode !== undefined && (mode & 0o200) === 0
  let current = before
  let unlocked = false
  try {
    await copyPlainFile(source, temporary)
    // 存着的这一版也在客户能改的位置，核过摘要才写。
    if ((await hashPlainFile(temporary)).sha256 !== digest) throw new GroupChatError('FILE_CHANGED')
    await flushFile(temporary)
    // 换上去的文件保持客户原来那份的权限，包括只读；新文件照复制过来的。改成只读以后就打不开来落盘了，所以排在后面。
    if (mode !== undefined) await fs.promises.chmod(temporary, mode)
    await renameWithTransientRetry(temporary, target, () => {
      assertSameFileSync(target, current)
      if (!before || !readOnly || unlocked || process.platform !== 'win32') return
      // Windows 不让换掉只读的文件，先放开。放开会改它的时间，下一次核对要跟新的比。
      fs.chmodSync(target, 0o666)
      unlocked = true
      current = fs.lstatSync(target, { bigint: true })
    })
    unlocked = false
  } finally {
    if (unlocked) await fs.promises.chmod(target, 0o444).catch(() => undefined)
    if (readOnly) await fs.promises.chmod(temporary, 0o666).catch(() => undefined)
    await fs.promises.rm(temporary, { force: true }).catch(() => undefined)
  }
}

async function deleteFile(root: string, relativePath: string, expected: Fingerprint): Promise<void> {
  const target = resolveInside(root, relativePath)
  const before = await assertUnchanged(root, relativePath, expected)
  if (before === null) return
  assertSameFileSync(target, before)
  await fs.promises.unlink(target)
}

function backupPath(adoptionRoot: string, name: string): string {
  return path.join(adoptionRoot, 'backup', name)
}

export interface RevertResult extends Pick<GroupChatUndoResult, 'restored' | 'removed' | 'removedDirectories'> {
  /** 写入以后客户又改过，不去动它，这件事就算完了。 */
  readonly changed: readonly string[]
  /** 正被占用、文件夹不在、没有权限，这次没弄成。备份还在，以后要再试。 */
  readonly blocked: readonly string[]
}

/**
 * 现在那个位置上的，是不是当时写进去的那个文件夹。认不准的，里面至少要有一个文件对得上才算有可能是；
 * 一个都对不上的按别的文件夹算，不然会把客户的东西当成退好了的，把账销掉。
 */
export async function inspectTarget(journal: AdoptionJournal): Promise<FolderVerdict> {
  const found = readFolderIdentity(journal.targetRoot)
  if (!found) return 'gone'
  const verdict = compareFolders(journal.targetFolder, found)
  if (verdict !== 'unsure') return verdict
  for (const { path: name, before, after } of journal.operations) {
    // 正被占用、读不了的说不准，不能当成对不上。
    const digest = await fingerprint(journal.targetRoot, name).then((file) => file.digest, (error: unknown) => isLockedError(error) ? before ?? after : null)
    if (digest !== null && (digest === before || digest === after)) return 'unsure'
  }
  return 'other'
}

/** 预览和动手前按同一条规则判断。断在中途的那次可能已经改回了一部分。 */
async function revertState(root: string, operation: JournalOperation, folder: FolderIdentity): Promise<FileState> {
  const { digest } = await fingerprint(root, operation.path)
  // 移动硬盘没插、网盘没挂上时，里面的文件看着都像没有，不能当成已经退好了。
  if (!isStillThere(root, folder)) return 'locked'
  return digest === operation.before ? 'before' : digest === operation.after ? 'after' : 'neither'
}

/** 倒着退回去。退过的再退一遍也不要紧，所以没弄成的可以整套再来。 */
async function revertOperations(adoptionRoot: string, journal: AdoptionJournal, folder: FolderIdentity, operations = journal.operations): Promise<RevertResult> {
  const { targetRoot } = journal
  const changed: string[] = []
  const blocked: string[] = []
  let restored = 0
  let removed = 0
  let removedDirectories = 0
  for (const operation of [...operations].reverse()) {
    try {
      const state = await revertState(targetRoot, operation, folder)
      if (state === 'locked') {
        blocked.push(operation.path)
        continue
      }
      if (state === 'before') continue
      if (state === 'neither') {
        changed.push(operation.path)
        continue
      }
      if (operation.before === null) {
        await deleteFile(targetRoot, operation.path, operation.after)
        removed += 1
      } else if (operation.backup !== null) {
        ensureSafeDataDirectory(path.dirname(resolveInside(targetRoot, operation.path)), '工作文件夹')
        await placeFile(targetRoot, operation, backupPath(adoptionRoot, operation.backup), operation.before, operation.after, operation.mode)
      }
      restored += 1
    } catch {
      // 一个退不回去不耽误别的。
      blocked.push(operation.path)
    }
  }
  for (const directory of [...journal.createdDirectories].reverse()) {
    if (!isStillThere(targetRoot, folder)) break
    if (!matchesCreatedDirectory(journal, directory)) continue
    try {
      // 核完不再让出执行权。只删空目录，客户后来加过东西的原样保留。
      fs.rmdirSync(resolveInside(targetRoot, directory))
      removedDirectories += 1
    } catch {
      continue
    }
  }
  await flushTouchedDirectories(targetRoot, operations)
  return { restored, removed, removedDirectories, changed: changed.reverse(), blocked: blocked.reverse() }
}

/** 写入没成、也没能全部退回去。这一笔还欠着，退干净以前不能再写、不能删备份。 */
export class UnrestoredError extends GroupChatError {
  constructor(readonly files: readonly string[]) {
    super('STORAGE_FAILED', `${describeFiles(files)}未能恢复，请关闭正在使用它的软件，或重新连接项目所在的磁盘后重试`)
  }
}

function describeFiles(files: readonly string[]): string {
  return files.length === 1 ? `“${files[0]}”` : `“${files[0]}”等 ${files.length} 个文件`
}

export interface AdoptionDecisions {
  readonly conflicts: Readonly<Record<string, GroupChatConflictChoice>>
  readonly deletePaths: ReadonlySet<string>
}

interface PlannedOperation {
  readonly path: string
  readonly before: Fingerprint
  readonly file: FileEntry | null
}

export function resolveDecisions(plan: AdoptionPlan, decisions: AdoptionDecisions, ledger: AdoptionLedger): {
  operations: readonly PlannedOperation[]
  ledger: AdoptionLedger
} {
  const operations: PlannedOperation[] = plan.writes.map((write) => ({ path: write.path, before: write.before, file: write.file }))
  // 文件可以叫 __proto__。普通对象照这个名字记，记不进去。
  const written: Record<string, Fingerprint> = Object.assign(Object.create(null), ledger.written)
  const settled: Record<string, Fingerprint> = Object.assign(Object.create(null), ledger.settled)
  for (const conflict of plan.conflicts) {
    // 没选就按最不伤东西的来：两份都留。
    const choice = (Object.hasOwn(decisions.conflicts, conflict.relativePath) ? decisions.conflicts[conflict.relativePath] : null) ?? 'both'
    if (choice === 'new') {
      operations.push({ path: conflict.relativePath, before: conflict.before, file: conflict.file })
      continue
    }
    settled[conflict.relativePath] = conflict.file.sha256
    if (choice === 'both') operations.push({ path: conflict.copyName, before: null, file: conflict.file })
  }
  for (const deletion of plan.deletions) {
    if (decisions.deletePaths.has(deletion.relativePath)) operations.push({ path: deletion.relativePath, before: deletion.before, file: null })
    else settled[deletion.relativePath] = null
  }
  for (const operation of operations) {
    written[operation.path] = operation.file?.sha256 ?? null
    delete settled[operation.path]
  }
  return { operations, ledger: { written, settled } }
}

/**
 * 两步走（I9）：先把要动的旧文件全部备份、记好账，再一个一个换。中途任何一步不成，全部退回。
 * 记账在动手之前，写到一半断电，下次打开时照账退回去。
 */
export async function applyAdoption(input: {
  readonly adoptionId: string
  readonly adoptionRoot: string
  readonly targetRoot: string
  readonly plan: AdoptionPlan
  readonly decisions: AdoptionDecisions
  readonly ledger: AdoptionLedger
  resolveSource(file: FileEntry): string
  /** 0 到 1。备份占一半，写入占一半。 */
  onProgress?(fraction: number): void
}): Promise<AdoptionJournal> {
  const { adoptionRoot, targetRoot } = input
  const resolved = resolveDecisions(input.plan, input.decisions, input.ledger)
  const targetFolder = readFolderIdentity(targetRoot)
  if (!targetFolder) throw new GroupChatError('FOLDER_UNAVAILABLE')
  ensureSafeDataDirectory(path.join(adoptionRoot, 'backup'), '写入记录')
  const operations: JournalOperation[] = []
  for (const [index, operation] of resolved.operations.entries()) {
    const backup = operation.before === null ? null : String(index)
    const before = await locate(targetRoot, operation.path, async () => {
      const found = await assertUnchanged(targetRoot, operation.path, operation.before)
      if (backup === null) return found
      const copy = backupPath(adoptionRoot, backup)
      await copyPlainFile(resolveInside(targetRoot, operation.path), copy)
      if ((await hashPlainFile(copy)).sha256 !== operation.before) throw new GroupChatError('FILE_CHANGED')
      await flushFile(copy)
      return found
    })
    input.onProgress?.((index + 1) / resolved.operations.length / 2)
    operations.push({ path: operation.path, before: operation.before, after: operation.file?.sha256 ?? null, backup, temporary: createTemporaryName(), ...(before ? { mode: Number(before.mode & 0o777n) } : {}) })
  }
  // 备份真的落了盘才记账、才动客户的文件，不然断电以后两边都没有。
  await flushDirectory(path.join(adoptionRoot, 'backup'))
  // 创建成功才登记，随 applied 一起落盘。写入途中断电，认不准的空文件夹宁可留下。
  const createdDirectories: string[] = []
  const directoryIdentities: Record<string, FolderIdentity> = Object.create(null)
  const journal: AdoptionJournal = {
    adoptionId: input.adoptionId,
    targetRoot,
    targetFolder,
    phase: 'applying',
    operations,
    createdDirectories,
    directoryIdentities,
    ledgerBefore: input.ledger,
    ledgerAfter: resolved.ledger,
  }
  await writeJournal(adoptionRoot, journal)
  let started = 0
  try {
    for (const [index, operation] of resolved.operations.entries()) {
      if (!isStillThere(targetRoot, targetFolder)) throw new GroupChatError('FOLDER_UNAVAILABLE')
      started += 1
      if (operation.file) {
        for (const directory of missingDirectories(targetRoot, operation.path)) {
          const identity = createProjectDirectory(targetRoot, directory)
          if (identity) {
            createdDirectories.push(directory)
            directoryIdentities[directory] = identity
          }
        }
        ensureSafeDataDirectory(path.dirname(resolveInside(targetRoot, operation.path)), '工作文件夹')
        await placeFile(targetRoot, operations[index], input.resolveSource(operation.file), operation.file.sha256, operation.before)
      } else await deleteFile(targetRoot, operation.path, operation.before)
      input.onProgress?.(0.5 + started / operations.length / 2)
    }
    if (!isStillThere(targetRoot, targetFolder)) throw new GroupChatError('FOLDER_UNAVAILABLE')
    await flushTouchedDirectories(targetRoot, operations)
    const applied: AdoptionJournal = { ...journal, phase: 'applied' }
    await writeJournal(adoptionRoot, applied)
    return applied
  } catch (error) {
    // 只退动过手的。后面那些没碰过，客户正好在这时改了也跟我们无关。
    const { blocked } = await revertOperations(adoptionRoot, journal, targetFolder, operations.slice(0, started))
    // 没退干净时账本留在 applying，以后再退；退干净了才算完。
    if (blocked.length > 0) throw new UnrestoredError(blocked)
    await writeJournal(adoptionRoot, { ...journal, phase: 'reverted' }).catch(() => undefined)
    if (error instanceof GroupChatError) throw error
    if (isOutOfSpaceError(error)) throw new GroupChatError('INSUFFICIENT_SPACE')
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') {
      throw new GroupChatError('STORAGE_FAILED', `${describeFiles([operations[started - 1].path])}无法写入，请检查项目中同一位置的文件，已全部恢复`)
    }
    throw new GroupChatError('FILE_IN_USE', `${describeFiles([operations[started - 1].path])}正被其他软件占用，或没有写入权限，已全部恢复`)
  }
}

interface UndoPlan {
  readonly journal: AdoptionJournal
  readonly folder: FolderIdentity
  readonly indices: readonly number[]
  readonly blockedIndices: readonly number[]
  readonly files: Pick<GroupChatUndoPreview, 'restore' | 'remove' | 'removeDirectories' | 'kept' | 'blocked'>
}

/** 这里只读。写入时的清单不能直接拿来问客户，后来改过的文件不会撤销。 */
export async function previewUndoAdoption(adoptionRoot: string): Promise<UndoPlan> {
  return planUndo(adoptionRoot, await readJournal(adoptionRoot))
}

async function planUndo(adoptionRoot: string, journal: AdoptionJournal | null): Promise<UndoPlan> {
  if (journal?.phase !== 'applied') throw new GroupChatError('ADOPTION_NOT_FOUND')
  const verdict = await inspectTarget(journal)
  const folder = readFolderIdentity(journal.targetRoot)
  if (verdict === 'gone' || !folder) throw new GroupChatError('FOLDER_UNAVAILABLE')
  if (verdict === 'other') throw new GroupChatError('FOLDER_UNAVAILABLE', '当前文件夹不是写入时的文件夹，无法撤销')
  const restore: string[] = []
  const remove: string[] = []
  const kept: string[] = []
  const blockedIndices: number[] = []
  const indices: number[] = []
  for (const [index, operation] of journal.operations.entries()) {
    try {
      const state = await revertState(journal.targetRoot, operation, folder)
      if (state === 'before') continue
      if (state !== 'after') {
        if (state === 'locked') blockedIndices.push(index)
        else kept.push(operation.path)
        continue
      }
      if (operation.before === null) {
        remove.push(operation.path)
      } else {
        if (operation.backup === null) throw new DamagedJournalError()
        const backup = backupPath(adoptionRoot, operation.backup)
        assertNoReparseComponents(path.dirname(backup), '写入记录')
        if ((await hashPlainFile(backup)).sha256 !== operation.before) throw new DamagedJournalError()
        restore.push(operation.path)
      }
      indices.push(index)
    } catch {
      blockedIndices.push(index)
    }
  }
  if (!isStillThere(journal.targetRoot, folder)) throw new GroupChatError('FOLDER_UNAVAILABLE')
  const blocked = blockedIndices.map((index) => journal.operations[index].path)
  const removeDirectories = journal.createdDirectories.filter((name) => matchesCreatedDirectory(journal, name))
  return { journal, folder, indices, blockedIndices, files: { restore, remove, kept, blocked, ...(removeDirectories.length > 0 && { removeDirectories }) } }
}

export function pendingPreviewFiles(journal: AdoptionJournal | null): readonly string[] {
  return journal?.pendingPreview?.map((index) => journal.operations[index].path) ?? []
}

/** 退到一半时保留进行中的记录。没看清的文件要重新确认，已确认的才可以接着退。 */
export async function undoAdoption(adoptionRoot: string, verify?: (plan: UndoPlan) => void): Promise<RevertResult & { readonly journal: AdoptionJournal }> {
  const current = await readJournal(adoptionRoot)
  // 直接重试也只能续原来那一笔。带新预览的请求仍要走下面的阶段、指纹核对。
  if (current?.phase === 'undoing' && !verify) {
    const { journal, blocked, reason: _reason, ...counts } = await recoverAdoption(adoptionRoot)
    if (!journal) throw new GroupChatError('ADOPTION_NOT_FOUND')
    return { ...counts, journal, blocked: [...pendingPreviewFiles(journal), ...blocked] }
  }
  const plan = await planUndo(adoptionRoot, current)
  verify?.(plan)
  const { journal, folder, files, indices, blockedIndices } = plan
  // 清单以外的文件即使刚刚解锁、或恰好变回了写入后的内容，也不在这次确认之内。
  const undoSelection = indices.length === journal.operations.length ? undefined : { indices, retry: files.blocked.length > 0 }
  const pendingPreview = blockedIndices.length > 0 ? blockedIndices : undefined
  const undoing: AdoptionJournal = { ...journal, phase: 'undoing', undoSelection, pendingPreview, createdDirectories: files.removeDirectories ?? [] }
  // 动手前先记下来。不记的话，断在一半时项目里一半新一半旧，界面却还写着已采用。
  await writeJournal(adoptionRoot, undoing)
  const { changed, blocked, ...counts } = await revertOperations(adoptionRoot, undoing, folder, indices.map((index) => journal.operations[index]))
  const result = { ...counts, changed: [...files.kept, ...changed], blocked: [...files.blocked, ...blocked] }
  if (result.blocked.length > 0) {
    if (counts.restored > 0 && blocked.length > 0) return { ...result, journal: undoing }
    const applied = counts.restored > 0 ? { ...journal, pendingPreview } : journal
    await writeJournal(adoptionRoot, applied)
    return { ...result, journal: applied }
  }
  const undone: AdoptionJournal = { ...journal, phase: 'undone', pendingPreview: undefined }
  await writeJournal(adoptionRoot, undone)
  return { ...result, journal: undone }
}

/** 断电时正在写的那一份半成品，留在客户的项目里就成了莫名其妙的文件。只清账上记着名字的。 */
async function removeLeftoverTemporaries({ targetRoot, operations }: AdoptionJournal): Promise<void> {
  for (const { path: name, temporary } of operations) {
    if (temporary === undefined) continue
    const leftover = path.join(path.dirname(resolveInside(targetRoot, name)), temporary)
    try {
      assertNoReparseComponents(path.dirname(leftover), '项目文件')
      if (assertSafeDataFile(leftover, '项目文件')) await fs.promises.rm(leftover, { force: true })
    } catch {
      // 文件夹可能已经被客户删了或挪走，那里也就没有要收拾的。
    }
  }
}

/** 没退的原因。missing：文件夹不在或换了别的；unsure：认不准；changed：客户可能动过，等客户点；locked：读不了，还没动手；busy：动手了但没弄成。 */
export type HoldReason = 'missing' | 'unsure' | 'changed' | 'locked' | 'busy'

export interface RecoverResult extends RevertResult {
  readonly journal: AdoptionJournal | null
  /** blocked 不空时才有。 */
  readonly reason: HoldReason | null
}

type FileState = 'before' | 'after' | 'neither' | 'locked'

/** 账上每个文件现在是什么样：写入前的、写入后的，还是两样都不是。locked 是正被占用、读不了。 */
async function readProgress(journal: AdoptionJournal): Promise<ReadonlyArray<{ readonly path: string; readonly state: FileState }>> {
  const progress: Array<{ path: string; state: FileState }> = []
  for (const { path: name, before, after } of journal.operations) {
    const digest = await fingerprint(journal.targetRoot, name).then((file) => file.digest, (error: unknown) => isLockedError(error) ? 'locked' as const : undefined)
    progress.push({ path: name, state: digest === 'locked' ? 'locked' : digest === before ? 'before' : digest === after ? 'after' : 'neither' })
  }
  return progress
}

/**
 * 写到一半、撤销到一半断电的，照账退回去。没退干净的阶段不变，下次接着退。
 * 客户没点头（confirmed）时，只有文件夹认得准、每个文件都对得上写入前或写入后、又没另存过，才自己动手；
 * 客户可能已经自己补齐了、改过了，退回去就把那些弄没了。
 */
export async function recoverAdoption(adoptionRoot: string, options: { readonly confirmed?: boolean; readonly savedElsewhere?: boolean } = {}): Promise<RecoverResult> {
  const { confirmed = false, savedElsewhere = false } = options
  const journal = await readJournal(adoptionRoot)
  if (journal?.phase !== 'applying' && journal?.phase !== 'undoing') return { journal, restored: 0, changed: [], blocked: [], reason: null }
  // 旧记录没有范围，沿用原来整份退回的行为。恢复期间只检查、处理客户确认过的文件。
  const { undoSelection, ...full } = journal
  const selected = undoSelection ? { ...full, operations: undoSelection.indices.map((index) => full.operations[index]) } : full
  const everything = selected.operations.map((operation) => operation.path)
  function hold(reason: HoldReason, files: readonly string[]): RecoverResult {
    return { journal, restored: 0, changed: [], blocked: files.length > 0 ? files : everything, reason }
  }
  const verdict = await inspectTarget(journal)
  const folder = readFolderIdentity(journal.targetRoot)
  if (!folder || verdict === 'gone' || verdict === 'other') return hold('missing', everything)
  if (!confirmed) {
    const progress = await readProgress(selected)
    const remaining = progress.filter(({ state }) => state !== 'before').map((file) => file.path)
    // 只说读不了的那几个，客户才知道该关哪个软件。
    const locked = progress.filter(({ state }) => state === 'locked').map((file) => file.path)
    if (locked.length > 0) return hold('locked', locked)
    if (verdict === 'unsure') return hold('unsure', remaining)
    // 全写完了，只差记一笔：断电正好落在那一刻，或者客户自己补齐了。记成写完，要退客户可以点撤销。
    if (progress.length > 0 && progress.every(({ state }) => state === 'after')) {
      const applied: AdoptionJournal = { ...full, phase: 'applied' }
      await writeJournal(adoptionRoot, applied)
      await removeLeftoverTemporaries(selected)
      return { journal: applied, restored: 0, changed: [], blocked: [], reason: null }
    }
    if (progress.some(({ state }) => state === 'neither') || (savedElsewhere && remaining.length > 0)) return hold('changed', remaining)
  }
  await removeLeftoverTemporaries(selected)
  const result = await revertOperations(adoptionRoot, selected, folder)
  if (result.blocked.length > 0) return { ...result, journal, reason: 'busy' }
  const phase = undoSelection?.retry ? 'applied' : journal.phase === 'undoing' ? 'undone' : 'reverted'
  const reverted: AdoptionJournal = { ...full, phase }
  await writeJournal(adoptionRoot, reverted)
  return { ...result, journal: reverted, reason: null }
}

/**
 * 客户说就这样留着：先销账，再删写入前的备份，项目里的文件一个都不碰，只清掉断电留下的临时文件。
 * 文件夹又不在了、换了别的，客户看到的已经不是现在的样子，不销。
 */
export async function keepAdoptionAsIs(adoptionRoot: string): Promise<void> {
  const journal = await readJournal(adoptionRoot)
  if (journal?.phase !== 'applying' && journal?.phase !== 'undoing') throw new GroupChatError('ADOPTION_NOT_FOUND')
  const verdict = await inspectTarget(journal)
  if (verdict === 'gone' || verdict === 'other') throw new GroupChatError('FOLDER_UNAVAILABLE')
  // 保留的是这一次确认过的部分。另有文件还要重新预览，连同备份一起留下。
  if (journal.pendingPreview) {
    await writeJournal(adoptionRoot, { ...journal, undoSelection: undefined, phase: 'applied' })
    return
  }
  await writeJournal(adoptionRoot, { ...journal, undoSelection: undefined, phase: journal.phase === 'undoing' ? 'undone' : 'reverted' })
  await removeLeftoverTemporaries(journal)
  const backup = path.join(adoptionRoot, 'backup')
  assertNoReparseComponents(backup, '写入记录')
  // 账已经销了，没删干净的跟着群聊一起删。
  await removeTree(backup).catch(() => undefined)
}
