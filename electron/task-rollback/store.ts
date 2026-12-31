import fs from 'node:fs'
import { isUtf8 } from 'node:buffer'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { copyBoundedFileExclusive, readBoundedFileDigest } from '../bounded-file'
import { readDirectoryEntries } from '../bounded-directory'
import {
  assertNoReparseComponents, ensureSafeDataDirectory, readSafeFileBytes, removeSafeDataFile,
  withTransientFileRetry, writeAtomicSafeUtf8File,
} from '../safe-local-data'
import {
  TASK_ROLLBACK_LIMITS,
  type TaskFileChangeSource,
  type TaskFileOperation,
  type TaskInterruptionProgress,
  type TaskNonRollbackableExternalItem,
  type TaskReviewRecord,
  type TaskRollbackFailedFile,
  type TaskRollbackScope,
} from '../ui-bridge/core/task-rollback-contract'
import { fingerprintFile, sameContent, type FileFingerprint } from './file-state'
import type { UiSiteId } from '../ui-bridge/core/common'

export interface TaskOwner {
  readonly siteId: UiSiteId
  readonly userId: number
}

/** 留下的一份原文件：放在哪、当时什么样。 */
export interface StoredCopy {
  readonly copyId: string
  readonly fingerprint: FileFingerprint
}

/**
 * 一个文件在这个任务里前后的样子。AI 改几次都合成一条：开头那份副本不动，只更新后来的样子。
 * 位置都是相对文件夹的；`null` 表示那时候没有这个文件。
 */
export interface StoredChange {
  readonly changeId: string
  originalPath: string | null
  currentPath: string | null
  /** 只挪位置没改内容的不留副本，挪回去就行。 */
  before: FileFingerprint | null
  copy: StoredCopy | null
  after: FileFingerprint | null
  /** 已经答应 AI 写，还没回来核对。断电后重开时要重新看一眼。 */
  pending: { readonly destination: string | null } | null
  providerId: string
  providerName: string
  source: TaskFileChangeSource
  /** 命令直接改出来的：只列出来，不退。 */
  operation: Exclude<TaskFileOperation, 'moved'> | null
  oversized: boolean
  /** 断电那一刻没来得及核对，分不清是 AI 改的还是后来改的。 */
  uncertain: boolean
  /** 被哪一次更早的撤销带着一起没了。 */
  supersededBy: string | null
  status: 'active' | 'rolled-back' | 'restored-after-undo'
  updatedAt: string
}

/** 退回时每个位置动手前的样子，退错了照这个放回去。 */
export interface StoredPathStep {
  readonly path: string
  readonly saved: FileFingerprint | null
  readonly savedCopy: StoredCopy | null
  readonly target: FileFingerprint | null
}

export interface StoredRollbackFile {
  readonly changeId: string
  /** 只把文件挪回去，不用副本。 */
  readonly moved: { readonly from: string; readonly to: string } | null
  readonly steps: ReadonlyArray<StoredPathStep>
  readonly recycled: boolean
  readonly superseded: ReadonlyArray<{ readonly taskId: string; readonly changeId: string }>
  state: 'pending' | 'done' | 'failed' | 'undo-pending' | 'undone' | 'kept'
}

export interface StoredRollback {
  readonly rollbackId: string
  readonly scope: TaskRollbackScope
  readonly createdAt: string
  /** 分工继续后又写过这批文件。旧记录没有这一项，重开时按修改记录补判。 */
  rewritten?: boolean
  /** 命令没有核对完，无法确认原来的恢复记录仍然适用。 */
  unchecked?: boolean
  readonly skippedIds: string[]
  files: StoredRollbackFile[]
  failed: TaskRollbackFailedFile[]
  undoFailed: TaskRollbackFailedFile[]
}

