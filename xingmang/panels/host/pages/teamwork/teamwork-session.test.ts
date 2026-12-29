import { describe, expect, it, vi } from 'vitest'
import type { TaskRollbackDomainEvent, TaskRollbackPreviewResult, TaskRollbackSnapshot } from '../../../../core/task-rollback-contract'
import type { TeamworkEvent, TeamworkSnapshot } from '../../../../core/teamwork-contract'
import { createTeamworkSession, type TeamworkDomains } from './teamwork-session'

function snapshot(revision: number, change: Partial<TeamworkSnapshot> = {}): TeamworkSnapshot {
  return { teamworkId: 't', conversationId: 'c', revision, status: 'running', ...change } as TeamworkSnapshot
}

async function fixture(teamwork: Partial<TeamworkDomains['teamwork']> = {}, taskRollback: Partial<TeamworkDomains['taskRollback']> = {}) {
  const listeners = new Set<(event: TeamworkEvent) => void>()
  const undoListeners = new Set<(event: TaskRollbackDomainEvent) => void>()
  const notify = vi.fn()
  const domains = {
    teamwork: { getByConversation: async () => ({ ok: true, data: snapshot(2) }), subscribe: (listener: (event: TeamworkEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) }, ...teamwork },
    taskRollback: { getTaskSnapshot: async () => ({ ok: false, error: { code: 'TASK_NOT_FOUND', customerMessage: '没有' } }), subscribe: (listener: (event: TaskRollbackDomainEvent) => void) => { undoListeners.add(listener); return () => undoListeners.delete(listener) }, ...taskRollback },
  } as unknown as TeamworkDomains
  const session = createTeamworkSession({ domains, conversationId: 'c', notify })
  const stop = session.start()
  await vi.waitFor(() => expect(session.getState().status).not.toBe('loading'))
  return { session, stop, notify, listeners, undoListeners, emit: (next: TeamworkSnapshot) => { for (const listener of listeners) listener({ type: 'teamwork-updated', sessionRevision: 1, snapshot: next }) } }
}

describe('teamwork page session', () => {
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

  it('does one thing once, but does not make an approval wait for a message', async () => {
    const f = await fixture()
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

  it('undoes exactly what was chosen from the list on screen', async () => {
    const executeRollback = vi.fn(async (_input: unknown) => ({ ok: true, data: { snapshot: { taskId: 't' }, customerNotice: '已撤销 1 项修改' } }))
    const f = await fixture({}, {
      previewRollback: async () => ({ ok: true, data: { previewId: 'p', taskId: 't', rollbackableFiles: [{ fileChangeId: 'a' }, { fileChangeId: 'b' }], nonRollbackableFiles: [] } }),
      executeRollback,
    } as never)
    await f.session.openUndo()
    expect(await f.session.undo(['a'])).toBe('已撤销 1 项修改')
    expect(executeRollback.mock.calls[0][0]).toMatchObject({ previewId: 'p', customerFileChoices: [{ fileChangeId: 'a', decision: 'overwrite' }, { fileChangeId: 'b', decision: 'skip' }] })
    expect(f.session.getState().preview).toBeNull()
  })

  it('keeps what the customer changed after an undo when restoring', async () => {
    const undoRollback = vi.fn(async (input: { customerFileChoices?: unknown }) => ({ ok: true, data: input.customerFileChoices ? { executed: true, snapshot: { taskId: 't' }, customerNotice: '已恢复' } : { executed: false, customerModifiedFiles: [{ fileChangeId: 'a' }] } }))
    const f = await fixture({}, {
      getTaskSnapshot: async () => ({ ok: true, data: { taskId: 't', rollbackHistory: [{ rollbackRecordId: 'r', canUndoRollback: true, undone: false, createdAt: '1' }] } }), undoRollback,
    } as never)
    await vi.waitFor(() => expect(f.session.getState().rollback).not.toBeNull())
    await f.session.restore()
    expect(undoRollback).toHaveBeenLastCalledWith({ taskId: 't', rollbackRecordId: 'r', customerFileChoices: [{ fileChangeId: 'a', decision: 'skip' }] })
    expect(f.notify).toHaveBeenCalledWith('1 个文件在撤销后修改过，已保留您的版本')
  })
})
