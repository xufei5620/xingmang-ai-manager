import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readDirectoryEntries } from './bounded-directory'
import { copyBoundedFileExclusive, readBoundedFileDigest } from './bounded-file'
import { asideListName, combineCanvasList, findSharedLists, type ListSide } from './canvas-projects/canvas-list-merge'
import { readDiskSpace } from './disk-space'
import { isRealmRecord } from './realm-account'
import { readRecoveryState, RecoveryBusy, requireEvidence, type RecoverySession } from './recovery-account'
import { recoveryRoot, releaseLostAttempts, settleRecoveryAttempts } from './recovery-delivery'
import {
  assertRecoveryPath, ensureRecoveryDirectory, publishRecoveryDirectory, readRecoveryFile, recoveryDirectoryExists, syncRecoveryDirectory,
  resumeAccountJson, writeRecoveryJson,
} from './recovery-files'
import { isRecoveryUuid, parseStrictJson, type RecoveryRecord } from './recovery-inbox-v1'
import { tryRecoveryLock } from './recovery-lock'
import { objectIndex, overlaps, volumeId, type Location } from './recovery-media-root'
import { readRecoveryIndex } from './recovery-record-index'
import { accountScope, claimMediaRootFolder, locateMediaRoot, mediaRootTablePath } from './media-root-setup'
import {
  assertMediaRootBackup, findMediaRootDirectories, mediaRootJsonLimit, mediaRootManifestDocument, mediaRootTableDocument,
  parseMediaRootManifest, readMediaRootDocument, readMediaRootTable, type MediaRootManifest, type MediaRootTable,
} from './media-root-registry'
import { localPathPresentSync, writeAtomicSafeBinaryFile } from './safe-local-data'

/** What an account folder may hold. Anything else there is not ours to interpret and stays where it is. */
const CONTENT_DIRECTORIES = ['projects', 'drafts', 'assets', 'copies', 'recovered', 'requests', 'stash']
const OWN_ENTRIES = new Set(['.canvas.lock', 'manifest.json', '.manifest.json.bak', 'objects', 'moves'])
const NOISE = new Set(['.ds_store', 'desktop.ini', 'thumbs.db'])
const MAXIMUM_ENTRIES = 200_000
const MAXIMUM_DEPTH = 24
const MAXIMUM_FILE_BYTES = 8 * 1024 ** 3
/** Rows, lists and rounding up to whole disk blocks. */
const SPACE_MARGIN_BYTES = 200 * 1024 ** 2
/** The disk notes times a little coarser than the clock that a move writes down. */
const CLOCK_TOLERANCE_MS = 2_000
const LIST_BATCH_BYTES = 48 * 1024
const LABEL = '素材文件'

export interface MediaRootMoveProgress {
  files: number
  totalFiles: number
  bytes: number
  totalBytes: number
}

export interface MediaRootMoveOptions {
  signal?: AbortSignal
  onProgress?(progress: MediaRootMoveProgress): void
  readSpace?: typeof readDiskSpace
  /** The customer saw that a work is no longer what was saved, and wants it moved as it is now. */
  acceptChanged?: boolean
}

export interface MediaRootMoveResult {
  files: number
  bytes: number
  /** Listed works whose file was already gone from the old folder. Earlier folders are still searched for them. */
  missing: number
  /** Part of missing: the folder has a file of that name, but not the one that was saved. */
  differing: number
  /** Works that were edited outside the app and moved as they are, after the customer agreed. */
  changed: number
  /** Entries the app did not create. They stay in the old folder. */
  leftBehind: number
}

/** Neither finished nor taken back. Both folders are whole, but the customer has to continue or cancel first. */
export class MediaRootMoveUnsettled extends Error {
  constructor() { super('搬家停在一半，还没有退回原来的文件夹。请先选择继续或取消。') }
}

/** A work was edited outside the app. It can be moved as it is once the customer agrees. */
export class MediaRootWorkChanged extends Error {
  constructor(file: string, readonly directory: string, works = 1) {
    super('作品「' + fileLabel(file) + '」' + (works > 1 ? '等 ' + works + ' 件' : '')
      + '跟当初保存的不一样，可能被别的软件改过，已停止搬家。确认后，所有改过的作品都按现在的样子搬。')
  }
}

/** The old side failed, not the new one. */
class SourceUnreadable extends Error {
  constructor(file?: string) {
    super(file === undefined ? '原来的素材文件夹读不出来，已停止搬家。请检查那块硬盘后再试。'
      : '文件「' + fileLabel(file) + '」读不出来，已停止搬家。请关掉正在用它的软件，或把它移到别处后再试。')
  }
}

interface MoveTransaction {
  version: 1
  transactionId: string
  siteId: string
  userId: string
  fromRootId: string
  toRootId: string
  expectedGeneration: number
  phase: 'prepared' | 'verified'
  volumeId: string
  pathHint: string
  digest: string | null
  /** The customer confirmed that the old disk is gone for good. Continuing must not ask for it again. */
  sourceLost?: true
}

interface ListedFile {
  path: string
  bytes: number
  sha256: string
}

interface SourceListing {
  files: { path: string; bytes: number }[]
  rows: string[]
  bytes: number
  leftBehind: number
  /** Identity, size and times of every file, to prove that nothing changed before the switch. */
  snapshot: Map<string, string>
}

function refuse(message: string): never {
  throw new Error(message)
}

/** A file's own name and its folder's, enough to find it. Never the whole path. */
function fileLabel(file: string): string {
  const parts = file.split('/').slice(-2).map((part) => part.replace(/[\\:\r\n「」]/g, '_').slice(-40))
  return parts.reverse().join('（在文件夹 ') + (parts.length > 1 ? ' 里）' : '')
}

function unverifiable(): never {
  refuse('素材文件夹的搬家记录无法核对。原来的文件都没有动，请联系客服。')
}

function transactionPath(session: RecoverySession): string {
  return path.join(path.dirname(mediaRootTablePath(session)), 'transaction.json')
}

function hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

async function readTransaction(session: RecoverySession): Promise<MoveTransaction | null> {
  const file = transactionPath(session)
  if (!recoveryDirectoryExists(path.dirname(file))) return null
  const value = await readMediaRootDocument(file, session.assertCurrent)
  return value === null ? null : parseTransaction(value, session)
}

function parseTransaction(value: unknown, session: RecoverySession): MoveTransaction {
  const { owner } = session
  if (!isRealmRecord(value) || Object.keys(value).length !== ('sourceLost' in value ? 12 : 11) || value.version !== 1
    || ('sourceLost' in value && value.sourceLost !== true)
    || value.siteId !== owner.siteId || value.userId !== owner.userId || !isRecoveryUuid(value.transactionId)
    || !isRecoveryUuid(value.fromRootId) || !isRecoveryUuid(value.toRootId) || value.fromRootId === value.toRootId
    || typeof value.expectedGeneration !== 'number' || !Number.isSafeInteger(value.expectedGeneration)
    || value.expectedGeneration < 1 || (value.phase !== 'prepared' && value.phase !== 'verified')
    || typeof value.volumeId !== 'string' || typeof value.pathHint !== 'string'
    || (value.phase === 'verified' ? !hex(value.digest) : value.digest !== null)) unverifiable()
  return value as unknown as MoveTransaction
}

/** One move at a time for this account, in any window. Released by the system if the app dies. */
/** A change of folder has started and is neither finished nor taken back. */
export function isMoveOpen(session: RecoverySession): boolean {
  return localPathPresentSync(transactionPath(session))
}

export async function withMoveLock<T>(session: RecoverySession, work: () => Promise<T>): Promise<T> {
  session.assertCurrent()
  const directory = path.dirname(mediaRootTablePath(session))
  if (!recoveryDirectoryExists(directory)) refuse('还没有设置素材文件夹。')
  const release = tryRecoveryLock(path.join(directory, '.move.lock'))
  if (!release) throw new RecoveryBusy()
  try {
    // Only this lock can establish that the writer of the move has stopped.
    resumeAccountJson(transactionPath(session), session.assertCurrent, raw => {
      parseTransaction(parseStrictJson(raw, mediaRootJsonLimit), session)
    })
    return await work()
  } finally { release() }
}

/** The new account folder is built beside its final name, on the same volume, and appears with one rename. */
function targetPaths(session: RecoverySession, custom: string, transactionId: string) {
  const live = path.join(custom, accountScope(session))
  const beside = path.join(path.dirname(live), '.' + path.basename(live) + '.' + transactionId)
  return { live, stage: beside + '.move', previous: beside + '.previous' }
}

