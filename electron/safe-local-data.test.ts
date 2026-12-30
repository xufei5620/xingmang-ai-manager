import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  appendSafeUtf8File,
  appendSafeUtf8FileSync,
  assertNoReparseComponents,
  assertSafeDataFile,
  assertSafeDataFiles,
  findReparseComponent,
  localPathPresentSync,
  readSafeFileBytesSync,
  readSafeUtf8File,
  readSafeUtf8FileSync,
  removeSafeDataFile,
  removeSafeDataFileSync,
  renameWithTransientRetry,
  renameWithTransientRetrySync,
  writeAtomicSafeUtf8File,
} from './safe-local-data'
import { canCreateSymbolicLink } from './symlink-capability.test-support'

const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-safe-data-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('safe local data files', () => {
  it.runIf(process.platform === 'darwin')('accepts the Darwin system temporary directory alias', () => {
    expect(() => assertNoReparseComponents(os.tmpdir(), '临时目录')).not.toThrow()
  })

  it.runIf(canCreateSymbolicLink)('reports the same first redirected component that the assertion rejects', () => {
    const directory = temporaryDirectory()
    const target = path.join(directory, 'moved-home')
    const symbolicLink = path.join(directory, 'home')
    fs.mkdirSync(path.join(target, '.codex'), { recursive: true })
    fs.symlinkSync(target, symbolicLink)
    const nested = path.join(symbolicLink, '.codex', 'config.toml')

    expect(() => assertNoReparseComponents(nested, '配置目录')).toThrow('符号链接')
    expect(findReparseComponent(nested)).toEqual({ component: symbolicLink, target: fs.realpathSync(target) })
  })

  it('finds nothing on a plain path, including one that does not exist yet', () => {
    const directory = temporaryDirectory()
    expect(findReparseComponent(directory)).toBeNull()
    expect(findReparseComponent(path.join(directory, 'not-yet', 'created'))).toBeNull()
  })

  it.runIf(canCreateSymbolicLink)('reports a dangling link without a target instead of throwing', () => {
    const directory = temporaryDirectory()
    const symbolicLink = path.join(directory, 'gone')
    fs.symlinkSync(path.join(directory, 'missing-target'), symbolicLink)

    expect(findReparseComponent(path.join(symbolicLink, 'child'))).toEqual({ component: symbolicLink, target: null })
  })

  it.runIf(canCreateSymbolicLink)('rejects an arbitrary directory symbolic link', () => {
    const directory = temporaryDirectory()
    const target = path.join(directory, 'target')
    const symbolicLink = path.join(directory, 'link')
    fs.mkdirSync(target)
    fs.symlinkSync(target, symbolicLink)

    expect(() => assertNoReparseComponents(symbolicLink, '临时目录')).toThrow('符号链接')
  })

  it.runIf(canCreateSymbolicLink)('rejects a broken symbolic link component', () => {
    const directory = temporaryDirectory()
    const symbolicLink = path.join(directory, 'broken-link')
    fs.symlinkSync(path.join(directory, 'missing-target'), symbolicLink)

    expect(() => assertNoReparseComponents(
      path.join(symbolicLink, 'config.toml'),
      '配置路径',
    )).toThrow('符号链接')
  })

  it('sizes many files of one directory with the same per-file checks as one at a time', () => {
    const directory = temporaryDirectory()
    fs.writeFileSync(path.join(directory, 'a.json'), 'abc')
    fs.writeFileSync(path.join(directory, 'b.json'), '')
    expect(assertSafeDataFiles(directory, ['a.json', 'missing.json', 'b.json'], '聊天记录')).toEqual([3, null, 0])
    expect(assertSafeDataFiles(directory, [], '聊天记录')).toEqual([])
    // Names are file names inside this one directory, never paths out of it.
    for (const name of ['', '.', '..', '../a.json', 'sub/a.json', path.join('sub', 'a.json')]) {
      expect(() => assertSafeDataFiles(directory, [name], '聊天记录')).toThrow('文件名无效')
    }
    // A hard link reaches a file somewhere else; refused like assertSafeDataFile does.
    const victim = path.join(temporaryDirectory(), 'victim.txt')
    fs.writeFileSync(victim, 'keep')
    fs.linkSync(victim, path.join(directory, 'linked.json'))
    expect(() => assertSafeDataFile(path.join(directory, 'linked.json'), '聊天记录')).toThrow('单链接普通文件')
    expect(() => assertSafeDataFiles(directory, ['a.json', 'linked.json'], '聊天记录')).toThrow('单链接普通文件')
  })

  // Walking the directory once instead of once per file must not open a way
  // around the check: a linked ancestor is refused by that walk, and a file
  // that is itself a link by its own per-file check.
  it.runIf(canCreateSymbolicLink)('refuses files reached through a linked directory or that are links themselves', () => {
    const directory = temporaryDirectory()
    const elsewhere = path.join(directory, 'elsewhere')
    fs.mkdirSync(elsewhere)
    fs.writeFileSync(path.join(elsewhere, 'a.json'), 'planted')
    const linkedDirectory = path.join(directory, 'history')
    fs.symlinkSync(elsewhere, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => assertSafeDataFiles(linkedDirectory, ['a.json'], '聊天记录')).toThrow('符号链接')

    const real = path.join(directory, 'real')
    fs.mkdirSync(real)
    fs.writeFileSync(path.join(real, 'ok.json'), 'ok')
    fs.symlinkSync(path.join(elsewhere, 'a.json'), path.join(real, 'link.json'), 'file')
    expect(() => assertSafeDataFiles(real, ['ok.json', 'link.json'], '聊天记录')).toThrow()
    expect(() => assertSafeDataFile(path.join(real, 'link.json'), '聊天记录')).toThrow()
  })

  it('atomically creates and replaces a regular UTF-8 file', async () => {
    const filePath = path.join(temporaryDirectory(), 'report.txt')
    await writeAtomicSafeUtf8File(filePath, 'first', '测试导出')
    await writeAtomicSafeUtf8File(filePath, 'second', '测试导出')
    expect(fs.readFileSync(filePath, 'utf8')).toBe('second')
  })

  it.runIf(process.platform !== 'win32')('creates the file owner-only by default and with the requested bits otherwise, whatever the umask', async () => {
    const directory = fs.realpathSync(temporaryDirectory())
    const plain = path.join(directory, 'state.json')
    const launcher = path.join(directory, 'launcher')
    const umask = process.umask(0o077)
    try {
      await writeAtomicSafeUtf8File(plain, '{}', '测试导出')
      await writeAtomicSafeUtf8File(launcher, '#!/bin/sh\n', '测试导出', { mode: 0o755 })
    } finally {
      process.umask(umask)
    }
    expect(fs.statSync(plain).mode & 0o777).toBe(0o600)
    expect(fs.statSync(launcher).mode & 0o777).toBe(0o755)
  })

  it('retries a briefly locked rename instead of aborting the write', async () => {
    const filePath = path.join(temporaryDirectory(), 'report.txt')
    await writeAtomicSafeUtf8File(filePath, 'first', '测试导出')
    const original = fs.promises.rename.bind(fs.promises)
    let locked = 1
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to, ...rest) => {
      if (locked > 0 && path.resolve(String(to)) === path.resolve(filePath)) {
        locked -= 1
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      return original(from, to, ...rest)
    })
    await writeAtomicSafeUtf8File(filePath, 'second', '测试导出')
    expect(fs.readFileSync(filePath, 'utf8')).toBe('second')
  })

  it('rechecks the destination after a transient lock even without a caller check', async () => {
    const directory = temporaryDirectory()
    const target = path.join(directory, 'state.json')
    fs.writeFileSync(target, 'first')
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
      fs.linkSync(target, path.join(directory, 'link.json'))
      throw Object.assign(new Error('locked'), { code: 'EBUSY' })
    })

    await expect(writeAtomicSafeUtf8File(target, 'second', '测试导出')).rejects.toThrow('单链接普通文件')
    expect(rename).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(target, 'utf8')).toBe('first')
    expect(fs.readdirSync(directory).sort()).toEqual(['link.json', 'state.json'])
  })

  it('rechecks the destination after an asynchronous caller check', async () => {
    const directory = temporaryDirectory()
    const target = path.join(directory, 'state.json')
    fs.writeFileSync(target, 'first')
    const rename = vi.spyOn(fs.promises, 'rename')

    await expect(writeAtomicSafeUtf8File(target, 'second', '测试导出', {
      beforeReplace: () => fs.promises.link(target, path.join(directory, 'link.json')),
    })).rejects.toThrow('单链接普通文件')
    expect(rename).not.toHaveBeenCalled()
    expect(fs.readFileSync(target, 'utf8')).toBe('first')
  })

  it('asks the caller right before the replace, with the new content already next to the file, and keeps the file when it says no', async () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'report.txt')
    await writeAtomicSafeUtf8File(filePath, 'first', '测试导出')
    const seen: string[][] = []
    await expect(writeAtomicSafeUtf8File(filePath, 'second', '测试导出', {
      beforeReplace() {
        seen.push(fs.readdirSync(directory).sort())
        throw new Error('changed meanwhile')
      },
    })).rejects.toThrow('changed meanwhile')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toHaveLength(2)
    expect(fs.readFileSync(filePath, 'utf8')).toBe('first')
    expect(fs.readdirSync(directory)).toEqual(['report.txt'])

    await writeAtomicSafeUtf8File(filePath, 'third', '测试导出', { beforeReplace() { seen.push([]) } })
    expect(seen).toHaveLength(2)
    expect(fs.readFileSync(filePath, 'utf8')).toBe('third')
  })

  it('asks the caller again before a retried replace', async () => {
    const filePath = path.join(temporaryDirectory(), 'report.txt')
    await writeAtomicSafeUtf8File(filePath, 'first', '测试导出')
    const original = fs.promises.rename.bind(fs.promises)
    let locked = 1
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to, ...rest) => {
      if (locked > 0 && path.resolve(String(to)) === path.resolve(filePath)) {
        locked -= 1
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      }
      return original(from, to, ...rest)
    })
    let asked = 0
    await writeAtomicSafeUtf8File(filePath, 'second', '测试导出', { beforeReplace() { asked += 1 } })
    expect(asked).toBe(2)
    expect(fs.readFileSync(filePath, 'utf8')).toBe('second')
  })

  it('refuses a non-atomic in-place overwrite when rename stays locked', async () => {
    const filePath = path.join(temporaryDirectory(), 'report.txt')
    await writeAtomicSafeUtf8File(filePath, 'first', '测试导出')
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(
      Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }),
    )
    const refused = await writeAtomicSafeUtf8File(filePath, 'second', '测试导出').catch((error: unknown) => error)
    // The words are for the customer. Whoever has to tell one failure from another goes by the code.
    expect(refused).toMatchObject({ message: expect.stringContaining('写入被系统占用'), cause: { code: 'EPERM' } })
    expect(fs.readFileSync(filePath, 'utf8')).toBe('first')
  })

  it('refuses to overwrite a hard-linked export target', async () => {
    const directory = temporaryDirectory()
    const victim = path.join(directory, 'victim.txt')
    const exportPath = path.join(directory, 'report.txt')
    fs.writeFileSync(victim, 'keep', 'utf8')
    fs.linkSync(victim, exportPath)

    await expect(writeAtomicSafeUtf8File(exportPath, 'replace', '测试导出'))
      .rejects.toThrow('单链接普通文件')
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep')
  })

  it('bounds synchronous and asynchronous reads of app-owned files', async () => {
    const filePath = path.join(temporaryDirectory(), 'large.txt')
    fs.writeFileSync(filePath, '12345', 'utf8')

    expect(() => readSafeUtf8FileSync(filePath, '本地文件', 4)).toThrow('安全上限')
    await expect(readSafeUtf8File(filePath, '本地文件', 4)).rejects.toThrow('安全上限')
    expect(readSafeUtf8FileSync(filePath, '本地文件', 5)).toBe('12345')
  })

  it('returns the original bytes for strict decoding with the same synchronous read limit', () => {
    const filePath = path.join(temporaryDirectory(), 'bytes')
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0xff])
    expect(readSafeFileBytesSync(filePath, '本地文件', 4)).toBeNull()
    fs.writeFileSync(filePath, bytes)
    expect(() => readSafeFileBytesSync(filePath, '本地文件', 3)).toThrow('安全上限')
    expect(readSafeFileBytesSync(filePath, '本地文件', 4)).toEqual(bytes)
    expect(readSafeUtf8FileSync(filePath, '本地文件', 4)).toBe('\uFEFF\uFFFD')
  })

  it('rejects a synchronous read when the path is replaced after its handle opens', () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'data.txt')
    const displacedPath = path.join(directory, 'data.opened.txt')
    fs.writeFileSync(filePath, 'original', 'utf8')
    const originalOpen = fs.openSync.bind(fs)
    vi.spyOn(fs, 'openSync').mockImplementation(((target, flags, mode) => {
      const descriptor = originalOpen(target, flags, mode)
      if (path.resolve(String(target)) === path.resolve(filePath)) {
        fs.renameSync(filePath, displacedPath)
        fs.writeFileSync(filePath, 'replacement', 'utf8')
      }
      return descriptor
    }) as typeof fs.openSync)

    expect(() => readSafeUtf8FileSync(filePath, '本地文件')).toThrow('打开期间发生变化')
  })

  it('rejects a short synchronous read instead of returning truncated content', () => {
    const filePath = path.join(temporaryDirectory(), 'data.txt')
    fs.writeFileSync(filePath, 'original', 'utf8')
    vi.spyOn(fs, 'readSync').mockReturnValue(0)

    expect(() => readSafeUtf8FileSync(filePath, '本地文件')).toThrow('读取过程中发生变化')
  })

  // A same-size rewrite through the same inode leaves only the timestamps to
  // betray it, and two writes issued microseconds apart can share one clock tick
  // (almost always on Linux, now and then on a Windows runner). Dating the first
  // write a minute back separates the two on every platform.
  it('rejects an in-place same-size rewrite during a synchronous read', () => {
    const filePath = path.join(temporaryDirectory(), 'data.txt')
    fs.writeFileSync(filePath, 'original', 'utf8')
    const earlier = new Date(Date.now() - 60_000)
    fs.utimesSync(filePath, earlier, earlier)
    const originalRead = fs.readSync.bind(fs)
    vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const bytesRead = originalRead(...args)
      fs.writeFileSync(filePath, 'replaced', 'utf8')
      return bytesRead
    }) as typeof fs.readSync)

    expect(() => readSafeUtf8FileSync(filePath, '本地文件')).toThrow('读取过程中发生变化')
  })

  it('rejects an asynchronous read when the path is replaced after its handle opens', async () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'data.txt')
    const displacedPath = path.join(directory, 'data.opened.txt')
    fs.writeFileSync(filePath, 'original', 'utf8')
    const originalOpen = fs.promises.open.bind(fs.promises)
    vi.spyOn(fs.promises, 'open').mockImplementation((async (target, flags, mode) => {
      const handle = await originalOpen(target, flags, mode)
      if (path.resolve(String(target)) === path.resolve(filePath)) {
        fs.renameSync(filePath, displacedPath)
        fs.writeFileSync(filePath, 'replacement', 'utf8')
      }
      return handle
    }) as typeof fs.promises.open)

    await expect(readSafeUtf8File(filePath, '本地文件')).rejects.toThrow('打开期间发生变化')
  })

  it('rejects an append when the path is replaced after its handle opens', async () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'runtime.jsonl')
    const displacedPath = path.join(directory, 'runtime.opened.jsonl')
    fs.writeFileSync(filePath, 'original\n', 'utf8')
    const originalOpen = fs.promises.open.bind(fs.promises)
    vi.spyOn(fs.promises, 'open').mockImplementation((async (target, flags, mode) => {
      const handle = await originalOpen(target, flags, mode)
      if (path.resolve(String(target)) === path.resolve(filePath)) {
        fs.renameSync(filePath, displacedPath)
        fs.writeFileSync(filePath, 'replacement\n', 'utf8')
      }
      return handle
    }) as typeof fs.promises.open)

    await expect(appendSafeUtf8File(filePath, 'new\n', '运行日志')).rejects.toThrow('打开期间发生变化')
    expect(fs.readFileSync(filePath, 'utf8')).toBe('replacement\n')
    expect(fs.readFileSync(displacedPath, 'utf8')).toBe('original\n')
  })

  it('appends synchronously to a new file and then to the existing one', () => {
    const directory = temporaryDirectory()
    const filePath = path.join(directory, 'operations.jsonl')

    appendSafeUtf8FileSync(filePath, 'first\n', '操作日志', { durable: true })
    appendSafeUtf8FileSync(filePath, 'second\n', '操作日志')

    expect(fs.readFileSync(filePath, 'utf8')).toBe('first\nsecond\n')
    expect(fs.lstatSync(filePath).nlink).toBe(1)
  })

  it('refuses to append through a hard link in both the async and sync variants', async () => {
    const directory = temporaryDirectory()
    const victim = path.join(directory, 'victim.txt')
    const filePath = path.join(directory, 'operations.jsonl')
    fs.writeFileSync(victim, 'victim\n', 'utf8')
    fs.linkSync(victim, filePath)

    await expect(appendSafeUtf8File(filePath, 'new\n', '操作日志', { durable: true }))
      .rejects.toThrow('单链接普通文件')
    expect(() => appendSafeUtf8FileSync(filePath, 'new\n', '操作日志', { durable: true }))
      .toThrow('单链接普通文件')
    expect(fs.readFileSync(victim, 'utf8')).toBe('victim\n')
  })

  it.runIf(process.platform !== 'win32')('refuses a synchronous append through a symbolic link', () => {
    const directory = temporaryDirectory()
    const victim = path.join(directory, 'victim.txt')
    const filePath = path.join(directory, 'operations.jsonl')
    fs.writeFileSync(victim, 'victim\n', 'utf8')
    fs.symlinkSync(victim, filePath)

    expect(() => appendSafeUtf8FileSync(filePath, 'new\n', '操作日志')).toThrow('单链接普通文件')
    expect(fs.readFileSync(victim, 'utf8')).toBe('victim\n')
  })
})

