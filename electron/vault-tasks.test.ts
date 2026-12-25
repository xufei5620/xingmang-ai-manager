import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAXIMUM_VIDEO_TASKS } from './ai-video-task-store'
import * as bounded from './bounded-file'
import { accountRealms, type AccountRealmId } from './realm-account'
import type { VaultContext } from './vault-context'
import { inspectVaultTasks } from './vault-tasks'

let root: string
const canvas = 'canvas-video-tasks'
const chat = 'chat-video-tasks'
const images = 'ai-unsaved-images'
const table = 'video-tasks.json'
const date = '2026-08-14T00:00:00.000Z'
const task = {
  version: 2, userId: 7, taskId: 'private-task', requestId: 'private-request', createdAt: date,
  group: 'private-group', model: 'private-model', prompt: 'secret https://example.invalid/private',
}
const state = { version: 2, userId: 7, tasks: [task] }
const jpeg = Buffer.from('ffd8ffe00002ffd9', 'hex')

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-vault-tasks-')))
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

function context(realmId: AccountRealmId = 'xm-account', userId = '7'): VaultContext {
  const { siteId, origin } = accountRealms[realmId]
  return {
    userData: root, legacyOutputRoot: path.join(root, 'unused'),
    identity: { siteId, realmId, userId, accountOrigin: origin, sessionRevision: 1 },
    assertCurrent() {},
  }
}

function seed(source: string, data: unknown, name = table, base = root, user = 7): string {
  const dir = path.join(base, source, 'user-' + user)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data))
  return file
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function snapshot() {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
    const file = path.join(root, name)
    const stats = fs.lstatSync(file)
    return [name, stats.mtimeMs, stats.isFile() ? digest(fs.readFileSync(file)) : null]
  })
}

