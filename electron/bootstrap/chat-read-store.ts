import { createHash } from 'node:crypto'
import path from 'node:path'
import { isRecord } from '../input-guards'
import { validId } from '../native-chat/service-scope'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeUtf8File, readSafeUtf8FileSync,
  removeSafeDataFileSync, writeAtomicSafeUtf8File,
} from '../safe-local-data'
import type { UiAccountLease } from '../ui-bridge/core/common'

export interface ChatReadTimes {
  readonly readAt?: string
  readonly answeredAt?: string
  /** The local send receipt, never the tool's session ID or message text. */
  readonly turnId?: string
}

type Owner = Pick<UiAccountLease, 'siteId' | 'userId'>
const label = '对话已读记录'
const maximumBytes = 4 * 1024 * 1024
const maximumRows = 10_000
const queues = new Map<string, Promise<void>>()

function unavailable(): never {
  throw new Error('无法安全读取或保存对话已读记录，请检查后重试。')
}

// Preserve the caller's account error without forwarding paths or fragments of a damaged file.
class AccountChanged extends Error {
  constructor(readonly reason: unknown) { super() }
}

// The list reader and the reply listener can have separate store instances.
// A lock must cover the whole read/merge/verify cycle, including any rollback.
function enqueue<T>(file: string, work: () => Promise<T>): Promise<T> {
  const key = file.toLowerCase()
  const result = (queues.get(key) ?? Promise.resolve()).then(work).catch(error => {
    if (error instanceof AccountChanged) throw error.reason
    return unavailable()
  })
  const tail = result.then(() => undefined, () => undefined)
  queues.set(key, tail)
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return result
}

function timestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

function times(readAt: unknown, answeredAt: unknown, turnId?: unknown): ChatReadTimes {
  if ((readAt !== undefined && !timestamp(readAt)) || (answeredAt !== undefined && !timestamp(answeredAt))
    || (turnId !== undefined && (!validId(turnId) || answeredAt === undefined))
    || (readAt === undefined && answeredAt === undefined)) unavailable()
  return { ...(readAt && { readAt }), ...(answeredAt && { answeredAt }), ...(turnId && { turnId }) }
}

function latest(old: ChatReadTimes | undefined): string {
  const readAt = old?.readAt ?? ''
  const answeredAt = old?.answeredAt ?? ''
  return readAt > answeredAt ? readAt : answeredAt
}

// A private, canonical snapshot like the conversation index. The checksum detects
// corruption. It is never used to authenticate a caller or grant file access.
function encode(owner: Owner, records: ReadonlyMap<string, ChatReadTimes>): string {
  if (records.size > maximumRows) unavailable()
  // Keep old rows byte-for-byte, including when verifying a version one backup.
  const rows = Array.from(records, ([id, { readAt, answeredAt, turnId }]) =>
    [id, readAt ?? null, answeredAt ?? null, ...(turnId ? [turnId] : [])])
  const version = rows.some(row => row.length === 4) ? 2 : 1
  const payload = { version, siteId: owner.siteId, userId: owner.userId, rows }
  const checksum = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  const content = JSON.stringify({ ...payload, checksum }) + '\n'
  if (Buffer.byteLength(content) > maximumBytes) unavailable()
  return content
}

function decode(owner: Owner, content: string): Map<string, ChatReadTimes> {
  const value: unknown = JSON.parse(content)
  if (!isRecord(value) || !Array.isArray(value.rows) || value.rows.length > maximumRows) unavailable()
  const result = new Map<string, ChatReadTimes>()
  for (const row of value.rows) {
    if (!Array.isArray(row) || (row.length !== 3 && row.length !== 4) || !validId(row[0]) || result.has(row[0])) unavailable()
    result.set(row[0], times(row[1] ?? undefined, row[2] ?? undefined, row[3]))
  }
  // Rebuild using the expected owner and version. Unknown fields, duplicate keys
  // and copies taken from another account must not become a writable snapshot.
  if (encode(owner, result) !== content) unavailable()
  return result
}

async function readFile(file: string): Promise<string | null> {
  // The app data root may have moved. Nothing inside it may redirect to another account.
  if (findReparseComponent(file)) unavailable()
  const content = await readSafeUtf8File(file, label, maximumBytes)
  if (content === null && localPathPresentSync(file)) unavailable()
  return content
}

function assertSnapshot(file: string, expected: string | null): void {
  if (findReparseComponent(file) || readSafeUtf8FileSync(file, label, maximumBytes) !== expected
    || (expected === null && localPathPresentSync(file))) unavailable()
}

