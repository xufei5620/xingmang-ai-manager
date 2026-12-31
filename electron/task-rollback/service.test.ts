import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskRollbackDomainEvent, TaskRollbackExecuteInput, TaskRollbackFileItem } from '../ui-bridge/core/task-rollback-contract'
import { createTaskRollbackService, type PrepareWriteInput, type TaskReviewRunner, type TaskRollbackServiceOptions } from './service'
import { CopySpaceError, createTaskStore } from './store'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'

const taskId = 'team-1'
let base: string
let folder: string
let bin: string
let lease: UiAccountLease | null
let clock: number

function at(relative: string): string {
  return path.join(folder, relative)
}

function write(relative: string, content: string): void {
  fs.mkdirSync(path.dirname(at(relative)), { recursive: true })
  fs.writeFileSync(at(relative), content)
}

function read(relative: string): string | null {
  return fs.existsSync(at(relative)) ? fs.readFileSync(at(relative), 'utf8') : null
}

async function trashItem(filePath: string): Promise<void> {
  fs.renameSync(filePath, path.join(bin, `${fs.readdirSync(bin).length}-${path.basename(filePath)}`))
}

function create(options: Partial<TaskRollbackServiceOptions> = {}) {
  return createTaskRollbackService({
    rootDirectory: path.join(base, 'data', 'task-rollback'),
    getLease: () => lease,
    trashItem,
    now: () => new Date(clock += 1_000),
    ...options,
  })
}

type Service = ReturnType<typeof create>

function unwrap<T>(result: UiResult<T>): T {
  if (!result.ok) throw new Error(`${result.error.code} ${result.error.customerMessage}`)
  return result.data
}

async function begin(service: Service, id = taskId, provider = 'claude'): Promise<void> {
  await service.recorder.beginTask({ taskId: id, projectId: 'project', conversationId: 'conversation', title: '每周经营周报', folder, providerId: provider, providerName: provider })
}

async function change(service: Service, relative: string, content: string | null, input: Partial<PrepareWriteInput> = {}): Promise<string> {
  const prepared = await service.recorder.prepareWrite({ taskId, path: relative, kind: content === null ? 'delete' : 'write', providerId: 'claude', providerName: 'Claude Code', ...input })
  if (!prepared.ok) throw new Error(prepared.reason)
  if (input.kind === 'move' && input.destination) {
    fs.mkdirSync(path.dirname(at(input.destination)), { recursive: true })
    fs.renameSync(at(relative), at(input.destination))
  } else if (content === null) fs.rmSync(at(relative))
  else write(relative, content)
  await service.recorder.settleWrite(input.taskId ?? taskId, prepared.changeId)
  return prepared.changeId
}

async function filesOf(service: Service, id = taskId): Promise<ReadonlyArray<TaskRollbackFileItem>> {
  return unwrap(await service.domain.getTaskSnapshot({ taskId: id })).files
}

async function fileOf(service: Service, relative: string, id = taskId): Promise<TaskRollbackFileItem> {
  const file = (await filesOf(service, id)).find(({ relativeLocation }) => relativeLocation === relative)
  if (!file) throw new Error(`no change for ${relative}`)
  return file
}

async function rollBack(service: Service, options: Partial<TaskRollbackExecuteInput> = {}) {
  const input = { taskId, scope: 'whole-task' as const, ...options }
  const preview = unwrap(await service.domain.previewRollback(input))
  return unwrap(await service.domain.executeRollback({ ...input, previewId: preview.previewId, confirmRecycleBinDelete: true, confirmCascadeLaterAiEdits: true }))
}

async function expectProtectedEdit(service: Service, relative: string) {
  const input = { taskId, scope: 'whole-task' as const }
  const preview = unwrap(await service.domain.previewRollback(input))
  expect(preview.customerModifiedFiles).toMatchObject([{
    relativeLocation: relative, canRollback: true, modifiedByCustomerAfterTask: true, customerModifiedNotice: '完成后您修改过此文件',
  }])
  expect(await service.domain.executeRollback({ ...input, previewId: preview.previewId, confirmRecycleBinDelete: true }))
    .toMatchObject({ ok: false, error: { code: 'CUSTOMER_FILE_CHOICE_REQUIRED' } })
  return preview.customerModifiedFiles[0].fileChangeId
}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rollback-')))
  folder = path.join(base, '经营数据')
  bin = path.join(base, 'bin')
  fs.mkdirSync(folder)
  fs.mkdirSync(bin)
  lease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  clock = Date.parse('2026-12-26T00:00:00Z')
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(base, { recursive: true, force: true })
})

describe('cleanup of locked task snapshots', () => {
  async function savedCopy() {
    const service = create()
    write('a.txt', '123456')
    await begin(service)
    await change(service, 'a.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    const root = path.join(base, 'data', 'task-rollback')
    const store = createTaskStore(root, { maxSingleFileBytes: 100, maxTotalBackupBytes: 10, retentionDays: 30 })
    const [task] = await store.load({ siteId: 'xm', userId: 7 })
    const copy = task.changes[0].copy
    if (!copy) throw new Error('missing test copy')
    const file = store.copyPath(task, copy)
    return { store, task, copy, file, copies: path.dirname(file), directory: path.dirname(path.dirname(file)) }
  }

  const invalidRecords = [
    ['missing', null],
    ['empty', ''],
    ['truncated', '{"schemaVersion":1,'],
    ['incomplete', '{}'],
    ['newer', '{"schemaVersion":2}'],
  ] as const

  it.each(invalidRecords)('counts %s records against the limit without evicting their copies', async (_, text) => {
    const { store, directory, file } = await savedCopy()
    const record = path.join(directory, 'task.json')
    if (text === null) fs.unlinkSync(record)
    else fs.writeFileSync(record, text)
    await expect(store.makeRoom(6, () => false)).rejects.toBeInstanceOf(CopySpaceError)
    expect(fs.readFileSync(file, 'utf8')).toBe('123456')
    expect(text === null ? fs.existsSync(record) : fs.readFileSync(record, 'utf8')).toBe(text ?? false)
  })

  it.each(invalidRecords)('skips %s records during expiry before any account is loaded', async (_, text) => {
    const { directory, file } = await savedCopy()
    const record = path.join(directory, 'task.json')
    if (text === null) fs.unlinkSync(record)
    else fs.writeFileSync(record, text)
    const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000)
    await create({ now: () => later }).recorder.prune()
    expect(fs.readFileSync(file, 'utf8')).toBe('123456')
    expect(text === null ? fs.existsSync(record) : fs.readFileSync(record, 'utf8')).toBe(text ?? false)
  })

  it('does not spend valid copies when the rest of the space belongs to an unrecognized task', async () => {
    const { store, directory, file, task } = await savedCopy()
    const other = path.join(directory, '..', 'other')
    fs.mkdirSync(path.join(other, 'files'), { recursive: true })
    const otherCopy = path.join(other, 'files', 'original')
    fs.writeFileSync(otherCopy, 'abcd')
    // An otherwise valid record copied into a different directory is not proof of ownership.
    fs.writeFileSync(path.join(other, 'task.json'), JSON.stringify(task))
    await expect(store.makeRoom(7, () => false)).rejects.toBeInstanceOf(CopySpaceError)
    expect(fs.readFileSync(file, 'utf8')).toBe('123456')
    await store.makeRoom(6, () => false)
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(otherCopy, 'utf8')).toBe('abcd')
  })

  it('rechecks the record before retrying a locked removal and retains its space charge', async () => {
    const { store, directory, file } = await savedCopy()
    const remove = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(directory, 'task.json'), '{"schemaVersion":9}')
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    })
    await expect(store.makeRoom(6, () => false)).rejects.toBeInstanceOf(CopySpaceError)
    expect(remove).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(file, 'utf8')).toBe('123456')
    await expect(store.makeRoom(6, () => true)).rejects.toBeInstanceOf(CopySpaceError)
  })

  it('leaves a record that disappears during a locked expiry alone', async () => {
    const { store, directory, file } = await savedCopy()
    const remove = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async () => {
      fs.unlinkSync(path.join(directory, 'task.json'))
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    })
    const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000)
    expect(await store.prune(later, () => false)).toEqual([])
    expect(remove).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(file, 'utf8')).toBe('123456')
  })

  it('checks unreadable tasks immediately but waits to remove valid copies until the clock settles', async () => {
    const { directory, file } = await savedCopy()
    const other = path.join(directory, '..', 'broken')
    fs.mkdirSync(other)
    const record = path.join(other, 'task.json')
    fs.writeFileSync(record, '{}')
    const later = new Date(Date.now() + 31 * 86_400_000)
    const onRecordSkipped = vi.fn()
    const service = create({ now: () => later, onRecordSkipped })
    const timer = vi.spyOn(performance, 'now').mockReturnValue(0)
    expect(await service.recorder.prune()).toBe(300_000)
    expect(onRecordSkipped).toHaveBeenCalledWith(expect.stringContaining('读不到'))
    expect(fs.readFileSync(file, 'utf8')).toBe('123456')
    timer.mockReturnValue(300_000)
    expect(await service.recorder.prune()).toBeUndefined()
    expect(onRecordSkipped).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(directory)).toBe(false)
    expect(fs.readFileSync(record, 'utf8')).toBe('{}')
  })

  it('does not present a cached task as recoverable once cleanup detects a newer record', async () => {
    const { directory, file } = await savedCopy()
    const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000)
    const service = create({ now: () => later })
    expect((await fileOf(service, 'a.txt')).canRollback).toBe(true)
    fs.writeFileSync(path.join(directory, 'task.json'), '{"schemaVersion":2}')
    await service.recorder.prune()
    expect(await service.domain.getTaskSnapshot({ taskId })).toMatchObject({
      ok: false, error: { customerMessage: expect.stringContaining('新版') },
    })
    expect(unwrap(await service.domain.listTasks()).items).toEqual([])
    expect(fs.readFileSync(file, 'utf8')).toBe('123456')
  })

  it('retains records with a mismatched owner or invalid text even when the shape would pass', async () => {
    const { store, directory, file, task } = await savedCopy()
    const record = path.join(directory, 'task.json')
    const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000)
    fs.writeFileSync(record, JSON.stringify({ ...task, owner: { ...task.owner, siteId: 'api' } }))
    expect(await store.prune(later, () => false)).toEqual([])
    const bytes = Buffer.from(JSON.stringify(task))
    bytes[bytes.indexOf(task.title)] = 0xff
    fs.writeFileSync(record, bytes)
    expect(await store.load(task.owner)).toEqual([])
    expect(await store.prune(later, () => false)).toEqual([])
    expect(fs.readFileSync(file, 'utf8')).toBe('123456')
  })

  it.each([['{"schemaVersion":2}', '新版'], ['{', '读不到']])('explains %s only to the affected account', async (text, reason) => {
    const { directory } = await savedCopy()
    const record = path.join(directory, 'task.json')
    fs.writeFileSync(record, text)
    const service = create()
    const readTask = () => service.domain.getTaskSnapshot({ taskId })
    expect(await readTask()).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND', actionHint: 'restart-app', customerMessage: expect.stringContaining(reason) } })
    await expect(begin(service)).rejects.toThrow(reason)
    expect(fs.readFileSync(record, 'utf8')).toBe(text)
    lease = { siteId: 'api', userId: 7, sessionRevision: 2 }
    const other = await readTask()
    expect(other).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    expect(other).not.toHaveProperty('error.actionHint')
  })

  it('waits out a lock when clearing old copies to make room', async () => {
    const { store, copies } = await savedCopy()
    const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EPERM' }))
    await store.makeRoom(6, () => false)
    expect(remove).toHaveBeenCalledTimes(2)
    expect(fs.existsSync(copies)).toBe(false)
    await store.makeRoom(10, () => true)
  })

  it('waits out a lock on a single copy before releasing its space', async () => {
    const { store, task, copy, file } = await savedCopy()
    const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    await store.dropCopies(task, [copy])
    expect(remove).toHaveBeenCalledTimes(2)
    expect(fs.existsSync(file)).toBe(false)
    await store.makeRoom(10, () => true)
  })

  it('reports an expired task once after a transient directory lock', async () => {
    const { store, directory } = await savedCopy()
    const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000)
    expect(await store.prune(later, () => false)).toEqual([`xm-7/${taskId}`])
    expect(remove).toHaveBeenCalledTimes(2)
    expect(fs.existsSync(directory)).toBe(false)
  })

  it('keeps a replacement directory and the space charge after a blocked cleanup', async () => {
    const { store, copies } = await savedCopy()
    const remove = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async () => {
      fs.renameSync(copies, copies + '.old')
      fs.mkdirSync(copies)
      fs.writeFileSync(path.join(copies, 'other'), 'keep')
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    })
    await expect(store.makeRoom(6, () => false)).rejects.toThrow('发生变化')
    expect(remove).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(path.join(copies, 'other'), 'utf8')).toBe('keep')
    await expect(store.makeRoom(6, () => true)).rejects.toBeInstanceOf(CopySpaceError)
  })
})