export interface StoredTask {
  readonly schemaVersion: 1
  readonly taskId: string
  readonly projectId: string
  readonly conversationId: string
  readonly owner: TaskOwner
  /** 客户选的位置，和当时实际指向的位置。退回只认后一个，免得文件夹后来改指别处。 */
  readonly folder: Readonly<{ requested: string; real: string }>
  readonly title: string
  readonly providerId: string
  readonly providerName: string
  status: 'running' | 'completed' | 'interrupted' | 'failed'
  interruptionReason: TaskInterruptionProgress['interruptionReason']
  completedSteps: number
  totalSteps: number | null
  plannedFileCount: number | null
  commandCount: number
  /** 没看完或者没来得及看的命令有几条。 */
  uncheckedCommands: number
  /** 未核对的命令中，仍在执行的和上次没来得及收尾的分开记。旧记录无法区分。 */
  runningCommands?: number
  interruptedCommands?: number
  changes: StoredChange[]
  external: TaskNonRollbackableExternalItem[]
  rollbacks: StoredRollback[]
  reviews: TaskReviewRecord[]
  updatedAt: string
}

export class CopySpaceError extends Error {
  constructor() {
    super('副本总量已到上限')
    this.name = 'CopySpaceError'
  }
}

export class SourceChangedError extends Error {
  constructor() {
    super('留副本时文件有变化')
    this.name = 'SourceChangedError'
  }
}

export interface TaskStoreLimits {
  readonly maxSingleFileBytes: number
  readonly maxTotalBackupBytes: number
  readonly retentionDays: number
}

const label = '任务记录'
const unreadableRecord = '读不到这次任务的撤销记录，已跳过清理。请重新打开星芒，仍无法读取请联系客服。'
const newerRecord = '这次任务的撤销记录来自新版星芒，已跳过清理。请用新版星芒打开。'
const maximumTaskFileBytes = 16 * 1024 * 1024
const maximumTasks = 5_000
const freeSpaceReserveBytes = 1024 * 1024 * 1024
const identifierPattern = /^[A-Za-z0-9_-]{1,100}$/
const copyIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export function isStorableIdentifier(value: unknown): value is string {
  return typeof value === 'string' && identifierPattern.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string'
}

function isNullableText(value: unknown): boolean {
  return value === null || isText(value)
}

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isFingerprint(value: unknown): boolean {
  return isRecord(value) && isCount(value.size) && Number.isFinite(value.mtimeMs) && isCount(value.mode) && isNullableText(value.sha256)
}

function isCopy(value: unknown): boolean {
  return isRecord(value) && isText(value.copyId) && copyIdPattern.test(value.copyId) && isFingerprint(value.fingerprint)
}

function isNullOr(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === null || check(value)
}