describe('legacy task vault', () => {
  it('keeps new or cleared accounts empty and flags a missing table without restoring backups', async () => {
    await expect(inspectVaultTasks(context())).resolves.toEqual([])
    expect(fs.readdirSync(root)).toEqual([])
    seed(canvas, { ...state, tasks: [] })
    seed(chat, state, 'video-tasks.json.corrupt-1-old.bak')
    const before = snapshot()
    const open = vi.spyOn(fs.promises, 'open')
    expect(await inspectVaultTasks(context())).toMatchObject([{ state: 'missing' }])
    expect(open.mock.calls.map(([file]) => path.basename(String(file)))).toEqual([table])
    expect(snapshot()).toEqual(before)
  })

  it('distinguishes classic task states without showing raw fields or touching missing projects', async () => {
    seed(canvas, { version: 1, userId: 7, tasks: [{ ...task, version: 1, projectId: '11111111-1111-4111-8111-111111111111' }] })
    seed(chat, {
      ...state,
      finished: [{ requestId: 'private-r', taskId: 'private-t', assetId: 'Z'.repeat(43), finishedAt: date }],
      unconfirmed: [{ requestId: 'private-u', submittedAt: date }],
    })
    const before = snapshot()
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network request'))
    const entries = await inspectVaultTasks(context())
    expect(entries).toHaveLength(4)
    expect(new Set(entries.map((row) => row.id)).size).toBe(4)
    expect(entries.every((row) => row.kind === 'task' && row.state === 'ready' && /^[a-f0-9]{32}$/.test(row.id))).toBe(true)
    expect(entries.map((row) => row.preview)).toEqual([
      expect.stringContaining('待核对'), expect.stringContaining('待核对'),
      expect.stringContaining('完成'), expect.stringContaining('未确认'),
    ])
    expect(JSON.stringify(entries)).not.toMatch(/private|secret|https:|11111111-|ZZZZZZZZ|user-7|video-tasks/)
    expect(await inspectVaultTasks(context())).toEqual(entries)
    expect(snapshot()).toEqual(before)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('preserves broken tables and individual placeholders across repeated reads without a backup', async () => {
    const files = [
      seed(canvas, '{bad'),
      seed(chat, { ...state, tasks: [task, null, { ...task, userId: 8 }, { ...task, runId: 'partial' }], finished: [false] }),
    ]
    for (const file of files) fs.chmodSync(file, 0o444)
    try {
      const before = snapshot()
      const rename = vi.spyOn(fs.promises, 'rename')
      const entries = await inspectVaultTasks(context())
      expect(entries.map((row) => row.state)).toEqual(['damaged', 'ready', 'damaged', 'damaged', 'damaged', 'damaged'])
      expect(new Set(entries.map((row) => row.id)).size).toBe(entries.length)
      expect(await inspectVaultTasks(context())).toEqual(entries)
      expect(rename).not.toHaveBeenCalled()
      expect(snapshot()).toEqual(before)
    } finally {
      for (const file of files) fs.chmodSync(file, 0o600)
    }
  })

  it('reads only this user and realm, even for the same numeric ID and the old xm site alias', async () => {
    const api = path.join(root, 'realms', 'api-account')
    const here = seed(canvas, state)
    const there = seed(chat, { ...state, siteId: 'solov-api' }, table, api)
    seed(chat, { ...state, userId: 8 }, table, root, 8)
    seed(images, jpeg, digest(jpeg) + '.jpg', api, 8)
    const open = vi.spyOn(fs.promises, 'open')
    const xm = context()
    const a = await inspectVaultTasks({ ...xm, identity: { ...xm.identity, siteId: 'sub2api' } })
    const b = await inspectVaultTasks(context('api-account'))
    expect(open.mock.calls.map(([file]) => String(file))).toEqual([here, there])
    expect(a).toMatchObject([{ state: 'ready' }])
    expect(b).toMatchObject([{ state: 'ready' }])
    expect(a[0].id).not.toBe(b[0].id)
    await expect(inspectVaultTasks(context('xm-account', '07'))).rejects.toThrow()
    await expect(inspectVaultTasks({ ...xm, identity: { ...xm.identity, siteId: 'solov-api' } })).rejects.toThrow()
    await expect(inspectVaultTasks({ ...xm, userData: api })).rejects.toThrow()
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('treats cross-account, oversized and unsupported tables as unreadable', async () => {
    for (const value of [
      { ...state, userId: 8 }, { ...state, siteId: 'solov-api' }, { ...state, version: 99 },
      { ...state, accessToken: 'private-value' }, { ...state, tasks: [{ ...task, realmId: 'api-account' }] },
      { ...state, tasks: Array(MAXIMUM_VIDEO_TASKS + 1).fill(task) }, ' '.repeat(2 * 1024 * 1024 + 1),
    ]) {
      seed(canvas, value)
      expect(await inspectVaultTasks(context())).toMatchObject([{ state: 'damaged' }])
    }
  })

  it('checks real image type and digest in the sole stash directory and never flushes a file', async () => {
    const name = digest(jpeg) + '.jpg'
    seed(images, jpeg, name)
    seed(images, jpeg, digest(jpeg) + '.png')
    seed(images, jpeg, 'f'.repeat(64) + '.jpg')
    const junk = Buffer.from('private-invalid-image')
    seed(images, junk, digest(junk) + '.jpg')
    seed(images, jpeg, 'ignored.jpg')
    seed(images, jpeg, name, path.join(root, images, 'user-7'))
    const before = snapshot()
    const entries = await inspectVaultTasks(context())
    expect(entries.map((row) => row.state).sort()).toEqual(['damaged', 'damaged', 'damaged', 'ready'])
    expect(entries.find((row) => row.state === 'ready')?.preview).toContain('JPG')
    expect(JSON.stringify(entries)).not.toContain(digest(jpeg))
    expect(await inspectVaultTasks(context())).toEqual(entries)
    expect(snapshot()).toEqual(before)
  })

  it('rejects redirected user directories and hard linked files before opening them', async () => {
    const target = seed(canvas, state, table, root, 8)
    fs.symlinkSync(path.dirname(target), path.join(root, canvas, 'user-7'), process.platform === 'win32' ? 'junction' : 'dir')
    const hardLink = seed(chat, state)
    fs.linkSync(hardLink, path.join(root, 'extra'))
    const open = vi.spyOn(fs.promises, 'open')
    expect(await inspectVaultTasks(context())).toMatchObject([{ state: 'damaged' }, { state: 'damaged' }])
    expect(open).not.toHaveBeenCalled()
  })

  it('drops late results and stops before opening the next table when the lease changes', async () => {
    seed(canvas, state)
    seed(chat, state)
    let current = true
    const read = bounded.readBoundedFile
    const reads = vi.spyOn(bounded, 'readBoundedFile').mockImplementation(async (...args) => {
      const result = await read(...args)
      current = false
      return result
    })
    await expect(inspectVaultTasks({ ...context(), assertCurrent() { if (!current) throw new Error('stale') } })).rejects.toThrow('stale')
    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('never returns untrusted free text with random inputs', async () => {
    await fc.assert(fc.asyncProperty(fc.string(), async (text) => {
      seed(canvas, { ...state, tasks: [{ ...task, prompt: 'private-' + text, model: 'private-' + text }] })
      expect(JSON.stringify(await inspectVaultTasks(context()))).not.toContain('private-')
    }), { numRuns: 12 })
  })
})