function moveDirectory(accountDirectory: string, transactionId: string): string {
  return path.join(accountDirectory, 'moves', 'v1', transactionId)
}

function fileSnapshot(file: string) {
  const stats = fs.lstatSync(file, { bigint: true })
  if (!stats.isFile() || stats.nlink !== 1n) refuse('素材文件夹里有不能搬的链接文件，请先移走再试。')
  return { identity: [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':'), size: stats.size }
}

function unpublished(name: string): boolean {
  return name.endsWith('.part') || /^\..+\.[a-f0-9-]{36}\.tmp$/.test(name)
}

async function listSource(directory: string, assertCurrent: () => void): Promise<SourceListing> {
  const listing: SourceListing = { files: [], rows: [], bytes: 0, leftBehind: 0, snapshot: new Map() }
  let seen = 0
  async function entries(folder: string) {
    assertRecoveryPath(folder)
    const result = await readDirectoryEntries(folder, MAXIMUM_ENTRIES, '素材文件夹')
    assertCurrent()
    seen += result.length
    if (seen > MAXIMUM_ENTRIES) refuse('素材文件夹里的文件太多，暂时搬不了。')
    return result.sort((left, right) => left.name < right.name ? -1 : 1)
  }
  async function walk(relative: string, depth: number) {
    if (depth > MAXIMUM_DEPTH) refuse('素材文件夹的层级太深，暂时搬不了。')
    for (const entry of await entries(path.join(directory, relative))) {
      const child = relative + '/' + entry.name
      if (entry.isDirectory()) await walk(child, depth + 1)
      else if (!entry.isFile()) refuse('素材文件夹里有不能搬的链接文件，请先移走再试。')
      else if (!unpublished(entry.name) && !NOISE.has(entry.name.toLowerCase())) {
        const { identity, size } = fileSnapshot(path.join(directory, child))
        listing.snapshot.set(child, identity)
        if (size > BigInt(MAXIMUM_FILE_BYTES)) refuse('素材文件夹里有特别大的文件，暂时搬不了。')
        const bytes = Number(size)
        listing.files.push({ path: child, bytes })
        listing.bytes += bytes
      }
    }
  }
  for (const entry of await entries(directory)) {
    if (CONTENT_DIRECTORIES.includes(entry.name)) {
      if (!entry.isDirectory()) unverifiable()
      await walk(entry.name, 0)
    } else if (!OWN_ENTRIES.has(entry.name) && !unpublished(entry.name) && !NOISE.has(entry.name.toLowerCase())) {
      listing.leftBehind++
    }
  }
  const index = objectIndex(directory)
  for (const shard of await entries(index)) {
    if (NOISE.has(shard.name.toLowerCase())) continue
    if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) unverifiable()
    for (const entry of await entries(path.join(index, shard.name))) {
      if (unpublished(entry.name) || NOISE.has(entry.name.toLowerCase())) continue
      const id = /^([a-f0-9-]{36})\.json$/.exec(entry.name)?.[1]
      const backup = /^\.([a-f0-9-]{36})\.json\.bak$/.exec(entry.name)?.[1]
      const name = id ?? backup
      if (!entry.isFile() || !isRecoveryUuid(name) || !name.startsWith(shard.name)) unverifiable()
      listing.snapshot.set('objects/v1/' + shard.name + '/' + entry.name, fileSnapshot(path.join(index, shard.name, entry.name)).identity)
      if (id) listing.rows.push(id)
    }
  }
  return listing
}

function rowPath(accountDirectory: string, objectId: string): string {
  return path.join(objectIndex(accountDirectory), objectId.slice(0, 2), objectId + '.json')
}

/** Moves one catalogue row to the next generation. The first folder it was saved in stays its source. */
async function nextRow(
  session: RecoverySession, from: MediaRootManifest, to: MediaRootManifest, directory: string, objectId: string,
) {
  const { owner, assertCurrent } = session
  const file = rowPath(directory, objectId)
  const row = await readMediaRootDocument(file, assertCurrent)
  if (!isRealmRecord(row) || Object.keys(row).length !== 12 || row.version !== 1 || row.siteId !== owner.siteId
    || row.userId !== owner.userId || row.rootId !== from.rootId || row.generation !== from.generation
    || row.objectId !== objectId || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1
    || typeof row.relativePath !== 'string' || typeof row.bytes !== 'number' || !hex(row.sha256)
    || typeof row.deleted !== 'boolean') unverifiable()
  // The classic reader treats a first revision with a backup as tampering.
  if (row.revision === 1 && localPathPresentSync(path.join(path.dirname(file), '.' + objectId + '.json.bak'))) unverifiable()
  const { source, relativePath, bytes, sha256, deleted } = row
  if (source !== null && (!isRealmRecord(source) || Object.keys(source).length !== 2 || !isRecoveryUuid(source.rootId)
    || typeof source.relativePath !== 'string' || !from.predecessorRootIds.includes(source.rootId))) unverifiable()
  const origin = isRealmRecord(source)
    ? { rootId: source.rootId, relativePath: source.relativePath }
    : { rootId: from.rootId, relativePath }
  return {
    relativePath, bytes, sha256, deleted,
    document: {
      ...row, rootId: to.rootId, generation: to.generation, source: origin.rootId === to.rootId ? null : origin,
    },
  }
}

/**
 * Folders whose files never reached this generation, because their disk was gone
 * when the customer went on without it. Everything else arrived by copying, and
 * what is missing from a copy was removed on purpose.
 */
async function readLostRoots(session: RecoverySession, accountDirectory: string, generation: number): Promise<string[]> {
  const moves = path.join(accountDirectory, 'moves', 'v1')
  if (!recoveryDirectoryExists(moves)) return []
  for (const entry of await readDirectoryEntries(moves, 1000, '搬家记录')) {
    if (!entry.isDirectory() || !isRecoveryUuid(entry.name)) continue
    const move = await readMediaRootDocument(path.join(moves, entry.name, 'move.json'), session.assertCurrent)
    if (isRealmRecord(move) && move.transactionId === entry.name && move.generation === generation && Array.isArray(move.withoutFilesOf)) {
      return (move.withoutFilesOf as unknown[]).filter(isRecoveryUuid)
    }
  }
  return []
}

/**
 * Whether a file is the version before (`name.bak` or `.name.bak`) of a record that is there already. It belongs
 * to the record beside it. Next to one from another folder it does not fit, and every later write would be refused.
 */
function isBackupOfPresent(file: string, present: ReadonlySet<string>): boolean {
  if (!file.endsWith('.bak')) return false
  const main = file.slice(0, -'.bak'.length)
  return present.has(main) || present.has(main.replace(/(^|\/)\.([^/]+)$/, '$1$2'))
}

interface CombinedLists {
  /** Files of lists that both folders have. The other folder's own never go along under these names. */
  shared: Set<string>
  /** Those of them in the folder that stays in use whose content is replaced by one below. */
  replaced: Set<string>
  /** In the order they have to appear. The source is a file to copy, or the content itself. */
  files: { path: string; bytes: number; source: string | Buffer }[]
}

/**
 * The lists of works and of orders that both folders have (canvas-list-merge.ts). They become one instead of one
 * taking the place of the other, and what cannot be put together stays beside it as it is. Only reads. The answer
 * depends on nothing but both folders, so asking again after a power cut gives the same files.
 */
async function combineLists(
  folders: Record<ListSide, { directory: string; files: SourceListing['files'] }>, assertCurrent: () => void,
  readKept: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
): Promise<CombinedLists> {
  const [kept, other] = [folders.kept, folders.other].map(({ files }) => new Map(files.map((file) => [file.path, file.bytes])))
  const sizes = { kept, other }
  const readSide = <T>(side: ListSide, work: () => Promise<T>) => side === 'kept' ? readKept(work) : work()
  const at = (side: ListSide, file: string) => path.join(folders[side].directory, file)
  const parted = await readKept(async () => fs.lstatSync(at('kept', 'manifest.json')).mtimeMs)
  const combined: CombinedLists = { shared: new Set(), replaced: new Set(), files: [] }
  for (const file of findSharedLists(kept.keys(), other.keys())) {
    combined.shared.add(file).add(file + '.bak')
    const list = await combineCanvasList(file, {
      size: (side, name) => sizes[side].get(name),
      read: (side, name, maximum) => readSide(side, async () => {
        const content = await readRecoveryFile(at(side, name), maximum)
        assertCurrent()
        requireEvidence(content)
        return content
      }),
    }, parted)
    if (list?.aside) {
      const { side, file: name } = list.aside
      const bytes = sizes[side].get(name) ?? unverifiable()
      const { sha256 } = await readSide(side, () => readBoundedFileDigest(at(side, name), Math.max(bytes, 1), LABEL, 0, {
        originalPath: true, assertCurrent,
      }))
      const aside = asideListName(file, sha256)
      if (!kept.has(aside) && !other.has(aside)) combined.files.push({ path: aside, bytes, source: at(side, name) })
    }
    if (list?.text === undefined) continue
    combined.replaced.add(file).add(file + '.bak')
    for (const [name, text] of [[file + '.bak', list.previous], [file, list.text]] as const) {
      if (text === undefined) continue
      const source = Buffer.from(text)
      combined.files.push({ path: name, bytes: source.length, source })
    }
  }
  return combined
}

