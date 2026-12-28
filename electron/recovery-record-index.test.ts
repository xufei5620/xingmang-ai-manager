import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as files from './recovery-files'
import { readRecoveryIndex, recoveryRecordPath } from './recovery-record-index'
import type { RecoveryOwner, RecoveryRecord } from './recovery-inbox-v1'

const directories: string[] = []
const owner: RecoveryOwner = { siteId: 'solov', userId: '23' }
const project = '6b38395d-f1b5-47c0-9782-9db0c3652db3'
const digest = 'd4'.repeat(32)

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture(): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-record-index-'))
  directories.push(root)
  return root
}

function current(): void {}

function id(n: number, shard = 'ae'): string {
  return `${shard}000000-3796-460d-bd7f-${String(n).padStart(12, '0')}`
}

function video(n: number, shard = 'ae'): RecoveryRecord {
  return {
    version: 1, ...owner, revision: 1, updatedAt: '2026-08-10T00:00:00.000Z',
    deliveryId: id(n, shard), source: 'canvas-video', phase: 'pending', taskId: `task-${n}`,
    requestId: `canvas-run:${n}`, projectId: project, imageSha256: null, reason: null, attempt: null, asset: null,
  }
}

function image(n: number): RecoveryRecord {
  return { ...video(n), source: 'stashed-image', taskId: null, requestId: null, projectId: null, imageSha256: digest }
}

function put(root: string, entry: RecoveryRecord, backup = false): string {
  const dir = path.join(root, 'records', entry.deliveryId.slice(0, 2))
  fs.mkdirSync(dir, { recursive: true })
  const name = entry.deliveryId + '.json'
  const file = path.join(dir, backup ? `.${name}.bak` : name)
  fs.writeFileSync(file, JSON.stringify(entry))
  return file
}

function stage(root: string, n: number, bytes: string | Buffer, backup = false): string {
  const dir = path.join(root, 'records', 'ae')
  fs.mkdirSync(dir, { recursive: true })
  const target = backup ? '.' + id(n) + '.json.bak' : id(n) + '.json'
  const file = path.join(dir, '.' + target + '.' + id(n + 1, 'bc') + '.tmp')
  fs.writeFileSync(file, bytes)
  return file
}

