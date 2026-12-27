import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { WorkbenchData, WorkbenchOwner } from './model'
import { createCodeWorkbenchStore } from './store'

const owner: WorkbenchOwner = { siteId: 'xm', userId: 7 }
const time = '2026-12-26T00:00:00.000Z'
let root: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-code-store-')))
})

afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true })
})

function data(name: string): WorkbenchData {
  return { projects: [{ projectId: name, path: path.join(root, name), lastUsedAt: time, conversations: [], layout: null, viewedChangeIds: [] }], tasks: [] }
}

function fileOf({ siteId, userId }: WorkbenchOwner = owner): string {
  return path.join(root, 'code-workbench', 'v1', siteId, `user-${userId}`, 'workspace.json')
}

describe('code workbench store', () => {
  it('keeps one file per account and starts empty', async () => {
    const store = createCodeWorkbenchStore(root)
    expect(await store.read(owner)).toEqual({ projects: [], tasks: [] })
    await store.write(owner, data('one'))
    expect(await createCodeWorkbenchStore(root).read(owner)).toEqual(data('one'))
    expect(await store.read({ siteId: 'api', userId: 7 })).toEqual({ projects: [], tasks: [] })
    expect(await store.read({ siteId: 'xm', userId: 8 })).toEqual({ projects: [], tasks: [] })
  })

  it('goes back to the previous save when the file is damaged, and keeps the damaged one aside', async () => {
    const store = createCodeWorkbenchStore(root)
    await store.write(owner, data('one'))
    await store.write(owner, data('two'))
    fs.writeFileSync(fileOf(), '{"projects":[')
    const reopened = createCodeWorkbenchStore(root)
    expect(await reopened.read(owner)).toEqual(data('one'))
    await reopened.write(owner, data('three'))
    expect(fs.readFileSync(`${fileOf()}.damaged`, 'utf8')).toBe('{"projects":[')
    expect(await createCodeWorkbenchStore(root).read(owner)).toEqual(data('three'))
  })

  it('does not take a file copied from another account', async () => {
    const store = createCodeWorkbenchStore(root)
    await store.write(owner, data('one'))
    const other: WorkbenchOwner = { siteId: 'xm', userId: 8 }
    fs.mkdirSync(path.dirname(fileOf(other)), { recursive: true })
    fs.copyFileSync(fileOf(), fileOf(other))
    expect(await store.read(other)).toEqual({ projects: [], tasks: [] })
  })

  it('leaves a file of a newer version alone', async () => {
    const store = createCodeWorkbenchStore(root)
    await store.write(owner, data('one'))
    const newer = JSON.stringify({ ...JSON.parse(fs.readFileSync(fileOf(), 'utf8')), version: 2 })
    fs.writeFileSync(fileOf(), newer)
    await expect(createCodeWorkbenchStore(root).read(owner)).rejects.toThrow('更新的版本')
    expect(fs.readFileSync(fileOf(), 'utf8')).toBe(newer)
  })

  it('refuses an account number that is not one, and a folder that points elsewhere', async () => {
    const store = createCodeWorkbenchStore(root)
    await expect(store.read({ siteId: 'xm', userId: -1 })).rejects.toThrow('缺少账号')
    await expect(store.read({ siteId: '..' as 'xm', userId: 7 })).rejects.toThrow('缺少账号')
    await store.write(owner, data('one'))
    const link = path.dirname(fileOf({ siteId: 'xm', userId: 8 }))
    fs.symlinkSync(path.dirname(fileOf()), link, 'junction')
    await expect(store.read({ siteId: 'xm', userId: 8 })).rejects.toThrow('联接')
    await expect(store.write({ siteId: 'xm', userId: 8 }, data('two'))).rejects.toThrow('联接')
    await fs.promises.unlink(link)
  })
})
