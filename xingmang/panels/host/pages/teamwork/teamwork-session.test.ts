import { describe, expect, it, vi } from 'vitest'
import type { TaskRollbackDomainEvent, TaskRollbackPreviewResult, TaskRollbackRecordSummary, TaskRollbackSnapshot } from '../../../../core/task-rollback-contract'
import type { TeamworkEvent, TeamworkSnapshot } from '../../../../core/teamwork-contract'
import { settle } from '../../fake-bridge'
import { createTeamworkSession, type TeamworkDomains } from './teamwork-session'

function snapshot(revision: number, change: Partial<TeamworkSnapshot> = {}): TeamworkSnapshot {
  return { teamworkId: 't', conversationId: 'c', revision, status: 'running', ...change } as TeamworkSnapshot
}

function batch(rollbackRecordId: string, change: Partial<TaskRollbackRecordSummary> = {}): TaskRollbackRecordSummary {
  return {
    taskId: 't', rollbackRecordId, scope: 'whole-task', outcome: 'all-succeeded', createdAt: '1',
    affectedFileChangeIds: ['a'], skippedFileChangeIds: [], recycleBinFileChangeIds: [], failedFiles: [],
    canRetryFailedFiles: false, canUndoRollback: true, undone: false, undoUnavailableReason: null,
    undoOutcome: null, undoFailedFiles: [], canRetryUndoFailedFiles: false, ...change,
  }
}

function rollbackState(...rollbackHistory: TaskRollbackRecordSummary[]): TaskRollbackSnapshot {
  return {
    taskId: 't', projectId: 'p', conversationId: 'c', owner: { siteId: 'xm', userId: 7 }, title: '周报',
    executedByProviderId: 'codex', executedByDisplayName: 'Codex', taskStatus: 'completed', updatedAt: '1',
    changedFileCount: 0, rollbackableFileCount: 0, hasCustomerEditsAfterTask: false, ranCommands: false,
    interrupted: false, interruptionSummary: null, canRollbackWholeTask: false, latestReviewVerdict: null, latestReviewerDisplayName: null,
    interruptionProgress: { interrupted: false, interruptionReason: null, completedSteps: 1, totalSteps: 1, completedFileCount: 1, plannedFileCount: 1, summary: '' },
    commandSummary: { ranCommands: false, commandCount: 0, untrackedDiffCount: 0, notice: null },
    files: [], nonRollbackableExternalItems: [], wholeTaskCannotRollbackReason: null, rollbackHistory, latestReview: null, reviews: [],
  }
}

function failedPlan(): TeamworkSnapshot {
  return snapshot(3, {
    status: 'plan-failed', coordinatorProviderId: 'codex',
    providers: [{ providerId: 'codex', displayName: 'Codex', available: true, canWork: true, canReview: true, unavailableLabel: null, billingSource: 'xingmang-account', isCoordinator: true, recommended: false }],
  })
}