describe('keeping the original before a write', () => {
  it('has a verified copy on disk before it allows the write', async () => {
    write('汇总.csv', '旧')
    const service = create()
    await begin(service)
    const prepared = await service.recorder.prepareWrite({ taskId, path: at('汇总.csv'), kind: 'write', providerId: 'claude', providerName: 'Claude Code' })
    expect(prepared).toMatchObject({ ok: true, hasCopy: true, relativeLocation: '汇总.csv' })
    const copies = path.join(base, 'data/task-rollback/xm-7', taskId, 'files')
    expect(fs.readdirSync(copies).map((name) => fs.readFileSync(path.join(copies, name), 'utf8'))).toEqual(['旧'])
  })

  it('refuses files outside the folder, however the path is spelled', async () => {
    fs.writeFileSync(path.join(base, 'secret.txt'), 'x')
    const service = create()
    await begin(service)
    for (const target of ['../secret.txt', path.join(base, 'secret.txt'), 'a/../../secret.txt', '..', '.', folder]) {
      expect(await service.recorder.prepareWrite({ taskId, path: target, kind: 'write', providerId: 'claude', providerName: 'Claude Code' })).toMatchObject({ ok: false, reason: 'outside-folder' })
    }
    expect(await service.recorder.prepareWrite({ taskId, path: 'a.txt\0b', kind: 'write', providerId: 'claude', providerName: 'Claude Code' })).toMatchObject({ ok: false, reason: 'unsafe-path' })
  })

  it('refuses to go through a link inside the folder', async () => {
    const outside = path.join(base, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'a.txt'), 'x')
    fs.symlinkSync(outside, at('link'), process.platform === 'win32' ? 'junction' : 'dir')
    const service = create()
    await begin(service)
    expect(await service.recorder.prepareWrite({ taskId, path: 'link/a.txt', kind: 'write', providerId: 'claude', providerName: 'Claude Code' })).toMatchObject({ ok: false, reason: 'unsafe-path' })
    expect(await service.recorder.prepareWrite({ taskId, path: 'link/new.txt', kind: 'write', providerId: 'claude', providerName: 'Claude Code' })).toMatchObject({ ok: false, reason: 'unsafe-path' })
  })

  it('refuses a file with a second hard link, because the other name would change too', async () => {
    write('a.txt', 'x')
    fs.linkSync(at('a.txt'), path.join(base, 'other.txt'))
    const service = create()
    await begin(service)
    expect(await service.recorder.prepareWrite({ taskId, path: 'a.txt', kind: 'write', providerId: 'claude', providerName: 'Claude Code' })).toMatchObject({ ok: false, reason: 'not-a-file' })
  })

  it('asks before touching a file that is too large to keep, and says it cannot be undone', async () => {
    write('视频.mov', '0123456789')
    const service = create({ limits: { maxSingleFileBytes: 5, maxTotalBackupBytes: 100, retentionDays: 30 } })
    await begin(service)
    const input = { taskId, path: '视频.mov', kind: 'write' as const, providerId: 'claude', providerName: 'Claude Code' }
    const asked = await service.recorder.prepareWrite(input)
    expect(asked).toMatchObject({ ok: false, reason: 'too-large', sizeBytes: 10, currentVersion: expect.any(String) })
    if (asked.ok) throw new Error('not asked')
    expect(await filesOf(service)).toEqual([])
    await change(service, '视频.mov', '01234', { customerAcceptedNoCopy: asked.currentVersion })
    await service.recorder.finishTask(taskId, 'completed')
    expect(await fileOf(service, '视频.mov')).toMatchObject({ canRollback: false, cannotRollbackCode: 'oversized-without-backup', oversizedBackupSkipped: true })
  })

  it('requires separate deletion consent after shrinking an oversized original and rechecks later edits', async () => {
    write('视频.mov', '0123456789')
    const service = create({ limits: { maxSingleFileBytes: 5, maxTotalBackupBytes: 100, retentionDays: 30 } })
    await begin(service)
    const input = { taskId, path: '视频.mov', kind: 'delete' as const, providerId: 'claude', providerName: 'Claude Code' }
    const first = await service.recorder.prepareWrite({ ...input, kind: 'write' })
    if (first.ok) throw new Error('not asked')
    await change(service, '视频.mov', '01234', { customerAcceptedNoCopy: first.currentVersion })
    const asked = await service.recorder.prepareWrite(input)
    expect(asked).toMatchObject({ ok: false, reason: 'too-large', currentVersion: expect.any(String) })
    if (asked.ok) throw new Error('not asked')
    write('视频.mov', 'edits')
    expect(await service.recorder.prepareWrite({ ...input, customerAcceptedNoCopy: asked.currentVersion })).toMatchObject({
      ok: false, reason: 'edited-since', hasOriginalCopy: false, currentVersion: expect.any(String),
    })
    expect(read('视频.mov')).toBe('edits')
  })

  it('drops the oldest finished copies first and never those of a running task', async () => {
    const service = create({ limits: { maxSingleFileBytes: 100, maxTotalBackupBytes: 10, retentionDays: 30 } })
    write('a.txt', '123456')
    write('b.txt', '123456')
    await begin(service)
    await change(service, 'a.txt', 'new')
    const next = { taskId: 'team-2', path: 'b.txt', kind: 'write' as const, providerId: 'claude', providerName: 'Claude Code' }
    await begin(service, 'team-2')
    expect(await service.recorder.prepareWrite(next)).toMatchObject({ ok: false, reason: 'copy-failed', customerMessage: expect.stringContaining('5 GB') })
    await service.recorder.finishTask(taskId, 'completed')
    expect(await service.recorder.prepareWrite(next)).toMatchObject({ ok: true })
    expect(await fileOf(service, 'a.txt')).toMatchObject({ canRollback: false, cannotRollbackCode: 'backup-missing-or-expired' })
  })

  it('makes room for an undo without clearing the originals it is about to put back', async () => {
    const service = create({ limits: { maxSingleFileBytes: 100, maxTotalBackupBytes: 22, retentionDays: 30 } })
    for (const name of ['a.txt', 'b.txt', 'c.txt']) write(name, '123456')
    await begin(service)
    await change(service, 'a.txt', 'new-a')
    await change(service, 'b.txt', 'new-b')
    await service.recorder.finishTask(taskId, 'completed')
    await begin(service, 'team-2')
    await change(service, 'c.txt', 'new-c', { taskId: 'team-2' })
    await service.recorder.finishTask('team-2', 'completed')
    // 要撤销的最旧，地方从别的任务那里腾。
    expect(await rollBack(service)).toMatchObject({ outcome: 'all-succeeded' })
    expect([read('a.txt'), read('b.txt'), read('c.txt')]).toEqual(['123456', '123456', 'new-c'])
    expect(await fileOf(service, 'c.txt', 'team-2')).toMatchObject({ canRollback: false, cannotRollbackCode: 'backup-missing-or-expired' })
  })

  it('asks before using the present version when the first copy was cleared to make room', async () => {
    const service = create({ limits: { maxSingleFileBytes: 100, maxTotalBackupBytes: 11, retentionDays: 30 } })
    write('a.txt', '最初')
    write('b.txt', '123456')
    await begin(service)
    await change(service, 'a.txt', 'first')
    await service.recorder.finishTask(taskId, 'completed')
    await begin(service, 'team-2')
    await change(service, 'b.txt', '1', { taskId: 'team-2' })
    await service.recorder.finishTask('team-2', 'completed')
    expect(await fileOf(service, 'a.txt')).toMatchObject({ canRollback: false, cannotRollbackCode: 'backup-missing-or-expired' })
    expect(await service.recorder.resumeTask(taskId)).toBe(true)
    const asked = await service.recorder.prepareWrite({ taskId, path: 'a.txt', kind: 'write', providerId: 'claude', providerName: 'Claude' })
    expect(asked).toMatchObject({ ok: false, reason: 'original-unavailable', currentVersion: expect.any(String) })
    if (asked.ok) throw new Error('not asked')
    await change(service, 'a.txt', 'second', { customerAcceptedEdit: asked.currentVersion })
    await service.recorder.finishTask(taskId, 'completed')
    expect(await fileOf(service, 'a.txt')).toMatchObject({ canRollback: true })
    expect(await rollBack(service)).toMatchObject({ outcome: 'all-succeeded' })
    expect(read('a.txt')).toBe('first')
  })

  it.each(['write', 'delete'] as const)('asks about the exact version before a %s after a move and a command', async (kind) => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', '', { kind: 'move', destination: 'b.txt' })
    const run = await service.recorder.beginCommand(taskId)
    write('b.txt', 'command output')
    await service.recorder.finishCommand(run)
    const input = { taskId, path: 'b.txt', kind, providerId: 'claude', providerName: 'Claude' }
    const asked = await service.recorder.prepareWrite(input)
    expect(asked).toMatchObject({ ok: false, reason: 'original-unavailable', currentVersion: expect.any(String) })
    if (asked.ok) throw new Error('not asked')
    write('b.txt', 'changed again')
    const again = await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: asked.currentVersion, customerAcceptedNoCopy: asked.currentVersion })
    expect(again).toMatchObject({ ok: false, reason: 'original-unavailable' })
    if (again.ok) throw new Error('not asked again')
    expect(again.currentVersion).not.toBe(asked.currentVersion)
    expect(read('b.txt')).toBe('changed again')
    await service.recorder.finishTask(taskId, 'completed')
    expect(await fileOf(create(), 'b.txt')).toMatchObject({ previousRelativeLocation: 'a.txt', canRollback: false, modifiedByCustomerAfterTask: true })
  })

  it('does not rely on a same-size but damaged original when authorizing a deletion', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'after')
    const copies = path.join(base, 'data/task-rollback/xm-7', taskId, 'files')
    fs.writeFileSync(path.join(copies, fs.readdirSync(copies)[0]), 'broken')
    expect(await service.recorder.prepareWrite({ taskId, path: 'a.txt', kind: 'delete', providerId: 'claude', providerName: 'Claude' }))
      .toMatchObject({ ok: false, reason: 'original-unavailable' })
    expect(read('a.txt')).toBe('after')
  })

  it('keeps the move record when a new starting point was accepted but never written', async () => {
    write('a.txt', 'initial')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', '', { kind: 'move', destination: 'b.txt' })
    write('b.txt', 'customer')
    const input = { taskId, path: 'b.txt', kind: 'write' as const, providerId: 'claude', providerName: 'Claude' }
    const asked = await service.recorder.prepareWrite(input)
    if (asked.ok) throw new Error('not asked')
    const accepted = await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: asked.currentVersion })
    if (!accepted.ok) throw new Error('not allowed')
    expect(await service.recorder.settleWrite(taskId, accepted.changeId)).toBe(false)
    expect(await service.recorder.prepareWrite(input)).toMatchObject({ ok: false, reason: 'original-unavailable' })
    await service.recorder.finishTask(taskId, 'completed')
    const reopened = create()
    await expectProtectedEdit(reopened, 'b.txt')
    expect(await fileOf(reopened, 'b.txt')).toMatchObject({ previousRelativeLocation: 'a.txt' })
    expect(read('b.txt')).toBe('customer')
  })

  it('refuses to undo or restore while a stopped tool may still be writing', async () => {
    write('a.txt', '原文')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', '新')
    service.recorder.setMayStillWrite(taskId, true)
    await service.recorder.finishTask(taskId, 'interrupted')
    expect(await fileOf(service, 'a.txt')).toMatchObject({ canRollback: false, cannotRollbackCode: 'task-still-running' })
    expect(await service.domain.previewRollback({ taskId, scope: 'whole-task' })).toMatchObject({ ok: false, error: { code: 'TASK_STILL_RUNNING' } })
    service.recorder.setMayStillWrite(taskId, false)
    const { record } = await rollBack(service)
    expect(read('a.txt')).toBe('原文')
    service.recorder.setMayStillWrite(taskId, true)
    expect(await service.domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId })).toMatchObject({ ok: false, error: { code: 'TASK_STILL_RUNNING' } })
  })

  it('still asks next time when the customer said yes but nothing was written', async () => {
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'AI 写的')
    write('a.txt', '客户改的')
    const input = { taskId, path: 'a.txt', kind: 'write' as const, providerId: 'claude', providerName: 'Claude Code' }
    const refused = await service.recorder.prepareWrite(input)
    if (refused.ok || !refused.currentVersion) throw new Error('should ask')
    const accepted = await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: refused.currentVersion })
    if (!accepted.ok) throw new Error('not allowed')
    expect(await service.recorder.settleWrite(taskId, accepted.changeId)).toBe(false)
    expect(await service.recorder.prepareWrite(input)).toMatchObject({ ok: false, reason: 'edited-since' })
    // 真写成了的，照常记成 AI 的那一版。
    const again = await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: refused.currentVersion })
    if (!again.ok) throw new Error('not allowed')
    write('a.txt', 'AI 又写的')
    expect(await service.recorder.settleWrite(taskId, again.changeId)).toBe(true)
    expect(await service.recorder.prepareWrite(input)).toMatchObject({ ok: true })
  })

  it('stops before touching anything when an undo cannot keep the current files, and works once there is room', async () => {
    const service = create({ limits: { maxSingleFileBytes: 100, maxTotalBackupBytes: 24, retentionDays: 30 } })
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) write(name, '123456')
    await begin(service)
    await change(service, 'a.txt', 'new-a')
    await change(service, 'b.txt', 'new-b')
    await service.recorder.finishTask(taskId, 'completed')
    await begin(service, 'team-2')
    await change(service, 'c.txt', 'new-c', { taskId: 'team-2' })
    await service.recorder.finishTask('team-2', 'completed')
    await begin(service, 'team-3')
    await change(service, 'd.txt', '1', { taskId: 'team-3' })
    const copies = path.join(base, 'data/task-rollback/xm-7', taskId, 'files')
    const before = fs.readdirSync(copies)
    const input = { taskId, scope: 'whole-task' as const, confirmRecycleBinDelete: true }
    // 要另存 22 个字节，把做完的那个任务清了也不够：那就别白白清掉它。
    write('a.txt', 'new-a-much-longer')
    const preview = unwrap(await service.domain.previewRollback(input))
    const execute = () => service.domain.executeRollback({ ...input, previewId: preview.previewId, customerFileChoices: preview.rollbackableFiles.map(({ fileChangeId }) => ({ fileChangeId, decision: 'overwrite' as const })) })
    expect(await execute()).toMatchObject({ ok: false, error: { retryable: true, customerMessage: '保存原文件的空间不足，文件没有改动。请等其他任务完成后重试。' } })
    expect([read('a.txt'), read('b.txt')]).toEqual(['new-a-much-longer', 'new-b'])
    expect(fs.readdirSync(copies)).toEqual(before)
    expect(await fileOf(service, 'c.txt', 'team-2')).toMatchObject({ canRollback: true })
    await service.recorder.finishTask('team-3', 'completed')
    expect(await execute()).toMatchObject({ ok: false, error: { customerMessage: '保存原文件的空间不足，文件没有改动。请一次少选几个文件。' } })
    write('a.txt', 'new-a')
    const again = unwrap(await service.domain.previewRollback(input))
    expect(unwrap(await service.domain.executeRollback({ ...input, previewId: again.previewId })).outcome).toBe('all-succeeded')
    expect([read('a.txt'), read('b.txt')]).toEqual(['123456', '123456'])
  })

  it('asks before it writes over what somebody changed since the last checked write', async () => {
    write('a.txt', '原文')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'AI 第一次')
    const input = { taskId, path: at('a.txt'), kind: 'write' as const, providerId: 'claude', providerName: 'Claude Code' }
    write('a.txt', '客户改过')
    const asked = await service.recorder.prepareWrite(input)
    expect(asked).toMatchObject({ ok: false, reason: 'edited-since', currentVersion: expect.any(String) })
    if (asked.ok) throw new Error('not asked')
    // 点头以后又改了一次，那次点头不算。
    write('a.txt', '客户又改了一次')
    expect(await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: asked.currentVersion })).toMatchObject({ ok: false, reason: 'edited-since' })
    write('a.txt', '客户改过')
    const allowed = await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: asked.currentVersion })
    if (!allowed.ok) throw new Error('not allowed')
    write('a.txt', 'AI 第二次')
    await service.recorder.settleWrite(taskId, allowed.changeId)
    // 自己刚写的、改回原样的、已经删掉的，都没有东西会丢，不问。
    for (const content of ['AI 第二次', '原文', null]) {
      if (content === null) fs.rmSync(at('a.txt'))
      else write('a.txt', content)
      const again = await service.recorder.prepareWrite(input)
      expect(again).toMatchObject({ ok: true })
      write('a.txt', 'AI 又写')
      if (again.ok) await service.recorder.settleWrite(taskId, again.changeId)
    }
  })

  it('notices an edit that kept both the size and the time of the file', async () => {
    write('a.txt', '原文')
    const service = create()
    await begin(service)
    const input = { taskId, path: at('a.txt'), kind: 'write' as const, providerId: 'claude', providerName: 'Claude Code' }
    // 整秒的时间两次写出来一定相同，不会因为小数位对不上而显得改过。
    const savedAt = new Date('2026-12-27T00:00:00Z')
    const first = await service.recorder.prepareWrite(input)
    if (!first.ok) throw new Error('not allowed')
    write('a.txt', 'AI 第一次')
    fs.utimesSync(at('a.txt'), savedAt, savedAt)
    await service.recorder.settleWrite(taskId, first.changeId)
    const { size, mtimeMs } = fs.statSync(at('a.txt'))
    write('a.txt', '客户改过')
    fs.utimesSync(at('a.txt'), savedAt, savedAt)
    expect(fs.statSync(at('a.txt'))).toMatchObject({ size, mtimeMs })
    expect(await service.recorder.prepareWrite(input)).toMatchObject({ ok: false, reason: 'edited-since' })
  })

  it('asks again when a file that was already edited changes once more after the list was shown', async () => {
    write('a.txt', '原文')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'AI 写的')
    await service.recorder.finishTask(taskId, 'completed')
    write('a.txt', '客户改过')
    const preview = unwrap(await service.domain.previewRollback({ taskId, scope: 'whole-task' }))
    write('a.txt', '客户又改了一次')
    const choices = [{ fileChangeId: preview.rollbackableFiles[0].fileChangeId, decision: 'overwrite' as const }]
    expect(await service.domain.executeRollback({ taskId, scope: 'whole-task', previewId: preview.previewId, customerFileChoices: choices })).toMatchObject({ ok: false, error: { code: 'PREVIEW_INVALID_OR_EXPIRED' } })
    expect(read('a.txt')).toBe('客户又改了一次')
  })

  it('leaves a file alone while another task is still working on it', async () => {
    write('a.txt', '原文')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', '第一个任务')
    await service.recorder.finishTask(taskId, 'completed')
    const undone = await rollBack(service)
    await begin(service, 'team-2')
    await change(service, 'a.txt', '第二个任务', { taskId: 'team-2' })
    expect(await service.domain.undoRollback({ taskId, rollbackRecordId: undone.record.rollbackRecordId })).toMatchObject({ ok: false, error: { code: 'TASK_STILL_RUNNING' } })
    await service.recorder.finishTask('team-2', 'completed')
    await begin(service, 'team-3')
    await change(service, 'a.txt', '第三个任务', { taskId: 'team-3' })
    expect(await fileOf(service, 'a.txt', 'team-2')).toMatchObject({ canRollback: false, cannotRollbackCode: 'task-still-running' })
    expect(await service.domain.previewRollback({ taskId: 'team-2', scope: 'whole-task' })).toMatchObject({ ok: false })
    expect(read('a.txt')).toBe('第三个任务')
    await service.recorder.finishTask('team-3', 'completed')
    expect(await fileOf(service, 'a.txt', 'team-2')).toMatchObject({ canRollback: true })
  })

  it('keeps the rest of the record after a command deletes a file the task had created', async () => {
    write('keep.txt', '原文')
    const service = create()
    await begin(service)
    await change(service, 'keep.txt', '改过')
    await change(service, 'temp.txt', '临时')
    const run = await service.recorder.beginCommand(taskId)
    fs.rmSync(at('temp.txt'))
    expect(await service.recorder.finishCommand(run)).toMatchObject({ complete: true, changed: [{ relative: 'temp.txt' }] })
    await service.recorder.finishTask(taskId, 'completed')
    const reopened = create()
    expect((await filesOf(reopened)).map(({ relativeLocation }) => relativeLocation)).toEqual(['keep.txt'])
  })

  it('forgets writes that never happened', async () => {
    write('a.txt', 'x')
    const service = create()
    await begin(service)
    for (const target of ['a.txt', 'new.txt']) {
      const prepared = await service.recorder.prepareWrite({ taskId, path: target, kind: 'write', providerId: 'claude', providerName: 'Claude Code' })
      if (prepared.ok) await service.recorder.settleWrite(taskId, prepared.changeId)
    }
    expect(await filesOf(service)).toEqual([])
    expect(fs.readdirSync(path.join(base, 'data/task-rollback/xm-7', taskId, 'files'))).toEqual([])
  })

  it('stops allowing writes once the task stopped or the account changed', async () => {
    const service = create()
    await begin(service)
    const input = { taskId, path: 'a.txt', kind: 'write' as const, providerId: 'claude', providerName: 'Claude Code' }
    lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    expect(await service.recorder.prepareWrite(input)).toMatchObject({ ok: false, reason: 'task-unavailable' })
    lease = { siteId: 'xm', userId: 7, sessionRevision: 3 }
    await service.recorder.finishTask(taskId, 'interrupted')
    expect(await service.recorder.prepareWrite(input)).toMatchObject({ ok: false, reason: 'task-unavailable' })
  })
})

