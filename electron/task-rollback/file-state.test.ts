import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileChangedError, fingerprintFile, openProjectFolder, placeCopy, resolveFolderFile } from './file-state'

const maximumBytes = 4096
let base: string

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-rollback-copy-')))
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(base, { recursive: true, force: true })
})

async function prepare(mode = 0o444, content = 'after') {
  const root = fs.mkdtempSync(path.join(base, 'project-'))
  const folder = openProjectFolder(root)
  const target = resolveFolderFile(folder, 'report.txt')
  const copyPath = path.join(base, 'copy')
  fs.writeFileSync(copyPath, 'before')
  fs.utimesSync(copyPath, 1_700_000_000, 1_700_000_000)
  fs.writeFileSync(target.absolute, content)
  fs.utimesSync(target.absolute, 1_700_000_100, 1_700_000_100)
  fs.chmodSync(target.absolute, 0o444)
  const current = await fingerprintFile(target.absolute, maximumBytes)
  const saved = await fingerprintFile(copyPath, maximumBytes)
  if (!saved || !current) throw new Error('missing fixture')
  return { folder, target, copyPath, original: { ...saved, mode }, current, maximumBytes }
}

describe.runIf(process.platform === 'win32')('placeCopy on Windows', () => {
  it.each([0o444, 0o666])('replaces a read-only file and restores the saved mode %i', async (mode) => {
    const options = await prepare(mode)
    await placeCopy(options)
    expect(await fingerprintFile(options.target.absolute, maximumBytes)).toEqual(options.original)
    expect(fs.readFileSync(options.copyPath, 'utf8')).toBe('before')
    expect(fs.readdirSync(options.folder.real)).toEqual(['report.txt'])
  })

  it('restores the read-only bit on failure and clears it on the discarded temporary copy', async () => {
    const options = await prepare()
    const failure = new Error('rename failed')
    const rename = fs.promises.rename
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (fs.statSync(to).mode & 0o200) throw failure
      await rename(from, to)
    })
    const remove = fs.promises.rm
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, flags) => {
      if (!(fs.lstatSync(file).mode & 0o200)) throw Object.assign(new Error('read-only'), { code: 'EPERM' })
      await remove(file, flags)
    })
    await expect(placeCopy(options)).rejects.toBe(failure)
    expect(await fingerprintFile(options.target.absolute, maximumBytes)).toEqual(options.current)
    expect(fs.readFileSync(options.copyPath, 'utf8')).toBe('before')
    expect(fs.readdirSync(options.folder.real)).toEqual(['report.txt'])
  })

  it('rechecks the destination immediately after unlocking and restores only the opened file', async () => {
    const options = await prepare()
    const file = options.target.absolute
    const moved = file + '.old'
    const ino = fs.statSync(file, { bigint: true }).ino
    const changeMode = fs.fchmodSync
    vi.spyOn(fs, 'fchmodSync').mockImplementation((fd, mode) => {
      changeMode(fd, mode)
      if (fs.fstatSync(fd, { bigint: true }).ino !== ino || fs.existsSync(moved)) return
      fs.renameSync(file, moved)
      fs.writeFileSync(file, 'other')
      fs.utimesSync(file, 1_700_000_100, 1_700_000_100)
    })
    await expect(placeCopy(options)).rejects.toBeInstanceOf(FileChangedError)
    expect(fs.readFileSync(file, 'utf8')).toBe('other')
    expect(fs.statSync(file).mode & 0o200).toBeTruthy()
    expect(await fingerprintFile(moved, maximumBytes)).toEqual(options.current)
  })

  it('cleans its own temporary file if setting attributes fails after setting the time', async () => {
    const options = await prepare()
    const failure = new Error('mode failed')
    vi.spyOn(fs, 'fchmodSync').mockImplementationOnce(() => { throw failure })
    await expect(placeCopy(options)).rejects.toBe(failure)
    expect(await fingerprintFile(options.target.absolute, maximumBytes)).toEqual(options.current)
    expect(fs.readdirSync(options.folder.real)).toEqual(['report.txt'])
  })

  it('keeps a concurrent save in place and restores its read-only bit when the rename fails', async () => {
    const options = await prepare()
    const rename = fs.promises.rename
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (!(fs.statSync(to).mode & 0o200)) return rename(from, to)
      fs.writeFileSync(to, 'new content')
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    })
    await expect(placeCopy(options)).rejects.toBeInstanceOf(FileChangedError)
    expect(fs.readFileSync(options.target.absolute, 'utf8')).toBe('new content')
    expect(fs.statSync(options.target.absolute).mode & 0o200).toBe(0)
    expect(fs.readdirSync(options.folder.real)).toEqual(['report.txt'])
  })

  it('rechecks content before unlocking a file with matching size and time', async () => {
    const options = await prepare()
    const file = options.target.absolute
    fs.chmodSync(file, 0o666)
    fs.writeFileSync(file, 'other')
    fs.utimesSync(file, 1_700_000_100, 1_700_000_100)
    fs.chmodSync(file, 0o444)
    await expect(placeCopy(options)).rejects.toBeInstanceOf(FileChangedError)
    expect(fs.readFileSync(file, 'utf8')).toBe('other')
    expect(fs.statSync(file).mode & 0o200).toBe(0)
  })

  it('never overwrites or changes the mode of a new file at the same name during a retry', async () => {
    const rename = vi.spyOn(fs.promises, 'rename')
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 80 }), async (content) => {
      const options = await prepare(0o444, content)
      const file = options.target.absolute
      const moved = file + '.old'
      rename.mockImplementationOnce(async () => {
        fs.renameSync(file, moved)
        fs.writeFileSync(file, content)
        fs.utimesSync(file, 1_700_000_100, 1_700_000_100)
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      })
      await expect(placeCopy(options)).rejects.toBeInstanceOf(FileChangedError)
      expect(fs.readFileSync(file, 'utf8')).toBe(content)
      expect(fs.statSync(file).mode & 0o200).toBeTruthy()
      expect(await fingerprintFile(moved, maximumBytes)).toEqual(options.current)
      expect(fs.readdirSync(options.folder.real).sort()).toEqual(['report.txt', 'report.txt.old'])
    }), { numRuns: 8 })
  })

  it('leaves a foreign file at the temporary name untouched after a failed rename', async () => {
    const options = await prepare()
    let foreign = ''
    vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (source) => {
      foreign = String(source)
      fs.renameSync(foreign, foreign + '.moved')
      fs.writeFileSync(foreign, 'other')
      fs.chmodSync(foreign, 0o444)
      throw new Error('rename failed')
    })
    await expect(placeCopy(options)).rejects.toThrow('rename failed')
    expect(fs.readFileSync(foreign, 'utf8')).toBe('other')
    expect(fs.statSync(foreign).mode & 0o200).toBe(0)
    expect(await fingerprintFile(options.target.absolute, maximumBytes)).toEqual(options.current)
  })
})