async function fixture(teamwork: Partial<TeamworkDomains['teamwork']> = {}, taskRollback: Partial<TeamworkDomains['taskRollback']> = {}, accountScope = {}) {
  const listeners = new Set<(event: TeamworkEvent) => void>()
  const undoListeners = new Set<(event: TaskRollbackDomainEvent) => void>()
  const notify = vi.fn()
  const domains = {
    teamwork: {
      getByConversation: async () => ({ ok: true, data: snapshot(2) }),
      listFollowUpDrafts: async () => ({ ok: true, data: [] }),
      saveFollowUpDraft: async () => ({ ok: true, data: null }),
      subscribe: (listener: (event: TeamworkEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      ...teamwork,
    },
    taskRollback: { getTaskSnapshot: async () => ({ ok: false, error: { code: 'TASK_NOT_FOUND', customerMessage: '没有' } }), subscribe: (listener: (event: TaskRollbackDomainEvent) => void) => { undoListeners.add(listener); return () => undoListeners.delete(listener) }, ...taskRollback },
  } as unknown as TeamworkDomains
  const session = createTeamworkSession({ accountScope, domains, conversationId: 'c', notify })
  const stop = session.start()
  await vi.waitFor(() => expect(session.getState().status).not.toBe('loading'))
  return { session, stop, notify, listeners, undoListeners, emit: (next: TeamworkSnapshot) => { for (const listener of listeners) listener({ type: 'teamwork-updated', sessionRevision: 1, snapshot: next }) } }
}

describe('teamwork page session', () => {
  it('only resumes the stop the customer saw and ignores duplicate clicks while waiting', async () => {
    let finish!: () => void
    const resume = vi.fn<TeamworkDomains['teamwork']['resume']>(async () => {
      await new Promise<void>((resolve) => { finish = resolve })
      return { ok: true as const, data: snapshot(6) }
    })
    const f = await fixture({ resume })
    const shown = snapshot(4, { status: 'stopped' })
    f.emit(shown)
    await f.session.resume({ ...shown, revision: 3 })
    await f.session.resume({ ...shown, teamworkId: 'other' })
    f.emit(snapshot(5, { status: 'stopped', savePending: true }))
    await f.session.resume(snapshot(5, { status: 'stopped' }))
    expect(resume).not.toHaveBeenCalled()

    const current = snapshot(5, { status: 'stopped' })
    f.emit(current)
    const first = f.session.resume(current)
    await f.session.resume(current)
    expect(resume).toHaveBeenCalledExactlyOnceWith({ teamworkId: 't', revision: 5 })
    f.emit(snapshot(7, { status: 'stopped' }))
    finish()
    await first
    expect(f.session.getState().snapshot?.revision).toBe(7)
    f.stop()
  })

  it('retries only the unsaved revision on screen and keeps a newer result received during the save', async () => {
    let finish!: () => void
    const resume = vi.fn<TeamworkDomains['teamwork']['resume']>(async () => {
      await new Promise<void>((resolve) => { finish = resolve })
      return { ok: true as const, data: snapshot(4) }
    })
    const f = await fixture({ resume })
    const shown = snapshot(3, { savePending: true })
    f.emit(shown)
    await f.session.retrySave({ ...shown, revision: 2 })
    await f.session.retrySave({ ...shown, teamworkId: 'other' })
    expect(resume).not.toHaveBeenCalled()
    const first = f.session.retrySave(shown)
    expect(f.session.getState().retryingSave).toBe(true)
    await f.session.retrySave(shown)
    const newer = snapshot(5, { savePending: true, status: 'completed', summary: ['新结果'] })
    f.emit(newer)
    finish()
    await first
    expect(f.session.getState()).toMatchObject({ snapshot: newer, retryingSave: false })
    f.emit(snapshot(6, { status: 'completed' }))
    await f.session.retrySave(snapshot(6))
    expect(resume).toHaveBeenCalledExactlyOnceWith({ teamworkId: 't', revision: 3, retrySave: true })
    f.stop()
  })

  it('keeps a refused save retryable without sending a draft or starting a new plan', async () => {
    const unsaved = { ...failedPlan(), savePending: true }
    const resume = vi.fn<TeamworkDomains['teamwork']['resume']>()
      .mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', customerMessage: '仍然无法保存', retryable: true } })
      .mockResolvedValueOnce({ ok: true, data: { ...failedPlan(), revision: 4 } })
    const sendMessage = vi.fn<TeamworkDomains['teamwork']['sendMessage']>()
    const regeneratePlan = vi.fn<TeamworkDomains['teamwork']['regeneratePlan']>()
    const f = await fixture({ sendMessage, regeneratePlan, resume, getByConversation: async () => ({ ok: true, data: unsaved }) })
    f.session.changeDraft('补一行')
    expect(await f.session.sendFollowUp('t', f.session.getState().draft.requestId)).toBe(false)
    await f.session.regeneratePlan(unsaved)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(regeneratePlan).not.toHaveBeenCalled()
    await f.session.retrySave(unsaved)
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('仍然无法保存')
    expect(f.session.getState()).toMatchObject({ snapshot: unsaved, retryingSave: false, draft: { text: '补一行' } })
    expect(resume).toHaveBeenCalledTimes(1)
    await f.session.retrySave(unsaved)
    expect(resume).toHaveBeenCalledTimes(2)
    expect(f.session.getState().snapshot?.savePending).toBeUndefined()
    expect(f.session.getState().draft.text).toBe('补一行')
    f.stop()
  })

  it('delivers a message receipt to the reopened conversation even after the login API changed', async () => {
    const scope = {}
    const first = await fixture({}, {}, scope)
    first.session.changeDraft('只统计已发货')
    let finish!: () => void
    const pending = first.session.act('message', async () => {
      await new Promise<void>((resolve) => { finish = resolve })
      return { ok: true, data: snapshot(3) }
    })
    first.stop()
    const reopened = await fixture({}, {}, scope)
    const otherAccount = await fixture()
    expect(reopened.session.getState().draft).toMatchObject({ sending: true, text: '' })
    reopened.session.changeDraft('追加地区筛选')
    const duplicate = vi.fn(async () => ({ ok: true as const, data: snapshot(4) }))
    expect(await reopened.session.act('message', duplicate)).toBe(false)
    expect(duplicate).not.toHaveBeenCalled()
    otherAccount.session.changeDraft('只统计已发货')
    finish()
    expect(await pending).toBe(true)
    expect(reopened.session.getState().snapshot?.revision).toBe(3)
    expect(reopened.session.getState().draft).toMatchObject({ sending: false, text: '追加地区筛选' })
    expect(otherAccount.session.getState().snapshot?.revision).toBe(2)
    expect(otherAccount.session.getState().draft.text).toBe('只统计已发货')
    expect(first.notify).not.toHaveBeenCalled()
    reopened.stop()
    otherAccount.stop()
  })

  it('uses the saved request id after a restart, consumes a late receipt once and ignores a stale click', async () => {
    const scope = {}
    const listFollowUpDrafts = vi.fn<TeamworkDomains['teamwork']['listFollowUpDrafts']>().mockResolvedValue({
      ok: true, data: [{ conversationId: 'c', clientRequestId: 'from-disk', text: '  昨天没发的  ' }],
    })
    const sendMessage = vi.fn<TeamworkDomains['teamwork']['sendMessage']>().mockResolvedValue({ ok: true, data: snapshot(3) })
    const first = await fixture({ listFollowUpDrafts, sendMessage }, {}, scope)
    const draft = first.session.getState().draft
    expect(draft.text).toBe('  昨天没发的  ')
    const sending = first.session.sendFollowUp('t', draft.requestId)
    first.stop()
    expect(await sending).toBe(true)
    const next = await fixture({ listFollowUpDrafts, sendMessage }, {}, scope)
    expect(next.session.getState().draft.text).toBe('')
    next.session.changeDraft('下一句')
    expect(await next.session.sendFollowUp('t', draft.requestId)).toBe(false)
    expect(await next.session.sendFollowUp('another', next.session.getState().draft.requestId)).toBe(false)
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ teamworkId: 't', clientRequestId: 'from-disk', text: '昨天没发的' })
    next.stop()
  })

  it('keeps a lost follow-up with the same request id and refreshes the current page without resending', async () => {
    const scope = {}
    let reject!: (error: Error) => void
    const sendMessage = vi.fn<TeamworkDomains['teamwork']['sendMessage']>()
      .mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
      .mockResolvedValueOnce({ ok: true, data: snapshot(6) })
    const first = await fixture({ sendMessage }, {}, scope)
    first.session.changeDraft('核对税率')
    const { requestId } = first.session.getState().draft
    const pending = first.session.sendFollowUp('t', requestId)
    first.stop()
    const getByConversation = vi.fn<TeamworkDomains['teamwork']['getByConversation']>()
      .mockResolvedValueOnce({ ok: true, data: snapshot(2) })
      .mockResolvedValue({ ok: true, data: snapshot(5) })
    const next = await fixture({ sendMessage, getByConversation }, {}, scope)
    reject(new Error('gone'))
    expect(await pending).toBe(false)
    await vi.waitFor(() => expect(next.session.getState().snapshot?.revision).toBe(5))
    expect(next.session.getState().draft).toMatchObject({ text: '核对税率', requestId, sending: false })
    expect(next.session.getState().draft.notice).toContain('未能确认')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(await next.session.sendFollowUp('t', requestId)).toBe(true)
    expect(sendMessage.mock.calls[1]).toEqual(sendMessage.mock.calls[0])
    expect(next.session.getState().draft.text).toBe('')
    next.stop()
  })

  it('keeps both pieces on refusal and saves the restored draft using the renewed API', async () => {
    const scope = {}
    const first = await fixture({}, {}, scope)
    first.session.changeDraft('上一句')
    let finish!: () => void
    const pending = first.session.act('message', async () => {
      await new Promise<void>((resolve) => { finish = resolve })
      return { ok: false, error: { customerMessage: '任务暂时不能继续' } }
    })
    first.stop()
    const saveFollowUpDraft = vi.fn<TeamworkDomains['teamwork']['saveFollowUpDraft']>().mockResolvedValue({ ok: true, data: null })
    const next = await fixture({ saveFollowUpDraft }, {}, scope)
    next.session.changeDraft('后来写的')
    finish()
    expect(await pending).toBe(false)
    const draft = next.session.getState().draft
    expect(draft.text).toBe('上一句\n后来写的')
    expect(draft.notice).toContain('任务暂时不能继续')
    expect(saveFollowUpDraft).toHaveBeenLastCalledWith({ conversationId: 'c', clientRequestId: draft.requestId, text: draft.text })
    expect(first.notify).not.toHaveBeenCalled()
    next.stop()
  })

  it('passes the current text preview through and drops a reply after rollback', async () => {
    const document = { name: '周报.md', format: 'markdown', text: '## 任务正文' } as const
    const f = await fixture({ getResultPicture: async () => ({ ok: true, data: document }) })
    f.emit(snapshot(3, { status: 'completed' }))
    expect(await f.session.readResultPicture()).toEqual(document)
    const pending = f.session.readResultPicture()
    const rolledBack = { taskId: 't', updatedAt: '2' } as TaskRollbackSnapshot
    for (const listener of f.undoListeners) listener({ type: 'task-updated', sessionRevision: 1, snapshot: rolledBack })
    expect(await pending).toBeUndefined()
    f.stop()
  })

  it('explains an unreadable undo record but stays quiet before any writes', async () => {
    const empty = await fixture()
    expect(empty.notify).not.toHaveBeenCalled()
    empty.stop()
    const customerMessage = '请用新版星芒打开这份撤销记录。'
    const f = await fixture({}, {
      getTaskSnapshot: async () => ({ ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false, actionHint: 'restart-app', customerMessage } }),
    })
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(customerMessage)
    f.stop()
  })

  it('discards an old warning after the account or task changes, a new snapshot, or closing', async () => {
    for (const step of ['account', 'task', 'snapshot', 'close']) {
      let release!: () => void
      const pending = new Promise<void>((resolve) => { release = resolve })
      const f = await fixture({}, {
        async getTaskSnapshot() {
          await pending
          return { ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false, actionHint: 'restart-app', customerMessage: '旧提示' } }
        },
      })
      if (step === 'close') f.stop()
      if (step === 'task') f.emit(snapshot(1, { teamworkId: 'other' }))
      for (const receive of f.undoListeners) {
        if (step === 'account') receive({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
        if (step === 'snapshot') receive({ type: 'task-updated', sessionRevision: 1, snapshot: { taskId: 't' } as TaskRollbackSnapshot })
      }
      release()
      await new Promise((resolve) => setImmediate(resolve))
      expect(f.notify).not.toHaveBeenCalled()
      f.stop()
    }
  })

  it('requests just the completed revision and falls back quietly when it cannot be pictured', async () => {
    const picture = { url: 'data:image/webp;base64,UklGRg==', width: 1280, height: 720 }
    const getResultPicture = vi.fn<TeamworkDomains['teamwork']['getResultPicture']>()
      .mockResolvedValueOnce({ ok: true, data: picture })
      .mockResolvedValueOnce({ ok: true, data: null })
      .mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValueOnce({ ok: true, data: { ...picture, url: 'https://example.invalid/page' } })
    const f = await fixture({ getResultPicture })
    expect(await f.session.readResultPicture()).toBeUndefined()
    f.emit(snapshot(3, { status: 'completed' }))
    expect(getResultPicture).not.toHaveBeenCalled()
    expect(await f.session.readResultPicture()).toEqual(picture)
    expect(getResultPicture).toHaveBeenCalledExactlyOnceWith({ teamworkId: 't', revision: 3 })
    expect(await f.session.readResultPicture()).toBeNull()
    expect(await f.session.readResultPicture()).toBeNull()
    expect(await f.session.readResultPicture()).toBeNull()
    expect(f.notify).not.toHaveBeenCalled()
    f.stop()
  })

  it('rejects blank and oversized document previews even for multibyte text', async () => {
    const preview = { name: '说明.txt', format: 'text' } as const
    const getResultPicture = vi.fn<TeamworkDomains['teamwork']['getResultPicture']>()
      .mockResolvedValueOnce({ ok: true, data: { ...preview, text: ' \n' } })
      .mockResolvedValueOnce({ ok: true, data: { ...preview, text: '文'.repeat(50_000) } })
    const f = await fixture({ getResultPicture })
    f.emit(snapshot(3, { status: 'completed' }))
    expect(await f.session.readResultPicture()).toBeNull()
    expect(await f.session.readResultPicture()).toBeNull()
    f.stop()
  })

  it('discards pictures that arrive after a revision, rollback, or page close', async () => {
    const f = await fixture({ getResultPicture: async () => ({ ok: true, data: { url: 'data:image/webp;base64,UklGRg==', width: 1280, height: 720 } }) })
    f.emit(snapshot(3, { status: 'completed' }))
    const older = f.session.readResultPicture()
    f.emit(snapshot(4, { status: 'completed' }))
    expect(await older).toBeUndefined()
    const beforeUndo = f.session.readResultPicture()
    const rolledBack = { taskId: 't', updatedAt: '2' } as TaskRollbackSnapshot
    for (const listener of f.undoListeners) listener({ type: 'task-updated', sessionRevision: 1, snapshot: rolledBack })
    expect(await beforeUndo).toBeUndefined()
    const closing = f.session.readResultPicture()
    f.stop()
    expect(await closing).toBeUndefined()
    expect(f.notify).not.toHaveBeenCalled()
  })

  it('keeps an undo received while reading the original file list', async () => {
    let finish!: () => void
    const initial = { taskId: 't', updatedAt: '1' } as TaskRollbackSnapshot
    const f = await fixture({}, {
      getTaskSnapshot: async () => {
        await new Promise<void>((resolve) => { finish = resolve })
        return { ok: true, data: initial }
      },
    })
    const rolledBack = { ...initial, updatedAt: '2' }
    for (const listener of f.undoListeners) listener({ type: 'task-updated', sessionRevision: 1, snapshot: rolledBack })
    finish()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(f.session.getState().rollback).toBe(rolledBack)
    f.stop()
  })

  it('sends the selected coordinator and displayed revision just once and rejects stale retries', async () => {
    const regeneratePlan = vi.fn<TeamworkDomains['teamwork']['regeneratePlan']>(async () => ({ ok: true as const, data: snapshot(4, { status: 'planning' }) }))
    const f = await fixture({ regeneratePlan })
    const failed = snapshot(3, { status: 'plan-failed', coordinatorProviderId: 'codex', providers: [
      { providerId: 'grok', displayName: 'Grok', available: true, canWork: false, canReview: false, unavailableLabel: '仅限主 AI', billingSource: 'official-account', isCoordinator: false, recommended: false },
    ] })
    f.emit(failed)
    await f.session.regeneratePlan(failed, 'missing')
    await f.session.regeneratePlan(failed)
    expect(regeneratePlan).not.toHaveBeenCalled()
    const first = f.session.regeneratePlan(failed, 'grok')
    expect(f.session.getState().planPending).toBe(true)
    const again = f.session.regeneratePlan(failed, 'grok')
    const send = vi.fn(async () => ({ ok: true as const, data: snapshot(4) }))
    const message = f.session.act('message', send)
    await Promise.all([first, again, message])
    expect(send).not.toHaveBeenCalled()
    expect(f.session.getState().planPending).toBe(false)
    f.emit({ ...failed, revision: 5 })
    await f.session.regeneratePlan(failed, 'grok')
    await f.session.regeneratePlan({ ...failed, revision: 5, teamworkId: 'other' }, 'grok')
    f.stop()
    await f.session.regeneratePlan({ ...failed, revision: 5 }, 'grok')
    expect(regeneratePlan).toHaveBeenCalledExactlyOnceWith({ teamworkId: 't', revision: 3, coordinatorProviderId: 'grok' })
  })

  it('does not replace a newer teamwork with a late retry receipt', async () => {
    let finish!: () => void
    const f = await fixture({ regeneratePlan: async () => {
      await new Promise<void>((resolve) => { finish = resolve })
      return { ok: true, data: snapshot(4, { status: 'planning' }) }
    } })
    const failed = failedPlan()
    f.emit(failed)
    const pending = f.session.regeneratePlan(failed)
    f.emit(snapshot(1, { teamworkId: 'another' }))
    finish()
    await pending
    expect(f.session.getState().snapshot?.teamworkId).toBe('another')
    f.stop()
  })

  it('reads the current providers again after a refused retry without resending', async () => {
    const failed = failedPlan()
    const updated = { ...failed, providers: [{ ...failed.providers[0], providerId: 'claude', displayName: 'Claude Code' }] }
    const getByConversation = vi.fn<TeamworkDomains['teamwork']['getByConversation']>()
      .mockResolvedValueOnce({ ok: true, data: failed })
      .mockResolvedValue({ ok: true, data: updated })
    const regeneratePlan = vi.fn<TeamworkDomains['teamwork']['regeneratePlan']>(async () => ({ ok: false as const, error: { code: 'PROVIDER_UNAVAILABLE' as const, customerMessage: '请更换', retryable: false } }))
    const f = await fixture({ regeneratePlan, getByConversation })
    await f.session.regeneratePlan(failed, 'codex')
    expect(f.session.getState().snapshot?.providers).toEqual(updated.providers)
    expect(regeneratePlan).toHaveBeenCalledTimes(1)
    expect(getByConversation).toHaveBeenCalledTimes(2)
    f.stop()
  })

  it('ignores an older provider lookup at the same failed revision', async () => {
    const failed = failedPlan()
    const updated = { ...failed, providers: [{ ...failed.providers[0], providerId: 'claude', displayName: 'Claude Code' }] }
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const getByConversation = vi.fn<TeamworkDomains['teamwork']['getByConversation']>()
      .mockResolvedValueOnce({ ok: true, data: snapshot(2) })
      .mockImplementationOnce(async () => { await pending; return { ok: true as const, data: failed } })
      .mockResolvedValue({ ok: true, data: updated })
    const f = await fixture({ getByConversation })
    f.emit(failed)
    f.session.reload()
    await vi.waitFor(() => expect(f.session.getState().snapshot?.providers).toEqual(updated.providers))
    finish()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(f.session.getState().snapshot?.providers).toEqual(updated.providers)
    expect(getByConversation).toHaveBeenCalledTimes(3)
    f.stop()
  })

  it('omits a coordinator change for a normal retry and releases the button after refusal', async () => {
    const regeneratePlan = vi.fn<TeamworkDomains['teamwork']['regeneratePlan']>(async () => ({ ok: false as const, error: { code: 'PROVIDER_UNAVAILABLE' as const, customerMessage: '暂不可用', retryable: false } }))
    const f = await fixture({ regeneratePlan })
    const failed = failedPlan()
    f.emit(failed)
    await f.session.regeneratePlan(failed, 'codex')
    expect(regeneratePlan).toHaveBeenCalledExactlyOnceWith({ teamworkId: 't', revision: 3 })
    expect(f.session.getState().planPending).toBe(false)
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('暂不可用')
    f.stop()
  })

  it('opens each teamwork location once while pending and allows a retry after rejection', async () => {
    const showInFolder = vi.fn<TeamworkDomains['teamwork']['showInFolder']>(async () => ({ ok: true as const, data: null }))
      .mockRejectedValueOnce(new Error('offline'))
    const f = await fixture({ showInFolder })
    await Promise.all([f.session.showInFolder(null), f.session.showInFolder(null), f.session.showInFolder('work.txt')])
    expect(showInFolder.mock.calls.map(([input]) => input.location)).toEqual([null, 'work.txt'])
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('操作未完成，请重试')
    await f.session.showInFolder(null)
    expect(showInFolder).toHaveBeenCalledTimes(3)
    f.stop()
  })

  it('follows this teamwork only and never goes back to an older state', async () => {
    const f = await fixture()
    f.emit(snapshot(4))
    f.emit(snapshot(3))
    f.emit(snapshot(9, { teamworkId: 'other', conversationId: 'other' }))
    expect(f.session.getState().snapshot?.revision).toBe(4)
    f.stop()
    f.emit(snapshot(5))
    expect(f.session.getState().snapshot?.revision).toBe(4)
    expect(f.listeners.size + f.undoListeners.size).toBe(0)
    expect(f.notify).not.toHaveBeenCalled()
  })

  it('tells a teamwork that is not there from one that could not be read', async () => {
    expect((await fixture({ getByConversation: async () => ({ ok: true, data: null }) })).session.getState().status).toBe('missing')
    expect((await fixture({ getByConversation: async () => { throw new Error('gone') } })).session.getState().status).toBe('failed')
  })

  it('keeps the customer guidance until retry and ignores an older read after retry', async () => {
    const message = '任务暂时无法读取，请检查磁盘空间后重试。'
    const getByConversation = vi.fn<TeamworkDomains['teamwork']['getByConversation']>()
      .mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', customerMessage: message, retryable: true } })
    let finish!: () => void
    getByConversation.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ ok: false, error: { code: 'STORAGE_FAILED', customerMessage: '旧错误', retryable: true } })
    })).mockResolvedValueOnce({ ok: true, data: null })
    const f = await fixture({ getByConversation })
    expect(f.session.getState()).toMatchObject({ status: 'failed', readError: message })
    f.session.reload()
    expect(f.session.getState().readError).toBeUndefined()
    f.session.reload()
    await vi.waitFor(() => expect(f.session.getState().status).toBe('missing'))
    finish()
    await settle()
    expect(f.session.getState().status).toBe('missing')
    expect(f.session.getState().readError).toBeUndefined()
    expect(f.notify).not.toHaveBeenCalled()
    f.stop()
  })

  it('does one thing once, but does not make an approval wait for a message', async () => {
    const f = await fixture()
    f.session.changeDraft('改个字')
    let finish!: () => void
    const send = vi.fn(async () => { await new Promise<void>((resolve) => { finish = resolve }); return { ok: true as const, data: snapshot(3) } })
    const approve = vi.fn(async () => ({ ok: true as const, data: snapshot(3) }))
    const first = f.session.act('message', send)
    expect(await f.session.act('message', send)).toBe(false)
    expect(await f.session.act('approval', approve)).toBe(true)
    finish()
    expect(await first).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('says why something was refused and keeps what is on screen', async () => {
    const f = await fixture()
    expect(await f.session.act('start', async () => ({ ok: false, error: { customerMessage: '清单已更新，请重新确认。' } }))).toBe(false)
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('清单已更新，请重新确认。')
    expect(f.session.getState().snapshot?.revision).toBe(2)
  })

  it('does not claim nothing happened when the reply is lost, and reads the newest state first', async () => {
    let revision = 2
    const f = await fixture({ getByConversation: async () => ({ ok: true, data: snapshot(revision) }) })
    expect(await f.session.act('resume', async () => { revision = 5; throw new Error('gone') })).toBe(false)
    expect(f.notify).toHaveBeenCalledExactlyOnceWith('未能确认是否已完成，请以页面显示为准')
    expect(f.session.getState().snapshot?.revision).toBe(5)
  })

  it('keeps the stopped task changes when the initial read arrives after the stop event', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const f = await fixture({}, {
      getTaskSnapshot: async () => {
        await pending
        return { ok: true, data: { taskId: 't', taskStatus: 'running', changedFileCount: 0 } as TaskRollbackSnapshot }
      },
    })
    const stopped = { taskId: 't', taskStatus: 'interrupted', changedFileCount: 1 } as TaskRollbackSnapshot
    for (const receive of f.undoListeners) receive({ type: 'task-updated', sessionRevision: 1, snapshot: stopped })
    f.emit(snapshot(3, { status: 'stopped' }))
    release()
    await new Promise((resolve) => setImmediate(resolve))
    expect(f.session.getState().rollback).toEqual(stopped)
    f.stop()
  })

  it('does not open a late undo preview after the stopped team has resumed', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const previewRollback = vi.fn<TeamworkDomains['taskRollback']['previewRollback']>(async () => {
      await pending
      return { ok: true, data: { taskId: 't', previewId: 'p' } as TaskRollbackPreviewResult }
    })
    const f = await fixture({}, { previewRollback })
    f.emit(snapshot(3, { status: 'stopped' }))
    const opening = f.session.openUndo()
    expect(previewRollback).toHaveBeenCalledExactlyOnceWith({ taskId: 't', scope: 'whole-task' })
    f.emit(snapshot(4))
    release()
    await opening
    expect(f.session.getState().preview).toBeNull()
    f.emit(snapshot(5, { status: 'stopped' }))
    await f.session.openUndo()
    expect(f.session.getState().preview?.previewId).toBe('p')
    f.emit(snapshot(6))
    expect(f.session.getState().preview).toBeNull()
    f.stop()
  })

  it('closes the undo list when completed work starts again and ignores a late list even after completion', async () => {
    const preview = { taskId: 't', previewId: 'p' } as TaskRollbackPreviewResult
    const f = await fixture({}, { previewRollback: async () => ({ ok: true, data: preview }) })
    f.emit(snapshot(3, { status: 'completed' }))
    await f.session.openUndo()
    expect(f.session.getState().preview).toBe(preview)
    f.emit(snapshot(4))
    expect(f.session.getState().preview).toBeNull()
    f.emit(snapshot(5, { status: 'completed' }))
    const late = f.session.openUndo()
    f.emit(snapshot(6))
    f.emit(snapshot(7, { status: 'completed' }))
    await late
    expect(f.session.getState().preview).toBeNull()
    f.stop()
  })

  it('does not offer a restore or use an earlier successful batch when every file failed', async () => {
    const record = batch('failed', { canUndoRollback: false, outcome: 'all-failed', affectedFileChangeIds: [] })
    const rollback = rollbackState(batch('earlier'), record)
    const undoRollback = vi.fn()
    const f = await fixture({}, {
      previewRollback: async () => ({ ok: true, data: { previewId: 'p', taskId: 't', rollbackableFiles: [{ fileChangeId: 'a', subsequentAiEdits: [] }] } }),
      executeRollback: async () => ({ ok: true, data: { record, outcome: 'all-failed', snapshot: rollback, customerNotice: '1 个文件未能撤销' } }),
      undoRollback,
    } as never)
    f.emit(snapshot(3, { status: 'completed' }))
    await f.session.openUndo()
    expect(await f.session.undo(['a'])).toEqual({ text: '1 个文件未能撤销', rollbackRecordId: undefined })
    await f.session.restore('earlier')
    await f.session.restore('failed')
    expect(undoRollback).not.toHaveBeenCalled()
    f.stop()
  })

  it('never redirects an old restore action after a second undo or after the page closes', async () => {
    const undoRollback = vi.fn(async () => ({ ok: false as const, error: { code: 'ROLLBACK_CANNOT_BE_UNDONE' as const, customerMessage: '已过期', retryable: false } }))
    const f = await fixture({}, { undoRollback })
    f.emit(snapshot(3, { status: 'completed' }))
    const current = rollbackState(batch('new'))
    for (const receive of f.undoListeners) receive({ type: 'task-updated', sessionRevision: 1, snapshot: current })
    await f.session.restore('old')
    expect(undoRollback).not.toHaveBeenCalled()
    await Promise.all([f.session.restore('new'), f.session.restore('new')])
    expect(undoRollback).toHaveBeenCalledExactlyOnceWith({ taskId: 't', rollbackRecordId: 'new' })
    f.stop()
    await f.session.restore('new')
    expect(undoRollback).toHaveBeenCalledTimes(1)
  })

  it('undoes exactly what was chosen from the list on screen', async () => {
    const record = batch('selected')
    const executeRollback = vi.fn(async (_input: unknown) => ({ ok: true, data: { record, outcome: record.outcome, snapshot: rollbackState(record), customerNotice: '已撤销 1 项修改' } }))
    const f = await fixture({}, {
      previewRollback: async () => ({ ok: true, data: { previewId: 'p', taskId: 't', rollbackableFiles: [{ fileChangeId: 'a', subsequentAiEdits: [] }, { fileChangeId: 'b', operation: 'created', subsequentAiEdits: [{ laterTaskId: 'later' }] }], nonRollbackableFiles: [] } }),
      executeRollback,
    } as never)
    f.emit(snapshot(3, { status: 'completed' }))
    await f.session.openUndo()
    expect(await f.session.undo(['a'])).toEqual({ text: '已撤销 1 项修改', rollbackRecordId: 'selected' })
    expect(executeRollback.mock.calls[0][0]).toMatchObject({ previewId: 'p', customerFileChoices: [{ fileChangeId: 'a', decision: 'overwrite' }, { fileChangeId: 'b', decision: 'skip' }] })
    expect(executeRollback.mock.calls[0][0]).toMatchObject({ confirmCascadeLaterAiEdits: false, confirmRecycleBinDelete: false })
    expect(f.session.getState().preview).toBeNull()
  })

  it('keeps what the customer changed after an undo when restoring', async () => {
    const undoRollback = vi.fn(async (input: { customerFileChoices?: unknown }) => ({ ok: true, data: input.customerFileChoices ? { executed: true, snapshot: { taskId: 't' }, failedFiles: [], customerNotice: '已恢复' } : { executed: false, customerModifiedFiles: [{ fileChangeId: 'a' }] } }))
    const f = await fixture({}, {
      getTaskSnapshot: async () => ({ ok: true, data: rollbackState(batch('r')) }), undoRollback,
    } as never)
    await vi.waitFor(() => expect(f.session.getState().rollback).not.toBeNull())
    f.emit(snapshot(3, { status: 'stopped' }))
    await f.session.restore('r')
    expect(undoRollback).toHaveBeenLastCalledWith({ taskId: 't', rollbackRecordId: 'r', customerFileChoices: [{ fileChangeId: 'a', decision: 'skip' }] })
    expect(f.notify).toHaveBeenCalledWith('1 个文件在撤销后修改过，已保留您的版本')
  })

  it('stops when another file changes during the automatic skip and never claims a restore', async () => {
    const record = batch('r', { affectedFileChangeIds: ['a', 'b'] })
    const latest = rollbackState(record)
    const undoRollback = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { executed: false, customerModifiedFiles: [{ fileChangeId: 'a' }] } })
      .mockResolvedValueOnce({ ok: true, data: {
        executed: false, snapshot: latest, customerModifiedFiles: [{ fileChangeId: 'a' }, { fileChangeId: 'b' }],
        customerNotice: '有文件在撤销后修改过，请先选择是否恢复。',
      } })
    const f = await fixture({}, { getTaskSnapshot: async () => ({ ok: true, data: rollbackState(record) }), undoRollback })
    f.emit(snapshot(3, { status: 'stopped' }))
    await f.session.restore('r')
    expect(undoRollback).toHaveBeenCalledTimes(2)
    expect(undoRollback).toHaveBeenLastCalledWith({ taskId: 't', rollbackRecordId: 'r', customerFileChoices: [{ fileChangeId: 'a', decision: 'skip' }] })
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/变动.*未恢复.*重试/))
    expect(f.notify.mock.calls[0][0]).not.toMatch(/已保留|已恢复|选择/)
    expect(f.session.getState().rollback).toBe(latest)
    expect(f.session.canRestore('r')).toBe(true)
    f.stop()
  })

  it.each([true, false])('continues an interrupted restore past the first failure and protects later edits (retryable: %s)', async (retryable) => {
    const failedFiles = [{ fileChangeId: 'first', relativeLocation: 'first.txt', displayName: 'first.txt', reasonCode: 'other' as const, reasonMessage: '未能恢复', retryable }]
    const record = batch('r', {
      affectedFileChangeIds: ['first', 'next', 'edited'], undoOutcome: 'all-failed', undoFailedFiles: failedFiles, canRetryUndoFailedFiles: retryable,
    })
    const current: TaskRollbackSnapshot = {
      ...rollbackState(record),
      files: record.affectedFileChangeIds.map((fileChangeId) => ({
        fileChangeId, displayName: fileChangeId, relativeLocation: fileChangeId, previousRelativeLocation: null,
        operation: 'deleted', executedByProviderId: 'codex', executedByDisplayName: 'Codex', changeSource: 'managed-file-tool',
        canRollback: false, cannotRollbackCode: 'already-rolled-back', cannotRollbackReason: '已撤销',
        modifiedByCustomerAfterTask: false, customerModifiedNotice: null, modifiedByCustomerAfterRollback: fileChangeId === 'edited',
        customerModifiedAfterRollbackNotice: null, subsequentAiEdits: [], oversizedBackupSkipped: false, sizeBytes: 1, rollbackStatus: 'rolled-back', updatedAt: '1',
      })),
    }
    const after = rollbackState({ ...record, undoOutcome: 'partial-succeeded', skippedFileChangeIds: ['edited'] })
    const undoRollback = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { executed: false, customerModifiedFiles: [{ fileChangeId: 'edited' }] } })
      .mockResolvedValueOnce({ ok: true, data: {
        executed: true, snapshot: after, keptFileCount: 1, restoredToPreRollbackFileChangeIds: ['next'], failedFiles,
      } })
    const f = await fixture({}, { getTaskSnapshot: async () => ({ ok: true, data: current }), undoRollback })
    f.emit(snapshot(3, { status: 'completed' }))
    await f.session.restore('r')
    const target = { taskId: 't', rollbackRecordId: 'r' }
    expect(undoRollback).toHaveBeenNthCalledWith(1, target)
    expect(undoRollback).toHaveBeenNthCalledWith(2, { ...target, customerFileChoices: [{ fileChangeId: 'edited', decision: 'skip' }] })
    expect(f.notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/已保留.*已恢复 1 项.*1 项未能恢复.*first.txt/))
    f.stop()
  })

  it('counts kept and failed files together and limits both retry calls to retryable changes', async () => {
    const record = batch('r', { affectedFileChangeIds: ['move', 'locked', 'blocked'] })
    const failedFiles = [
      { fileChangeId: 'locked', relativeLocation: 'a.txt', displayName: 'a.txt', reasonCode: 'file-in-use' as const, reasonMessage: '文件正在使用中', retryable: true },
      { fileChangeId: 'blocked', relativeLocation: 'b.txt', displayName: 'b.txt', reasonCode: 'other' as const, reasonMessage: '请从回收站找回。', retryable: false },
    ]
    const after = rollbackState({ ...record, undoOutcome: 'partial-succeeded', undoFailedFiles: failedFiles, canRetryUndoFailedFiles: true })
    const undoRollback = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { executed: false, customerModifiedFiles: [{ fileChangeId: 'move' }] } })
      .mockResolvedValueOnce({ ok: true, data: {
        executed: true, snapshot: after, keptFileCount: 2, skippedFileChangeIds: ['move'], restoredToPreRollbackFileChangeIds: [], failedFiles, customerNotice: '部分文件未恢复',
      } })
      .mockResolvedValueOnce({ ok: true, data: { executed: false, customerModifiedFiles: [{ fileChangeId: 'locked' }] } })
      .mockResolvedValueOnce({ ok: true, data: {
        executed: true, snapshot: after, keptFileCount: 1, skippedFileChangeIds: ['locked'], restoredToPreRollbackFileChangeIds: [], failedFiles: [failedFiles[1]], customerNotice: '部分文件未恢复',
      } })
    const f = await fixture({}, { getTaskSnapshot: async () => ({ ok: true, data: rollbackState(record) }), undoRollback })
    f.emit(snapshot(3, { status: 'completed' }))
    await f.session.restore('r')
    await f.session.restore('r')
    const retry = { taskId: 't', rollbackRecordId: 'r', retryFileChangeIds: ['locked'] }
    expect(undoRollback).toHaveBeenNthCalledWith(3, retry)
    expect(undoRollback).toHaveBeenNthCalledWith(4, { ...retry, customerFileChoices: [{ fileChangeId: 'locked', decision: 'skip' }] })
    expect(f.notify.mock.calls[0][0]).toMatch(/2 个文件.*已保留.*2 项未能恢复/)
    expect(f.notify.mock.calls[1][0]).toMatch(/1 个文件.*已保留.*1 项未能恢复.*b.txt.*回收站/)
    f.stop()
  })

  it('names the blocked replacement alongside a kept edit and again on the next restore', async () => {
    const record = batch('r', { affectedFileChangeIds: ['move', 'create'] })
    const failedFiles = [{ fileChangeId: 'create', relativeLocation: '资料/A.md', displayName: 'A.md', reasonCode: 'other' as const, reasonMessage: '同名文件还在原位，未能恢复。', retryable: false }]
    const after = rollbackState({ ...record, undoOutcome: 'partial-succeeded', undoFailedFiles: failedFiles })
    const undoRollback = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { executed: false, customerModifiedFiles: [{ fileChangeId: 'move', relativeLocation: '资料/B.md' }] } })
      .mockResolvedValue({ ok: true, data: { executed: true, snapshot: after, failedFiles, customerNotice: '已恢复 0 项修改，1 项未能恢复' } })
    const f = await fixture({}, { getTaskSnapshot: async () => ({ ok: true, data: rollbackState(record) }), undoRollback })
    f.emit(snapshot(3, { status: 'completed' }))
    await f.session.restore('r')
    await f.session.restore('r')
    expect(undoRollback).toHaveBeenNthCalledWith(2, { taskId: 't', rollbackRecordId: 'r', customerFileChoices: [{ fileChangeId: 'move', decision: 'skip' }] })
    expect(f.notify).toHaveBeenCalledTimes(2)
    expect(f.notify.mock.calls[0][0]).toContain('1 个文件在撤销后修改过，已保留您的版本')
    for (const [notice] of f.notify.mock.calls) {
      expect(notice).toContain('1 项未能恢复')
      expect(notice).toContain('资料/A.md')
      expect(notice).toContain('同名')
    }
    expect(f.notify.mock.calls[1][0]).not.toContain('已保留')
    expect(undoRollback).toHaveBeenCalledTimes(2)
    f.stop()
  })

  it('reports both edited locations without submitting two choices for the same move', async () => {
    const current = rollbackState(batch('r'))
    const undoRollback = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { executed: false, customerModifiedFiles: [{ fileChangeId: 'move' }] } })
      .mockResolvedValueOnce({ ok: true, data: { executed: true, snapshot: current, keptFileCount: 2, failedFiles: [], customerNotice: '已恢复 0 项修改' } })
    const f = await fixture({}, { getTaskSnapshot: async () => ({ ok: true, data: current }), undoRollback })
    f.emit(snapshot(3, { status: 'completed' }))
    await f.session.restore('r')
    expect(undoRollback).toHaveBeenLastCalledWith({ taskId: 't', rollbackRecordId: 'r', customerFileChoices: [{ fileChangeId: 'move', decision: 'skip' }] })
    expect(f.notify).toHaveBeenCalledWith('2 个文件在撤销后修改过，已保留您的版本')
    f.stop()
  })

  it('still points to the recycle bin when restoring a reopened batch with a large file', async () => {
    const current = rollbackState(batch('r'))
    const failedFiles = [{ relativeLocation: '成片.mp4', displayName: '成片.mp4', reasonMessage: '文件太大，未另存副本，请从回收站找回。' }]
    const undoRollback = vi.fn().mockResolvedValue({ ok: true, data: { executed: true, snapshot: current, failedFiles, customerNotice: '已恢复 1 项修改，1 项未能恢复' } })
    const f = await fixture({}, { getTaskSnapshot: async () => ({ ok: true, data: current }), undoRollback })
    f.emit(snapshot(3, { status: 'completed' }))
    await f.session.restore('r')
    expect(f.notify.mock.calls[0][0]).toMatch(/已恢复 1 项修改.*成片\.mp4.*回收站/)
    f.stop()
  })

  it('keeps restore failures brief and distinguishes equal names without exposing absolute paths', async () => {
    const failedFiles = ['甲/材料.txt', '乙/材料.txt', 'C:\\private\\报告.txt', '末项.txt'].map((relativeLocation) => ({
      relativeLocation, displayName: relativeLocation.split(/[\\/]/).at(-1), reasonMessage: '文件正被其他软件使用，请关闭后重试。',
    }))
    const current = rollbackState(batch('r'))
    const undoRollback = vi.fn().mockResolvedValue({ ok: true, data: { executed: true, snapshot: current, failedFiles, customerNotice: '已恢复 2 项修改，4 项未能恢复' } })
    const f = await fixture({}, { getTaskSnapshot: async () => ({ ok: true, data: current }), undoRollback })
    f.emit(snapshot(3, { status: 'completed' }))
    await f.session.restore('r')
    expect(f.notify).toHaveBeenCalledTimes(1)
    const [notice] = f.notify.mock.calls[0]
    expect(notice).toContain('已恢复 2 项修改，4 项未能恢复')
    expect(notice).toContain('甲/材料.txt')
    expect(notice).toContain('乙/材料.txt')
    expect(notice).toContain('报告.txt')
    expect(notice).not.toMatch(/private|末项|已保留/)
    f.stop()
  })
})
