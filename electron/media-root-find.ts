import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readDirectoryEntries } from './bounded-directory'
import { countCanvasBoards } from './canvas-projects/canvas-board-store'
import { isRealmRecord } from './realm-account'
import { readRecoveryState, requireEvidence, type RecoverySession } from './recovery-account'
import { ensureRecoveryDirectory, recoveryDirectoryExists, writeRecoveryJson } from './recovery-files'
import { isRecoveryUuid } from './recovery-inbox-v1'
import { objectIndex, validHint, volumeId, type Location } from './recovery-media-root'
import { readRecoveryIndex, type RecoveryIndex } from './recovery-record-index'
import { settleRecoveryAttempts, recoveryRoot } from './recovery-delivery'
import { compareWorks, countMissingWorks, countRows } from './media-root-known-works'
import { carryIntoNewerRoot } from './media-root-move'
import { accountScope, locateMediaRoot, mediaRootTablePath } from './media-root-setup'
import {
  assertMediaRootBackup, findMediaRootDirectories, mediaRootTableDocument, parseMediaRootManifest,
  readMediaRootDocument, readMediaRootMarker, readMediaRootTable, type MediaRootManifest, type MediaRootTable,
} from './media-root-registry'
import { localPathPresentSync } from './safe-local-data'

export interface FoundMediaRoot {
  /** Same folder at a new place, or a table that has to be rebuilt from the folder itself. */
  kind: 'moved' | 'rebuild'
  works: number
  /** Canvases that would be listed. They are works of the customer too, but have no row. Null when they could not be counted. */
  boards: number | null
  /** Works the app knows about that are not in it: an older backup. The customer has to know before using it. */
  missing: number
}

export interface EarlierMediaRoots {
  /** Something of this account is there, even if it cannot be used as it is. A new folder must not be made on its own. */
  present: boolean
  /** The newest one that can be used straight away. */
  usable: { directory: string; works: number; boards: number | null } | null
}

function refuse(message: string): never {
  throw new Error(message)
}

function assertNoMove(session: RecoverySession): void {
  if (localPathPresentSync(path.join(path.dirname(mediaRootTablePath(session)), 'transaction.json'))) {
    refuse('上次换文件夹还没有完成，请先继续或取消那一次。')
  }
}

async function readManifest(session: RecoverySession, directory: string): Promise<MediaRootManifest | null> {
  const account = path.join(directory, accountScope(session))
  if (!recoveryDirectoryExists(account) || !recoveryDirectoryExists(objectIndex(account))) return null
  return parseMediaRootManifest(
    await readMediaRootDocument(path.join(account, 'manifest.json'), session.assertCurrent), session.owner)
}

/**
 * How many works a folder should have and does not. Receipts cover what was
 * taken over or fetched again, the record beside the table covers new works.
 */
async function missingWorks(
  session: RecoverySession, index: RecoveryIndex, directory: string, manifest: MediaRootManifest, active: boolean,
): Promise<number> {
  const rows = objectIndex(path.join(directory, accountScope(session)))
  const receipts = [...index.byId.values()].filter(({ phase, asset, deliveryId }) =>
    phase === 'delivered' && asset.origin === 'media' && (active || asset.rootId === manifest.rootId)
    && !localPathPresentSync(path.join(rows, deliveryId.slice(0, 2), deliveryId + '.json'))).length
  return Math.max(receipts, await countMissingWorks(session, directory, manifest.rootId, manifest.generation))
}

/**
 * An older copy of the folder in use is all that can be found. Tells the
 * customer how much it lacks; it is never taken on its own.
 */
export async function countWorksMissingFromCopy(session: RecoverySession): Promise<number> {
  const saved = await readMediaRootTable(session, mediaRootTablePath(session))
  const location = saved?.table.locations.get(saved.table.activeRootId)
  const found = location ? await findMediaRootDirectories(session, location) : []
  if (found.length !== 1) return 0
  const manifest = await readManifest(session, found[0])
  if (!manifest || manifest.rootId !== saved?.table.activeRootId || manifest.generation !== saved.table.generation) return 0
  const index = await readRecoveryIndex(session.inbox, session.owner, session.assertCurrent)
  return missingWorks(session, index, found[0], manifest, true)
}

