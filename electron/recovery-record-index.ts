import fs from 'node:fs'
import path from 'node:path'
import { assertRecoveryPath, readRecoveryFile, recoveryDirectoryExists, resumeAccountJson, resumeFirstReceipt } from './recovery-files'
import { isRecoveryOwner, isRecoveryUuid, parseRecoveryRecord, type RecoveryOwner, type RecoveryRecord } from './recovery-inbox-v1'
import { openDirectory } from './open-directory'

const MAX_RECORD_BYTES = 64 * 1024
const BATCH_SIZE = 32

export interface RecoveryIndex {
  /** A missing receipt cannot authorize a new submission or delivery id. */
  hasUncommittedRecords: boolean
  byId: Map<string, RecoveryRecord>
  byTask: Map<string, RecoveryRecord>
  byRequest: Map<string, RecoveryRecord[]>
  byImage: Map<string, RecoveryRecord>
}

function incomplete(): never {
  throw new Error('找回记录不完整或存在冲突，请核对。')
}

export function recoveryRecordPath(inbox: string, deliveryId: string): string {
  if (!isRecoveryUuid(deliveryId)) incomplete()
  assertRecoveryPath(inbox)
  const file = path.join(inbox, 'records', deliveryId.slice(0, 2), deliveryId + '.json')
  assertRecoveryPath(file)
  return file
}

function inspectDirectory(dir: string, before?: fs.BigIntStats): fs.BigIntStats {
  if (!recoveryDirectoryExists(dir)) incomplete()
  const stats = fs.lstatSync(dir, { bigint: true })
  if (!stats.isDirectory() || (before && (stats.ino !== before.ino || stats.dev !== before.dev
    || stats.mtimeNs !== before.mtimeNs || stats.ctimeNs !== before.ctimeNs))) incomplete()
  return stats
}

// Stream entries instead of truncating a busy shard or buffering every name.
// Close even when the session changed while the directory was opening.
export async function scanRecoveryDirectory(
  dir: string,
  assertCurrent: () => void,
  visit: (entry: fs.Dirent) => Promise<void>,
): Promise<void> {
  assertCurrent()
  const before = inspectDirectory(dir)
  const handle = await openDirectory(dir)
  try {
    assertCurrent()
    inspectDirectory(dir, before)
    let count = 0
    while (true) {
      const entry = await handle.read()
      assertCurrent()
      if (!entry) break
      await visit(entry)
      assertCurrent()
      if (++count % BATCH_SIZE === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        assertCurrent()
        inspectDirectory(dir, before)
      }
    }
  } finally {
    await handle.close()
  }
  assertCurrent()
  inspectDirectory(dir, before)
}

function addRecord(index: RecoveryIndex, aliases: Set<string>, record: RecoveryRecord): void {
  const { deliveryId, taskId, requestId, imageSha256 } = record
  if (index.byId.has(deliveryId)) incomplete()
  index.byId.set(deliveryId, record)
  if (taskId !== null) {
    if (index.byTask.has(taskId)) incomplete()
    index.byTask.set(taskId, record)
  }
  if (imageSha256 !== null) {
    if (index.byImage.has(imageSha256)) incomplete()
    index.byImage.set(imageSha256, record)
  }
  if (requestId !== null) {
    // Request ids are not globally unique. Avoid a quadratic search through a
    // shared alias when many different projects use the same local request id.
    const key = JSON.stringify([record.source, record.projectId, requestId])
    if (aliases.has(key)) incomplete()
    aliases.add(key)
    const matches = index.byRequest.get(requestId) ?? []
    matches.push(record)
    index.byRequest.set(requestId, matches)
  }
}

type ConfirmFirstReceipt = (index: RecoveryIndex, record: RecoveryRecord) => Promise<boolean>

/** Caller holds the owner's .inbox.lock. Only a complete scan is usable. */
export async function readRecoveryIndex(
  inbox: string, owner: RecoveryOwner, assertCurrent: () => void, confirmFirst?: ConfirmFirstReceipt,
): Promise<RecoveryIndex> {
  return scanIndex(inbox, owner, assertCurrent, true, confirmFirst)
}

