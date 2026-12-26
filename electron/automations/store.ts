import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { requireAccountRealm, requireRealmUserId, type RealmAccountOwner } from '../realm-account'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  ensureSafeDataDirectory, findReparseComponent, localPathPresentSync, readSafeUtf8File, writeAtomicSafeUtf8File,
} from '../safe-local-data'
import { isSafeStorageUsable } from '../safe-storage-backend'
import { isAutomationSchedule, isLocalSlot, type AutomationSchedule, type LocalSlot } from './schedule'
import {
  AUTOMATION_LIMITS,
  type AutomationFailureReason, type AutomationFolder, type AutomationPauseReason, type AutomationRunStatus,
  type AutomationRunView, type AutomationSkipReason,
} from './types'

export interface StoredTask {
  readonly taskId: string
  readonly revision: number
  readonly templateId: string | null
  readonly title: string
  readonly content: string
  readonly schedule: AutomationSchedule
  readonly enabled: boolean
  readonly providerId: string
  readonly folder: AutomationFolder | null
  readonly notifyOnCompletion: boolean
  /** 只跑比它晚的时间点，见 scheduler.ts。 */
  readonly after: LocalSlot
  /** 电脑时间调错过才有，见 schedule.ts 的 correctMark。 */
  readonly before?: LocalSlot
  /** 连着没做成几次，做成一次或客户点了继续就清零。 */
  readonly failures: number
}

export type StoredRunStatus = AutomationRunStatus
  /** 编号已写盘，正在交给对话服务。这时断电，重新打开后是「结果未确认」。 */
  | 'sending'

export interface StoredRun {
  readonly runId: string
  readonly taskId: string | null
  readonly title: string
  /** 开始那一刻的内容。任务后来改了，重试的仍是当时那一份。 */
  readonly content: string
  readonly providerId: string
  readonly folderId: string | null
  readonly folderName: string | null
  readonly notifyOnCompletion: boolean
  readonly trigger: AutomationRunView['trigger']
  readonly status: StoredRunStatus
  readonly failureReason: AutomationFailureReason | null
  readonly pauseReason: AutomationPauseReason | null
  readonly skipReason: AutomationSkipReason | null
  readonly summary: string
  readonly scheduledFor: string | null
  readonly startedAt: string
  readonly endedAt: string | null
  readonly conversationId: string | null
  /** 每次发送用的编号，按先后。编号先写盘再发，用过的不再发第二次。 */
  readonly requestIds: readonly string[]
  /** 真的交出去过几次。确定没发出去的不算。 */
  readonly sentCount: number
  readonly hasProgress: boolean
  readonly pendingRequestId: string | null
  readonly canRemember: boolean
  readonly costLabel: string | null
}

export interface AutomationState {
  readonly tasks: readonly StoredTask[]
  /** 最近的在前。 */
  readonly runs: readonly StoredRun[]
}

export class AutomationStoreError extends Error {
  constructor(readonly code: 'STORAGE_UNAVAILABLE' | 'STORAGE_FAILED', message: string) {
    super(message)
  }
}

export interface AutomationStore {
  read(owner: RealmAccountOwner): Promise<AutomationState>
  write(owner: RealmAccountOwner, state: AutomationState): Promise<void>
}

const label = '自动任务'
// 50 个任务、300 条记录各带一份最长的内容，加密再转成 base64，仍有余量。
const maxBytes = 12 * 1024 * 1024
const keepRunsMs = 90 * 24 * 3_600_000

const runStatuses: ReadonlySet<string> = new Set<StoredRunStatus>([
  'queued', 'sending', 'running', 'awaiting-answer', 'awaiting-confirmation', 'completed', 'stopped', 'failed',
  'paused', 'unconfirmed', 'skipped',
])
const failureReasons: ReadonlySet<string> = new Set<AutomationFailureReason>([
  'network', 'insufficient-balance', 'ai-unavailable', 'ai-busy', 'tool-exited', 'folder-unavailable',
  'app-restarted', 'account-switched', 'other',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown, max = 1_000): value is string {
  return typeof value === 'string' && value.length <= max
}

function isNullable<T>(value: unknown, check: (value: unknown) => value is T): value is T | null {
  return value === null || check(value)
}

function isShortText(value: unknown): value is string {
  return isText(value)
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value))
}

export function isStoredTask(value: unknown): value is StoredTask {
  return isRecord(value) && isText(value.taskId, 64) && Number.isSafeInteger(value.revision)
    && isNullable(value.templateId, isShortText) && isText(value.title) && isText(value.content, 100_000)
    && isAutomationSchedule(value.schedule) && typeof value.enabled === 'boolean' && isText(value.providerId)
    && (value.folder === null || (isRecord(value.folder) && isText(value.folder.folderId) && isText(value.folder.displayName)))
    && typeof value.notifyOnCompletion === 'boolean' && isLocalSlot(value.after)
    && (value.before === undefined || isLocalSlot(value.before)) && Number.isSafeInteger(value.failures)
}

