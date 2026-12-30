import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SafeStorageLike } from '../account-session-store'
import { createAutomationStore, isStoredRun, pruneRuns, type AutomationState, type StoredRun, type StoredTask } from './store'

let userDataPath: string
beforeEach(() => { userDataPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-automations-'))) })
afterEach(() => fs.promises.rm(userDataPath, { recursive: true, force: true }))

const owner = { realmId: 'xm-account', userId: '7' } as const

function createStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a) as Buffer,
    decryptString: (bytes) => Buffer.from(bytes.map((byte) => byte ^ 0x5a)).toString('utf8'),
  }
}

const task: StoredTask = {
  taskId: 't', revision: 1, templateId: null, title: '给妈妈打电话', content: '提醒我', schedule: { frequency: 'weekly', weekday: 7, time: '10:00' },
  enabled: true, providerId: 'codex', folder: { folderId: 'f', displayName: '店里' }, notifyOnCompletion: true, after: '2026-12-26 09:00', failures: 0,
}

function createRun(overrides: Partial<StoredRun> = {}): StoredRun {
  return {
    runId: 'r', taskId: 't', title: '给妈妈打电话', content: '提醒我', providerId: 'codex', folderId: null, folderName: null, notifyOnCompletion: true,
    trigger: 'schedule', status: 'completed', failureReason: null, pauseReason: null, skipReason: null, summary: '', scheduledFor: null,
    startedAt: '2026-12-26T01:00:00.000Z', endedAt: null, conversationId: null, requestIds: ['1'], sentCount: 1, hasProgress: false,
    pendingRequestId: null, canRemember: false, costLabel: null, ...overrides,
  }
}

function findFile(): string {
  return path.join(userDataPath, 'automations', 'v1', 'xm-account', 'user-7', 'state.dat')
}

function readFolder(): readonly (readonly [string, string])[] {
  const folder = path.dirname(findFile())
  return fs.readdirSync(folder).sort().map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')])
}

async function failMainReplacement(store: ReturnType<typeof createAutomationStore>): Promise<void> {
  const rename = fs.promises.rename
  const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (to === findFile()) throw new Error('out of space')
    await rename(from, to)
  })
  try {
    await expect(store.write(owner, { tasks: [], runs: [] })).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(spy.mock.calls.some(([, target]) => target === findFile())).toBe(true)
  } finally {
    spy.mockRestore()
  }
}