/** What the folder being returned to still has, and the one in use never got. */
async function listReturning(
  session: RecoverySession, context: Pick<MoveContext, 'transaction' | 'custom' | 'source'>, to: MediaRootManifest,
  current: SourceListing, rows: readonly NextRow[], lost: readonly string[], assertCurrent: () => void,
): Promise<{ directory: string; files: SourceListing['files']; rows: NextRow[]; differing: number; lists: CombinedLists }> {
  const { live: directory } = targetPaths(session, context.custom, context.transaction.transactionId)
  const nothing = { directory, files: [], rows: [], differing: 0, lists: { shared: new Set<string>(), replaced: new Set<string>(), files: [] } }
  if (!recoveryDirectoryExists(directory) || !recoveryDirectoryExists(objectIndex(directory))) return nothing
  const manifest = parseMediaRootManifest(await readMediaRootDocument(path.join(directory, 'manifest.json'), assertCurrent), session.owner)
  if (manifest?.rootId !== to.rootId) return nothing
  const older = await listSource(directory, assertCurrent)
  const present = new Set(current.files.map((file) => file.path))
  const known = new Map(rows.map((row) => [row.relativePath, row]))
  const whole = lost.includes(to.rootId)
  const ids = new Set(rows.map((row) => row.objectId))
  const extraRows: NextRow[] = []
  if (whole) {
    for (const objectId of older.rows) {
      if (!ids.has(objectId)) extraRows.push({ objectId, ...await nextRow(session, manifest, to, directory, objectId) })
    }
  }
  const files: SourceListing['files'] = []
  let differing = 0
  for (const file of older.files) {
    if (present.has(file.path) || isBackupOfPresent(file.path, present)) continue
    const row = known.get(file.path)
    if (row ? !row.deleted && (whole || row.bytes === file.bytes) : whole) files.push(file)
    else if (row && !row.deleted) differing++
  }
  // After an ordinary move the lists in use already know everything the older ones do, and what they lack was removed.
  const lists = whole && context.source !== null
    ? await combineLists({ kept: { directory: context.source, files: current.files }, other: { directory, files: older.files } },
      assertCurrent, (work) => reading(session, work))
    : nothing.lists
  return { directory, files: files.filter((file) => !lists.shared.has(file.path)), rows: extraRows, differing, lists }
}

/** Every catalogue row with its exact content, so that a later look can tell whether the app ever wrote there. */
function rowsDigest(rows: readonly { objectId: string; content: string | Buffer }[]): string {
  const hash = createHash('sha256')
  for (const { objectId, content } of [...rows].sort((left, right) => left.objectId < right.objectId ? -1 : 1)) {
    hash.update(objectId + ':' + createHash('sha256').update(content).digest('hex') + '\n')
  }
  return hash.digest('hex')
}

/**
 * Whether an account folder is still exactly what one move wrote. A missing
 * credential alone proves nothing: it is the last file of a move and may not
 * have survived a power cut, while the folder went on being used. Anything
 * unknown, changed, gone or unreadable counts as used.
 */
async function isUntouchedCopy(session: RecoverySession, live: string, transactionId: string, move: Record<string, unknown>): Promise<boolean> {
  const check = session.assertCurrent
  try {
    const list = await readList(moveDirectory(live, transactionId), transactionId, check)
    if (typeof move.rows !== 'string' || listDigest(list) !== move.digest) return false
    const files = new Map(list.map((file) => [file.path, file]))
    const own = 'moves/v1/' + transactionId + '/'
    const rows: { objectId: string; content: Buffer }[] = []
    const found: ListedFile[] = []
    const pending = ['']
    while (pending.length) {
      const folder = pending.pop()!
      assertRecoveryPath(path.join(live, folder))
      for (const entry of await readDirectoryEntries(path.join(live, folder), MAXIMUM_ENTRIES, '素材文件夹')) {
        check()
        const child = folder ? folder + '/' + entry.name : entry.name
        const file = path.join(live, child)
        const row = /^objects\/v1\/[a-f0-9]{2}\/([a-f0-9-]{36})\.json$/.exec(child)?.[1]
        const listed = files.get(child)
        if (entry.isDirectory()) pending.push(child)
        else if (!entry.isFile()) return false
        else if (listed) {
          if (fs.lstatSync(file).size !== listed.bytes) return false
          found.push(listed)
        } else if (row) {
          const content = await readRecoveryFile(file, mediaRootJsonLimit)
          if (!content) return false
          rows.push({ objectId: row, content })
        } else if (child !== 'manifest.json' && child !== '.canvas.lock' && !NOISE.has(entry.name.toLowerCase())
          && !(child.startsWith(own) && /^(?:move|files-\d{5})\.json$/.test(child.slice(own.length)))) return false
      }
    }
    if (found.length !== files.size || rowsDigest(rows) !== move.rows) return false
    // A file that the disk says was last touched while this move was writing needs no reading, or the customer would
    // wait for gigabytes at login. That time is only a hint. It is wrong after the folder was copied elsewhere, which
    // the record itself then shows, and for an edit made after the system clock was set back, which falls before the
    // move began. Whenever it does not fit exactly, or the disk does not keep it, the content decides.
    const { startedAt, writtenAt } = move
    const recorded = Number(fs.lstatSync(path.join(live, own, 'move.json'), { bigint: true }).ctimeNs / 1_000_000n)
    const reliable = typeof startedAt === 'number' && typeof writtenAt === 'number' && Math.abs(recorded - writtenAt) <= CLOCK_TOLERANCE_MS
    const writtenByMove = (ctimeNs: bigint) => {
      const touched = Number(ctimeNs / 1_000_000n)
      return reliable && touched >= startedAt - CLOCK_TOLERANCE_MS && touched <= recorded
    }
    for (const file of found) {
      const { ctimeNs, nlink } = fs.lstatSync(path.join(live, file.path), { bigint: true })
      if (nlink === 1n && writtenByMove(ctimeNs)) continue
      const { sha256 } = await readBoundedFileDigest(path.join(live, file.path), Math.max(file.bytes, 1), LABEL, 0, {
        originalPath: true, assertCurrent: check,
      })
      if (sha256 !== file.sha256) return false
    }
    return true
  } catch {
    check()
    return false
  }
}

async function removeStaged(directory: string, transactionId: string): Promise<void> {
  // The name carries the id from our own journal, so everything in it was written by this move.
  if (!path.basename(directory).endsWith('.' + transactionId + '.move')) unverifiable()
  assertRecoveryPath(directory)
  await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 })
}

/** Copies from before an interruption whose original is gone by now. Left there, they would come back with the switch. */
async function removeOutdated(stage: string, files: readonly { path: string }[], assertCurrent: () => void): Promise<void> {
  const wanted = new Set(files.map((file) => file.path))
  const folders = new Set<string>()
  for (const file of wanted) {
    for (let at = file.lastIndexOf('/'); at > 0; at = file.lastIndexOf('/', at - 1)) folders.add(file.slice(0, at))
  }
  async function walk(relative: string) {
    const folder = path.join(stage, relative)
    assertRecoveryPath(folder)
    for (const entry of await readDirectoryEntries(folder, MAXIMUM_ENTRIES, '素材文件夹')) {
      assertCurrent()
      const child = relative ? relative + '/' + entry.name : entry.name
      if (entry.isDirectory() && folders.has(child)) await walk(child)
      else if (!entry.isFile() || !wanted.has(child)) {
        await fs.promises.rm(path.join(stage, child), { recursive: true, force: true, maxRetries: 3 })
      }
    }
  }
  await walk('')
}