describe('local path presence', () => {
  it('only answers absent for a path that truly does not exist', () => {
    const directory = temporaryDirectory()
    expect(localPathPresentSync(path.join(directory, 'missing'))).toBe(false)
    expect(localPathPresentSync(path.join(directory, 'missing', 'child'))).toBe(false)
    fs.writeFileSync(path.join(directory, 'file'), 'x')
    expect(localPathPresentSync(path.join(directory, 'file'))).toBe(true)
    expect(localPathPresentSync(directory)).toBe(true)
    // 上级是个文件：看不准，当有。
    expect(localPathPresentSync(path.join(directory, 'file', 'child'))).toBe(true)
  })

  it('still answers present under a file when the system says the path is simply missing', () => {
    // Windows reports ENOENT rather than ENOTDIR for a path under a file.
    const directory = temporaryDirectory()
    fs.writeFileSync(path.join(directory, 'file'), 'x')
    const lstat = fs.lstatSync
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (String(target).startsWith(path.join(directory, 'file') + path.sep)) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return lstat(target, options)
    }) as typeof fs.lstatSync)
    expect(localPathPresentSync(path.join(directory, 'file', 'child', 'grandchild'))).toBe(true)
    expect(localPathPresentSync(path.join(directory, 'missing', 'child'))).toBe(false)
  })
})