describe('rolling back', () => {
  it.each([true, false])('protects a manual edit across moves and a restart (existing: %s)', async (existing) => {
    if (existing) write('a.txt', 'original')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'AI')
    write('a.txt', 'customer')
    await change(service, 'a.txt', '', { kind: 'move', destination: 'b.txt' })
    await change(service, 'b.txt', '', { kind: 'move', destination: 'c.txt' })
    await service.recorder.finishTask(taskId, 'completed')
    const reopened = create()
    await expectProtectedEdit(reopened, 'c.txt')
    expect(read('c.txt')).toBe('customer')
    expect(fs.readdirSync(bin)).toEqual([])
  })

  it('does not select a file changed between preparing a move and observing its destination', async () => {
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'AI')
    const prepared = await service.recorder.prepareWrite({ taskId, path: 'a.txt', kind: 'move', destination: 'b.txt', providerId: 'claude', providerName: 'Claude' })
    if (!prepared.ok) throw new Error('not allowed')
    fs.renameSync(at('a.txt'), at('b.txt'))
    write('b.txt', 'customer')
    await service.recorder.settleWrite(taskId, prepared.changeId)
    await service.recorder.finishTask(taskId, 'completed')
    await expectProtectedEdit(service, 'b.txt')
    expect(read('b.txt')).toBe('customer')
  })

  it('returns every kind of change to where it was, and can bring all of it back', async () => {
    write('modified.txt', 'before')
    write('deleted.txt', 'gone')
    write('old/moved.txt', 'same')
    write('both.txt', 'one')
    const service = create()
    await begin(service)
    await change(service, 'modified.txt', 'after')
    await change(service, 'modified.txt', 'after twice')
    await change(service, 'deleted.txt', null)
    await change(service, 'new/created.txt', 'fresh')
    await change(service, 'old/moved.txt', '', { kind: 'move', destination: 'new/moved.txt' })
    await change(service, 'both.txt', '', { kind: 'move', destination: 'both-2.txt' })
    await change(service, 'both-2.txt', 'two')
    await service.recorder.finishTask(taskId, 'completed')
    expect((await filesOf(service)).map(({ operation, relativeLocation }) => [operation, relativeLocation])).toEqual([
      ['modified', 'modified.txt'], ['deleted', 'deleted.txt'], ['created', 'new/created.txt'], ['moved', 'new/moved.txt'], ['moved', 'both-2.txt'],
    ])

    const result = await rollBack(service)
    expect(result).toMatchObject({ outcome: 'all-succeeded', customerNotice: '已撤销 5 项修改' })
    expect(['modified.txt', 'deleted.txt', 'new/created.txt', 'old/moved.txt', 'new/moved.txt', 'both.txt', 'both-2.txt'].map(read)).toEqual(['before', 'gone', null, 'same', null, 'one', null])
    expect(fs.readdirSync(bin)).toHaveLength(2)

    const undone = unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: result.record.rollbackRecordId }))
    expect(undone).toMatchObject({ executed: true, outcome: 'all-succeeded', undoneRecord: { undone: true } })
    expect(['modified.txt', 'deleted.txt', 'new/created.txt', 'old/moved.txt', 'new/moved.txt', 'both.txt', 'both-2.txt'].map(read)).toEqual(['after twice', null, 'fresh', null, 'same', null, 'two'])
    expect((await filesOf(service)).every(({ canRollback }) => canRollback)).toBe(true)
  })

  it('leaves no temporary files and keeps the original modified time', async () => {
    write('a.txt', 'before')
    fs.utimesSync(at('a.txt'), 1_700_000_000, 1_700_000_000)
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'after')
    await service.recorder.finishTask(taskId, 'completed')
    await rollBack(service)
    expect(fs.readdirSync(folder)).toEqual(['a.txt'])
    expect(Math.round(fs.statSync(at('a.txt')).mtimeMs / 1000)).toBe(1_700_000_000)
  })

  it('asks about files the customer edited later and keeps their version either way', async () => {
    write('a.txt', 'before')
    write('b.txt', 'before')
    const service = create()
    await begin(service)
    const first = await change(service, 'a.txt', 'after')
    const second = await change(service, 'b.txt', 'after')
    await service.recorder.finishTask(taskId, 'completed')
    write('a.txt', 'customer wrote this')
    write('b.txt', 'customer wrote that')
    const preview = unwrap(await service.domain.previewRollback({ taskId, scope: 'whole-task' }))
    expect(preview.customerModifiedFiles.map(({ customerModifiedNotice }) => customerModifiedNotice)).toEqual(['完成后您修改过此文件', '完成后您修改过此文件'])
    const input = { taskId, scope: 'whole-task' as const, previewId: preview.previewId }
    expect(await service.domain.executeRollback(input)).toMatchObject({ ok: false, error: { code: 'CUSTOMER_FILE_CHOICE_REQUIRED' } })
    expect(read('a.txt')).toBe('customer wrote this')
    const result = unwrap(await service.domain.executeRollback({ ...input, customerFileChoices: [{ fileChangeId: first, decision: 'overwrite' }, { fileChangeId: second, decision: 'skip' }] }))
    expect([read('a.txt'), read('b.txt')]).toEqual(['before', 'customer wrote that'])
    unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: result.record.rollbackRecordId }))
    expect(read('a.txt')).toBe('customer wrote this')
  })

  it('does not overwrite a file that changed after the customer confirmed', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'after')
    await service.recorder.finishTask(taskId, 'completed')
    const preview = unwrap(await service.domain.previewRollback({ taskId, scope: 'whole-task' }))
    write('a.txt', 'saved in the meantime')
    expect(await service.domain.executeRollback({ taskId, scope: 'whole-task', previewId: preview.previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_INVALID_OR_EXPIRED' } })
    expect(read('a.txt')).toBe('saved in the meantime')
  })

  it('uses a confirmation once, only for its own scope, and not after it expired', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    const changeId = await change(service, 'a.txt', 'after')
    await service.recorder.finishTask(taskId, 'completed')
    const expired = { ok: false, error: { code: 'PREVIEW_INVALID_OR_EXPIRED' } }
    const preview = unwrap(await service.domain.previewRollback({ taskId, scope: 'whole-task' }))
    expect(await service.domain.executeRollback({ taskId, scope: 'single-file', fileChangeId: changeId, previewId: preview.previewId })).toMatchObject(expired)
    clock += 6 * 60_000
    expect(await service.domain.executeRollback({ taskId, scope: 'whole-task', previewId: preview.previewId })).toMatchObject(expired)
    const second = unwrap(await service.domain.previewRollback({ taskId, scope: 'whole-task' }))
    unwrap(await service.domain.executeRollback({ taskId, scope: 'whole-task', previewId: second.previewId }))
    expect(await service.domain.executeRollback({ taskId, scope: 'whole-task', previewId: second.previewId })).toMatchObject(expired)
  })

  it('asks before putting created files into the recycle bin', async () => {
    const service = create()
    await begin(service)
    await change(service, 'new.txt', 'x')
    await service.recorder.finishTask(taskId, 'completed')
    const preview = unwrap(await service.domain.previewRollback({ taskId, scope: 'whole-task' }))
    expect(await service.domain.executeRollback({ taskId, scope: 'whole-task', previewId: preview.previewId })).toMatchObject({ ok: false, error: { code: 'RECYCLE_BIN_CONFIRMATION_REQUIRED' } })
    expect(read('new.txt')).toBe('x')
  })

  it('reports a fully failed rollback separately from the previous successful one', async () => {
    write('a.txt', 'before')
    const service = create({
      trashItem: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) },
    })
    await begin(service)
    const first = await change(service, 'a.txt', 'after')
    const busy = await change(service, 'busy.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    const previous = await rollBack(service, { scope: 'single-file', fileChangeId: first })
    const failed = await rollBack(service)
    expect(failed).toMatchObject({
      outcome: 'all-failed',
      restoredFileChangeIds: [],
      failedFiles: [{ fileChangeId: busy, reasonCode: 'file-in-use', reasonMessage: '文件正被其他软件使用，请关闭后重试。', retryable: true }],
      record: { canUndoRollback: false, canRetryFailedFiles: true },
    })
    expect(failed.snapshot.rollbackHistory).toEqual([previous.record, failed.record])
    expect(await service.domain.undoRollback({ taskId, rollbackRecordId: failed.record.rollbackRecordId })).toMatchObject({ ok: false, error: { code: 'ROLLBACK_CANNOT_BE_UNDONE' } })
    expect([read('a.txt'), read('busy.txt')]).toEqual(['before', 'new'])
    unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: previous.record.rollbackRecordId }))
    expect([read('a.txt'), read('busy.txt')]).toEqual(['after', 'new'])
  })

  it('reports one busy file, finishes the rest, and lets that one be tried again', async () => {
    write('a.txt', 'before')
    let busy = true
    const service = create({
      trashItem: async (filePath) => {
        if (busy) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        await trashItem(filePath)
      },
    })
    await begin(service)
    await change(service, 'a.txt', 'after')
    const created = await change(service, '报表.xlsx', 'x')
    await service.recorder.finishTask(taskId, 'completed')
    const first = await rollBack(service)
    expect(first).toMatchObject({ outcome: 'partial-succeeded', failedFiles: [{ fileChangeId: created, reasonCode: 'file-in-use', reasonMessage: '文件正被其他软件使用，请关闭后重试。', retryable: true }] })
    expect([read('a.txt'), read('报表.xlsx')]).toEqual(['before', 'x'])
    busy = false
    const second = await rollBack(service, { scope: 'retry-failed', rollbackRecordId: first.record.rollbackRecordId })
    expect(second.restoredFileChangeIds).toEqual([created])
    expect(second.snapshot.rollbackHistory[0]).toMatchObject({ failedFiles: [], canRetryFailedFiles: false })
    unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: second.record.rollbackRecordId }))
    expect(read('报表.xlsx')).toBe('x')
  })

  it('can still restore everything when a moved and edited file was only half rolled back', async () => {
    write('a.txt', 'before')
    let busy = true
    const service = create({
      trashItem: async (filePath) => {
        if (busy) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        await trashItem(filePath)
      },
    })
    await begin(service)
    await change(service, 'a.txt', 'edited')
    await change(service, 'a.txt', '', { kind: 'move', destination: 'b.txt' })
    await service.recorder.finishTask(taskId, 'completed')
    const first = await rollBack(service)
    expect([read('a.txt'), read('b.txt')]).toEqual(['before', 'edited'])
    expect(first.snapshot.files[0]).toMatchObject({ canRollback: true, modifiedByCustomerAfterTask: false })
    busy = false
    const second = await rollBack(service, { scope: 'retry-failed', rollbackRecordId: first.record.rollbackRecordId })
    expect([read('a.txt'), read('b.txt')]).toEqual(['before', null])
    unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: second.record.rollbackRecordId }))
    expect([read('a.txt'), read('b.txt')]).toEqual([null, 'edited'])
  })

  it('warns that later work on the same file goes too, and can bring both back', async () => {
    write('a.txt', 'one')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'two')
    await service.recorder.finishTask(taskId, 'completed')
    await begin(service, 'team-2')
    await change(service, 'a.txt', 'three', { taskId: 'team-2', providerId: 'codex', providerName: 'Codex' })
    await service.recorder.finishTask('team-2', 'completed')
    expect(await fileOf(service, 'a.txt')).toMatchObject({ modifiedByCustomerAfterTask: false, subsequentAiEdits: [{ laterTaskId: 'team-2', providerId: 'codex' }] })
    const preview = unwrap(await service.domain.previewRollback({ taskId, scope: 'whole-task' }))
    expect(await service.domain.executeRollback({ taskId, scope: 'whole-task', previewId: preview.previewId })).toMatchObject({ ok: false, error: { code: 'CASCADE_CONFIRMATION_REQUIRED' } })
    const result = await rollBack(service)
    expect(read('a.txt')).toBe('one')
    expect(await fileOf(service, 'a.txt', 'team-2')).toMatchObject({ canRollback: false, modifiedByCustomerAfterTask: false })
    unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: result.record.rollbackRecordId }))
    expect(read('a.txt')).toBe('three')
    expect(await fileOf(service, 'a.txt', 'team-2')).toMatchObject({ canRollback: true })
  })

  it('requires both confirmations when the customer and another task edited the same file', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    const fileChangeId = await change(service, 'a.txt', 'first task')
    await service.recorder.finishTask(taskId, 'completed')
    await begin(service, 'team-2')
    await change(service, 'a.txt', 'later task', { taskId: 'team-2' })
    await service.recorder.finishTask('team-2', 'completed')
    write('a.txt', 'customer')
    const preview = unwrap(await service.domain.previewRollback({ taskId, scope: 'whole-task' }))
    expect(preview.customerModifiedFiles).toMatchObject([{ fileChangeId }])
    expect(preview.cascadedLaterAiFiles).toMatchObject([{ fileChangeId, subsequentAiEdits: [{ laterTaskId: 'team-2' }] }])
    expect(preview.warnings).toHaveLength(2)
    const input = { taskId, scope: 'whole-task' as const, previewId: preview.previewId }
    expect(await service.domain.executeRollback({ ...input, confirmCascadeLaterAiEdits: true })).toMatchObject({ ok: false, error: { code: 'CUSTOMER_FILE_CHOICE_REQUIRED' } })
    expect(await service.domain.executeRollback({ ...input, customerFileChoices: [{ fileChangeId, decision: 'overwrite' }] })).toMatchObject({ ok: false, error: { code: 'CASCADE_CONFIRMATION_REQUIRED' } })
    expect(read('a.txt')).toBe('customer')
  })

  it('rejects the entire old rollback when the resumed task rewrites one file, even after reopening', async () => {
    write('a.txt', 'original A')
    write('b.txt', 'original B')
    const service = create({ now: () => new Date(clock) })
    await begin(service)
    const first = await change(service, 'a.txt', 'old A')
    await change(service, 'b.txt', 'old B')
    await service.recorder.finishTask(taskId, 'interrupted')
    const { record } = await rollBack(service)
    expect(record.canUndoRollback).toBe(true)
    clock -= 86_400_000
    expect(await service.recorder.resumeTask(taskId)).toBe(true)
    const replacement = await change(service, 'a.txt', 'new A')
    expect(replacement).not.toBe(first)
    await service.recorder.finishTask(taskId, 'completed')
    const snapshot = unwrap(await service.domain.getTaskSnapshot({ taskId }))
    const reopened = create()
    const reloaded = unwrap(await reopened.domain.getTaskSnapshot({ taskId }))
    const result = await reopened.domain.undoRollback({
      taskId, rollbackRecordId: record.rollbackRecordId, customerFileChoices: [{ fileChangeId: first, decision: 'skip' }],
    })
    expect([read('a.txt'), read('b.txt')]).toEqual(['new A', 'original B'])
    expect(result).toMatchObject({ ok: false, error: { code: 'ROLLBACK_CANNOT_BE_UNDONE' } })
    for (const current of [snapshot, reloaded]) {
      expect(current.rollbackHistory).toMatchObject([{ rollbackRecordId: record.rollbackRecordId, canUndoRollback: false, undone: false }])
      const oldFiles = current.files.filter(({ rollbackStatus }) => rollbackStatus === 'rolled-back')
      expect(oldFiles.map(({ modifiedByCustomerAfterRollback }) => modifiedByCustomerAfterRollback)).toEqual([false, false])
      for (const file of oldFiles) expect(file.cannotRollbackReason).toBe(current.rollbackHistory[0].undoUnavailableReason)
    }
    const fresh = await rollBack(reopened, { scope: 'single-file', fileChangeId: replacement })
    expect(fresh.snapshot.rollbackHistory.map(({ canUndoRollback }) => canUndoRollback)).toEqual([false, true])
    unwrap(await reopened.domain.undoRollback({ taskId, rollbackRecordId: fresh.record.rollbackRecordId }))
    expect([read('a.txt'), read('b.txt')]).toEqual(['new A', 'original B'])
  })

  it.each(['restore', 'keep'])('blocks retrying an old batch after a rewrite of its settled file (%s)', async (decision) => {
    write('a.txt', 'original A')
    write('b.txt', 'original B')
    const service = create({ trashItem: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) } })
    await begin(service)
    const first = await change(service, 'a.txt', 'old A')
    const second = await change(service, 'b.txt', null)
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    if (decision === 'keep') write('a.txt', 'customer')
    const partial = unwrap(await service.domain.undoRollback({
      ...undo, customerFileChoices: decision === 'keep' ? [{ fileChangeId: first, decision: 'skip' }] : [],
    }))
    expect(partial).toMatchObject({ outcome: 'partial-succeeded', undoneRecord: { canUndoRollback: true, canRetryUndoFailedFiles: true } })
    expect([read('a.txt'), read('b.txt')]).toEqual([decision === 'keep' ? 'customer' : 'old A', 'original B'])
    const history = path.join(base, 'data/task-rollback/xm-7', taskId, 'task.json')
    const loadOlderRecord = async () => {
      const saved = JSON.parse(fs.readFileSync(history, 'utf8'))
      delete saved.rollbacks[0].rewritten
      fs.writeFileSync(history, JSON.stringify(saved))
      return unwrap(await create().domain.getTaskSnapshot({ taskId })).rollbackHistory[0]
    }
    expect(await loadOlderRecord()).toMatchObject({ canUndoRollback: true, canRetryUndoFailedFiles: true })
    clock -= 86_400_000
    await service.recorder.resumeTask(taskId)
    await change(service, 'a.txt', 'new A')
    await service.recorder.finishTask(taskId, 'completed')
    const reopened = create()
    const snapshot = unwrap(await reopened.domain.getTaskSnapshot({ taskId }))
    expect(snapshot.rollbackHistory).toMatchObject([{ canUndoRollback: false, canRetryUndoFailedFiles: false, undone: false }])
    expect(await reopened.domain.undoRollback({ ...undo, retryFileChangeIds: [second] })).toMatchObject({ ok: false, error: { code: 'ROLLBACK_CANNOT_BE_UNDONE' } })
    expect(await loadOlderRecord()).toMatchObject({ canUndoRollback: false, canRetryUndoFailedFiles: false })
    expect([read('a.txt'), read('b.txt')]).toEqual(['new A', 'original B'])
  })

  it('keeps a rollback available after an unused write and a write of the same name elsewhere', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'after')
    await service.recorder.finishTask(taskId, 'interrupted')
    const { record } = await rollBack(service)
    await service.recorder.resumeTask(taskId)
    const prepared = await service.recorder.prepareWrite({ taskId, path: 'a.txt', kind: 'write', providerId: 'claude', providerName: 'Claude Code' })
    if (!prepared.ok) throw new Error(prepared.reason)
    expect(await service.recorder.settleWrite(taskId, prepared.changeId)).toBe(false)
    await change(service, 'other/a.txt', 'other')
    await service.recorder.finishTask(taskId, 'completed')
    unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId }))
    expect([read('a.txt'), read('other/a.txt')]).toEqual(['after', 'other'])
  })

  it('asks before undoing over a file the customer edited after the rollback, and never destroys it', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    const changeId = await change(service, 'a.txt', 'after')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    write('a.txt', 'customer again')
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    expect(unwrap(await service.domain.undoRollback(undo))).toMatchObject({ executed: false, requiresCustomerChoice: true })
    expect(read('a.txt')).toBe('customer again')
    unwrap(await service.domain.undoRollback({ ...undo, customerFileChoices: [{ fileChangeId: changeId, decision: 'overwrite' }] }))
    expect(read('a.txt')).toBe('after')
    expect(fs.readdirSync(bin).map((name) => fs.readFileSync(path.join(bin, name), 'utf8'))).toEqual(['customer again'])
  })

  it('refuses while the task is still running', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'after')
    expect(await service.domain.previewRollback({ taskId, scope: 'whole-task' })).toMatchObject({ ok: false, error: { code: 'TASK_STILL_RUNNING' } })
    expect(await fileOf(service, 'a.txt')).toMatchObject({ canRollback: false, cannotRollbackCode: 'task-still-running' })
  })

  it('does not follow a folder that was replaced by a link after the task', async () => {
    write('sub/a.txt', 'before')
    const service = create()
    await begin(service)
    await change(service, 'sub/a.txt', 'after')
    await service.recorder.finishTask(taskId, 'completed')
    const outside = path.join(base, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'a.txt'), 'untouched')
    fs.rmSync(at('sub'), { recursive: true })
    fs.symlinkSync(outside, at('sub'), process.platform === 'win32' ? 'junction' : 'dir')
    const changeId = (await filesOf(service))[0].fileChangeId
    const result = await rollBack(service, { customerFileChoices: [{ fileChangeId: changeId, decision: 'overwrite' }] })
    expect(result.outcome).toBe('all-failed')
    expect(fs.readFileSync(path.join(outside, 'a.txt'), 'utf8')).toBe('untouched')
  })
})

