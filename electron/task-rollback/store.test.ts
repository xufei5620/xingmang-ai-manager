import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CopySpaceError, createTaskStore, taskKey, type StoredTask } from './store'

const limits = { maxSingleFileBytes: 10, maxTotalBackupBytes: 10, retentionDays: 30 }
const expired = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000)
let base: string
let root: string

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rollback-store-')))
  root = path.join(base, 'records')
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(base, { recursive: true, force: true })
})

function task(siteId: 'xm' | 'api', taskId = 'one'): StoredTask {
  return {
    schemaVersion: 1, taskId, owner: { siteId, userId: 7 }, projectId: 'project', conversationId: 'conversation',
    folder: { requested: base, real: base }, title: 'test', providerId: 'claude', providerName: 'Claude',
    status: 'completed', interruptionReason: null, completedSteps: 1, totalSteps: 1, plannedFileCount: null,
    commandCount: 0, uncheckedCommands: 0, changes: [], external: [], rollbacks: [], reviews: [], updatedAt: new Date().toISOString(),
  }
}

function source(content: string): string {
  const file = path.join(base, 'source.txt')
  fs.writeFileSync(file, content)
  return file
}

async function seed(record: StoredTask, content: string): Promise<string> {
  const store = createTaskStore(root, limits)
  await store.save(record)
  return store.copyPath(record, await store.keepCopy(record, source(content), () => true))
}

function denyDirectory(directory: string) {
  const open = fs.promises.opendir.bind(fs.promises)
  return vi.spyOn(fs.promises, 'opendir').mockImplementation(async (target, options) => {
    if (target === directory) throw Object.assign(new Error('denied'), { code: 'EACCES' })
    return open(target, options)
  })
}

describe('task store isolation during cross-account scans', () => {
  it.each(['owner', 'copies'])('keeps backing up and recounts a temporarily inaccessible %s directory', async (level) => {
    const other = await seed(level === 'owner' ? task('api') : task('xm', 'other'), '123456')
    const active = task('xm')
    const store = createTaskStore(root, limits)
    await store.save(active)
    const denied = denyDirectory(level === 'owner' ? path.join(root, 'api-7') : path.dirname(other))
    const saved = await store.keepCopy(active, source('abcd'), () => true)
    expect(fs.readFileSync(store.copyPath(active, saved), 'utf8')).toBe('abcd')
    await expect(store.makeRoom(7, () => true)).rejects.toBeInstanceOf(CopySpaceError)
    denied.mockRestore()
    // Both tasks now fit exactly. Neither a stale partial scan nor a double charge is safe.
    await store.makeRoom(0, () => true)
    await expect(store.makeRoom(1, () => true)).rejects.toBeInstanceOf(CopySpaceError)
    await store.dropCopies(active, [saved])
    await store.makeRoom(4, () => true)
    expect(fs.readFileSync(other, 'utf8')).toBe('123456')
  })

  it.each(['owner', 'task', 'copies'] as const)('expires only accessible tasks when another %s directory is unreadable', async (level) => {
    const other = await seed(task('api'), '123456')
    const active = task('xm')
    const file = await seed(active, 'abcd')
    const directories = { owner: path.join(root, 'api-7'), task: path.dirname(path.dirname(other)), copies: path.dirname(other) }
    denyDirectory(directories[level])
    const store = createTaskStore(root, limits)
    expect(await store.prune(expired, () => false)).toEqual([taskKey(active.owner, active.taskId)])
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(other, 'utf8')).toBe('123456')
  })

  it.each(['owner', 'task'])('recounts a repaired %s path that was not a directory', async (level) => {
    const original = await seed(task('api'), '123456')
    const directory = level === 'owner' ? path.join(root, 'api-7') : path.dirname(path.dirname(original))
    const parked = path.join(base, 'parked')
    fs.renameSync(directory, parked)
    fs.writeFileSync(directory, 'damaged')
    const store = createTaskStore(root, limits)
    await store.makeRoom(1, () => true)
    expect(fs.readFileSync(directory, 'utf8')).toBe('damaged')
    fs.unlinkSync(directory)
    fs.renameSync(parked, directory)
    await expect(store.makeRoom(5, () => true)).rejects.toBeInstanceOf(CopySpaceError)
    expect(fs.readFileSync(original, 'utf8')).toBe('123456')
  })

  it('charges readable copies without evicting a partially unreadable task', async () => {
    const other = task('api')
    const first = await seed(other, '123456')
    const second = await seed(other, 'abcd')
    const lstat = fs.promises.lstat.bind(fs.promises)
    const denied = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target, options) => {
      if (target === second) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return lstat(target, options)
    })
    const store = createTaskStore(root, limits)
    await expect(store.makeRoom(5, () => false)).rejects.toBeInstanceOf(CopySpaceError)
    expect(await store.prune(expired, () => false)).toEqual([])
    denied.mockRestore()
    await expect(store.makeRoom(1, () => true)).rejects.toBeInstanceOf(CopySpaceError)
    expect(fs.readFileSync(first, 'utf8')).toBe('123456')
    expect(fs.readFileSync(second, 'utf8')).toBe('abcd')
  })

  it('leaves a malformed copies path alone and still rejects writes through it', async () => {
    const healthy = await seed(task('xm'), '123456')
    const other = task('api')
    const store = createTaskStore(root, limits)
    await store.save(other)
    const malformed = path.join(root, 'api-7', 'one', 'files')
    fs.writeFileSync(malformed, 'untouched')
    await store.makeRoom(1, () => false)
    await expect(store.keepCopy(other, source('abcde'), () => false)).rejects.toThrow()
    expect(fs.readFileSync(healthy, 'utf8')).toBe('123456')
    expect(await store.prune(expired, () => false)).toEqual(['xm-7/one'])
    expect(fs.readFileSync(malformed, 'utf8')).toBe('untouched')
  })

  it('does not evict a now-unreadable directory based on a previously complete scan', async () => {
    const other = await seed(task('api'), '123456')
    const store = createTaskStore(root, limits)
    await store.makeRoom(0, () => true)
    denyDirectory(path.dirname(other))
    await expect(store.makeRoom(5, () => false)).rejects.toBeInstanceOf(CopySpaceError)
    expect(fs.readFileSync(other, 'utf8')).toBe('123456')
  })

  it('counts unexpected files but does not delete their directory', async () => {
    const other = await seed(task('api'), '123456')
    const unexpected = path.join(path.dirname(other), 'unexpected.txt')
    fs.writeFileSync(unexpected, 'abcd')
    const store = createTaskStore(root, limits)
    await expect(store.makeRoom(1, () => false)).rejects.toBeInstanceOf(CopySpaceError)
    expect(await store.prune(expired, () => false)).toEqual([])
    expect(fs.readFileSync(unexpected, 'utf8')).toBe('abcd')
  })

  it('propagates errors for the store root and the explicitly requested owner', async () => {
    await seed(task('api'), '123456')
    const store = createTaskStore(root, limits)
    const denied = denyDirectory(root)
    await expect(store.makeRoom(1, () => true)).rejects.toMatchObject({ code: 'EACCES' })
    denied.mockRestore()
    denyDirectory(path.join(root, 'api-7'))
    await expect(store.load({ siteId: 'api', userId: 7 })).rejects.toMatchObject({ code: 'EACCES' })
  })
})
