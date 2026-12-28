import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setRelocatedFolderPolicy } from '../relocated-folders'
import * as safeData from '../safe-local-data'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createChatReadStore } from './chat-read-store'

const xm: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const api: UiAccountLease = { ...xm, siteId: 'api' }
const other = { ...xm, userId: 8 }
const earlier = '2026-12-28T08:00:00.000Z'
const later = '2026-12-28T08:00:00.001Z'
const check = () => {}
const roots: string[] = []

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-chat-read-'))
  roots.push(root)
  const directory = path.join(root, 'data')
  const open = () => createChatReadStore(directory)
  const file = (lease: UiAccountLease) => path.join(directory, 'native-chat', 'v1', lease.siteId, 'user-' + lease.userId, 'read-times.json')
  const store = open()
  const save = (lease = xm) => store.acknowledge(lease, 'chat-1', null, earlier, check)
  return { root, directory, open, file, current: file(xm), store, save }
}

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('local chat read and reply times', () => {
  it('binds a completion to the local turn without rewriting old rows or accepting a different turn', async () => {
    const { store, save, open, current } = fixture()
    await save()
    const legacy = fs.readFileSync(current)
    await store.appendAnswer(xm, 'chat-2', later, check, 'turn-two')
    expect(fs.readFileSync(current + '.bak')).toEqual(legacy)
    const snapshot = await open().read(xm)
    expect(snapshot.get('chat-1')).toStrictEqual({ readAt: earlier })
    expect(snapshot.get('chat-2')).toStrictEqual({ answeredAt: later, turnId: 'turn-two' })
    expect(await store.acknowledge(xm, 'chat-2', later, later, check, row => row?.turnId === 'turn-three')).toBe(false)
    expect(await store.acknowledge(xm, 'chat-2', later, later, check, row => row?.turnId === 'turn-two')).toBe(true)
    expect((await open().read(xm)).get('chat-2')).toStrictEqual({ answeredAt: later, readAt: later, turnId: 'turn-two' })
    await expect(store.appendAnswer(xm, 'chat-2', later, check, '../bad')).rejects.toThrow()
  })

  it('leaves new accounts untouched and keeps sites and users separate across restarts and sign-ins', async () => {
    const { directory, store, open, current } = fixture()
    expect(await store.read(xm)).toStrictEqual(new Map())
    expect(fs.existsSync(directory)).toBe(false)
    const owner = { ...xm }
    const saving = store.appendAnswer(owner, 'chat-1', earlier, check)
    owner.userId = other.userId
    await saving
    expect(await open().read({ ...xm, sessionRevision: 99 })).toStrictEqual(new Map([['chat-1', { answeredAt: earlier }]]))
    expect(await store.read(api)).toStrictEqual(new Map())
    expect(await store.read(other)).toStrictEqual(new Map())
    expect(fs.readFileSync(current, 'utf8')).not.toContain('sessionRevision')
  })

  it('serializes across instances and never acknowledges an answer that the reader did not observe', async () => {
    const { open, store, directory } = fixture()
    const second = open()
    const stale = new Error('switched')
    expect(await store.acknowledge(xm, 'chat-1', earlier, later, check)).toBe(false)
    expect(fs.existsSync(directory)).toBe(false)
    const [, , , accepted, , snapshot] = await Promise.all([
      store.acknowledge(xm, 'chat-1', null, earlier, check),
      expect(second.appendAnswer(xm, 'chat-2', earlier, () => { throw stale })).rejects.toBe(stale),
      second.appendAnswer(xm, 'chat-1', later, check),
      store.acknowledge(xm, 'chat-1', null, later, check),
      second.appendAnswer(xm, 'chat-3', earlier, check),
      store.read(xm),
    ])
    expect(accepted).toBe(false)
    expect(snapshot.get('chat-1')).toStrictEqual({ readAt: earlier, answeredAt: later })
    expect(snapshot.has('chat-2')).toBe(false)
    expect(snapshot.get('chat-3')).toStrictEqual({ answeredAt: earlier })
    const write = vi.spyOn(safeData, 'writeAtomicSafeUtf8File')
    expect(await second.acknowledge(xm, 'chat-1', earlier, later, check)).toBe(false)
    expect(write).not.toHaveBeenCalled()
  })

  it('orders replies after both prior times when the clock stalls or moves backwards', async () => {
    const { store, open } = fixture()
    const third = '2026-12-28T08:00:00.002Z'
    const fourth = '2026-12-28T08:00:00.003Z'
    const fifth = '2026-12-28T08:00:00.004Z'
    await store.acknowledge(xm, 'chat-1', null, later, check)
    await store.appendAnswer(xm, 'chat-1', later, check)
    await store.appendAnswer(xm, 'chat-1', earlier, check)
    expect((await open().read(xm)).get('chat-1')).toStrictEqual({ readAt: later, answeredAt: fourth })
    expect(await store.acknowledge(xm, 'chat-1', third, fifth, check)).toBe(false)
    expect(await store.acknowledge(xm, 'chat-1', fourth, earlier, check)).toBe(true)
    expect((await store.read(xm)).get('chat-1')).toStrictEqual({ readAt: fourth, answeredAt: fourth })
    expect(await store.acknowledge(xm, 'chat-1', fourth, fifth, check)).toBe(true)
    const write = vi.spyOn(safeData, 'writeAtomicSafeUtf8File')
    expect(await store.acknowledge(xm, 'chat-1', fourth, earlier, check)).toBe(true)
    expect(write).not.toHaveBeenCalled()
    expect((await open().read(xm)).get('chat-1')).toStrictEqual({ readAt: fifth, answeredAt: fourth })
  })

  it('rechecks the account when the temporary file is ready and rolls back a late account switch', async () => {
    const { current, store, save } = fixture()
    await save()
    const original = fs.readFileSync(current)
    const switched = new Error('switched')
    const write = safeData.writeAtomicSafeUtf8File
    let stage = 'initial'
    vi.spyOn(safeData, 'writeAtomicSafeUtf8File').mockImplementation(async (target, content, label, options) => {
      if (target === current) stage = 'staged'
      await write(target, content, label, options)
      if (target === current) stage = 'replaced'
    })
    for (const stop of ['staged', 'replaced']) {
      stage = 'initial'
      await expect(store.appendAnswer(xm, 'chat-1', later, () => {
        if (stage === stop) throw switched
      })).rejects.toBe(switched)
      expect(fs.readFileSync(current)).toEqual(original)
    }
    await store.appendAnswer(xm, 'chat-1', later, check)
    expect((await store.read(xm)).get('chat-1')).toStrictEqual({ readAt: earlier, answeredAt: later })
  })

  it('never overwrites a concurrent external change or leaks a native path or file content', async () => {
    const { current, store, save } = fixture()
    await save()
    const write = safeData.writeAtomicSafeUtf8File
    vi.spyOn(safeData, 'writeAtomicSafeUtf8File').mockImplementation(async (target, ...args) => {
      if (target === current) fs.writeFileSync(current, 'external edit')
      await write(target, ...args)
    })
    await expect(store.appendAnswer(xm, 'chat-1', later, check)).rejects.toThrow()
    await expect(store.read(xm)).rejects.toMatchObject({ message: expect.not.stringMatching(/external edit|read-times\.json/) })
    expect(fs.readFileSync(current, 'utf8')).toBe('external edit')
  })

  it('refuses corrupt, unknown, oversized and misplaced snapshots and keeps the original bytes', async () => {
    const { current, file, store, save } = fixture()
    await save()
    await save(other)
    const original = fs.readFileSync(current, 'utf8')
    for (const content of [
      '{bad', original.replace(earlier, later), original.replace('"version":1', '"version":2'),
      fs.readFileSync(file(other), 'utf8'), ' '.repeat(4 * 1024 * 1024 + 1),
    ]) {
      fs.writeFileSync(current, content)
      await expect(store.read(xm)).rejects.toThrow()
      await expect(store.appendAnswer(xm, 'chat-2', later, check)).rejects.toThrow()
      expect(fs.readFileSync(current, 'utf8') === content).toBe(true)
    }
  })

  it('reads over two thousand conversations in one bounded read and preserves them on update', async () => {
    const { current, open, save } = fixture()
    await save()
    const rows = Array.from({ length: 2_050 }, (_, i) => ['chat-' + i, earlier, null])
    const payload = { version: 1, siteId: xm.siteId, userId: xm.userId, rows }
    const checksum = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    const content = JSON.stringify({ ...payload, checksum }) + '\n'
    fs.writeFileSync(current, content)
    const read = vi.spyOn(safeData, 'readSafeUtf8File')
    const snapshot = await open().read(xm)
    expect(read).toHaveBeenCalledTimes(1)
    expect(snapshot.size).toBe(rows.length)
    expect(snapshot.get('chat-2049')).toStrictEqual({ readAt: earlier })
    await open().appendAnswer(xm, 'chat-2049', later, check)
    expect(fs.readFileSync(current + '.bak', 'utf8')).toBe(content)
    expect((await open().read(xm)).size).toBe(rows.length)
  })

  it('does not replace an unknown backup or treat an orphaned backup as a new account', async () => {
    const { current, store, save } = fixture()
    await save()
    const backup = current + '.bak'
    const original = fs.readFileSync(current)
    fs.writeFileSync(backup, 'unknown')
    await expect(store.appendAnswer(xm, 'chat-1', later, check)).rejects.toThrow()
    expect(fs.readFileSync(current)).toEqual(original)
    expect(fs.readFileSync(backup, 'utf8')).toBe('unknown')
    fs.unlinkSync(current)
    await expect(store.read(xm)).rejects.toThrow()
    await expect(save()).rejects.toThrow()
    expect(fs.existsSync(current)).toBe(false)
  })

  it('rejects invalid roots and a file in place of an account directory', async () => {
    const { root, file, store, save } = fixture()
    for (const directory of ['relative', path.parse(root).root, root + '/data/../other']) {
      expect(() => createChatReadStore(directory)).toThrow()
    }
    await save()
    fs.writeFileSync(path.dirname(file(other)), 'blocked')
    await expect(store.read(other)).rejects.toThrow()
    await expect(save(other)).rejects.toThrow()
    expect(fs.readFileSync(path.dirname(file(other)), 'utf8')).toBe('blocked')
  })

  it('refuses hard links and redirected private folders even when the home may be relocated', async () => {
    const { root, file, current, store, save } = fixture()
    await save()
    const original = fs.readFileSync(current)
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    const linked = path.join(outside, 'linked')
    fs.linkSync(current, linked)
    await expect(store.read(xm)).rejects.toThrow()
    await expect(store.acknowledge(xm, 'chat-1', null, later, check)).rejects.toThrow()
    expect(fs.readFileSync(linked)).toEqual(original)
    fs.symlinkSync(outside, path.dirname(path.dirname(file(api))), 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    await expect(store.read(api)).rejects.toThrow()
    await expect(save(api)).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual(['linked'])
  })

  it('rejects unsafe identifiers, invalid times and arbitrary path components before touching disk', async () => {
    const { directory, store, save } = fixture()
    for (const lease of [{ ...xm, userId: 0 }, { ...xm, userId: 1.5 }, { ...xm, sessionRevision: -1 }]) {
      await expect(save(lease)).rejects.toThrow()
    }
    // @ts-expect-error A hostile site must never participate in a path.
    await expect(save({ ...xm, siteId: '../xm' })).rejects.toThrow()
    for (const id of ['../chat', 'C:\\user', 'chat/1', 'c'.repeat(257)]) {
      await expect(store.acknowledge(xm, id, null, later, check)).rejects.toThrow()
    }
    for (const at of ['2026-02-31T08:00:00.000Z', '2026-12-28', 'not-a-time']) {
      await expect(store.appendAnswer(xm, 'chat', at, check)).rejects.toThrow()
      await expect(store.acknowledge(xm, 'chat', null, at, check)).rejects.toThrow()
      await expect(store.acknowledge(xm, 'chat', at, later, check)).rejects.toThrow()
    }
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 20 }), async field => {
      await expect(store.appendAnswer(xm, 'chat/' + field, later, check)).rejects.toThrow()
    }), { numRuns: 12 })
    expect(fs.existsSync(directory)).toBe(false)
  })
})
