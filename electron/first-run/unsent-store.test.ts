import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setRelocatedFolderPolicy } from '../relocated-folders'
import { createFirstRunUnsentStore } from './unsent-store'

const owner = { siteId: 'xm', userId: 7 } as const
const first = 'pending-11111111-1111-4111-8111-111111111111'
const second = 'pending-22222222-2222-4222-8222-222222222222'
let root: string

function folder(): string {
  return path.join(root, 'first-run', 'unsent', 'xm', 'user-7')
}

function draft(text: string) {
  return { text, skillIds: ['周报整理'], folderId: 'folder-1' }
}

beforeEach(() => { root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-unsent-')) })
afterEach(() => {
  setRelocatedFolderPolicy(null)
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('messages waiting for an install', () => {
  it('come back after a restart, oldest first, and only for the same account', async () => {
    const store = createFirstRunUnsentStore(root)
    await store.keep(owner, first, draft('第一句'))
    fs.utimesSync(path.join(folder(), `${first}.json`), 1, 1)
    await store.keep(owner, second, draft('第二句'))
    expect(store.isKept(owner, second)).toBe(true)
    const next = createFirstRunUnsentStore(root)
    expect(await next.read(owner)).toEqual([{ id: first, ...draft('第一句') }, { id: second, ...draft('第二句') }])
    expect(await next.read({ siteId: 'xm', userId: 8 })).toEqual([])
    expect(await next.read({ siteId: 'api', userId: 7 } as never)).toEqual([])
  })

  it('come back within one run after signing out, with the newest words', async () => {
    const store = createFirstRunUnsentStore(root)
    await store.keep(owner, first, draft('旧的'))
    void store.keep(owner, first, draft('新的'))
    expect((await store.read(owner)).map(({ text }) => text)).toEqual(['新的'])
    expect(await store.drop(owner, first)).toBe(true)
    expect(await store.read(owner)).toEqual([])
    expect(fs.readdirSync(folder())).toEqual([])
  })

  it('leave nothing that could return when the file cannot be deleted, only replaced', async () => {
    await createFirstRunUnsentStore(root).keep(owner, first, draft('发过的'))
    vi.spyOn(fs.promises, 'rm').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    expect(await createFirstRunUnsentStore(root).drop(owner, first)).toBe(true)
    vi.restoreAllMocks()
    expect(await createFirstRunUnsentStore(root).read(owner)).toEqual([])
    expect(fs.readdirSync(folder())).toEqual([])
  })

  it('say so when they could be neither deleted nor replaced, and go on leaving', async () => {
    const store = createFirstRunUnsentStore(root)
    await store.keep(owner, first, draft('还没发'))
    const busy = Object.assign(new Error('busy'), { code: 'EIO' })
    vi.spyOn(fs.promises, 'rm').mockRejectedValue(busy)
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(busy)
    expect(await store.drop(owner, first)).toBe(false)
    vi.restoreAllMocks()
    await store.flush()
    expect(await createFirstRunUnsentStore(root).read(owner)).toEqual([])
  })

  it('are not called kept while they could not be written', async () => {
    fs.writeFileSync(path.join(root, 'first-run'), '占着位置')
    const store = createFirstRunUnsentStore(root)
    await store.keep(owner, first, draft('写不进去'))
    expect(store.isKept(owner, first)).toBe(false)
    fs.rmSync(path.join(root, 'first-run'))
    await store.flush()
    expect(store.isKept(owner, first)).toBe(true)
  })

  it('skip damaged files and clear away half a write, without touching anything else', async () => {
    await createFirstRunUnsentStore(root).keep(owner, first, draft('好的'))
    const leftover = `.${second}.json.33333333-3333-4333-8333-333333333333.tmp`
    fs.writeFileSync(path.join(folder(), leftover), '{"vers')
    fs.writeFileSync(path.join(folder(), `${second}.json`), '{"version":1,"draft":{"text":5}}')
    fs.writeFileSync(path.join(folder(), '别的.txt'), 'x')
    expect((await createFirstRunUnsentStore(root).read(owner)).map(({ text }) => text)).toEqual(['好的'])
    expect(fs.readdirSync(folder()).sort()).toEqual([`${first}.json`, `${second}.json`, '别的.txt'].sort())
  })

  it('refuse a name that is not one of their own', async () => {
    await expect(createFirstRunUnsentStore(root).keep(owner, '../../x', draft('x'))).rejects.toThrow('invalid message id')
  })

  // 「C 盘搬家」：用户文件夹整个搬到别的盘，原处留一个联接。写跟着去了，读和删不跟的话，这句永远发不出去。
  it('come back and can be let go when the user folder was moved to another drive', async () => {
    const moved = path.join(root, 'moved')
    const home = path.join(root, 'home')
    fs.mkdirSync(moved)
    fs.symlinkSync(moved, home, 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
    await createFirstRunUnsentStore(home).keep(owner, first, draft('还没发'))
    const next = createFirstRunUnsentStore(home)
    expect((await next.read(owner)).map(({ text }) => text)).toEqual(['还没发'])
    expect(await next.drop(owner, first)).toBe(true)
    expect(await createFirstRunUnsentStore(home).read(owner)).toEqual([])
  })

  it.runIf(process.platform !== 'win32')('are never read through a link', async () => {
    await createFirstRunUnsentStore(root).keep(owner, first, draft('好的'))
    const elsewhere = path.join(root, 'elsewhere.json')
    fs.renameSync(path.join(folder(), `${first}.json`), elsewhere)
    fs.symlinkSync(elsewhere, path.join(folder(), `${first}.json`))
    expect(await createFirstRunUnsentStore(root).read(owner)).toEqual([])
  })
})
