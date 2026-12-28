import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  isProblemCode, parseProblemCount, parseProblemReport, problemCountToken, validReportDay
} from '../crash-report'
import { isRecord } from '../input-guards'
import { assertRecoveryPath, ownershipProbeRoot, readRecoveryFile, syncRecoveryDirectory } from '../recovery-files'
import { isRecoveryUuid, parseStrictJson } from '../recovery-inbox-v1'
import { tryRecoveryLock } from '../recovery-lock'
import {
  ensureSafeDataDirectory, readSafeUtf8FileSync, removeSafeDataFileSync, writeAtomicSafeUtf8File
} from '../safe-local-data'
import { usageStatsDay } from '../usage-stats'
import type { ProblemCode, ProblemCount, ProblemReport } from './types'

export type DeliveryOutcome = 'sent' | 'unsent' | 'unknown'

interface StoreOptions {
  directory: string
  readBatch(): string | null
  now?(): Date
}

interface Slot<T> {
  body: T
  attempt: string | null
}

interface Row {
  day: string
  code: ProblemCode
  detail: Slot<ProblemReport> | null
  count: Slot<ProblemCount> | null
}

interface Queue {
  batch: string
  day: string
  rows: Row[]
}

const label = '问题报告'
const maxBytes = 128 * 1024
const maxRows = 100

function invalid(): never {
  throw new Error('问题报告记录无效。')
}

function parseSlot<T extends ProblemCount>(value: unknown, parse: (raw: unknown) => T | null): Slot<T> | null {
  if (value === null) return null
  if (!isRecord(value) || (value.attempt !== null && !isRecoveryUuid(value.attempt))) invalid()
  const body = parse(value.body)
  if (!body) invalid()
  return { body, attempt: value.attempt }
}

// A missing marker may mean that an event has already left the machine.
// Never turn malformed storage into a fresh queue or a retryable delivery.
function parseQueue(raw: Buffer): Queue {
  const value = parseStrictJson(raw, maxBytes)
  if (!isRecord(value) || !isRecoveryUuid(value.batch) || !validReportDay(value.day)
    || !Array.isArray(value.rows) || value.rows.length > maxRows) invalid()
  const seen = new Set<string>()
  const rows: Row[] = []
  for (const row of value.rows) {
    if (!isRecord(row) || !validReportDay(row.day) || row.day > value.day || !isProblemCode(row.code)) invalid()
    const key = row.day + row.code
    if (seen.has(key)) invalid()
    seen.add(key)
    const detail = parseSlot(row.detail, parseProblemReport)
    const count = parseSlot(row.count, parseProblemCount)
    for (const slot of [detail, count]) {
      if (slot && (slot.body.day !== row.day || slot.body.code !== row.code)) invalid()
    }
    if (detail && count && problemCountToken(detail.body) !== problemCountToken(count.body)) invalid()
    rows.push({ day: row.day, code: row.code, detail, count })
  }
  return { batch: value.batch, day: value.day, rows }
}

async function locked<T>(directory: string, run: (file: string, root: string) => Promise<T>): Promise<T> {
  const root = ownershipProbeRoot(directory)
  ensureSafeDataDirectory(root, label)
  const lock = join(root, '.problem-reports.lock')
  for (let attempt = 0; attempt < 50; attempt++) {
    const release = tryRecoveryLock(lock)
    if (release) {
      try {
        return await run(join(root, 'problem-reports.json'), root)
      } finally {
        release()
      }
    }
    await delay(20)
  }
  throw new Error('问题报告正在保存。')
}

// Crash reporting may be re-enabled without rotating the anonymous usage
// batch. Persist revocation separately so a locked queue cannot be replayed
// after a restart. Clear the marker last, with both removals under the lock.
function finishDiscard(file: string, root: string) {
  const marker = file + '.discard'
  if (readSafeUtf8FileSync(marker, label, 16) === null) return
  assertRecoveryPath(file)
  removeSafeDataFileSync(file, label)
  syncRecoveryDirectory(root)
  removeSafeDataFileSync(marker, label)
  syncRecoveryDirectory(root)
}

