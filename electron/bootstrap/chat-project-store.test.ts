import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { isStringArray } from '../input-guards'
import { setRelocatedFolderPolicy } from '../relocated-folders'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createChatProjectStore } from './chat-project-store'

const xm: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const api: UiAccountLease = { ...xm, siteId: 'api' }
const envelope = { version: 1, siteId: 'xm', userId: 7, projects: ['first'] }
const roots: string[] = []

function decode(value: unknown): string[] {
  if (!isStringArray(value) || value.includes('invalid')) throw new Error('项目设置无效')
  return value
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-projects-')))
  roots.push(root)
  const data = path.join(root, 'data')
  const open = () => createChatProjectStore(data, decode, () => [])
  const store = open()
  const folder = path.join(data, 'native-chat', 'v1', 'xm', 'user-7')
  const file = path.join(folder, 'projects.json')
  const add = (value: string, lease = xm) => store.update(lease, draft => draft.push(value), () => {})
  return { root, data, folder, file, open, store, add }
}

afterEach(() => {
  setRelocatedFolderPolicy(null)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('chat project preferences', () => {
  it('creates nothing for reads or invalid leases and isolates owners across restarts', async () => {
    const { store, open, data, file, add } = fixture()
    expect(() => createChatProjectStore('relative', decode, () => [])).toThrow()
    expect(await store.read(xm)).toEqual([])
    for (const lease of [
      { ...xm, userId: 0 }, { ...xm, userId: Number.MAX_SAFE_INTEGER + 1 }, { ...xm, sessionRevision: -1 },
    ]) await expect(add('never', lease)).rejects.toThrow()
    // @ts-expect-error Site names are part of the account path and must be checked at runtime.
    await expect(add('never', { ...xm, siteId: '../api' })).rejects.toThrow()
    expect(fs.existsSync(data)).toBe(false)
    const owner = { ...xm }
    const pending = add('first', owner)
    owner.siteId = 'api'
    await pending
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toStrictEqual(envelope)
    expect(await open().read({ ...xm, sessionRevision: 2 })).toEqual(['first'])
    expect(await store.read(api)).toEqual([])
    expect(await store.read({ ...xm, userId: 8 })).toEqual([])
  })

  it('does not stage the draft if its account changed during the edit', async () => {
    const { store, data } = fixture()
    let current = true
    const switched = new Error('账号已变化')
    await expect(store.update(xm, draft => {
      draft.push('stale')
      current = false
    }, () => {
      if (!current) throw switched
    })).rejects.toBe(switched)
    expect(fs.existsSync(data)).toBe(false)
  })

  it('serializes whole transactions across instances and recovers after a rejected draft', async () => {
    const { add, store, open } = fixture()
    const writes = [
      add('first'),
      expect(add('invalid')).rejects.toThrow(),
      open().update(xm, draft => draft.push('second'), () => {}),
    ]
    const pendingRead = store.read(xm)
    await Promise.all(writes)
    expect(await pendingRead).toEqual(['first', 'second'])
    expect(await open().read(xm)).toEqual(['first', 'second'])
  })

  it('leaves the original intact for unreadable, newer, malformed or oversized files', async () => {
    const { folder, file, store, add } = fixture()
    fs.mkdirSync(folder, { recursive: true })
    const invalidUtf8 = Buffer.from(JSON.stringify(envelope))
    invalidUtf8[invalidUtf8.indexOf('first')] = 0xff
    for (const raw of [
      '{broken', '', 'null', JSON.stringify({ ...envelope, version: 2 }), JSON.stringify({ ...envelope, siteId: 'api' }),
      JSON.stringify(envelope).replace('{"version":1', '{"version":2,"version":1'),
      JSON.stringify({ ...envelope, projects: [42] }), JSON.stringify({ ...envelope, unknown: true }),
      invalidUtf8, JSON.stringify({ ...envelope, projects: ['a'.repeat(4 * 1024 * 1024)] }),
    ]) {
      fs.writeFileSync(file, raw)
      await expect(store.read(xm)).rejects.toThrow()
      await expect(add('never')).rejects.toThrow()
      expect(fs.readFileSync(file).equals(Buffer.from(raw))).toBe(true)
    }
    expect(fs.readdirSync(folder)).toEqual(['projects.json'])
  })

  it('never reads or replaces another user’s preferences with random inputs', async () => {
    const { folder, file, store, add } = fixture()
    fs.mkdirSync(folder, { recursive: true })
    await fc.assert(fc.asyncProperty(fc.integer({ min: 8 }), fc.string(), async (userId, value) => {
      const original = JSON.stringify({ ...envelope, userId, projects: [value] })
      fs.writeFileSync(file, original)
      await expect(store.read(xm)).rejects.toThrow()
      await expect(add('never')).rejects.toThrow()
      expect(fs.readFileSync(file, 'utf8')).toBe(original)
    }), { numRuns: 12 })
  })

  it('rejects oversized drafts by UTF-8 bytes and rechecks the lease before the rename', async () => {
    const { folder, file, add, store } = fixture()
    await add('first')
    const original = fs.readFileSync(file, 'utf8')
    await expect(add('大'.repeat(1_500_000))).rejects.toThrow()
    await expect(store.update(xm, draft => draft.push('late'), () => {
      if (fs.readdirSync(folder).some(name => name.endsWith('.tmp'))) throw new Error('账号已变化')
    })).rejects.toThrow()
    expect(fs.readdirSync(folder)).toEqual(['projects.json'])
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('does not replace a file created or edited while a transaction is pending', async () => {
    const { folder, file, store } = fixture()
    fs.mkdirSync(folder, { recursive: true })
    for (const value of ['created', 'edited']) {
      const external = JSON.stringify({ ...envelope, projects: [value] })
      await expect(store.update(xm, draft => {
        draft.push('late')
        fs.writeFileSync(file, external)
      }, () => {})).rejects.toThrow()
      expect(fs.readFileSync(file, 'utf8')).toBe(external)
    }
  })

  it('rejects hard links and private junctions even when the home may be relocated', async () => {
    const { root, folder, file, add, store } = fixture()
    await add('first')
    const linked = path.join(root, 'linked')
    fs.linkSync(file, linked)
    await expect(store.read(xm)).rejects.toThrow()
    await expect(add('never')).rejects.toThrow()
    expect(JSON.parse(fs.readFileSync(linked, 'utf8'))).toEqual(envelope)
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(path.dirname(path.dirname(folder)), 'api'), 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    await expect(store.read(api)).rejects.toThrow()
    await expect(add('never', api)).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual([])
  })
})