/**
 * Brings the recorded volume numbers up to date after the system numbered its
 * disks differently. The path is the recorded one, the marker and manifest must
 * match, and there must be exactly one such folder. Generation and order never
 * change here. Older folders that are not connected keep their entry.
 */
export async function refreshMediaRootLocations(session: RecoverySession): Promise<boolean> {
  const file = mediaRootTablePath(session)
  if (!recoveryDirectoryExists(path.dirname(file))) return false
  assertNoMove(session)
  const saved = await readMediaRootTable(session, file)
  if (!saved) return false
  const { raw, table } = saved
  const index = await readRecoveryIndex(session.inbox, session.owner, session.assertCurrent)
  const locations = new Map(table.locations)
  for (const location of table.locations.values()) {
    const found = await findMediaRootDirectories(session, location)
    if (found.length !== 1) continue
    const manifest = await readManifest(session, found[0])
    const matches = manifest?.rootId === location.rootId && (location.rootId === table.activeRootId
      ? manifest.generation === table.generation && isDeepStrictEqual(manifest.predecessorRootIds, table.fallbackRootIds)
      : manifest.generation < table.generation)
    // A disk restored from an old image has the right marker and generation, but not what came later.
    if (matches && !await missingWorks(session, index, found[0], manifest, location.rootId === table.activeRootId)) {
      locations.set(location.rootId, { ...location, volumeId: volumeId(found[0]) })
    }
  }
  if (isDeepStrictEqual(locations, table.locations)) return false
  await session.locked(async () => {
    assertNoMove(session)
    await writeRecoveryJson(file, raw, mediaRootTableDocument(session.owner, { ...table, locations }), session.assertCurrent, assertMediaRootBackup)
  })
  return true
}

/** The older folders are named by the credential of the move that created this generation. */
async function predecessorLocations(session: RecoverySession, directory: string, manifest: MediaRootManifest): Promise<Location[]> {
  if (manifest.generation === 1) return []
  const moves = path.join(directory, accountScope(session), 'moves', 'v1')
  if (!recoveryDirectoryExists(moves)) refuse('这个文件夹的搬家记录不完整，不能直接使用。请联系客服。')
  const { owner, assertCurrent } = session
  for (const entry of await readDirectoryEntries(moves, 1000, '搬家记录')) {
    assertCurrent()
    if (!entry.isDirectory() || !isRecoveryUuid(entry.name)) continue
    const move = await readMediaRootDocument(path.join(moves, entry.name, 'move.json'), assertCurrent)
    const commit = await readMediaRootDocument(path.join(moves, entry.name, 'commit.json'), assertCurrent)
    if (!isRealmRecord(move) || !isRealmRecord(commit) || !Array.isArray(move.locations)
      || !isDeepStrictEqual(commit, {
        version: 1, siteId: owner.siteId, userId: owner.userId, transactionId: entry.name,
        generation: manifest.generation, digest: move.digest,
      })
      || move.siteId !== owner.siteId || move.userId !== owner.userId || move.transactionId !== entry.name
      || move.toRootId !== manifest.rootId || move.generation !== manifest.generation
      || !isDeepStrictEqual(move.predecessorRootIds, manifest.predecessorRootIds)) continue
    const locations = new Map<string, Location>()
    for (const item of move.locations as unknown[]) {
      if (!isRealmRecord(item) || !isRecoveryUuid(item.rootId) || !validHint(item.pathHint)
        || typeof item.volumeId !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(item.volumeId)) continue
      locations.set(item.rootId, { rootId: item.rootId, volumeId: item.volumeId, pathHint: item.pathHint })
    }
    if (manifest.predecessorRootIds.every((id) => locations.has(id))) {
      return manifest.predecessorRootIds.map((id) => locations.get(id)!)
    }
  }
  return refuse('这个文件夹的搬家记录不完整，不能直接使用。请联系客服。')
}

/**
 * Whether switching away from the folder in use would leave nothing behind. After
 * a new installation the app makes a folder on its own before the customer had
 * the chance to point at the old one.
 */