export function createProblemStore(options: StoreOptions) {
  async function update<T>(change: (queue: Queue) => T, receiptBatch?: string): Promise<T | null> {
    const batch = options.readBatch()
    if (!isRecoveryUuid(batch) || (receiptBatch && receiptBatch !== batch)) return null
    return locked(options.directory, async (file, root) => {
      if (options.readBatch() !== batch) return null
      finishDiscard(file, root)
      const raw = await readRecoveryFile(file, maxBytes)
      const previous = raw && parseQueue(raw)
      if (receiptBatch && previous?.batch !== receiptBatch) return null
      const now = options.now?.() ?? new Date()
      const today = usageStatsDay(now)
      const queue: Queue = previous?.batch === batch ? previous : { batch, day: today, rows: [] }
      // A clock rollback must not reopen a pruned day or lose a known receipt.
      if (!validReportDay(today) || (!receiptBatch && today < queue.day) || options.readBatch() !== batch) return null
      if (today > queue.day) queue.day = today
      const oldest = usageStatsDay(new Date(now.getTime() - 6 * 86_400_000))
      const keep = (row: Row) => row.day >= oldest && (row.day === queue.day || row.detail || row.count)
      if (!receiptBatch) queue.rows = queue.rows.filter(keep)
      const result = change(queue)
      if (receiptBatch) queue.rows = queue.rows.filter(keep)
      const before = raw?.toString('utf8') ?? null
      const content = JSON.stringify(queue)
      if (before !== content && (before !== null || queue.rows.length > 0)) {
        await writeAtomicSafeUtf8File(file, content, label, {
          beforeReplace() {
            if (options.readBatch() !== batch || ownershipProbeRoot(options.directory) !== root
              || readSafeUtf8FileSync(file + '.discard', label, 16) !== null
              || readSafeUtf8FileSync(file, label, maxBytes) !== before) invalid()
          }
        })
        syncRecoveryDirectory(root)
      }
      return options.readBatch() === batch ? result : null
    })
  }

  // Only the live owner of this exact attempt can release it. A process
  // exit or an ambiguous response leaves the durable marker in place.
  function receipt(batch: string, channel: 'count' | 'detail', attempt: string) {
    let settled = false
    return async (outcome: DeliveryOutcome): Promise<void> => {
      if (settled) return
      settled = true
      if (outcome !== 'sent' && outcome !== 'unsent') return
      await update(queue => {
        for (const row of queue.rows) {
          const slot = row[channel]
          if (slot?.attempt !== attempt) continue
          if (outcome === 'sent') row[channel] = null
          else slot.attempt = null
        }
      }, batch)
    }
  }

  return {
    async record(report: ProblemReport): Promise<boolean> {
      const detail = parseProblemReport(report)
      const count = parseProblemCount(detail)
      if (!detail || !count) return false
      const { day, code } = detail
      return await update(queue => {
        if (day !== queue.day || queue.rows.length >= maxRows
          || queue.rows.some(row => row.day === day && row.code === code)) return false
        queue.rows.push({ day, code, detail: { body: detail, attempt: null }, count: { body: count, attempt: null } })
        return true
      }) ?? false
    },

    reserveDetail() {
      return update(queue => {
        const slot = queue.rows.find(row => row.detail?.attempt === null)?.detail
        if (!slot) return null
        slot.attempt = randomUUID()
        return { report: slot.body, settle: receipt(queue.batch, 'detail', slot.attempt) }
      })
    },

    reserveCounts(pathName: string) {
      return update(queue => {
        const attempt = randomUUID()
        let path = pathName
        let separator = pathName.includes('?') ? '&p=' : '?p='
        for (const { count } of queue.rows) {
          if (count?.attempt !== null) continue
          const next = path + separator + problemCountToken(count.body)
          if (Buffer.byteLength(next) > 1500) continue
          count.attempt = attempt
          path = next
          separator = '_'
        }
        return path === pathName ? null : { pathName: path, settle: receipt(queue.batch, 'count', attempt) }
      })
    },

    async clear(): Promise<void> {
      const root = ownershipProbeRoot(options.directory)
      ensureSafeDataDirectory(root, label)
      await writeAtomicSafeUtf8File(join(root, 'problem-reports.json.discard'), '1', label)
      syncRecoveryDirectory(root)
      await locked(options.directory, async (file, lockedRoot) => finishDiscard(file, lockedRoot))
    }
  }
}
