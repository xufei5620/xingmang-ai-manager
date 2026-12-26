import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readDirectoryEntries } from './bounded-directory'
import {
  RecoveryBusy, registerRecoverySources, requireEvidence,
  type InspectLegacy, type RecoverySession, type RecoveryTakeoverPolicy,
} from './recovery-account'
import {
  assertRecoveryPath, ensureRecoveryDirectory, publishRecoveryDirectory, recoveryDirectoryExists, writeRecoveryJson,
} from './recovery-files'
import { isRecoveryUuid } from './recovery-inbox-v1'
import { tryRecoveryLock } from './recovery-lock'
import { readRecoveryIndex } from './recovery-record-index'
import { readRecoverySources } from './recovery-sources'

const STAGE_SUFFIX = '.takeover'
const MAXIMUM_ACCOUNT_ENTRIES = 4_096

export interface RecoveryTakeoverOptions extends RecoveryTakeoverPolicy {
  /**
   * True while a classic service still has work running for this account. An
   * order sent just before the switch could otherwise get its task number back
   * with nowhere left to write it.
   */
  hasClassicWork(): boolean
  /**
   * True while a paid generation or its fetch is running: hasActiveRequests()
   * of the generation desk. Whoever wires the desk has to pass it. Without it a
   * change of media folder could start while a task number is still on its way.
   */
  hasActiveGeneration(): boolean
}

// The old services keep writing until the switch. Compare the files themselves
// in the same tick as the rename, not a copy that was read earlier.
function pinSources(session: RecoverySession): () => void {
  const user = 'user-' + session.owner.userId
  const watched = [
    path.join(session.oldRoot, 'chat-video-tasks', user, 'video-tasks.json'),
    path.join(session.oldRoot, 'canvas-video-tasks', user, 'video-tasks.json'),
    path.join(session.oldRoot, 'ai-unsaved-images', user),
  ]
  const read = () => watched.map((file) => {
    const stats = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
    return stats ? [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':') : ''
  }).join('|')
  const before = read()
  return () => { if (read() !== before) throw new RecoveryBusy() }
}

// Called with the account's takeover lock held, so whoever left these behind
// is gone. They only ever hold receipts that never became visible.
async function discardStages(realm: string, account: string): Promise<void> {
  for (const entry of await readDirectoryEntries(realm, MAXIMUM_ACCOUNT_ENTRIES, '找回目录')) {
    const prefix = '.' + account + '.'
    if (!entry.name.startsWith(prefix) || !entry.name.endsWith(STAGE_SUFFIX)
      || !isRecoveryUuid(entry.name.slice(prefix.length, -STAGE_SUFFIX.length))) continue
    await discardStage(path.join(realm, entry.name))
  }
}

async function discardStage(stage: string): Promise<void> {
  assertRecoveryPath(stage)
  if (recoveryDirectoryExists(stage)) await fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 3 })
}

/**
 * Registers everything the classic version left unfinished, then switches the
 * account over with a single rename. Until that rename an interruption of any
 * kind (power loss, full disk, a changed account) leaves the classic version
 * in charge with every file as it was. Old tables and images are only read.
 * Returns false when the account was taken over before.
 */
export async function takeOverRecovery(
  session: RecoverySession, inspectLegacy: InspectLegacy, options: RecoveryTakeoverOptions,
): Promise<boolean> {
  if (!session.isClassic()) return false
  const { inbox, owner, assertCurrent } = session
  const realm = path.dirname(inbox)
  const account = path.basename(inbox)
  ensureRecoveryDirectory(realm)
  const unlock = tryRecoveryLock(path.join(realm, '.' + account + '.takeover.lock'))
  if (!unlock) throw new RecoveryBusy()
  try {
    if (!session.isClassic()) return false
    const assertQuiet = () => { if (options.hasClassicWork()) throw new RecoveryBusy() }
    assertQuiet()
    await discardStages(realm, account)
    assertCurrent()
    const assertSources = pinSources(session)
    const stage = path.join(realm, '.' + account + '.' + randomUUID() + STAGE_SUFFIX)
    let published = false
    try {
      ensureRecoveryDirectory(path.join(stage, 'records'))
      const staged = { ...session, inbox: stage }
      const sources = await readRecoverySources(session.oldRoot, Number(owner.userId), assertCurrent)
      const empty = await readRecoveryIndex(stage, owner, assertCurrent)
      await registerRecoverySources(staged, sources, empty, inspectLegacy, options)
      const index = await readRecoveryIndex(stage, owner, assertCurrent)
      requireEvidence(!index.hasUncommittedRecords)
      await writeRecoveryJson(path.join(stage, 'state.json'), null, {
        version: 1, ...owner, revision: 1, updatedAt: new Date().toISOString(), phase: 'active',
      }, assertCurrent)
      publishRecoveryDirectory(stage, inbox, () => {
        assertCurrent()
        assertQuiet()
        assertSources()
        requireEvidence(session.isClassic())
      })
      published = true
      return true
    } finally {
      if (!published) {
        try { await discardStage(stage) } catch { /* The next attempt removes it under the same lock. */ }
      }
    }
  } finally { unlock() }
}