describe('command scans and safe restoration', () => {
  function historyPath(id = taskId): string {
    return path.join(base, 'data/task-rollback/xm-7', id, 'task.json')
  }

  it('ignores dependency and repository trees but checks similarly named source folders', async () => {
    for (let i = 0; i < 8; i += 1) {
      write(`.git/objects/${i}`, 'old')
      write(`app/node_modules/lib/${i}`, 'old')
    }
    write('app/node_modules-src/index.ts', 'x')
    const service = create({ scanLimits: { maxEntries: 6, maxDurationMs: 30_000 } })
    await begin(service)
    const run = await service.recorder.beginCommand(taskId)
    write('.git/HEAD', 'ref')
    write('app/node_modules/lib/index.ts', 'package')
    write('app/node_modules-src/index.ts', 'changed')
    expect(await service.recorder.finishCommand(run)).toMatchObject({
      complete: true, changed: [{ relative: 'app/node_modules-src/index.ts', operation: 'modified' }],
    })
  })

  it.each([taskId, 'sibling'])('retires prior restores after an incomplete scan by %s, even on restart', async (writer) => {
    write('a.txt', 'old')
    const service = create({ scanLimits: { maxEntries: 1, maxDurationMs: 30_000 } })
    await begin(service)
    await change(service, 'a.txt', 'first')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    if (writer === taskId) await service.recorder.resumeTask(taskId)
    else await begin(service, writer)
    const run = await service.recorder.beginCommand(writer)
    write('out.txt', 'x')
    write('a.txt', 'command')
    expect(await service.recorder.finishCommand(run)).toMatchObject({ complete: false })
    await service.recorder.finishTask(writer, 'completed')
    for (const current of [service, create()]) {
      expect(unwrap(await current.domain.getTaskSnapshot({ taskId })).rollbackHistory[0].canUndoRollback).toBe(false)
      expect(await current.domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId })).toMatchObject({
        ok: false, error: { code: 'ROLLBACK_CANNOT_BE_UNDONE' },
      })
    }
    expect(read('a.txt')).toBe('command')
  })

  it('asks again when an already confirmed restore would replace a different edit', async () => {
    write('a.txt', 'old')
    const service = create()
    await begin(service)
    const fileChangeId = await change(service, 'a.txt', 'result')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    write('a.txt', 'edit A')
    fs.utimesSync(at('a.txt'), 1_700_000_000, 1_700_000_000)
    expect(unwrap(await service.domain.undoRollback(undo))).toMatchObject({ executed: false })
    write('a.txt', 'edit B')
    fs.utimesSync(at('a.txt'), 1_700_000_000, 1_700_000_000)
    const confirm = { ...undo, customerFileChoices: [{ fileChangeId, decision: 'overwrite' as const }] }
    expect(unwrap(await service.domain.undoRollback(confirm))).toMatchObject({ executed: false, requiresCustomerChoice: true })
    expect(read('a.txt')).toBe('edit B')
    expect(fs.readdirSync(bin)).toEqual([])
    expect(unwrap(await service.domain.undoRollback(confirm))).toMatchObject({ executed: true, outcome: 'all-succeeded' })
    expect(read('a.txt')).toBe('result')
  })

  it('does not recycle a later edit made while another file is being restored', async () => {
    write('a.txt', 'old A')
    write('b.txt', 'old B')
    const service = create({ trashItem: async (file) => {
      await trashItem(file)
      if (file === at('a.txt')) write('b.txt', 'later B')
    } })
    await begin(service)
    await change(service, 'a.txt', null)
    await change(service, 'b.txt', 'new B')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const result = unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId }))
    expect(read('b.txt')).toBe('later B')
    expect(result).toMatchObject({ executed: true, outcome: 'partial-succeeded', failedFiles: [{ relativeLocation: 'b.txt' }] })
  })

  it('restores an independent document even when a large output only went to the recycle bin', async () => {
    const limits = { maxSingleFileBytes: 8, maxTotalBackupBytes: 100, retentionDays: 30 }
    write('note.txt', 'old')
    const service = create({ limits })
    await begin(service)
    const document = await change(service, 'note.txt', 'draft')
    const video = await change(service, 'video.mp4', 'stub')
    const run = await service.recorder.beginCommand(taskId)
    write('video.mp4', '123456789')
    await service.recorder.finishCommand(run)
    await service.recorder.finishTask(taskId, 'completed')
    write('note.txt', 'my edit')
    const result = await rollBack(service, { customerFileChoices: [document, video].map((fileChangeId) => ({ fileChangeId, decision: 'overwrite' })) })
    expect([read('note.txt'), read('video.mp4')]).toEqual(['old', null])
    expect(result.record.canUndoRollback).toBe(true)
    expect(result.customerNotice).toContain('回收站')
    expect(result.snapshot.files.find((file) => file.fileChangeId === video)?.cannotRollbackReason).toContain('回收站')

    const undo = { taskId, rollbackRecordId: result.record.rollbackRecordId }
    const restored = unwrap(await create({ limits }).domain.undoRollback(undo))
    expect(restored).toMatchObject({
      executed: true, outcome: 'partial-succeeded', restoredToPreRollbackFileChangeIds: [document],
      failedFiles: [{ fileChangeId: video, retryable: false, reasonMessage: expect.stringContaining('回收站') }],
      undoneRecord: { undone: false, canUndoRollback: false, undoOutcome: 'partial-succeeded' },
    })
    expect([read('note.txt'), read('video.mp4')]).toEqual(['my edit', null])
    expect(fs.readFileSync(path.join(bin, '0-video.mp4'), 'utf8')).toBe('123456789')
    expect(await create({ limits }).domain.undoRollback(undo)).toMatchObject({ ok: false, error: { code: 'ROLLBACK_CANNOT_BE_UNDONE' } })
  })

  it('keeps a move with its oversized replacement while restoring an unrelated file', async () => {
    const limits = { maxSingleFileBytes: 8, maxTotalBackupBytes: 100, retentionDays: 30 }
    const service = create({ limits })
    write('a.txt', 'original')
    await begin(service)
    await change(service, 'a.txt', '', { kind: 'move', destination: 'b.txt' })
    await change(service, 'a.txt', '123456789')
    const independent = await change(service, 'c.txt', 'c')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const restored = unwrap(await create({ limits }).domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId }))
    expect(restored).toMatchObject({ outcome: 'partial-succeeded', restoredToPreRollbackFileChangeIds: [independent], undoneRecord: { canUndoRollback: false } })
    expect([read('a.txt'), read('b.txt'), read('c.txt')]).toEqual(['original', null, 'c'])
  })

  it('disables restore and leaves customer edits alone when the saved copy is gone', async () => {
    write('a.txt', 'old')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    write('a.txt', 'edit')
    const saved = JSON.parse(fs.readFileSync(historyPath(), 'utf8')).rollbacks[0].files[0].steps[0].savedCopy
    fs.unlinkSync(path.join(path.dirname(historyPath()), 'files', saved.copyId))
    const snapshot = unwrap(await service.domain.getTaskSnapshot({ taskId }))
    expect(snapshot.rollbackHistory[0]).toMatchObject({ canUndoRollback: false, undoUnavailableReason: expect.stringContaining('副本') })
    expect(await service.domain.undoRollback(undo)).toMatchObject({ ok: false, error: { code: 'ROLLBACK_CANNOT_BE_UNDONE' } })
    expect(read('a.txt')).toBe('edit')
    expect(fs.readdirSync(bin)).toEqual([])
  })

  it.each([false, true])('unwinds a move before reusing its old name and restores both contents (edited %s)', async (edit) => {
    write('a.txt', 'original')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', '', { kind: 'move', destination: 'b.txt' })
    if (edit) await change(service, 'b.txt', 'edited')
    const created = await change(service, 'a.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    const result = await rollBack(service)
    expect(result.outcome).toBe('all-succeeded')
    expect([read('a.txt'), read('b.txt')]).toEqual(['original', null])
    expect(await service.domain.previewRollback({ taskId, scope: 'single-file', fileChangeId: created })).toMatchObject({ ok: false })
    const restored = unwrap(await create().domain.undoRollback({ taskId, rollbackRecordId: result.record.rollbackRecordId }))
    expect(restored).toMatchObject({ executed: true, outcome: 'all-succeeded' })
    expect([read('a.txt'), read('b.txt')]).toEqual(['new', edit ? 'edited' : 'original'])
  })

  it('does not reclaim an occupied path if recycling its replacement fails', async () => {
    write('a.txt', 'original')
    const service = create({ trashItem: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) } })
    await begin(service)
    await change(service, 'a.txt', '', { kind: 'move', destination: 'b.txt' })
    await change(service, 'b.txt', 'edited')
    const created = await change(service, 'a.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    const result = await rollBack(service)
    expect([read('a.txt'), read('b.txt')]).toEqual(['new', 'edited'])
    expect(result.outcome).toBe('all-failed')
    const reopened = create()
    const retried = await rollBack(reopened, { scope: 'retry-failed', rollbackRecordId: result.record.rollbackRecordId })
    expect(retried.outcome).toBe('all-succeeded')
    expect([read('a.txt'), read('b.txt')]).toEqual(['original', null])
    expect(await reopened.domain.previewRollback({ taskId, scope: 'single-file', fileChangeId: created })).toMatchObject({ ok: false })
  })

  it.each(['skip', 'occupied'])('never overwrites the original when undoing a move is blocked (%s)', async (reason) => {
    write('a.txt', 'original')
    const service = create()
    await begin(service)
    const moved = await change(service, 'a.txt', '', { kind: 'move', destination: 'b.txt' })
    await change(service, 'a.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    write('b.txt', 'customer')
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    expect(unwrap(await service.domain.undoRollback(undo))).toMatchObject({ executed: false })
    const result = unwrap(await service.domain.undoRollback({
      ...undo, customerFileChoices: [{ fileChangeId: moved, decision: reason === 'skip' ? 'skip' : 'overwrite' }],
    }))
    expect([read('a.txt'), read('b.txt')]).toEqual(['original', 'customer'])
    expect(result).toMatchObject({ executed: true, failedFiles: expect.arrayContaining([expect.objectContaining({ relativeLocation: 'a.txt' })]) })
    expect(fs.readdirSync(bin)).toHaveLength(1)
  })

  it.each(['a.txt', 'b.txt', 'both'])('counts customer edits at %s once and never reports the blocked replacement as restored', async (name) => {
    write('a.txt', 'original')
    const service = create()
    await begin(service)
    const moved = await change(service, 'a.txt', '', { kind: 'move', destination: 'b.txt' })
    const created = await change(service, 'a.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    if (name !== 'b.txt') write('a.txt', 'customer A')
    if (name !== 'a.txt') write('b.txt', 'customer B')
    const ask = unwrap(await service.domain.undoRollback(undo))
    expect(ask.executed).toBe(false)
    expect(ask.customerModifiedFiles.map((file) => file.fileChangeId)).toEqual([moved])
    const kept = unwrap(await service.domain.undoRollback({ ...undo, customerFileChoices: [{ fileChangeId: moved, decision: 'skip' }] }))
    const failure = { fileChangeId: created, relativeLocation: 'a.txt', retryable: false }
    expect(kept).toMatchObject({ executed: true, keptFileCount: name === 'both' ? 2 : 1, skippedFileChangeIds: [moved], failedFiles: [failure] })
    for (const current of [service, create()]) {
      const again = unwrap(await current.domain.undoRollback(undo))
      expect(again).toMatchObject({
        executed: true, outcome: 'all-failed', keptFileCount: 0, customerModifiedFiles: [], failedFiles: [failure],
        undoneRecord: { undone: false, undoOutcome: 'partial-succeeded', undoFailedFiles: [failure] },
      })
      expect([read('a.txt'), read('b.txt')]).toEqual([name === 'b.txt' ? 'original' : 'customer A', name === 'a.txt' ? null : 'customer B'])
      expect(fs.readdirSync(bin)).toHaveLength(1)
    }
  })

  it('keeps an unrelated sibling folder restorable when a command scan runs out of entries', async () => {
    write('a.txt', 'original')
    const service = create({ scanLimits: { maxEntries: 1, maxDurationMs: 30_000 } })
    await begin(service)
    await change(service, 'a.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const other = folder + '-copy'
    fs.mkdirSync(other)
    await service.recorder.beginTask({ taskId: 'other', projectId: 'p', conversationId: 'c', title: 'other', folder: other, providerId: 'codex', providerName: 'Codex' })
    const command = await service.recorder.beginCommand('other')
    fs.writeFileSync(path.join(other, 'a.txt'), 'one')
    fs.writeFileSync(path.join(other, 'b.txt'), 'two')
    expect(await service.recorder.finishCommand(command)).toMatchObject({ complete: false })
    expect(unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId }))).toMatchObject({ outcome: 'all-succeeded' })
    expect(read('a.txt')).toBe('new')
  })

  it('does not put a customer edit in the bin when the saved copy has changed at the same size', async () => {
    write('a.txt', 'old')
    const service = create()
    await begin(service)
    const fileChangeId = await change(service, 'a.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    write('a.txt', 'edit')
    expect(unwrap(await service.domain.undoRollback(undo))).toMatchObject({ executed: false })
    const saved = JSON.parse(fs.readFileSync(historyPath(), 'utf8')).rollbacks[0].files[0].steps[0].savedCopy
    fs.writeFileSync(path.join(path.dirname(historyPath()), 'files', saved.copyId), 'bad')
    expect(unwrap(await service.domain.undoRollback({ ...undo, customerFileChoices: [{ fileChangeId, decision: 'overwrite' }] }))).toMatchObject({ outcome: 'all-failed' })
    expect(read('a.txt')).toBe('edit')
    expect(fs.readdirSync(bin)).toEqual([])
  })

  it('repairs cascaded flags on reopening after a file was replaced but completion was not recorded', async () => {
    write('a.txt', 'one')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'two')
    await service.recorder.finishTask(taskId, 'completed')
    await begin(service, 'next')
    await change(service, 'a.txt', 'three', { taskId: 'next' })
    await service.recorder.finishTask('next', 'completed')
    const laterBefore = fs.readFileSync(historyPath('next'))
    const { record } = await rollBack(service)
    const applied = JSON.parse(fs.readFileSync(historyPath(), 'utf8'))
    applied.rollbacks[0].files[0].state = 'pending'
    applied.changes[0].status = 'active'
    fs.writeFileSync(historyPath(), JSON.stringify(applied))
    fs.writeFileSync(historyPath('next'), laterBefore)
    const reopened = create()
    expect(await fileOf(reopened, 'a.txt', 'next')).toMatchObject({ canRollback: false })
    expect(read('a.txt')).toBe('one')
    expect(unwrap(await reopened.domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId }))).toMatchObject({ executed: true })
    expect(read('a.txt')).toBe('three')
    expect(await fileOf(reopened, 'a.txt', 'next')).toMatchObject({ canRollback: true })
  })

  it('persists an in-flight restore before changing files and reconciles it without another delete', async () => {
    write('a.txt', 'one')
    let checkpoint = ''
    const service = create({ trashItem: async (file) => {
      checkpoint = fs.readFileSync(historyPath(), 'utf8')
      await trashItem(file)
    } })
    await begin(service)
    await change(service, 'a.txt', null)
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    unwrap(await service.domain.undoRollback(undo))
    expect(read('a.txt')).toBeNull()
    fs.writeFileSync(historyPath(), checkpoint)
    const reopened = create()
    expect(unwrap(await reopened.domain.getTaskSnapshot({ taskId })).rollbackHistory[0]).toMatchObject({ undone: true, canUndoRollback: false })
    expect(await reopened.domain.undoRollback(undo)).toMatchObject({ ok: false, error: { code: 'ROLLBACK_ALREADY_UNDONE' } })
    expect(fs.readdirSync(bin)).toHaveLength(1)
  })

  it('reports a partial restore after a restart between two files and only finishes the remaining one', async () => {
    write('first.txt', 'first')
    write('second.txt', 'second')
    let checkpoint = ''
    const service = create({ trashItem: async (file) => {
      if (!checkpoint) checkpoint = fs.readFileSync(historyPath(), 'utf8')
      await trashItem(file)
    } })
    await begin(service)
    await change(service, 'first.txt', null)
    const second = await change(service, 'second.txt', null)
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    unwrap(await service.domain.undoRollback(undo))
    fs.renameSync(path.join(bin, '1-second.txt'), at('second.txt'))
    fs.writeFileSync(historyPath(), checkpoint)
    const reopened = create()
    const snapshot = unwrap(await reopened.domain.getTaskSnapshot({ taskId }))
    expect(snapshot.rollbackHistory[0]).toMatchObject({ undone: false, canUndoRollback: true, undoOutcome: 'partial-succeeded' })
    expect(unwrap(await reopened.domain.undoRollback(undo))).toMatchObject({
      restoredToPreRollbackFileChangeIds: [second], undoneRecord: { undone: true, undoOutcome: 'all-succeeded' },
    })
    expect(fs.readdirSync(bin).sort()).toEqual(['0-first.txt', '1-second.txt'])
  })

  it('does not offer to overwrite a file that has grown beyond the backup limit', async () => {
    const service = create({ limits: { maxSingleFileBytes: 4, maxTotalBackupBytes: 20, retentionDays: 30 } })
    write('a.txt', 'old')
    await begin(service)
    await change(service, 'a.txt', 'oversized')
    await service.recorder.finishTask(taskId, 'completed')
    expect(await fileOf(service, 'a.txt')).toMatchObject({ canRollback: false, cannotRollbackCode: 'oversized-without-backup' })
    expect(await service.domain.previewRollback({ taskId, scope: 'whole-task' })).toMatchObject({ ok: false })
    expect(read('a.txt')).toBe('oversized')
  })
})

