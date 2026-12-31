import type { TaskRollbackFailedFile, TaskRollbackFileItem, TaskRollbackSnapshot } from '../../../../core/task-rollback-contract'
import type { TeamworkApproval, TeamworkApprovalChoice, TeamworkArtifactKind, TeamworkEntry as StoredEntry, TeamworkListItem, TeamworkSnapshot, TeamworkTask as StoredTask, TeamworkTaskAction } from '../../../../core/teamwork-contract'
import type { HistoryEntry, HistoryStatus } from '../../../pages/history/history-list'
import { findLast } from '../../../pages/conversation/find-last'
import type { Teamwork, TeamworkEntry, TeamworkFileChange, TeamworkPhase, TeamworkRequest, TeamworkRequestAction, TeamworkTask } from '../../../pages/teamwork/types'
import type { IconName } from '../../../ui/Icon'
import { describeMissingProvider, resolveProviderLogo } from '../../chat/provider-options'

const artifactIcons: Readonly<Record<TeamworkArtifactKind, IconName>> = { spreadsheet: 'sheet', document: 'file-text', 'web-page': 'globe', image: 'image', folder: 'folder-open', file: 'file' }
const fileIcons: ReadonlyArray<readonly [IconName, RegExp]> = [
  ['sheet', /\.(?:xlsx?|xlsm|csv|tsv|et|numbers)$/i],
  ['file-text', /\.(?:docx?|pdf|md|txt|rtf|wps|pages|pptx?)$/i],
  ['globe', /\.html?$/i],
  ['image', /\.(?:png|jpe?g|gif|webp|svg|bmp|heic)$/i],
  ['film', /\.(?:mp4|mov|avi|mkv|webm)$/i],
]
const noticeIcons = { deleted: 'trash-2', kept: 'folder-check', copied: 'file-pen', skipped: 'circle-slash', switched: 'refresh-cw', retried: 'refresh-cw' } as const satisfies Record<Extract<StoredEntry, { kind: 'notice' }>['icon'], IconName>
const phases: Readonly<Record<TeamworkSnapshot['status'], TeamworkPhase>> = {
  planning: 'planning', 'plan-failed': 'plan-failed', 'awaiting-start': 'awaiting-start', running: 'running', 'awaiting-customer': 'running', stopped: 'stopped', summarizing: 'summarizing', completed: 'completed',
}
/** AI 自己写的话不能看着像星芒说的。 */
const spokenByProvider = 'AI 说明：'

function iconOf(name: string): IconName {
  return fileIcons.find(([, pattern]) => pattern.test(name))?.[0] ?? 'file'
}

const allowLabels: Readonly<Record<TeamworkApproval['kind'], string>> = { delete: '删除', 'oversized-file': '直接修改', write: '允许一次', command: '允许一次', other: '允许一次' }
const denyLabels: Readonly<Record<TeamworkApproval['kind'], string>> = { delete: '保留', 'oversized-file': '跳过此文件', write: '拒绝', command: '拒绝', other: '拒绝' }

function toChoiceAction({ kind, choices, canUndo, fileNames }: TeamworkApproval, choice: TeamworkApprovalChoice): TeamworkRequestAction {
  // 有「复制后修改」时，那一个才是不会丢东西的主按钮。
  const copies = choices.includes('edit-copy')
  if (choice === 'edit-copy') return { id: choice, label: '复制后修改', variant: 'primary' }
  if (choice === 'deny') {
    const skipBatch = fileNames.length > 1 && (kind === 'oversized-file' || kind === 'delete')
    return { id: choice, label: skipBatch ? '跳过整批' : denyLabels[kind], variant: kind === 'oversized-file' ? 'quiet' : 'plain' }
  }
  const direct = copies || kind === 'oversized-file' || (kind === 'delete' && !canUndo)
  return { id: choice, label: copies ? '直接修改' : allowLabels[kind], variant: direct ? 'plain' : 'primary' }
}