function isEvery(value: unknown, check: (value: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(check)
}

function isChange(value: unknown): boolean {
  return isRecord(value) && isText(value.changeId) && isNullableText(value.originalPath) && isNullableText(value.currentPath)
    && isNullOr(value.before, isFingerprint) && isNullOr(value.copy, isCopy) && isNullOr(value.after, isFingerprint)
    && isNullOr(value.pending, (pending) => isRecord(pending) && isNullableText(pending.destination))
    && isText(value.providerId) && isText(value.providerName) && isText(value.source) && isNullableText(value.operation)
    && typeof value.oversized === 'boolean' && typeof value.uncertain === 'boolean' && isNullableText(value.supersededBy)
    && isText(value.status) && ['active', 'rolled-back', 'restored-after-undo'].includes(value.status) && isText(value.updatedAt)
}

function isStep(value: unknown): boolean {
  return isRecord(value) && isText(value.path) && isNullOr(value.saved, isFingerprint) && isNullOr(value.savedCopy, isCopy) && isNullOr(value.target, isFingerprint)
}

function isRollbackFile(value: unknown): boolean {
  return isRecord(value) && isText(value.changeId)
    && isNullOr(value.moved, (moved) => isRecord(moved) && isText(moved.from) && isText(moved.to))
    && isEvery(value.steps, isStep) && typeof value.recycled === 'boolean'
    && isEvery(value.superseded, (item) => isRecord(item) && isText(item.taskId) && isText(item.changeId))
    && isText(value.state) && ['pending', 'done', 'failed', 'undo-pending', 'undone', 'kept'].includes(value.state)
}

function isFailedFile(value: unknown): boolean {
  return isRecord(value) && isText(value.fileChangeId) && isText(value.displayName) && isText(value.relativeLocation)
    && isText(value.reasonCode) && isText(value.reasonMessage) && typeof value.retryable === 'boolean'
}

function isRollback(value: unknown): boolean {
  return isRecord(value) && isText(value.rollbackId) && isText(value.scope) && isText(value.createdAt) && isEvery(value.skippedIds, isText)
    && (value.rewritten === undefined || typeof value.rewritten === 'boolean')
    && (value.unchecked === undefined || typeof value.unchecked === 'boolean')
    && isEvery(value.files, isRollbackFile) && isEvery(value.failed, isFailedFile) && isEvery(value.undoFailed, isFailedFile)
}

/** 存档在客户自己的目录里，别的程序也改得到。形状对不上的整份不用，也不删。 */
export function isStoredTask(value: unknown): value is StoredTask {
  return isRecord(value) && value.schemaVersion === 1 && isStorableIdentifier(value.taskId) && isText(value.projectId) && isText(value.conversationId)
    && isRecord(value.owner) && (value.owner.siteId === 'xm' || value.owner.siteId === 'api') && isCount(value.owner.userId)
    && isRecord(value.folder) && isText(value.folder.requested) && isText(value.folder.real) && path.isAbsolute(value.folder.real) && isText(value.title) && isText(value.providerId) && isText(value.providerName)
    && isText(value.status) && ['running', 'completed', 'interrupted', 'failed'].includes(value.status) && isNullableText(value.interruptionReason)
    && isCount(value.completedSteps) && isNullOr(value.totalSteps, isCount) && isNullOr(value.plannedFileCount, isCount)
    && isCount(value.commandCount) && isCount(value.uncheckedCommands)
    && (value.runningCommands === undefined || isCount(value.runningCommands))
    && (value.interruptedCommands === undefined || isCount(value.interruptedCommands))
    && isEvery(value.changes, isChange) && isEvery(value.external, isRecord) && isEvery(value.rollbacks, isRollback) && isEvery(value.reviews, isRecord)
    && isText(value.updatedAt) && Number.isFinite(Date.parse(value.updatedAt))
}

export interface TaskStore {
  load(owner: TaskOwner): Promise<StoredTask[]>
  save(task: StoredTask): Promise<void>
  /** 复制并核对过内容才算留好。留不成就抛错，不留半份。 */
  keepCopy(task: StoredTask, sourcePath: string, isProtected: (taskKey: string) => boolean): Promise<StoredCopy>
  copyPath(task: StoredTask, copy: StoredCopy): string
  hasCopy(task: StoredTask, copy: StoredCopy): Promise<boolean>
  dropCopies(task: StoredTask, copies: ReadonlyArray<StoredCopy>): Promise<void>
  /** 先腾出这么多地方。腾不出来就抛 CopySpaceError，什么都不清。 */
  makeRoom(bytes: number, isProtected: (taskKey: string) => boolean): Promise<void>
  /** 不清别人的、也不把盘占满，还能再放多少。 */
  availableBytes(): Promise<number>
  /** 上次意外关闭时留在盘上、没有任何记录指着的副本。 */
  dropUnreferencedCopies(task: StoredTask): Promise<void>
  /** 日期待确认时仍要核对过期候选的记录，让已经读不懂的缓存失效。 */
  prune(now: Date, isProtected: (taskKey: string) => boolean, mode?: 'check-only' | 'remove'): Promise<ReadonlyArray<string>>
}

export function taskKey(owner: TaskOwner, taskId: string): string {
  return `${owner.siteId}-${owner.userId}/${taskId}`
}

export function createTaskStore(
  rootDirectory: string,
  limits: TaskStoreLimits = TASK_ROLLBACK_LIMITS,
  onRecordSkipped?: (key: string, message: string) => void,
): TaskStore {
  /** 只缓存完整的盘点；有目录暂时读不到时，下一次申请空间再数。 */
  let usage: Map<string, number> | null = null

  function taskDirectory(key: string): string {
    return path.join(rootDirectory, ...key.split('/'))
  }

  function copiesDirectory(key: string): string {
    return path.join(taskDirectory(key), 'files')
  }

  function recordPath(key: string): string {
    return path.join(taskDirectory(key), 'task.json')
  }

  function skipRecord(key: string, message = unreadableRecord): null {
    onRecordSkipped?.(key, message)
    return null
  }

  // Cleanup also runs before sign-in and across accounts. A directory name or a
  // cached task is never proof that the record on disk belongs to this version.
  async function readTask(key: string): Promise<StoredTask | null> {
    let value: unknown
    try {
      const bytes = await readSafeFileBytes(recordPath(key), label, maximumTaskFileBytes)
      if (!bytes || !isUtf8(bytes)) return skipRecord(key)
      value = JSON.parse(bytes.toString('utf8'))
    } catch {
      return skipRecord(key)
    }
    if (isRecord(value) && typeof value.schemaVersion === 'number' && value.schemaVersion > 1) return skipRecord(key, newerRecord)
    if (!isStoredTask(value) || taskKey(value.owner, value.taskId) !== key) return skipRecord(key)
    return value
  }

  async function listEntries(directory: string): Promise<ReadonlyArray<fs.Dirent>> {
    try {
      assertNoReparseComponents(directory, label)
      return await readDirectoryEntries(directory, maximumTasks, label)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  async function listTaskKeys() {
    const keys: string[] = []
    let complete = true
    for (const owner of await listEntries(rootDirectory)) {
      if (!/^(?:xm|api)-\d+$/.test(owner.name)) continue
      const tasks = owner.isDirectory() ? await listEntries(path.join(rootDirectory, owner.name)).catch(() => null) : null
      if (!tasks) {
        complete = false
        continue
      }
      for (const task of tasks) {
        if (!isStorableIdentifier(task.name)) continue
        if (task.isDirectory()) keys.push(`${owner.name}/${task.name}`)
        else complete = false
      }
    }
    return { keys, complete }
  }

  // A partial directory still costs space, but it is never safe to evict it
  // recursively. Keep counting the other copies even if one was just locked.
  async function inspectCopies(key: string) {
    const directory = copiesDirectory(key)
    const entries = await listEntries(directory).catch(() => null)
    if (!entries) return { size: 0, complete: false }
    let size = 0
    let complete = true
    for (const entry of entries) {
      const file = entry.isFile() ? await fs.promises.lstat(path.join(directory, entry.name)).catch(() => null) : null
      if (!file?.isFile()) {
        complete = false
        continue
      }
      size += file.size
      if (file.nlink !== 1 || !copyIdPattern.test(entry.name)) complete = false
    }
    return { size, complete }
  }

  async function canExpireTask(key: string): Promise<boolean> {
    // Expiry removes the entire task, not just its copies. Being able to open
    // a known child does not imply that the parent can be listed safely.
    const entries = await listEntries(taskDirectory(key)).catch(() => null)
    if (!entries?.every((entry) => (entry.name === 'task.json' && entry.isFile()) || (entry.name === 'files' && entry.isDirectory()))) return false
    return (await inspectCopies(key)).complete
  }

  async function readUsage() {
    if (usage) return { counted: usage, reserved: 0 }
    const counted = new Map<string, number>()
    const tasks = await listTaskKeys()
    let complete = tasks.complete
    let reserved = 0
    for (const key of tasks.keys) {
      const copies = await inspectCopies(key)
      if (copies.complete) counted.set(key, copies.size)
      else {
        complete = false
        reserved += copies.size
      }
    }
    if (complete) usage = counted
    return { counted, reserved }
  }

  async function recordStat(key: string): Promise<fs.BigIntStats | null> {
    try {
      const stat = await fs.promises.lstat(recordPath(key), { bigint: true })
      if (stat.isFile() && stat.nlink === 1n) return stat
    } catch {
      // 缺失和暂时读不到都不能当成最老的一份。
    }
    return skipRecord(key)
  }

  async function removeSnapshotDirectory(key: string, directory: string, record: fs.BigIntStats, isProtected: (taskKey: string) => boolean): Promise<boolean> {
    let original: fs.BigIntStats | undefined
    let removed = false
    await withTransientFileRetry(async () => {
      // Recheck even after a transient lock: the record may have been replaced,
      // rewritten or lost while we were waiting to remove the directory.
      if (!await readTask(key)) return
      if (isProtected(key)) throw new Error('任务正在使用，不能清理')
      assertNoReparseComponents(directory, label)
      const latest = fs.lstatSync(recordPath(key), { bigint: true, throwIfNoEntry: false })
      if (!latest || latest.dev !== record.dev || latest.ino !== record.ino || latest.nlink !== 1n
        || latest.size !== record.size || latest.mtimeNs !== record.mtimeNs || latest.ctimeNs !== record.ctimeNs) return
      const current = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false })
      if (!current) return
      // A partially completed recursive removal changes the directory's
      // timestamps, but a replacement must never inherit the pending cleanup.
      if (!current.isDirectory() || current.isSymbolicLink()
        || (original && (current.dev !== original.dev || current.ino !== original.ino))) {
        throw new Error('任务记录目录在清理前发生变化')
      }
      original = current
      await fs.promises.rm(directory, { recursive: true, force: true })
      removed = true
    })
    if (removed) usage?.delete(key)
    return removed
  }

  /** 不够放就从最旧的清起；正在做的不清，清完还不够就不留、也就不答应写。 */
  async function makeRoom(bytes: number, isProtected: (taskKey: string) => boolean, destination?: string): Promise<void> {
    const { counted, reserved } = await readUsage()
    const total = [...counted.values()].reduce((sum, size) => sum + size, reserved)
    const needed = total + bytes - limits.maxTotalBackupBytes
    if (needed <= 0) return
    // 跨账号盘点可以略过坏目录，但不能为了写进这样的目录先删掉别人的副本。
    if (destination) await listEntries(copiesDirectory(destination))
    const candidates: { key: string; size: number; record: fs.BigIntStats }[] = []
    for (const [key, size] of counted) {
      if (size === 0 || isProtected(key)) continue
      const record = await recordStat(key)
      if (record) candidates.push({ key, size, record })
    }
    // 读不懂的也占空间。先确认能腾够，再动第一份；只读到够用为止。
    candidates.sort((left, right) => Number(left.record.mtimeNs - right.record.mtimeNs))
    const removable: typeof candidates = []
    let freeable = 0
    for (const candidate of candidates) {
      if (!await readTask(candidate.key)) continue
      const copies = await inspectCopies(candidate.key)
      if (!copies.complete || copies.size !== candidate.size) continue
      removable.push(candidate)
      freeable += candidate.size
      if (freeable >= needed) break
    }
    if (freeable < needed) throw new CopySpaceError()
    for (const { key, record } of removable) {
      if (!await removeSnapshotDirectory(key, copiesDirectory(key), record, isProtected)) throw new CopySpaceError()
    }
  }

  function copyPath(task: StoredTask, copy: StoredCopy): string {
    if (!copyIdPattern.test(copy.copyId)) throw new Error('副本编号无效')
    return path.join(copiesDirectory(taskKey(task.owner, task.taskId)), copy.copyId)
  }

  return {
    async load(owner) {
      const tasks: StoredTask[] = []
      const directory = path.join(rootDirectory, `${owner.siteId}-${owner.userId}`)
      for (const entry of await listEntries(directory)) {
        if (!entry.isDirectory() || !isStorableIdentifier(entry.name)) continue
        const task = await readTask(taskKey(owner, entry.name))
        if (task) tasks.push(task)
      }
      return tasks
    },

    async save(task) {
      const directory = taskDirectory(taskKey(task.owner, task.taskId))
      ensureSafeDataDirectory(directory, label)
      await writeAtomicSafeUtf8File(path.join(directory, 'task.json'), JSON.stringify(task), label)
    },

    async keepCopy(task, sourcePath, isProtected) {
      const before = await fingerprintFile(sourcePath, limits.maxSingleFileBytes)
      if (!before || before.sha256 === null) throw new SourceChangedError()
      const key = taskKey(task.owner, task.taskId)
      await makeRoom(before.size, isProtected, key)
      ensureSafeDataDirectory(copiesDirectory(key), label)
      const copy: StoredCopy = { copyId: randomUUID(), fingerprint: before }
      const target = copyPath(task, copy)
      let kept = false
      try {
        await copyBoundedFileExclusive(sourcePath, target, limits.maxSingleFileBytes, '原文件')
        const stored = await readBoundedFileDigest(target, limits.maxSingleFileBytes, '副本')
        const source = await fingerprintFile(sourcePath, limits.maxSingleFileBytes)
        if (stored.sha256 !== before.sha256 || !sameContent(source, before)) throw new SourceChangedError()
        kept = true
      } finally {
        if (!kept) await fs.promises.rm(target, { force: true }).catch(() => undefined)
      }
      // A fresh scan here would already include the copy we just wrote.
      if (usage) usage.set(key, (usage.get(key) ?? 0) + before.size)
      return copy
    },

    copyPath,
    makeRoom,

    async availableBytes() {
      const { counted, reserved } = await readUsage()
      const used = [...counted.values()].reduce((sum, size) => sum + size, reserved)
      const disk = await fs.promises.statfs(rootDirectory).catch(() => null)
      const free = disk ? disk.bavail * disk.bsize - freeSpaceReserveBytes : 0
      return Math.max(0, Math.min(limits.maxTotalBackupBytes - used, free))
    },

    async dropUnreferencedCopies(task) {
      const directory = copiesDirectory(taskKey(task.owner, task.taskId))
      const referenced = new Set([
        ...task.changes.flatMap(({ copy }) => copy ? [copy.copyId] : []),
        ...task.rollbacks.flatMap(({ files }) => files.flatMap(({ steps }) => steps.flatMap(({ savedCopy }) => savedCopy ? [savedCopy.copyId] : []))),
      ])
      for (const entry of await listEntries(directory)) {
        if (!entry.isFile() || !copyIdPattern.test(entry.name) || referenced.has(entry.name)) continue
        await removeSafeDataFile(path.join(directory, entry.name), label)
      }
      usage = null
    },

    async hasCopy(task, copy) {
      try {
        const stats = await fs.promises.lstat(copyPath(task, copy))
        return stats.isFile() && stats.size === copy.fingerprint.size
      } catch {
        return false
      }
    },

    async dropCopies(task, copies) {
      const key = taskKey(task.owner, task.taskId)
      for (const copy of copies) {
        await removeSafeDataFile(copyPath(task, copy), label)
        if (usage) usage.set(key, Math.max(0, (usage.get(key) ?? 0) - copy.fingerprint.size))
      }
    },

    async prune(now, isProtected, mode = 'remove') {
      const oldest = now.getTime() - limits.retentionDays * 24 * 60 * 60 * 1000
      const removed: string[] = []
      for (const key of (await listTaskKeys()).keys) {
        if (isProtected(key)) continue
        const record = await recordStat(key)
        if (!record || Number(record.mtimeMs) >= oldest) continue
        if (mode === 'check-only') {
          await readTask(key)
          continue
        }
        if (!await canExpireTask(key)) continue
        if (await removeSnapshotDirectory(key, taskDirectory(key), record, isProtected)) removed.push(key)
      }
      return removed
    },
  }
}