export function isStoredRun(value: unknown): value is StoredRun {
  return isRecord(value) && isText(value.runId, 64) && isNullable(value.taskId, isShortText) && isText(value.title)
    && isText(value.content, 100_000) && isText(value.providerId) && isNullable(value.folderId, isShortText)
    && isNullable(value.folderName, isShortText) && typeof value.notifyOnCompletion === 'boolean'
    && (value.trigger === 'schedule' || value.trigger === 'catch-up' || value.trigger === 'trial')
    && typeof value.status === 'string' && runStatuses.has(value.status)
    && (value.failureReason === null || (typeof value.failureReason === 'string' && failureReasons.has(value.failureReason)))
    && (value.pauseReason === null || value.pauseReason === 'ran-too-long' || value.pauseReason === 'failed-repeatedly')
    && (value.skipReason === null || value.skipReason === 'still-running' || value.skipReason === 'awaiting-customer' || value.skipReason === 'paused')
    && isText(value.summary) && isNullable(value.scheduledFor, isIsoDate) && isIsoDate(value.startedAt)
    && isNullable(value.endedAt, isIsoDate) && isNullable(value.conversationId, isShortText)
    && Array.isArray(value.requestIds) && value.requestIds.every((id) => isText(id, 200))
    && Number.isSafeInteger(value.sentCount)
    && typeof value.hasProgress === 'boolean' && isNullable(value.pendingRequestId, isShortText)
    && typeof value.canRemember === 'boolean' && isNullable(value.costLabel, isShortText)
}

/** 还要客户处理的一直留着；结果没确认的不因为数量满了被挤掉，满 90 天才清。 */
function mustKeep(run: StoredRun, oldest: number): boolean {
  if (run.status === 'unconfirmed') return Date.parse(run.startedAt) >= oldest
  return run.status !== 'completed' && run.status !== 'stopped' && run.status !== 'failed' && run.status !== 'skipped'
}

export function pruneRuns(runs: readonly StoredRun[], now: Date): readonly StoredRun[] {
  const oldest = now.getTime() - keepRunsMs
  let room = AUTOMATION_LIMITS.runs - runs.filter((run) => mustKeep(run, oldest)).length
  return runs.filter((run) => mustKeep(run, oldest) || (Date.parse(run.startedAt) >= oldest && room-- > 0))
}

/**
 * 任务内容里会有客户的店铺、家人、文件名，整份用系统安全存储加密。读不懂的、更新版本写的
 * 只报错，不当作空的，不然下一次保存就把客户的任务全冲掉了。
 */
export function createAutomationStore({ userDataPath, storage }: {
  readonly userDataPath: string
  readonly storage: SafeStorageLike
}): AutomationStore {
  function locate(input: RealmAccountOwner): { owner: RealmAccountOwner; file: string } {
    const owner = { realmId: requireAccountRealm(input.realmId), userId: requireRealmUserId(input.userId) }
    const file = path.join(resolveRelocatedPath(userDataPath), 'automations', 'v1', owner.realmId, `user-${owner.userId}`, 'state.dat')
    if (findReparseComponent(file)) throw new Error()
    if (!isSafeStorageUsable(storage)) {
      throw new AutomationStoreError('STORAGE_UNAVAILABLE', '系统安全存储不可用，无法使用自动任务。')
    }
    return { owner, file }
  }

  function fail(error: unknown, message: string): never {
    // 系统和 JSON 的报错里会带路径和内容，只放行自己写的那几句。
    if (error instanceof AutomationStoreError) throw error
    throw new AutomationStoreError('STORAGE_FAILED', message)
  }

  return {
    async read(input) {
      try {
        const { owner, file } = locate(input)
        const content = await readSafeUtf8File(file, label, maxBytes)
        if (content === null) {
          if (localPathPresentSync(file)) throw new Error()
          return { tasks: [], runs: [] }
        }
        const parsed: unknown = JSON.parse(storage.decryptString(Buffer.from(content, 'base64')))
        if (!isRecord(parsed) || parsed.version !== 1 || parsed.realmId !== owner.realmId || parsed.userId !== owner.userId
          || !Array.isArray(parsed.tasks) || !parsed.tasks.every(isStoredTask)
          || !Array.isArray(parsed.runs) || !parsed.runs.every(isStoredRun)) throw new Error()
        return { tasks: parsed.tasks, runs: parsed.runs }
      } catch (error) {
        return fail(error, '自动任务读取失败，原有内容未修改。')
      }
    },
    async write(input, state) {
      try {
        const { owner, file } = locate(input)
        const text = JSON.stringify({ version: 1, realmId: owner.realmId, userId: owner.userId, tasks: state.tasks, runs: state.runs })
        const content = storage.encryptString(text).toString('base64')
        if (content.length > maxBytes) throw new Error()
        ensureSafeDataDirectory(path.dirname(file), label)
        await writeAtomicSafeUtf8File(file, content, label, {
          beforeReplace() {
            if (findReparseComponent(file)) throw new Error()
          },
        })
      } catch (error) {
        fail(error, '自动任务保存失败，请检查磁盘空间后重试。')
      }
    },
  }
}