async function isUnused(session: RecoverySession, table: MediaRootTable): Promise<boolean> {
  const location = table.locations.get(table.activeRootId)
  if (table.generation !== 1 || !location) return false
  const found = await findMediaRootDirectories(session, location)
  if (found.length !== 1) return false
  const account = path.join(found[0], accountScope(session))
  const entries = await readDirectoryEntries(account, 64, '素材文件夹')
  const own = ['.canvas.lock', 'manifest.json', '.manifest.json.bak', 'objects', '.ds_store', 'desktop.ini', 'thumbs.db']
  if (entries.some((entry) => !own.includes(entry.name.toLowerCase())) || await countRows(session, found[0])) return false
  const index = await readRecoveryIndex(session.inbox, session.owner, session.assertCurrent)
  return !index.hasUncommittedRecords && [...index.byId.values()].every((record) =>
    record.attempt === null && record.asset?.origin !== 'media')
}

async function inspect(session: RecoverySession, directory: string) {
  assertNoMove(session)
  const location = await locateMediaRoot(session.userData, directory, session.media)
  const rootId = await readMediaRootMarker(directory, session.assertCurrent)
  const manifest = rootId === null ? null : await readManifest(session, directory)
  if (!rootId || manifest?.rootId !== rootId) refuse('这里没有这个账号的作品，请选原来的素材文件夹。')
  const file = mediaRootTablePath(session)
  const saved = recoveryDirectoryExists(path.dirname(file)) ? await readMediaRootTable(session, file) : null
  let table: MediaRootTable
  // This folder's own record says that it was moved here from the one in use.
  const newer = saved !== null && manifest.predecessorRootIds.includes(saved.table.activeRootId)
    && manifest.generation > saved.table.generation
  let older: string | null = null
  let missing = 0
  if (newer) {
    const location = saved.table.locations.get(saved.table.activeRootId)
    const present = location ? await findMediaRootDirectories(session, location) : []
    if (present.length === 1) older = present[0]
  }
  if (saved && (saved.table.activeRootId === rootId || !(newer || await isUnused(session, saved.table)))) {
    if (saved.table.activeRootId !== rootId || manifest.generation !== saved.table.generation
      || !isDeepStrictEqual(manifest.predecessorRootIds, saved.table.fallbackRootIds)) {
      refuse(saved.table.fallbackRootIds.includes(rootId) ? '这不是最近使用的素材文件夹，请选最近使用的那一个。'
        : '现在的素材文件夹里已经有作品了，不能直接换成这一个。')
    }
    const recorded = saved.table.locations.get(rootId)
    requireEvidence(recorded)
    const present = await findMediaRootDirectories(session, recorded)
    const index = await readRecoveryIndex(session.inbox, session.owner, session.assertCurrent)
    missing = await missingWorks(session, index, directory, manifest, true)
    // Two folders with one identity, for example after a backup was used: only one with works of its own may take
    // over. The other one may have got new works since, and the customer is told how many of them stay behind.
    for (const other of present.filter((entry) => path.relative(entry, directory) !== '')) {
      const { gained, lacking } = await compareWorks(session, directory, other)
      if (!gained) refuse('原来的素材文件夹还在，这一个是复制件。')
      missing = Math.max(missing, lacking)
    }
    table = { ...saved.table, locations: new Map(saved.table.locations).set(rootId, { rootId, ...location }) }
  } else {
    const predecessors = await predecessorLocations(session, directory, manifest)
    // A receipt that this folder does not know was delivered to a newer one.
    const index = await readRecoveryIndex(session.inbox, session.owner, session.assertCurrent)
    if (index.hasUncommittedRecords) requireEvidence(false)
    for (const record of index.byId.values()) {
      const known = [rootId, ...manifest.predecessorRootIds]
      const row = [directory, ...(older ? [older] : [])].some((custom) => localPathPresentSync(path.join(
        objectIndex(path.join(custom, accountScope(session))), record.deliveryId.slice(0, 2), record.deliveryId + '.json')))
      if ((record.attempt && !known.includes(record.attempt.rootId))
        || (record.asset?.origin === 'media' && (!known.includes(record.asset.rootId) || !row))) {
        refuse('这个文件夹里缺少后来的作品，请选最近使用的那一个。')
      }
    }
    table = {
      activeRootId: rootId, generation: manifest.generation, fallbackRootIds: manifest.predecessorRootIds,
      locations: new Map([{ rootId, ...location }, ...predecessors].map((entry) => [entry.rootId, entry])),
    }
  }
  return { table, raw: saved?.raw ?? null, file, rebuild: saved?.table.activeRootId !== rootId, older, missing }
}

