import type { SafeStorageLike } from '../account-session-store'
import type { RealmAccountOwner } from '../realm-account'
import { createAccountFile } from './account-file'
import { isAutomationSchedule, isLocalSlot, type AutomationSchedule, type LocalSlot } from './schedule'
import {
  AUTOMATION_LIMITS,
  type AutomationFailureReason, type AutomationFolder, type AutomationPauseReason, type AutomationPendingChange, type AutomationRunStatus,
  type AutomationRunView, type AutomationSkipReason, type AutomationTaskView,
} from '../ui-bridge/core/automation-contract'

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
  /** 只留当前连续未完成的几轮，便于晚到的回执只订正自己的那一次。旧文件没有这一项。 */
  readonly failureRunIds?: readonly string[]
  /** 计划是否暂停与这一轮的最终结果分开保存。晚到的回执只能订正结果。 */
  readonly pause?: AutomationTaskView['pause'] & { readonly runId: string }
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
  /** 安装前只知道从哪一版退出。再读到记录时才知道有没有装成。 */
  readonly pendingUpdateFrom?: string
  readonly updateInterrupted?: true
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
  /** 交给工具后，回执明确未转发或在开始前就被拒绝的次数。旧记录没有这项。 */
  readonly unbilledCount?: number
  /** 有失败回执，但本轮是否交出去还不确定。恢复后也不能据此重新发送。 */
  readonly sendUncertain?: true
  /** 本次确实没发，或收到了本轮的关闭回执。旧版只存了结果，不能凭它允许重发。 */
  readonly settledRequestId?: string
  readonly hasProgress: boolean
  readonly pendingRequestId: string | null
  /** 这两项说的是 pendingRequestId 那一项，它没了就不算数。 */
  readonly pendingChange?: AutomationPendingChange | null
  readonly declineOnly?: boolean
  readonly canRemember: boolean
  /** 问过保密的问题。AI 可能把答案又说一遍，所以回答不留摘要。 */
  readonly askedSecret?: boolean
  readonly costLabel: string | null
}

export interface AutomationState {
  /** 登录过期停下的，下一次登录只排以后的时段。普通关机、休眠仍会补跑。 */
  readonly skipCatchUp?: true
  readonly tasks: readonly StoredTask[]
  /** 最近的在前。 */
  readonly runs: readonly StoredRun[]
}

export interface LoadedAutomationState extends AutomationState {
  /** 原来那份坏了，这是再上一次保存的。 */
  readonly restored?: boolean
}

export interface AutomationStore {
  read(owner: RealmAccountOwner): Promise<LoadedAutomationState>
  write(owner: RealmAccountOwner, state: AutomationState): Promise<void>
  /** 保存成功以后叫：把留着的上一份也换成现在这份。 */
  refreshPrevious(owner: RealmAccountOwner): Promise<void>
}

// 50 个任务、300 条记录各带一份最长的内容，加密再转成 base64，仍有余量。
const maxBytes = 12 * 1024 * 1024
const keepRunsMs = 90 * 24 * 3_600_000

const runStatuses: ReadonlySet<string> = new Set<StoredRunStatus>([
  'queued', 'sending', 'running', 'awaiting-answer', 'awaiting-confirmation', 'completed', 'stopped', 'failed',
  'paused', 'unconfirmed', 'skipped',
])
const failureReasons: ReadonlySet<string> = new Set<AutomationFailureReason>([
  'network', 'insufficient-balance', 'model-unavailable', 'ai-unavailable', 'ai-busy', 'tool-exited', 'folder-unavailable',
  'app-restarted', 'account-switched', 'conversation-in-use', 'other', 'chat-allowance-limit', 'subscription-limit',
])
const changeActions: ReadonlySet<string> = new Set<AutomationPendingChange['action']>(['create', 'modify', 'delete', 'move', 'several'])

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
    && (value.failureRunIds === undefined || (Array.isArray(value.failureRunIds) && value.failureRunIds.every((id) => isText(id, 64))))
    && (value.pause === undefined || (isRecord(value.pause) && isText(value.pause.runId, 64) && isText(value.pause.id, 64) && !!value.pause.id
      && (value.pause.reason === 'ran-too-long' || value.pause.reason === 'failed-repeatedly' || value.pause.reason === 'awaiting-answer')))
}

function isPendingChange(value: unknown): value is AutomationPendingChange {
  return isRecord(value) && isText(value.fileName) && Number.isSafeInteger(value.fileCount)
    && typeof value.action === 'string' && changeActions.has(value.action)
}

