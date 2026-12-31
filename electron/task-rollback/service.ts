import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { cleanupRecheckMs, createCleanupClock } from '../cleanup-clock'
import {
  TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE,
  TASK_ROLLBACK_LIMITS,
  TASK_ROLLBACK_OVERSIZED_NOTICE,
  type TaskCommandChangeSummary,
  type TaskFileChangeSource,
  type TaskFileOperation,
  type TaskFileSubsequentEdit,
  type TaskInterruptionProgress,
  type TaskReviewBillingSourceKind,
  type TaskReviewRecord,
  type TaskRollbackBlockReason,
  type TaskRollbackCustomerFileChoice,
  type TaskRollbackDomainEvent,
  type TaskRollbackDomainService,
  type TaskRollbackErrorCode,
  type TaskRollbackExecuteResult,
  type TaskRollbackExecutionOutcome,
  type TaskRollbackFailedFile,
  type TaskRollbackFailureReason,
  type TaskRollbackFileItem,
  type TaskRollbackPreviewInput,
  type TaskRollbackRecordSummary,
  type TaskRollbackSnapshot,
  type TaskRollbackTaskSummary,
  type TaskUndoRollbackResult,
} from '../ui-bridge/core/task-rollback-contract'
import {
  classifyFileFailure,
  FileChangedError,
  fileKey,
  fingerprintFile,
  FolderFileError,
  matchesFingerprint,
  moveFile,
  moveToRecycleBin,
  openProjectFolder,
  placeCopy,
  reopenProjectFolder,
  resolveFolderFile,
  sameContent,
  statFolderFile,
  type FileFingerprint,
  type FolderFile,
  type ProjectFolder,
} from './file-state'
import { createCommandOriginalShelf, noOriginals, type CommandOriginalLimits, type CommandOriginals } from './command-originals'
import { compareScans, FOLDER_SCAN_LIMITS, scanFolder, type FolderScan, type FolderScanChange, type FolderScanLimits, type ScannedFile } from './folder-scan'
import {
  CopySpaceError,
  createTaskStore,
  isStorableIdentifier,
  SourceChangedError,
  taskKey,
  type StoredChange,
  type StoredCopy,
  type StoredPathStep,
  type StoredRollback,
  type StoredRollbackFile,
  type StoredTask,
  type TaskOwner,
  type TaskStoreLimits,
} from './store'
import type { UiAccountLease, UiDomainError, UiResult } from '../ui-bridge/core/common'

const previewLifetimeMs = 5 * 60_000
const maximumCommandItems = 200
const justKeptMs = 1_000
const commandOriginalMissingNotice = '命令改动前没能保存原文件，无法撤销。'
const stillWritingMessage = '未能确认程序已关闭，文件可能仍在变化，请稍后再试。仍然不行时，请重启电脑。'
const uncheckedCommandNotice = '文件太多，没有逐个核对'
const rewrittenMessage = '其中的文件已有变化，无法恢复这次撤销。'
const recycleBinNotice = '文件太大，未另存副本，请从回收站找回。'

const failureMessages: Readonly<Record<TaskRollbackFailureReason, string>> = {
  'file-in-use': '文件正被其他软件使用，请关闭后重试。',
  'permission-denied': '没有修改此文件的权限，请检查权限后重试。',
  'insufficient-space': '电脑剩余空间不足，请清理空间后重试。',
  other: '文件未能处理，请稍后重试。',
}

const copyFailureMessages: Readonly<Record<TaskRollbackFailureReason, string>> = {
  'file-in-use': '文件正被其他软件使用，无法先保存原文件。请关闭后重试。',
  'permission-denied': '没有读取此文件的权限，无法先保存原文件。请检查权限后重试。',
  'insufficient-space': '电脑剩余空间不足，无法先保存原文件。请清理空间后重试。',
  other: '无法先保存原文件，请稍后重试。',
}

export type WriteKind = 'write' | 'delete' | 'move'

export type WriteRefusal =
  | 'task-unavailable'
  | 'outside-folder'
  | 'unsafe-path'
  | 'not-a-file'
  | 'file-missing'
  | 'destination-exists'
  | 'too-large'
  | 'edited-since'
  | 'original-unavailable'
  | 'copy-failed'

export type PrepareWriteResult =
  | { readonly ok: true; readonly changeId: string; readonly relativeLocation: string; readonly hasCopy: boolean }
  | { readonly ok: false; readonly reason: WriteRefusal; readonly customerMessage: string; readonly sizeBytes?: number; readonly currentVersion?: string; readonly hasOriginalCopy?: boolean }

export interface BeginTaskInput {
  readonly taskId: string
  readonly projectId: string
  readonly conversationId: string
  readonly title: string
  /** 客户选的文件夹，只在主进程里传。 */
  readonly folder: string
  readonly providerId: string
  readonly providerName: string
  readonly totalSteps?: number
  readonly plannedFileCount?: number
}

export interface PrepareWriteInput {
  readonly taskId: string
  readonly path: string
  readonly kind: WriteKind
  readonly destination?: string
  readonly providerId: string
  readonly providerName: string
  readonly source?: Exclude<TaskFileChangeSource, 'command-diff-scan'>
  /** 客户看过“改了退不回来”并点过同意的那一版，只对这一次操作有效。 */
  readonly customerAcceptedNoCopy?: string
  /** 客户同意盖掉的是哪一版（`currentVersion`）。之后又改过的，要重新问。 */
  readonly customerAcceptedEdit?: string
}

export interface CommandCheck {
  readonly complete: boolean
  readonly changed: ReadonlyArray<FolderScanChange>
  /** 命令期间变了，可同一时间也答应过别的写入去改它，分不清是谁改的。 */
  readonly contested: ReadonlyArray<string>
  /** 改动太多，撤销清单里只列了前面一部分。 */
  readonly truncated?: boolean
}

/** 命令跑以前留了多少原样：答应以前要照实告诉客户哪些撤销不了。 */
export interface CommandOriginalsKept {
  /** false：文件太多，没看完，一份都没留。 */
  readonly complete: boolean
  readonly kept: number
  readonly missing: ReadonlyArray<string>
}

export interface CommandRunner {
  readonly providerId: string
  readonly providerName: string
}

export interface TaskReviewer {
  readonly providerId: string
  readonly displayName: string
  readonly billingSourceKind: TaskReviewBillingSourceKind
  readonly available: boolean
  readonly unavailableReason: string | null
}

/** 真正去找另一家 AI 检查的那一头，由分工那边接上。没接时检查一律不可用。 */
export interface TaskReviewRunner {
  listReviewers(taskId: string): Promise<ReadonlyArray<TaskReviewer>>
  start(input: Readonly<{ taskId: string; reviewId: string; providerId: string; focusNote: string }>): Promise<void>
  stop(reviewId: string): Promise<void>
}

export interface TaskRollbackServiceOptions {
  readonly rootDirectory: string
  readonly getLease: () => UiAccountLease | null
  readonly trashItem: (filePath: string) => Promise<void>
  readonly now?: () => Date
  readonly limits?: TaskStoreLimits
  readonly onRecordSkipped?: (message: string) => void
  readonly scanLimits?: FolderScanLimits
  readonly originalLimits?: CommandOriginalLimits
  readonly reviewRunner?: TaskReviewRunner
}

/** 只给主进程用的一头：谁要改文件，先来这里留副本。 */
export interface TaskChangeRecorder {
  beginTask(input: BeginTaskInput): Promise<void>
  prepareWrite(input: PrepareWriteInput): Promise<PrepareWriteResult>
  /** 写完、没写成、被拒绝都要来一次。以磁盘上看到的为准，不听 AI 说改没改；返回这个文件现在跟开头比有没有变。 */
  settleWrite(taskId: string, changeId: string): Promise<boolean>
  /** 先把文件夹现在的样子留一份，不算开始运行。 */
  keepOriginals(taskId: string): Promise<CommandOriginalsKept>
  beginCommand(taskId: string, by?: CommandRunner): Promise<string>
  finishCommand(commandRunId: string): Promise<CommandCheck>
  recordExternal(taskId: string, item: Readonly<{ kind: 'outside-folder' | 'external-action-sent'; summary: string }>): Promise<void>
  updateProgress(taskId: string, completedSteps: number): Promise<void>
  finishTask(taskId: string, status: 'completed' | 'interrupted' | 'failed', reason?: TaskInterruptionProgress['interruptionReason']): Promise<void>
  /** 记录过了保留期、已经清掉时是 false，要重新 beginTask。 */
  resumeTask(taskId: string): Promise<boolean>
  /** 任务停了，但有工具没确认关掉：在它关掉之前，这个任务改过的文件不能撤销，也不能恢复。 */
  setMayStillWrite(taskId: string, value: boolean): void
  recordReview(taskId: string, review: TaskReviewRecord): Promise<void>
  handleAccountChange(): void
  /** 日期还不能确认时，返回下次复核要等的毫秒数。 */
  prune(): Promise<number | undefined>
}

export interface TaskRollbackService {
  readonly domain: TaskRollbackDomainService
  readonly recorder: TaskChangeRecorder
}

interface IssuedPreview {
  readonly taskKey: string
  readonly sessionRevision: number
  readonly version: number
  readonly scope: TaskRollbackPreviewInput['scope']
  readonly fileChangeId: string | null
  readonly rollbackRecordId: string | null
  readonly targetIds: ReadonlyArray<string>
  readonly customerModifiedIds: ReadonlySet<string>
  readonly cascadedIds: ReadonlySet<string>
  /** 客户看清单那一刻，每一项在磁盘上是哪一版。 */
  readonly seenVersions: ReadonlyMap<string, string>
  readonly expiresAt: number
}

interface IssuedCandidate {
  readonly taskKey: string
  readonly sessionRevision: number
  readonly reviewer: TaskReviewer
}

interface FileStart {
  readonly existed: boolean
  readonly copy: StoredCopy | null
}

/**
 * 几条命令前后搭着跑时，后开始的看到的已经是前面改了一半的样子，谁先结束也说不准。
 * 所以搭在一起的算一组，都从头一条开始前算起，那时留的才是客户原来的。
 */
interface CommandGroup {
  readonly before: FolderScan
  readonly originals: CommandOriginals
  /** 跟 `lastChecked` 用同一个计数，比得出先后。 */
  readonly at: number
  /** 这一组开始前就登记过的改动，它们记着的原件比这一组留的更早。 */
  readonly earlierChanges: ReadonlySet<string>
  /** 这一组还没跑完就已经变回原样、不再列着的文件。后面再改到，还从这里算起。 */
  readonly settled: Map<string, FileStart>
}

interface RunningCommand {
  readonly task: StoredTask
  readonly by: CommandRunner
  readonly before: FolderScan
  readonly originals: CommandOriginals
  readonly group: CommandGroup
}

interface WriteAttempt {
  readonly version: string
  readonly previous: StoredChange
}

/** 换一次也不会变好的那几种，不给「重试」。 */
class UnrecoverableFileError extends Error {}

type Refusal = UiResult<never, TaskRollbackErrorCode>

function refuse(code: TaskRollbackErrorCode, customerMessage: string, options: Pick<UiDomainError, 'actionHint'> & { readonly retryable?: boolean } = {}): Refusal {
  return { ok: false, error: { code, customerMessage, retryable: options.retryable ?? false, ...(options.actionHint ? { actionHint: options.actionHint } : {}) } }
}

function versionOf(fingerprint: FileFingerprint | null): string {
  return fingerprint ? `${fingerprint.size}:${fingerprint.sha256 ?? fingerprint.mtimeMs}` : 'missing'
}

/** 工具的输入可以有别名，存下的原件位置必须仍是磁盘上的实际名字。 */
function resolveRecordedFile(folder: ProjectFolder, relative: string): FolderFile {
  const file = resolveFolderFile(folder, relative)
  if (file.relative !== relative) throw new FileChangedError()
  return file
}

/**
 * fileKey 可以保守地拦住可能相同的位置，却不能证明两份原件相同。扫描表里一个键只留
 * 最后一项，按磁盘实际名字补齐同键的其他文件。仍用原来的时间和条数上限，核不齐就停。
 */
async function scanCommandFiles(folder: ProjectFolder, limits: FolderScanLimits, before?: FolderScan): Promise<FolderScan> {
  const started = Date.now()
  const scan = await scanFolder(folder, limits)
  if (!scan.complete || process.platform === 'linux' || !scan.files.size) return scan
  const files = new Map<string, ScannedFile>()
  const incomplete = { complete: false, files }
  const parents = new Set<string>()
  for (const key of scan.files.keys()) {
    for (let parent = path.posix.dirname(key); parent !== '.' && !parents.has(parent); parent = path.posix.dirname(parent)) parents.add(parent)
  }
  // 只读有记录的目录的名字。已有项沿用第一次扫描，额外发现的同名项不复用旧副本。
  const pending = ['']
  let entries = 0
  let matched = 0
  try {
    // 命令改了大小写，旧名仍能打开新文件时，不能把同一个位置算成一删一建。
    if (before) {
      for (const relative of before.files.keys()) {
        const candidate = scan.files.get(fileKey(relative))
        if (candidate && candidate.relative !== relative) resolveRecordedFile(folder, relative)
      }
    }
    while (pending.length) {
      const parent = pending.pop() ?? ''
      const directory = await fs.promises.opendir(path.join(folder.real, parent))
      for await (const entry of directory) {
        if (++entries > limits.maxEntries || Date.now() - started > limits.maxDurationMs) return incomplete
        const relative = parent ? `${parent}/${entry.name}` : entry.name
        const key = fileKey(relative)
        if (entry.isDirectory()) {
          if (parents.has(key)) pending.push(relative)
          continue
        }
        const known = scan.files.get(key)
        if (!known) continue
        if (known.relative === relative) {
          files.set(relative, known)
          matched += 1
          continue
        }
        const file = resolveRecordedFile(folder, relative)
        const stats = await statFolderFile(file.absolute)
        if (!stats) return incomplete
        const stamp = `${stats.size}:${stats.mtimeMs}:${stats.ino}`
        files.set(relative, { relative, stamp, size: stats.size, link: false, version: null })
      }
    }
  } catch {
    return incomplete
  }
  return { complete: matched === scan.files.size, files }
}

