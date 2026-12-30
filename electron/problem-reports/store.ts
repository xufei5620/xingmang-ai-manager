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
  appendSafeUtf8FileSync, ensureSafeDataDirectory, readSafeUtf8FileSync, removeSafeDataFileSync, writeAtomicSafeUtf8File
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
const exitCode = 'P12-app-crash'

function validBatch(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parts = value.split(':')
  return parts.length <= 2 && parts.every(isRecoveryUuid)
}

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
  if (!isRecord(value) || !validBatch(value.batch) || !validReportDay(value.day)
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

async function lockedOnce<T>(directory: string, run: (file: string, root: string) => Promise<T>): Promise<T> {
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

// An attempt can already have reached the server, even before we persist
// the acknowledgement. Only two untouched slots prove neither path sent.
// On opt-out retain the day and code alone, never a dispatchable body.
function receiptsOnly(queue: Queue): Row[] {
  return queue.rows
    .filter(row => (row.day === queue.day || row.code === exitCode)
      && !(row.detail?.attempt === null && row.count?.attempt === null))
    .map(({ day, code }) => ({ day, code, detail: null, count: null }))
}

function clearBaseline(root: string) {
  const file = join(root, 'problem-baseline.json')
  assertRecoveryPath(file)
  removeSafeDataFileSync(file, '问题自查基线')
}

// The marker covers both files. A failed cleanup must be finished under
// the same lock on the next launch, before either channel can reserve.
async function finishDiscard(file: string, root: string) {
  const marker = file + '.discard'
  if (readSafeUtf8FileSync(marker, label, 16) === null) return
  const raw = await readRecoveryFile(file, maxBytes)
  let queue: Queue | null = null
  if (raw) {
    try {
      queue = parseQueue(raw)
    } catch {
      // A damaged queue cannot supply receipts. Opt-out still removes it.
    }
  }
  const rows = queue && receiptsOnly(queue)
  if (queue && rows?.length) {
    await writeAtomicSafeUtf8File(file, JSON.stringify({ ...queue, rows }), label, {
      beforeReplace() {
        if (readSafeUtf8FileSync(file, label, maxBytes) !== raw?.toString('utf8')) invalid()
      }
    })
  } else {
    assertRecoveryPath(file)
    removeSafeDataFileSync(file, label)
  }
  clearBaseline(root)
  syncRecoveryDirectory(root)
  removeSafeDataFileSync(marker, label)
  syncRecoveryDirectory(root)
}

export function createProblemStore(options: StoreOptions) {
  let last: Promise<unknown> = Promise.resolve()

  // The one second in lockedOnce is meant for another process. Our own calls take turns
  // first: on a slow disk they would otherwise use it up waiting for each
  // other, and the report that gave up is lost.
  function locked<T>(directory: string, run: (file: string, root: string) => Promise<T>): Promise<T> {
    const turn = last.then(() => lockedOnce(directory, run))
    last = turn.catch(() => undefined)
    return turn
  }

  async function update<T>(change: (queue: Queue, oldest: string) => T, receiptBatch?: string): Promise<T | null> {
    const batch = options.readBatch()
    if (!validBatch(batch) || (receiptBatch && receiptBatch !== batch)) return null
    return locked(options.directory, async (file, root) => {
      if (options.readBatch() !== batch) return null
      await finishDiscard(file, root)
      const raw = await readRecoveryFile(file, maxBytes)
      const previous = raw && parseQueue(raw)
      if (receiptBatch && previous?.batch !== receiptBatch) return null
      const now = options.now?.() ?? new Date()
      const today = usageStatsDay(now)
      const queue: Queue = previous ?? { batch, day: today, rows: [] }
      // The preferences may have been committed just before shutdown,
      // before the opt-out listener could even write its discard marker.
      if (!previous || queue.batch !== batch) {
        clearBaseline(root)
        queue.batch = batch
        queue.rows = receiptsOnly(queue)
      }
      // A clock rollback must not reopen a pruned day or lose a known receipt.
      if (!validReportDay(today) || (!receiptBatch && today < queue.day) || options.readBatch() !== batch) return null
      if (today > queue.day) queue.day = today
      const oldest = usageStatsDay(new Date(now.getTime() - 6 * 86_400_000))
      const keep = (row: Row) => row.day >= oldest && (row.day === queue.day || row.code === exitCode || row.detail || row.count)
      if (!receiptBatch) queue.rows = queue.rows.filter(keep)
      const result = change(queue, oldest)
      if (receiptBatch) queue.rows = queue.rows.filter(keep)
      const before = raw?.toString('utf8') ?? null
      const content = JSON.stringify(queue)
      // Even an empty queue binds the baseline to both switches. Otherwise
      // a session without a single failure leaves no way to detect opt-out.
      if (before !== content) {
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
      return await update((queue, oldest) => {
        // Only the startup exit log can supply earlier occurrence days.
        if (day > queue.day || day < oldest || (day !== queue.day && code !== exitCode) || queue.rows.length >= maxRows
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
      const marker = join(root, 'problem-reports.json.discard')
      try {
        await writeAtomicSafeUtf8File(marker, '1', label)
      } catch {
        // The presence of the marker alone revokes the queue, even when
        // the filesystem cannot stage or rename a temporary file.
        if (readSafeUtf8FileSync(marker, label, 16) === null) appendSafeUtf8FileSync(marker, '1', label, { durable: true })
      }
      syncRecoveryDirectory(root)
      await locked(options.directory, finishDiscard)
    }
  }
}