export function isStoredRun(value: unknown): value is StoredRun {
  return isRecord(value) && isText(value.runId, 64) && isNullable(value.taskId, isShortText) && isText(value.title)
    && isText(value.content, 100_000) && isText(value.providerId) && isNullable(value.folderId, isShortText)
    && isNullable(value.folderName, isShortText) && typeof value.notifyOnCompletion === 'boolean'
    && (value.trigger === 'schedule' || value.trigger === 'catch-up' || value.trigger === 'trial')
    && typeof value.status === 'string' && runStatuses.has(value.status)
    && (value.failureReason === null || (typeof value.failureReason === 'string' && failureReasons.has(value.failureReason)))
    && (value.pendingUpdateFrom === undefined || isShortText(value.pendingUpdateFrom))
    && (value.updateInterrupted === undefined || value.updateInterrupted === true)
    && (value.pauseReason === null || value.pauseReason === 'ran-too-long' || value.pauseReason === 'failed-repeatedly')
    && (value.skipReason === null || value.skipReason === 'still-running' || value.skipReason === 'awaiting-customer' || value.skipReason === 'paused')
    && isText(value.summary) && isNullable(value.scheduledFor, isIsoDate) && isIsoDate(value.startedAt)
    && isNullable(value.endedAt, isIsoDate) && isNullable(value.conversationId, isShortText)
    && Array.isArray(value.requestIds) && value.requestIds.every((id) => isText(id, 200))
    && typeof value.sentCount === 'number' && Number.isSafeInteger(value.sentCount)
    && (value.unbilledCount === undefined || (typeof value.unbilledCount === 'number' && Number.isSafeInteger(value.unbilledCount)
      && value.unbilledCount >= 0 && value.unbilledCount <= value.sentCount))
    && (value.sendUncertain === undefined || value.sendUncertain === true)
    && (value.settledRequestId === undefined || isText(value.settledRequestId, 200))
    && typeof value.hasProgress === 'boolean' && isNullable(value.pendingRequestId, isShortText)
    && (value.pendingChange === undefined || isNullable(value.pendingChange, isPendingChange))
    && (value.declineOnly === undefined || typeof value.declineOnly === 'boolean')
    && typeof value.canRemember === 'boolean' && (value.askedSecret === undefined || typeof value.askedSecret === 'boolean')
    && isNullable(value.costLabel, isShortText)
}

// 旧版逐条检查 failureReason，遇到新值会把整份任务文件当成损坏。旧字段沿用 other，
// 新版只认这两种额度原因，读完就去掉附加字段，免得客户接着做以后又带上旧原因。
function encodeRun({ quotaFailureReason: _ignored, ...run }: StoredRun & { quotaFailureReason?: unknown }) {
  const { failureReason } = run
  return failureReason === 'chat-allowance-limit' || failureReason === 'subscription-limit'
    ? { ...run, failureReason: 'other', quotaFailureReason: failureReason } : run
}

function decodeRun({ quotaFailureReason, ...run }: StoredRun & { quotaFailureReason?: unknown }): StoredRun {
  return run.failureReason === 'other' && (quotaFailureReason === 'chat-allowance-limit' || quotaFailureReason === 'subscription-limit')
    ? { ...run, failureReason: quotaFailureReason } : run
}

/** 还要客户处理的一直留着；结果没确认的不因为数量满了被挤掉，满 90 天才清。 */
function mustKeep(run: StoredRun, oldest: number): boolean {
  if (run.status === 'unconfirmed') return run.pauseReason !== null || Date.parse(run.startedAt) >= oldest
  return run.status !== 'completed' && run.status !== 'stopped' && run.status !== 'failed' && run.status !== 'skipped'
}

export function pruneRuns(runs: readonly StoredRun[], now: Date, tasks: readonly StoredTask[] = []): readonly StoredRun[] {
  const oldest = now.getTime() - keepRunsMs
  const held = new Set(tasks.flatMap((task) => task.pause ? [task.pause.runId] : []))
  const keep = (run: StoredRun) => held.has(run.runId) || mustKeep(run, oldest)
  let room = AUTOMATION_LIMITS.runs - runs.filter(keep).length
  return runs.filter((run) => keep(run) || (Date.parse(run.startedAt) >= oldest && room-- > 0))
}

/**
 * 任务内容里会有客户的店铺、家人、文件名，整份用系统安全存储加密。读不懂的、更新版本写的
 * 只报错，不当作空的，不然下一次保存就把客户的任务全冲掉了。
 */
export function createAutomationStore({ userDataPath, storage }: {
  readonly userDataPath: string
  readonly storage: SafeStorageLike
}): AutomationStore {
  const file = createAccountFile({
    userDataPath, storage, name: 'state.dat', maxBytes, label: '自动任务',
    unavailableMessage: '系统安全存储不可用，无法使用自动任务。',
    readFailedMessage: '自动任务读取失败，原有内容未修改。',
    newerMessage: '自动任务由新版本的星芒 AI 保存，当前版本无法读取，请更新星芒 AI。原有内容未修改。',
    writeFailedMessage: '自动任务保存失败，请检查磁盘空间后重试。',
  })
  return {
    async read(owner) {
      const loaded = await file.read<AutomationState>(owner, ({ tasks, runs, skipCatchUp }) => {
        if (skipCatchUp !== undefined && skipCatchUp !== true) return null
        if (!Array.isArray(tasks) || !tasks.every(isStoredTask) || !Array.isArray(runs) || !runs.every(isStoredRun)) return null
        return { tasks, runs: runs.map(decodeRun), ...(skipCatchUp && { skipCatchUp }) }
      })
      if (!loaded) return { tasks: [], runs: [] }
      return loaded.restored ? { ...loaded.value, restored: true } : loaded.value
    },
    write: (owner, { tasks, runs, skipCatchUp }) => file.write(owner, { tasks, runs: runs.map(encodeRun), skipCatchUp }),
    refreshPrevious: (owner) => file.refreshPrevious(owner),
  }
}
