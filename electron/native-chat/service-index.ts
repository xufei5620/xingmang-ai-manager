import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  assertSafeDataFile, ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeUtf8File, readSafeUtf8FileSync,
  removeSafeDataFileSync, renameWithTransientRetry, SafeDataReadLimitError, writeAtomicSafeUtf8File,
} from '../safe-local-data'
import type { UiAccountLease } from '../ui-bridge/core/common'
import {
  decodeNativeChatIndex, encodeNativeChatIndex, isDamagedNativeChatBackup, NativeChatIndexError, nativeChatIndexLimits,
} from './service-index-codec'
import { tidyNativeChatIndex } from './service-index-tidy'
import type { NativeChatIndex, NativeChatIndexStore } from './service-model'
import { createQuitAnswers } from './service-quit-answer'

export { NativeChatIndexError, nativeChatIndexLimits }

const label = '对话记录'
const queues = new Map<string, Promise<void>>()
type Owner = Pick<UiAccountLease, 'siteId' | 'userId'>

// Copies of the store in the main process must share the whole read/change/save
// transaction. Queuing just the writes would allow two stale drafts to win.
function enqueue<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const key = file.toLowerCase()
  const previous = queues.get(key) ?? Promise.resolve()
  const result = previous.then(operation)
  const tail = result.then(() => undefined, () => undefined)
  queues.set(key, tail)
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return result
}

async function storage<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof NativeChatIndexError) throw error
    // Native errors can quote a path or include a fragment of the record.
    throw new NativeChatIndexError(error instanceof SafeDataReadLimitError ? 'limit' : 'storage')
  }
}

function assertPrivatePath(file: string): void {
  // The app data root may have been relocated. No component *within* the
  // private tree may redirect to another account, even in same-user mode.
  if (findReparseComponent(file)) throw new NativeChatIndexError('storage')
}

async function readFile(file: string): Promise<string | null> {
  assertPrivatePath(file)
  const content = await readSafeUtf8File(file, label, nativeChatIndexLimits.bytes)
  // Windows may return ENOENT when an ancestor is a regular file.
  if (content === null && localPathPresentSync(file)) throw new NativeChatIndexError('storage')
  return content
}

function assertSnapshot(file: string, expected: string | null): void {
  assertPrivatePath(file)
  if (readSafeUtf8FileSync(file, label, nativeChatIndexLimits.bytes) !== expected
    || (expected === null && localPathPresentSync(file))) throw new NativeChatIndexError('changed')
}

async function restore(file: string, previous: string | null, replacement: string): Promise<void> {
  const beforeReplace = () => assertSnapshot(file, replacement)
  // Roll back our own write only. A later edit must survive even if verification failed.
  if (previous === null) {
    beforeReplace()
    removeSafeDataFileSync(file, label)
  } else {
    await writeAtomicSafeUtf8File(file, previous, label, { beforeReplace })
  }
  assertSnapshot(file, previous)
}

async function commit(file: string, owner: Owner, previous: string | null, next: string): Promise<void> {
  const backup = file + '.bak'
  const older = await readFile(backup)
  if (older !== null && previous === null) throw new NativeChatIndexError('changed')
  assertPrivatePath(file)
  ensureSafeDataDirectory(path.dirname(file), label)
  let restoreBackup = false
  let replaced = false
  try {
    if (previous !== null && older !== previous) {
      const damaged = older !== null && isDamagedNativeChatBackup(owner, older)
      if (damaged) {
        const kept = backup + '.unreadable-' + randomUUID()
        await renameWithTransientRetry(backup, kept, () => {
          assertSnapshot(file, previous)
          assertSnapshot(backup, older)
          assertSnapshot(kept, null)
        })
      }
      await writeAtomicSafeUtf8File(backup, previous, label, {
        beforeReplace() {
          assertSnapshot(file, previous)
          assertSnapshot(backup, damaged ? null : older)
        },
      })
      // A repaired backup is already the verified primary. Never roll it
      // back to damaged (and possibly non-UTF-8) bytes from the file kept aside.
      restoreBackup = !damaged
    }
    // Preferences and receipts share one atomic publication point. The
    // backup must hold the verified preimage before this rename can proceed.
    await writeAtomicSafeUtf8File(file, next, label, {
      beforeReplace() {
        assertSnapshot(backup, previous)
        assertSnapshot(file, previous)
      },
    })
    replaced = true
    assertSnapshot(file, next)
  } catch (error) {
    if (replaced) await restore(file, previous, next)
    if (restoreBackup && previous !== null) await restore(backup, older, previous)
    throw error
  }
}

