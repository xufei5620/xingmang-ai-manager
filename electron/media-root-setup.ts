import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readDirectoryEntries, readDirectoryEntriesSync } from './bounded-directory'
import { isRealmRecord, realmForExplicitSite } from './realm-account'
import { readRecoveryState, requireEvidence, type RecoverySession } from './recovery-account'
import { recoveryRoot } from './recovery-delivery'
import {
  assertRecoveryPath, ensureRecoveryDirectory, recoveryDirectoryExists, resumeAccountJson, writeRecoveryJson,
} from './recovery-files'
import { isRecoveryUuid, parseStrictJson } from './recovery-inbox-v1'
import {
  contains, localVolumes, mapVolumes, objectIndex, overlaps, validHint, volumeId,
  type RecoveryRoot, type RecoveryRootOptions,
} from './recovery-media-root'
import { mediaRootJsonLimit, mediaRootManifestDocument, mediaRootMarkerName, readMediaRootDocument } from './media-root-registry'
import { readRecoveryIndex } from './recovery-record-index'
import { localPathPresentSync } from './safe-local-data'

// File managers leave these in a folder as soon as someone looks at it.
const FOLDER_NOISE = new Set(['.ds_store', 'desktop.ini', 'thumbs.db'])
const markerStage = /^\.\.xingmang-media-root\.json\.([a-f0-9-]{36})\.tmp$/

export interface MediaRootLocation {
  volumeId: string
  pathHint: string
}

function refuse(message: string): never {
  throw new Error(message)
}

function registryDirectory(session: Pick<RecoverySession, 'owner' | 'userData'>): string {
  return path.join(session.userData, 'media-roots', 'v1', accountScope(session))
}

export function accountScope(session: Pick<RecoverySession, 'owner'>): string {
  return path.join(realmForExplicitSite(session.owner.siteId), 'user-' + session.owner.userId)
}

export function mediaRootTablePath(session: Pick<RecoverySession, 'owner' | 'userData'>): string {
  return path.join(registryDirectory(session), 'roots.json')
}

/** A move under way, or one that stopped halfway. Until it is finished or cancelled no folder can be opened. */
export function isMediaRootMoving(session: Pick<RecoverySession, 'owner' | 'userData'>): boolean {
  try {
    return localPathPresentSync(path.join(registryDirectory(session), 'transaction.json'))
  } catch {
    return false
  }
}

/**
 * A folder may be fine by itself and still leave no room for what goes inside:
 * the lock and every work must stay openable, also by programs that only
 * accept 259 characters on Windows. A work takes up to 121 below the folder.
 */
export function mediaRootTooDeep(directory: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? directory.length > 135 : Buffer.byteLength(directory) > 700
}

function deepestExisting(directory: string): string {
  let current = directory
  while (!recoveryDirectoryExists(current)) current = path.dirname(current)
  return current
}

/**
 * Works out the volume and relative path that both versions will use to find
 * the folder again. Rejects everything the reader would reject, before a single
 * byte is written there.
 */
export async function locateMediaRoot(
  userData: string, directory: string, options: RecoveryRootOptions,
): Promise<MediaRootLocation> {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.resolve(directory) !== directory) {
    refuse('请选择本机上的文件夹。')
  }
  if (mediaRootTooDeep(directory, process.platform)) refuse('这个位置太深，请选短一点的。')
  const volumes = await localVolumes(options, userData)
  options.assertCurrent?.()
  const byId = mapVolumes(volumes, userData)
  const mount = volumes.mounts.find((entry) => contains(entry, directory))
  if (!mount || volumes.blocked.some((entry) => overlaps(entry, directory))) {
    refuse('请选择电脑内置硬盘上的文件夹，移动硬盘和网络位置不能用。')
  }
  const pathHint = path.relative(mount, directory).split(path.sep).join('/')
  if (!validHint(pathHint)) refuse('这个文件夹的名称不能用，请换一个。')
  assertRecoveryPath(directory)
  if ([userData, ...(options.excludedRoots ?? [])].some((entry) => !path.isAbsolute(entry) || overlaps(directory, entry))) {
    refuse('这个文件夹已有软件自己的数据，请换一个。')
  }
  const id = volumeId(deepestExisting(directory))
  if (byId.get(id) !== mount) refuse('请选择电脑内置硬盘上的文件夹，移动硬盘和网络位置不能用。')
  return { volumeId: id, pathHint }
}