function describeApproval({ kind, detail, canUndo }: TeamworkApproval): string {
  // AI 的说明即使提到「无法撤销」，也不能代替星芒自己的提醒。
  if (kind === 'other' && detail) return `${canUndo ? '' : '此操作无法撤销。'}${spokenByProvider}${detail}`
  if (canUndo) return detail ?? (kind === 'delete' ? '删除前会先尝试备份。无法备份时不会直接删除。' : '已备份，可撤销。')
  if (detail?.includes('无法撤销')) return detail
  if (kind === 'oversized-file') return '文件太大，无法备份，直接修改后无法撤销。'
  return `此操作无法撤销。${detail ?? ''}`
}

function toApprovalRequest(approval: TeamworkApproval): TeamworkRequest {
  return {
    id: approval.approvalId,
    providerId: approval.providerId,
    tone: 'ask',
    title: approval.choices.some((choice) => choice !== 'deny') ? `${approval.title}？` : approval.title,
    detail: describeApproval(approval),
    files: approval.fileNames.map((name) => ({ name, icon: iconOf(name) })),
    command: approval.command ?? undefined,
    actions: approval.choices.map((choice) => toChoiceAction(approval, choice)),
  }
}

/** 客户点的按钮要做什么。跟按钮放在一起，界面不另外猜。 */
export type RequestCommand =
  | { readonly kind: 'approval'; readonly approvalId: string; readonly choice: TeamworkApprovalChoice }
  | { readonly kind: 'task'; readonly taskId: string; readonly action: TeamworkTaskAction }
  | { readonly kind: 'recharge' }

interface TaskOption {
  readonly label: string
  readonly command: RequestCommand
}

function listTaskOptions(task: StoredTask, snapshot: TeamworkSnapshot): ReadonlyArray<TaskOption> {
  const { taskId, interruption, decision, phase, reviews } = task
  const act = (label: string, action: TeamworkTaskAction): TaskOption => ({ label, command: { kind: 'task', taskId, action } })
  const skip = act('跳过此任务', { kind: 'skip' })
  const accept = act('直接采用', { kind: task.hasPendingNote ? 'accept-without-note' : 'accept' })
  if (interruption) {
    const resume = act(interruption.hasProgress ? '继续' : '重试', { kind: 'resume' })
    const [other] = interruption.switchChoices
    return [
      ...interruption.allowTopup ? [{ label: '充值', command: { kind: 'recharge' } } as const] : [],
      ...other ? [phase === 'review' ? act(`由 ${other.displayName} 检查`, { kind: 'review-again', providerId: other.providerId }) : act(`由 ${other.displayName} 继续`, { kind: 'switch-provider', providerId: other.providerId })] : [],
      // 只是检查没做成，活已经做完了。没有这个按钮，客户只剩重试和跳过，做好的也算「已跳过」。
      // 模型用不了时重试多半还是不成，把能走通的排在前面。
      ...phase !== 'review' ? [resume] : interruption.kind === 'model-unavailable' ? [accept, resume] : [resume, accept],
      skip,
    ]
  }
  if (!decision) return []
  if (phase === 'work') return [act(decision.kind === 'file-conflict' ? '核对文件后继续' : '继续', { kind: 'resume' }), skip]
  const last = reviews.at(-1)
  const other = snapshot.providers.find(({ providerId, canReview, available }) => canReview && available && providerId !== task.providerId && providerId !== task.reviewerProviderId)
  return [
    accept,
    last?.verdict === 'returned' ? act('继续修改', { kind: 'return', reason: last.summary ?? '请按检查意见修改。' }) : act('重新检查', { kind: 'resume' }),
    ...other ? [act(`由 ${other.displayName} 检查`, { kind: 'review-again', providerId: other.providerId })] : [],
    skip,
  ]
}

