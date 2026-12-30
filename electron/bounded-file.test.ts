import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyBoundedFileExclusive, inspectBoundedOriginal, readBoundedFileDigest, readBoundedFilePrefix, readBoundedFileSync, readBoundedUtf8File, readBoundedUtf8FileSync } from './bounded-file'

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('readBoundedUtf8File', () => {
  it('inspects an original without reading the contents or accepting a link', async () => {
    const file = temporaryFile('one')
    const open = vi.spyOn(fs.promises, 'open')
    const before = await inspectBoundedOriginal(file, '文件')
    expect(before.size).toBe(3)
    fs.appendFileSync(file, 'two')
    expect((await inspectBoundedOriginal(file, '文件')).identity).not.toBe(before.identity)
    fs.linkSync(file, file + '.link')
    await expect(inspectBoundedOriginal(file, '文件')).rejects.toThrow('单链接普通文件')
    expect(open).not.toHaveBeenCalled()
  })
  it('reads and bounds an asynchronous UTF-8 file', async () => {
    await expect(readBoundedUtf8File(temporaryFile('星芒 AI'), 64, '异步测试文件'))
      .resolves.toBe('星芒 AI')
    await expect(readBoundedUtf8File(temporaryFile('12345'), 4, '异步测试文件'))
      .rejects.toThrow('安全上限')
  })

  it('rejects hard links and paths through directory links asynchronously', async () => {
    const filePath = temporaryFile('linked')
    const hardLink = path.join(path.dirname(filePath), 'hard-link.txt')
    fs.linkSync(filePath, hardLink)
    await expect(readBoundedUtf8File(filePath, 64, '异步测试文件'))
      .rejects.toThrow('单链接普通文件')

    const root = temporaryDirectory('xingmang-bounded-link-')
    const target = path.join(root, 'target')
    const alias = path.join(root, 'alias')
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, 'input.txt'), 'linked', 'utf8')
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(readBoundedUtf8File(path.join(alias, 'input.txt'), 64, '异步测试文件'))
      .rejects.toThrow('符号链接或目录联接')
  })
})

describe('readBoundedFilePrefix', () => {
  it('reads a short file whole and only the start of a long one, telling the two apart', async () => {
    const short = await readBoundedFilePrefix(temporaryFile('星芒'), 64, '前缀测试文件')
    expect(short.bytes.toString('utf8')).toBe('星芒')
    expect(short).toMatchObject({ size: 6, complete: true })

    const long = await readBoundedFilePrefix(temporaryFile('0123456789'), 4, '前缀测试文件')
    expect(long.bytes.toString('utf8')).toBe('0123')
    expect(long).toMatchObject({ size: 10, complete: false })

    const empty = await readBoundedFilePrefix(temporaryFile(''), 4, '前缀测试文件')
    expect(empty).toMatchObject({ size: 0, complete: true })
    expect(empty.bytes).toHaveLength(0)
  })

  it('refuses hard links and directories like readBoundedFile, and a bad limit', async () => {
    const filePath = temporaryFile('linked')
    fs.linkSync(filePath, path.join(path.dirname(filePath), 'hard-link.txt'))
    await expect(readBoundedFilePrefix(filePath, 64, '前缀测试文件')).rejects.toThrow('单链接普通文件')
    await expect(readBoundedFilePrefix(temporaryDirectory(), 64, '前缀测试文件')).rejects.toThrow('单链接普通文件')
    await expect(readBoundedFilePrefix(temporaryFile('x'), 0, '前缀测试文件')).rejects.toThrow('读取上限无效')
  })
})

describe('readBoundedFileDigest', () => {
  it('hashes a file several chunks long and hands back only its leading bytes', async () => {
    const content = Buffer.alloc(3 * 1024 * 1024 + 7)
    for (let index = 0; index < content.length; index += 1) content[index] = (index * 31) % 251
    const filePath = path.join(temporaryDirectory(), 'core.bin')
    fs.writeFileSync(filePath, content)
    const read = await readBoundedFileDigest(filePath, 4 * 1024 * 1024, '摘要测试文件', 32)
    expect(read.sha256).toBe(createHash('sha256').update(content).digest('hex'))
    expect(read.size).toBe(content.length)
    expect(read.head).toEqual(content.subarray(0, 32))
    expect((await readBoundedFileDigest(filePath, 4 * 1024 * 1024, '摘要测试文件')).head).toHaveLength(0)
    expect((await readBoundedFileDigest(temporaryFile('short'), 64, '摘要测试文件', 32)).head.toString('utf8')).toBe('short')
  })

  it('keeps the size limit and refuses the same links readBoundedFile refuses', async () => {
    await expect(readBoundedFileDigest(temporaryFile('12345'), 4, '摘要测试文件')).rejects.toThrow('安全上限')
    const filePath = temporaryFile('linked')
    fs.linkSync(filePath, path.join(path.dirname(filePath), 'hard-link.txt'))
    await expect(readBoundedFileDigest(filePath, 64, '摘要测试文件')).rejects.toThrow('单链接普通文件')

    const root = temporaryDirectory('xingmang-bounded-link-')
    const target = path.join(root, 'target')
    const alias = path.join(root, 'alias')
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, 'input.txt'), 'linked', 'utf8')
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(readBoundedFileDigest(path.join(alias, 'input.txt'), 64, '摘要测试文件')).rejects.toThrow('符号链接或目录联接')
  })
})

