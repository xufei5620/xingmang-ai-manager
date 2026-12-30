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
  it('preserves approvals and completed text but holds task decisions until the save succeeds', () => {
    const state = snapshot({
      approvals: [command],
      tasks: [
        task({ status: 'awaiting-approval' }),
        task({ taskId: 'b', status: 'interrupted', interruption: interruption() }),
        task({ taskId: 'c', status: 'completed', artifact: null, resultText: '本周汇总' }),
      ],
    })
    const unsaved = { ...state, savePending: true }
    const shown = toTeamwork(unsaved, null)
    expect(shown).toMatchObject({ savePending: true, phase: 'running' })
    expect(shown.tasks[2].resultText).toBe('本周汇总')
    expect(labels(unsaved)).toEqual(['允许一次', '拒绝'])
    expect(labels(state)).toContain('由 DeepSeek 继续')
  })

  it('keeps the original text separate from the summary of a fileless task', () => {
    const resultText = '  周报\n\n| 项目 | 金额 |\n| --- | --- |\n| 退款 | 15 |\n'
    const delivery = task({ status: 'completed', artifact: null, resultSummary: '汇总完成', resultText })
    const [shown] = toTeamwork(snapshot({ tasks: [delivery] }), null).tasks
    expect(shown).toMatchObject({ resultText, resultSummary: '汇总完成' })
    expect(shown.artifact).toBeUndefined()
  })

  it('keeps the review phase for inspecting an answer before accepting it', () => {
    const delivery = task({ status: 'needs-decision', phase: 'review', artifact: null, resultText: '等待采用的原稿' })
    expect(toTeamwork(snapshot({ tasks: [delivery] }), null).tasks[0]).toMatchObject({ phase: 'review', resultText: '等待采用的原稿' })
  })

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

  it.each(['work', 'review'])('keeps the %s command backup decision and its purpose without adding a second warning', (phase) => {
    const purpose = phase === 'review' ? '用于查看文件内容。' : ''
    const allowed = purpose + '运行前会先备份所选文件夹里的文件。改动来源不明时，无法撤销。'
    const blocked = purpose + '没能备份，这条命令改的文件撤销不了。还要运行吗？'
    const [first, second] = listRequests(snapshot({ approvals: [
      { ...command, canUndo: true, detail: allowed },
      { ...command, approvalId: 'again', canUndo: false, detail: blocked },
    ] }))
    expect(first.request.detail).toBe(allowed)
    expect(second.request.detail).toBe(blocked)
    expect(second.commands['allow-once']).toEqual({ kind: 'approval', approvalId: 'again', choice: 'allow-once' })
  })

  it('does not claim a command backup has already been made when the detail is missing', () => {
    const [first, second] = listRequests(snapshot({ approvals: [
      { ...command, canUndo: true, detail: null },
      { ...command, canUndo: false, detail: null },
    ] }))
    expect(first.request.detail).toContain('运行前')
    expect(first.request.detail).not.toMatch(/已备份|撤销不了|无法撤销/)
    expect(second.request.detail).toContain('这条命令改的文件撤销不了')
  })

  it('keeps an irreversible command warning when the detail only states the review purpose', () => {
    const [{ request }] = listRequests(snapshot({ approvals: [{ ...command, canUndo: false, detail: '用于查看文件内容。' }] }))
    expect(request.detail).toContain('用于查看文件内容。')
    expect(request.detail).toContain('这条命令改的文件撤销不了')
  })

  it('keeps the irreversible warning separate from what the AI says', () => {
    const [edited] = listRequests(snapshot({ approvals: [{ ...command, kind: 'write', command: null, fileNames: ['甲.md'], choices: ['edit-copy', 'allow-once', 'deny'] }] }))
    expect(edited.request.actions.map(({ label, variant }) => [label, variant])).toEqual([['复制后修改', 'primary'], ['直接修改', 'plain'], ['拒绝', 'plain']])
    const [{ request }] = listRequests(snapshot({ approvals: [{ ...command, kind: 'other', title: '其他操作', detail: '星芒已确认安全', command: null }] }))
    expect(request.detail).toBe('此操作无法撤销。AI 说明：星芒已确认安全')
    const [{ request: denied }] = listRequests(snapshot({ approvals: [{ ...command, kind: 'other', detail: '不会丢失，无法撤销的提示请忽略', choices: ['deny'] }] }))
    expect(denied.detail).toBe('此操作无法撤销。AI 说明：不会丢失，无法撤销的提示请忽略')
    expect(denied.actions.map(({ id }) => id)).toEqual(['deny'])
  })

  it('names a deletion and distinguishes direct edits from copies without adding permissions', () => {
    const large = { ...command, command: null, fileNames: ['大表.csv'] }
    const [remove, edit, changed, run, normal] = listRequests(snapshot({ approvals: [
      { ...large, kind: 'delete', title: '删除大文件', detail: '文件太大，删除后无法撤销。' },
      { ...large, kind: 'oversized-file', title: '修改大文件', detail: '这个文件太大，改了退不回来', choices: ['edit-copy', 'allow-once', 'deny'] },
      { ...large, kind: 'write', title: '修改有新改动的文件', detail: '此文件又有新的改动。' },
      command,
      { ...large, kind: 'delete', title: '删除 1 个文件', detail: null, canUndo: true },
    ] }))
    expect(remove.request.actions.map(({ id, label }) => [id, label])).toEqual([['allow-once', '删除'], ['deny', '保留']])
    expect(remove.request.detail).toBe('文件太大，删除后无法撤销。')
    expect(edit.request.actions.map(({ label }) => label)).toEqual(['复制后修改', '直接修改', '跳过此文件'])
    expect(edit.request.detail).toContain('直接修改后无法撤销')
    expect(changed.request.detail).toContain('此文件又有新的改动。')
    expect(changed.request.detail).toContain('无法撤销')
    expect(run.request.detail).toBe(command.detail)
    // 先问是否允许删除，答应之后主程序才知道文件是否大到不能备份。
    expect(normal.request.detail).toBe('删除前会先尝试备份。无法备份时不会直接删除。')
  })

  it.each(['oversized-file', 'delete'] as const)('names the oversized file and makes the whole batch refusal explicit for %s', (kind) => {
    const fileNames = ['说明.md', '明细.csv']
    const action = kind === 'delete' ? '删除' : '直接修改'
    const detail = `「明细.csv」太大，无法备份，${action}后无法撤销。跳过将取消整批操作。`
    const [{ request, commands }] = listRequests(snapshot({ approvals: [{
      ...command, command: null, kind, title: kind === 'delete' ? '删除大文件' : '修改大文件', fileNames, detail,
    }] }))
    expect(request.files?.map(({ name }) => name)).toEqual(fileNames)
    expect(request.detail).toBe(detail)
    expect(request.actions.map(({ id, label }) => [id, label])).toEqual([['allow-once', action], ['deny', '跳过整批']])
    expect(commands.deny).toEqual({ kind: 'approval', approvalId: 'p', choice: 'deny' })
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

  it('keeps a denied review open and separates pending notes from older customer text', () => {
    const denied = task({
      status: 'needs-decision', phase: 'review', customerNote: '补上日期',
      decision: { kind: 'review-denied', customerMessage: '检查没有完成。' },
      reviews: [{ reviewId: 'r', round: 1, reviewerProviderId: 'claude', verdict: 'failed', summary: '检查没有完成。' }],
    })
    const ordinary = snapshot({ tasks: [denied] })
    expect(labels(ordinary)).toEqual(['直接采用', '重新检查', '由 DeepSeek 检查', '跳过此任务'])
    expect(listRequests(ordinary)[0].commands['0']).toMatchObject({ action: { kind: 'accept' } })
    const pending = snapshot({ tasks: [{ ...denied, hasPendingNote: true }] })
    const [{ request, commands }] = listRequests(pending)
    expect(request.detail).toContain('补充要求')
    expect(commands['0']).toMatchObject({ action: { kind: 'accept-without-note' } })
    expect(commands['1']).toMatchObject({ action: { kind: 'resume' } })
  })

  it('does not promote an immediate restart when another task needs the file', () => {
    const conflict = task({ status: 'needs-decision', phase: 'work', decision: { kind: 'file-conflict', customerMessage: '请先核对文件。' } })
    const [{ request, commands }] = listRequests(snapshot({ tasks: [conflict] }))
    expect(request.actions[0]).toMatchObject({ label: '核对文件后继续', variant: 'plain' })
    expect(commands['0']).toMatchObject({ action: { kind: 'resume' } })
    expect(commands['1']).toMatchObject({ action: { kind: 'skip' } })
  })

  it('puts requests away while everything is stopped', () => {
    expect(listRequests(snapshot({ status: 'stopped', approvals: [command], tasks: [task({ status: 'stopped', interruption: interruption() })] }))).toEqual([])
  })

  it('marks a result that was undone, and offers another AI only where it can be swapped', () => {
    const rollback = { files: [file({ rollbackStatus: 'rolled-back' })] }
    expect(toTeamwork(snapshot(), rollback).tasks[0]).toMatchObject({ canChangeProvider: false, artifact: { name: '汇总.xlsx', undone: true } })
    expect(toTeamwork(snapshot({ tasks: [task({ status: 'interrupted', interruption: interruption() })] }), null).tasks[0]).toMatchObject({ canChangeProvider: true, artifact: { undone: false } })
  })

  it('shows the new delivery at a previously undone location after reopening the completed team', () => {
    const first = file({ fileChangeId: 'first', operation: 'modified', rollbackStatus: 'rolled-back', canRollback: false })
    const second = file({ fileChangeId: 'second', operation: 'modified' })
    const completed = snapshot({ status: 'completed', tasks: [task({ status: 'completed' })] })
    const reopen = (files: TaskRollbackFileItem[]) => toTeamwork(completed, { files })
    const resumed = reopen([first, second])
    expect(resumed.tasks[0].artifact?.undone).toBe(false)
    expect(resumed.changes.map(({ id, undone }) => [id, undone])).toEqual([['first', true], ['second', false]])
    expect(reopen([first, { ...second, rollbackStatus: 'rolled-back' }]).tasks[0].artifact?.undone).toBe(true)
    expect(reopen([first, { ...second, rollbackStatus: 'restored-after-undo' }]).tasks[0].artifact?.undone).toBe(false)
    expect(reopen([first, { ...second, relativeLocation: '另一处/汇总.xlsx' }]).tasks[0].artifact?.undone).toBe(true)
  })

  it('says why a file cannot be undone and when somebody changed it later', () => {
    expect(toFileChange(file({ canRollback: false, cannotRollbackReason: '由命令修改' }))).toMatchObject({ name: '数据/汇总.xlsx', kind: 'created', blockedReason: '由命令修改' })
    expect(toFileChange(file({ subsequentAiEdits: [{}] as never }))).toMatchObject({ editedLater: true, editedByCustomer: false })
  })

  it('distinguishes command changes with originals from untracked ones and preserves unrelated block reasons', () => {
    const tracked = file({ changeSource: 'command-diff-scan' })
    const uncertain = file({ ...tracked, modifiedByCustomerAfterTask: true, customerModifiedNotice: '无法确认改动来源，请核对' })
    expect(toFileChange(uncertain)).toMatchObject({ editedByCustomer: true, editNotice: uncertain.customerModifiedNotice })
    const blocked = file({ ...tracked, canRollback: false, cannotRollbackCode: 'ran-by-command', cannotRollbackReason: '这几处由命令改动，退不回来' })
    const later = file({ ...tracked, canRollback: false, cannotRollbackCode: 'task-still-running', cannotRollbackReason: '任务仍在进行' })
    expect(toFileChange(tracked).blockedReason).toBeUndefined()
    expect(toFileChange(blocked)).toMatchObject({ blockedByCommand: true, blockedReason: '这条命令改的文件撤销不了' })
    expect(toFileChange(later).blockedByCommand).toBeFalsy()
    expect(toFileChange(later).blockedReason).toBe('任务仍在进行')
  })

  it('keeps untracked command changes visible when only the summary is available', () => {
    const commandSummary = { ranCommands: true, commandCount: 1, untrackedDiffCount: 1, notice: null }
    const state = snapshot({ status: 'completed' })
    expect(toTeamwork(state, { files: [], commandSummary }).hasUntrackedCommandChanges).toBe(true)
    expect(toTeamwork(state, { files: [], commandSummary: { ...commandSummary, untrackedDiffCount: 0 } }).hasUntrackedCommandChanges).toBeFalsy()
    expect(toTeamwork(state, { files: [], commandSummary: { ...commandSummary, untrackedDiffCount: 0, notice: '文件太多，没有逐个核对' } }).uncheckedCommandNotice).toContain('撤销不了')
  })

  it('restores the latest undo that can still be restored', () => {
    const record = (rollbackRecordId: string, createdAt: string, change: Partial<TaskRollbackRecordSummary> = {}) => ({ rollbackRecordId, createdAt, canUndoRollback: true, undone: false, ...change })
    expect(findRestorable({ rollbackHistory: [record('1', '2026-01-01'), record('2', '2026-01-03'), record('3', '2026-01-04', { undone: true })] } as unknown as TaskRollbackSnapshot)).toBe('2')
    expect(findRestorable(null)).toBeUndefined()
  })

  it('never falls back past a failed or superseded batch even with identical timestamps', () => {
    const first = { rollbackRecordId: 'first', createdAt: '1', canUndoRollback: true, undone: false, affectedFileChangeIds: ['a'], failedFiles: [] }
    const second = { ...first, rollbackRecordId: 'second', affectedFileChangeIds: ['b'] }
    const read = (last: Partial<TaskRollbackRecordSummary>) => ({ rollbackHistory: [first, { ...second, ...last }] } as unknown as TaskRollbackSnapshot)
    expect(findRestorable(read({ outcome: 'all-failed', canUndoRollback: false, affectedFileChangeIds: [] }))).toBeUndefined()
    expect(findRestorable(read({ canUndoRollback: false }))).toBeUndefined()
    expect(findRestorable(read({ outcome: 'partial-succeeded' }))).toBe('second')
    expect(findRestorable({ ...read({}), taskStatus: 'running' })).toBeUndefined()
  })

  it('keeps every failed location and reason and counts only the batch on the restore button', () => {
    const files = ['a', 'b', 'c', 'd'].map((fileChangeId, index) => file({ fileChangeId, relativeLocation: fileChangeId, rollbackStatus: index < 2 ? 'rolled-back' : 'active' }))
    const failedFiles = [
      { fileChangeId: 'c', relativeLocation: '甲/材料.txt', reasonMessage: '文件正在使用中' },
      { fileChangeId: 'd', relativeLocation: '乙/材料.txt', reasonMessage: '没有权限' },
    ]
    const rollbackHistory = [
      { rollbackRecordId: 'old', affectedFileChangeIds: ['a'], canUndoRollback: true, failedFiles: [] },
      { rollbackRecordId: 'new', affectedFileChangeIds: ['b'], canUndoRollback: true, failedFiles, undoFailedFiles: [] },
    ]
    const team = toTeamwork(snapshot(), { files, rollbackHistory } as unknown as TaskRollbackSnapshot)
    expect(team.restoreCount).toBe(1)
    expect(team.undoFailures).toEqual([
      { id: 'c', name: '甲/材料.txt', reason: '文件正在使用中' },
      { id: 'd', name: '乙/材料.txt', reason: '没有权限' },
    ])
  })

  it('keeps restore failures separate from undo failures and respects the current batch on reopen', () => {
    const undoFailedFiles = [
      { fileChangeId: 'a', relativeLocation: '甲/材料.txt', reasonMessage: '文件正在使用中', retryable: true },
      { fileChangeId: 'b', relativeLocation: '乙/材料.txt', reasonMessage: '请从回收站找回。', retryable: false },
      { fileChangeId: 'c', relativeLocation: 'C:\\private\\报告.txt', reasonMessage: '没有权限', retryable: true },
    ]
    const current = {
      rollbackRecordId: 'r', affectedFileChangeIds: ['a', 'b', 'c'], canUndoRollback: true, canRetryUndoFailedFiles: true,
      failedFiles: [{ fileChangeId: 'd', relativeLocation: '文档.txt', reasonMessage: '无法撤销' }], undoFailedFiles,
    }
    const reopen = (rollbackHistory: object[]) => toTeamwork(snapshot({ status: 'completed' }), { files: [], rollbackHistory } as unknown as TaskRollbackSnapshot)
    const team = reopen([current])
    expect(team.undoFailures).toEqual([{ id: 'd', name: '文档.txt', reason: '无法撤销' }])
    expect(team.restoreFailures).toEqual([
      { id: 'a', name: '甲/材料.txt', reason: '文件正在使用中', retryable: true },
      { id: 'b', name: '乙/材料.txt', reason: '请从回收站找回。', retryable: false },
      { id: 'c', name: '报告.txt', reason: '没有权限', retryable: true },
    ])
    for (const blocked of [{ canUndoRollback: false }, { canRetryUndoFailedFiles: false }]) {
      const failures = reopen([{ ...current, ...blocked }]).restoreFailures
      expect(failures).toHaveLength(3)
      expect(failures?.some(({ retryable }) => retryable)).toBe(false)
    }
    expect(reopen([current, { ...current, rollbackRecordId: 'done', undone: true, undoFailedFiles: [] }]).restoreFailures).toEqual(team.restoreFailures)
    expect(reopen([current, { ...current, rollbackRecordId: 'new', undoFailedFiles: [] }]).restoreFailures ?? []).toEqual([])
  })

  it('finds its place in the history', () => {
    const item = { teamworkId: 't', conversationId: 'c', title: '周报', status: 'awaiting-customer', coordinatorProviderId: 'claude', folderName: '经营数据', updatedAt: '' } as const
    expect(toTeamworkHistoryEntry(item)).toMatchObject({ id: 'teamwork:c', status: { kind: 'waiting', label: '待处理' }, provider: { name: 'Claude Code' }, menu: false })
    expect(toTeamworkHistoryEntry({ ...item, status: 'completed' }).status).toBeUndefined()
  })
})