/** Reads the folder's own identity, or gives an empty folder a new one. Never claims a folder with other files. */
export async function claimMediaRootFolder(directory: string, assertCurrent: () => void): Promise<string> {
  ensureRecoveryDirectory(directory)
  const file = path.join(directory, mediaRootMarkerName)
  const rootIdOf = (value: unknown): string => {
    if (!isRealmRecord(value) || !isDeepStrictEqual(value, { version: 1, rootId: value.rootId })
      || !isRecoveryUuid(value.rootId)) refuse('这个文件夹的标记无法核对，请换一个。')
    return value.rootId
  }
  // Only the initial claim can leave two names. No account folder exists yet.
  resumeAccountJson(file, assertCurrent, raw => {
    rootIdOf(parseStrictJson(raw, mediaRootJsonLimit))
    const names = readDirectoryEntriesSync(directory, 64, '素材文件夹')
      .filter(entry => !entry.isFile() || !FOLDER_NOISE.has(entry.name.toLowerCase()))
    requireEvidence(names.length === 2 && names.every(entry => entry.isFile()
      && (entry.name === mediaRootMarkerName || isRecoveryUuid(markerStage.exec(entry.name)?.[1]))))
  })
  const existing = await readMediaRootDocument(file, assertCurrent)
  if (existing !== null) return rootIdOf(existing)
  const entries = await readDirectoryEntries(directory, 64, '素材文件夹')
  assertCurrent()
  if (entries.some((entry) => !entry.isFile()
    || (!FOLDER_NOISE.has(entry.name.toLowerCase()) && !isRecoveryUuid(markerStage.exec(entry.name)?.[1])))) {
    refuse('这个文件夹里已有别的文件，请选一个空文件夹。')
  }
  const rootId = randomUUID()
  await writeRecoveryJson(file, null, { version: 1, rootId }, assertCurrent)
  return rootId
}

/**
 * Records the account's first media folder (generation 1). Runs only after
 * takeover, so an account never has a folder without an inbox. The table is
 * written last: an interruption before it leaves nothing in use, and choosing
 * the same folder again simply continues.
 */
export async function createFirstMediaRoot(session: RecoverySession, directory: string): Promise<RecoveryRoot> {
  const { owner, assertCurrent, media } = session
  const table = mediaRootTablePath(session)
  const accountDirectory = path.join(directory, accountScope(session))

  async function inspectBeforeWrite(): Promise<MediaRootLocation> {
    requireEvidence((await readRecoveryState(session)).state.phase === 'active')
    if (recoveryDirectoryExists(path.dirname(table))) {
      if ((await readMediaRootDocument(table, assertCurrent)) !== null) refuse('素材文件夹已经设置过了。')
      if (fs.lstatSync(path.join(path.dirname(table), 'transaction.json'), { throwIfNoEntry: false })) {
        refuse('上次换文件夹还没有完成，请先继续那一次。')
      }
    }
    // A lost table with work already delivered means there was a folder. An
    // empty replacement would hide everything in it.
    const index = await readRecoveryIndex(session.inbox, owner, assertCurrent)
    if (index.hasUncommittedRecords || [...index.byId.values()].some((record) =>
      record.attempt !== null || record.asset?.origin === 'media')) {
      refuse('以前用过的素材文件夹记录丢失了，请重新选中原来的文件夹。')
    }
    return locateMediaRoot(session.userData, directory, media)
  }

  const rootId = await session.locked(async () => {
    await inspectBeforeWrite()
    const id = await claimMediaRootFolder(directory, assertCurrent)
    ensureRecoveryDirectory(accountDirectory)
    return id
  })
  await session.locked(async () => {
    const location = await inspectBeforeWrite()
    requireEvidence(await claimMediaRootFolder(directory, assertCurrent) === rootId)
    const manifestFile = path.join(accountDirectory, 'manifest.json')
    const manifest = mediaRootManifestDocument(owner, { rootId, generation: 1, predecessorRootIds: [] })
    const objects = objectIndex(accountDirectory)
    resumeAccountJson(manifestFile, assertCurrent, raw => {
      requireEvidence(!recoveryDirectoryExists(objects) && isDeepStrictEqual(parseStrictJson(raw, mediaRootJsonLimit), manifest))
    })
    const saved = await readMediaRootDocument(manifestFile, assertCurrent)
    if (saved === null) {
      if (recoveryDirectoryExists(objects)) refuse('这个文件夹里有以前的作品，请用「找回原文件夹」。')
      await writeRecoveryJson(manifestFile, null, manifest, assertCurrent)
    } else if (!isDeepStrictEqual(saved, manifest)
      || (recoveryDirectoryExists(objects) && (await readDirectoryEntries(objects, 1, '素材清单')).length)) {
      refuse('这个文件夹里有以前的作品，请用「找回原文件夹」。')
    }
    ensureRecoveryDirectory(objects)
    ensureRecoveryDirectory(path.dirname(table))
    await writeRecoveryJson(table, null, {
      version: 1, ...owner, generation: 1, activeRootId: rootId, fallbackRootIds: [],
      locations: [{ rootId, ...location }],
    }, () => {
      assertCurrent()
      if (volumeId(objects) !== location.volumeId) refuse('素材文件夹所在的硬盘变了，请重试。')
    })
  }, accountDirectory)
  return recoveryRoot(session)
}