describe('commands', () => {
  describe('tool writes during a command', () => {
    const input = { taskId, path: 'a.txt', kind: 'write' as const, providerId: 'claude', providerName: 'Claude Code' }

    it.runIf(process.platform === 'win32')('keeps a single original when the tool uses another case for the same file', async () => {
      write('a.txt', 'original')
      const service = create()
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      write('a.txt', 'command output')
      const asked = await service.recorder.prepareWrite({ ...input, path: 'A.txt' })
      if (asked.ok || !asked.currentVersion) throw new Error('missing confirmation')
      await change(service, 'A.txt', 'tool output', { customerAcceptedEdit: asked.currentVersion })
      await service.recorder.finishCommand(run)
      await service.recorder.finishTask(taskId, 'completed')
      const { record } = await rollBack(create())
      expect(record.affectedFileChangeIds).toHaveLength(1)
      expect(read('a.txt')).toBe('original')
    })

    it.runIf(process.platform === 'win32')('does not promise a new file when an old name now resolves to it', async () => {
      write('a.txt', 'original')
      const service = create()
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      fs.renameSync(at('a.txt'), at('A.txt'))
      write('A.txt', 'renamed')
      expect(await service.recorder.prepareWrite({ ...input, path: 'A.txt' })).toMatchObject({ ok: false, reason: 'unsafe-path' })
      await service.recorder.finishCommand(run)
      await service.recorder.finishTask(taskId, 'completed')
      expect((await filesOf(create())).some((file) => file.canRollback)).toBe(false)
      expect(read('A.txt')).toBe('renamed')
    })

    it.each(['write', 'delete', 'create'] as const)('keeps distinct on-disk originals through a tool %s and two restarts', async (kind) => {
      const first = 'café.txt'
      const second = first.normalize('NFD')
      write(first, 'first original')
      // A volume that aliases both spellings has only one original to restore.
      const distinct = read(second) === null
      if (distinct && kind !== 'create') write(second, 'second original')
      const original = [read(first), read(second)]
      const service = create()
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      write(first, 'command result')
      if (distinct && kind !== 'create') write(second, 'second draft')
      const request = { ...input, path: second, kind: kind === 'delete' ? 'delete' as const : 'write' as const }
      const result = await service.recorder.prepareWrite(request)
      const granted = result.ok ? result : await service.recorder.prepareWrite({ ...request, customerAcceptedEdit: result.currentVersion })
      if (!granted.ok) throw new Error(granted.reason)
      if (kind === 'delete') fs.unlinkSync(at(second))
      else write(second, 'tool result')
      await service.recorder.settleWrite(taskId, granted.changeId)
      await service.recorder.finishCommand(run)
      await service.recorder.finishTask(taskId, 'completed')
      const final = [read(first), read(second)]

      const reopened = create()
      const preview = unwrap(await reopened.domain.previewRollback({ taskId, scope: 'whole-task' }))
      const { record } = await rollBack(reopened, {
        customerFileChoices: preview.customerModifiedFiles.map(({ fileChangeId }) => ({ fileChangeId, decision: 'overwrite' })),
      })
      expect([read(first), read(second)]).toEqual(original)
      expect(record.affectedFileChangeIds).toHaveLength(distinct ? 2 : 1)
      const restored = unwrap(await create().domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId }))
      expect(restored.undoneRecord.undoOutcome).toBe('all-succeeded')
      expect([read(first), read(second)]).toEqual(final)
    })

    it.runIf(process.platform === 'win32')('stops rollback if the recorded name resolves to a different disk name after reopening', async () => {
      write('a.txt', 'before')
      const service = create()
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      await change(service, 'a.txt', 'final')
      await service.recorder.finishCommand(run)
      await service.recorder.finishTask(taskId, 'completed')
      fs.renameSync(at('a.txt'), at('A.txt'))
      const reopened = create()
      expect((await fileOf(reopened, 'a.txt')).canRollback).toBe(false)
      expect(await reopened.domain.previewRollback({ taskId, scope: 'whole-task' })).toMatchObject({ ok: false })
      expect(read('A.txt')).toBe('final')
    })

    it.runIf(process.platform === 'win32')('does not attach another file to a later task with a similar path', async () => {
      const first = 'résumé/item.txt'
      const second = first.normalize('NFD')
      write(first, 'first')
      write(second, 'second')
      const service = create()
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      await change(service, first, 'first edit')
      await service.recorder.finishCommand(run)
      await service.recorder.finishTask(taskId, 'completed')
      await begin(service, 'team-2')
      await change(service, second, 'second edit', { taskId: 'team-2' })
      await service.recorder.finishTask('team-2', 'completed')
      const reopened = create()
      expect((await fileOf(reopened, first)).subsequentAiEdits).toEqual([])
      await rollBack(reopened)
      expect([read(first), read(second)]).toEqual(['first', 'second edit'])
      await rollBack(reopened, { taskId: 'team-2' })
      expect([read(first), read(second)]).toEqual(['first', 'second'])
    })

    it.runIf(process.platform === 'win32')('restores the other original independently of a customer choice for a similar name', async () => {
      let round = 0
      await fc.assert(fc.asyncProperty(fc.constantFrom('é', 'ü', 'ñ'), fc.string({ maxLength: 16 }), async (letter, contents) => {
        const id = 'similar-' + (round += 1)
        const first = id + '/' + letter + '.txt'
        const second = first.normalize('NFD')
        write(first, contents)
        write(second, contents)
        const service = create()
        await begin(service, id)
        const run = await service.recorder.beginCommand(id)
        await change(service, first, 'first:' + contents, { taskId: id })
        await change(service, second, 'second:' + contents, { taskId: id })
        await service.recorder.finishCommand(run)
        await service.recorder.finishTask(id, 'completed')
        const { record } = await rollBack(create(), { taskId: id })
        expect([read(first), read(second)]).toEqual([contents, contents])
        write(second, 'customer:' + contents)
        const reopened = create()
        const undo = { taskId: id, rollbackRecordId: record.rollbackRecordId }
        const asked = unwrap(await reopened.domain.undoRollback(undo))
        expect(asked.customerModifiedFiles).toMatchObject([{ relativeLocation: second }])
        const fileChangeId = asked.customerModifiedFiles[0].fileChangeId
        unwrap(await reopened.domain.undoRollback({ ...undo, customerFileChoices: [{ fileChangeId, decision: 'skip' }] }))
        expect([read(first), read(second)]).toEqual(['first:' + contents, 'customer:' + contents])
      }), { numRuns: 3 })
    })

    it.each(['modified', 'deleted', 'created'])('undoes both steps after the command %s the file and the tool wrote it', async (operation) => {
      if (operation !== 'created') write('a.txt', 'before')
      const service = create()
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      if (operation === 'deleted') fs.unlinkSync(at('a.txt'))
      else write('a.txt', 'intermediate')
      const request = await service.recorder.prepareWrite(input)
      const granted = request.ok ? request : await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: request.currentVersion })
      if (!granted.ok) throw new Error(granted.reason)
      write('a.txt', 'final')
      await service.recorder.settleWrite(taskId, granted.changeId)
      await service.recorder.finishCommand(run)
      await service.recorder.finishTask(taskId, 'completed')

      const reopened = create()
      expect(await filesOf(reopened)).toMatchObject([{ relativeLocation: 'a.txt', canRollback: true }])
      const { record } = await rollBack(reopened)
      expect(read('a.txt')).toBe(operation === 'created' ? null : 'before')
      expect(await create().domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId })).toMatchObject({ ok: true, data: { executed: true } })
      expect(read('a.txt')).toBe('final')
    })

    it.each(['write', 'delete'] as const)('protects the exact customer save before a %s even if the command finishes during confirmation', async (kind) => {
      write('a.txt', 'before')
      const service = create()
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      write('a.txt', 'save 1')
      const asked = await service.recorder.prepareWrite({ ...input, kind })
      expect(asked).toMatchObject({ ok: false, reason: 'edited-since', hasOriginalCopy: true, currentVersion: expect.any(String) })
      if (asked.ok) throw new Error('not asked')
      write('a.txt', 'save 2')
      await service.recorder.finishCommand(run)
      const again = await service.recorder.prepareWrite({ ...input, kind, customerAcceptedEdit: asked.currentVersion })
      expect(again).toMatchObject({ ok: false, reason: 'edited-since' })
      await service.recorder.finishTask(taskId, 'completed')
      const reopened = create()
      const fileChangeId = await expectProtectedEdit(reopened, 'a.txt')
      expect(read('a.txt')).toBe('save 2')
      const { record } = await rollBack(reopened, { customerFileChoices: [{ fileChangeId, decision: 'overwrite' }] })
      expect(read('a.txt')).toBe('before')
      unwrap(await reopened.domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId }))
      expect(read('a.txt')).toBe('save 2')
    })

    it('keeps the choice when the customer saves with the same size and time and the command finishes first', async () => {
      const time = new Date('2026-01-01T00:00:00Z')
      write('a.txt', 'before')
      fs.utimesSync(at('a.txt'), time, time)
      const service = create()
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      write('a.txt', 'edit 1')
      fs.utimesSync(at('a.txt'), time, time)
      const asked = await service.recorder.prepareWrite(input)
      if (asked.ok || !asked.currentVersion) throw new Error('not asked')
      write('a.txt', 'edit 2')
      fs.utimesSync(at('a.txt'), time, time)
      await service.recorder.finishCommand(run)
      expect(await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: asked.currentVersion })).toMatchObject({ ok: false, reason: 'edited-since' })
      await service.recorder.finishTask(taskId, 'completed')
      const fileChangeId = await expectProtectedEdit(service, 'a.txt')
      expect(read('a.txt')).toBe('edit 2')
      await rollBack(service, { customerFileChoices: [{ fileChangeId, decision: 'overwrite' }] })
      expect(read('a.txt')).toBe('before')
    })

    it('does not forget the known original if the command cannot scan the whole folder at the end', async () => {
      write('a.txt', 'before')
      const service = create({ scanLimits: { maxEntries: 1, maxDurationMs: 30_000 } })
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      write('a.txt', 'save 1')
      const asked = await service.recorder.prepareWrite(input)
      if (asked.ok || !asked.currentVersion) throw new Error('not asked')
      write('a.txt', 'save 2')
      write('out.txt', 'extra')
      expect(await service.recorder.finishCommand(run)).toMatchObject({ complete: false })
      expect(await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: asked.currentVersion })).toMatchObject({ ok: false, reason: 'edited-since' })
      await service.recorder.finishTask(taskId, 'completed')
      const fileChangeId = await expectProtectedEdit(service, 'a.txt')
      await rollBack(service, { customerFileChoices: [{ fileChangeId, decision: 'overwrite' }] })
      expect([read('a.txt'), read('out.txt')]).toEqual(['before', 'extra'])
    })

    it('keeps the tool baseline for files excluded from the command scan', async () => {
      write('nested/node_modules/a.txt', 'before')
      write('desktop/Thumbs.db', 'old')
      const service = create()
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      await change(service, 'nested/node_modules/a.txt', 'tool')
      await change(service, 'desktop/Thumbs.db', 'tool')
      await service.recorder.finishCommand(run)
      await service.recorder.finishTask(taskId, 'completed')
      await rollBack(service)
      expect([read('nested/node_modules/a.txt'), read('desktop/Thumbs.db')]).toEqual(['before', 'old'])
    })

    it('requires consent to start from the intermediate version if the command could not back up the original', async () => {
      write('a.txt', 'before')
      const service = create({ originalLimits: { maxFiles: 0, maxTotalBytes: 1_000, maxDurationMs: 60_000 } })
      await begin(service)
      const run = await service.recorder.beginCommand(taskId)
      write('a.txt', 'intermediate')
      const asked = await service.recorder.prepareWrite(input)
      expect(asked).toMatchObject({ ok: false, reason: 'original-unavailable', currentVersion: expect.any(String) })
      if (asked.ok) throw new Error('not asked')
      await change(service, 'a.txt', 'final', { customerAcceptedEdit: asked.currentVersion })
      await service.recorder.finishCommand(run)
      await service.recorder.finishTask(taskId, 'completed')
      await rollBack(service)
      expect(read('a.txt')).toBe('intermediate')
    })

    it('asks again after an approved tool did nothing and keeps the first original through overlapping commands', async () => {
      write('a.txt', 'before')
      const service = create()
      await begin(service)
      const first = await service.recorder.beginCommand(taskId)
      write('a.txt', 'customer')
      const second = await service.recorder.beginCommand(taskId)
      const asked = await service.recorder.prepareWrite(input)
      if (asked.ok || !asked.currentVersion) throw new Error('not asked')
      const granted = await service.recorder.prepareWrite({ ...input, customerAcceptedEdit: asked.currentVersion })
      if (!granted.ok) throw new Error(granted.reason)
      expect(await service.recorder.settleWrite(taskId, granted.changeId)).toBe(false)
      expect(await service.recorder.prepareWrite(input)).toMatchObject({ ok: false, reason: 'edited-since' })
      await change(service, 'a.txt', 'before', { customerAcceptedEdit: asked.currentVersion })
      expect(await filesOf(service)).toEqual([])
      await service.recorder.finishCommand(second)
      write('a.txt', 'last')
      await service.recorder.finishCommand(first)
      await service.recorder.finishTask(taskId, 'completed')
      await rollBack(service)
      expect(read('a.txt')).toBe('before')
    })
  })

  it('recognises a command rewrite in both current and older saved histories', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'after')
    await service.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(service)
    await service.recorder.resumeTask(taskId)
    const run = await service.recorder.beginCommand(taskId)
    write('a.txt', 'new command output')
    await service.recorder.finishCommand(run)
    await service.recorder.finishTask(taskId, 'completed')
    expect(unwrap(await service.domain.getTaskSnapshot({ taskId })).rollbackHistory[0].canUndoRollback).toBe(false)
    const file = path.join(base, 'data/task-rollback/xm-7', taskId, 'task.json')
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    delete saved.rollbacks[0].rewritten
    fs.writeFileSync(file, JSON.stringify(saved))
    const undo = { taskId, rollbackRecordId: record.rollbackRecordId }
    expect(await create().domain.undoRollback(undo)).toMatchObject({ ok: false, error: { code: 'ROLLBACK_CANNOT_BE_UNDONE' } })
    expect(read('a.txt')).toBe('new command output')
  })

  it('undoes and restores everything a command changed', async () => {
    write('a.txt', '甲')
    write('b.txt', '乙')
    write('旧/c.txt', '丙')
    const service = create()
    await begin(service)
    const run = await service.recorder.beginCommand(taskId, { providerId: 'codex', providerName: 'Codex' })
    write('a.txt', '甲改')
    fs.rmSync(at('旧'), { recursive: true })
    write('out/result.txt', 'made by a command')
    expect(await service.recorder.finishCommand(run)).toMatchObject({ complete: true, changed: [{ relative: 'a.txt', operation: 'modified' }, { relative: 'out/result.txt', operation: 'created' }, { relative: '旧/c.txt', operation: 'deleted' }] })
    await service.recorder.finishTask(taskId, 'completed')
    const snapshot = unwrap(await service.domain.getTaskSnapshot({ taskId }))
    expect(snapshot).toMatchObject({ canRollbackWholeTask: true, commandSummary: { ranCommands: true, commandCount: 1, untrackedDiffCount: 0, notice: null } })
    expect(snapshot.files).toHaveLength(3)
    for (const file of snapshot.files) {
      expect(file).toMatchObject({ canRollback: true, modifiedByCustomerAfterTask: false, changeSource: 'command-diff-scan', executedByProviderId: 'codex' })
    }
    const { record } = await rollBack(service)
    expect([read('a.txt'), read('b.txt'), read('旧/c.txt'), read('out/result.txt')]).toEqual(['甲', '乙', '丙', null])
    // 重开以后也还能恢复。
    expect(await create().domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId })).toMatchObject({ ok: true, data: { executed: true } })
    expect([read('a.txt'), read('b.txt'), read('旧/c.txt'), read('out/result.txt')]).toEqual(['甲改', '乙', null, 'made by a command'])
  })

  it('goes back to the version before the first of several commands', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    for (const content of ['first', 'second']) {
      const run = await service.recorder.beginCommand(taskId)
      write('a.txt', content)
      await service.recorder.finishCommand(run)
    }
    await service.recorder.finishTask(taskId, 'completed')
    expect(await filesOf(service)).toMatchObject([{ relativeLocation: 'a.txt', canRollback: true, modifiedByCustomerAfterTask: false }])
    await rollBack(service)
    expect(read('a.txt')).toBe('before')
  })

  it('asks before undoing a file the customer saved between two commands', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    const first = await service.recorder.beginCommand(taskId)
    write('a.txt', 'first command')
    await service.recorder.finishCommand(first)
    write('a.txt', 'saved by the customer')
    const second = await service.recorder.beginCommand(taskId)
    write('a.txt', 'second command')
    await service.recorder.finishCommand(second)
    await service.recorder.finishTask(taskId, 'completed')
    await expectProtectedEdit(service, 'a.txt')
  })

  it('keeps the version each overlapping command started from', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    const first = await service.recorder.beginCommand(taskId)
    write('a.txt', 'halfway')
    const second = await service.recorder.beginCommand(taskId)
    write('a.txt', 'finished')
    await service.recorder.finishCommand(first)
    await service.recorder.finishCommand(second)
    await service.recorder.finishTask(taskId, 'completed')
    await rollBack(service)
    expect(read('a.txt')).toBe('before')
  })

  it.each([
    ['rewrites', () => write('a.txt', 'halfway')],
    ['deletes', () => fs.rmSync(at('a.txt'))],
  ])('goes back to the customer\'s file when the earlier command %s it and the later one finishes first', async (_name, firstStep) => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    const first = await service.recorder.beginCommand(taskId)
    firstStep()
    const second = await service.recorder.beginCommand(taskId)
    write('a.txt', 'finished')
    await service.recorder.finishCommand(second)
    await service.recorder.finishCommand(first)
    await service.recorder.finishTask(taskId, 'completed')
    expect(await filesOf(service)).toMatchObject([{ relativeLocation: 'a.txt', operation: 'modified', canRollback: true, modifiedByCustomerAfterTask: false }])
    const { record } = await rollBack(service)
    expect(read('a.txt')).toBe('before')
    unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId }))
    expect(read('a.txt')).toBe('finished')
  })

  it('goes back to the customer\'s file when a later command repeats what an earlier one had undone', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    const first = await service.recorder.beginCommand(taskId)
    write('a.txt', 'changed')
    const second = await service.recorder.beginCommand(taskId)
    write('a.txt', 'before')
    await service.recorder.finishCommand(first)
    write('a.txt', 'changed')
    await service.recorder.finishCommand(second)
    await service.recorder.finishTask(taskId, 'completed')
    await rollBack(service)
    expect(read('a.txt')).toBe('before')
  })

  it('leaves a file the customer already had alone when overlapping commands removed it and put it back', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    const first = await service.recorder.beginCommand(taskId)
    fs.rmSync(at('a.txt'))
    const second = await service.recorder.beginCommand(taskId)
    write('a.txt', 'before')
    write('b.txt', 'made by a command')
    await service.recorder.finishCommand(first)
    await service.recorder.finishCommand(second)
    await service.recorder.finishTask(taskId, 'completed')
    expect(await filesOf(service)).toMatchObject([{ relativeLocation: 'b.txt', operation: 'created' }])
    await rollBack(service)
    expect([read('a.txt'), read('b.txt')]).toEqual(['before', null])
  })

  it('does not list a file one command created and an overlapping one removed', async () => {
    const service = create()
    await begin(service)
    const first = await service.recorder.beginCommand(taskId)
    write('cache.tmp', 'x')
    const second = await service.recorder.beginCommand(taskId)
    fs.rmSync(at('cache.tmp'))
    await service.recorder.finishCommand(second)
    await service.recorder.finishCommand(first)
    await service.recorder.finishTask(taskId, 'completed')
    expect(await filesOf(service)).toEqual([])
  })

  it('still has the original after an overlapping command put the file back for a while', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    const first = await service.recorder.beginCommand(taskId)
    for (const content of ['changed', 'before']) {
      const inner = await service.recorder.beginCommand(taskId)
      write('a.txt', content)
      await service.recorder.finishCommand(inner)
    }
    expect(await filesOf(service)).toEqual([])
    write('a.txt', 'finished')
    await service.recorder.finishCommand(first)
    await service.recorder.finishTask(taskId, 'completed')
    await rollBack(service)
    expect(read('a.txt')).toBe('before')
    expect(fs.readdirSync(path.join(base, 'data/task-rollback/xm-7', taskId, 'files'))).toHaveLength(2)
  })

  it('keeps nothing for a task that ended while the folder was being read', async () => {
    write('a.txt', 'x')
    const service = create()
    await begin(service)
    const ending = service.recorder.finishTask(taskId, 'completed')
    expect(await service.recorder.keepOriginals(taskId)).toMatchObject({ complete: false, kept: 0 })
    await ending
    expect(fs.existsSync(path.join(base, 'data/task-rollback/xm-7', taskId, 'files')) ? fs.readdirSync(path.join(base, 'data/task-rollback/xm-7', taskId, 'files')) : []).toEqual([])
  })

  it('does not list a file whose content a command left as it was', async () => {
    write('a.txt', 'same')
    const service = create()
    await begin(service)
    const run = await service.recorder.beginCommand(taskId)
    fs.utimesSync(at('a.txt'), new Date('2027-01-01T00:00:00Z'), new Date('2027-01-01T00:00:00Z'))
    expect(await service.recorder.finishCommand(run)).toEqual({ complete: true, changed: [], contested: [] })
    expect(await filesOf(service)).toEqual([])
  })

  it('says which files it could not keep and lists them as impossible to undo', async () => {
    write('a.txt', 'x')
    write('large.bin', 'larger than allowed')
    const service = create({ limits: { maxSingleFileBytes: 10, maxTotalBackupBytes: 1_000, retentionDays: 30 } })
    await begin(service)
    expect(await service.recorder.keepOriginals(taskId)).toEqual({ complete: true, kept: 1, missing: ['large.bin'] })
    const run = await service.recorder.beginCommand(taskId)
    write('a.txt', 'y')
    write('large.bin', 'changed all the same')
    await service.recorder.finishCommand(run)
    await service.recorder.finishTask(taskId, 'completed')
    expect(await fileOf(service, 'large.bin')).toMatchObject({ canRollback: false, cannotRollbackCode: 'ran-by-command', cannotRollbackReason: '命令改动前没能保存原文件，无法撤销。' })
    expect(await rollBack(service)).toMatchObject({ outcome: 'all-succeeded' })
    expect([read('a.txt'), read('large.bin')]).toEqual(['x', 'changed all the same'])
  })

  it('names the command as the reason when nothing it changed can be undone', async () => {
    write('a.txt', 'x')
    const service = create({ originalLimits: { maxFiles: 0, maxTotalBytes: 1_000, maxDurationMs: 60_000 } })
    await begin(service)
    const run = await service.recorder.beginCommand(taskId)
    write('a.txt', 'y')
    await service.recorder.finishCommand(run)
    await service.recorder.finishTask(taskId, 'completed')
    expect(unwrap(await service.domain.getTaskSnapshot({ taskId }))).toMatchObject({
      canRollbackWholeTask: false, wholeTaskCannotRollbackReason: '这几处由命令改动，无法撤销。',
      commandSummary: { untrackedDiffCount: 1, notice: '这几处由命令改动，无法撤销' },
    })
    expect(await service.domain.previewRollback({ taskId, scope: 'whole-task' })).toMatchObject({ ok: false, error: { customerMessage: '这几处由命令改动，无法撤销。' } })
  })

  it('reuses what it kept and throws the rest away when the task ends', async () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      write(name, name)
      fs.utimesSync(at(name), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
    }
    const service = create()
    const copies = path.join(base, 'data/task-rollback/xm-7', taskId, 'files')
    await begin(service)
    await service.recorder.keepOriginals(taskId)
    const run = await service.recorder.beginCommand(taskId)
    expect(fs.readdirSync(copies)).toHaveLength(3)
    write('b.txt', 'changed')
    await service.recorder.finishCommand(run)
    await service.recorder.finishTask(taskId, 'completed')
    expect(fs.readdirSync(copies)).toHaveLength(1)
    await rollBack(service)
    expect(read('b.txt')).toBe('b.txt')
  })

  it('never clears an earlier task to keep files a command might change', async () => {
    write('a.txt', 'first')
    const service = create({ limits: { maxSingleFileBytes: 100, maxTotalBackupBytes: 12, retentionDays: 30 } })
    await begin(service)
    await change(service, 'a.txt', '1234567890')
    await service.recorder.finishTask(taskId, 'completed')
    await begin(service, 'team-2')
    expect(await service.recorder.keepOriginals('team-2')).toEqual({ complete: true, kept: 0, missing: ['a.txt'] })
    expect(await fileOf(service, 'a.txt')).toMatchObject({ canRollback: true })
  })

  it('clears what an interrupted command left behind', async () => {
    write('a.txt', 'x')
    write('b.txt', 'x')
    const service = create()
    await begin(service)
    await change(service, 'b.txt', 'y')
    await service.recorder.beginCommand(taskId)
    const copies = path.join(base, 'data/task-rollback/xm-7', taskId, 'files')
    expect(fs.readdirSync(copies)).toHaveLength(3)
    const reopened = create()
    expect(await fileOf(reopened, 'b.txt')).toMatchObject({ canRollback: true })
    expect(fs.readdirSync(copies)).toHaveLength(1)
  })

  // 这两条跟文件末尾那组一样分开跑：Windows 检查机上每轮要半秒，挤在一条里平时就要 13 到 20 秒，机器一慢就到 30 秒，
  // 而且到了时限还在写盘，会把后面一条的文件夹也改乱。轮数没有少：25 轮和 40 轮。
  it.each([1, 2, 3, 4, 5])('brings the folder back whatever a command did to it, with random inputs (part %i of 5)', async () => {
    const names = ['a.txt', 'b.txt', '目录/c.txt', '目录/深/d.txt']
    const contents = fc.array(fc.option(fc.constantFrom('', '一', '二二', 'x'.repeat(40)), { nil: null }), { minLength: names.length, maxLength: names.length })
    let round = 0
    await fc.assert(fc.asyncProperty(contents, fc.array(contents, { minLength: 1, maxLength: 3 }), async (start, commands) => {
      const id = `random-${round += 1}`
      const apply = (state: ReadonlyArray<string | null>) => names.forEach((name, index) => {
        const next = state[index]
        if (next === null) fs.rmSync(at(name), { force: true })
        else if (read(name) !== next) write(name, next)
      })
      apply(start)
      const service = create()
      await begin(service, id)
      for (const state of commands) {
        const run = await service.recorder.beginCommand(id)
        apply(state)
        await service.recorder.finishCommand(run)
      }
      await service.recorder.finishTask(id, 'completed')
      const preview = await service.domain.previewRollback({ taskId: id, scope: 'whole-task' })
      const changed = names.some((_name, index) => start[index] !== commands.at(-1)?.[index])
      expect(preview.ok).toBe(changed)
      if (preview.ok) await rollBack(service, { taskId: id })
      expect(names.map(read)).toEqual(start)
    }), { numRuns: 5 })
  })

  it.each([1, 2, 3, 4, 5])('brings the folder back however two or more commands overlap, with random inputs (part %i of 5)', async () => {
    const names = ['a.txt', 'b.txt', '目录/c.txt']
    const contents = fc.array(fc.option(fc.constantFrom('', '一', '二二', 'x'.repeat(40)), { nil: null }), { minLength: names.length, maxLength: names.length })
    const step = fc.oneof(
      fc.record({ kind: fc.constant('start' as const) }),
      fc.record({ kind: fc.constant('change' as const), state: contents }),
      fc.record({ kind: fc.constant('finish' as const), which: fc.nat(3) }),
    )
    let round = 0
    await fc.assert(fc.asyncProperty(contents, fc.array(step, { minLength: 4, maxLength: 12 }), async (start, steps) => {
      const id = `overlap-${round += 1}`
      // 上一轮没撤成的记录留着，会让这一轮的文件算在它头上。
      fs.rmSync(path.join(base, 'data'), { recursive: true, force: true })
      const apply = (state: ReadonlyArray<string | null>) => names.forEach((name, index) => {
        const next = state[index]
        if (next === null) fs.rmSync(at(name), { force: true })
        else if (read(name) !== next) write(name, next)
      })
      apply(start)
      const service = create()
      await begin(service, id)
      const open = [await service.recorder.beginCommand(id)]
      for (const item of steps) {
        if (item.kind === 'start') open.push(await service.recorder.beginCommand(id))
        // 没有命令在跑的时候改的是客户自己，不在这条规矩里。
        else if (item.kind === 'change') { if (open.length > 0) apply(item.state) }
        else for (const run of open.splice(item.which % (open.length || 1), 1)) await service.recorder.finishCommand(run)
      }
      for (const run of open.reverse()) await service.recorder.finishCommand(run)
      await service.recorder.finishTask(id, 'completed')
      const changed = names.some((name, index) => start[index] !== read(name))
      const preview = await service.domain.previewRollback({ taskId: id, scope: 'whole-task' })
      expect(preview.ok).toBe(changed)
      if (preview.ok) await rollBack(service, { taskId: id })
      expect(names.map(read)).toEqual(start)
    }), { numRuns: 8 })
  })

  it('still undoes a backed-up file after a command, but only by explicit choice', async () => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'after')
    const run = await service.recorder.beginCommand(taskId)
    write('a.txt', 'formatted by a command')
    await service.recorder.finishCommand(run)
    await service.recorder.finishTask(taskId, 'completed')
    const fileChangeId = await expectProtectedEdit(service, 'a.txt')
    expect(read('a.txt')).toBe('formatted by a command')
    await rollBack(service, { customerFileChoices: [{ fileChangeId, decision: 'overwrite' }] })
    expect(read('a.txt')).toBe('before')
  })

  it('does not let a command absorb a customer save into the next automatic write', async () => {
    const service = create()
    await begin(service)
    await change(service, 'new.txt', 'AI')
    const run = await service.recorder.beginCommand(taskId)
    write('new.txt', 'customer')
    await service.recorder.finishCommand(run)
    expect(await service.recorder.prepareWrite({ taskId, path: 'new.txt', kind: 'write', providerId: 'claude', providerName: 'Claude' }))
      .toMatchObject({ ok: false, reason: 'edited-since' })
    await service.recorder.finishTask(taskId, 'completed')
    await expectProtectedEdit(create(), 'new.txt')
    expect(read('new.txt')).toBe('customer')
  })

  it('says it did not check when there are too many files, instead of guessing', async () => {
    for (let index = 0; index < 6; index += 1) write(`${index}.txt`, 'x')
    const service = create({ scanLimits: { maxEntries: 5, maxDurationMs: 60_000 } })
    await begin(service)
    const run = await service.recorder.beginCommand(taskId)
    write('new.txt', 'x')
    expect(await service.recorder.finishCommand(run)).toEqual({ complete: false, changed: [], contested: [] })
    expect(unwrap(await service.domain.getTaskSnapshot({ taskId })).commandSummary.notice).toBe('文件太多，没有逐个核对')
  })

  it('reports a file that changed while another write to it was still open', async () => {
    write('b.txt', '原文')
    const service = create()
    await begin(service)
    await begin(service, 'team-2')
    await service.recorder.prepareWrite({ taskId: 'team-2', path: 'b.txt', kind: 'write', providerId: 'claude', providerName: 'Claude Code' })
    const run = await service.recorder.beginCommand(taskId)
    write('b.txt', '命令写的内容')
    expect(await service.recorder.finishCommand(run)).toEqual({ complete: true, changed: [], contested: ['b.txt'] })
  })

  it('recognises the same file when two tasks were given a folder and its parent', async () => {
    write('sub/a.txt', '原文')
    const service = create()
    await begin(service)
    await change(service, 'sub/a.txt', '上级写的')
    await service.recorder.finishTask(taskId, 'completed')
    await service.recorder.beginTask({ taskId: 'team-2', projectId: 'sub', conversationId: 'other', title: '下级', folder: at('sub'), providerId: 'grok', providerName: 'grok' })
    const prepared = await service.recorder.prepareWrite({ taskId: 'team-2', path: 'a.txt', kind: 'write', providerId: 'grok', providerName: 'grok' })
    if (!prepared.ok) throw new Error(prepared.reason)
    write('sub/a.txt', '下级后来写的')
    await service.recorder.settleWrite('team-2', prepared.changeId)
    expect(await fileOf(service, 'sub/a.txt')).toMatchObject({ canRollback: false, cannotRollbackCode: 'task-still-running' })
    await service.recorder.finishTask('team-2', 'completed')
    expect(await fileOf(service, 'sub/a.txt')).toMatchObject({ canRollback: true, modifiedByCustomerAfterTask: false, subsequentAiEdits: [{ laterTaskId: 'team-2' }] })
  })

  it('does not walk through links or blame a command for another write', async () => {
    fs.mkdirSync(path.join(base, 'outside'))
    fs.symlinkSync(path.join(base, 'outside'), at('link'), process.platform === 'win32' ? 'junction' : 'dir')
    const service = create()
    await begin(service)
    await begin(service, 'team-2')
    const run = await service.recorder.beginCommand(taskId)
    await change(service, 'b.txt', 'x', { taskId: 'team-2' })
    fs.writeFileSync(path.join(base, 'outside/c.txt'), 'x')
    expect(await service.recorder.finishCommand(run)).toEqual({ complete: true, changed: [], contested: [] })
  })
})

