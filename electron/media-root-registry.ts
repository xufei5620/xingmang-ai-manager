import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isRealmRecord } from './realm-account'
import { requireEvidence, type RecoverySession } from './recovery-account'
import { readRecoveryFile, recoveryDirectoryExists, resumeAccountJson } from './recovery-files'
import { isRecoveryUuid, parseStrictJson, type RecoveryOwner } from './recovery-inbox-v1'
import {
  localVolumes, mapVolumes, overlaps, parseTable, uniqueIds, type Location,
} from './recovery-media-root'

/** The largest shared document either version accepts. */
export const mediaRootJsonLimit = 64 * 1024
export const mediaRootMarkerName = '.xingmang-media-root.json'

export interface MediaRootTable {
  activeRootId: string
  generation: number
  fallbackRootIds: string[]
  locations: Map<string, Location>
}

export interface MediaRootManifest {
  rootId: string
  generation: number
  predecessorRootIds: string[]
}

export async function readMediaRootDocument(file: string, assertCurrent: () => void): Promise<unknown> {
  const raw = await readRecoveryFile(file, mediaRootJsonLimit)
  assertCurrent()
  return raw === null ? null : parseStrictJson(raw, mediaRootJsonLimit)
}

export function mediaRootTableDocument(owner: RecoveryOwner, table: MediaRootTable) {
  return {
    version: 1, siteId: owner.siteId, userId: owner.userId, generation: table.generation,
    activeRootId: table.activeRootId, fallbackRootIds: table.fallbackRootIds,
    locations: [table.activeRootId, ...table.fallbackRootIds].map((rootId) => {
      const location = table.locations.get(rootId)
      requireEvidence(location)
      return { rootId, volumeId: location.volumeId, pathHint: location.pathHint }
    }),
  }
}

export function mediaRootManifestDocument(owner: RecoveryOwner, manifest: MediaRootManifest) {
  return {
    version: 1, siteId: owner.siteId, userId: owner.userId, rootId: manifest.rootId,
    generation: manifest.generation, predecessorRootIds: manifest.predecessorRootIds,
  }
}

/** Only while holding the inbox lock. Reads outside the lock never finish a write. */
export function resumeMediaRootTable(session: RecoverySession, file: string): void {
  resumeAccountJson(file, session.assertCurrent, raw => parseTable(parseStrictJson(raw, mediaRootJsonLimit), session.owner))
}

export async function readMediaRootTable(
  session: RecoverySession, file: string,
): Promise<{ raw: Buffer; table: MediaRootTable } | null> {
  const raw = await readRecoveryFile(file, mediaRootJsonLimit)
  session.assertCurrent()
  return raw && { raw, table: parseTable(parseStrictJson(raw, mediaRootJsonLimit), session.owner) }
}

export function parseMediaRootManifest(value: unknown, owner: RecoveryOwner): MediaRootManifest | null {
  if (!isRealmRecord(value) || !isRecoveryUuid(value.rootId) || !uniqueIds(value.predecessorRootIds, value.rootId)
    || typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation)
    || value.generation <= value.predecessorRootIds.length
    || (value.generation === 1) !== (value.predecessorRootIds.length === 0)) return null
  const manifest = { rootId: value.rootId, generation: value.generation, predecessorRootIds: value.predecessorRootIds }
  return isDeepStrictEqual(value, mediaRootManifestDocument(owner, manifest)) ? manifest : null
}

/** The identity a folder claims for itself. Null also covers a folder that is not there. */
export async function readMediaRootMarker(directory: string, assertCurrent: () => void): Promise<string | null> {
  if (!recoveryDirectoryExists(directory)) return null
  const value = await readMediaRootDocument(path.join(directory, mediaRootMarkerName), assertCurrent)
  if (!isRealmRecord(value) || !isRecoveryUuid(value.rootId)
    || !isDeepStrictEqual(value, { version: 1, rootId: value.rootId })) return null
  return value.rootId
}

/**
 * Every internal volume where this folder is present right now. The recorded
 * volume number is only a hint: Linux may number a disk differently after each
 * start, and a restored or cloned disk always gets a new one. The folder's own
 * marker decides. Two matches mean that one of them is a copy.
 */
export async function findMediaRootDirectories(session: RecoverySession, location: Location): Promise<string[]> {
  const volumes = await localVolumes(session.media, session.userData)
  session.assertCurrent()
  const found: string[] = []
  for (const mount of mapVolumes(volumes, session.userData).values()) {
    const directory = path.join(mount, location.pathHint)
    if (volumes.blocked.some((entry) => overlaps(entry, directory))) continue
    let marker: string | null
    try { marker = await readMediaRootMarker(directory, session.assertCurrent) }
    catch {
      session.assertCurrent()
      continue
    }
    if (marker === location.rootId) found.push(directory)
  }
  return found
}

/** Backups of the table and manifest are the version before, for the same account. */
export function assertMediaRootBackup(current: Buffer, backup: Buffer): void {
  const newer = parseStrictJson(current, mediaRootJsonLimit)
  const older = parseStrictJson(backup, mediaRootJsonLimit)
  requireEvidence(isRealmRecord(newer) && isRealmRecord(older) && newer.siteId === older.siteId
    && newer.userId === older.userId && typeof newer.generation === 'number' && typeof older.generation === 'number'
    && older.generation <= newer.generation)
}
