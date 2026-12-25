import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  TASK_FILE_OPERATIONS,
  TASK_ROLLBACK_BLOCK_REASONS,
  TASK_ROLLBACK_COMMAND_UNTRACKED_NOTICE,
  TASK_ROLLBACK_EXECUTION_OUTCOMES,
  TASK_ROLLBACK_FAILURE_REASONS,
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
      backend.taskRollback.stopReview({ taskId: 'task-rollback-demo-1', reviewId: 'rev-1' }),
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
          modifiedByCustomerAfterRollback: false,
          customerModifiedAfterRollbackNotice: null,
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
    if (!undoRes.ok || !undoRes.data.executed) return
    expect(undoRes.data.outcome).toBe('all-succeeded')
    expect(undoRes.data.failedFiles).toEqual([])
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

  it('2656-1: requires per-file choice before undoRollback when customer edited files after rollback, leaves files untouched until chosen, and keeps skipped customer edits', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', userId: 26561 })
    const events: TaskRollbackDomainEvent[] = []
    backend.taskRollback.subscribe((ev) => events.push(ev))

    const prev = await backend.taskRollback.previewRollback({
      taskId: 'task-rollback-interrupted-2',
      scope: 'whole-task',
    })
    expect(prev.ok).toBe(true)
    if (!prev.ok) return

    const exec = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-interrupted-2',
      previewId: prev.data.previewId,
      scope: 'whole-task',
      confirmRecycleBinDelete: true,
    })
    expect(exec.ok).toBe(true)
    if (!exec.ok) return

    // Simulate customer manually editing fc-int-1 AFTER rollback
    const editedContent = 'customer-custom-product-notes-v2'
    backend.mockTaskRollback.markFileModifiedByCustomerAfterRollback(
      'task-rollback-interrupted-2',
      'fc-int-1',
      editedContent,
    )

    events.length = 0
    // 1. No choice passed -> must list modified file and refuse to modify ANY file or mark undone
    const awaitChoice = await backend.taskRollback.undoRollback({
      taskId: 'task-rollback-interrupted-2',
      rollbackRecordId: exec.data.record.rollbackRecordId,
    })
    expect(awaitChoice.ok).toBe(true)
    if (!awaitChoice.ok) return
    expect(awaitChoice.data.executed).toBe(false)
    if (awaitChoice.data.executed) return
    expect(awaitChoice.data.requiresCustomerChoice).toBe(true)
    expect(awaitChoice.data.customerModifiedFiles.map((f) => f.fileChangeId)).toEqual(['fc-int-1'])
    expect(awaitChoice.data.undoneRecord.undone).toBe(false)
    expect(awaitChoice.data.snapshot.files.find((f) => f.fileChangeId === 'fc-int-2')?.rollbackStatus).toBe('rolled-back')
    expect(
      backend.mockTaskRollback.getSimulatedFileContent('task-rollback-interrupted-2', 'fc-int-1'),
    ).toBe(editedContent)
    expect(events).toEqual([])

    // 2. Customer chooses 'skip' for fc-int-1 -> fc-int-2 restores, fc-int-1 keeps customer content!
    const undoSkip = await backend.taskRollback.undoRollback({
      taskId: 'task-rollback-interrupted-2',
      rollbackRecordId: exec.data.record.rollbackRecordId,
      customerFileChoices: [{ fileChangeId: 'fc-int-1', decision: 'skip' }],
    })
    expect(undoSkip.ok).toBe(true)
    if (!undoSkip.ok || !undoSkip.data.executed) return
    expect(undoSkip.data.outcome).toBe('all-succeeded')
    expect(undoSkip.data.restoredToPreRollbackFileChangeIds).toEqual(['fc-int-2'])
    expect(undoSkip.data.skippedFileChangeIds).toEqual(['fc-int-1'])
    expect(undoSkip.data.snapshot.files.find((f) => f.fileChangeId === 'fc-int-2')?.rollbackStatus).toBe(
      'restored-after-undo',
    )
    expect(undoSkip.data.snapshot.files.find((f) => f.fileChangeId === 'fc-int-1')?.rollbackStatus).toBe('rolled-back')
    expect(
      backend.mockTaskRollback.getSimulatedFileContent('task-rollback-interrupted-2', 'fc-int-1'),
    ).toBe(editedContent)

    // 3. Single-file rollback edited after rollback: 'skip' preserves customer edit, 'overwrite' restores pre-rollback content
    const singlePrev = await backend.taskRollback.previewRollback({
      taskId: 'task-rollback-demo-1',
      scope: 'single-file',
      fileChangeId: 'fc-moved-1',
    })
    expect(singlePrev.ok).toBe(true)
    if (!singlePrev.ok) return
    const singleExec = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: singlePrev.data.previewId,
      scope: 'single-file',
      fileChangeId: 'fc-moved-1',
    })
    expect(singleExec.ok).toBe(true)
    if (!singleExec.ok) return

    const singleCustomerText = 'customer-moved-edit'
    backend.mockTaskRollback.markFileModifiedByCustomerAfterRollback(
      'task-rollback-demo-1',
      'fc-moved-1',
      singleCustomerText,
    )
    const singleSkip = await backend.taskRollback.undoRollback({
      taskId: 'task-rollback-demo-1',
      rollbackRecordId: singleExec.data.record.rollbackRecordId,
      customerFileChoices: [{ fileChangeId: 'fc-moved-1', decision: 'skip' }],
    })
    expect(!singleSkip.ok && singleSkip.error.code).toBe('NOTHING_TO_ROLLBACK')
    expect(backend.mockTaskRollback.getSimulatedFileContent('task-rollback-demo-1', 'fc-moved-1')).toBe(
      singleCustomerText,
    )

    const singleOverwrite = await backend.taskRollback.undoRollback({
      taskId: 'task-rollback-demo-1',
      rollbackRecordId: singleExec.data.record.rollbackRecordId,
      customerFileChoices: [{ fileChangeId: 'fc-moved-1', decision: 'overwrite' }],
    })
    expect(singleOverwrite.ok && singleOverwrite.data.executed).toBe(true)
    expect(backend.mockTaskRollback.getSimulatedFileContent('task-rollback-demo-1', 'fc-moved-1')).toBe(
      'task-output:archive/old-guide.md',
    )
  })

  it('2656-2: distinguishes all-succeeded, partial-succeeded, and all-failed outcomes with failure reasons and single-file retry for both rollback and undo', async () => {
    expect(TASK_ROLLBACK_FAILURE_REASONS).toEqual(['file-in-use', 'permission-denied', 'insufficient-space', 'other'])
    expect(TASK_ROLLBACK_EXECUTION_OUTCOMES).toEqual(['all-succeeded', 'partial-succeeded', 'all-failed'])

    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', userId: 26562 })
    const makeThreeFileTask = (taskId: string): TaskRollbackSnapshot => ({
      taskId,
      projectId: 'proj-alpha',
      conversationId: `conv-${taskId}`,
      owner: { siteId: 'xm', userId: 26562 },
      title: '三个合同附件批量整理',
      executedByProviderId: 'claude',
      executedByDisplayName: 'Claude Code',
      taskStatus: 'completed',
      changedFileCount: 3,
      rollbackableFileCount: 3,
      hasCustomerEditsAfterTask: false,
      ranCommands: false,
      interrupted: false,
      interruptionSummary: null,
      canRollbackWholeTask: true,
      latestReviewVerdict: null,
      latestReviewerDisplayName: null,
      updatedAt: '2026-12-25T00:00:00.000Z',
      interruptionProgress: {
        interrupted: false,
        interruptionReason: null,
        completedSteps: 3,
        totalSteps: 3,
        completedFileCount: 3,
        plannedFileCount: 3,
        summary: '已完成 3 个文件修改',
      },
      commandSummary: { ranCommands: false, commandCount: 0, untrackedDiffCount: 0, notice: null },
      files: ['fc-three-1', 'fc-three-2', 'fc-three-3'].map((id, idx) => ({
        fileChangeId: id,
        displayName: `file-${idx + 1}.docx`,
        relativeLocation: `docs/file-${idx + 1}.docx`,
        previousRelativeLocation: null,
        operation: 'modified' as const,
        executedByProviderId: 'claude',
        executedByDisplayName: 'Claude Code',
        changeSource: 'managed-file-tool' as const,
        canRollback: true,
        cannotRollbackCode: null,
        cannotRollbackReason: null,
        modifiedByCustomerAfterTask: false,
        customerModifiedNotice: null,
        modifiedByCustomerAfterRollback: false,
        customerModifiedAfterRollbackNotice: null,
        subsequentAiEdits: [],
        oversizedBackupSkipped: false,
        sizeBytes: 4096,
        rollbackStatus: 'active' as const,
        updatedAt: '2026-12-25T00:00:00.000Z',
      })),
      nonRollbackableExternalItems: [],
      wholeTaskCannotRollbackReason: null,
      rollbackHistory: [],
      latestReview: null,
      reviews: [],
    })

    backend.mockTaskRollback.upsertSyntheticTask(makeThreeFileTask('task-three-files'))
    // Simulate file 2 locked by Excel/Word
    backend.mockTaskRollback.setFileOperationFailure('task-three-files', 'fc-three-2', {
      reasonCode: 'file-in-use',
      applyTo: 'rollback',
    })

    const prev1 = await backend.taskRollback.previewRollback({
      taskId: 'task-three-files',
      scope: 'whole-task',
    })
    expect(prev1.ok).toBe(true)
    if (!prev1.ok) return

    const partialExec = await backend.taskRollback.executeRollback({
      taskId: 'task-three-files',
      previewId: prev1.data.previewId,
      scope: 'whole-task',
    })
    expect(partialExec.ok).toBe(true)
    if (!partialExec.ok) return
    expect(partialExec.data.outcome).toBe('partial-succeeded')
    expect(partialExec.data.restoredFileChangeIds).toEqual(['fc-three-1', 'fc-three-3'])
    expect(partialExec.data.failedFiles).toHaveLength(1)
    expect(partialExec.data.failedFiles[0]).toMatchObject({
      fileChangeId: 'fc-three-2',
      reasonCode: 'file-in-use',
      retryable: true,
    })
    expect(partialExec.data.record.canRetryFailedFiles).toBe(true)
    expect(partialExec.data.snapshot.files.find((f) => f.fileChangeId === 'fc-three-1')?.rollbackStatus).toBe('rolled-back')
    expect(partialExec.data.snapshot.files.find((f) => f.fileChangeId === 'fc-three-3')?.rollbackStatus).toBe('rolled-back')
    expect(partialExec.data.snapshot.files.find((f) => f.fileChangeId === 'fc-three-2')?.rollbackStatus).toBe('active')

    // Unlock file 2 and retry only the failed item
    backend.mockTaskRollback.setFileOperationFailure('task-three-files', 'fc-three-2', null)
    const retryPrev = await backend.taskRollback.previewRollback({
      taskId: 'task-three-files',
      scope: 'retry-failed',
      rollbackRecordId: partialExec.data.record.rollbackRecordId,
    })
    expect(retryPrev.ok).toBe(true)
    if (!retryPrev.ok) return
    expect(retryPrev.data.rollbackableFiles.map((f) => f.fileChangeId)).toEqual(['fc-three-2'])

    const retryExec = await backend.taskRollback.executeRollback({
      taskId: 'task-three-files',
      previewId: retryPrev.data.previewId,
      scope: 'retry-failed',
      rollbackRecordId: partialExec.data.record.rollbackRecordId,
    })
    expect(retryExec.ok).toBe(true)
    if (!retryExec.ok) return
    expect(retryExec.data.outcome).toBe('all-succeeded')
    expect(retryExec.data.restoredFileChangeIds).toEqual(['fc-three-2'])
    expect(retryExec.data.failedFiles).toEqual([])
    const updatedPrevRecord = retryExec.data.snapshot.rollbackHistory.find(
      (r) => r.rollbackRecordId === partialExec.data.record.rollbackRecordId,
    )
    expect(updatedPrevRecord?.canRetryFailedFiles).toBe(false)

    // Test undoRollback partial failure + retry of failed undo item
    backend.mockTaskRollback.setFileOperationFailure('task-three-files', 'fc-three-3', {
      reasonCode: 'permission-denied',
      applyTo: 'undo',
    })
    const partialUndo = await backend.taskRollback.undoRollback({
      taskId: 'task-three-files',
      rollbackRecordId: partialExec.data.record.rollbackRecordId,
    })
    expect(partialUndo.ok).toBe(true)
    if (!partialUndo.ok || !partialUndo.data.executed) return
    expect(partialUndo.data.outcome).toBe('partial-succeeded')
    expect(partialUndo.data.restoredToPreRollbackFileChangeIds).toEqual(['fc-three-1'])
    expect(partialUndo.data.failedFiles).toHaveLength(1)
    expect(partialUndo.data.failedFiles[0]).toMatchObject({
      fileChangeId: 'fc-three-3',
      reasonCode: 'permission-denied',
      retryable: true,
    })
    expect(partialUndo.data.undoneRecord.undone).toBe(false)
    expect(partialUndo.data.undoneRecord.canRetryUndoFailedFiles).toBe(true)

    backend.mockTaskRollback.setFileOperationFailure('task-three-files', 'fc-three-3', null)
    const retryUndo = await backend.taskRollback.undoRollback({
      taskId: 'task-three-files',
      rollbackRecordId: partialExec.data.record.rollbackRecordId,
      retryFileChangeIds: ['fc-three-3'],
    })
    expect(retryUndo.ok).toBe(true)
    if (!retryUndo.ok || !retryUndo.data.executed) return
    expect(retryUndo.data.outcome).toBe('all-succeeded')
    expect(retryUndo.data.restoredToPreRollbackFileChangeIds).toEqual(['fc-three-3'])
    expect(retryUndo.data.undoneRecord.undone).toBe(true)
    expect(retryUndo.data.undoneRecord.canRetryUndoFailedFiles).toBe(false)

    // Test all-failed outcome (insufficient-space & other)
    backend.mockTaskRollback.upsertSyntheticTask(makeThreeFileTask('task-all-failed'))
    backend.mockTaskRollback.setFileOperationFailure('task-all-failed', 'fc-three-1', { reasonCode: 'insufficient-space' })
    backend.mockTaskRollback.setFileOperationFailure('task-all-failed', 'fc-three-2', { reasonCode: 'permission-denied' })
    backend.mockTaskRollback.setFileOperationFailure('task-all-failed', 'fc-three-3', { reasonCode: 'other' })
    const allFailPrev = await backend.taskRollback.previewRollback({ taskId: 'task-all-failed', scope: 'whole-task' })
    expect(allFailPrev.ok).toBe(true)
    if (!allFailPrev.ok) return
    const allFailExec = await backend.taskRollback.executeRollback({
      taskId: 'task-all-failed',
      previewId: allFailPrev.data.previewId,
      scope: 'whole-task',
    })
    expect(allFailExec.ok).toBe(true)
    if (!allFailExec.ok) return
    expect(allFailExec.data.outcome).toBe('all-failed')
    expect(allFailExec.data.restoredFileChangeIds).toEqual([])
    expect(allFailExec.data.failedFiles.map((f) => f.reasonCode)).toEqual([
      'insufficient-space',
      'permission-denied',
      'other',
    ])
    expect(allFailExec.data.record.canUndoRollback).toBe(false)
  })

  it('2656-3: supports stopping pending and running reviews immediately as stopped and ignores late results', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', userId: 26563 })
    const events: TaskRollbackDomainEvent[] = []
    backend.taskRollback.subscribe((ev) => events.push(ev))

    // 1. Stop a pending review
    backend.mockTaskRollback.setReviewerOutcome('dsh', { verdict: 'pending' })
    const candPending = await backend.taskRollback.listReviewCandidates({ taskId: 'task-rollback-demo-1' })
    expect(candPending.ok).toBe(true)
    if (!candPending.ok) return
    const dshCand = candPending.data.find((c) => c.providerId === 'dsh')!
    const reqPending = await backend.taskRollback.requestReview({
      taskId: 'task-rollback-demo-1',
      candidateId: dshCand.candidateId,
    })
    expect(reqPending.ok).toBe(true)
    if (!reqPending.ok) return
    expect(reqPending.data.review.verdict).toBe('pending')
    expect(reqPending.data.review.completedAt).toBeNull()

    const stopPending = await backend.taskRollback.stopReview({
      taskId: 'task-rollback-demo-1',
      reviewId: reqPending.data.review.reviewId,
    })
    expect(stopPending.ok).toBe(true)
    if (!stopPending.ok) return
    expect(stopPending.data.review.verdict).toBe('stopped')
    expect(stopPending.data.review.completedAt).not.toBeNull()

    events.length = 0
    const latePendingAccepted = backend.mockTaskRollback.deliverLateReviewResult({
      taskId: 'task-rollback-demo-1',
      reviewId: reqPending.data.review.reviewId,
      verdict: 'passed',
      reason: '迟到的通过结论',
    })
    expect(latePendingAccepted).toBe(false)
    expect(events).toEqual([])

    // 2. Stop a running review
    backend.mockTaskRollback.setReviewerOutcome('codex', { verdict: 'running' })
    const candRunning = await backend.taskRollback.listReviewCandidates({ taskId: 'task-rollback-demo-1' })
    expect(candRunning.ok).toBe(true)
    if (!candRunning.ok) return
    const codexCand = candRunning.data.find((c) => c.providerId === 'codex')!
    const reqRunning = await backend.taskRollback.requestReview({
      taskId: 'task-rollback-demo-1',
      candidateId: codexCand.candidateId,
    })
    expect(reqRunning.ok).toBe(true)
    if (!reqRunning.ok) return
    expect(reqRunning.data.review.verdict).toBe('running')

    const stopRunning = await backend.taskRollback.stopReview({
      taskId: 'task-rollback-demo-1',
      reviewId: reqRunning.data.review.reviewId,
    })
    expect(stopRunning.ok).toBe(true)
    if (!stopRunning.ok) return
    expect(stopRunning.data.review.verdict).toBe('stopped')

    events.length = 0
    const lateRunningAccepted = backend.mockTaskRollback.deliverLateReviewResult({
      taskId: 'task-rollback-demo-1',
      reviewId: reqRunning.data.review.reviewId,
      verdict: 'needs-changes',
    })
    expect(lateRunningAccepted).toBe(false)
    expect(events).toEqual([])

    const reviewsAfter = await backend.taskRollback.getReviews({ taskId: 'task-rollback-demo-1' })
    expect(reviewsAfter.ok).toBe(true)
    if (reviewsAfter.ok) {
      expect(reviewsAfter.data.find((r) => r.reviewId === reqPending.data.review.reviewId)?.verdict).toBe('stopped')
      expect(reviewsAfter.data.find((r) => r.reviewId === reqRunning.data.review.reviewId)?.verdict).toBe('stopped')
    }

    // Cannot stop an already stopped or finished review
    const doubleStop = await backend.taskRollback.stopReview({
      taskId: 'task-rollback-demo-1',
      reviewId: reqRunning.data.review.reviewId,
    })
    expect(!doubleStop.ok && doubleStop.error.code).toBe('REVIEW_NOT_STOPPABLE')
  })

  it('2656-4 & 2656-5: enforces 5-minute preview expiration and keeps customer messages/source free of 凭证 and 候选项', async () => {
    let clockMs = Date.parse('2026-12-25T10:00:00.000Z')
    const backend = createMockUiBackend({
      scenario: 'ready',
      siteId: 'xm',
      userId: 26564,
      now: () => new Date(clockMs),
    })

    // 1. Preview valid within 4m59s
    const validPrev = await backend.taskRollback.previewRollback({
      taskId: 'task-rollback-demo-1',
      scope: 'single-file',
      fileChangeId: 'fc-moved-1',
    })
    expect(validPrev.ok).toBe(true)
    if (!validPrev.ok) return
    clockMs += 4 * 60_000 + 59_000
    const validExec = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: validPrev.data.previewId,
      scope: 'single-file',
      fileChangeId: 'fc-moved-1',
    })
    expect(validExec.ok).toBe(true)

    // 2. Preview expired at >= 5m00s must fail with customer-friendly notice
    const expiringPrev = await backend.taskRollback.previewRollback({
      taskId: 'task-rollback-demo-1',
      scope: 'single-file',
      fileChangeId: 'fc-deleted-1',
    })
    expect(expiringPrev.ok).toBe(true)
    if (!expiringPrev.ok) return
    clockMs += 5 * 60_000
    const expiredExec = await backend.taskRollback.executeRollback({
      taskId: 'task-rollback-demo-1',
      previewId: expiringPrev.data.previewId,
      scope: 'single-file',
      fileChangeId: 'fc-deleted-1',
    })
    expect(expiredExec.ok).toBe(false)
    if (!expiredExec.ok) {
      expect(expiredExec.error.code).toBe('PREVIEW_INVALID_OR_EXPIRED')
      expect(expiredExec.error.customerMessage).not.toMatch(/凭证|候选项/)
      expect(expiredExec.error.customerMessage).toContain('重新查看')
    }
    const snapAfterExpire = await backend.taskRollback.getTaskSnapshot({ taskId: 'task-rollback-demo-1' })
    expect(snapAfterExpire.ok && snapAfterExpire.data.files.find((f) => f.fileChangeId === 'fc-deleted-1')?.rollbackStatus).toBe('active')

    // 3. Expired/invalid reviewer selection message free of banned wording
    const badCandRes = await backend.taskRollback.requestReview({
      taskId: 'task-rollback-demo-1',
      candidateId: 'non-existent-cand',
    })
    expect(badCandRes.ok).toBe(false)
    if (!badCandRes.ok) {
      expect(badCandRes.error.code).toBe('CANDIDATE_INVALID_OR_EXPIRED')
      expect(badCandRes.error.customerMessage).not.toMatch(/凭证|候选项/)
    }

    // 4. Static scan across M1-23a contract, mock, and capability matrix
    const repoRoot = path.resolve(__dirname, '..')
    for (const relPath of [
      'xingmang/core/task-rollback-contract.ts',
      'xingmang/core/mocks/task-rollback-mock.ts',
      'xingmang/core/capability-matrix.ts',
    ]) {
      const text = fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
      expect(text, `${relPath} should not contain 凭证 or 候选项`).not.toMatch(/凭证|候选项/)
    }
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