async function restore(file: string, original: string | null, replacement: string): Promise<void> {
  // Do not roll back over a later edit, even when the account just changed.
  const beforeReplace = () => assertSnapshot(file, replacement)
  if (original === null) {
    beforeReplace()
    removeSafeDataFileSync(file, label)
  } else {
    await writeAtomicSafeUtf8File(file, original, label, { beforeReplace })
  }
  assertSnapshot(file, original)
}

async function commit(file: string, owner: Owner, previous: string | null, next: string, check: () => void): Promise<void> {
  const backup = file + '.bak'
  const older = await readFile(backup)
  if (older !== null) {
    if (previous === null) unavailable()
    decode(owner, older)
  }
  check()
  if (findReparseComponent(file)) unavailable()
  ensureSafeDataDirectory(path.dirname(file), label)
  let backedUp = false
  let replaced = false
  try {
    if (previous !== null && older !== previous) {
      await writeAtomicSafeUtf8File(backup, previous, label, {
        beforeReplace() {
          check()
          assertSnapshot(file, previous)
          assertSnapshot(backup, older)
        },
      })
      backedUp = true
    }
    await writeAtomicSafeUtf8File(file, next, label, {
      beforeReplace() {
        check()
        assertSnapshot(backup, previous)
        assertSnapshot(file, previous)
      },
    })
    replaced = true
    assertSnapshot(file, next)
    check()
  } catch (error) {
    if (replaced) await restore(file, previous, next)
    if (backedUp && previous !== null) await restore(backup, older, previous)
    throw error
  }
}

export function createChatReadStore(userDataDirectory: string) {
  if (typeof userDataDirectory !== 'string' || !path.isAbsolute(userDataDirectory) || userDataDirectory.includes('\0')
    || path.resolve(userDataDirectory) === path.parse(path.resolve(userDataDirectory)).root || userDataDirectory.split(/[\\/]/).includes('..')
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(userDataDirectory))) unavailable()
  const root = resolveRelocatedPath(userDataDirectory)

  function locate(lease: UiAccountLease) {
    const { siteId, userId, sessionRevision } = lease ?? {}
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId < 1
      || !Number.isSafeInteger(sessionRevision) || sessionRevision < 0) unavailable()
    return { owner: { siteId, userId }, file: path.join(root, 'native-chat', 'v1', siteId, 'user-' + userId, 'read-times.json') }
  }

  async function load(file: string, owner: Owner) {
    const previous = await readFile(file)
    if (previous === null && localPathPresentSync(file + '.bak')) unavailable()
    return { previous, records: previous === null ? new Map<string, ChatReadTimes>() : decode(owner, previous) }
  }

  async function update(
    lease: UiAccountLease, conversationId: string, check: () => void,
    change: (old: ChatReadTimes | undefined) => ChatReadTimes | null,
  ): Promise<boolean> {
    const { file, owner } = locate(lease)
    if (!validId(conversationId)) unavailable()
    function assertCurrent(): void {
      try { check() } catch (error) { throw new AccountChanged(error) }
    }
    return enqueue(file, async () => {
      assertCurrent()
      const { previous, records } = await load(file, owner)
      assertCurrent()
      const old = records.get(conversationId)
      const next = change(old)
      if (next === null) return false
      if (next.readAt === old?.readAt && next.answeredAt === old?.answeredAt && next.turnId === old?.turnId) return true
      records.set(conversationId, next)
      await commit(file, owner, previous, encode(owner, records), assertCurrent)
      return true
    })
  }

  return {
    async read(lease: UiAccountLease): Promise<ReadonlyMap<string, ChatReadTimes>> {
      const { file, owner } = locate(lease)
      return enqueue(file, async () => (await load(file, owner)).records)
    },
    async acknowledge(
      lease: UiAccountLease, conversationId: string, answeredAt: string | null, readAt: string, check: () => void,
      matches?: (saved: ChatReadTimes | undefined) => boolean,
    ): Promise<boolean> {
      if ((answeredAt !== null && !timestamp(answeredAt)) || !timestamp(readAt)) unavailable()
      return update(lease, conversationId, check, old => {
        // Compare inside the transaction. A reply may have finished while the page was opening.
        if ((old?.answeredAt ?? null) !== answeredAt || (matches && !matches(old))) return null
        const last = latest(old)
        return { ...old, readAt: readAt > last ? readAt : last }
      })
    },
    async appendAnswer(lease: UiAccountLease, conversationId: string, now: string, check: () => void, turnId?: string): Promise<void> {
      if (!timestamp(now) || (turnId !== undefined && !validId(turnId))) unavailable()
      await update(lease, conversationId, check, old => {
        if (turnId && old?.turnId === turnId) return old
        // Keep distinct completions ordered across a clock adjustment or a same-ms read.
        const last = latest(old)
        const answeredAt = now > last ? now : new Date(Date.parse(last) + 1).toISOString()
        return times(old?.readAt, answeredAt, turnId)
      })
    },
  }
}