function describeOperation(change: StoredChange): TaskFileOperation {
  if (change.operation) return change.operation
  if (change.originalPath === null) return 'created'
  if (change.currentPath === null) return 'deleted'
  return change.originalPath === change.currentPath ? 'modified' : 'moved'
}

function shownPath(change: StoredChange): string {
  return change.currentPath ?? change.originalPath ?? ''
}

function changePaths(change: StoredChange): ReadonlyArray<string> {
  const paths = [change.originalPath, change.currentPath].filter((value) => value !== null)
  return [...new Set(paths)]
}

/** 只挪了位置、内容没动，也没留副本：挪回去就行。 */
function isMoveOnly(change: StoredChange): boolean {
  return change.copy === null && describeOperation(change) === 'moved' && sameContent(change.before, change.after)
}

function expectedAt(change: StoredChange, relative: string): FileFingerprint | null {
  return change.currentPath === relative ? change.after : null
}

function originalAt(change: StoredChange, relative: string): FileFingerprint | null {
  return change.originalPath === relative ? change.before : null
}

/** 例如先把 A 移到 B，又新建 A。撤销前要先腾出 A，恢复时则先把原件移回 B。 */
function occupyingChange(task: StoredTask, change: StoredChange): StoredChange | undefined {
  if (!change.originalPath) return undefined
  if (change.currentPath === change.originalPath) return undefined
  return task.changes.find((other) => other !== change && other.operation === null && other.status !== 'rolled-back'
    && !other.supersededBy && other.currentPath === change.originalPath)
}

function rollbackOrder(task: StoredTask, wanted: ReadonlySet<string>): StoredChange[] | null {
  const ordered: StoredChange[] = []
  const seen = new Set<string>()
  for (const change of task.changes) {
    if (!wanted.has(change.changeId) || seen.has(change.changeId)) continue
    const chain: StoredChange[] = []
    let next: StoredChange | undefined = change
    while (next && !seen.has(next.changeId)) {
      if (!wanted.has(next.changeId) || chain.includes(next)) return null
      chain.push(next)
      next = occupyingChange(task, next)
    }
    for (const item of chain.reverse()) {
      ordered.push(item)
      seen.add(item.changeId)
    }
  }
  return ordered
}

function rollbackPaths(file: StoredRollbackFile): readonly string[] {
  return file.moved ? [file.moved.from, file.moved.to] : file.steps.map(({ path }) => path)
}

/** 超限文件只进了回收站。与它共用位置的移动也不能只做一半，其余文件仍可恢复。 */
function recycleBinRestrictions(rollback: StoredRollback): Map<StoredRollbackFile, string> {
  const blocked = new Map<StoredRollbackFile, string>()
  const remaining = rollback.files.filter((file) => file.state === 'done')
  for (const file of remaining) {
    if (file.steps.some((step) => !step.target && step.saved?.sha256 === null && !step.savedCopy)) {
      blocked.set(file, recycleBinNotice)
    }
  }
  if (!blocked.size) return blocked

  const byPath = new Map<string, StoredRollbackFile[]>()
  for (const file of remaining) {
    for (const key of rollbackPaths(file)) {
      const group = byPath.get(key) ?? []
      group.push(file)
      byPath.set(key, group)
    }
  }
  // A → B、B → C 也要沿着共用的位置一路找下去。
  for (const file of blocked.keys()) {
    for (const key of rollbackPaths(file)) {
      for (const other of byPath.get(key) ?? []) {
        if (!blocked.has(other)) blocked.set(other, '同名大文件只能从回收站找回，相关改动未能恢复。')
      }
      byPath.delete(key)
    }
  }
  return blocked
}

/** 后做的那一步还占着这里，就算只重试前一步，也不能把原件当成后来修改的文件送进回收站。 */
function restoreBlocker(rollback: StoredRollback, file: StoredRollbackFile): StoredRollbackFile | undefined {
  const destinations = file.moved ? [file.moved.from] : file.steps.filter(({ saved }) => saved).map(({ path }) => path)
  const keys = new Set(destinations)
  return rollback.files.slice(rollback.files.indexOf(file) + 1).find((other) => {
    if (other.state === 'undone' || other.state === 'failed') return false
    return other.moved ? keys.has(other.moved.to) : other.steps.some((step) => step.target && keys.has(step.path))
  })
}

function classifyOutcome(succeeded: number, failed: number): TaskRollbackExecutionOutcome {
  if (failed === 0) return 'all-succeeded'
  return succeeded === 0 ? 'all-failed' : 'partial-succeeded'
}

function summarizeCommands(task: StoredTask): TaskCommandChangeSummary {
  const untrackedDiffCount = task.changes.filter(({ operation }) => operation !== null).length
  const notices = [
    ...untrackedDiffCount > 0 ? [TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE] : [],
    ...task.uncheckedCommands > 0 ? [uncheckedCommandNotice] : [],
  ]
  return { ranCommands: task.commandCount > 0, commandCount: task.commandCount, untrackedDiffCount, notice: notices.join('；') || null }
}

function summarizeProgress(task: StoredTask): TaskInterruptionProgress {
  const completedFileCount = task.changes.filter(({ operation, pending }) => operation === null && pending === null).length
  const steps = task.totalSteps === null ? `已完成 ${task.completedSteps} 步` : `已完成 ${task.completedSteps} / ${task.totalSteps} 步`
  return {
    interrupted: task.status === 'interrupted',
    interruptionReason: task.interruptionReason,
    completedSteps: task.completedSteps,
    totalSteps: task.totalSteps,
    completedFileCount,
    plannedFileCount: task.plannedFileCount,
    summary: `${steps}，改动 ${completedFileCount} 个文件`,
  }
}

/** 一处都撤销不了时说明为什么，别只说没有。 */
function describeNothingToRollBack(files: ReadonlyArray<TaskRollbackFileItem>): string {
  const remaining = files.filter(({ rollbackStatus }) => rollbackStatus !== 'rolled-back')
  return remaining.length > 0 && remaining.every(({ cannotRollbackCode }) => cannotRollbackCode === 'ran-by-command') ? `${TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE}。` : '没有可以撤销的文件。'
}

function parseChoices(raw: readonly TaskRollbackCustomerFileChoice[] | undefined): ReadonlyMap<string, 'overwrite' | 'skip'> | null {
  const choices = new Map<string, 'overwrite' | 'skip'>()
  if (raw === undefined) return choices
  if (!Array.isArray(raw)) return null
  for (const item of raw) {
    if (!item || typeof item.fileChangeId !== 'string' || (item.decision !== 'overwrite' && item.decision !== 'skip') || choices.has(item.fileChangeId)) return null
    choices.set(item.fileChangeId, item.decision)
  }
  return choices
}

function parseIds(raw: readonly string[] | undefined): ReadonlyArray<string> | null | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((id) => typeof id !== 'string') || new Set(raw).size !== raw.length) return null
  return raw
}

/** 部分恢复后再写可能沿用旧编号。只在看见实际改动时整批作废，免得重试时把其余旧文件放回去。 */
function noteRewrite(task: StoredTask, keys: readonly string[], changeId?: string): void {
  for (const rollback of task.rollbacks) {
    if (rollback.rewritten || !rollback.files.some(({ state }) => state === 'done')) continue
    rollback.rewritten = rollback.files.some((file) => {
      if (file.state === 'failed' || file.state === 'pending') return false
      if (file.changeId === changeId) return true
      return rollbackPaths(file).some((relative) => keys.includes(fileKey(relative)))
    })
  }
}

/** 旧存档按追加顺序认后来的同名文件。部分恢复后再写可能复用原编号，此时核对撤销前留下的位置和内容。 */
function inferRewrite(task: StoredTask, rollback: StoredRollback): boolean {
  if (!rollback.files.some(({ state }) => state === 'done')) return false
  const affected = new Map(rollback.files.filter(({ state }) => state !== 'failed' && state !== 'pending').map((file) => [file.changeId, file]))
  const paths = new Set<string>()
  for (const change of task.changes) {
    const file = affected.get(change.changeId)
    if (file) {
      if (file.state === 'undone') {
        if (file.moved) {
          if (!isMoveOnly(change) || change.currentPath !== file.moved.from || change.originalPath !== file.moved.to) return true
        } else if (file.steps.some((step) => !sameContent(step.saved, expectedAt(change, step.path)))) return true
      }
      for (const relative of changePaths(change)) paths.add(fileKey(relative))
    } else if (!change.pending && changePaths(change).some((relative) => paths.has(fileKey(relative)))) {
      return true
    }
  }
  return false
}

function toRecordSummary(task: StoredTask, rollback: StoredRollback, unavailable: string | null): TaskRollbackRecordSummary {
  const affected = rollback.files.filter(({ state }) => state !== 'failed' && state !== 'pending')
  const remaining = affected.filter(({ state }) => state === 'done' || state === 'undo-pending')
  const undone = affected.length > 0 && remaining.length === 0
  const undoStarted = affected.length > remaining.length || rollback.undoFailed.length > 0
  return {
    rollbackRecordId: rollback.rollbackId,
    taskId: task.taskId,
    scope: rollback.scope,
    outcome: classifyOutcome(affected.length, rollback.failed.length),
    affectedFileChangeIds: affected.map(({ changeId }) => changeId),
    skippedFileChangeIds: rollback.skippedIds,
    recycleBinFileChangeIds: affected.filter(({ recycled }) => recycled).map(({ changeId }) => changeId),
    failedFiles: rollback.failed,
    canRetryFailedFiles: rollback.failed.some(({ retryable }) => retryable),
    canUndoRollback: remaining.length > 0 && !unavailable,
    undoUnavailableReason: unavailable ?? (remaining.length > 0 ? null : undone ? '这次撤销已经恢复。' : '没有撤销任何文件，无需恢复。'),
    undone,
    // 中断时下一项还没开始，并不在失败清单里。
    undoOutcome: undoStarted ? classifyOutcome(affected.length - remaining.length, Math.max(remaining.length, rollback.undoFailed.length)) : null,
    undoFailedFiles: rollback.undoFailed,
    canRetryUndoFailedFiles: !unavailable && rollback.undoFailed.some(({ retryable }) => retryable),
    createdAt: rollback.createdAt,
  }
}