describe('after a restart or an account switch', () => {
  it.each([false, true])('rechecks an unfinished write when a cached offline folder returns (reopen: %s)', async (reopen) => {
    write('a.txt', 'before')
    const service = create()
    await begin(service)
    await change(service, 'a.txt', 'AI')
    const prepared = await service.recorder.prepareWrite({ taskId, path: 'a.txt', kind: 'write', providerId: 'claude', providerName: 'Claude' })
    expect(prepared.ok).toBe(true)
    const offline = path.join(base, 'offline')
    fs.renameSync(folder, offline)
    await service.recorder.finishTask(taskId, 'interrupted')
    const cached = reopen ? create() : service
    expect(await fileOf(cached, 'a.txt')).toMatchObject({ canRollback: false })
    fs.writeFileSync(path.join(offline, 'a.txt'), 'customer saved offline')
    fs.renameSync(offline, folder)
    await expectProtectedEdit(cached, 'a.txt')
    await expectProtectedEdit(create(), 'a.txt')
    expect(read('a.txt')).toBe('customer saved offline')
  })

  it('reports an unfinished task as interrupted and still undoes it', async () => {
    write('a.txt', 'before')
    write('b.txt', 'before')
    const first = create()
    await begin(first)
    await change(first, 'a.txt', 'after')
    await first.recorder.prepareWrite({ taskId, path: 'b.txt', kind: 'write', providerId: 'claude', providerName: 'Claude Code' })
    await first.recorder.prepareWrite({ taskId, path: 'never.txt', kind: 'write', providerId: 'claude', providerName: 'Claude Code' })
    write('b.txt', 'half writ')

    const service = create()
    const snapshot = unwrap(await service.domain.getTaskSnapshot({ taskId }))
    expect(snapshot).toMatchObject({ taskStatus: 'interrupted', interruptionProgress: { interruptionReason: 'app-crash-or-power-loss' } })
    expect(snapshot.files).toMatchObject([{ relativeLocation: 'a.txt', modifiedByCustomerAfterTask: false }, { relativeLocation: 'b.txt', modifiedByCustomerAfterTask: true, customerModifiedNotice: '软件曾意外关闭，无法确认此文件是否改完' }])
    await rollBack(service, { customerFileChoices: [{ fileChangeId: snapshot.files[1].fileChangeId, decision: 'overwrite' }] })
    expect([read('a.txt'), read('b.txt')]).toEqual(['before', 'before'])
  })

  it('keeps rollback history, so an undo works after reopening', async () => {
    write('a.txt', 'before')
    const first = create()
    await begin(first)
    await change(first, 'a.txt', 'after')
    await first.recorder.finishTask(taskId, 'completed')
    const { record } = await rollBack(first)
    const service = create()
    unwrap(await service.domain.undoRollback({ taskId, rollbackRecordId: record.rollbackRecordId }))
    expect(read('a.txt')).toBe('after')
  })

  it('restores the next task after reopening with 39 saved tasks and keeps their rollback records readable', async () => {
    const previous = create()
    const history = new Map<string, string>()
    for (let i = 1; i <= 39; i++) {
      const id = `previous-${i}`
      await begin(previous, id)
      await change(previous, 'new.txt', id, { taskId: id })
      await previous.recorder.finishTask(id, 'completed')
      const { record } = await rollBack(previous, { taskId: id })
      expect(record.outcome).toBe('all-succeeded')
      history.set(id, record.rollbackRecordId)
    }

    const service = create()
    expect(unwrap(await service.domain.listTasks({ limit: 40 })).items).toHaveLength(39)
    write('a.txt', 'before')
    await begin(service)
    await change(service, 'a.txt', 'after')
    await change(service, 'new.txt', 'new')
    await service.recorder.finishTask(taskId, 'completed')
    expect((await rollBack(service)).outcome).toBe('all-succeeded')
    expect([read('a.txt'), read('new.txt')]).toEqual(['before', null])

    const reopened = create()
    for (const [id, rollbackRecordId] of history) {
      const snapshot = unwrap(await reopened.domain.getTaskSnapshot({ taskId: id }))
      expect(snapshot.rollbackHistory).toMatchObject([{ taskId: id, rollbackRecordId, outcome: 'all-succeeded' }])
    }
  })

  it('shows each account only its own tasks and forgets confirmations of the other', async () => {
    write('a.txt', 'before')
    const service = create()
    const events: TaskRollbackDomainEvent[] = []
    service.domain.subscribe((event) => events.push(event))
    await begin(service)
    await change(service, 'a.txt', 'after')
    await service.recorder.finishTask(taskId, 'completed')
    const preview = unwrap(await service.domain.previewRollback({ taskId, scope: 'whole-task' }))
    lease = { siteId: 'api', userId: 7, sessionRevision: 2 }
    service.recorder.handleAccountChange()
    expect(events.at(-1)).toEqual({ type: 'account-scope-reset', sessionRevision: 2, lease })
    expect(await service.domain.getTaskSnapshot({ taskId })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
    expect(unwrap(await service.domain.listTasks()).items).toEqual([])
    lease = { siteId: 'xm', userId: 7, sessionRevision: 3 }
    expect(await service.domain.executeRollback({ taskId, scope: 'whole-task', previewId: preview.previewId })).toMatchObject({ ok: false, error: { code: 'PREVIEW_INVALID_OR_EXPIRED' } })
    lease = null
    expect(await service.domain.listTasks()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })

  it('finishes the record of whoever started it after the login ran out, but allows nothing new', async () => {
    const service = create()
    const events: TaskRollbackDomainEvent[] = []
    await begin(service)
    const prepared = await service.recorder.prepareWrite({ taskId, path: at('a.txt'), kind: 'write', providerId: 'claude', providerName: 'Claude Code' })
    if (!prepared.ok) throw new Error('not prepared')
    write('a.txt', '新')
    lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    service.domain.subscribe((event) => events.push(event))
    expect(await service.recorder.prepareWrite({ taskId, path: at('b.txt'), kind: 'write', providerId: 'claude', providerName: 'Claude Code' })).toMatchObject({ ok: false })
    await expect(service.recorder.beginCommand(taskId)).rejects.toThrow()
    expect(await service.recorder.settleWrite(taskId, prepared.changeId)).toBe(true)
    await service.recorder.finishTask(taskId, 'interrupted')
    expect(events).toEqual([])
    lease = null
    await service.recorder.updateProgress(taskId, 1)
    lease = { siteId: 'xm', userId: 7, sessionRevision: 3 }
    expect(unwrap(await service.domain.getTaskSnapshot({ taskId }))).toMatchObject({ interruptionProgress: { interrupted: true, completedSteps: 1 }, files: [{ relativeLocation: 'a.txt' }] })
    await rollBack(service)
    expect(fs.existsSync(at('a.txt'))).toBe(false)
  })

  it('ignores a damaged record without deleting it or losing the others', async () => {
    const first = create()
    await begin(first)
    await begin(first, 'team-2')
    const damaged = path.join(base, 'data/task-rollback/xm-7', taskId, 'task.json')
    fs.writeFileSync(damaged, '{"schemaVersion":1,"taskId":"team-1","changes":"no"}')
    expect(unwrap(await create().domain.listTasks()).items.map((item) => item.taskId)).toEqual(['team-2'])
    expect(fs.existsSync(damaged)).toBe(true)
  })

  it('does not trust a path or copy name that was edited in the saved record', async () => {
    fs.writeFileSync(path.join(base, 'victim.txt'), 'untouched')
    write('a.txt', 'before')
    const first = create()
    await begin(first)
    await change(first, 'a.txt', 'after')
    await first.recorder.finishTask(taskId, 'completed')
    const file = path.join(base, 'data/task-rollback/xm-7', taskId, 'task.json')
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...saved, changes: [{ ...saved.changes[0], originalPath: '../victim.txt', currentPath: '../victim.txt' }] }))
    const service = create()
    const changeId = (await filesOf(service))[0].fileChangeId
    expect((await rollBack(service, { customerFileChoices: [{ fileChangeId: changeId, decision: 'overwrite' }] })).outcome).toBe('all-failed')
    expect(fs.readFileSync(path.join(base, 'victim.txt'), 'utf8')).toBe('untouched')
    fs.writeFileSync(file, JSON.stringify({ ...saved, changes: [{ ...saved.changes[0], copy: { ...saved.changes[0].copy, copyId: '../../../../victim.txt' } }] }))
    expect(await create().domain.getTaskSnapshot({ taskId })).toMatchObject({ ok: false, error: { code: 'TASK_NOT_FOUND' } })
  })

  it.each([false, true])('preserves the original through a temporary clock jump, restart: %s', async (restart) => {
    const right = Date.now()
    let wall = right
    const now = () => new Date(wall)
    const first = create({ now })
    write('a.txt', 'original')
    await begin(first)
    await change(first, 'a.txt', 'changed')
    await first.recorder.finishTask(taskId, 'completed')
    const timer = vi.spyOn(performance, 'now').mockReturnValue(0)
    await first.recorder.prune()
    timer.mockReturnValue(300_000)
    await first.recorder.prune()
    wall += 40 * 86_400_000
    const service = restart ? create({ now }) : first
    await service.recorder.prune()
    timer.mockReturnValue(599_999)
    await service.recorder.prune()
    wall = right + 300_000
    timer.mockReturnValue(600_000)
    await service.recorder.prune()
    timer.mockRestore()
    const reopened = create({ now })
    expect(unwrap(await reopened.domain.listTasks()).items.map((item) => item.taskId)).toEqual([taskId])
    await rollBack(reopened)
    expect(read('a.txt')).toBe('original')
  })

  it('rechecks elapsed time after a second date change before removing expired backups', async () => {
    const first = create()
    await begin(first)
    await first.recorder.finishTask(taskId, 'completed')
    let wall = Date.now() + 40 * 86_400_000
    const timer = vi.spyOn(performance, 'now').mockReturnValue(0)
    const service = create({ now: () => new Date(wall) })
    await service.recorder.prune()
    wall += 15 * 86_400_000
    timer.mockReturnValue(300_000)
    await service.recorder.prune()
    expect(unwrap(await service.domain.listTasks()).items).toHaveLength(1)
    timer.mockReturnValue(600_000)
    await service.recorder.prune()
    expect(unwrap(await service.domain.listTasks()).items).toEqual([])
    expect(fs.existsSync(path.join(base, 'data/task-rollback/xm-7', taskId))).toBe(false)
  })

  it('removes records after thirty days but not those of a running task', async () => {
    const service = create({ now: () => new Date(Date.now() + 31 * 24 * 60 * 60 * 1000) })
    await begin(service)
    await begin(service, 'team-2')
    await service.recorder.finishTask('team-2', 'completed')
    const timer = vi.spyOn(performance, 'now').mockReturnValue(0)
    await service.recorder.prune()
    timer.mockReturnValue(300_000)
    await service.recorder.prune()
    expect(unwrap(await service.domain.listTasks()).items.map((item) => item.taskId)).toEqual([taskId])
  })

  it('never sends a full path to the page', async () => {
    write('a.txt', 'before')
    const service = create()
    const events: TaskRollbackDomainEvent[] = []
    service.domain.subscribe((event) => events.push(event))
    await begin(service)
    await change(service, 'a.txt', 'after')
    await service.recorder.finishTask(taskId, 'completed')
    const result = await rollBack(service)
    expect(JSON.stringify([events, result, await service.domain.listTasks()])).not.toContain(path.basename(base))
  })
})

