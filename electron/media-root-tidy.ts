import fs from 'node:fs'
import path from 'node:path'
import { readDirectoryEntries } from './bounded-directory'
import { readBoundedFileDigest } from './bounded-file'
import { requireEvidence, type RecoverySession } from './recovery-account'
import { assertRecoveryPath, recoveryDirectoryExists } from './recovery-files'
import { isRecoveryUuid } from './recovery-inbox-v1'
import { isMoveOpen, readAbandoned, withMoveLock } from './media-root-move'
import { findMediaRootDirectories, readMediaRootTable } from './media-root-registry'
import { accountScope, mediaRootTablePath } from './media-root-setup'
import { localPathPresentSync } from './safe-local-data'

const MAXIMUM_ENTRIES = 200_000
const MAXIMUM_DEPTH = 24
/** The only places where works are. Catalogues and records are small and stay. */
const WORK_DIRECTORIES = ['projects', 'drafts', 'assets', 'copies', 'recovered', 'requests', 'stash']

interface Duplicate {
  older: string
  current: string
  bytes: number
}

/** A plain file with one name, or null for everything that must not be touched. */
function plainFile(file: string): fs.BigIntStats | null {
  if (!localPathPresentSync(file)) return null
  assertRecoveryPath(file)
  const stats = fs.lstatSync(file, { bigint: true })
  return stats.isFile() && stats.nlink === 1n ? stats : null
}

/**
 * Going back to a folder that was used before sets its older contents aside
 * whole. Nearly all of it is in the folder again afterwards, and every further
 * change adds one more copy. Name and size only identify candidates. Both
 * measurement and cleanup must check their contents independently.
 */
async function listDuplicates(session: RecoverySession): Promise<{ files: Duplicate[]; folders: string[] }> {
  const files: Duplicate[] = []
  const folders: string[] = []
  const saved = await readMediaRootTable(session, mediaRootTablePath(session))
  // While a change is unfinished, what was set aside may still have to go back.
  if (!saved || isMoveOpen(session)) return { files, folders }
  const abandoned = (await readAbandoned(session)).ids
  let seen = 0
  async function walk(aside: string, live: string, relative: string, depth: number): Promise<void> {
    if (depth > MAXIMUM_DEPTH) return
    const folder = path.join(aside, relative)
    if (!recoveryDirectoryExists(folder)) return
    for (const entry of await readDirectoryEntries(folder, MAXIMUM_ENTRIES, '素材文件夹')) {
      session.assertCurrent()
      requireEvidence(++seen <= MAXIMUM_ENTRIES)
      const child = path.join(relative, entry.name)
      if (entry.isDirectory()) await walk(aside, live, child, depth + 1)
      else if (entry.isFile()) {
        const [older, current] = [plainFile(path.join(aside, child)), plainFile(path.join(live, child))]
        if (older && current && older.size === current.size) {
          files.push({ older: path.join(aside, child), current: path.join(live, child), bytes: Number(older.size) })
        }
      }
    }
    folders.push(folder)
  }
  for (const location of saved.table.locations.values()) {
    const found = await findMediaRootDirectories(session, location)
    if (found.length !== 1) continue
    const live = path.join(found[0], accountScope(session))
    // Without the folder itself the older contents are all there is.
    if (!recoveryDirectoryExists(live) || !localPathPresentSync(path.join(live, 'manifest.json'))) continue
    const prefix = '.' + path.basename(live) + '.'
    const beside = await readDirectoryEntries(path.dirname(live), 10_000, '素材文件夹')
    // A change that was cancelled while this disk was away is only taken back at the next login. Until then the
    // contents that were set aside are what goes back, and must stay whole.
    if (beside.some(({ name }) => name.startsWith(prefix) && name.endsWith('.move'))
      || abandoned.some((id) => localPathPresentSync(path.join(live, 'moves', 'v1', id)))) continue
    for (const entry of beside) {
      const id = entry.name.startsWith(prefix) && entry.name.endsWith('.previous') ? entry.name.slice(prefix.length, -'.previous'.length) : null
      if (!entry.isDirectory() || !isRecoveryUuid(id)) continue
      for (const name of WORK_DIRECTORIES) await walk(path.join(path.dirname(live), entry.name), live, name, 0)
    }
  }
  return { files, folders }
}

async function sameContents(session: RecoverySession, { older, current, bytes }: Duplicate): Promise<boolean> {
  const read = (file: string) => readBoundedFileDigest(file, Math.max(bytes, 1), '素材文件', 0, {
    originalPath: true, assertCurrent: session.assertCurrent,
  })
  const first = await read(older)
  const second = await read(current)
  return first.size === bytes && second.size === bytes && first.sha256 === second.sha256
}

/** 同名同大小的画布可能改过名字，不能让设置每次打开都把旧稿算成可清理的副本。 */
export async function measureOlderCopies(session: RecoverySession): Promise<number> {
  const { files } = await listDuplicates(session)
  let total = 0
  for (const file of files) {
    try {
      if (!await sameContents(session, file)) continue
    } catch {
      // 和清理结果里的 remaining 一致，暂时被占用、无法核对的仍要能重试。
      session.assertCurrent()
    }
    total += file.bytes
  }
  return total
}

/**
 * Only after the customer agreed. Removes a file from older contents only when
 * the same file with the same content is still in the folder beside it, so no
 * work is ever gone. Everything else that was set aside stays.
 */
export async function removeOlderCopies(session: RecoverySession) {
  return withMoveLock(session, async () => {
    const { files, folders } = await listDuplicates(session)
    let freedBytes = 0
    const remaining = { count: 0, bytes: 0 }
    for (const file of files) {
      const { older, current, bytes } = file
      try {
        if (!await sameContents(session, file)) continue
        // Nothing may have happened to the one that stays while both were being read.
        const [first, second] = [plainFile(older), plainFile(current)]
        if (!first || !second || Number(first.size) !== bytes || Number(second.size) !== bytes) continue
        await fs.promises.unlink(older)
        freedBytes += bytes
      } catch {
        session.assertCurrent()
        // 只报核对或删除出错的候选文件。内容不同而主动留下的不是清理失败。
        remaining.count++
        remaining.bytes += bytes
      }
    }
    // Inner folders come first in the list. One that still holds something stays.
    for (const folder of folders) await fs.promises.rmdir(folder).catch(() => undefined)
    return remaining.count ? { freedBytes, remaining } : { freedBytes }
  })
}