describe('automation store', () => {
  it('keeps confirmed unbilled attempts across restarts and accepts older runs without a count', async () => {
    const storage = createStorage()
    const runs = [createRun({ status: 'failed', unbilledCount: 1 }), createRun({ runId: 'older', status: 'failed' })]
    await createAutomationStore({ userDataPath, storage }).write(owner, { tasks: [task], runs })
    expect((await createAutomationStore({ userDataPath, storage }).read(owner)).runs).toEqual(runs)
    for (const unbilledCount of [-1, 0.5, 2, '1']) expect(isStoredRun({ ...runs[0], unbilledCount })).toBe(false)
  })

  it('round-trips quota failures while keeping the old failure enum readable', async () => {
    const storage = createStorage()
    const store = createAutomationStore({ userDataPath, storage })
    const runs = (['chat-allowance-limit', 'subscription-limit', 'other', 'insufficient-balance'] as const)
      .map((failureReason) => createRun({ runId: failureReason, status: 'failed', failureReason }))
    await store.write(owner, { tasks: [task], runs })
    const saved = JSON.parse(storage.decryptString(Buffer.from(fs.readFileSync(findFile(), 'utf8'), 'base64')))
    expect(saved.runs).toMatchObject([
      { failureReason: 'other' }, { failureReason: 'other' }, { failureReason: 'other' }, { failureReason: 'insufficient-balance' },
    ])
    expect((await createAutomationStore({ userDataPath, storage }).read(owner)).runs).toEqual(runs)
  })

  it('ignores unknown quota details and never overrides a different failure on disk', async () => {
    const storage = createStorage()
    const store = createAutomationStore({ userDataPath, storage })
    const other = createRun({ status: 'failed', failureReason: 'other' })
    const network = createRun({ runId: 'n', status: 'failed', failureReason: 'network' })
    const runs = [{ ...other, quotaFailureReason: '上游返回的原文' }, { ...network, quotaFailureReason: 'subscription-limit' }]
    fs.mkdirSync(path.dirname(findFile()), { recursive: true })
    fs.writeFileSync(findFile(), storage.encryptString(JSON.stringify({ version: 1, ...owner, tasks: [task], runs })).toString('base64'))
    const state = await store.read(owner)
    expect(state.runs).toEqual([other, network])
    await store.write(owner, state)
    expect(storage.decryptString(Buffer.from(fs.readFileSync(findFile(), 'utf8'), 'base64'))).not.toContain('quotaFailureReason')
  })

  it('reads back a run blocked by an open Codex conversation', async () => {
    const store = createAutomationStore({ userDataPath, storage: createStorage() })
    const run = createRun({ status: 'failed', failureReason: 'conversation-in-use', conversationId: 'c1', hasProgress: true })
    await store.write(owner, { tasks: [task], runs: [run] })
    expect((await store.read(owner)).runs).toEqual([run])
  })

  it('keeps the reason and a late result together beyond the history window until the schedule resumes', async () => {
    const storage = createStorage()
    const store = createAutomationStore({ userDataPath, storage })
    const finished = createRun({ startedAt: '2026-01-01T00:00:00.000Z', summary: '迟到的结果' })
    const paused: StoredTask = { ...task, pause: { id: 'p', reason: 'ran-too-long', runId: finished.runId } }
    const now = new Date('2026-12-26T10:00:00Z')
    await store.write(owner, { tasks: [paused], runs: pruneRuns([finished], now, [paused]) })
    const saved = await createAutomationStore({ userDataPath, storage }).read(owner)
    expect(saved).toEqual({ tasks: [paused], runs: [finished] })
    expect(pruneRuns(saved.runs, now, [task])).toEqual([])
  })

  it('reads back what it wrote and leaves nothing readable on disk', async () => {
    const store = createAutomationStore({ userDataPath, storage: createStorage() })
    expect(await store.read(owner)).toEqual({ tasks: [], runs: [] })
    const waiting = createRun({
      runId: 'w', status: 'awaiting-confirmation', pendingRequestId: 'a', pendingChange: { action: 'delete', fileName: '旧的.txt', fileCount: 1 }, declineOnly: true,
    })
    const state: AutomationState = { tasks: [task], runs: [waiting, createRun()] }
    await store.write(owner, state)
    expect(await store.read(owner)).toEqual(state)
    expect(fs.readFileSync(findFile(), 'utf8')).not.toContain('妈妈')
    expect(await store.read({ ...owner, userId: '8' })).toEqual({ tasks: [], runs: [] })
  })

  it('keeps a one-time expiry marker with the scheduled tasks of just that account', async () => {
    const storage = createStorage()
    const store = createAutomationStore({ userDataPath, storage })
    const state = { tasks: [task], runs: [], skipCatchUp: true } as const
    await store.write(owner, state)
    const reopened = createAutomationStore({ userDataPath, storage })
    expect(await reopened.read(owner)).toEqual(state)
    expect(await reopened.read({ ...owner, userId: '8' })).toEqual({ tasks: [], runs: [] })
    await reopened.write(owner, { tasks: [task], runs: [] })
    expect(await reopened.read(owner)).toEqual({ tasks: [task], runs: [] })
  })

  it('refuses a file that belongs to another account, is damaged or comes from a newer version', async () => {
    const storage = createStorage()
    const store = createAutomationStore({ userDataPath, storage })
    await store.write({ ...owner, userId: '8' }, { tasks: [task], runs: [] })
    fs.mkdirSync(path.dirname(findFile()), { recursive: true })
    fs.copyFileSync(findFile().replace('user-7', 'user-8'), findFile())
    await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    for (const value of ['x', '{}', JSON.stringify({ version: 1, ...owner, tasks: [{ ...task, schedule: null }], runs: [] })]) {
      fs.writeFileSync(findFile(), storage.encryptString(value).toString('base64'))
      await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    }
    fs.writeFileSync(findFile(), storage.encryptString(JSON.stringify({ version: 2, ...owner, tasks: [], runs: [] })).toString('base64'))
    await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_NEWER' })
  })

  it('says that a file was written by a newer version, whatever that version made of the rest, and never writes over it', async () => {
    const storage = createStorage()
    const content = (value: object) => storage.encryptString(JSON.stringify(value)).toString('base64')
    const current = content({ version: 1, ...owner, tasks: [task], runs: [] })
    const newer = [{ version: 2, ...owner, tasks: { list: [] } }, { version: 3, account: 'xm-7' }].map(content)
    // 头一份坏了、不见了，剩下的那份是新版本写的，也不能说成坏了。
    for (const [main, previous] of [...newer.map((text) => [text, current]), ['x', newer[0]], [null, newer[1]]]) {
      fs.mkdirSync(path.dirname(findFile()), { recursive: true })
      if (main === null) await fs.promises.rm(findFile(), { force: true })
      else fs.writeFileSync(findFile(), main)
      fs.writeFileSync(`${findFile()}.previous`, previous!)
      const before = readFolder()
      const store = createAutomationStore({ userDataPath, storage })
      await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_NEWER', message: expect.stringContaining('请更新星芒 AI') })
      await expect(store.write(owner, { tasks: [], runs: [] })).rejects.toMatchObject({ code: 'STORAGE_NEWER' })
      await expect(store.refreshPrevious(owner)).rejects.toThrow()
      expect(readFolder()).toEqual(before)
    }
  })

  it('uses the save before the last one when the last one is damaged or gone, and keeps the damaged one', async () => {
    const storage = createStorage()
    const older: AutomationState = { tasks: [task], runs: [] }
    for (const damage of ['truncated', 'empty', 'gone'] as const) {
      const store = createAutomationStore({ userDataPath, storage })
      await store.read(owner)
      await store.write(owner, older)
      await store.write(owner, { tasks: [task], runs: [createRun()] })
      const damaged = damage === 'empty' ? '' : fs.readFileSync(findFile(), 'utf8').slice(0, 40)
      if (damage === 'gone') await fs.promises.rm(findFile())
      else fs.writeFileSync(findFile(), damaged)

      const reopened = createAutomationStore({ userDataPath, storage })
      expect(await reopened.read(owner)).toEqual({ ...older, restored: true })
      if (damage !== 'gone') expect(fs.readFileSync(findFile(), 'utf8')).toBe(damaged)
      await reopened.write(owner, older)
      if (damage !== 'gone') expect(fs.readFileSync(`${findFile()}.damaged`, 'utf8')).toBe(damaged)
      expect(await createAutomationStore({ userDataPath, storage }).read(owner)).toEqual(older)
    }
    expect(fs.readFileSync(`${findFile()}.previous`, 'utf8')).not.toContain('妈妈')
  })

  it('does not go back to an older save when the last one is only out of reach or from a newer version', async () => {
    const storage = createStorage()
    const store = createAutomationStore({ userDataPath, storage })
    await store.write(owner, { tasks: [task], runs: [] })
    await store.write(owner, { tasks: [], runs: [] })
    const reopened = createAutomationStore({ userDataPath, storage })
    fs.linkSync(findFile(), `${findFile()}.second`)
    await expect(reopened.read(owner)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    await fs.promises.rm(`${findFile()}.second`)
    fs.writeFileSync(findFile(), storage.encryptString(JSON.stringify({ version: 2, ...owner, tasks: [], runs: [] })).toString('base64'))
    await expect(reopened.read(owner)).rejects.toMatchObject({ code: 'STORAGE_NEWER' })
    expect(fs.existsSync(`${findFile()}.damaged`)).toBe(false)
  })

  it('reports an error instead of an empty list when both saves are damaged', async () => {
    const storage = createStorage()
    const store = createAutomationStore({ userDataPath, storage })
    await store.write(owner, { tasks: [task], runs: [] })
    await store.write(owner, { tasks: [task], runs: [] })
    for (const file of [findFile(), `${findFile()}.previous`]) fs.writeFileSync(file, 'x')
    await expect(createAutomationStore({ userDataPath, storage }).read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    await fs.promises.rm(findFile())
    const reopened = createAutomationStore({ userDataPath, storage })
    await expect(reopened.read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    await reopened.write(owner, { tasks: [task], runs: [] })
    expect(fs.readFileSync(`${findFile()}.damaged`, 'utf8')).toBe('x')
    expect(await reopened.read(owner)).toEqual({ tasks: [task], runs: [] })
  })

  it('does not call a file damaged while the system cannot decrypt anything', async () => {
    const storage = createStorage()
    const store = createAutomationStore({ userDataPath, storage })
    await store.write(owner, { tasks: [task], runs: [] })
    const locked = { ...storage, decryptString: () => { throw new Error('locked') } }
    await expect(createAutomationStore({ userDataPath, storage: locked }).read(owner)).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(await createAutomationStore({ userDataPath, storage }).read(owner)).toEqual({ tasks: [task], runs: [] })
  })

  it('preserves both unreadable saves from a different system login and all earlier backups byte for byte', async () => {
    const storage = createStorage()
    const file = findFile()
    const old = createAutomationStore({ userDataPath, storage })
    await old.write(owner, { tasks: [task], runs: [] })
    await old.write(owner, { tasks: [task], runs: [createRun()] })
    const previous = fs.readFileSync(`${file}.previous`)
    const current = fs.readFileSync(file)
    const archived = Buffer.from([0xff, 0x00, 0xfe])
    fs.writeFileSync(`${file}.damaged`, archived)
    const before = readFolder()
    // 这个系统账号能存取自己的内容，却打不开旧账号的文件。
    const other = {
      ...storage,
      encryptString: (text: string) => Buffer.from(`other:${text}`),
      decryptString: (bytes: Buffer) => {
        if (!bytes.toString().startsWith('other:')) throw new Error('another system login')
        return bytes.toString().slice('other:'.length)
      },
    }
    const store = createAutomationStore({ userDataPath, storage: other })
    await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    expect(readFolder()).toEqual(before)
    await store.write(owner, { tasks: [], runs: [] })
    await store.refreshPrevious(owner)
    expect(fs.readFileSync(`${file}.damaged`)).toEqual(current)
    const backups = fs.readdirSync(path.dirname(file))
      .filter((name) => name.includes('.damaged')).map((name) => fs.readFileSync(path.join(path.dirname(file), name)))
    expect(backups).toEqual(expect.arrayContaining([current, previous, archived]))
    fs.writeFileSync(file, 'broken again')
    expect(await store.read(owner)).toEqual({ tasks: [], runs: [], restored: true })
    await store.write(owner, { tasks: [], runs: [] })
    expect(fs.readFileSync(`${file}.damaged`, 'utf8')).toBe('broken again')
    const after = fs.readdirSync(path.dirname(file)).map((name) => fs.readFileSync(path.join(path.dirname(file), name)))
    expect(after).toEqual(expect.arrayContaining([current, previous, archived]))
  })

  it('keeps the original at its own location if the replacement fails after saving the backup', async () => {
    const storage = createStorage()
    const file = findFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'broken')
    const store = createAutomationStore({ userDataPath, storage })
    await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    await failMainReplacement(store)
    await expect(createAutomationStore({ userDataPath, storage }).read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    expect(fs.readFileSync(file, 'utf8')).toBe('broken')
    await store.write(owner, { tasks: [], runs: [] })
    expect(await store.read(owner)).toEqual({ tasks: [], runs: [] })
  })

  it('keeps each damaged copy just once if the disk fills up during a reset and the customer retries', async () => {
    const file = findFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'broken')
    fs.writeFileSync(`${file}.previous`, 'broken previous')
    fs.writeFileSync(`${file}.damaged`, 'older')
    const store = createAutomationStore({ userDataPath, storage: createStorage() })
    await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    // 历史备份不安全时，主、副档及历史备份都不能改。
    fs.linkSync(`${file}.damaged`, `${file}.second`)
    const linked = readFolder()
    await expect(store.write(owner, { tasks: [], runs: [] })).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(readFolder()).toEqual(linked)
    fs.rmSync(`${file}.second`)
    await failMainReplacement(store)
    expect(fs.readFileSync(file, 'utf8')).toBe('broken')
    expect(fs.readFileSync(`${file}.previous`, 'utf8')).toBe('broken previous')
    await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    await store.write(owner, { tasks: [], runs: [] })
    expect(readFolder().filter(([name]) => name.includes('.damaged')).map(([, bytes]) => bytes).sort())
      .toEqual(['broken', 'broken previous', 'older'])
  })

  it('does not restore previously cached tasks after the files were lost or both became unreadable', async () => {
    for (const missing of [true, false]) {
      const store = createAutomationStore({ userDataPath, storage: createStorage() })
      await store.read(owner)
      await store.write(owner, { tasks: [task], runs: [] })
      for (const file of [findFile(), `${findFile()}.previous`]) {
        if (missing) fs.rmSync(file, { force: true })
        else fs.writeFileSync(file, 'broken')
      }
      if (missing) expect(await store.read(owner)).toEqual({ tasks: [], runs: [] })
      else await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
      await store.write(owner, { tasks: [], runs: [] })
      fs.rmSync(findFile())
      expect((await store.read(owner)).tasks).toEqual([])
    }
  })

  it('leaves newer files untouched even if a damaged read or a successful read preceded their arrival', async () => {
    const storage = createStorage()
    const file = findFile()
    const newer = storage.encryptString(JSON.stringify({ version: 2, ...owner })).toString('base64')
    const store = createAutomationStore({ userDataPath, storage })
    await store.write(owner, { tasks: [task], runs: [] })
    fs.writeFileSync(`${file}.previous`, newer)
    const before = readFolder()
    await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_NEWER' })
    await expect(store.refreshPrevious(owner)).rejects.toThrow()
    await expect(store.write(owner, { tasks: [], runs: [] })).rejects.toThrow()
    expect(readFolder()).toEqual(before)
    fs.writeFileSync(`${file}.previous`, 'broken')
    fs.writeFileSync(file, 'broken again')
    await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_DAMAGED' })
    fs.writeFileSync(file, newer)
    const replaced = readFolder()
    await expect(store.write(owner, { tasks: [], runs: [] })).rejects.toThrow()
    expect(readFolder()).toEqual(replaced)
  })

  it('never falls back to plain text', async () => {
    const store = createAutomationStore({ userDataPath, storage: createStorage(false) })
    await expect(store.write(owner, { tasks: [task], runs: [] })).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
    await expect(store.read(owner)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
    expect(fs.existsSync(findFile())).toBe(false)
  })

  it.runIf(process.platform !== 'win32')('does not follow a link planted inside the data folder', async () => {
    const outside = path.join(userDataPath, 'outside')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(userDataPath, 'automations'))
    const store = createAutomationStore({ userDataPath, storage: createStorage() })
    await expect(store.write(owner, { tasks: [task], runs: [] })).rejects.toMatchObject({ code: 'STORAGE_FAILED' })
    expect(fs.readdirSync(outside)).toEqual([])
  })

  it('drops old and surplus records but never one that still needs the customer', () => {
    const now = new Date('2026-12-26T10:00:00Z')
    const many = Array.from({ length: 400 }, (_, index) => createRun({ runId: `done-${index}` }))
    const waiting = createRun({ runId: 'waiting', status: 'awaiting-answer', startedAt: '2026-01-01T00:00:00.000Z' })
    const unknown = createRun({ runId: 'unknown', status: 'unconfirmed' })
    const kept = pruneRuns([...many, unknown, waiting, createRun({ runId: 'old', startedAt: '2026-01-01T00:00:00.000Z' })], now)
    expect(kept).toHaveLength(300)
    expect(kept.map(({ runId }) => runId)).toEqual(expect.arrayContaining(['done-0', 'unknown', 'waiting']))
    expect(kept.some(({ runId }) => runId === 'old')).toBe(false)
  })
})