function describeTrouble(task: StoredTask, name: string): Pick<TeamworkRequest, 'title' | 'tone' | 'detail'> | null {
  const warning = task.phase === 'review' && task.hasPendingNote ? '还有补充要求未落实。' : ''
  if (task.interruption) {
    const { kind, customerMessage } = task.interruption
    const title = kind === 'insufficient-balance' ? '余额不足'
      : kind === 'local-network-offline' ? '网络已断开'
        : kind === 'model-unavailable' ? `${name} 的模型暂不可用` : `${name} 已中断`
    return { tone: 'error', title, detail: `「${task.title}」${customerMessage}${warning}` }
  }
  if (!task.decision) return null
  return { tone: 'ask', title: `「${task.title}」待处理`, detail: task.decision.customerMessage + warning }
}

export interface TaskRequest {
  readonly request: TeamworkRequest
  readonly commands: Readonly<Record<string, RequestCommand>>
}

/** 要客户处理的每一件事。停下来以后都收起来，先点「继续」。 */
export function listRequests(snapshot: TeamworkSnapshot): ReadonlyArray<TaskRequest> {
  if (phases[snapshot.status] !== 'running') return []
  const approvals = snapshot.approvals.map((approval): TaskRequest => ({
    request: toApprovalRequest(approval),
    commands: Object.fromEntries(approval.choices.map((choice) => [choice, { kind: 'approval', approvalId: approval.approvalId, choice }])),
  }))
  // 已经在跑的任务仍能等客户点头。换人、重试等会派新任务，等保存成功再给。
  if (snapshot.savePending) return approvals
  const troubles = snapshot.tasks.flatMap((task): TaskRequest[] => {
    const providerId = task.phase === 'review' ? task.reviewerProviderId ?? task.providerId : task.providerId
    const name = snapshot.providers.find((provider) => provider.providerId === providerId)?.displayName ?? describeMissingProvider(providerId).name
    const trouble = describeTrouble(task, name)
    if (!trouble) return []
    const options = listTaskOptions(task, snapshot)
    const promoteFirst = task.decision?.kind !== 'file-conflict'
    return [{
      request: { ...trouble, id: `task-${task.taskId}`, providerId, actions: options.map(({ label }, index) => ({
        id: String(index), label, variant: index === 0 && promoteFirst ? 'primary' : index === options.length - 1 ? 'quiet' : 'plain',
      })) },
      commands: Object.fromEntries(options.map(({ command }, index) => [String(index), command])),
    }]
  })
  return [...approvals, ...troubles]
}

function toEntry(entry: StoredEntry): TeamworkEntry {
  const { entryId: id } = entry
  switch (entry.kind) {
    case 'customer-message':
    case 'coordinator-message': return { id, kind: entry.kind, text: entry.text }
    case 'task-completed': return { id, kind: entry.kind, taskId: entry.taskId }
    case 'task-returned': return { id, kind: entry.kind, taskId: entry.taskId, reason: entry.reason }
    case 'notice': return { id, kind: entry.kind, icon: noticeIcons[entry.icon], text: entry.text }
    case 'question-answered': return {
      id, kind: entry.kind, skipped: entry.skipped,
      answers: entry.questions.map(({ question, secretInput }, index) => ({ question, answer: entry.answerLabels[index] || undefined, ...(secretInput ? { secret: true } : {}) })),
    }
  }
}

export function toFileChange(item: TaskRollbackFileItem): TeamworkFileChange {
  return {
    id: item.fileChangeId,
    name: item.relativeLocation || item.displayName,
    icon: iconOf(item.displayName),
    kind: item.operation,
    providerId: item.executedByProviderId,
    undone: item.rollbackStatus === 'rolled-back',
    editedByCustomer: item.modifiedByCustomerAfterTask,
    editedLater: item.subsequentAiEdits.length > 0,
    blockedReason: item.canRollback ? undefined : item.cannotRollbackReason ?? '无法撤销',
    ...item.changeSource === 'command-diff-scan' ? { byCommand: true, irreversible: item.cannotRollbackCode === 'ran-by-command' } : {},
  }
}

