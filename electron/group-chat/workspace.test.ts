import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setRelocatedFolderPolicy } from '../relocated-folders'
import { isCloudOnlyFile, scanFolder } from './folder-scan'
import { captureVersion, createBase, fillWorkFolder, readBaseIndex, readVersionDelta, writeBaseIndex } from './workspace'

let root: string
let source: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'group-work-')))
  source = path.join(root, 'project')
  fs.mkdirSync(path.join(source, 'img'), { recursive: true })
  fs.writeFileSync(path.join(source, 'index.html'), 'page')
  fs.writeFileSync(path.join(source, 'img', 'a.png'), 'png')
})

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  fs.rmSync(root, { recursive: true, force: true })
})

/** `later` 是当作写完以后又过了多久才记的时间。 */
async function copyProject(later = 0) {
  const { files } = await scanFolder(source)
  const baseRoot = path.join(root, 'base')
  const base = await createBase(source, files, baseRoot)
  const workRoot = path.join(root, 'work')
  const realNow = Date.now
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + later)
  const stamps = await fillWorkFolder(base, (file) => path.join(baseRoot, file.path), workRoot)
  clock.mockRestore()
  return { base, workRoot, stamps }
}

describe('scanFolder', () => {
  it('calls a folder too large by size and by count', async () => {
    expect((await scanFolder(source, { maximumBytes: 6 })).tooLarge).toBe(true)
    expect((await scanFolder(source, { maximumFiles: 1 })).tooLarge).toBe(true)
    expect(await scanFolder(source, { maximumBytes: 7, maximumFiles: 2 })).toMatchObject({ tooLarge: false, fileCount: 2, totalBytes: 7 })
  })

  it('skips links and hard links and says so', async () => {
    fs.symlinkSync(root, path.join(source, 'up'), 'junction')
    fs.linkSync(path.join(source, 'index.html'), path.join(root, 'twin'))
    const scan = await scanFolder(source)
    expect(scan.files.map((file) => file.path)).toEqual(['img/a.png'])
    expect(scan.omitted).toEqual(['links'])
  })

  it('leaves version control out, also when it is a file pointing at the real repository', async () => {
    fs.writeFileSync(path.join(source, '.git'), 'gitdir: /somewhere/else')
    fs.mkdirSync(path.join(source, 'img', '.Git'))
    fs.writeFileSync(path.join(source, 'img', '.Git', 'config'), 'x')
    const scan = await scanFolder(source)
    expect(scan.files.map((file) => file.path)).toEqual(['img/a.png', 'index.html'])
    expect(scan.omitted).toEqual(['version-control'])
  })

  it('stops when cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(scanFolder(source, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' })
  })

  it('recognises files that are still in the cloud', () => {
    expect(isCloudOnlyFile({ size: 5_000_000, blocks: 0 })).toBe(true)
    expect(isCloudOnlyFile({ size: 5_000_000, blocks: 9800 })).toBe(false)
    expect(isCloudOnlyFile({ size: 20, blocks: 0 })).toBe(false)
  })
})

describe('copies and versions', () => {
  it('refuses a source file that changes while being copied', async () => {
    const { files } = await scanFolder(source)
    const copy = fs.promises.copyFile
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, mode) => {
      await copy(from, to, mode)
      fs.appendFileSync(String(from), 'more')
    })
    await expect(createBase(source, files, path.join(root, 'base'))).rejects.toThrow()
  })

  it('stores only what changed, and reads it back', async () => {
    const { base, workRoot, stamps } = await copyProject()
    fs.writeFileSync(path.join(workRoot, 'index.html'), 'edit')
    fs.rmSync(path.join(workRoot, 'img', 'a.png'))
    fs.mkdirSync(path.join(workRoot, '_xingmang_reference', 'claude-1'), { recursive: true })
    fs.writeFileSync(path.join(workRoot, '_xingmang_reference', 'claude-1', 'x'), 'x')
    const versionRoot = path.join(root, 'version')
    const delta = await captureVersion(workRoot, base, versionRoot, stamps)
    expect(delta.files.map((file) => file.path)).toEqual(['index.html'])
    expect(delta.deleted).toEqual(['img/a.png'])
    expect(await readVersionDelta(versionRoot)).toEqual(delta)
    expect(fs.readdirSync(path.join(versionRoot, 'files'))).toEqual(['index.html'])
  })

  it('does not go by the time of a file that was only just written', async () => {
    // 时间记得粗的硬盘上，这时候改成一样长的，大小和时间都跟改以前一样，只能读内容。
    expect((await copyProject()).stamps.size).toBe(0)
  })

  it('notices an edit that puts the old modification time back', async () => {
    const { base, workRoot, stamps } = await copyProject(10_000)
    expect(stamps.size).toBe(2)
    // 等硬盘的时间走过一格。
    await new Promise((resolve) => setTimeout(resolve, 50))
    const file = path.join(workRoot, 'index.html')
    const { atime, mtime } = fs.statSync(file)
    fs.writeFileSync(file, 'diff')
    fs.utimesSync(file, atime, mtime)
    expect((await captureVersion(workRoot, base, path.join(root, 'version'), stamps)).files).toHaveLength(1)
  })

  it('refuses to capture through a folder swapped for a link', async () => {
    const { base, workRoot, stamps } = await copyProject()
    fs.rmSync(workRoot, { recursive: true })
    fs.symlinkSync(source, workRoot, 'junction')
    await expect(captureVersion(workRoot, base, path.join(root, 'version'), stamps)).rejects.toThrow()
  })

  it('refuses an index naming files outside', async () => {
    await writeBaseIndex(root, new Map([['x', { path: '../x', size: 1, sha256: 'a'.repeat(64) }]]))
    await expect(readBaseIndex(root)).rejects.toThrow()
  })
})

describe('a home folder the customer moved to another disk', () => {
  it('follows the approved move only', async () => {
    const home = path.join(root, 'home')
    const moved = path.join(root, 'other-disk')
    fs.mkdirSync(home)
    fs.mkdirSync(moved)
    fs.symlinkSync(moved, path.join(home, 'data'), 'junction')
    const { files } = await scanFolder(source)
    const target = path.join(home, 'data', 'base')
    await expect(createBase(source, files, target)).rejects.toThrow()
    expect(fs.readdirSync(moved)).toEqual([])
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
    expect((await createBase(source, files, target)).size).toBe(2)
    expect(fs.readdirSync(path.join(moved, 'base')).sort()).toEqual(['img', 'index.html'])
  })
})