describe('checks by another AI', () => {
  function createRunner(started: string[], fail = false): TaskReviewRunner {
    return {
      listReviewers: async () => [{ providerId: 'codex', displayName: 'Codex', billingSourceKind: 'xingmang-account', available: true, unavailableReason: null }],
      start: async ({ reviewId }) => {
        if (fail) throw new Error('offline')
        started.push(reviewId)
      },
      stop: async () => undefined,
    }
  }

  it('starts one check per confirmation and ignores a verdict that arrives after a stop', async () => {
    const started: string[] = []
    const service = create({ reviewRunner: createRunner(started) })
    await begin(service)
    await service.recorder.finishTask(taskId, 'completed')
    const [candidate] = unwrap(await service.domain.listReviewCandidates({ taskId }))
    const { review } = unwrap(await service.domain.requestReview({ taskId, candidateId: candidate.candidateId }))
    expect(await service.domain.requestReview({ taskId, candidateId: candidate.candidateId })).toMatchObject({ ok: false, error: { code: 'CANDIDATE_INVALID_OR_EXPIRED' } })
    expect(started).toEqual([review.reviewId])
    unwrap(await service.domain.stopReview({ taskId, reviewId: review.reviewId }))
    await service.recorder.recordReview(taskId, { ...review, verdict: 'passed' })
    expect(unwrap(await service.domain.getReviews({ taskId }))).toMatchObject([{ verdict: 'stopped' }])
  })

  it('does not call a check passed when it could not start or was cut off', async () => {
    const service = create({ reviewRunner: createRunner([], true) })
    await begin(service)
    const [candidate] = unwrap(await service.domain.listReviewCandidates({ taskId }))
    expect(unwrap(await service.domain.requestReview({ taskId, candidateId: candidate.candidateId })).review.verdict).toBe('failed')
    const cutOff = create({ reviewRunner: createRunner([]) })
    const [next] = unwrap(await cutOff.domain.listReviewCandidates({ taskId }))
    unwrap(await cutOff.domain.requestReview({ taskId, candidateId: next.candidateId }))
    expect(unwrap(await create().domain.getReviews({ taskId })).map(({ verdict }) => verdict)).toEqual(['failed', 'stopped'])
  })

  it('has nobody to offer until the runner is connected', async () => {
    const service = create()
    await begin(service)
    expect(unwrap(await service.domain.listReviewCandidates({ taskId }))).toEqual([])
  })
})

