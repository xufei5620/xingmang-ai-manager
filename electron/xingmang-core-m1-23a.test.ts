import { describe, expect, it } from 'vitest'
import {
  TASK_FILE_OPERATIONS,
  TASK_ROLLBACK_BLOCK_REASONS,
  TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE,
  TASK_ROLLBACK_LIMITS,
  TASK_ROLLBACK_OVERSIZED_NOTICE,
  createMockUiBackend,
  type TaskRollbackDomainEvent,
  type TaskRollbackSnapshot,
} from '../xingmang/core'

describe('xingmang/core M1-23a taskRollback & second-AI review contracts', () => {
  it('requires authentication on all taskRollback operations', async () => {
    const backend = createMockUiBackend({ scenario: 'unauthenticated' })
    const checks = await Promise.all([
      backend.taskRollback.listTasks(),
      backend.taskRollback.getTaskSnapshot({ taskId: 'task-rollback-demo-1' }),
      backend.taskRollback.previewRollback({ taskId: 'task-rollback-demo-1', scope: 'whole-task' }),
      backend.taskRollback.executeRollback({
        taskId: 'task-rollback-demo-1',
        previewId: 'rb-prev-1',
        scope: 'whole-task',
      }),
      backend.taskRollback.undoRollback({ taskId: 'task-rollback-demo-1', rollbackRecordId: 'rb-rec-1' }),
      backend.taskRollback.listReviewCandidates({ taskId: 'task-rollback-demo-1' }),
      backend.taskRollback.requestReview({ taskId: 'task-rollback-demo-1', candidateId: 'rv-cand-1' }),
      backend.taskRollback.getReviews({ taskId: 'task-rollback-demo-1' }),
    ])
    for (const res of checks) {
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('UNAUTHENTICATED')
    }
  })

  it('exposes limits, 4 file operations, command untracked edits, interruption progress, external non-rollbackable items, and review rounds', async () => {
    expect(TASK_ROLLBACK_LIMITS).toEqual({
      maxSingleFileBytes: 200 * 1024 * 1024,
      maxTotalBackupBytes: 5 * 1024 * 1024 * 1024,
      retentionDays: 30,
    })
    expect(TASK_FILE_OPERATIONS).toEqual(['created', 'modified', 'moved', 'deleted'])
    expect(TASK_ROLLBACK_BLOCK_REASONS).toContain('ran-by-command')
    expect(TASK_ROLLBACK_BLOCK_REASONS).toContain('oversized-without-backup')
    expect(TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE).toContain('退不回来')
    expect(TASK_ROLLBACK_OVERSIZED_NOTICE).toContain('退不回来')

    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', userId: 77 })
    const listRes = await backend.taskRollback.listTasks()
    expect(listRes.ok).toBe(true)
    if (!listRes.ok) return
    expect(listRes.data.items.length).toBe(3)

    const demoSnapRes = await backend.taskRollback.getTaskSnapshot({ taskId: 'task-rollback-demo-1' })
    expect(demoSnapRes.ok).toBe(true)
    if (!demoSnapRes.ok) return
    const snap = demoSnapRes.data
    expect(snap.executedByProviderId).toBe('claude')
    expect(new Set(snap.files.map((f) => f.operation))).toEqual(new Set(['created', 'modified', 'moved', 'deleted']))
    const movedFile = snap.files.find((f) => f.operation === 'moved')
    expect(movedFile?.previousRelativeLocation).toBe('docs/old-guide.md')
    expect(snap.commandSummary.ranCommands).toBe(true)
    expect(snap.commandSummary.untrackedDiffCount).toBe(1)
    expect(snap.files.find((f) => f.fileChangeId === 'fc-command-1')?.canRollback).toBe(false)
    expect(snap.files.find((f) => f.fileChangeId === 'fc-modified-customer-1')?.modifiedByCustomerAfterTask).toBe(true)
    expect(snap.nonRollbackableExternalItems.map((i) => i.kind)).toEqual([
      'outside-folder',
      'external-action-sent',
    ])
    expect(snap.latestReview?.reviewerProviderId).toBe('codex')
    expect(snap.latestReview?.verdict).toBe('needs-changes')
    expect(snap.latestReview?.issues.length).toBeGreaterThanOrEqual(2)

    const interruptedRes = await backend.taskRollback.getTaskSnapshot({ taskId: 'task-rollback-interrupted-2' })
    expect(interruptedRes.ok).toBe(true)
    if (!interruptedRes.ok) return
    expect(interruptedRes.data.taskStatus).toBe('interrupted')
    expect(interruptedRes.data.interruptionProgress).toMatchObject({
      interrupted: true,
      completedSteps: 3,
      totalSteps: 5,
      completedFileCount: 2,
      plannedFileCount: 4,
    })
    expect(interruptedRes.data.canRollbackWholeTask).toBe(true)
  })

  it('supports single-file rollback without touching sibling files, and rejects command-edited / running / oversized targets', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', userId: 88 })
    const events: TaskRollbackDomainEvent[] = []
    backend.taskRollback.subscribe((ev) => events.push(ev))

    // Running task rejected
    const runningPrev = await backend.taskRollback.previewRollback({
      taskId: 'task-rollback-running-3',
      scope: 'whole-task',
    })
    expect(!runningPrev.ok && runningPrev.error.code).toBe('TASK_STILL_RUNNING')

    // Command-modified single file rejected
    const cmdPrev = await backend.taskRollback.previewRollback({
      taskId: 'task-rollback-demo-1',
      scope: 'single-file',
      fileChangeId: 'fc-command-1',
    })
    expect(!cmdPrev.ok && cmdPrev.error.code).toBe('FILE_NOT_ROLLBACKABLE')

    // Oversized synthetic task rejected when > 200MB file is the only item
    const oversizedTask: TaskRollbackSnapshot = {
      taskId: 'task-oversized-1',
      projectId: 'proj-alpha',
      conversationId: 'conv-oversized',
      owner: { siteId: 'xm', userId: 88 },
      title: '超大视频文件导出',
      executedByProviderId: 'claude',
      executedByDisplayName: 'Claude Code',
      taskStatus: 'completed',
      changedFileCount: 1,
      rollbackableFileCount: 0,
      hasCustomerEditsAfterTask: false,
      ranCommands: false,
      interrupted: false,
      interruptionSummary: null,
      canRollbackWholeTask: false,
      latestReviewVerdict: null,
      latestReviewerDisplayName: null,
      updatedAt: '2026-12-25T00:00:00.000Z',
      interruptionProgress: {
        interrupted: false,
        interruptionReason: null,
        completedSteps: 1,
        totalSteps: 1,
        completedFileCount: 1,
        plannedFileCount: 1,
        summary: '已完成',
      },
      commandSummary: { ranCommands: false, commandCount: 0, untrackedDiffCount: 0, notice: null },
      files: [
        {
          fileChangeId: 'fc-huge-1',
          displayName: 'raw-render.bin',
          relativeLocation: 'assets/raw-render.bin',
          previousRelativeLocation: null,
          operation: 'modified',
          executedByProviderId: 'claude',
          executedByDisplayName: 'Claude Code',
          changeSource: 'managed-file-tool',
          canRollback: false,
          cannotRollbackCode: 'oversized-without-backup',
          cannotRollbackReason: TASK_ROLLBACK_OVERSIZED_NOTICE,
          modifiedByCustomerAfterTask: false,
          customerModifiedNotice: null,
          subsequentAiEdits: [],
          oversizedBackupSkipped: true,
          sizeBytes: 250 * 1024 * 1024,
          rollbackStatus: 'active',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      ],
      nonRollbackableExternalItems: [],
      wholeTaskCannotRollbackReason: TASK_ROLLBACK_OVERSIZED_NOTICE,
      rollbackHistory: [],
      latestReview: null,
      reviews: [],
    }
    backend.mockTaskRollback.upsertSyntheticTask(oversizedTask)
    const oversizedPrev = await backend.taskRollback.previewRollback({
      taskId: 'task-oversized-1',
      scope: 'single-file',
      fileChangeId: 'fc-huge-1',
    })
    expect(!oversizedPrev.ok && oversizedPrev.error.code).toBe('FILE_NOT_ROLLBACKABLE')

    // Single-file rollback on moved file succeeds and leaves siblings active
    const singlePrev = await backend.taskRollback.previewRollback({
      taskId: 'task-rollback-demo-1',
      scope: 'single-file',
      fileChangeId: 'fc-moved-1',
    })
    expect(singlePrev.ok).toBe(true)
    if (!singlePrev.ok) return

    const execRes = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: singlePrev.data.previewId,
      scope: 'single-file',
      fileChangeId: 'fc-moved-1',
    })
    expect(execRes.ok).toBe(true)
    if (!execRes.ok) return
    expect(execRes.data.restoredFileChangeIds).toEqual(['fc-moved-1'])
    expect(execRes.data.snapshot.files.find((f) => f.fileChangeId === 'fc-moved-1')?.rollbackStatus).toBe('rolled-back')
    expect(execRes.data.snapshot.files.find((f) => f.fileChangeId === 'fc-created-1')?.rollbackStatus).toBe('active')
    expect(events.some((e) => e.type === 'rollback-completed')).toBe(true)
  })

  it('enforces customer-edit per-file choice, subsequent-AI cascade confirmation, recycle-bin confirmation, and single-use undo', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', userId: 99 })

    const prevRes = await backend.taskRollback.previewRollback({
      taskId: 'task-rollback-demo-1',
      scope: 'whole-task',
    })
    expect(prevRes.ok).toBe(true)
    if (!prevRes.ok) return
    expect(prevRes.data.customerModifiedFiles.map((f) => f.fileChangeId)).toEqual(['fc-modified-customer-1'])
    expect(prevRes.data.cascadedLaterAiFiles.map((f) => f.fileChangeId)).toEqual(['fc-modified-cascade-1'])
    expect(prevRes.data.recycleBinFiles.map((f) => f.fileChangeId)).toEqual(['fc-created-1'])

    // 1. Missing customerFileChoices blocked without burning previewId
    const errCustomer = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: prevRes.data.previewId,
      scope: 'whole-task',
    })
    expect(!errCustomer.ok && errCustomer.error.code).toBe('CUSTOMER_FILE_CHOICE_REQUIRED')

    // 2. Customer chooses 'skip' -> missing cascade confirmation blocked
    const errCascade = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: prevRes.data.previewId,
      scope: 'whole-task',
      customerFileChoices: [{ fileChangeId: 'fc-modified-customer-1', decision: 'skip' }],
    })
    expect(!errCascade.ok && errCascade.error.code).toBe('CASCADE_CONFIRMATION_REQUIRED')

    // 3. Cascade confirmed -> missing recycle-bin confirmation blocked
    const errRecycle = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: prevRes.data.previewId,
      scope: 'whole-task',
      customerFileChoices: [{ fileChangeId: 'fc-modified-customer-1', decision: 'skip' }],
      confirmCascadeLaterAiEdits: true,
    })
    expect(!errRecycle.ok && errRecycle.error.code).toBe('RECYCLE_BIN_CONFIRMATION_REQUIRED')

    // 4. All confirmed -> executes whole task rollback while preserving customer-skipped file
    const okExec = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: prevRes.data.previewId,
      scope: 'whole-task',
      customerFileChoices: [{ fileChangeId: 'fc-modified-customer-1', decision: 'skip' }],
      confirmCascadeLaterAiEdits: true,
      confirmRecycleBinDelete: true,
    })
    expect(okExec.ok).toBe(true)
    if (!okExec.ok) return
    expect(okExec.data.restoredFileChangeIds).toEqual([
      'fc-created-1',
      'fc-modified-cascade-1',
      'fc-moved-1',
      'fc-deleted-1',
    ])
    expect(okExec.data.skippedFileChangeIds).toContain('fc-modified-customer-1')
    expect(okExec.data.skippedFileChangeIds).toContain('fc-command-1')
    expect(okExec.data.recycleBinFileChangeIds).toEqual(['fc-created-1'])
    expect(
      okExec.data.snapshot.files.find((f) => f.fileChangeId === 'fc-modified-customer-1')?.rollbackStatus,
    ).toBe('active')

    // PreviewId is single-use
    const reusePrev = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: prevRes.data.previewId,
      scope: 'whole-task',
    })
    expect(!reusePrev.ok && reusePrev.error.code).toBe('PREVIEW_INVALID_OR_EXPIRED')

    // 5. Undo rollback restores files to pre-rollback state and rejects duplicate undo
    const undoRes = await backend.taskRollback.undoRollback({
      taskId: 'task-rollback-demo-1',
      rollbackRecordId: okExec.data.record.rollbackRecordId,
    })
    expect(undoRes.ok).toBe(true)
    if (!undoRes.ok) return
    expect(undoRes.data.undoneRecord.undone).toBe(true)
    expect(undoRes.data.undoneRecord.canUndoRollback).toBe(false)
    expect(undoRes.data.snapshot.files.find((f) => f.fileChangeId === 'fc-moved-1')?.rollbackStatus).toBe(
      'restored-after-undo',
    )
    expect(undoRes.data.snapshot.files.find((f) => f.fileChangeId === 'fc-moved-1')?.canRollback).toBe(true)

    const duplicateUndo = await backend.taskRollback.undoRollback({
      taskId: 'task-rollback-demo-1',
      rollbackRecordId: okExec.data.record.rollbackRecordId,
    })
    expect(!duplicateUndo.ok && duplicateUndo.error.code).toBe('ROLLBACK_ALREADY_UNDONE')
  })

  it('supports switching to another AI reviewer, preserving rounds, and isolating leases across account switches (A -> B -> A)', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', userId: 1001 })
    const events: TaskRollbackDomainEvent[] = []
    backend.taskRollback.subscribe((ev) => events.push(ev))

    const candRes = await backend.taskRollback.listReviewCandidates({ taskId: 'task-rollback-demo-1' })
    expect(candRes.ok).toBe(true)
    if (!candRes.ok) return

    const claudeCand = candRes.data.find((c) => c.providerId === 'claude')
    const codexCand = candRes.data.find((c) => c.providerId === 'codex')
    const dshCand = candRes.data.find((c) => c.providerId === 'dsh')
    expect(claudeCand?.isSameAsTaskExecutor).toBe(true)
    expect(codexCand?.alreadyReviewedThisTask).toBe(true)
    expect(dshCand?.isSameAsTaskExecutor).toBe(false)
    expect(dshCand?.alreadyReviewedThisTask).toBe(false)
    if (!dshCand || !codexCand) return

    // Request review by another AI ('dsh')
    const revRes = await backend.taskRollback.requestReview({
      taskId: 'task-rollback-demo-1',
      candidateId: dshCand.candidateId,
      focusNote: '请重点检查文案是否符合规范',
    })
    expect(revRes.ok).toBe(true)
    if (!revRes.ok) return
    expect(revRes.data.review.round).toBe(2)
    expect(revRes.data.review.reviewerProviderId).toBe('dsh')
    expect(revRes.data.review.verdict).toBe('passed')
    expect(revRes.data.snapshot.reviews).toHaveLength(2)
    expect(revRes.data.snapshot.latestReview?.round).toBe(2)
    expect(events.some((e) => e.type === 'review-updated')).toBe(true)

    // Consumed candidate cannot be reused
    const reuseCand = await backend.taskRollback.requestReview({
      taskId: 'task-rollback-demo-1',
      candidateId: dshCand.candidateId,
    })
    expect(!reuseCand.ok && reuseCand.error.code).toBe('CANDIDATE_INVALID_OR_EXPIRED')

    // Unavailable reviewer rejected cleanly
    const candRes2 = await backend.taskRollback.listReviewCandidates({ taskId: 'task-rollback-demo-1' })
    expect(candRes2.ok).toBe(true)
    if (!candRes2.ok) return
    const nextDshCand = candRes2.data.find((c) => c.providerId === 'dsh')
    expect(nextDshCand).toBeDefined()
    if (!nextDshCand) return
    backend.mockTaskRollback.setReviewerOutcome('dsh', {
      available: false,
      unavailableReason: '当前检查助手暂不可用',
    })
    const unavailableRes = await backend.taskRollback.requestReview({
      taskId: 'task-rollback-demo-1',
      candidateId: nextDshCand.candidateId,
    })
    expect(!unavailableRes.ok && unavailableRes.error.code).toBe('REVIEWER_UNAVAILABLE')
    backend.mockTaskRollback.setReviewerOutcome('dsh', null)

    // Issue preview & candidate on Account A, switch A -> B -> A, ensure old tokens fail and account scope resets
    const prevA = await backend.taskRollback.previewRollback({
      taskId: 'task-rollback-demo-1',
      scope: 'single-file',
      fileChangeId: 'fc-moved-1',
    })
    const candA = await backend.taskRollback.listReviewCandidates({ taskId: 'task-rollback-interrupted-2' })
    expect(prevA.ok && candA.ok).toBe(true)
    if (!prevA.ok || !candA.ok) return

    backend.switchAccount({ siteId: 'api', userId: 2002, sessionRevision: backend.getSessionRevision() + 1 })
    const bSnap = await backend.taskRollback.getTaskSnapshot({ taskId: 'task-rollback-demo-1' })
    expect(bSnap.ok).toBe(true)
    if (bSnap.ok) {
      // Account B has its own fresh review history (no round 2 from Account A)
      expect(bSnap.data.reviews).toHaveLength(1)
    }

    backend.switchAccount({ siteId: 'xm', userId: 1001, sessionRevision: backend.getSessionRevision() + 1 })
    const staleExecA = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: prevA.data.previewId,
      scope: 'single-file',
      fileChangeId: 'fc-moved-1',
    })
    expect(!staleExecA.ok && staleExecA.error.code).toBe('PREVIEW_INVALID_OR_EXPIRED')

    const staleCandA = await backend.taskRollback.requestReview({
      taskId: 'task-rollback-interrupted-2',
      candidateId: candA.data[0].candidateId,
    })
    expect(!staleCandA.ok && staleCandA.error.code).toBe('CANDIDATE_INVALID_OR_EXPIRED')
    expect(events.some((e) => e.type === 'account-scope-reset')).toBe(true)
  })
})