/** A result that is already complete is kept, so continuing after a power cut does not start over. */
async function copyVerified(
  source: string, name: string, target: string, bytes: number, assertCurrent: () => void,
): Promise<string> {
  const maximum = Math.max(bytes, 1)
  assertRecoveryPath(source)
  ensureRecoveryDirectory(path.dirname(target))
  const guard = { originalPath: true as const, assertCurrent }
  const readSource = () => readBoundedFileDigest(source, maximum, LABEL, 0, guard).catch(() => {
    assertCurrent()
    throw new SourceUnreadable(name)
  })
  const expected = await readSource()
  assertRecoveryPath(target)
  if (localPathPresentSync(target)) {
    const partial = fs.lstatSync(target)
    if (partial.isFile() && partial.nlink === 1 && partial.size === bytes
      && (await readBoundedFileDigest(target, maximum, LABEL, 0, guard)).sha256 === expected.sha256) return expected.sha256
    fs.unlinkSync(target)
  }
  try {
    await copyBoundedFileExclusive(source, target, maximum, LABEL)
  } catch (error) {
    assertCurrent()
    // One call reads and writes. Only when the old file still reads is it the new place that failed.
    if ((error as NodeJS.ErrnoException).code !== 'ENOSPC') await readSource()
    throw error
  }
  assertCurrent()
  const copied = await readBoundedFileDigest(target, maximum, LABEL, 0, guard)
  if (copied.size !== bytes || copied.sha256 !== expected.sha256 || expected.size !== bytes) {
    refuse('有文件复制后核对不一致，已停止搬家。原来的文件夹照常可用。')
  }
  return expected.sha256
}

/** Writes a list that was put together, and reads it back before anything relies on it. */
async function writeVerified(content: Buffer, target: string, assertCurrent: () => void): Promise<string> {
  ensureRecoveryDirectory(path.dirname(target))
  assertRecoveryPath(target)
  await writeAtomicSafeBinaryFile(target, content, LABEL, { beforeReplace: assertCurrent })
  const written = await readBoundedFileDigest(target, Math.max(content.length, 1), LABEL, 0, { originalPath: true, assertCurrent })
  if (written.sha256 !== createHash('sha256').update(content).digest('hex')) {
    refuse('有文件写好后核对不一致，已停止搬家。原来的文件夹照常可用。')
  }
  return written.sha256
}

function listDigest(files: readonly ListedFile[]): string {
  const hash = createHash('sha256')
  for (const file of files) hash.update(JSON.stringify([file.path, file.bytes, file.sha256]) + '\n')
  return hash.digest('hex')
}

/** One immutable list per move, split so that no document exceeds the shared limit. */
async function writeList(directory: string, transactionId: string, files: readonly ListedFile[], check: () => void): Promise<string> {
  ensureRecoveryDirectory(directory)
  const batches: ListedFile[][] = [[]]
  let size = 0
  for (const file of files) {
    const bytes = Buffer.byteLength(JSON.stringify(file)) + 1
    if (size + bytes > LIST_BATCH_BYTES) {
      batches.push([])
      size = 0
    }
    batches[batches.length - 1].push(file)
    size += bytes
  }
  for (const [index, batch] of batches.entries()) {
    await writeRecoveryJson(path.join(directory, 'files-' + String(index + 1).padStart(5, '0') + '.json'), null,
      { version: 1, transactionId, files: batch }, check)
  }
  return listDigest(files)
}

async function readList(directory: string, transactionId: string, check: () => void): Promise<ListedFile[]> {
  const entries = await readDirectoryEntries(directory, MAXIMUM_ENTRIES, '搬家清单')
  check()
  const names = entries.map((entry) => entry.name).filter((name) => /^files-\d{5}\.json$/.test(name)).sort()
  const files: ListedFile[] = []
  for (const [index, name] of names.entries()) {
    const value = await readMediaRootDocument(path.join(directory, name), check)
    if (name !== 'files-' + String(index + 1).padStart(5, '0') + '.json' || !isRealmRecord(value)
      || value.transactionId !== transactionId || !Array.isArray(value.files)) unverifiable()
    for (const file of value.files as unknown[]) {
      if (!isRealmRecord(file) || typeof file.path !== 'string' || typeof file.bytes !== 'number' || !hex(file.sha256)) unverifiable()
      files.push({ path: file.path, bytes: file.bytes, sha256: file.sha256 })
    }
  }
  return files
}

interface MoveContext {
  session: RecoverySession
  transaction: MoveTransaction
  raw: Buffer
  table: MediaRootTable
  /** Null when the old disk is gone for good and only the receipts are left. */
  source: string | null
  receipts?: readonly RecoveryRecord[]
  custom: string
  options: MediaRootMoveOptions
}

type NextRow = Awaited<ReturnType<typeof nextRow>> & { objectId: string }

function emptyListing(): SourceListing {
  return { files: [], rows: [], bytes: 0, leftBehind: 0, snapshot: new Map() }
}

/**
 * Without the old folder its catalogue can still be written again: a receipt
 * says what was saved, where, and with which content. Both versions then find
 * the work as soon as the old disk, or an even older one, is connected.
 */
function rowsFromReceipts(session: RecoverySession, to: MediaRootManifest, receipts: readonly RecoveryRecord[]): NextRow[] {
  return receipts.flatMap(({ deliveryId, phase, asset }) => {
    if (phase !== 'delivered' || asset.origin !== 'media') return []
    const { rootId, relativePath, bytes, sha256 } = asset
    return [{
      objectId: deliveryId, relativePath, bytes, sha256, deleted: false,
      document: {
        version: 1, ...session.owner, rootId: to.rootId, generation: to.generation, objectId: deliveryId, revision: 1,
        relativePath, bytes, sha256, deleted: false, source: rootId === to.rootId ? null : { rootId, relativePath },
      },
    }]
  })
}

/** Errors of the system while reading the old folder must not be blamed on the new one. */
async function reading<T>(session: RecoverySession, work: () => Promise<T>): Promise<T> {
  try { return await work() } catch (error) {
    session.assertCurrent()
    if ((error as NodeJS.ErrnoException | null)?.code && (error as Error).name !== 'AbortError') throw new SourceUnreadable()
    throw error
  }
}

function nextTable(context: Pick<MoveContext, 'table' | 'transaction' | 'custom'>): MediaRootTable {
  const { table, transaction: { fromRootId, toRootId, pathHint } } = context
  const locations = new Map(table.locations)
  locations.set(toRootId, { rootId: toRootId, volumeId: volumeId(context.custom), pathHint })
  return {
    activeRootId: toRootId, generation: table.generation + 1, locations,
    fallbackRootIds: [fromRootId, ...table.fallbackRootIds.filter((id) => id !== toRootId)],
  }
}

function manifestOf(table: MediaRootTable): MediaRootManifest {
  return { rootId: table.activeRootId, generation: table.generation, predecessorRootIds: table.fallbackRootIds }
}

function sameSnapshot(left: SourceListing, right: SourceListing): boolean {
  return left.snapshot.size === right.snapshot.size
    && [...left.snapshot].every(([name, value]) => right.snapshot.get(name) === value)
}

async function updateTransaction(session: RecoverySession, before: MoveTransaction, next: MoveTransaction): Promise<void> {
  await writeRecoveryJson(transactionPath(session), Buffer.from(JSON.stringify(before)), next, session.assertCurrent, (current, backup) => {
    // Phases of one move only. A backup from any other move is not ours to replace.
    const [newer, older] = [current, backup].map((bytes) => parseStrictJson(bytes, mediaRootJsonLimit))
    if (!isRealmRecord(newer) || !isRealmRecord(older) || newer.transactionId !== older.transactionId) unverifiable()
  })
}

/** The classic version waits for as long as the journal exists, so its backup goes first. */
async function finishTransaction(session: RecoverySession, transaction: MoveTransaction): Promise<void> {
  const file = transactionPath(session)
  requireEvidence(isDeepStrictEqual(await readTransaction(session), transaction))
  const backup = path.join(path.dirname(file), '.transaction.json.bak')
  assertRecoveryPath(backup)
  if (localPathPresentSync(backup)) fs.unlinkSync(backup)
  session.assertCurrent()
  fs.unlinkSync(file)
  syncRecoveryDirectory(path.dirname(file))
}

async function assertTarget(context: Pick<MoveContext, 'session' | 'transaction' | 'custom'>): Promise<void> {
  const { session, transaction, custom } = context
  const found = await findMediaRootDirectories(session, {
    rootId: transaction.toRootId, volumeId: transaction.volumeId, pathHint: transaction.pathHint,
  })
  if (found.length !== 1 || found[0] !== custom) refuse('新的素材文件夹不见了，已停止搬家。原来的文件夹照常可用。')
}