describe('rollback with random inputs', () => {
  // 每一轮都真的写盘、等落盘，Windows 检查机上 40 轮挤在一条里平时就要 10 到 17 秒，机器一慢就到 30 秒。
  // 一共还是 40 轮，分四条跑，每条各有自己的时限。
  it.each([1, 2, 3, 4])('always brings the folder back to where the task found it (part %i of 4)', async () => {
    const names = ['a.md', 'b.md', '子/c.md']
    const step = fc.record({ name: fc.constantFrom(...names), content: fc.option(fc.string({ maxLength: 12 }), { nil: null }), provider: fc.constantFrom('claude', 'grok') })
    let round = 0
    await fc.assert(fc.asyncProperty(fc.subarray(names), fc.array(step, { minLength: 1, maxLength: 8 }), async (existing, steps) => {
      fs.rmSync(folder, { recursive: true, force: true })
      fs.mkdirSync(folder)
      for (const name of existing) write(name, `原来的 ${name}`)
      const service = create()
      const id = `random-${round += 1}`
      await begin(service, id)
      for (const { name, content, provider } of steps) {
        if (content === null && read(name) === null) continue
        await change(service, name, content, { taskId: id, providerId: provider })
      }
      await service.recorder.finishTask(id, 'completed')
      if ((await filesOf(service, id)).length > 0) await rollBack(service, { taskId: id })
      for (const name of names) expect(read(name)).toBe(existing.includes(name) ? `原来的 ${name}` : null)
    }), { numRuns: 10 })
  })
})