describe('copyBoundedFileExclusive', () => {
  it('copies through a verified source handle and never overwrites a target', async () => {
    const source = temporaryFile('asset-bytes')
    const target = path.join(path.dirname(source), 'copied.bin')
    await expect(copyBoundedFileExclusive(source, target, 64, '复制测试文件')).resolves.toBe(11)
    expect(fs.readFileSync(target, 'utf8')).toBe('asset-bytes')
    await expect(copyBoundedFileExclusive(source, target, 64, '复制测试文件')).rejects.toMatchObject({ code: 'EEXIST' })
    expect(fs.readFileSync(target, 'utf8')).toBe('asset-bytes')
  })

  it('rejects hard-linked sources before copying project data', async () => {
    const source = temporaryFile('linked')
    const hardLink = path.join(path.dirname(source), 'hard-link.txt')
    fs.linkSync(source, hardLink)
    await expect(copyBoundedFileExclusive(source, path.join(path.dirname(source), 'target.bin'), 64, '复制测试文件'))
      .rejects.toThrow('单链接普通文件')
  })
})

function temporaryDirectory(prefix = 'xingmang-bounded-file-'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function temporaryFile(content: string): string {
  const directory = temporaryDirectory()
  const filePath = path.join(directory, 'input.txt')
  fs.writeFileSync(filePath, content, 'utf8')
  return filePath
}

describe('readBoundedUtf8FileSync', () => {
  it('reads a UTF-8 file within the byte limit', () => {
    expect(readBoundedUtf8FileSync(temporaryFile('星芒 AI'), 64, '测试文件')).toBe('星芒 AI')
  })

  it('hands back the bytes as stored, invalid UTF-8 included', () => {
    // 解码会把坏字节悄悄换成 U+FFFD；要判断 Codex 读不读得了 config.toml，得看原始字节。
    const filePath = temporaryFile('')
    const gbk = Buffer.from([0x23, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a])
    fs.writeFileSync(filePath, gbk)
    expect(readBoundedFileSync(filePath, 64, '测试文件').equals(gbk)).toBe(true)
    expect(readBoundedUtf8FileSync(filePath, 64, '测试文件')).toContain('\uFFFD')
    expect(() => readBoundedFileSync(filePath, 4, '测试文件')).toThrow('测试文件超过 0 KB 安全上限')
  })

  it('rejects a file larger than the byte limit', () => {
    expect(() => readBoundedUtf8FileSync(temporaryFile('12345'), 4, '测试文件'))
      .toThrow('测试文件超过 0 KB 安全上限')
  })

  it('rejects directories', () => {
    const directory = temporaryDirectory('xingmang-bounded-directory-')
    expect(() => readBoundedUtf8FileSync(directory, 64, '测试目录')).toThrow('单链接普通文件')
  })

  it('rejects hard-linked files', () => {
    const filePath = temporaryFile('linked')
    fs.linkSync(filePath, path.join(path.dirname(filePath), 'hard-link.txt'))
    expect(() => readBoundedUtf8FileSync(filePath, 64, '测试文件'))
      .toThrow('单链接普通文件')
  })

  it('rejects replacement of the path after its handle is opened', () => {
    const filePath = temporaryFile('original')
    const directory = path.dirname(filePath)
    const replacement = path.join(directory, 'replacement.txt')
    const displaced = path.join(directory, 'displaced.txt')
    fs.writeFileSync(replacement, 'replaced', 'utf8')
    const originalFstat = fs.fstatSync.bind(fs)
    vi.spyOn(fs, 'fstatSync').mockImplementationOnce(((descriptor: number, options?: unknown) => {
      const stats = originalFstat(descriptor, options as never)
      fs.renameSync(filePath, displaced)
      fs.renameSync(replacement, filePath)
      return stats
    }) as typeof fs.fstatSync)

    expect(() => readBoundedUtf8FileSync(filePath, 64, '测试文件'))
      .toThrow('读取过程中发生变化')
  })
})