/** Looks only where the app itself would have put a folder. Never writes. */
export async function findEarlierMediaRoots(session: RecoverySession, directories: readonly string[]): Promise<EarlierMediaRoots> {
  let present = false
  let usable: (NonNullable<EarlierMediaRoots['usable']> & { generation: number }) | null = null
  for (const directory of directories) {
    let manifest: MediaRootManifest | null
    try {
      // Without a catalogue nothing was ever saved: a set-up that was cut short.
      const account = path.join(directory, accountScope(session))
      if (!recoveryDirectoryExists(account) || !recoveryDirectoryExists(objectIndex(account))) continue
      manifest = await readManifest(session, directory)
      // A folder made by us, with nothing of the customer in it yet, is simply used again.
      if (manifest?.generation === 1 && !await countRows(session, directory) && await countBoards(session, directory) === 0) continue
    } catch {
      session.assertCurrent()
      present = true
      continue
    }
    present = true
    if (!manifest || (usable && usable.generation >= manifest.generation)) continue
    try {
      const { works, boards } = await inspectMediaRoot(session, directory)
      usable = { directory, works, boards, generation: manifest.generation }
    } catch { session.assertCurrent() }
  }
  return { present, usable: usable && { directory: usable.directory, works: usable.works, boards: usable.boards } }
}

/** A canvas that cannot be read must not keep the customer from getting the folder back. */
async function countBoards(session: RecoverySession, directory: string): Promise<number | null> {
  try {
    return await countCanvasBoards(path.join(directory, accountScope(session)))
  } catch {
    session.assertCurrent()
    return null
  }
}

/** What the customer is about to confirm. Writes nothing. */
export async function inspectMediaRoot(session: RecoverySession, directory: string): Promise<FoundMediaRoot> {
  const { rebuild, missing } = await inspect(session, directory)
  return { kind: rebuild ? 'rebuild' : 'moved', works: await countRows(session, directory), boards: await countBoards(session, directory), missing }
}

/** Runs after the customer confirmed the folder. The folder itself is only read, except to add what an older one got since. */
export async function adoptMediaRoot(session: RecoverySession, directory: string, acceptedMissing = 0): Promise<void> {
  const assertAccepted = (missing: number) => {
    if (missing > acceptedMissing) refuse('这个文件夹里缺少后来的作品，一共 ' + missing + ' 件，可能是以前的备份，请选最近使用的那一个。')
  }
  const { older, missing } = await inspect(session, directory)
  assertAccepted(missing)
  const write = async () => {
    requireEvidence((await readRecoveryState(session)).state.phase === 'active')
    if (older) {
      // Nothing may still be on its way to the folder that is left behind.
      const { byId } = await readRecoveryIndex(session.inbox, session.owner, session.assertCurrent)
      await settleRecoveryAttempts(session, await recoveryRoot(session), byId.values())
    }
    const { table, raw, file, older: still, missing: now } = await inspect(session, directory)
    requireEvidence(still === older)
    assertAccepted(now)
    if (older) {
      await carryIntoNewerRoot(session, older, directory, {
        rootId: table.activeRootId, generation: table.generation, predecessorRootIds: table.fallbackRootIds,
      })
    }
    ensureRecoveryDirectory(path.dirname(file))
    await writeRecoveryJson(file, raw, mediaRootTableDocument(session.owner, table), session.assertCurrent, assertMediaRootBackup)
  }
  await session.locked(write, older ? path.join(older, accountScope(session)) : undefined)
}