function toTask(task: StoredTask, latestByLocation: ReadonlyMap<string, TaskRollbackFileItem>): TeamworkTask {
  const { artifact } = task
  const written = artifact && latestByLocation.get(artifact.location)
  const summary = [task.executionNotice ?? task.resultSummary, task.uncheckedNotice].filter(Boolean).join('。')
  return {
    id: task.taskId,
    title: task.title,
    stage: task.stage,
    providerId: task.providerId,
    suggestedProviderId: task.suggestedProviderId,
    reviewerId: task.reviewerProviderId ?? undefined,
    status: task.status,
    phase: task.phase,
    canChangeProvider: task.phase === 'work' && (task.status === 'interrupted' || task.status === 'needs-decision'),
    steps: task.steps.map(({ stepId, title, status }) => ({ id: stepId, title, status })),
    artifact: artifact ? { name: artifact.displayName, icon: artifactIcons[artifact.kind], exists: artifact.exists, undone: written?.rollbackStatus === 'rolled-back' } : undefined,
    resultSummary: summary || undefined,
    resultText: task.resultText,
    executionNotice: task.executionNotice,
    customerNote: task.customerNote ?? undefined,
    reviews: task.reviews.map(({ reviewId, reviewerProviderId, verdict, summary: text }) => ({ id: reviewId, providerId: reviewerProviderId, verdict: verdict === 'unreadable' ? 'failed' : verdict, summary: text ?? undefined })),
  }
}

type RollbackView = Pick<TaskRollbackSnapshot, 'files'> & Partial<Pick<TaskRollbackSnapshot, 'rollbackHistory' | 'taskStatus'>>

/** 历史按写入顺序追加。只跳过已经恢复的记录，遇到全失败或已失效的一次，不能替客户往前找。 */
export function teamworkRestore(rollback: RollbackView | null) {
  const current = findLast(rollback?.rollbackHistory ?? [], (item) => !item.undone)
  const record = rollback?.taskStatus !== 'running' && current?.canUndoRollback && current.outcome !== 'all-failed' ? current : undefined
  // 即使这批副本已经不可用，重开详情仍要能看到没恢复的文件和原因。
  const failures = current?.undoFailedFiles ?? []
  const retryFileChangeIds = record?.canRetryUndoFailedFiles ? failures.filter((file) => file.retryable).map((file) => file.fileChangeId) : []
  // 只有开始过恢复的那一批才有「还没轮到」。已保留的改动依旧是 rolled-back。
  const unattempted = new Set(record?.undoOutcome ? record.affectedFileChangeIds : [])
  for (const id of record?.skippedFileChangeIds ?? []) unattempted.delete(id)
  for (const file of failures) unattempted.delete(file.fileChangeId)
  const pending = unattempted.size ? rollback?.files.filter((file) => file.rollbackStatus === 'rolled-back' && unattempted.has(file.fileChangeId)) ?? [] : []
  return { record, failures, retryFileChangeIds, pending }
}

export function failureName({ relativeLocation, displayName }: Pick<TaskRollbackFailedFile, 'relativeLocation' | 'displayName'>): string {
  const location = relativeLocation || displayName
  return /^(?:[a-z]:|[\\/])/i.test(location) ? location.split(/[\\/]/).at(-1) || '文件' : location || '文件'
}

