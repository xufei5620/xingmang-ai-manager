import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildWorkStorageKey,
  clearWorkStorage,
  deleteWorkStorage,
  measureWorkStorage,
  watchWorkStorage,
  workHost,
  workPartition,
  workStorageDirectory,
} from './work-storage'

const workId = `page-${'a'.repeat(24)}`

describe('work storage', () => {
  let root = ''
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-work-storage-')) })
  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  it('gives every account and every work its own place, always the same one, and names nobody', () => {
    const key = buildWorkStorageKey({ siteId: 'xm', userId: 7 }, workId)
    expect(key).toMatch(/^[0-9a-f]{32}$/)
    expect(buildWorkStorageKey({ siteId: 'xm', userId: 7 }, workId)).toBe(key)
    const others = [
      buildWorkStorageKey({ siteId: 'xm', userId: 8 }, workId),
      buildWorkStorageKey({ siteId: 'api', userId: 7 }, workId),
      buildWorkStorageKey({ siteId: 'xm', userId: 7 }, `page-${'b'.repeat(24)}`),
    ]
    expect(new Set([key, ...others]).size).toBe(4)
    expect(workPartition(key)).toBe(`persist:work-${key}`)
    expect(workHost(key)).toBe(`work-${key}.invalid`)
    for (const bad of ['', '../x', `${key}/..`, key.toUpperCase().replace(/^./, 'G')]) expect(() => workPartition(bad)).toThrow('格式错误')
  })

  it('empties the storage before deleting the folder and touches nothing else', async () => {
    const key = buildWorkStorageKey({ siteId: 'xm', userId: 7 }, workId)
    const other = workStorageDirectory(root, buildWorkStorageKey({ siteId: 'xm', userId: 8 }, workId))
    const steps: string[] = []
    const session = {
      clearStorageData: async () => { steps.push(`storage ${fs.existsSync(workStorageDirectory(root, key))}`) },
      clearCache: async () => { steps.push('cache') },
    }
    const open = vi.fn(() => session)
    // 从来没打开过的作品没有这个文件夹，不为了清它反而建一个出来。
    await clearWorkStorage(root, key, open)
    expect(open).not.toHaveBeenCalled()

    for (const directory of [workStorageDirectory(root, key), other]) {
      fs.mkdirSync(path.join(directory, 'Local Storage'), { recursive: true })
      fs.writeFileSync(path.join(directory, 'Local Storage', 'log'), 'milk')
    }
    await clearWorkStorage(root, key, open)
    expect(open).toHaveBeenCalledExactlyOnceWith(workPartition(key))
    expect(steps).toEqual(['storage true', 'cache'])
    expect(fs.existsSync(workStorageDirectory(root, key))).toBe(false)
    expect(fs.existsSync(path.join(other, 'Local Storage', 'log'))).toBe(true)
    await deleteWorkStorage(root, key)
  })

  it('never deletes through a link', async () => {
    const key = buildWorkStorageKey({ siteId: 'xm', userId: 7 }, workId)
    const documents = path.join(root, 'documents')
    fs.mkdirSync(documents)
    fs.writeFileSync(path.join(documents, 'letter.txt'), 'x')
    fs.mkdirSync(path.join(root, 'Partitions'))
    fs.symlinkSync(documents, workStorageDirectory(root, key), 'junction')
    await expect(deleteWorkStorage(root, key)).rejects.toThrow('不能经过符号链接')
    expect(fs.existsSync(path.join(documents, 'letter.txt'))).toBe(true)
  })

  it('measures a folder without following links and stops counting early', async () => {
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true })
    fs.mkdirSync(path.join(root, 'outside'))
    fs.writeFileSync(path.join(root, 'outside', 'big'), Buffer.alloc(9_000))
    fs.writeFileSync(path.join(root, 'a', 'one'), Buffer.alloc(100))
    fs.writeFileSync(path.join(root, 'a', 'b', 'two'), Buffer.alloc(50))
    fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'a', 'link'), 'junction')
    const enough = { bytes: 1_000, files: 1_000 }
    expect(await measureWorkStorage(path.join(root, 'a'), enough)).toEqual({ bytes: 150, files: 4 })
    expect(await measureWorkStorage(path.join(root, 'a'), { ...enough, files: 2 })).toEqual({ bytes: 0, files: 3 })
    expect((await measureWorkStorage(root, { ...enough, bytes: 0 })).bytes).toBeGreaterThan(0)
    expect(await measureWorkStorage(path.join(root, 'missing'), enough)).toEqual({ bytes: 0, files: 0 })
  })

  it('calls out once when a work writes too much, but still lets one that is already too big be opened', async () => {
    const limits = { maximumBytes: 1_000, extraBytes: 100, intervalMs: 5 }
    const grow = (bytes: number) => fs.writeFileSync(path.join(root, 'data'), Buffer.alloc(bytes))
    const onFull = vi.fn()
    grow(900)
    const stop = watchWorkStorage(root, onFull, limits)
    await new Promise((resolve) => { setTimeout(resolve, 60) })
    expect(onFull).not.toHaveBeenCalled()
    grow(1_200)
    await vi.waitFor(() => expect(onFull).toHaveBeenCalledOnce())
    stop()

    const later = vi.fn()
    const stopLater = watchWorkStorage(root, later, limits)
    await new Promise((resolve) => { setTimeout(resolve, 60) })
    expect(later).not.toHaveBeenCalled()
    stopLater()
    grow(5_000)
    await new Promise((resolve) => { setTimeout(resolve, 30) })
    expect(later).not.toHaveBeenCalled()
    expect(onFull).toHaveBeenCalledOnce()
  })

  it('lets a work that already has too many files be opened, and closes it only for what it adds', async () => {
    let files = 100
    vi.spyOn(fs.promises, 'readdir').mockImplementation((async () => Array.from({ length: files }, (_, index) => (
      { name: `f${index}`, isDirectory: () => false, isFile: () => true }
    ))) as never)
    vi.spyOn(fs.promises, 'lstat').mockResolvedValue({ size: 1 } as never)
    vi.useFakeTimers()

    const flooding = vi.fn()
    watchWorkStorage(root, flooding)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(flooding).not.toHaveBeenCalled()
    files = 20_500
    await vi.advanceTimersByTimeAsync(3_000)
    expect(flooding).toHaveBeenCalledOnce()

    // 提示说内容都还在，那就得还打得开；再多写才关。
    const reopened = vi.fn()
    watchWorkStorage(root, reopened)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(reopened).not.toHaveBeenCalled()
    files += 1_000
    await vi.advanceTimersByTimeAsync(3_000)
    expect(reopened).not.toHaveBeenCalled()
    files += 2_000
    await vi.advanceTimersByTimeAsync(3_000)
    expect(reopened).toHaveBeenCalledOnce()
  })
})