export function createTaskRollbackService(options: TaskRollbackServiceOptions): TaskRollbackService {
  const limits = options.limits ?? TASK_ROLLBACK_LIMITS
  const now = options.now ?? (() => new Date())
  const canPrune = createCleanupClock()
  const owners = new Map<string, Map<string, StoredTask>>()
  const skipped = new Map<string, string>()
  const store = createTaskStore(options.rootDirectory, limits, (key, message) => {
    // 清理时才发现存档已经换过，不能继续拿内存里的旧清单让客户撤销。
    forgetTask(key)
    if (skipped.get(key) === message) return
    skipped.set(key, message)
    options.onRecordSkipped?.(message)
  })
  /** 这次打开以后开始、还没做完的。只有它们的副本不许清。 */
  const running = new Set<string>()
  /** 客户点过同意，但工具未必真会动手。没写成要保留此前的记录，下次仍要问。 */
  const attempts = new Map<string, WriteAttempt>()
  /** 只在内存里：重开电脑以后，没关掉的工具也没了。 */
  const stillWriting = new Set<string>()
  const versions = new Map<string, number>()
  const previews = new Map<string, IssuedPreview>()
  const restoreChoices = new WeakMap<StoredRollback, { sessionRevision: number; expiresAt: number; versions: Map<string, string> }>()
  const candidates = new Map<string, IssuedCandidate>()
  const commands = new Map<string, RunningCommand>()
  let commandClock = 0
  /** 每一条改动最近一次由命令核对过是什么时候。只在内存里，查不到就当没核对过，照旧先问客户。 */
  const lastChecked = new WeakMap<StoredChange, number>()
  const listeners = new Set<(event: TaskRollbackDomainEvent) => void>()
  let queue: Promise<unknown> = Promise.resolve()

  // Every action waits for the one before it, so a copy, the record of it and the write
  // it covers can never interleave with a rollback of the same file.
  function enqueue<T>(action: () => Promise<T>): Promise<T> {
    const result = queue.then(action)
    queue = result.catch(() => undefined)
    return result
  }

  /** 正在撤销的任务和它牵连的几个。它们的原文件马上要用，不能为了腾地方清掉。 */
  let rollingBack: ReadonlySet<string> = new Set()

  function isProtected(key: string): boolean {
    return running.has(key) || rollingBack.has(key)
  }

  function keyOf(task: StoredTask): string {
    return taskKey(task.owner, task.taskId)
  }

  /** 客户点「允许」那一刻刚看过一遍，紧接着开始运行时不用再看一遍，免得多等。 */
  const justKept = new Map<string, { readonly at: number; readonly before: FolderScan; readonly originals: CommandOriginals }>()
  const originalShelf = createCommandOriginalShelf({ store, keyOf, isProtected, maxSingleFileBytes: limits.maxSingleFileBytes, limits: options.originalLimits })

  async function keepOriginals(task: StoredTask, folder: ProjectFolder, before: FolderScan, at: number): Promise<CommandOriginals> {
    justKept.delete(keyOf(task))
    const originals = await originalShelf.refresh(task, folder, before)
    await releaseOriginals(task, true, originals)
    justKept.set(keyOf(task), { at, before, originals })
    return originals
  }

  /** 任务还在做就留着最近一份给下一条命令用；还没核对完的命令，它们那几份不能收。 */
  async function releaseOriginals(task: StoredTask, keepLatest: boolean, current?: CommandOriginals): Promise<void> {
    await originalShelf.release(task, keepLatest, heldCopies(task, current))
  }

  /** 还没跑完的命令撤销时要用的那几份。 */
  function heldCopies(task: StoredTask, current?: CommandOriginals): ReadonlySet<string> {
    const held = [...commands.values()].filter((command) => command.task === task).flatMap(({ originals, group }) => [
      ...originals.copies.values(), ...group.originals.copies.values(), ...[...group.settled.values()].flatMap(({ copy }) => copy ?? []),
    ])
    return new Set([...held, ...current?.copies.values() ?? []].map(({ copyId }) => copyId))
  }

  function runningCommand(task: StoredTask): RunningCommand | undefined {
    return [...commands.values()].find((command) => command.task === task && command.group.before.complete)
  }

  /** 这个文件在这一组命令开始前是什么样。 */
  function startOf({ before, originals, settled }: CommandGroup, relative: string): FileStart {
    return settled.get(relative) ?? { existed: before.files.has(relative), copy: originals.copies.get(relative) ?? null }
  }

  /** 命令还没结束，扫描结果还没登记。写入前就要用这一组的起点，不能把中间稿当成原件。 */
  function startBeforeTool(task: StoredTask, file: FolderFile, group: CommandGroup): FileStart | undefined {
    // 移走的原件归移动那一项，新建同名文件不能再把它领走。
    if (task.changes.some((item) => item.status !== 'rolled-back' && !item.supersededBy
      && item.originalPath === file.relative && item.currentPath && item.currentPath !== file.relative)) return
    const start = startOf(group, file.relative)
    // scanFolder 跳过的位置，清单里没有不代表原先不存在。
    if (!start.existed && (/(^|\/)(\.git|node_modules)\//.test(file.key) || /(^|\/)(\.ds_store|thumbs\.db)$/i.test(file.key))) return
    if (!start.existed && process.platform !== 'linux') {
      for (const relative of group.before.files.keys()) {
        if (fileKey(relative) === file.key && resolveFolderFile(task.folder, relative).relative !== relative) throw new FolderFileError('unsafe-path')
      }
    }
    return start
  }

  /** 等客户选的时候命令可能先结束。即便最后没扫完，或文件大小和时间都没变，也不能忘掉已经看到的改动。 */
  async function rememberBeforeChoice(task: StoredTask, command: RunningCommand, change: StoredChange): Promise<void> {
    if (await currentTask(task.taskId) !== task || task.status !== 'running') throw new FileChangedError()
    task.changes = [...task.changes, { ...change, ...command.by, source: 'command-diff-scan' }]
    noteRewrite(task, [fileKey(shownPath(change))])
    await save(task)
  }

  function timestamp(): string {
    return now().toISOString()
  }

  function emit(event: TaskRollbackDomainEvent): void {
    if (event.type !== 'account-scope-reset' && options.getLease()?.sessionRevision !== event.sessionRevision) return
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 一个界面出错不能挡住文件退回。
      }
    }
  }

  async function save(task: StoredTask): Promise<void> {
    task.updatedAt = timestamp()
    await store.save(task)
    versions.set(keyOf(task), (versions.get(keyOf(task)) ?? 0) + 1)
  }

  async function announce(task: StoredTask): Promise<void> {
    const lease = options.getLease()
    if (!lease || lease.siteId !== task.owner.siteId || lease.userId !== task.owner.userId || listeners.size === 0) return
    emit({ type: 'task-updated', sessionRevision: lease.sessionRevision, snapshot: await buildSnapshot(task) })
  }

  function forgetTask(key: string): void {
    const [owner, taskId] = key.split('/')
    if (owner && taskId) owners.get(owner)?.delete(taskId)
  }

  async function tasksOf(owner: TaskOwner): Promise<Map<string, StoredTask>> {
    const ownerKey = `${owner.siteId}-${owner.userId}`
    const known = owners.get(ownerKey)
    if (known) return known
    const loaded = await store.load({ siteId: owner.siteId, userId: owner.userId })
    const tasks = new Map(loaded.map((task) => [task.taskId, task]))
    for (const task of loaded) {
      skipped.delete(keyOf(task))
      await recover(task, tasks)
    }
    owners.set(ownerKey, tasks)
    return tasks
  }

  async function currentTask(taskId: string): Promise<StoredTask | null> {
    const lease = options.getLease()
    return lease ? (await tasksOf(lease)).get(taskId) ?? null : null
  }

  async function requireTask(taskId: string): Promise<StoredTask> {
    const task = await currentTask(taskId)
    if (!task) throw new Error('没有找到这个任务的文件记录')
    return task
  }

  /**
   * Closing the books must not depend on who is signed in by then: a login can run out
   * in the middle of the work. This only finds tasks that were already opened here, and
   * is only for recording what happened, never for allowing a new write or command.
   */
  async function requireOpenedTask(taskId: string): Promise<StoredTask> {
    const opened = [...owners.values()].flatMap((tasks) => tasks.get(taskId) ?? [])
    return opened.find((task) => running.has(keyOf(task))) ?? await currentTask(taskId) ?? opened[0] ?? await requireTask(taskId)
  }

  /** 上次没正常收尾的：文件以磁盘上现在的样子为准，什么都不替客户改。 */
  async function recover(task: StoredTask, tasks: ReadonlyMap<string, StoredTask>): Promise<void> {
    let changed = false
    for (const rollback of task.rollbacks) rollback.rewritten ??= inferRewrite(task, rollback)
    if (task.status === 'running') {
      if (task.uncheckedCommands > 0) await invalidateUnchecked(task, tasks)
      await store.dropUnreferencedCopies(task).catch(() => undefined)
      task.status = 'interrupted'
      task.interruptionReason = 'app-crash-or-power-loss'
      changed = true
    }
    for (const review of task.reviews) {
      if (review.verdict !== 'pending' && review.verdict !== 'running') continue
      task.reviews = task.reviews.map((item) => item === review ? { ...item, verdict: 'stopped', reason: '软件关闭，检查没有完成。', completedAt: timestamp() } : item)
      changed = true
    }
    let folder: ProjectFolder | null = null
    try {
      folder = reopenProjectFolder(task.folder)
    } catch {
      // 移动硬盘没插、文件夹被移走：留着没核对的记号，下次再看。
    }
    if (folder) {
      if (await recoverWrites(task, folder)) changed = true
      for (const rollback of task.rollbacks) {
        for (const file of rollback.files) {
          if (file.state !== 'pending' && file.state !== 'undo-pending') continue
          const change = task.changes.find(({ changeId }) => changeId === file.changeId)
          if (file.state === 'undo-pending') {
            const restored = change && await isRestored(folder, change, file).catch(() => false)
            file.state = restored ? 'undone' : 'done'
            rollback.undoFailed = rollback.undoFailed.filter((item) => item.fileChangeId !== file.changeId)
            if (change && restored) {
              change.status = 'restored-after-undo'
              await markSuperseded(file, null, tasks)
            } else if (change) {
              rollback.undoFailed.push(describeFailure(change, 'other', '软件关闭，未能确认此文件已恢复。请核对后重试。', true))
            }
            changed = true
            continue
          }
          const done = change !== undefined && await isApplied(folder, change, file).catch(() => false)
          file.state = done ? 'done' : 'failed'
          if (change && done) {
            change.status = 'rolled-back'
            await markSuperseded(file, rollback.rollbackId, tasks)
          }
          if (change && !done) rollback.failed.push(describeFailure(change, 'other', '软件关闭，此文件没有撤销。', true))
          changed = true
        }
      }
    }
    if (changed) await store.save(task)
  }

  /** 停下时盘不在，插回以后再核对。只补文件记录，不重跑会打断当前任务和检查的启动恢复。 */
  async function recoverWrites(task: StoredTask, folder: ProjectFolder): Promise<boolean> {
    if (task.status === 'running' || stillWriting.has(task.taskId) || !task.changes.some((change) => change.pending)) return false
    let changed = false
    for (const change of [...task.changes]) {
      if (!change.pending) continue
      const relative = shownPath(change)
      try {
        await observe(folder, task, change)
      } catch {
        continue
      }
      attempts.delete(change.changeId)
      change.uncertain = true
      await discardIfUnchanged(task, change, relative)
      changed = true
    }
    return changed
  }

  async function isRestored(folder: ProjectFolder, change: StoredChange, file: StoredRollbackFile): Promise<boolean> {
    if (file.moved) return await matches(folder, file.moved.from, change.after) && await matches(folder, file.moved.to, null)
    for (const step of file.steps) if (!await matches(folder, step.path, step.saved)) return false
    return true
  }

  async function isApplied(folder: ProjectFolder, change: StoredChange, file: StoredRollbackFile): Promise<boolean> {
    if (file.moved) {
      return await matches(folder, file.moved.to, change.after) && await matches(folder, file.moved.from, null)
    }
    for (const step of file.steps) if (!await matches(folder, step.path, step.target)) return false
    return true
  }

  function matches(folder: ProjectFolder, relative: string, expected: FileFingerprint | null): Promise<boolean> {
    return matchesFingerprint(resolveFolderFile(folder, relative).absolute, expected, limits.maxSingleFileBytes)
  }

  function inspect(file: FolderFile): Promise<FileFingerprint | null> {
    return fingerprintFile(file.absolute, limits.maxSingleFileBytes)
  }

  /** 照磁盘上现在的样子，更新这个文件“后来什么样”。 */
  async function observe(folder: ProjectFolder, task: StoredTask, change: StoredChange): Promise<void> {
    const destination = change.pending?.destination ?? null
    const current = resolveFolderFile(folder, shownPath(change))
    const moved = destination === null ? null : resolveFolderFile(folder, destination)
    const atDestination = moved ? await inspect(moved) : null
    const found = moved && atDestination ? moved : current
    const after = atDestination ?? await inspect(current)
    const contentChanged = !sameContent(change.after, after)
    if (found.key !== current.key || contentChanged) noteRewrite(task, [current.key, found.key], change.changeId)
    // 移动只认得出位置，不能把挪走前或挪动时客户存的内容算给 AI。再挪一次也不能消掉提醒。
    change.uncertain = destination !== null && (change.uncertain || contentChanged)
    change.after = after
    change.currentPath = change.after ? found.relative : null
    change.pending = null
    change.updatedAt = timestamp()
    task.changes = [...task.changes]
  }

  /**
   * The customer agreed to lose their own edit, but then nothing was written. Recording what is
   * on disk as the AI's version would let the next write replace that edit without asking.
   */
  async function settle(folder: ProjectFolder, task: StoredTask, change: StoredChange): Promise<boolean> {
    const attempt = attempts.get(change.changeId)
    attempts.delete(change.changeId)
    if (attempt && change.pending?.destination === null && versionOf(await inspect(resolveFolderFile(folder, shownPath(change)))) === attempt.version) {
      const unused = change.copy
      Object.assign(change, attempt.previous)
      if (unused && unused.copyId !== change.copy?.copyId) await store.dropCopies(task, [unused]).catch(() => undefined)
      return false
    }
    const relative = shownPath(change)
    await observe(folder, task, change)
    await discardIfUnchanged(task, change, relative)
    return task.changes.includes(change)
  }

  async function discardIfUnchanged(task: StoredTask, change: StoredChange, relative: string): Promise<void> {
    const neverExisted = change.originalPath === null && change.currentPath === null
    const unchanged = describeOperation(change) === 'modified' && sameContent(change.before, change.after)
    const referenced = task.rollbacks.some(({ files }) => files.some(({ changeId }) => changeId === change.changeId))
    if (referenced || !neverExisted && !unchanged) return
    task.changes = task.changes.filter((item) => item !== change)
    const { copy } = change
    const group = runningCommand(task)?.group
    // 还没跑完的命令可能再改一次这个文件，那时还要靠这一份原件。
    if (group && (change.source === 'command-diff-scan' || group.earlierChanges.has(change.changeId)
      || copy && startOf(group, relative).copy?.copyId === copy.copyId)) {
      group.settled.set(relative, { existed: change.originalPath !== null, copy })
      if (copy) originalShelf.takeBack(task, copy)
      return
    }
    if (copy) await store.dropCopies(task, [copy]).catch(() => undefined)
  }

  function describeFailure(change: StoredChange, reasonCode: TaskRollbackFailureReason, reasonMessage: string, retryable: boolean): TaskRollbackFailedFile {
    const relativeLocation = shownPath(change)
    return { fileChangeId: change.changeId, displayName: path.posix.basename(relativeLocation), relativeLocation, reasonCode, reasonMessage, retryable }
  }

  function explainFailure(change: StoredChange, error: unknown, folder: ProjectFolder): TaskRollbackFailedFile {
    if (error instanceof UnrecoverableFileError) return describeFailure(change, 'other', error.message, false)
    if (error instanceof CopySpaceError) return describeFailure(change, 'insufficient-space', '保存原文件的空间不足，文件没有改动。', true)
    if (error instanceof FileChangedError || error instanceof SourceChangedError) return describeFailure(change, 'other', '文件刚刚有变化，请重新确认后重试。', true)
    if (error instanceof FolderFileError) return describeFailure(change, 'other', '文件的位置已经变化，无法处理。', true)
    const reason = classifyFileFailure(error, path.join(folder.real, shownPath(change)))
    return describeFailure(change, reason, failureMessages[reason], true)
  }

  /** 两组可以各选上下级的文件夹，同一个文件要按完整位置认，不能按各自文件夹里的位置认。 */
  function locationKey(folder: StoredTask['folder'], relative: string): string {
    return path.join(folder.real, relative)
  }

  /** 命令能改到目录下别的任务的文件，不能拿半张清单去猜哪些没动。 */
  async function invalidateUnchecked(task: StoredTask, tasks: ReadonlyMap<string, StoredTask>): Promise<void> {
    const root = fileKey(path.join(task.folder.real, path.sep))
    for (const other of tasks.values()) {
      let invalidated = false
      for (const rollback of other.rollbacks) {
        if (rollback.unchecked || rollback.rewritten || !rollback.files.some(({ state }) => state === 'done')) continue
        const overlaps = rollback.files.some((file) => {
          if (file.state === 'failed' || file.state === 'pending') return false
          return rollbackPaths(file).some((relative) => fileKey(locationKey(other.folder, relative)).startsWith(root))
        })
        if (overlaps) {
          rollback.unchecked = true
          invalidated = true
        }
      }
      if (invalidated) {
        await save(other)
        if (other !== task && owners.has(`${task.owner.siteId}-${task.owner.userId}`)) await announce(other)
      }
    }
  }

  async function laterEdits(task: StoredTask, change: StoredChange): Promise<ReadonlyArray<{ readonly task: StoredTask; readonly change: StoredChange }>> {
    const keys = new Set(changePaths(change).map((value) => locationKey(task.folder, value)))
    const later: { task: StoredTask; change: StoredChange }[] = []
    for (const other of (await tasksOf(task.owner)).values()) {
      if (other === task) continue
      for (const item of other.changes) {
        if (item.operation !== null || item.status === 'rolled-back' || item.supersededBy !== null || item.updatedAt <= change.updatedAt) continue
        if (changePaths(item).some((value) => keys.has(locationKey(other.folder, value)))) later.push({ task: other, change: item })
      }
    }
    return later
  }

  /** 磁盘上的既不是 AI 改完的样子，也不是原来的样子，那就是客户后来动过。 */
  async function wasEdited(folder: ProjectFolder, task: StoredTask, change: StoredChange, later: Awaited<ReturnType<typeof laterEdits>>): Promise<boolean> {
    for (const relative of changePaths(change)) {
      const accepted = [expectedAt(change, relative), originalAt(change, relative), ...later.flatMap((item) => changePaths(item.change).filter((value) => locationKey(item.task.folder, value) === locationKey(folder, relative)).map((value) => expectedAt(item.change, value)))]
      const occupant = occupyingChange(task, change)
      if (occupant && !occupant.uncertain && !occupant.pending && relative === change.originalPath) accepted.push(occupant.after)
      let known = false
      for (const fingerprint of accepted) {
        if (await matches(folder, relative, fingerprint)) {
          known = true
          break
        }
      }
      if (!known) return true
    }
    return false
  }

  interface AppliedFile {
    file: StoredRollbackFile
    owners: ReadonlyMap<string, StoredRollbackFile>
  }

  async function countEditsAfterRollback(folder: ProjectFolder, change: StoredChange, { file, owners }: AppliedFile): Promise<number> {
    // 一个位置只算在最后把文件放到这里的那一项上，不能再算成同名新文件的修改。
    const owns = (relative: string) => owners.get(relative) === file
    let count = 0
    if (file.moved) {
      if (await isRestored(folder, change, file)) return 0
      if (owns(file.moved.to) && !await matches(folder, file.moved.to, change.after)) count += 1
      if (owns(file.moved.from) && !await matches(folder, file.moved.from, null)) count += 1
      return count
    }
    for (const step of file.steps) {
      if (owns(step.path) && !await matches(folder, step.path, step.target) && !await matches(folder, step.path, step.saved)) count += 1
    }
    return count
  }

  /** 正在做的别的任务也在改这个文件：这时动它，那边的 AI 会拿着变了的内容接着写。 */
  async function isUsedByRunningTask(task: StoredTask, change: StoredChange): Promise<boolean> {
    const keys = new Set(changePaths(change).map((value) => fileKey(locationKey(task.folder, value))))
    for (const other of (await tasksOf(task.owner)).values()) {
      if (other === task || other.status !== 'running' && !stillWriting.has(other.taskId)) continue
      if (other.changes.some((item) => item.operation === null && item.status !== 'rolled-back' && item.supersededBy === null && changePaths(item).some((value) => keys.has(fileKey(locationKey(other.folder, value)))))) return true
    }
    return false
  }

  async function readVersion(folder: ProjectFolder, change: StoredChange): Promise<string> {
    const versions: string[] = []
    for (const relative of changePaths(change)) {
      try {
        versions.push(versionOf(await inspect(resolveFolderFile(folder, relative))))
      } catch {
        // 读不了的照样往下走，写之前那一道会拒绝并说明原因。
        versions.push('unreadable')
      }
    }
    return versions.join('|')
  }

  /** 副本可能已清理，或只剩一个同样大小的文件。只有内容仍对得上，才算留住了原件。 */
  async function hasOriginalCopy(task: StoredTask, change: StoredChange): Promise<boolean> {
    if (!change.copy || !change.before?.sha256) return false
    return matchesFingerprint(store.copyPath(task, change.copy), change.before, limits.maxSingleFileBytes).catch(() => false)
  }

  async function findBlock(task: StoredTask, change: StoredChange, folder: ProjectFolder): Promise<readonly [TaskRollbackBlockReason, string] | null> {
    if (change.operation !== null) return ['ran-by-command', commandOriginalMissingNotice]
    if (task.status === 'running') return ['task-still-running', '任务仍在进行，请等待完成或停止后再撤销。']
    if (stillWriting.has(task.taskId)) return ['task-still-running', stillWritingMessage]
    if (change.pending) return ['backup-missing-or-expired', '未能核对此文件，请检查文件夹后重试。']
    if (change.status === 'rolled-back') return ['already-rolled-back', '已撤销，可以恢复。']
    if (change.supersededBy !== null) return ['already-rolled-back', '已随更早的修改一起撤销。']
    if (await isUsedByRunningTask(task, change)) return ['task-still-running', '另一个任务正在修改此文件，请等待完成或停止后再撤销。']
    if (change.oversized) return ['oversized-without-backup', TASK_ROLLBACK_OVERSIZED_NOTICE]
    try {
      for (const relative of changePaths(change)) resolveRecordedFile(folder, relative)
    } catch (error) {
      if (error instanceof FileChangedError) return ['backup-missing-or-expired', '文件名已变化，无法确认原文件的位置，请还原文件名后重试。']
      // 临时占用等情况仍由写入前的检查处理，允许单独重试。
    }
    if (change.originalPath === null || isMoveOnly(change)) return null
    if (!await hasOriginalCopy(task, change)) return ['backup-missing-or-expired', '找不到可靠的原文件备份，无法撤销。']
    try {
      const current = await statFolderFile(resolveFolderFile(folder, change.originalPath).absolute)
      if (current && current.size > limits.maxSingleFileBytes) return ['oversized-without-backup', '现在的文件太大，撤销前无法先保存一份。']
    } catch {
      // 暂时读不到的仍可重试，真正替换前照常重新检查。
    }
    return null
  }

  async function recordSummary(task: StoredTask, rollback: StoredRollback, blocked = recycleBinRestrictions(rollback)): Promise<TaskRollbackRecordSummary> {
    if (rollback.rewritten) return toRecordSummary(task, rollback, rewrittenMessage)
    if (rollback.unchecked) return toRecordSummary(task, rollback, '命令执行后未能核对全部文件，无法恢复这次撤销。')
    let available = false
    for (const file of rollback.files) {
      if (file.state === 'undo-pending') return toRecordSummary(task, rollback, '未能确认上次恢复的结果，请接好原来的文件夹后重新打开星芒。')
      if (file.state !== 'done' || blocked.has(file)) continue
      for (const step of file.steps) {
        if (!step.saved || sameContent(step.saved, step.target)) continue
        if (!step.savedCopy || !await store.hasCopy(task, step.savedCopy)) return toRecordSummary(task, rollback, '保存的副本已丢失或不完整，无法恢复这次撤销。')
      }
      available = true
    }
    return toRecordSummary(task, rollback, !available && blocked.size ? recycleBinNotice : null)
  }

  async function buildItem(task: StoredTask, change: StoredChange, folder: ProjectFolder | null, applied: AppliedFile | string | undefined) {
    const block = folder ? await findBlock(task, change, folder) : ['backup-missing-or-expired', '找不到原来的文件夹，无法撤销。'] as const
    const later = change.operation === null ? await laterEdits(task, change) : []
    const settled = folder !== null && change.operation === null && change.pending === null
    const edited = settled && change.status !== 'rolled-back' && change.supersededBy === null
      && (change.uncertain || await wasEdited(folder, task, change, later).catch(() => true))
    const editCount = settled && typeof applied === 'object' ? await countEditsAfterRollback(folder, change, applied).catch(() => 1) : 0
    const relativeLocation = shownPath(change)
    const operation = describeOperation(change)
    const subsequentAiEdits: TaskFileSubsequentEdit[] = later.map((item) => ({
      laterTaskId: item.task.taskId,
      providerId: item.change.providerId,
      providerDisplayName: item.change.providerName,
      operation: describeOperation(item.change),
      changedAt: item.change.updatedAt,
    }))
    const item: TaskRollbackFileItem = {
      fileChangeId: change.changeId,
      displayName: path.posix.basename(relativeLocation),
      relativeLocation,
      previousRelativeLocation: operation === 'moved' ? change.originalPath : null,
      operation,
      executedByProviderId: change.providerId,
      executedByDisplayName: change.providerName,
      changeSource: change.source,
      canRollback: block === null,
      cannotRollbackCode: block?.[0] ?? null,
      cannotRollbackReason: typeof applied === 'string' && block?.[0] === 'already-rolled-back' ? applied : block?.[1] ?? null,
      modifiedByCustomerAfterTask: edited,
      customerModifiedNotice: !edited ? null : change.uncertain && task.interruptionReason === 'app-crash-or-power-loss' ? '软件曾意外关闭，无法确认此文件是否改完' : '完成后您修改过此文件',
      modifiedByCustomerAfterRollback: editCount > 0,
      customerModifiedAfterRollbackNotice: editCount > 0 ? '撤销后您修改过此文件' : null,
      subsequentAiEdits,
      oversizedBackupSkipped: change.oversized,
      sizeBytes: (change.after ?? change.before)?.size ?? null,
      rollbackStatus: change.status,
      updatedAt: change.updatedAt,
    }
    return { item, editCount }
  }

  function openFolder(task: StoredTask): ProjectFolder | null {
    try {
      return reopenProjectFolder(task.folder)
    } catch {
      return null
    }
  }

  async function buildItems(task: StoredTask, history?: ReadonlyArray<TaskRollbackRecordSummary>) {
    const folder = openFolder(task)
    if (folder && await recoverWrites(task, folder)) await save(task)
    const items: TaskRollbackFileItem[] = []
    const editCounts = new Map<string, number>()
    const applied = new Map<string, AppliedFile | string>()
    for (const [index, rollback] of task.rollbacks.entries()) {
      const blocked = recycleBinRestrictions(rollback)
      const summary = history?.[index] ?? await recordSummary(task, rollback, blocked)
      const owners = new Map<string, StoredRollbackFile>()
      for (const file of rollback.files) {
        if (file.state !== 'done' && file.state !== 'undo-pending' && file.state !== 'kept') continue
        // 选择保留后，原件仍占着这个位置，下一次点恢复时也一样。
        for (const relative of rollbackPaths(file)) owners.set(relative, file)
        if (file.state !== 'kept') applied.set(file.changeId, summary.undoUnavailableReason ?? blocked.get(file) ?? { file, owners })
      }
    }
    for (const change of task.changes) {
      // 新建以后又没了的，没有东西可列；撤销记录还指着它，所以留在盘上。
      if (change.operation === null && change.pending === null && changePaths(change).length === 0) continue
      // 答应了还没写的不列：列出来就等于说已经改了。
      if (change.pending !== null && (change.originalPath === null || change.after === null)) continue
      const { item, editCount } = await buildItem(task, change, folder, applied.get(change.changeId))
      items.push(item)
      if (editCount) editCounts.set(change.changeId, editCount)
    }
    return { items, editCounts }
  }

  function summarize(task: StoredTask, files: ReadonlyArray<TaskRollbackFileItem>): TaskRollbackTaskSummary {
    const latest = task.reviews.at(-1) ?? null
    const rollbackableFileCount = files.filter(({ canRollback }) => canRollback).length
    return {
      taskId: task.taskId,
      projectId: task.projectId,
      conversationId: task.conversationId,
      owner: task.owner,
      title: task.title,
      executedByProviderId: task.providerId,
      executedByDisplayName: task.providerName,
      taskStatus: task.status,
      changedFileCount: files.length,
      rollbackableFileCount,
      hasCustomerEditsAfterTask: files.some(({ modifiedByCustomerAfterTask }) => modifiedByCustomerAfterTask),
      ranCommands: task.commandCount > 0,
      interrupted: task.status === 'interrupted',
      interruptionSummary: task.status === 'interrupted' ? summarizeProgress(task).summary : null,
      canRollbackWholeTask: task.status !== 'running' && rollbackableFileCount > 0,
      latestReviewVerdict: latest?.verdict ?? null,
      latestReviewerDisplayName: latest?.reviewerDisplayName ?? null,
      updatedAt: task.updatedAt,
    }
  }

  async function buildSnapshot(task: StoredTask): Promise<TaskRollbackSnapshot> {
    const rollbackHistory: TaskRollbackRecordSummary[] = []
    for (const rollback of task.rollbacks) rollbackHistory.push(await recordSummary(task, rollback))
    const { items: files } = await buildItems(task, rollbackHistory)
    const summary = summarize(task, files)
    return structuredClone({
      ...summary,
      interruptionProgress: summarizeProgress(task),
      commandSummary: summarizeCommands(task),
      files,
      nonRollbackableExternalItems: task.external,
      wholeTaskCannotRollbackReason: summary.canRollbackWholeTask ? null : task.status === 'running' ? '任务仍在进行，请等待完成或停止后再撤销。' : describeNothingToRollBack(files),
      rollbackHistory,
      latestReview: task.reviews.at(-1) ?? null,
      reviews: task.reviews,
    })
  }

  async function access(input: unknown): Promise<{ readonly ok: true; readonly lease: UiAccountLease; readonly task: StoredTask } | { readonly ok: false; readonly refusal: Refusal }> {
    const lease = options.getLease()
    if (!lease) return { ok: false, refusal: refuse('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' }) }
    const taskId = typeof input === 'object' && input !== null && 'taskId' in input ? input.taskId : null
    if (!isStorableIdentifier(taskId)) return { ok: false, refusal: refuse('INVALID_INPUT', '操作未完成，请重试。') }
    const task = (await tasksOf(lease)).get(taskId)
    if (task) return { ok: true, lease, task }
    const reason = skipped.get(taskKey(lease, taskId))
    if (reason) return { ok: false, refusal: refuse('TASK_NOT_FOUND', reason, { actionHint: 'restart-app' }) }
    return { ok: false, refusal: refuse('TASK_NOT_FOUND', '没有找到这次任务的记录。') }
  }

  async function keepCurrent(task: StoredTask, folder: ProjectFolder, relative: string, target: FileFingerprint | null): Promise<StoredPathStep> {
    const file = resolveFolderFile(folder, relative)
    const saved = await inspect(file)
    if (!saved || sameContent(saved, target)) return { path: file.relative, saved, savedCopy: null, target }
    if (saved.size > limits.maxSingleFileBytes) {
      // Going to the recycle bin keeps the file by itself. Overwriting it would not.
      if (target === null) return { path: file.relative, saved, savedCopy: null, target }
      throw new UnrecoverableFileError('文件太大，撤销前无法先保存一份。')
    }
    return { path: file.relative, saved, savedCopy: await store.keepCopy(task, file.absolute, isProtected), target }
  }

  /** 撤销这一项之前要另存多少。算不出来的先当 0，真要存的时候会照实报出来。 */
  async function sizeToKeep(task: StoredTask, folder: ProjectFolder, change: StoredChange): Promise<number> {
    if (isMoveOnly(change)) return 0
    let bytes = 0
    for (const relative of changePaths(change)) {
      if (relative === change.originalPath && occupyingChange(task, change)) continue
      const saved = await inspect(resolveFolderFile(folder, relative)).catch(() => null)
      if (saved && saved.size <= limits.maxSingleFileBytes && !sameContent(saved, originalAt(change, relative))) bytes += saved.size
    }
    return bytes
  }

  /** 每一项都先留好一份再一起动手。放不下就整次不做，已经留的也收走。 */
  async function planRollback(task: StoredTask, folder: ProjectFolder, changes: ReadonlyArray<StoredChange>, rollback: StoredRollback): Promise<void> {
    const kept = new Set(task.rollbacks.flatMap(({ files }) => files.flatMap(({ steps }) => steps.flatMap(({ savedCopy }) => savedCopy ? [savedCopy.copyId] : []))))
    let bytes = 0
    for (const change of changes) bytes += await sizeToKeep(task, folder, change).catch(() => 0)
    await store.makeRoom(bytes, isProtected)
    for (const change of changes) {
      try {
        rollback.files.push(await planFile(task, folder, change))
      } catch (error) {
        if (error instanceof CopySpaceError) {
          const unused = rollback.files.flatMap(({ steps }) => steps.flatMap(({ savedCopy }) => savedCopy && !kept.has(savedCopy.copyId) ? [savedCopy] : []))
          await store.dropCopies(task, unused).catch(() => undefined)
          throw error
        }
        rollback.failed.push(explainFailure(change, error, folder))
      }
    }
  }

  function describeNoRoom(fileCount: number): string {
    const advice = running.size > 0 ? '请等其他任务完成后重试。' : fileCount > 1 ? '请一次少选几个文件。' : '请先把现在的文件移到其他位置，再撤销。'
    return `保存原文件的空间不足，文件没有改动。${advice}`
  }

  /** 动手前先把现在的样子留一份。上一次做了一半的，已经放好的那几处沿用上一次留的。 */
  async function planFile(task: StoredTask, folder: ProjectFolder, change: StoredChange): Promise<StoredRollbackFile> {
    const superseded = (await laterEdits(task, change)).map((item) => ({ taskId: item.task.taskId, changeId: item.change.changeId }))
    const base = { changeId: change.changeId, superseded, state: 'pending' as const }
    if (isMoveOnly(change) && change.originalPath !== null && change.currentPath !== null) {
      return { ...base, moved: { from: change.currentPath, to: change.originalPath }, steps: [], recycled: false }
    }
    const previous = task.rollbacks.flatMap(({ files }) => files).filter(({ changeId, state }) => changeId === change.changeId && state === 'failed').at(-1)
    const steps: StoredPathStep[] = []
    for (const relative of changePaths(change)) {
      const target = originalAt(change, relative)
      if (relative === change.originalPath && occupyingChange(task, change)) {
        // 同名的新文件由它自己的那一项留副本，轮到原件时这里应该已是空的。
        steps.push({ path: relative, saved: null, savedCopy: null, target })
        continue
      }
      const earlier = previous?.steps.find((step) => step.path === relative)
      steps.push(earlier && await matches(folder, relative, target) ? earlier : await keepCurrent(task, folder, relative, target))
    }
    return { ...base, moved: null, steps, recycled: change.originalPath === null }
  }

  async function applyFile(task: StoredTask, folder: ProjectFolder, change: StoredChange, file: StoredRollbackFile): Promise<void> {
    if (file.moved) {
      const from = resolveRecordedFile(folder, file.moved.from)
      const current = await inspect(from)
      if (!current) throw new UnrecoverableFileError('文件已不在原来的位置，无法移回。')
      const to = resolveRecordedFile(folder, file.moved.to)
      if (await statFolderFile(to.absolute)) throw new UnrecoverableFileError('原来的位置已有同名文件，无法移回。')
      await moveFile(folder, from, to, current)
      return
    }
    for (const step of file.steps) {
      const target = resolveRecordedFile(folder, step.path)
      const current = await inspect(target)
      if (sameContent(current, step.target)) continue
      if (!sameContent(current, step.saved)) throw new FileChangedError()
      if (!step.target) {
        if (current) await moveToRecycleBin(folder, target, current, options.trashItem)
        continue
      }
      if (!change.copy) throw new UnrecoverableFileError('保存的原文件已清理，无法撤销。')
      await placeCopy({ folder, target, copyPath: store.copyPath(task, change.copy), original: step.target, current, maximumBytes: limits.maxSingleFileBytes })
    }
  }

  async function restoreVersions(folder: ProjectFolder, files: readonly StoredRollbackFile[]): Promise<Map<string, string>> {
    const seen = new Map<string, string>()
    for (const file of files) {
      for (const relative of rollbackPaths(file)) {
        if (seen.has(relative)) continue
        try {
          seen.set(relative, versionOf(await inspect(resolveFolderFile(folder, relative))))
        } catch {
          seen.set(relative, 'unreadable')
        }
      }
    }
    return seen
  }

  async function undoFile(task: StoredTask, folder: ProjectFolder, change: StoredChange, file: StoredRollbackFile, seen: Map<string, string>): Promise<void> {
    async function checked(target: FolderFile): Promise<FileFingerprint | null> {
      const current = await inspect(target)
      if (versionOf(current) !== seen.get(target.relative)) throw new FileChangedError()
      return current
    }
    if (file.moved) {
      const back = resolveRecordedFile(folder, file.moved.to)
      const current = await checked(back)
      const destination = resolveRecordedFile(folder, file.moved.from)
      if (!current) {
        if (await matches(folder, file.moved.from, change.after)) return
        throw new UnrecoverableFileError('文件已不在原来的位置，无法恢复。')
      }
      if (await statFolderFile(destination.absolute)) throw new UnrecoverableFileError('恢复的位置已有同名文件，无法恢复。')
      await moveFile(folder, back, destination, current)
      seen.set(back.relative, versionOf(null))
      seen.set(destination.relative, versionOf(current))
      return
    }
    for (const step of [...file.steps].reverse()) {
      const target = resolveRecordedFile(folder, step.path)
      let current = await checked(target)
      if (sameContent(current, step.saved)) continue
      if (step.saved && !step.savedCopy) throw new UnrecoverableFileError('没有可用的副本，请检查回收站。')
      // The customer's own later version has no copy anywhere, so it goes to the recycle
      // bin instead of being overwritten.
      if (current && (!step.saved || !sameContent(current, step.target))) {
        if (step.saved && step.savedCopy) {
          if (!await matchesFingerprint(store.copyPath(task, step.savedCopy), step.saved, limits.maxSingleFileBytes)) {
            throw new UnrecoverableFileError('保存的副本已丢失或不完整，无法恢复。')
          }
          current = await checked(target)
          if (!current) throw new FileChangedError()
        }
        await moveToRecycleBin(folder, target, current, options.trashItem)
        current = null
      }
      if (step.saved && step.savedCopy) {
        await placeCopy({ folder, target, copyPath: store.copyPath(task, step.savedCopy), original: step.saved, current, maximumBytes: limits.maxSingleFileBytes })
      }
      seen.set(target.relative, versionOf(step.saved))
    }
  }

  async function markSuperseded(file: StoredRollbackFile, rollbackId: string | null, tasks: ReadonlyMap<string, StoredTask>): Promise<void> {
    for (const { taskId, changeId } of file.superseded) {
      const other = tasks.get(taskId)
      const change = other?.changes.find((item) => item.changeId === changeId)
      if (!other || !change) continue
      change.supersededBy = rollbackId
      await save(other)
    }
  }

  /** 命令前留过原样的，登记成平常的一条改动，能撤销也能恢复；没留下的只列出来。 */
  async function describeCommandChange(folder: ProjectFolder, item: FolderScanChange, group: CommandGroup, by: CommandRunner): Promise<StoredChange | null> {
    const { copy } = startOf(group, item.relative)
    const originalPath = item.operation === 'created' ? null : item.relative
    const base = {
      changeId: randomUUID(), originalPath, before: null, copy: null, after: null, pending: null, ...by, source: 'command-diff-scan',
      oversized: false, uncertain: false, supersededBy: null, status: 'active', updatedAt: timestamp(),
    } satisfies Partial<StoredChange>
    let after: FileFingerprint | null | undefined
    try {
      after = await inspect(resolveRecordedFile(folder, item.relative))
    } catch {
      // 换成了链接，或者暂时读不了：认不准现在是什么样，不能答应撤销。
    }
    if (after === undefined || item.operation !== 'created' && !copy) {
      return { ...base, currentPath: item.operation === 'deleted' ? null : item.relative, operation: item.operation }
    }
    // 对比完又没了的新文件、又变回原样的旧文件，没有东西可列。
    if (sameContent(copy?.fingerprint ?? null, after)) return null
    return { ...base, currentPath: after ? item.relative : null, before: copy?.fingerprint ?? null, copy, after, operation: null }
  }

  async function checkCommand(command: RunningCommand): Promise<CommandCheck> {
    const { task, before, originals, group } = command
    const folder = openFolder(task)
    const after = folder && before.complete ? await scanCommandFiles(folder, options.scanLimits ?? FOLDER_SCAN_LIMITS, group.before).catch(() => null) : null
    if (!folder || !after?.complete) {
      await invalidateUnchecked(task, await tasksOf(task.owner))
      await announce(task)
      return { complete: false, changed: [], contested: [] }
    }
    const checkedAt = commandClock += 1
    const tracked = new Map<string, StoredChange>()
    const elsewhere = new Set<string>()
    const unsettled = new Set<string>()
    for (const other of (await tasksOf(task.owner)).values()) {
      const home = other === task ? folder : openFolder(other)
      if (!home) continue
      for (const change of other.changes) {
        if (change.operation !== null || change.status === 'rolled-back') continue
        for (const relative of [...changePaths(change), ...change.pending?.destination ? [change.pending.destination] : []]) {
          const key = locationKey(other.folder, relative)
          if (change.pending !== null) unsettled.add(fileKey(key))
          else if (other === task) tracked.set(relative, change)
          else if (await matches(home, relative, expectedAt(change, relative)).catch(() => false)) elsewhere.add(key)
        }
      }
    }
    const items = [...compareScans(before, after)]
    const listedItems = new Set(items.map(({ relative }) => relative))
    for (const change of new Set(tracked.values())) {
      // 同一组里别的命令刚登记的，后来又变了，这一条自己前后比却看不出来：开始前没有，现在也没有。
      const relative = shownPath(change)
      if ((lastChecked.get(change) ?? 0) <= group.at || listedItems.has(relative) || await matches(folder, relative, change.after).catch(() => true)) continue
      const present = after.files.get(relative)
      items.push({ relative, operation: present ? 'modified' : 'deleted', sizeBytes: present?.size ?? null })
    }
    const changed: FolderScanChange[] = []
    const contested: string[] = []
    const untracked: FolderScanChange[] = []
    for (const item of items) {
      const key = locationKey(task.folder, item.relative)
      if (unsettled.has(fileKey(key))) {
        contested.push(item.relative)
        continue
      }
      if (elsewhere.has(key)) continue
      const change = tracked.get(item.relative)
      if (change && await matches(folder, item.relative, expectedAt(change, item.relative)).catch(() => false)) {
        // 工具等确认时先记下的，仍要让这次命令报告改动和检查文件占用。
        if (change.source === 'command-diff-scan' && change.uncertain && !lastChecked.has(change) && !group.earlierChanges.has(change.changeId)) changed.push(item)
        lastChecked.set(change, checkedAt)
        continue
      }
      const start = startOf(group, item.relative)
      // 只碰了一下时间，内容还是原来的。
      if (!change && start.copy && await matches(folder, item.relative, start.copy.fingerprint).catch(() => false)) continue
      // 前面的命令改过、这一条没再改的，照样要能撤销，但不算这一条改的。
      const own = group.before === before ? undefined : originals.copies.get(item.relative)
      if (change || !own || !await matches(folder, item.relative, own.fingerprint).catch(() => false)) changed.push(item)
      if (change) {
        // 扫描只知道命令期间内容变了，不能排除客户也按了保存。全是命令改出来的那种，
        // 上次核对以后一直有命令在跑，或者两条命令之间没人动过，就接着算命令的。
        const untouched = change.source === 'command-diff-scan' && !change.uncertain
          && ((lastChecked.get(change) ?? 0) > group.at
            || (start.copy ? sameContent(start.copy.fingerprint, change.after) : change.after === null && !start.existed))
        await observe(folder, task, change).catch(() => undefined)
        change.uncertain = !untouched
        lastChecked.set(change, checkedAt)
        await discardIfUnchanged(task, change, item.relative)
        continue
      }
      noteRewrite(task, [fileKey(item.relative)])
      // 前面的命令刚建、这一条又删掉的，跟开始前一样，没有东西可列。
      if (!start.existed && item.operation === 'deleted') continue
      untracked.push({ ...item, operation: start.existed ? item.operation === 'deleted' ? 'deleted' : 'modified' : 'created' })
    }
    // 新建的只要拿走，动过原件的才怕漏：名额不够时先记后一种。
    let listed = task.changes.filter(({ source }) => source === 'command-diff-scan').length
    let truncated = false
    for (const item of [...untracked.filter(({ operation }) => operation !== 'created'), ...untracked.filter(({ operation }) => operation === 'created')]) {
      const known = task.changes.find((entry) => entry.operation !== null && shownPath(entry) === item.relative)
      if (known) {
        known.operation = item.operation
        known.updatedAt = timestamp()
        continue
      }
      if (listed >= maximumCommandItems) {
        truncated = true
        continue
      }
      const change = await describeCommandChange(folder, item, group, command.by)
      if (!change) continue
      lastChecked.set(change, checkedAt)
      task.changes.push(change)
      listed += 1
    }
    if (!truncated) task.uncheckedCommands -= 1
    await save(task)
    await announce(task)
    return { complete: true, changed, contested, ...(truncated ? { truncated } : {}) }
  }

  const recorder: TaskChangeRecorder = {
    beginTask: (input) => enqueue(async () => {
      const lease = options.getLease()
      if (!lease) throw new Error('请先登录')
      if (!isStorableIdentifier(input.taskId)) throw new Error('任务编号无效')
      const tasks = await tasksOf(lease)
      if (tasks.has(input.taskId)) throw new Error('这个任务已经开始过')
      // 继续分工会给已过期的任务重建记录，不能把读不懂的那份也当成已过期。
      const reason = skipped.get(taskKey(lease, input.taskId))
      if (reason) throw new Error(reason)
      const task: StoredTask = {
        schemaVersion: 1,
        taskId: input.taskId,
        projectId: input.projectId,
        conversationId: input.conversationId,
        owner: { siteId: lease.siteId, userId: lease.userId },
        folder: openProjectFolder(input.folder),
        title: input.title,
        providerId: input.providerId,
        providerName: input.providerName,
        status: 'running',
        interruptionReason: null,
        completedSteps: 0,
        totalSteps: input.totalSteps ?? null,
        plannedFileCount: input.plannedFileCount ?? null,
        commandCount: 0,
        uncheckedCommands: 0,
        changes: [],
        external: [],
        rollbacks: [],
        reviews: [],
        updatedAt: timestamp(),
      }
      await save(task)
      tasks.set(task.taskId, task)
      running.add(keyOf(task))
      await announce(task)
    }),

    prepareWrite: (input) => enqueue(async (): Promise<PrepareWriteResult> => {
      const task = await currentTask(input.taskId)
      if (!task || task.status !== 'running') return { ok: false, reason: 'task-unavailable', customerMessage: '任务已停止，没有写入。' }
      const previous = structuredClone(task.changes)
      let copy: StoredCopy | null = null
      let attempt: WriteAttempt | null = null
      try {
        const folder = reopenProjectFolder(task.folder)
        const file = resolveFolderFile(folder, input.path)
        const destination = input.kind === 'move' ? resolveFolderFile(folder, input.destination ?? '') : null
        const stats = await statFolderFile(file.absolute)
        if (!stats && input.kind !== 'write') return { ok: false, reason: 'file-missing', customerMessage: '没有找到此文件。' }
        if (destination && destination.relative !== file.relative && await statFolderFile(destination.absolute)) {
          return { ok: false, reason: 'destination-exists', customerMessage: '目标位置已有同名文件。' }
        }
        const present = stats ? await inspect(file) : null
        if (stats && !present) throw new SourceChangedError()
        let change = task.changes.find((item) => item.operation === null && item.status !== 'rolled-back' && item.supersededBy === null && shownPath(item) === file.relative)
        const isNew = change === undefined
        const command = isNew ? runningCommand(task) : undefined
        const start = command && startBeforeTool(task, file, command.group)
        const needsBaseline = isNew && !start
        change ??= {
          changeId: randomUUID(),
          originalPath: (start?.existed ?? !!stats) ? file.relative : null,
          currentPath: file.relative,
          before: start?.copy?.fingerprint ?? null,
          copy: start?.copy ?? null,
          after: present,
          pending: null,
          providerId: input.providerId,
          providerName: input.providerName,
          source: input.source ?? 'ai-native-tool',
          operation: null,
          oversized: false,
          uncertain: !!start && !sameContent(start.copy?.fingerprint ?? null, present),
          supersededBy: null,
          status: 'active',
          updatedAt: timestamp(),
        }
        const version = versionOf(present)
        const protectedOriginal = !destination && await hasOriginalCopy(task, change)
        const needsOriginal = !destination && change.originalPath !== null && !protectedOriginal
        const tooLarge = needsOriginal && (change.oversized || (present?.size ?? 0) > limits.maxSingleFileBytes)
        // 纯移动后内容变了，或原件已被清理。中途版本只能在客户明确同意后当作新的起点。
        const needsNewBaseline = needsOriginal && !needsBaseline && !tooLarge && !sameContent(present, change.before)
        if (needsNewBaseline) {
          const currentVersion = `restart:${version}`
          if (input.customerAcceptedEdit !== currentVersion) {
            if (command) await rememberBeforeChoice(task, command, change)
            return {
              ok: false, reason: 'original-unavailable', currentVersion,
              customerMessage: '没有任务开始时的原文件备份，之前的改动无法撤销。继续后只能退回到现在的状态。',
            }
          }
          attempt = { version, previous: structuredClone(change) }
        } else if (!needsBaseline && present && !change.pending && (change.uncertain || !sameContent(present, change.after))) {
          if (destination) {
            // 移动本身不覆盖源文件内容。移动前发现的手改，核对新位置时也要认。
            change.uncertain = true
          } else if (!protectedOriginal || !sameContent(present, change.before)) {
            if (version !== input.customerAcceptedEdit) {
              if (command) await rememberBeforeChoice(task, command, change)
              return { ok: false, reason: 'edited-since', customerMessage: 'AI 改过之后，此文件又有新的改动。直接修改会覆盖这些改动，撤销时也找不回来。', currentVersion: version, hasOriginalCopy: protectedOriginal }
            }
            attempt = { version, previous: structuredClone(change) }
          }
        }
        if (tooLarge) {
          if (input.customerAcceptedNoCopy !== version) {
            return { ok: false, reason: 'too-large', customerMessage: TASK_ROLLBACK_OVERSIZED_NOTICE, sizeBytes: change.oversized ? change.before?.size : present?.size, currentVersion: version }
          }
          change.oversized = true
          change.copy = null
        } else if (needsOriginal && present) {
          copy = await store.keepCopy(task, file.absolute, isProtected)
          if (!sameContent(copy.fingerprint, present)) throw new SourceChangedError()
          change.copy = copy
        }
        if (needsBaseline || needsNewBaseline) {
          change.originalPath = present ? file.relative : null
          change.currentPath = file.relative
          change.before = copy?.fingerprint ?? present
          change.after = change.before
          change.copy = copy
        }
        if (isNew) task.changes = [...task.changes, change]
        change.pending = { destination: destination?.relative ?? null }
        if (attempt && change.uncertain) change.source = input.source ?? 'ai-native-tool'
        change.providerId = input.providerId
        change.providerName = input.providerName
        // Copying can take a while. An account switch in between means this write no
        // longer belongs to anyone who agreed to it.
        if (await currentTask(input.taskId) !== task || task.status !== 'running') throw new FileChangedError()
        await save(task)
        if (attempt) attempts.set(change.changeId, attempt)
        return { ok: true, changeId: change.changeId, relativeLocation: file.relative, hasCopy: change.originalPath === null || change.copy !== null || input.kind === 'move' }
      } catch (error) {
        task.changes = previous
        if (copy) await store.dropCopies(task, [copy]).catch(() => undefined)
        if (error instanceof FolderFileError) {
          const customerMessage = error.problem === 'outside-folder' ? '此文件不在所选文件夹内，没有写入。' : '无法确认此文件的位置，没有写入。'
          return { ok: false, reason: error.problem, customerMessage }
        }
        if (error instanceof CopySpaceError) return { ok: false, reason: 'copy-failed', customerMessage: '保存的原文件已达到 5 GB 上限，无法先保存原文件。请等其他任务完成后重试。' }
        if (error instanceof SourceChangedError || error instanceof FileChangedError) return { ok: false, reason: 'copy-failed', customerMessage: '文件正在变化，无法先保存原文件。请稍后重试。' }
        return { ok: false, reason: 'copy-failed', customerMessage: copyFailureMessages[classifyFileFailure(error)] }
      }
    }),

    settleWrite: (taskId, changeId) => enqueue(async () => {
      const task = await requireOpenedTask(taskId)
      const change = task.changes.find((item) => item.changeId === changeId)
      if (!change?.pending) return change !== undefined
      const written = await settle(reopenProjectFolder(task.folder), task, change)
      await save(task)
      await announce(task)
      return written
    }),

    keepOriginals: async (taskId) => {
      const task = await enqueue(() => requireTask(taskId))
      const folder = reopenProjectFolder(task.folder)
      const startedAt = Date.now()
      const scan = await scanCommandFiles(folder, options.scanLimits ?? FOLDER_SCAN_LIMITS)
      // 看文件夹的工夫任务可能已经结束，再留就没人来收了。
      const { complete, copies, missing } = await enqueue(async () => running.has(keyOf(task)) ? keepOriginals(task, folder, scan, startedAt) : noOriginals)
      return { complete, kept: copies.size, missing }
    },

    beginCommand: async (taskId, by) => {
      const task = await enqueue(async () => {
        const found = await requireTask(taskId)
        found.commandCount += 1
        found.uncheckedCommands += 1
        await save(found)
        return found
      })
      const folder = reopenProjectFolder(task.folder)
      const fresh = justKept.get(keyOf(task))
      const startedAt = Date.now()
      const recent = fresh && startedAt - fresh.at < justKeptMs ? fresh : null
      const before = recent?.before ?? await scanCommandFiles(folder, options.scanLimits ?? FOLDER_SCAN_LIMITS)
      const commandRunId = randomUUID()
      await enqueue(async () => {
        // 等着的时候别的命令又留过一份，这一份可能已经收走了。
        const originals = recent && justKept.get(keyOf(task)) === recent ? recent.originals : await keepOriginals(task, folder, before, startedAt)
        justKept.delete(keyOf(task))
        const group = runningCommand(task)?.group ?? { before, originals, at: commandClock += 1, earlierChanges: new Set(task.changes.map(({ changeId }) => changeId)), settled: new Map() }
        commands.set(commandRunId, { task, before, originals, group, by: by ?? { providerId: task.providerId, providerName: task.providerName } })
      })
      return commandRunId
    },

    finishCommand: (commandRunId) => enqueue(async (): Promise<CommandCheck> => {
      const command = commands.get(commandRunId)
      if (!command) throw new Error('没有找到这次命令')
      commands.delete(commandRunId)
      try {
        return await checkCommand(command)
      } finally {
        await releaseOriginals(command.task, running.has(keyOf(command.task)))
      }
    }),

    recordExternal: (taskId, item) => enqueue(async () => {
      const task = await requireOpenedTask(taskId)
      task.external.push({ itemId: randomUUID(), kind: item.kind, summary: item.summary, reason: item.kind === 'outside-folder' ? '不在所选文件夹内，无法撤销。' : '内容已经发出，无法撤销。' })
      await save(task)
      await announce(task)
    }),

    updateProgress: (taskId, completedSteps) => enqueue(async () => {
      const task = await requireOpenedTask(taskId)
      task.completedSteps = completedSteps
      await save(task)
    }),

    finishTask: (taskId, status, reason) => enqueue(async () => {
      const task = await requireOpenedTask(taskId)
      const folder = openFolder(task)
      for (const change of [...task.changes]) {
        if (!change.pending || !folder) continue
        await settle(folder, task, change).catch(() => undefined)
      }
      task.status = status
      task.interruptionReason = status === 'interrupted' ? reason ?? 'stopped-by-customer' : null
      running.delete(keyOf(task))
      justKept.delete(keyOf(task))
      await releaseOriginals(task, false)
      await save(task)
      await announce(task)
    }),

    setMayStillWrite(taskId, value) {
      if (value) stillWriting.add(taskId)
      else stillWriting.delete(taskId)
      // 能不能撤销跟着变了，打开着的画面要重新显示。
      void enqueue(async () => {
        const task = await currentTask(taskId)
        if (task) await announce(task)
      }).catch(() => undefined)
    },

    resumeTask: (taskId) => enqueue(async () => {
      const task = await currentTask(taskId)
      if (!task) return false
      if (task.changes.some((change) => change.pending)) {
        await recoverWrites(task, reopenProjectFolder(task.folder))
        if (task.changes.some((change) => change.pending)) throw new Error('还有文件未能核对，请检查文件夹后重试。')
      }
      task.status = 'running'
      task.interruptionReason = null
      await save(task)
      running.add(keyOf(task))
      await announce(task)
      return true
    }),

    recordReview: (taskId, review) => enqueue(async () => {
      const task = await requireOpenedTask(taskId)
      const index = task.reviews.findIndex(({ reviewId }) => reviewId === review.reviewId)
      // 客户已经停掉的，晚到的结论不能再把它改成通过。
      if (index >= 0 && task.reviews[index].verdict === 'stopped') return
      task.reviews = index >= 0 ? task.reviews.map((item, position) => position === index ? review : item) : [...task.reviews, review]
      await save(task)
      const lease = options.getLease()
      if (lease && lease.siteId === task.owner.siteId && lease.userId === task.owner.userId) emit({ type: 'review-updated', sessionRevision: lease.sessionRevision, taskId, review, snapshot: await buildSnapshot(task) })
    }),

    handleAccountChange() {
      previews.clear()
      candidates.clear()
      const lease = options.getLease()
      emit({ type: 'account-scope-reset', sessionRevision: lease?.sessionRevision ?? 0, lease })
    },

    prune: () => enqueue(async () => {
      const moment = now()
      const confirmed = canPrune(moment.getTime())
      const removed = await store.prune(moment, isProtected, confirmed ? 'remove' : 'check-only')
      for (const key of removed) {
        forgetTask(key)
        skipped.delete(key)
      }
      return confirmed ? undefined : cleanupRecheckMs
    }),
  }

  const domain: TaskRollbackDomainService = {
    listTasks: (input) => enqueue(async () => {
      const lease = options.getLease()
      if (!lease) return refuse('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
      const limit = input?.limit ?? 20
      const offset = input?.cursor === undefined ? 0 : /^\d{1,9}$/.test(input.cursor) ? Number(input.cursor) : -1
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || offset < 0) return refuse('INVALID_INPUT', '操作未完成，请重试。')
      const matching = [...(await tasksOf(lease)).values()]
        .filter((task) => (input?.projectId === undefined || task.projectId === input.projectId) && (input?.conversationId === undefined || task.conversationId === input.conversationId))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      const items: TaskRollbackTaskSummary[] = []
      for (const task of matching.slice(offset, offset + limit)) items.push(summarize(task, (await buildItems(task)).items))
      const hasMore = offset + limit < matching.length
      return { ok: true, data: { items, nextCursor: hasMore ? String(offset + limit) : null, hasMore } }
    }),

    getTaskSnapshot: (input) => enqueue(async () => {
      const found = await access(input)
      return found.ok ? { ok: true, data: await buildSnapshot(found.task) } : found.refusal
    }),

    previewRollback: (input) => enqueue(async () => {
      const found = await access(input)
      if (!found.ok) return found.refusal
      const { task, lease } = found
      const retryIds = parseIds(input.retryFileChangeIds)
      if (retryIds === null || !['whole-task', 'single-file', 'retry-failed'].includes(input.scope)) return refuse('INVALID_INPUT', '操作未完成，请重试。')
      if (task.status === 'running') return refuse('TASK_STILL_RUNNING', '任务仍在进行，请等待完成或停止后再撤销。')
      if (stillWriting.has(task.taskId)) return refuse('TASK_STILL_RUNNING', stillWritingMessage)
      const { items } = await buildItems(task)
      let targets = items
      if (input.scope === 'single-file') {
        targets = items.filter(({ fileChangeId }) => fileChangeId === input.fileChangeId)
        if (targets.length === 0) return refuse('FILE_CHANGE_NOT_FOUND', '没有找到此文件的修改记录。')
        if (!targets[0].canRollback) return refuse('FILE_NOT_ROLLBACKABLE', targets[0].cannotRollbackReason ?? '此文件无法撤销。')
      }
      if (input.scope === 'retry-failed') {
        const rollback = task.rollbacks.find(({ rollbackId }) => rollbackId === input.rollbackRecordId)
        if (!rollback) return refuse('ROLLBACK_RECORD_NOT_FOUND', '没有找到这次撤销的记录。')
        const retryable = new Set(rollback.failed.filter((file) => file.retryable).map(({ fileChangeId }) => fileChangeId))
        if (retryIds?.some((id) => !retryable.has(id))) return refuse('INVALID_INPUT', '操作未完成，请重试。')
        const wanted = new Set(retryIds ?? retryable)
        targets = items.filter(({ fileChangeId }) => wanted.has(fileChangeId))
      }
      const rollbackableFiles = targets.filter(({ canRollback }) => canRollback)
      if (rollbackableFiles.length === 0) return refuse('NOTHING_TO_ROLLBACK', describeNothingToRollBack(targets))
      const customerModifiedFiles = rollbackableFiles.filter(({ modifiedByCustomerAfterTask }) => modifiedByCustomerAfterTask)
      const cascadedLaterAiFiles = rollbackableFiles.filter(({ subsequentAiEdits }) => subsequentAiEdits.length > 0)
      const recycleBinFiles = rollbackableFiles.filter(({ operation }) => operation === 'created')
      const commandNotice = summarizeCommands(task).notice
      const folder = openFolder(task)
      const seenVersions = new Map<string, string>()
      for (const { fileChangeId } of rollbackableFiles) {
        const change = task.changes.find(({ changeId }) => changeId === fileChangeId)
        if (folder && change) seenVersions.set(fileChangeId, await readVersion(folder, change))
      }
      const previewId = randomUUID()
      const expiresAt = now().getTime() + previewLifetimeMs
      for (const [id, preview] of previews) if (preview.expiresAt <= now().getTime()) previews.delete(id)
      previews.set(previewId, {
        taskKey: keyOf(task),
        sessionRevision: lease.sessionRevision,
        version: versions.get(keyOf(task)) ?? 0,
        scope: input.scope,
        fileChangeId: input.scope === 'single-file' ? input.fileChangeId ?? null : null,
        rollbackRecordId: input.scope === 'retry-failed' ? input.rollbackRecordId ?? null : null,
        targetIds: rollbackableFiles.map(({ fileChangeId }) => fileChangeId),
        customerModifiedIds: new Set(customerModifiedFiles.map(({ fileChangeId }) => fileChangeId)),
        cascadedIds: new Set(cascadedLaterAiFiles.map(({ fileChangeId }) => fileChangeId)),
        seenVersions,
        expiresAt,
      })
      return {
        ok: true,
        data: {
          previewId,
          taskId: task.taskId,
          scope: input.scope,
          canProceed: true,
          rollbackableFiles,
          nonRollbackableFiles: targets.filter(({ canRollback }) => !canRollback),
          customerModifiedFiles,
          cascadedLaterAiFiles,
          recycleBinFiles,
          warnings: [
            ...commandNotice ? [commandNotice] : [],
            ...customerModifiedFiles.length > 0 ? [`${customerModifiedFiles.length} 个文件在完成后有修改，请逐个确认。`] : [],
            ...cascadedLaterAiFiles.length > 0 ? [`${cascadedLaterAiFiles.length} 个文件之后又被修改过，会一起撤销。`] : [],
            ...recycleBinFiles.length > 0 ? [`${recycleBinFiles.length} 个新建的文件将放入回收站。`] : [],
          ],
          expiresAt: new Date(expiresAt).toISOString(),
        },
      }
    }),

    executeRollback: (input) => enqueue(async (): Promise<UiResult<TaskRollbackExecuteResult, TaskRollbackErrorCode>> => {
      const found = await access(input)
      if (!found.ok) return found.refusal
      const { task, lease } = found
      const choices = parseChoices(input.customerFileChoices)
      const retryIds = parseIds(input.retryFileChangeIds)
      if (!choices || retryIds === null) return refuse('INVALID_INPUT', '操作未完成，请重试。')
      if (task.status === 'running') return refuse('TASK_STILL_RUNNING', '任务仍在进行，请等待完成或停止后再撤销。')
      if (stillWriting.has(task.taskId)) return refuse('TASK_STILL_RUNNING', stillWritingMessage)
      const expired = refuse('PREVIEW_INVALID_OR_EXPIRED', '文件有变化，请重新确认。', { retryable: true, actionHint: 'retry' })
      const preview = previews.get(input.previewId)
      if (
        !preview || preview.taskKey !== keyOf(task) || preview.sessionRevision !== lease.sessionRevision || preview.expiresAt <= now().getTime()
        || preview.version !== (versions.get(keyOf(task)) ?? 0) || preview.scope !== input.scope
        || preview.scope === 'single-file' && preview.fileChangeId !== input.fileChangeId
        || preview.scope === 'retry-failed' && preview.rollbackRecordId !== input.rollbackRecordId
        || retryIds && (retryIds.length !== preview.targetIds.length || retryIds.some((id) => !preview.targetIds.includes(id)))
      ) return expired
      const folder = openFolder(task)
      if (!folder) return expired
      const items = (await buildItems(task)).items.filter(({ fileChangeId }) => preview.targetIds.includes(fileChangeId))
      // 确认以后又有变化的，客户当时没看到，要重新确认。
      if (items.some((item) => !item.canRollback || item.modifiedByCustomerAfterTask && !preview.customerModifiedIds.has(item.fileChangeId) || item.subsequentAiEdits.length > 0 && !preview.cascadedIds.has(item.fileChangeId))) return expired
      if (items.some((item) => item.modifiedByCustomerAfterTask && !choices.has(item.fileChangeId))) return refuse('CUSTOMER_FILE_CHOICE_REQUIRED', '有文件在完成后修改过，请先选择是否撤销。')
      const wanted = items.filter(({ fileChangeId }) => choices.get(fileChangeId) !== 'skip')
      if (wanted.length === 0) return refuse('NOTHING_TO_ROLLBACK', '没有选择要撤销的文件。')
      if (wanted.some(({ subsequentAiEdits }) => subsequentAiEdits.length > 0) && input.confirmCascadeLaterAiEdits !== true) return refuse('CASCADE_CONFIRMATION_REQUIRED', '有文件之后又被修改过，会一起撤销，请先确认。')
      if (wanted.some(({ operation }) => operation === 'created') && input.confirmRecycleBinDelete !== true) return refuse('RECYCLE_BIN_CONFIRMATION_REQUIRED', '新建的文件将放入回收站，请先确认。')

      const wantedIds = new Set(wanted.map(({ fileChangeId }) => fileChangeId))
      const changes = rollbackOrder(task, wantedIds)
      if (!changes) return refuse('FILE_NOT_ROLLBACKABLE', '原来的位置还有本次任务放入的文件，请先一起撤销相关修改。')
      // 本来就改过的，看清单以后可能又改了一次：那一版客户没有答应盖掉。
      for (const change of changes) if (await readVersion(folder, change) !== preview.seenVersions.get(change.changeId)) return expired
      const rollback: StoredRollback = {
        rollbackId: randomUUID(),
        scope: input.scope,
        createdAt: timestamp(),
        rewritten: false,
        skippedIds: items.filter(({ fileChangeId }) => !wantedIds.has(fileChangeId)).map(({ fileChangeId }) => fileChangeId),
        files: [],
        failed: [],
        undoFailed: [],
      }
      const involved = new Set([keyOf(task)])
      for (const change of changes) for (const later of await laterEdits(task, change)) involved.add(keyOf(later.task))
      rollingBack = involved
      try {
        await planRollback(task, folder, changes, rollback)
      } catch (error) {
        if (error instanceof CopySpaceError) return refuse('FILE_NOT_ROLLBACKABLE', describeNoRoom(changes.length), { retryable: true, actionHint: 'retry' })
        throw error
      } finally {
        rollingBack = new Set()
      }
      previews.delete(input.previewId)
      task.rollbacks.push(rollback)
      // The plan is on disk before the first file moves, so a power cut halfway still
      // leaves a record of what each file looked like.
      await save(task)
      for (const file of rollback.files) {
        const change = changes.find(({ changeId }) => changeId === file.changeId)
        if (!change) continue
        try {
          if (occupyingChange(task, change)) throw new FileChangedError()
          await applyFile(task, folder, change, file)
          file.state = 'done'
          change.status = 'rolled-back'
          await markSuperseded(file, rollback.rollbackId, await tasksOf(task.owner))
        } catch (error) {
          file.state = 'failed'
          rollback.failed.push(explainFailure(change, error, folder))
        }
        await save(task)
      }
      const blocked = recycleBinRestrictions(rollback)
      const summary = await recordSummary(task, rollback, blocked)
      const succeeded = new Set(summary.affectedFileChangeIds)
      for (const earlier of task.rollbacks) {
        if (earlier !== rollback) earlier.failed = earlier.failed.filter(({ fileChangeId }) => !succeeded.has(fileChangeId))
      }
      await save(task)
      const snapshot = await buildSnapshot(task)
      const result: TaskRollbackExecuteResult = {
        outcome: summary.outcome,
        record: summary,
        restoredFileChangeIds: summary.affectedFileChangeIds,
        skippedFileChangeIds: summary.skippedFileChangeIds,
        recycleBinFileChangeIds: summary.recycleBinFileChangeIds,
        failedFiles: summary.failedFiles,
        snapshot,
        customerNotice: succeeded.size === 0 ? `${rollback.failed.length} 个文件未能撤销` : [
          `已撤销 ${succeeded.size} 项修改`,
          rollback.failed.length ? `，${rollback.failed.length} 项未能撤销` : '',
          blocked.size ? '。超出备份上限的大文件请从回收站找回。' : '',
        ].join(''),
      }
      emit({ type: 'rollback-completed', sessionRevision: lease.sessionRevision, result })
      emit({ type: 'task-updated', sessionRevision: lease.sessionRevision, snapshot })
      return { ok: true, data: structuredClone(result) }
    }),

    undoRollback: (input) => enqueue(async (): Promise<UiResult<TaskUndoRollbackResult, TaskRollbackErrorCode>> => {
      const found = await access(input)
      if (!found.ok) return found.refusal
      const { task, lease } = found
      const choices = parseChoices(input.customerFileChoices)
      const retryIds = parseIds(input.retryFileChangeIds)
      if (!choices || retryIds === null) return refuse('INVALID_INPUT', '操作未完成，请重试。')
      if (task.status === 'running') return refuse('TASK_STILL_RUNNING', '任务仍在进行，请等待完成或停止后再恢复。')
      if (stillWriting.has(task.taskId)) return refuse('TASK_STILL_RUNNING', stillWritingMessage)
      const rollback = task.rollbacks.find(({ rollbackId }) => rollbackId === input.rollbackRecordId)
      if (!rollback) return refuse('ROLLBACK_RECORD_NOT_FOUND', '没有找到这次撤销的记录。')
      const blocked = recycleBinRestrictions(rollback)
      const before = await recordSummary(task, rollback, blocked)
      if (before.undone) return refuse('ROLLBACK_ALREADY_UNDONE', '这次撤销已经恢复。')
      const folder = openFolder(task)
      if (!before.canUndoRollback || !folder) return refuse('ROLLBACK_CANNOT_BE_UNDONE', before.undoUnavailableReason ?? '找不到原来的文件夹，无法恢复。')
      const retryable = new Set(rollback.undoFailed.filter((file) => file.retryable).map(({ fileChangeId }) => fileChangeId))
      if (retryIds?.some((id) => !retryable.has(id))) return refuse('INVALID_INPUT', '操作未完成，请重试。')
      const files = rollback.files.filter(({ state, changeId }) => state === 'done' && (!retryIds || retryIds.includes(changeId)))
      const available = files.filter((file) => !blocked.has(file))
      for (const { changeId } of available) {
        const change = task.changes.find((item) => item.changeId === changeId)
        if (change && await isUsedByRunningTask(task, change)) return refuse('TASK_STILL_RUNNING', '另一个任务正在修改其中的文件，请等待完成或停止后再恢复。')
      }
      const seen = await restoreVersions(folder, available)
      const { items, editCounts } = await buildItems(task)
      const customerModifiedFiles = items.filter((item) => item.modifiedByCustomerAfterRollback && files.some(({ changeId }) => changeId === item.fileChangeId))
      const confirmation = restoreChoices.get(rollback)
      restoreChoices.delete(rollback)
      const askAgain = customerModifiedFiles.some(({ fileChangeId }) => {
        if (choices.get(fileChangeId) === 'skip') return false
        if (!choices.has(fileChangeId) || !confirmation || confirmation.sessionRevision !== lease.sessionRevision || confirmation.expiresAt <= now().getTime()) return true
        const file = files.find(({ changeId }) => changeId === fileChangeId)
        return !file || rollbackPaths(file).some((relative) => confirmation.versions.get(relative) !== seen.get(relative))
      })
      if (askAgain) {
        restoreChoices.set(rollback, { sessionRevision: lease.sessionRevision, expiresAt: now().getTime() + previewLifetimeMs, versions: seen })
        return { ok: true, data: { executed: false, requiresCustomerChoice: true, customerModifiedFiles, undoneRecord: before, snapshot: await buildSnapshot(task), customerNotice: '有文件在撤销后修改过，请先选择是否恢复。' } }
      }
      const restored: string[] = []
      const skipped: string[] = []
      const failed: TaskRollbackFailedFile[] = []
      // 撤销时先收走了同名新文件，恢复时必须先把占位的原件移开。
      const paths = files.flatMap(rollbackPaths)
      if (new Set(paths).size < paths.length) files.reverse()
      for (const file of files) {
        const change = task.changes.find(({ changeId }) => changeId === file.changeId)
        if (!change) continue
        const reason = blocked.get(file)
        const blocker = restoreBlocker(rollback, file)
        if (reason || blocker) {
          failed.push(describeFailure(change, 'other', reason ?? '同名文件还在原位，未能恢复。', !reason && blocker?.state !== 'kept'))
          continue
        }
        if (choices.get(file.changeId) === 'skip') {
          file.state = 'kept'
          skipped.push(file.changeId)
        } else {
          file.state = 'undo-pending'
          try {
            await save(task)
          } catch (error) {
            file.state = 'done'
            throw error
          }
          try {
            await undoFile(task, folder, change, file, seen)
            file.state = 'undone'
            change.status = 'restored-after-undo'
            restored.push(file.changeId)
            await markSuperseded(file, null, await tasksOf(task.owner))
          } catch (error) {
            if (file.state === 'undo-pending') file.state = 'done'
            failed.push(explainFailure(change, error, folder))
          }
        }
        await save(task)
      }
      const touched = new Set(files.map(({ changeId }) => changeId))
      rollback.undoFailed = [...rollback.undoFailed.filter(({ fileChangeId }) => !touched.has(fileChangeId)), ...failed]
      await save(task)
      const snapshot = await buildSnapshot(task)
      const data: Extract<TaskUndoRollbackResult, { readonly executed: true }> = {
        executed: true,
        requiresCustomerChoice: false,
        outcome: classifyOutcome(restored.length + skipped.length, rollback.undoFailed.length),
        undoneRecord: snapshot.rollbackHistory[task.rollbacks.indexOf(rollback)],
        restoredToPreRollbackFileChangeIds: restored,
        skippedFileChangeIds: skipped,
        keptFileCount: skipped.reduce((total, id) => total + (editCounts.get(id) ?? 0), 0),
        failedFiles: rollback.undoFailed,
        customerModifiedFiles,
        snapshot,
        customerNotice: rollback.undoFailed.length > 0 ? `已恢复 ${restored.length} 项修改，${rollback.undoFailed.length} 项未能恢复` : `已恢复 ${restored.length} 项修改`,
      }
      emit({ type: 'rollback-undone', sessionRevision: lease.sessionRevision, result: data })
      emit({ type: 'task-updated', sessionRevision: lease.sessionRevision, snapshot })
      return { ok: true, data: structuredClone(data) }
    }),

    listReviewCandidates: (input) => enqueue(async () => {
      const found = await access(input)
      if (!found.ok) return found.refusal
      const { task, lease } = found
      for (const [id, candidate] of candidates) if (candidate.taskKey === keyOf(task)) candidates.delete(id)
      const reviewers = await options.reviewRunner?.listReviewers(task.taskId) ?? []
      return {
        ok: true,
        data: reviewers.map((reviewer) => {
          const candidateId = randomUUID()
          candidates.set(candidateId, { taskKey: keyOf(task), sessionRevision: lease.sessionRevision, reviewer })
          return {
            candidateId,
            ...reviewer,
            isSameAsTaskExecutor: reviewer.providerId === task.providerId,
            alreadyReviewedThisTask: task.reviews.some(({ reviewerProviderId }) => reviewerProviderId === reviewer.providerId),
          }
        }),
      }
    }),

    async requestReview(input) {
      const prepared = await enqueue(async () => {
        const found = await access(input)
        if (!found.ok) return found
        const { task, lease } = found
        const candidate = candidates.get(input.candidateId)
        if (!candidate || candidate.taskKey !== keyOf(task) || candidate.sessionRevision !== lease.sessionRevision) {
          return { ok: false as const, refusal: refuse('CANDIDATE_INVALID_OR_EXPIRED', '请重新选择检查的 AI。', { retryable: true, actionHint: 'retry' }) }
        }
        if (!options.reviewRunner || !candidate.reviewer.available) return { ok: false as const, refusal: refuse('REVIEWER_UNAVAILABLE', candidate.reviewer.unavailableReason ?? '此 AI 暂时无法检查，请选择其他 AI。') }
        candidates.delete(input.candidateId)
        const review: TaskReviewRecord = {
          reviewId: randomUUID(),
          taskId: task.taskId,
          round: task.reviews.length + 1,
          reviewerProviderId: candidate.reviewer.providerId,
          reviewerDisplayName: candidate.reviewer.displayName,
          billingSourceKind: candidate.reviewer.billingSourceKind,
          verdict: 'running',
          reason: null,
          issues: [],
          createdAt: timestamp(),
          completedAt: null,
        }
        task.reviews = [...task.reviews, review]
        await save(task)
        return { ok: true as const, task, review, runner: options.reviewRunner }
      })
      if (!prepared.ok) return prepared.refusal
      let { review } = prepared
      try {
        const focusNote = typeof input.focusNote === 'string' ? input.focusNote.slice(0, 2_000) : ''
        await prepared.runner.start({ taskId: review.taskId, reviewId: review.reviewId, providerId: review.reviewerProviderId, focusNote })
      } catch {
        review = { ...review, verdict: 'failed', reason: '检查没有开始，请稍后重试。', completedAt: timestamp() }
        await recorder.recordReview(review.taskId, review)
      }
      return { ok: true, data: { review, snapshot: await enqueue(() => buildSnapshot(prepared.task)) } }
    },

    async stopReview(input) {
      const stopped = await enqueue(async () => {
        const found = await access(input)
        if (!found.ok) return found
        const index = found.task.reviews.findIndex(({ reviewId }) => reviewId === input.reviewId)
        const review = found.task.reviews[index]
        if (!review) return { ok: false as const, refusal: refuse('REVIEW_NOT_FOUND', '没有找到这次检查。') }
        if (review.verdict !== 'pending' && review.verdict !== 'running') return { ok: false as const, refusal: refuse('REVIEW_NOT_STOPPABLE', '这次检查已经结束。') }
        const next: TaskReviewRecord = { ...review, verdict: 'stopped', reason: '已停止检查。', issues: [], completedAt: timestamp() }
        found.task.reviews = found.task.reviews.map((item) => item === review ? next : item)
        await save(found.task)
        return { ok: true as const, task: found.task, review: next }
      })
      if (!stopped.ok) return stopped.refusal
      await options.reviewRunner?.stop(stopped.review.reviewId).catch(() => undefined)
      const snapshot = await enqueue(() => buildSnapshot(stopped.task))
      const lease = options.getLease()
      if (lease) emit({ type: 'review-updated', sessionRevision: lease.sessionRevision, taskId: stopped.task.taskId, review: stopped.review, snapshot })
      return { ok: true, data: { review: stopped.review, snapshot, customerNotice: '已停止检查' } }
    },

    getReviews: (input) => enqueue(async () => {
      const found = await access(input)
      return found.ok ? { ok: true, data: structuredClone(found.task.reviews) } : found.refusal
    }),

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }

  return { domain, recorder }
}