/** 主程序给的快照换成画面要的样子。只换样子，不替客户定任何事。 */
export function toTeamwork(snapshot: TeamworkSnapshot, rollback: RollbackView | null): Teamwork {
  const files = rollback?.files ?? []
  const { record: restore, failures: restoreFailures, retryFileChangeIds, pending } = teamworkRestore(rollback)
  const retryable = new Set(retryFileChangeIds)
  const failures = rollback?.rollbackHistory?.at(-1)?.failedFiles
  const failed = snapshot.status === 'plan-failed'
  // 仅能当主 AI 的也能列清单，领子任务时才不能选。
  const providers = snapshot.providers.map(({ providerId, displayName, available, unavailableLabel }) => ({
    id: providerId, name: displayName, logo: resolveProviderLogo(providerId),
    unavailableLabel: failed ? available ? undefined : unavailableLabel ?? '暂不可用' : unavailableLabel ?? undefined,
  }))
  if (failed && !providers.some(({ id }) => id === snapshot.coordinatorProviderId)) {
    const { id, name, logo } = describeMissingProvider(snapshot.coordinatorProviderId)
    providers.push({ id, name, logo, unavailableLabel: '暂不可用' })
  }
  // 撤销后继续写同一位置，主进程会追加一条记录。成果看最后一条，撤销清单仍保留每次改动。
  const latestByLocation = new Map(files.map((file) => [file.relativeLocation, file]))
  return {
    title: snapshot.title,
    request: snapshot.request,
    phase: phases[snapshot.status],
    savePending: snapshot.savePending,
    coordinatorId: snapshot.coordinatorProviderId,
    permissionMode: snapshot.permissionMode,
    coordinatorRejected: failed && (snapshot.coordinatorRejected === true || snapshot.rejectedCoordinatorIds?.includes(snapshot.coordinatorProviderId) === true),
    folderLabel: snapshot.folderName,
    reviewEnabled: snapshot.reviewEnabled,
    reviewAvailable: snapshot.reviewAvailable,
    consentedFiles: snapshot.consentedFiles,
    startBlockedReason: snapshot.startBlockedReason ?? undefined,
    planMayHaveCharged: failed && snapshot.planMayHaveCharged === true,
    providers,
    tasks: snapshot.tasks.map((task) => toTask(task, latestByLocation)),
    entries: snapshot.entries.map(toEntry),
    requests: listRequests(snapshot).map(({ request }) => request),
    summary: snapshot.summary,
    primaryTaskId: snapshot.primaryTaskId ?? undefined,
    changes: files.map(toFileChange),
    restoreCount: restore && (restore.undoOutcome ? pending.length + retryFileChangeIds.length : restore.affectedFileChangeIds.length),
    pendingRestores: pending.map((file) => ({ id: file.fileChangeId, name: failureName(file) })),
    undoFailures: failures?.map((file) => ({ id: file.fileChangeId, name: failureName(file), reason: file.reasonMessage })),
    restoreFailures: restoreFailures.map((file) => ({ id: file.fileChangeId, name: failureName(file), reason: file.reasonMessage, retryable: retryable.has(file.fileChangeId) })),
  }
}

export function findArtifactLocation(snapshot: TeamworkSnapshot, taskId: string): string | null {
  return snapshot.tasks.find((task) => task.taskId === taskId)?.artifact?.location ?? null
}

export function findRestorable(rollback: TaskRollbackSnapshot | null): string | undefined {
  return teamworkRestore(rollback).record?.rollbackRecordId
}

const historyStatuses: Readonly<Record<TeamworkSnapshot['status'], HistoryStatus | undefined>> = {
  planning: { kind: 'running', label: '进行中' },
  running: { kind: 'running', label: '进行中' },
  summarizing: { kind: 'running', label: '进行中' },
  'awaiting-start': { kind: 'waiting', label: '待开始', answer: false },
  'awaiting-customer': { kind: 'waiting', label: '待处理', answer: false },
  stopped: { kind: 'stopped', label: '已停止' },
  'plan-failed': { kind: 'failed', label: '未完成' },
  completed: undefined,
}

export const teamworkEntryPrefix = 'teamwork:'

export function toTeamworkHistoryEntry({ conversationId, title, status, coordinatorProviderId, updatedAt }: TeamworkListItem): HistoryEntry {
  const { name, logo } = describeMissingProvider(coordinatorProviderId)
  return { id: `${teamworkEntryPrefix}${conversationId}`, title, provider: { id: coordinatorProviderId, name, logo }, icon: 'workflow', status: historyStatuses[status], updatedAt, menu: false }
}