/** Builds the complete new account folder without touching either account folder in use. */
async function buildStage(context: MoveContext): Promise<{
  transaction: MoveTransaction; listing: SourceListing; missing: number; differing: number; changed: number; files: number; bytes: number
}> {
  const { session, transaction, table, source, custom, options } = context
  const { owner } = session
  const startedAt = Date.now()
  const { stage } = targetPaths(session, custom, transaction.transactionId)
  const assertCurrent = () => {
    session.assertCurrent()
    options.signal?.throwIfAborted()
  }
  const from = manifestOf(table)
  const to = manifestOf(nextTable(context))
  const listing = source === null ? emptyListing() : await reading(session, () => listSource(source, assertCurrent))
  const rows: NextRow[] = source === null ? rowsFromReceipts(session, to, context.receipts ?? []) : []
  if (source !== null) {
    for (const objectId of listing.rows) {
      rows.push({ objectId, ...await reading(session, () => nextRow(session, from, to, source, objectId)) })
    }
  }
  const saved = new Map(rows.filter((row) => !row.deleted).map((row) => [row.relativePath, row]))
  // Say so before copying gigabytes when the size alone shows it.
  const isChanged = (file: { path: string; bytes: number; sha256?: string }) => {
    const row = saved.get(file.path)
    return row !== undefined && (row.bytes !== file.bytes || (file.sha256 !== undefined && file.sha256 !== row.sha256))
  }
  const assertUnchanged = (candidates: readonly { path: string; bytes: number; sha256?: string }[]) => {
    const changed = options.acceptChanged ? [] : candidates.filter(isChanged)
    if (changed.length) throw new MediaRootWorkChanged(changed[0].path, custom, changed.length)
  }
  assertUnchanged(listing.files)
  ensureRecoveryDirectory(stage)
  // Lists and the manifest are written after the files, so a leftover is stale.
  for (const name of ['moves', 'manifest.json', 'objects']) {
    assertRecoveryPath(path.join(stage, name))
    await fs.promises.rm(path.join(stage, name), { recursive: true, force: true, maxRetries: 3 })
  }
  const lost = source === null
    ? [...to.predecessorRootIds]
    : (await reading(session, () => readLostRoots(session, source, from.generation))).filter((id) => to.predecessorRootIds.includes(id) || id === to.rootId)
  const returning = await listReturning(session, context, to, listing, rows, lost, assertCurrent)
  for (const row of returning.rows) if (!row.deleted) saved.set(row.relativePath, row)
  assertUnchanged(returning.files)
  const { lists } = returning
  const copies = [
    ...listing.files.filter((file) => !lists.replaced.has(file.path)).map((file) => ({ ...file, source: path.join(source ?? unverifiable(), file.path) })),
    // Their own disk is the one being written to, so an error there is not the old folder's.
    ...returning.files.map((file) => ({ ...file, source: path.join(returning.directory, file.path) })),
    ...lists.files,
  ]
  await removeOutdated(stage, copies, assertCurrent)
  const totalBytes = copies.reduce((total, file) => total + file.bytes, 0)
  const progress = { files: 0, totalFiles: copies.length, bytes: 0, totalBytes }
  options.onProgress?.({ ...progress })
  const files: ListedFile[] = []
  const folders = new Set<string>()
  for (const { path: name, bytes, source: from } of copies) {
    assertCurrent()
    const target = path.join(stage, name)
    const sha256 = typeof from === 'string' ? await copyVerified(from, name, target, bytes, assertCurrent)
      : await writeVerified(from, target, assertCurrent)
    assertUnchanged([{ path: name, bytes, sha256 }])
    folders.add(path.dirname(target))
    files.push({ path: name, bytes, sha256 })
    progress.files++
    progress.bytes += bytes
    options.onProgress?.({ ...progress })
  }
  rows.push(...returning.rows)
  for (const folder of folders) syncRecoveryDirectory(folder)
  const copied = new Set(files.map((file) => file.path))
  const missing = source === null ? 0 : rows.filter((row) => !row.deleted && !copied.has(row.relativePath)).length
  ensureRecoveryDirectory(objectIndex(stage))
  // The row keeps what was saved at first, also for a changed work: that is what the receipt says too.
  for (const { objectId, document } of rows) {
    const target = rowPath(stage, objectId)
    ensureRecoveryDirectory(path.dirname(target))
    await writeRecoveryJson(target, null, document, assertCurrent)
  }
  await writeRecoveryJson(path.join(stage, 'manifest.json'), null, mediaRootManifestDocument(owner, to), assertCurrent)
  const directory = moveDirectory(stage, transaction.transactionId)
  const digest = await writeList(directory, transaction.transactionId, files, assertCurrent)
  if (digest !== listDigest(await readList(directory, transaction.transactionId, assertCurrent))) unverifiable()
  await writeRecoveryJson(path.join(directory, 'move.json'), null, {
    version: 1, siteId: owner.siteId, userId: owner.userId, transactionId: transaction.transactionId,
    fromRootId: transaction.fromRootId, toRootId: transaction.toRootId, generation: to.generation,
    predecessorRootIds: to.predecessorRootIds, files: files.length, bytes: totalBytes, digest,
    rows: rowsDigest(rows.map(({ objectId, document }) => ({ objectId, content: JSON.stringify(document) }))),
    withoutFilesOf: lost.filter((id) => id !== to.rootId),
    startedAt, writtenAt: Date.now(),
    // Relative to each volume. Lets a new installation find the older folders again.
    locations: mediaRootTableDocument(owner, nextTable(context)).locations,
  }, assertCurrent)
  const verified: MoveTransaction = { ...transaction, phase: 'verified', digest }
  await updateTransaction(session, transaction, verified)
  return {
    transaction: verified, listing, missing, differing: returning.differing, changed: files.filter(isChanged).length,
    files: files.length, bytes: totalBytes,
  }
}

/** Puts the finished folder in place and then replaces the table, which is the only switch. */
async function switchRoot(context: MoveContext, listing: SourceListing): Promise<void> {
  const { session, transaction, raw, table, source, custom, options } = context
  const { transactionId, digest } = transaction
  const { live, stage, previous } = targetPaths(session, custom, transactionId)
  await session.locked(async () => {
    options.signal?.throwIfAborted()
    const saved = await readMediaRootTable(session, mediaRootTablePath(session))
    if (!saved?.raw.equals(raw) || !isDeepStrictEqual(await readTransaction(session), transaction)) unverifiable()
    await assertTarget(context)
    if (source === null) await assertLost(session, table)
    else if (!sameSnapshot(listing, await reading(session, () => listSource(source, session.assertCurrent)))) {
      refuse('搬家时有文件变了，已停止搬家。原来的文件夹照常可用。')
    }
    const next = nextTable(context)
    if (!isPlaced(live, transactionId)) {
      if (recoveryDirectoryExists(live)) publishRecoveryDirectory(live, previous, session.assertCurrent)
      publishRecoveryDirectory(stage, live, session.assertCurrent)
    }
    const manifest = parseMediaRootManifest(
      await readMediaRootDocument(path.join(live, 'manifest.json'), session.assertCurrent), session.owner)
    if (!isDeepStrictEqual(manifest, manifestOf(next)) || volumeId(objectIndex(live)) !== next.locations.get(next.activeRootId)?.volumeId
      || listDigest(await readList(moveDirectory(live, transactionId), transactionId, session.assertCurrent)) !== digest) unverifiable()
    await writeRecoveryJson(mediaRootTablePath(session), raw, mediaRootTableDocument(session.owner, next), () => {
      session.assertCurrent()
      if (!isPlaced(live, transactionId)) unverifiable()
    }, assertMediaRootBackup)
  }, source ?? undefined)
}

async function assertLost(session: RecoverySession, table: MediaRootTable): Promise<void> {
  const location = table.locations.get(table.activeRootId)
  requireEvidence(location)
  if ((await findMediaRootDirectories(session, location)).length) refuse('原来的素材文件夹还在，请点「重新检查」。')
}

function isPlaced(live: string, transactionId: string): boolean {
  return recoveryDirectoryExists(moveDirectory(live, transactionId))
}

/**
 * A folder that was missing is connected again. Its works are entered in the
 * catalogue in use, pointing at the folder they are in. No file is copied.
 */
export async function reconnectLostRoots(session: RecoverySession): Promise<void> {
  const saved = await readMediaRootTable(session, mediaRootTablePath(session))
  if (!saved || localPathPresentSync(transactionPath(session))) return
  const { table } = saved
  const active = table.locations.get(table.activeRootId)
  const [custom, ...copies] = active ? await findMediaRootDirectories(session, active) : []
  if (!custom || copies.length) return
  const account = path.join(custom, accountScope(session))
  for (const rootId of await readLostRoots(session, account, table.generation)) {
    const location = table.locations.get(rootId)
    const found = location ? await findMediaRootDirectories(session, location) : []
    if (found.length === 1) await session.locked(() => enterRows(session, path.join(found[0], accountScope(session)), account, manifestOf(table)), account)
  }
}

