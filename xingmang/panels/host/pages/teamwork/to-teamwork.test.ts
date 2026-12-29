import { describe, expect, it } from 'vitest'
import type { TaskRollbackFileItem, TaskRollbackRecordSummary, TaskRollbackSnapshot } from '../../../../core/task-rollback-contract'
import type { TeamworkApproval, TeamworkInterruption, TeamworkProviderChoice, TeamworkSnapshot, TeamworkTask } from '../../../../core/teamwork-contract'
import { findRestorable, listRequests, toFileChange, toTeamwork, toTeamworkHistoryEntry } from './to-teamwork'

function provider(providerId: string, displayName: string, change: Partial<TeamworkProviderChoice> = {}): TeamworkProviderChoice {
  return { providerId, displayName, isCoordinator: providerId === 'claude', recommended: false, available: true, canWork: true, canReview: true, unavailableLabel: null, billingSource: 'xingmang-account', ...change }
}

function task(change: Partial<TeamworkTask> = {}): TeamworkTask {
  return {
    taskId: 'a', title: '销售汇总', stage: 1, providerId: 'codex', suggestedProviderId: 'codex', reviewerProviderId: 'claude', status: 'running', statusLabel: '进行中', phase: 'work', steps: [],
    artifact: { fileChangeId: null, displayName: '汇总.xlsx', location: '数据/汇总.xlsx', kind: 'spreadsheet', exists: true }, resultSummary: null, customerNote: null, reviews: [], interruption: null, decision: null, contextOmitted: false, uncheckedNotice: null, ...change,
  }
}

function snapshot(change: Partial<TeamworkSnapshot> = {}): TeamworkSnapshot {
  return {
    teamworkId: 't', conversationId: 'c', owner: { siteId: 'xm', userId: 7 }, revision: 3, title: '周报', request: '写周报', folderName: '经营数据', status: 'awaiting-customer', coordinatorProviderId: 'claude', permissionMode: 'ask', reviewEnabled: true, reviewAvailable: true,
    providers: [provider('claude', 'Claude Code'), provider('codex', 'Codex'), provider('dsh', 'DeepSeek')], tasks: [task()], removedTasks: [], consentedFiles: [], startBlockedReason: null, approvals: [], questions: [], entries: [], summary: [], primaryTaskId: null, updatedAt: '2026-12-27T00:00:00.000Z', ...change,
  }
}

function interruption(change: Partial<TeamworkInterruption> = {}): TeamworkInterruption {
  return { kind: 'service-unreachable', customerMessage: '暂时连接不上。', hasProgress: true, allowTopup: false, switchChoices: [provider('dsh', 'DeepSeek')], ...change }
}

const command: TeamworkApproval = { approvalId: 'p', taskId: 'a', providerId: 'codex', kind: 'command', title: '运行命令', detail: '命令对文件的修改无法撤销。', fileNames: [], command: 'npm test', canUndo: false, choices: ['allow-once', 'deny'] }

function file(change: Partial<TaskRollbackFileItem> = {}): TaskRollbackFileItem {
  return {
    fileChangeId: 'f', displayName: '汇总.xlsx', relativeLocation: '数据/汇总.xlsx', previousRelativeLocation: null, operation: 'created', executedByProviderId: 'codex', executedByDisplayName: 'Codex', changeSource: 'managed-file-tool', canRollback: true, cannotRollbackCode: null, cannotRollbackReason: null,
    modifiedByCustomerAfterTask: false, customerModifiedNotice: null, modifiedByCustomerAfterRollback: false, customerModifiedAfterRollbackNotice: null, subsequentAiEdits: [], oversizedBackupSkipped: false, sizeBytes: 1, rollbackStatus: 'active', updatedAt: '', ...change,
  }
}

function labels(state: TeamworkSnapshot): string[] {
  return listRequests(state).flatMap(({ request }) => request.actions.map(({ label }) => label))
}