async function load(file: string, owner: Owner): Promise<{ previous: string | null; draft: NativeChatIndex }> {
  const previous = await readFile(file)
  if (previous !== null) return { previous, draft: decodeNativeChatIndex(owner, previous) }
  // A backup alone is not proof of a new account. It can predate an accepted
  // send, so silently resuming from it would make a replay possible.
  if (localPathPresentSync(file + '.bak')) throw new NativeChatIndexError('invalid')
  return { previous, draft: { defaultProviderId: null, defaults: {}, conversations: [] } }
}

export function createNativeChatIndexStore(dataDirectory: string): NativeChatIndexStore {
  if (typeof dataDirectory !== 'string' || !path.isAbsolute(dataDirectory) || dataDirectory.includes('\0')
    || path.resolve(dataDirectory) === path.parse(path.resolve(dataDirectory)).root || dataDirectory.split(/[\\/]/).includes('..')
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(dataDirectory))) throw new NativeChatIndexError('invalid')
  const root = resolveRelocatedPath(dataDirectory)

  function locate(lease: UiAccountLease): { owner: Owner; file: string } {
    const { siteId, userId, sessionRevision } = lease ?? {}
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0
      || !Number.isSafeInteger(sessionRevision) || sessionRevision < 0) throw new NativeChatIndexError('invalid')
    return { owner: { siteId, userId }, file: path.join(root, 'native-chat', 'v1', siteId, 'user-' + userId, 'index.json') }
  }

  async function access<T>(lease: UiAccountLease, change: (draft: NativeChatIndex) => T, write: boolean): Promise<T> {
    const { owner, file } = locate(lease)
    return enqueue(file, async () => {
      const { previous, draft } = await storage(() => load(file, owner))
      // Let domain errors raised by the service retain their original identity.
      const result = await change(draft)
      if (write) {
        await storage(async () => {
          tidyNativeChatIndex(draft)
          const next = encodeNativeChatIndex(owner, draft)
          if (previous === next || (previous === null && draft.defaultProviderId === null
            && !draft.conversations.length && !Object.keys(draft.defaults).length)) return
          await commit(file, owner, previous, next)
        })
      }
      return result
    })
  }

  // Moving, never deleting: whatever is in there may still be of use to
  // somebody. A new list has new conversation numbers, so nothing that was
  // sent under an old one can be sent again by mistake.
  function reset(lease: UiAccountLease, beforeReset?: () => Promise<void>): Promise<boolean> {
    const { owner, file } = locate(lease)
    return enqueue(file, () => storage(async () => {
      try {
        await load(file, owner)
        return false
      } catch (error) {
        if (!(error instanceof NativeChatIndexError) || (error.code !== 'invalid' && error.code !== 'limit')) throw error
      }
      // A queued reader must never see an empty index before its old drafts are protected.
      await beforeReset?.()
      assertPrivatePath(file)
      const suffix = '.unreadable-' + Date.now()
      // The backup goes first. Stopping halfway then leaves a file that still
      // cannot be read, and not an older copy that might pass for the records.
      for (const name of [file + '.bak', file]) {
        if (assertSafeDataFile(name, label)) await renameWithTransientRetry(name, name + suffix)
      }
      return true
    }))
  }

  return {
    reset,
    quitAnswers: createQuitAnswers(lease => path.dirname(locate(lease).file)),
    read: lease => access(lease, draft => draft, false),
    update: (lease, change) => access(lease, change, true),
  }
}