/** Caller holds the lock of the folder that is written to. */
async function enterRows(session: RecoverySession, older: string, account: string, to: MediaRootManifest): Promise<void> {
  const from = parseMediaRootManifest(await readMediaRootDocument(path.join(older, 'manifest.json'), session.assertCurrent), session.owner)
  if (!from || !to.predecessorRootIds.includes(from.rootId)) unverifiable()
  for (const objectId of (await listSource(older, session.assertCurrent)).rows) {
    const target = rowPath(account, objectId)
    if (localPathPresentSync(target)) continue
    const row = await nextRow(session, from, to, older, objectId)
    const origin = row.document.source?.rootId
    if (typeof origin === 'string' && !to.predecessorRootIds.includes(origin)) continue
    ensureRecoveryDirectory(path.dirname(target))
    await writeRecoveryJson(target, null, row.document, session.assertCurrent)
  }
}

/**
 * After a new installation the customer first went on with an older folder and
 * then points at the one it had been moved to. What was made in the older one
 * since then goes along: its rows, its files that the newer one never had, and
 * what its lists say. Only adds. Caller holds the locks of the older folder and of the inbox.
 */
export async function carryIntoNewerRoot(session: RecoverySession, older: string, newer: string, to: MediaRootManifest): Promise<void> {
  const [from, target] = [older, newer].map((custom) => path.join(custom, accountScope(session)))
  const release = tryRecoveryLock(path.join(target, '.canvas.lock'))
  if (!release) throw new RecoveryBusy()
  try { await carry(session, from, target, to) } finally { release() }
}

async function carry(session: RecoverySession, from: string, target: string, to: MediaRootManifest): Promise<void> {
  const since = fs.statSync(path.join(target, 'manifest.json')).mtimeMs
  const { files: current } = await listSource(target, session.assertCurrent)
  const present = new Set(current.map((file) => file.path))
  const later = (await listSource(from, session.assertCurrent)).files.filter((file) => fs.lstatSync(path.join(from, file.path)).mtimeMs > since)
  const lists = await combineLists({ kept: { directory: target, files: current }, other: { directory: from, files: later } }, session.assertCurrent)
  const add = async (file: { path: string; bytes: number }, source: string) => {
    const destination = path.join(target, file.path)
    const part = path.join(path.dirname(destination), randomUUID() + '.part')
    await copyVerified(source, file.path, part, file.bytes, session.assertCurrent)
    if (localPathPresentSync(destination)) unverifiable()
    fs.renameSync(part, destination)
  }
  for (const file of later) {
    if (present.has(file.path) || isBackupOfPresent(file.path, present) || lists.shared.has(file.path)) continue
    await add(file, path.join(from, file.path))
  }
  // Last, so that a list never names a work that is not there yet. Each one is replaced in one step.
  for (const { source, ...file } of lists.files) {
    if (typeof source === 'string') await add(file, source)
    else await writeVerified(source, path.join(target, file.path), session.assertCurrent)
  }
  await enterRows(session, from, target, to)
}

/** The table already points at the new folder. Only the credential and the journal are left. */
async function completeSwitched(session: RecoverySession, transaction: MoveTransaction, table: MediaRootTable, custom: string) {
  const { live } = targetPaths(session, custom, transaction.transactionId)
  const { owner, assertCurrent } = session
  await session.locked(async () => {
    const manifest = parseMediaRootManifest(await readMediaRootDocument(path.join(live, 'manifest.json'), assertCurrent), owner)
    const directory = moveDirectory(live, transaction.transactionId)
    if (transaction.phase !== 'verified' || !isDeepStrictEqual(manifest, manifestOf(table))
      || listDigest(await readList(directory, transaction.transactionId, assertCurrent)) !== transaction.digest) unverifiable()
    const credential = {
      version: 1, siteId: owner.siteId, userId: owner.userId, transactionId: transaction.transactionId,
      generation: table.generation, digest: transaction.digest,
    }
    const file = path.join(directory, 'commit.json')
    const saved = await readMediaRootDocument(file, assertCurrent)
    if (saved === null) await writeRecoveryJson(file, null, credential, assertCurrent)
    else if (!isDeepStrictEqual(saved, credential)) unverifiable()
    // Only now is it certain that a download into the lost folder can never be finished.
    // An ordinary move has settled all of them before it began.
    const { byId } = await readRecoveryIndex(session.inbox, owner, assertCurrent)
    await releaseLostAttempts(session, [...byId.values()].filter((record) => record.attempt?.rootId === transaction.fromRootId))
    await finishTransaction(session, transaction)
  }, live)
}

/**
 * The table already points at the new folder, whose disk is gone. Nothing could
 * be saved there yet, because the journal still blocks every delivery, so the
 * table before the switch is simply the right one again.
 */
async function switchBack(session: RecoverySession, raw: Buffer, transaction: MoveTransaction): Promise<void> {
  await session.locked(async () => {
    const before = await readMediaRootTable(session, tableBackupPath(session))
    if (before?.table.activeRootId !== transaction.fromRootId || before.table.generation !== transaction.expectedGeneration
      || !isDeepStrictEqual(await readTransaction(session), transaction)) unverifiable()
    await writeRecoveryJson(mediaRootTablePath(session), raw, mediaRootTableDocument(session.owner, before.table),
      session.assertCurrent, assertMediaRootBackup)
  })
}

function tableBackupPath(session: RecoverySession): string {
  return path.join(path.dirname(mediaRootTablePath(session)), '.roots.json.bak')
}

/**
 * Moves that were taken back while their target was not connected. Nothing in
 * the folder itself tells such a target from one that was used and then lost
 * its credential, so this is written down here. The classic version ignores it.
 */
function abandonedPath(session: RecoverySession): string {
  return path.join(path.dirname(mediaRootTablePath(session)), 'abandoned-moves.json')
}

export async function readAbandoned(session: RecoverySession): Promise<{ raw: Buffer | null; ids: string[] }> {
  const raw = await readRecoveryFile(abandonedPath(session), mediaRootJsonLimit)
  session.assertCurrent()
  if (!raw) return { raw, ids: [] }
  const value = parseStrictJson(raw, mediaRootJsonLimit)
  const { siteId, userId } = session.owner
  if (!isRealmRecord(value) || value.version !== 1 || value.siteId !== siteId || value.userId !== userId
    || !Array.isArray(value.moves) || !value.moves.every(isRecoveryUuid)) unverifiable()
  return { raw, ids: value.moves }
}

async function noteAbandoned(session: RecoverySession, transactionId: string): Promise<void> {
  const { raw, ids } = await readAbandoned(session)
  if (ids.includes(transactionId)) return
  await writeRecoveryJson(abandonedPath(session), raw, {
    version: 1, siteId: session.owner.siteId, userId: session.owner.userId, moves: [...ids, transactionId].slice(-500),
  }, session.assertCurrent, () => undefined)
}

/** Restores the target exactly and removes only what this move wrote. The source was never changed. */
async function undo(session: RecoverySession, transaction: MoveTransaction, custom: string | null): Promise<void> {
  await session.locked(async () => {
    const saved = await readMediaRootTable(session, mediaRootTablePath(session))
    if (saved?.table.activeRootId !== transaction.fromRootId
      || saved.table.generation !== transaction.expectedGeneration) unverifiable()
    if (custom) {
      const { live, stage, previous } = targetPaths(session, custom, transaction.transactionId)
      if (isPlaced(live, transaction.transactionId)) publishRecoveryDirectory(live, stage, session.assertCurrent)
      if (recoveryDirectoryExists(previous)) publishRecoveryDirectory(previous, live, session.assertCurrent)
      if (recoveryDirectoryExists(stage)) await removeStaged(stage, transaction.transactionId)
    } else await noteAbandoned(session, transaction.transactionId)
    // After switching back the backup is the newer table, and would block every later change.
    const backup = await readMediaRootTable(session, tableBackupPath(session))
    if (backup && backup.table.generation > saved.table.generation) fs.unlinkSync(tableBackupPath(session))
    await finishTransaction(session, transaction)
  })
}

function present(directory: string): boolean {
  try { return recoveryDirectoryExists(directory) } catch { return false }
}