describe('safe removal under a transient lock', () => {
  function removalTarget(): string {
    const target = path.join(temporaryDirectory(), 'state.json')
    fs.writeFileSync(target, 'old')
    return target
  }

  function locked(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(code), { code })
  }

  it('retries just the locked removal and leaves a missing file alone', async () => {
    const target = removalTarget()
    const remove = vi.spyOn(fs.promises, 'rm')
      .mockRejectedValueOnce(locked('EPERM'))
      .mockRejectedValueOnce(locked('EBUSY'))
    await removeSafeDataFile(target, '测试文件')
    expect(fs.existsSync(target)).toBe(false)
    await removeSafeDataFile(target, '测试文件')
    expect(remove).toHaveBeenCalledTimes(3)
  })

  it('rejects a second link added while waiting instead of retrying with stale checks', async () => {
    const target = removalTarget()
    const remove = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async () => {
      fs.linkSync(target, target + '.link')
      throw locked('EPERM')
    })
    await expect(removeSafeDataFile(target, '测试文件')).rejects.toThrow('单链接普通文件')
    expect(remove).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(target, 'utf8')).toBe('old')
  })

  it('does not remove a different regular file saved during the wait', async () => {
    const target = removalTarget()
    const remove = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async () => {
      fs.renameSync(target, target + '.old')
      fs.writeFileSync(target, 'new')
      throw locked('EBUSY')
    })
    await expect(removeSafeDataFile(target, '测试文件')).rejects.toThrow('发生变化')
    expect(remove).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(target, 'utf8')).toBe('new')
  })

  it('propagates a non-transient removal error immediately', async () => {
    const target = removalTarget()
    const error = locked('EIO')
    const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValue(error)
    await expect(removeSafeDataFile(target, '测试文件')).rejects.toBe(error)
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('bounds synchronous removal retries and preserves the final error', () => {
    const target = removalTarget()
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    const error = locked('EBUSY')
    const remove = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw error })
    expect(() => removeSafeDataFileSync(target, '测试文件')).toThrow(error)
    expect(remove).toHaveBeenCalledTimes(5)
    expect(wait.mock.calls.map((call) => call[3])).toEqual([20, 40, 80, 160])
    expect(fs.readFileSync(target, 'utf8')).toBe('old')
  })
})