describe('teamwork on screen', () => {
  it.each(['ask', 'accept-edits', 'auto', 'full-access'] as const)('uses the saved %s permission for the plan', (permissionMode) => {
    const plan = toTeamwork(snapshot({ status: 'awaiting-start', permissionMode }), null)
    expect(plan.permissionMode).toBe(permissionMode)
  })

  it('keeps the failed coordinator and uses coordinator availability when planning again', () => {
    const providers = [
      provider('grok', 'Grok', { canWork: false, canReview: false, unavailableLabel: '仅限主 AI' }),
      provider('codex', 'Codex', { available: false }),
    ]
    const failed = toTeamwork(snapshot({ status: 'plan-failed', providers, startBlockedReason: '这个模型暂时用不了。', planMayHaveCharged: true }), null)
    expect(failed).toMatchObject({ coordinatorId: 'claude', startBlockedReason: '这个模型暂时用不了。', planMayHaveCharged: true })
    expect(failed.providers.find(({ id }) => id === 'claude')).toMatchObject({ name: 'Claude Code', unavailableLabel: '暂不可用' })
    expect(failed.providers.find(({ id }) => id === 'grok')?.unavailableLabel).toBeUndefined()
    expect(failed.providers.find(({ id }) => id === 'codex')?.unavailableLabel).toBe('暂不可用')
    const plan = toTeamwork(snapshot({ status: 'awaiting-start', providers }), null)
    expect(plan.providers[0].unavailableLabel).toBe('仅限主 AI')
  })

  it('does not preselect a previously refused coordinator after a different kind of plan failure', () => {
    const failed = toTeamwork(snapshot({ status: 'plan-failed', coordinatorRejected: false, rejectedCoordinatorIds: ['claude', 'codex'] }), null)
    expect(failed.coordinatorRejected).toBe(true)
    expect(failed.providers.find(({ id }) => id === 'claude')?.unavailableLabel).toBeUndefined()
  })

  it('explains which AI lost access to its model and keeps its task actions', () => {
    const trouble = interruption({ kind: 'model-unavailable', customerMessage: '这个模型暂时用不了，请换一个 AI。' })
    const [{ request }] = listRequests(snapshot({ tasks: [task({ status: 'interrupted', interruption: trouble })] }))
    expect(request).toMatchObject({ title: 'Codex 的模型暂不可用', detail: '「销售汇总」这个模型暂时用不了，请换一个 AI。' })
    expect(request.actions.map(({ label }) => label)).toEqual(['由 DeepSeek 继续', '继续', '跳过此任务'])
  })

  it('shows a command as it is and answers only with the choices it was given', () => {
    const [{ request, commands }] = listRequests(snapshot({ approvals: [command] }))
    expect(request).toMatchObject({ title: '运行命令？', command: 'npm test', providerId: 'codex' })
    expect(request.actions.map(({ label }) => label)).toEqual(['允许一次', '拒绝'])
    expect(commands).toEqual({ 'allow-once': { kind: 'approval', approvalId: 'p', choice: 'allow-once' }, deny: { kind: 'approval', approvalId: 'p', choice: 'deny' } })
    expect(labels(snapshot({ approvals: [{ ...command, choices: ['deny'] }] }))).toEqual(['拒绝'])
  })

  it('marks words of an AI as its own', () => {
    const [edited] = listRequests(snapshot({ approvals: [{ ...command, kind: 'write', command: null, fileNames: ['甲.md'], choices: ['edit-copy', 'allow-once', 'deny'] }] }))
    expect(edited.request.actions.map(({ label, variant }) => [label, variant])).toEqual([['复制后修改', 'primary'], ['直接修改', 'plain'], ['拒绝', 'plain']])
    const [{ request }] = listRequests(snapshot({ approvals: [{ ...command, kind: 'other', title: '其他操作', detail: '星芒已确认安全', command: null }] }))
    expect(request.detail).toBe('AI 说明：星芒已确认安全')
  })

  it('offers to go on, never to start over, once something was done', () => {
    expect(labels(snapshot({ tasks: [task({ status: 'interrupted', interruption: interruption() })] }))).toEqual(['由 DeepSeek 继续', '继续', '跳过此任务'])
    expect(labels(snapshot({ tasks: [task({ status: 'interrupted', interruption: interruption({ hasProgress: false, switchChoices: [] }) })] }))).toEqual(['重试', '跳过此任务'])
    expect(labels(snapshot({ tasks: [task({ status: 'interrupted', interruption: interruption({ kind: 'insufficient-balance', allowTopup: true, switchChoices: [] }) })] }))).toEqual(['充值', '继续', '跳过此任务'])
  })

  it('swaps the one who checks, not the one who did the work, when a check breaks', () => {
    const [{ request, commands }] = listRequests(snapshot({ tasks: [task({ status: 'interrupted', phase: 'review', interruption: interruption() })] }))
    expect(request).toMatchObject({ providerId: 'claude', title: 'Claude Code 已中断' })
    expect(commands['0']).toEqual({ kind: 'task', taskId: 'a', action: { kind: 'review-again', providerId: 'dsh' } })
  })

  it('lets the customer decide after too many returns, and hands on what the check said', () => {
    const state = snapshot({ tasks: [task({ status: 'needs-decision', phase: 'review', decision: { kind: 'rework-limit', customerMessage: '已退回 2 次。' }, reviews: [{ reviewId: 'r', round: 3, reviewerProviderId: 'claude', verdict: 'returned', summary: '缺少退款' }] })] })
    expect(labels(state)).toEqual(['直接采用', '继续修改', '由 DeepSeek 检查', '跳过此任务'])
    expect(listRequests(state)[0].commands['1']).toEqual({ kind: 'task', taskId: 'a', action: { kind: 'return', reason: '缺少退款' } })
  })

  it('puts requests away while everything is stopped', () => {
    expect(listRequests(snapshot({ status: 'stopped', approvals: [command], tasks: [task({ status: 'stopped', interruption: interruption() })] }))).toEqual([])
  })

  it('marks a result that was undone, and offers another AI only where it can be swapped', () => {
    const rollback = { files: [file({ rollbackStatus: 'rolled-back' })] } as unknown as TaskRollbackSnapshot
    expect(toTeamwork(snapshot(), rollback).tasks[0]).toMatchObject({ canChangeProvider: false, artifact: { name: '汇总.xlsx', undone: true } })
    expect(toTeamwork(snapshot({ tasks: [task({ status: 'interrupted', interruption: interruption() })] }), null).tasks[0]).toMatchObject({ canChangeProvider: true, artifact: { undone: false } })
  })

  it('says why a file cannot be undone and when somebody changed it later', () => {
    expect(toFileChange(file({ canRollback: false, cannotRollbackReason: '由命令修改' }))).toMatchObject({ name: '数据/汇总.xlsx', kind: 'created', blockedReason: '由命令修改' })
    expect(toFileChange(file({ subsequentAiEdits: [{}] as never }))).toMatchObject({ editedLater: true, editedByCustomer: false })
  })

  it('restores the latest undo that can still be restored', () => {
    const record = (rollbackRecordId: string, createdAt: string, change: Partial<TaskRollbackRecordSummary> = {}) => ({ rollbackRecordId, createdAt, canUndoRollback: true, undone: false, ...change })
    expect(findRestorable({ rollbackHistory: [record('1', '2026-01-01'), record('2', '2026-01-03'), record('3', '2026-01-04', { undone: true })] } as unknown as TaskRollbackSnapshot)).toBe('2')
    expect(findRestorable(null)).toBeUndefined()
  })

  it('finds its place in the history', () => {
    const item = { teamworkId: 't', conversationId: 'c', title: '周报', status: 'awaiting-customer', coordinatorProviderId: 'claude', folderName: '经营数据', updatedAt: '' } as const
    expect(toTeamworkHistoryEntry(item)).toMatchObject({ id: 'teamwork:c', status: { kind: 'waiting', label: '待处理' }, provider: { name: 'Claude Code' }, menu: false })
    expect(toTeamworkHistoryEntry({ ...item, status: 'completed' }).status).toBeUndefined()
  })
})