function readable(error: unknown, { source, custom }: Pick<MoveContext, 'source' | 'custom'>): Error {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return new Error('新位置的空间不够，已停止搬家。原来的文件夹照常可用。')
  if (code === 'ABORT_ERR' || (error as Error | null)?.name === 'AbortError') return new Error('已取消搬家。原来的文件夹照常可用。')
  // Whatever a pulled disk made fail, the disk is the reason.
  if (source !== null && !present(source)) return new Error('原来的硬盘断开了，已停止搬家。请接好后点「重新检查」。')
  if (!present(custom)) return new Error('新位置的硬盘断开了，已停止搬家。原来的文件夹照常可用。')
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    return new Error('新位置写不进去，已停止搬家。可能有文件正被别的软件占用，请关掉正在使用素材文件夹的软件后再试。原来的文件夹照常可用。')
  }
  if (code) return new Error('新位置写不进去，已停止搬家。原来的文件夹照常可用。')
  return error instanceof Error ? error : new Error('搬家没有完成。原来的文件夹照常可用。')
}

async function run(context: MoveContext): Promise<MediaRootMoveResult> {
  const { session, custom } = context
  let { transaction } = context
  try {
    const staged = await buildStage(context)
    transaction = staged.transaction
    await switchRoot({ ...context, transaction }, staged.listing)
    const saved = await readMediaRootTable(session, mediaRootTablePath(session))
    if (saved?.table.activeRootId !== transaction.toRootId) unverifiable()
    await completeSwitched(session, transaction, saved.table, custom)
    const { files, bytes, missing, differing, changed } = staged
    return { files, bytes, missing, differing, changed, leftBehind: staged.listing.leftBehind }
  } catch (error) {
    // Give the old folder back at once. If the account has changed or the disk
    // is gone this fails too, and the journal waits for the next login.
    let unsettled = false
    const state = await interrupted(session).catch(() => {
      unsettled = true
      return null
    })
    if (state?.switched) throw new Error('已经换到新文件夹，还差最后一步。请重新打开软件，会自动完成。')
    if (state) await undo(session, state.transaction, custom).catch(() => { unsettled = true })
    if (unsettled) throw new MediaRootMoveUnsettled()
    throw readable(error, context)
  }
}

async function activeSource(session: RecoverySession, table: MediaRootTable): Promise<string> {
  const location = table.locations.get(table.activeRootId)
  requireEvidence(location)
  const found = await findMediaRootDirectories(session, location)
  if (found.length !== 1) refuse('原来的素材文件夹没有找到，请先找回它。')
  return path.join(found[0], accountScope(session))
}

const usedFolderMessage = '这个文件夹里有以前的作品，请换一个，或用「找回原文件夹」。'

/** An older folder of this account may be used again. An unknown account folder is never replaced. */
async function inspectTarget(session: RecoverySession, table: MediaRootTable, custom: string, rootId: string): Promise<void> {
  const { live } = targetPaths(session, custom, randomUUID())
  const realm = path.dirname(live)
  if (recoveryDirectoryExists(realm)) {
    const names = (await readDirectoryEntries(realm, 10_000, '素材文件夹')).map((entry) => entry.name)
    session.assertCurrent()
    if (!recoveryDirectoryExists(live) && names.some((name) => name.startsWith('.' + path.basename(live) + '.') && name.endsWith('.previous'))) {
      refuse('这个文件夹里有上次没搬完的内容，请换一个。')
    }
  }
  if (!recoveryDirectoryExists(live)) return
  const value = await readMediaRootDocument(path.join(live, 'manifest.json'), session.assertCurrent)
  if (value === null) {
    if (recoveryDirectoryExists(path.join(live, 'objects'))) refuse(usedFolderMessage)
    return
  }
  const manifest = parseMediaRootManifest(value, session.owner)
  if (!manifest || manifest.rootId !== rootId || !table.fallbackRootIds.includes(rootId)
    || manifest.generation >= table.generation) refuse(usedFolderMessage)
}

/**
 * A change of folder was cancelled while its target was not connected. What it
 * had already done there is taken back once the folder is seen again: only for a
 * move that is noted as given up, and only while it is still what that move wrote. Caller holds the inbox lock.
 */
async function restoreAbandoned(session: RecoverySession, table: MediaRootTable, custom: string): Promise<void> {
  if (localPathPresentSync(transactionPath(session))) unverifiable()
  const live = path.join(custom, accountScope(session))
  const realm = path.dirname(live)
  if (!recoveryDirectoryExists(realm)) return
  const prefix = '.' + path.basename(live) + '.'
  const left = (name: string, suffix: string) => name.startsWith(prefix) && name.endsWith(suffix)
    ? [name.slice(prefix.length, -suffix.length)].filter(isRecoveryUuid) : []
  const names = async () => {
    const found = (await readDirectoryEntries(realm, 10_000, '素材文件夹')).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    session.assertCurrent()
    return found
  }
  const moves = path.join(live, 'moves', 'v1')
  const abandoned = (await readAbandoned(session)).ids
  if (abandoned.length && recoveryDirectoryExists(moves)) {
    const manifest = parseMediaRootManifest(
      await readMediaRootDocument(path.join(live, 'manifest.json'), session.assertCurrent), session.owner)
    for (const entry of await readDirectoryEntries(moves, 1000, '搬家记录')) {
      if (!manifest || manifest.rootId === table.activeRootId || !entry.isDirectory() || !isRecoveryUuid(entry.name)) continue
      const move = await readMediaRootDocument(path.join(moves, entry.name, 'move.json'), session.assertCurrent)
      if (localPathPresentSync(path.join(moves, entry.name, 'commit.json')) || !isRealmRecord(move)
        || move.toRootId !== manifest.rootId || move.generation !== manifest.generation) continue
      // Only what the customer took back for certain, and only if nobody has put anything there since.
      if (!abandoned.includes(entry.name) || !await isUntouchedCopy(session, live, entry.name, move)) continue
      publishRecoveryDirectory(live, targetPaths(session, custom, entry.name).stage, session.assertCurrent)
      break
    }
  }
  const staged = (await names()).flatMap((name) => left(name, '.move'))
  if (!recoveryDirectoryExists(live)) {
    const aside = staged.map((id) => targetPaths(session, custom, id).previous).filter((directory) => recoveryDirectoryExists(directory))
    if (aside.length > 1) unverifiable()
    if (aside.length) publishRecoveryDirectory(aside[0], live, session.assertCurrent)
  }
  for (const id of staged) await removeStaged(targetPaths(session, custom, id).stage, id)
}

/** The table proves that the folder in use was switched to. A credential that a power cut took is written again. */
async function restoreCredential(session: RecoverySession, table: MediaRootTable): Promise<void> {
  const location = table.locations.get(table.activeRootId)
  const found = location ? await findMediaRootDirectories(session, location) : []
  if (found.length !== 1 || table.generation === 1) return
  const live = path.join(found[0], accountScope(session))
  const manifest = parseMediaRootManifest(
    await readMediaRootDocument(path.join(live, 'manifest.json'), session.assertCurrent), session.owner)
  const moves = path.join(live, 'moves', 'v1')
  if (!isDeepStrictEqual(manifest, manifestOf(table)) || !recoveryDirectoryExists(moves)) return
  for (const entry of await readDirectoryEntries(moves, 1000, '搬家记录')) {
    if (!entry.isDirectory() || !isRecoveryUuid(entry.name)) continue
    const directory = path.join(moves, entry.name)
    const move = await readMediaRootDocument(path.join(directory, 'move.json'), session.assertCurrent)
    if (localPathPresentSync(path.join(directory, 'commit.json')) || !isRealmRecord(move)
      || move.toRootId !== table.activeRootId || move.generation !== table.generation
      || listDigest(await readList(directory, entry.name, session.assertCurrent)) !== move.digest) continue
    await session.locked(() => writeRecoveryJson(path.join(directory, 'commit.json'), null, {
      version: 1, siteId: session.owner.siteId, userId: session.owner.userId, transactionId: entry.name,
      generation: table.generation, digest: move.digest,
    }, session.assertCurrent), live)
  }
}

/** Called at login. An older folder that cannot be put right only stays out of reach itself. */
export async function restoreAbandonedRoots(session: RecoverySession): Promise<void> {
  const saved = await readMediaRootTable(session, mediaRootTablePath(session))
  if (!saved || localPathPresentSync(transactionPath(session))) return
  await restoreCredential(session, saved.table).catch(() => session.assertCurrent())
  for (const rootId of saved.table.fallbackRootIds) {
    const location = saved.table.locations.get(rootId)
    const found = location ? await findMediaRootDirectories(session, location) : []
    if (found.length !== 1) continue
    await session.locked(() => restoreAbandoned(session, saved.table, found[0])).catch(() => session.assertCurrent())
  }
}

