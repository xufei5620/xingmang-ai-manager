import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDirectory, openDirectorySync } from './open-directory'

let root: string

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'open-directory-')) })
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

function pretend(platform: NodeJS.Platform): void {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
}

describe('opening a folder for reading', () => {
  it('never asks Windows to list a folder that is not there', async () => {
    pretend('win32')
    const listed = vi.spyOn(fs.promises, 'opendir')
    const listedSync = vi.spyOn(fs, 'opendirSync')
    const missing = path.join(root, 'not-yet', 'inner')
    await expect(openDirectory(missing)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(() => openDirectorySync(missing)).toThrow(expect.objectContaining({ code: 'ENOENT' }))
    expect(listed).not.toHaveBeenCalled()
    expect(listedSync).not.toHaveBeenCalled()
  })

  it.each(['win32', 'darwin', 'linux'] as const)('lists a folder on %s and keeps nothing open', async (platform) => {
    pretend(platform)
    fs.writeFileSync(path.join(root, 'a.txt'), '')
    const opened = vi.spyOn(fs.promises, 'open')
    const directory = await openDirectory(root)
    expect((await directory.read())?.name).toBe('a.txt')
    expect(await directory.read()).toBeNull()
    await directory.close()
    expect(opened).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
    for (const { value } of opened.mock.settledResults) expect((value as fs.promises.FileHandle).fd).toBe(-1)

    const descriptors = vi.spyOn(fs, 'openSync')
    const closed = vi.spyOn(fs, 'closeSync')
    const same = openDirectorySync(root)
    expect(same.readSync()?.name).toBe('a.txt')
    same.closeSync()
    expect(closed.mock.calls.map(([descriptor]) => descriptor)).toEqual(descriptors.mock.results.map(({ value }) => value))
  })

  it('passes on why a folder cannot be listed and closes what it opened', async () => {
    pretend('win32')
    const denied = Object.assign(new Error('denied'), { code: 'EPERM' })
    vi.spyOn(fs.promises, 'opendir').mockRejectedValue(denied)
    vi.spyOn(fs, 'opendirSync').mockImplementation(() => { throw denied })
    const opened = vi.spyOn(fs.promises, 'open')
    const closed = vi.spyOn(fs, 'closeSync')
    await expect(openDirectory(root)).rejects.toBe(denied)
    expect((opened.mock.settledResults[0]?.value as fs.promises.FileHandle).fd).toBe(-1)
    expect(() => openDirectorySync(root)).toThrow(denied)
    expect(closed).toHaveBeenCalledOnce()
  })

  it('refuses a file', async () => {
    pretend('win32')
    const file = path.join(root, 'a.txt')
    fs.writeFileSync(file, '')
    await expect(openDirectory(file)).rejects.toMatchObject({ code: 'ENOTDIR' })
    expect(() => openDirectorySync(file)).toThrow(expect.objectContaining({ code: 'ENOTDIR' }))
  })

  it('is the only place in the main process that opens a directory stream', () => {
    const sources = fs.readdirSync(__dirname, { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.[cm]?tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    expect(sources.length).toBeGreaterThan(500)
    const direct = sources.filter((name) => /\bopendir(Sync)?\s*\(/.test(fs.readFileSync(path.join(__dirname, name), 'utf8')))
    expect(direct).toEqual(['open-directory.ts'])
  })
})