describe('recovery record index', () => {
  it('finishes an interrupted identical receipt backup before scanning the index', async () => {
    const root = fixture()
    const record = video(1)
    const file = put(root, record)
    const pending = stage(root, 1, JSON.stringify(record), true)
    const backup = path.join(path.dirname(file), '.' + path.basename(file) + '.bak')
    fs.linkSync(pending, backup)
    const index = await readRecoveryIndex(root, owner, current)
    expect(index.byId.get(record.deliveryId)).toEqual(record)
    expect(fs.lstatSync(backup).nlink).toBe(1)
    expect(fs.existsSync(pending)).toBe(false)
    await files.writeRecoveryJson(file, fs.readFileSync(file), { ...record, revision: 2 }, current)
    expect((await readRecoveryIndex(root, owner, current)).byId.get(record.deliveryId)?.revision).toBe(2)
  })

  it('preserves a two-name backup that differs from the current receipt', async () => {
    const root = fixture()
    const file = put(root, video(1))
    const pending = stage(root, 1, JSON.stringify({ ...video(1), taskId: 'other' }), true)
    const backup = path.join(path.dirname(file), '.' + path.basename(file) + '.bak')
    fs.linkSync(pending, backup)
    await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
    expect(fs.lstatSync(backup).nlink).toBe(2)
    expect(fs.existsSync(pending)).toBe(true)
  })

  it('derives the shard from the exact lowercase v4 id and rejects arbitrary path components', () => {
    const root = fixture()
    expect(recoveryRecordPath(root, id(1))).toBe(path.join(root, 'records', 'ae', id(1) + '.json'))
    expect(() => recoveryRecordPath(root, id(1).toUpperCase())).toThrow()
    expect(() => recoveryRecordPath('relative', id(1))).toThrow()
    fc.assert(fc.property(fc.string(), (suffix) => {
      expect(() => recoveryRecordPath(root, id(1) + '/' + suffix)).toThrow()
    }))
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('distinguishes an empty scan from a missing or untrusted directory', async () => {
    const root = fixture()
    await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
    const records = path.join(root, 'records')
    fs.mkdirSync(records)
    const empty = await readRecoveryIndex(root, owner, current)
    expect(empty.byId.size).toBe(0)
    expect(empty.hasUncommittedRecords).toBe(false)
    await expect(readRecoveryIndex(root, { ...owner, userId: '01' }, current)).rejects.toThrow()
    fs.symlinkSync(fixture(), path.join(records, 'ae'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
  })

  it('ignores interrupted writes beside a valid receipt without adopting or deleting staged bytes', async () => {
    const root = fixture()
    const staged = stage(root, 1, JSON.stringify(video(2)))
    const primary = put(root, video(1))
    const backup = stage(root, 1, '{', true)
    const before = fs.readdirSync(path.dirname(primary))
    const index = await readRecoveryIndex(root, owner, current)
    expect(index.hasUncommittedRecords).toBe(false)
    expect([...index.byId.values()]).toEqual([video(1)])
    expect(index.byTask.has('task-2')).toBe(false)
    expect(index.byRequest.has('canvas-run:2')).toBe(false)
    expect(fs.readdirSync(path.dirname(primary))).toEqual(before)
    expect(fs.readFileSync(staged, 'utf8')).toBe(JSON.stringify(video(2)))
    expect(fs.readFileSync(backup, 'utf8')).toBe('{')
  })

  it('marks an orphaned primary or backup stage as unresolved while keeping other committed records usable', async () => {
    for (const backup of [false, true]) {
      const root = fixture()
      const staged = stage(root, 1, backup ? '' : JSON.stringify(video(1)), backup)
      const first = await readRecoveryIndex(root, owner, current)
      expect(first.hasUncommittedRecords).toBe(true)
      expect(first.byId.size).toBe(0)
      expect(first.byTask.size).toBe(0)
      expect(first.byRequest.size).toBe(0)
      put(root, video(2, 'aa'))
      put(root, video(3, 'ff'))
      const later = await readRecoveryIndex(root, owner, current)
      expect(later.hasUncommittedRecords).toBe(true)
      expect(later.byId.size).toBe(2)
      expect(later.byTask.get('task-2')).toEqual(video(2, 'aa'))
      expect(later.byTask.has('task-1')).toBe(false)
      expect(fs.existsSync(staged)).toBe(true)
    }
  })

  it('never relaxes path, link, size or naming checks for a staged file', async () => {
    for (const corrupt of [
      (file: string) => fs.writeFileSync(file, Buffer.alloc(64 * 1024 + 1)),
      (file: string) => fs.linkSync(file, path.join(fixture(), 'linked')),
      (file: string) => fs.renameSync(file, file.replace(id(1), id(1, 'ab'))),
      (file: string) => fs.renameSync(file, file.replace(id(2, 'bc'), id(2, 'bc').replace('460d', '560d'))),
      (file: string) => fs.renameSync(file, file.replace('.json.', '.json.bak.')),
      (file: string) => fs.renameSync(file, file + '.tmp'),
      (file: string) => {
        fs.unlinkSync(file)
        fs.mkdirSync(file)
      },
    ]) {
      const root = fixture()
      put(root, video(1))
      corrupt(stage(root, 1, ''))
      await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
    }
  })

  it('quarantines an interrupted two-link publication even when both names are exact', async () => {
    const root = fixture()
    const staged = stage(root, 1, JSON.stringify(video(1)))
    const final = path.join(path.dirname(staged), id(1) + '.json')
    fs.linkSync(staged, final)
    await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
    expect(fs.lstatSync(final).nlink).toBe(2)
  })

  it('indexes every receipt beyond 101 in one shard and keeps the first delivery in every lookup', async () => {
    const root = fixture()
    for (let n = 1; n <= 108; n += 1) put(root, video(n))
    put(root, video(109, 'ff'))
    put(root, image(110))
    const index = await readRecoveryIndex(root, owner, current)
    expect(index.byId.size).toBe(110)
    expect(index.byTask.size).toBe(109)
    expect(index.byRequest.size).toBe(109)
    expect(index.byImage.size).toBe(1)
    expect(index.byId.get(id(1))).toEqual(video(1))
    expect(index.byTask.get('task-1')).toBe(index.byId.get(id(1)))
    expect(index.byRequest.get('canvas-run:1')).toEqual([video(1)])
    expect(index.byTask.get('task-109')).toEqual(video(109, 'ff'))
    expect(index.byImage.get(digest)).toEqual(image(110))
  })

  it('preserves raw request aliases across sources and projects including unconfirmed requests', async () => {
    const root = fixture()
    const requestId = '__proto__'
    const one = { ...video(1), requestId }
    const two = { ...video(2), requestId, projectId: null, taskId: null, reason: 'unconfirmed' as const }
    const three = { ...video(3), requestId, source: 'chat-video' as const }
    for (const entry of [one, two, three]) put(root, entry)
    const index = await readRecoveryIndex(root, owner, current)
    expect(index.byRequest.size).toBe(1)
    expect(index.byRequest.get(requestId)).toHaveLength(3)
    expect(index.byRequest.get(requestId)).toEqual(expect.arrayContaining([one, two, three]))
    expect(index.byTask.size).toBe(2)
  })

  it('refuses duplicate task ids, scoped request aliases and image digests across shards', async () => {
    for (const [one, two] of [
      [video(1), { ...video(2, '03'), taskId: 'task-1', source: 'chat-video' }],
      [video(1), { ...video(2, '03'), requestId: 'canvas-run:1' }],
      [image(1), { ...image(2), deliveryId: id(2, '03') }],
    ] as const) {
      const root = fixture()
      put(root, one)
      put(root, two)
      await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
    }
  })

  it('accepts only the exact interrupted copy or the preceding valid revision backed by a primary', async () => {
    const root = fixture()
    const prior = video(1)
    const backup = put(root, prior, true)
    await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
    put(root, prior)
    expect((await readRecoveryIndex(root, owner, current)).byId.size).toBe(1)
    const entry = { ...prior, revision: 2 }
    put(root, entry)
    expect((await readRecoveryIndex(root, owner, current)).byTask.get('task-1')).toEqual(entry)
    for (const bad of [
      'not-json', JSON.stringify(entry, null, 2), JSON.stringify({ ...prior, revision: 3 }),
      JSON.stringify({ ...prior, userId: '24' }), JSON.stringify(video(2)), JSON.stringify({ ...prior, extra: true }),
    ]) {
      fs.writeFileSync(backup, bad)
      await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
    }
  })

  it('refuses unknown entries, wrong shards, bad identities, corrupt bytes and extra hard links', async () => {
    for (const corrupt of [
      (file: string) => fs.writeFileSync(path.join(path.dirname(file), 'extra.tmp'), ''),
      (file: string) => fs.mkdirSync(path.join(path.dirname(path.dirname(file)), 'AE!')),
      (file: string) => fs.renameSync(path.dirname(file), path.join(path.dirname(path.dirname(file)), 'ff')),
      (file: string) => fs.writeFileSync(file, JSON.stringify(video(2))),
      (file: string) => fs.writeFileSync(file, JSON.stringify({ ...video(1), siteId: 'solov-api' })),
      (file: string) => fs.writeFileSync(file, '{'),
      (file: string) => fs.writeFileSync(file, Buffer.alloc(64 * 1024 + 1)),
      (file: string) => fs.linkSync(file, path.join(path.dirname(path.dirname(path.dirname(file))), 'outside')),
    ]) {
      const root = fixture()
      corrupt(put(root, video(1)))
      await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
    }
  })

  it('discards the entire scan on a session switch even if the owner returns before the next read', async () => {
    const root = fixture()
    put(root, video(1))
    let sessionRevision = 1
    const scan = readRecoveryIndex(root, owner, () => {
      if (sessionRevision !== 1) throw new Error('expired')
    })
    sessionRevision += 2
    await expect(scan).rejects.toThrow('expired')
    expect((await readRecoveryIndex(root, owner, current)).byId.size).toBe(1)
  })

  it('stops before reading another receipt if the first read outlives its session', async () => {
    const root = fixture()
    put(root, video(1))
    put(root, video(2))
    const read = files.readRecoveryFile
    let expired = false
    const reads = vi.spyOn(files, 'readRecoveryFile').mockImplementationOnce(async (file, limit) => {
      const raw = await read(file, limit)
      expired = true
      return raw
    })
    await expect(readRecoveryIndex(root, owner, () => {
      if (expired) throw new Error('expired')
    })).rejects.toThrow('expired')
    expect(reads).toHaveBeenCalledTimes(1)
    expect(reads).toHaveBeenCalledWith(expect.any(String), 64 * 1024)
  })

  it('will not certify a scan if a shard changes after it was opened', async () => {
    const root = fixture()
    const dir = path.dirname(put(root, video(1)))
    const read = files.readRecoveryFile
    vi.spyOn(files, 'readRecoveryFile').mockImplementationOnce(async (file, limit) => {
      const raw = await read(file, limit)
      fs.utimesSync(dir, 1, 1)
      return raw
    })
    await expect(readRecoveryIndex(root, owner, current)).rejects.toThrow()
  })
})