/** Copies this account's folder to a new place, checks every file, and only then uses the new one. */
export async function moveMediaRoot(
  session: RecoverySession, directory: string, assertQuiet: () => void, options: MediaRootMoveOptions = {},
): Promise<MediaRootMoveResult> {
  return withMoveLock(session, async () => {
    const { assertCurrent } = session
    if (await readTransaction(session)) refuse('上次换文件夹还没有完成，请先继续或取消那一次。')
    const root = await recoveryRoot(session)
    const saved = await readMediaRootTable(session, mediaRootTablePath(session))
    if (!saved || saved.table.activeRootId !== root.rootId) unverifiable()
    const { raw, table } = saved
    const known = new Map<string, string[]>()
    for (const location of table.locations.values()) known.set(location.rootId, await findMediaRootDirectories(session, location))
    const location = await locateMediaRoot(session.userData, directory, session.media)
    for (const [rootId, places] of known) {
      for (const place of places) {
        if (path.relative(place, directory) === '') {
          if (rootId === root.rootId) refuse('现在用的就是这个文件夹。')
        } else if (overlaps(place, directory)) refuse('新文件夹不能跟用过的素材文件夹互相包含，请换一个。')
      }
    }
    const source = root.directory
    const context = await session.locked(async () => {
      requireEvidence((await readRecoveryState(session)).state.phase === 'active')
      const index = await readRecoveryIndex(session.inbox, session.owner, assertCurrent)
      requireEvidence(!index.hasUncommittedRecords)
      const toRootId = await claimMediaRootFolder(directory, assertCurrent)
      const places = known.get(toRootId) ?? []
      if (places.some((place) => path.relative(place, directory) !== '')) refuse('这个文件夹是另一个素材文件夹的复制件，请换一个。')
      await restoreAbandoned(session, table, directory)
      await inspectTarget(session, table, directory, toRootId)
      const listing = await reading(session, () => listSource(source, assertCurrent))
      const space = await (options.readSpace ?? readDiskSpace)(directory)
      assertCurrent()
      if (space && space.availableBytes < listing.bytes + SPACE_MARGIN_BYTES) refuse('新位置的空间不够，请换一个或先清理。')
      await settleRecoveryAttempts(session, root, index.byId.values())
      if (!(await readMediaRootTable(session, mediaRootTablePath(session)))?.raw.equals(raw)) unverifiable()
      const transaction: MoveTransaction = {
        version: 1, transactionId: randomUUID(), siteId: session.owner.siteId, userId: session.owner.userId,
        fromRootId: root.rootId, toRootId, expectedGeneration: table.generation, phase: 'prepared', ...location, digest: null,
      }
      await startTransaction(session, transaction, assertQuiet)
      return { session, transaction, raw, table, source, custom: directory, options }
    }, source)
    return run(context)
  })
}

/**
 * The old disk will not come back, and the customer said so. Starts the next
 * generation in a new folder without the old files. The old folder stays in the
 * table, so its works open again if it is ever connected after all.
 */
export async function replaceLostMediaRoot(
  session: RecoverySession, directory: string, assertQuiet: () => void, options: MediaRootMoveOptions = {},
): Promise<void> {
  await withMoveLock(session, async () => {
    const { assertCurrent } = session
    if (await readTransaction(session)) refuse('上次换文件夹还没有完成，请先继续或取消那一次。')
    const saved = await readMediaRootTable(session, mediaRootTablePath(session))
    if (!saved) unverifiable()
    const { raw, table } = saved
    await assertLost(session, table)
    const location = await locateMediaRoot(session.userData, directory, session.media)
    for (const known of table.locations.values()) {
      for (const place of await findMediaRootDirectories(session, known)) {
        if (overlaps(place, directory)) refuse('新文件夹不能跟用过的素材文件夹互相包含，请换一个。')
      }
    }
    const context = await session.locked(async () => {
      requireEvidence((await readRecoveryState(session)).state.phase === 'active')
      const index = await readRecoveryIndex(session.inbox, session.owner, assertCurrent)
      requireEvidence(!index.hasUncommittedRecords)
      const toRootId = await claimMediaRootFolder(directory, assertCurrent)
      if (table.locations.has(toRootId)) refuse('这个文件夹是另一个素材文件夹的复制件，请换一个。')
      await restoreAbandoned(session, table, directory)
      await inspectTarget(session, table, directory, toRootId)
      const receipts = [...index.byId.values()]
      const transaction: MoveTransaction = {
        version: 1, transactionId: randomUUID(), siteId: session.owner.siteId, userId: session.owner.userId,
        fromRootId: table.activeRootId, toRootId, expectedGeneration: table.generation, phase: 'prepared', ...location, digest: null,
        sourceLost: true,
      }
      await startTransaction(session, transaction, assertQuiet)
      return { session, transaction, raw, table, source: null, receipts, custom: directory, options }
    })
    await run(context)
  })
}

async function startTransaction(session: RecoverySession, transaction: MoveTransaction, assertQuiet: () => void): Promise<void> {
  const file = transactionPath(session)
  const stale = path.join(path.dirname(file), '.transaction.json.bak')
  assertRecoveryPath(stale)
  if (localPathPresentSync(stale)) unverifiable()
  await writeRecoveryJson(file, null, transaction, () => {
    session.assertCurrent()
    assertQuiet()
  })
}

async function interrupted(session: RecoverySession) {
  const transaction = await readTransaction(session)
  if (!transaction) return null
  const saved = await readMediaRootTable(session, mediaRootTablePath(session))
  if (!saved) unverifiable()
  const { activeRootId, generation } = saved.table
  const switched = activeRootId === transaction.toRootId && generation === transaction.expectedGeneration + 1
  if (!switched && (activeRootId !== transaction.fromRootId || generation !== transaction.expectedGeneration)) unverifiable()
  const { toRootId: rootId, volumeId: volume, pathHint } = transaction
  const target: Location = { rootId, volumeId: volume, pathHint }
  const found = await findMediaRootDirectories(session, target)
  return { transaction, ...saved, switched, custom: found.length === 1 ? found[0] : null }
}

/**
 * Called at login. A move that already switched is finished on its own: no file
 * is copied. One that did not is only reported, because copying gigabytes or
 * giving up is the customer's decision. So is one whose new disk is gone.
 */
export async function settleInterruptedMove(session: RecoverySession): Promise<'none' | 'finished' | 'waiting'> {
  if (!localPathPresentSync(transactionPath(session))) return 'none'
  return withMoveLock(session, async () => {
    const state = await interrupted(session)
    if (!state) return 'none'
    if (!state.switched) return 'waiting'
    if (!state.custom) return 'waiting'
    await completeSwitched(session, state.transaction, state.table, state.custom)
    return 'finished'
  })
}

export async function continueMediaRootMove(
  session: RecoverySession, options: MediaRootMoveOptions = {},
): Promise<MediaRootMoveResult | null> {
  return withMoveLock(session, async () => {
    const state = await interrupted(session)
    if (!state) return null
    const { custom, table, raw } = state
    if (!custom) refuse('新的素材文件夹没有找到，请接好硬盘后重试，或取消这次搬家。')
    if (state.switched) {
      await completeSwitched(session, state.transaction, table, custom)
      return null
    }
    let { transaction } = state
    const source = transaction.sourceLost ? null : await activeSource(session, table)
    let receipts: RecoveryRecord[] | undefined
    const { live, stage, previous } = targetPaths(session, custom, transaction.transactionId)
    await session.locked(async () => {
      // Go back to one known state. Finished copies stay and are checked again.
      if (isPlaced(live, transaction.transactionId)) publishRecoveryDirectory(live, stage, session.assertCurrent)
      if (recoveryDirectoryExists(previous)) publishRecoveryDirectory(previous, live, session.assertCurrent)
      if (transaction.phase === 'verified') {
        const restarted: MoveTransaction = { ...transaction, phase: 'prepared', digest: null }
        await updateTransaction(session, transaction, restarted)
        transaction = restarted
      }
      if (source === null) {
        const index = await readRecoveryIndex(session.inbox, session.owner, session.assertCurrent)
        requireEvidence(!index.hasUncommittedRecords)
        receipts = [...index.byId.values()]
      }
    }, source ?? undefined)
    return run({ session, transaction, raw, table, source, receipts, custom, options })
  })
}

export async function cancelMediaRootMove(session: RecoverySession): Promise<void> {
  await withMoveLock(session, async () => {
    const state = await interrupted(session)
    if (!state) return
    if (state.switched && state.custom) refuse('已经换到新文件夹了，不用取消。')
    if (state.switched) await switchBack(session, state.raw, state.transaction)
    await undo(session, state.transaction, state.custom)
  })
}
