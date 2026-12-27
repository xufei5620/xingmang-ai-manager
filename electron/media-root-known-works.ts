import path from 'node:path'
import { readDirectoryEntries } from './bounded-directory'
import { isRealmRecord } from './realm-account'
import type { RecoverySession } from './recovery-account'
import { readRecoveryFile, recoveryDirectoryExists, writeRecoveryJson } from './recovery-files'
import { isRecoveryUuid, parseStrictJson } from './recovery-inbox-v1'
import { objectIndex } from './recovery-media-root'
import { accountScope, mediaRootTablePath } from './media-root-setup'
import { localPathPresentSync } from './safe-local-data'

/**
 * What the folder in use is known to have held, kept apart from the folder
 * itself. A backup of it carries the same marker and generation, so only this
 * tells that it lacks later works. Evidence, never a requirement: without the
 * file everything works as before. The classic version does not read it.
 */
interface KnownRoot {
  rootId: string
  generation: number
  works: number
  /** The last few saved works, newest last. */
  latest: string[]
}

type KnownWorksSession = Pick<RecoverySession, 'owner' | 'userData' | 'assertCurrent'>

const FILE_LIMIT = 64 * 1024
const LATEST_WORKS = 12
const MAXIMUM_ROOTS = 32

function knownWorksPath(session: KnownWorksSession): string {
  return path.join(path.dirname(mediaRootTablePath(session)), 'known-works.json')
}

function parseRoots(value: unknown, { siteId, userId }: RecoverySession['owner']): KnownRoot[] | null {
  if (!isRealmRecord(value) || value.version !== 1 || value.siteId !== siteId || value.userId !== userId
    || !Array.isArray(value.roots)) return null
  const roots: KnownRoot[] = []
  for (const root of value.roots as unknown[]) {
    if (!isRealmRecord(root) || !isRecoveryUuid(root.rootId) || typeof root.generation !== 'number'
      || typeof root.works !== 'number' || !Number.isSafeInteger(root.works) || root.works < 0
      || !Array.isArray(root.latest) || !root.latest.every(isRecoveryUuid)) return null
    roots.push({ rootId: root.rootId, generation: root.generation, works: root.works, latest: root.latest })
  }
  return roots
}

async function read(session: KnownWorksSession): Promise<{ raw: Buffer | null; roots: KnownRoot[] }> {
  const file = knownWorksPath(session)
  if (!recoveryDirectoryExists(path.dirname(file))) return { raw: null, roots: [] }
  const raw = await readRecoveryFile(file, FILE_LIMIT)
  session.assertCurrent()
  return { raw, roots: raw ? parseRoots(parseStrictJson(raw, FILE_LIMIT), session.owner) ?? [] : [] }
}

async function update(session: KnownWorksSession, rootId: string, generation: number, change: (known: KnownRoot) => KnownRoot): Promise<void> {
  const { raw, roots } = await read(session)
  const saved = roots.find((root) => root.rootId === rootId && root.generation === generation)
  const next = change(saved ?? { rootId, generation, works: 0, latest: [] })
  if (saved && saved.works === next.works && saved.latest === next.latest) return
  await writeRecoveryJson(knownWorksPath(session), raw, {
    version: 1, siteId: session.owner.siteId, userId: session.owner.userId,
    roots: [...roots.filter((root) => root.rootId !== rootId), next].slice(-MAXIMUM_ROOTS),
  }, session.assertCurrent, () => undefined)
}

async function listRows(session: RecoverySession, directory: string): Promise<string[]> {
  const index = objectIndex(path.join(directory, accountScope(session)))
  const ids: string[] = []
  for (const shard of await readDirectoryEntries(index, 256 + 8, '素材清单')) {
    if (!shard.isDirectory()) continue
    const rows = await readDirectoryEntries(path.join(index, shard.name), 200_000, '素材清单')
    session.assertCurrent()
    ids.push(...rows.filter((row) => /^[a-f0-9-]{36}\.json$/.test(row.name)).map((row) => row.name))
  }
  return ids
}

export async function countRows(session: RecoverySession, directory: string): Promise<number> {
  return (await listRows(session, directory)).length
}

/** How many works only one of two folders with the same identity has. */
export async function compareWorks(session: RecoverySession, directory: string, other: string): Promise<{ gained: number; lacking: number }> {
  const [mine, theirs] = [new Set(await listRows(session, directory)), new Set(await listRows(session, other))]
  return {
    gained: [...mine].filter((id) => !theirs.has(id)).length,
    lacking: [...theirs].filter((id) => !mine.has(id)).length,
  }
}

/** Called at login with the folder that was opened. The number never goes down, rows are only marked as deleted. */
export async function recordKnownWorks(session: RecoverySession, directory: string, rootId: string, generation: number): Promise<void> {
  const works = await countRows(session, directory)
  await update(session, rootId, generation, (known) => ({ ...known, works: Math.max(known.works, works) }))
}

/** A new row was written. Must never make a saved result fail. */
export async function noteKnownWork(session: KnownWorksSession, root: { rootId: string; generation: number }, objectId: string): Promise<void> {
  try {
    await update(session, root.rootId, root.generation, (known) => known.latest.includes(objectId) ? known
      : { ...known, works: known.works + 1, latest: [...known.latest, objectId].slice(-LATEST_WORKS) })
  } catch { session.assertCurrent() }
}

/** How many works this folder should have and does not. */
export async function countMissingWorks(session: RecoverySession, directory: string, rootId: string, generation: number): Promise<number> {
  const { roots } = await read(session).catch(() => {
    session.assertCurrent()
    return { roots: [] as KnownRoot[] }
  })
  const known = roots.find((root) => root.rootId === rootId && root.generation === generation)
  if (!known) return 0
  const rows = objectIndex(path.join(directory, accountScope(session)))
  const absent = known.latest.filter((id) => !localPathPresentSync(path.join(rows, id.slice(0, 2), id + '.json'))).length
  return Math.max(absent, known.works - await countRows(session, directory))
}