describe('renames that wait out a transient lock', () => {
  function lockedRenameError(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`${code}: resource busy or locked, rename`), { code })
  }

  function replacementFixture(): { source: string; target: string } {
    const directory = temporaryDirectory()
    const source = path.join(directory, '.settings.json.tmp')
    const target = path.join(directory, 'settings.json')
    fs.writeFileSync(source, 'new', 'utf8')
    fs.writeFileSync(target, 'old', 'utf8')
    return { source, target }
  }

  it('backs off between synchronous attempts and checks the paths again before each one', () => {
    const { source, target } = replacementFixture()
    const originalRename = fs.renameSync.bind(fs)
    let locked = 2
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (locked > 0) {
        locked -= 1
        throw lockedRenameError('EPERM')
      }
      originalRename(from, to)
    })
    const waitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    const renamesBeforeEachCheck: number[] = []

    renameWithTransientRetrySync(source, target, () => {
      renamesBeforeEachCheck.push(renameSpy.mock.calls.length)
    })

    expect(fs.readFileSync(target, 'utf8')).toBe('new')
    expect(fs.existsSync(source)).toBe(false)
    expect(renamesBeforeEachCheck).toEqual([0, 1, 2])
    expect(waitSpy.mock.calls.map((call) => call[3])).toEqual([20, 40])
  })

  it('rethrows the last transient error unchanged after five synchronous attempts', () => {
    const { source, target } = replacementFixture()
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw lockedRenameError('EBUSY')
    })
    const waitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')

    let thrown: unknown
    try {
      renameWithTransientRetrySync(source, target)
    } catch (error) {
      thrown = error
    }

    expect(renameSpy).toHaveBeenCalledTimes(5)
    expect(thrown).toBe(renameSpy.mock.results[4]?.value)
    expect(waitSpy.mock.calls.map((call) => call[3])).toEqual([20, 40, 80, 160])
    expect(fs.readFileSync(target, 'utf8')).toBe('old')
    expect(fs.readFileSync(source, 'utf8')).toBe('new')
  })

  it('does not wait out an error that a retry cannot fix', () => {
    const { target } = replacementFixture()
    const renameSpy = vi.spyOn(fs, 'renameSync')
    const waitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')

    expect(() => renameWithTransientRetrySync(path.join(path.dirname(target), 'missing.tmp'), target))
      .toThrow(expect.objectContaining({ code: 'ENOENT' }))
    expect(renameSpy).toHaveBeenCalledTimes(1)
    expect(waitSpy).not.toHaveBeenCalled()
  })

  it('stops at a failed path check instead of renaming after the wait', () => {
    const { source, target } = replacementFixture()
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw lockedRenameError('EPERM')
    })
    vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    let checks = 0

    expect(() => renameWithTransientRetrySync(source, target, () => {
      checks += 1
      if (checks === 2) throw new Error('配置路径包含符号链接，已拒绝写入')
    })).toThrow('符号链接')
    expect(renameSpy).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(target, 'utf8')).toBe('old')
  })

  it('retries an asynchronous rename and checks the paths again before each attempt', async () => {
    const { source, target } = replacementFixture()
    const originalRename = fs.promises.rename.bind(fs.promises)
    let locked = 2
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (locked > 0) {
        locked -= 1
        throw lockedRenameError('EACCES')
      }
      return originalRename(from, to)
    })
    const renamesBeforeEachCheck: number[] = []

    await renameWithTransientRetry(source, target, () => {
      renamesBeforeEachCheck.push(renameSpy.mock.calls.length)
    })

    expect(fs.readFileSync(target, 'utf8')).toBe('new')
    expect(renamesBeforeEachCheck).toEqual([0, 1, 2])
  })

  it('rethrows the last transient error unchanged after five asynchronous attempts', async () => {
    const { source, target } = replacementFixture()
    const errors: NodeJS.ErrnoException[] = []
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
      const error = lockedRenameError('EPERM')
      errors.push(error)
      throw error
    })

    const thrown = await renameWithTransientRetry(source, target).then(() => null, (error: unknown) => error)

    expect(renameSpy).toHaveBeenCalledTimes(5)
    expect(thrown).toBe(errors[4])
    expect(fs.readFileSync(target, 'utf8')).toBe('old')
  })
})