async function scanIndex(
  inbox: string, owner: RecoveryOwner, assertCurrent: () => void, mayResume: boolean, confirmFirst?: ConfirmFirstReceipt,
): Promise<RecoveryIndex> {
  assertCurrent()
  if (!isRecoveryOwner(owner)) incomplete()
  const pending = new Map<string, string>()
  const initial = new Map<string, string>()
  const index: RecoveryIndex = {
    hasUncommittedRecords: false, byId: new Map(), byTask: new Map(), byRequest: new Map(), byImage: new Map(),
  }
  const aliases = new Set<string>()
  try {
    assertRecoveryPath(inbox)
    const records = path.join(inbox, 'records')
    await scanRecoveryDirectory(records, assertCurrent, async (shard) => {
      if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) incomplete()
      const dir = path.join(records, shard.name)
      await scanRecoveryDirectory(dir, assertCurrent, async (entry) => {
        if (!entry.isFile()) incomplete()
        // installJson can leave .<target>.<uuid>.tmp before committing either
        // the primary or its backup. Only strip the wrapper once, and apply
        // the same shard, UUID and bounded single-link checks as for a receipt.
        const stage = /^\.(.+)\.([a-f0-9-]{36})\.tmp$/.exec(entry.name)
        if (stage && !isRecoveryUuid(stage[2])) incomplete()
        const name = /^([a-f0-9-]{36})\.json$|^\.([a-f0-9-]{36})\.json\.bak$/.exec(stage?.[1] ?? entry.name)
        const deliveryId = name?.[1] ?? name?.[2]
        if (!isRecoveryUuid(deliveryId) || !deliveryId.startsWith(shard.name)) incomplete()
        const file = path.join(dir, entry.name)
        // Never change a directory while enumerating it. Only the locked source
        // reconciliation has independent evidence for a first receipt.
        if (mayResume && (name?.[2] || confirmFirst) && fs.lstatSync(file).nlink === 2) {
          const recordsToCheck = name?.[2] ? pending : initial
          recordsToCheck.set(path.join(dir, deliveryId + '.json'), deliveryId)
          return
        }
        const raw = await readRecoveryFile(file, MAX_RECORD_BYTES)
        assertCurrent()
        if (!raw) incomplete()
        if (stage) {
          // Never parse, promote or delete staged bytes, even when complete.
          // Directory order is arbitrary. The ordinary scan validates the
          // primary if present, and a missing one blocks negative lookups.
          if (!index.hasUncommittedRecords && !index.byId.has(deliveryId)) {
            const primary = await readRecoveryFile(path.join(dir, deliveryId + '.json'), MAX_RECORD_BYTES)
            assertCurrent()
            if (!primary) index.hasUncommittedRecords = true
          }
          return
        }
        const record = parseRecoveryRecord(raw, owner, deliveryId)
        if (name?.[2]) {
          // A backup can be enumerated first. Never count it as a receipt or
          // restore from it. A crash before replacement can leave equal bytes.
          const primary = await readRecoveryFile(path.join(dir, deliveryId + '.json'), MAX_RECORD_BYTES)
          assertCurrent()
          if (!primary || (!primary.equals(raw) && parseRecoveryRecord(primary, owner, deliveryId).revision !== record.revision + 1)) incomplete()
          return
        }
        addRecord(index, aliases, record)
      })
      assertCurrent()
    })
    if (initial.size || pending.size) {
      // A writer stops at its first unfinished publication.
      if (initial.size > 1 || (initial.size && (pending.size || index.hasUncommittedRecords))) incomplete()
      for (const [primary, id] of initial) {
        if (!confirmFirst) incomplete()
        await resumeFirstReceipt(primary, owner, id, assertCurrent, record => confirmFirst(index, record))
      }
      for (const [primary, id] of pending) {
        resumeAccountJson(primary, assertCurrent, raw => parseRecoveryRecord(raw, owner, id), true)
      }
      return await scanIndex(inbox, owner, assertCurrent, false)
    }
  } catch {
    // Native directory errors may include a private path. Preserve expiry.
    assertCurrent()
    incomplete()
  }
  assertCurrent()
  return index
}
