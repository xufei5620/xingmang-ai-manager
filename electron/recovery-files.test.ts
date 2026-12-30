import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { activeRelocatedFolderPolicy, configureRelocatedFolderAccess, setRelocatedFolderPolicy } from './relocated-folders'
import {
  assertRecoveryPath, createRecoveryPart, discardRecoveryPart, ensureRecoveryDirectory, hashRecoveryFile, ownershipProbeRoot,
  publishRecoveryFile, readRecoveryFile, recoveryDirectoryExists, streamRecoveryVideoPart, withRecoveryFile, writeRecoveryJson,
} from './recovery-files'

const directories: string[] = []
const initialPolicy = activeRelocatedFolderPolicy()

function directory(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-recovery-files-'))
  directories.push(dir)
  return dir
}

function state(revision: number) {
  return { version: 1, revision, siteId: 'solov', userId: '10', updatedAt: '2026-01-01T00:00:00.000Z', phase: 'scanning' }
}

function current(): void {}

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(initialPolicy)
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('recovery file boundary', () => {
  it('checks the first missing component once per walk and never carries it into another walk', () => {
    const dir = directory()
    const missing = path.join(dir, 'new')
    const file = path.join(missing, 'state.json')
    const lookups = vi.spyOn(fs, 'lstatSync')
    assertRecoveryPath(file)
    expect(lookups.mock.calls.filter(([name]) => name === missing)).toHaveLength(1)
    expect(lookups.mock.calls.some(([name]) => name === file)).toBe(false)
    fs.writeFileSync(missing, 'occupied')
    expect(() => assertRecoveryPath(file)).toThrow('上级必须是普通目录')
  })

  it('checks absence again after staging but only once before the exclusive link', async () => {
    const file = path.join(directory(), 'state.json')
    const lookups = vi.spyOn(fs, 'lstatSync')
    const link = fs.linkSync
    let checks = 0
    vi.spyOn(fs, 'linkSync').mockImplementationOnce((source, target) => {
      checks = lookups.mock.calls.filter(([name]) => name === file).length
      link(source, target)
    })
    await writeRecoveryJson(file, null, state(1), current)
    expect(checks).toBe(2)
    expect(lookups.mock.calls.filter(([name]) => name === file).length).toBeGreaterThan(checks)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(state(1))
  })

  it('creates checked directories one level at a time and distinguishes missing files from wrong types', async () => {
    const dir = path.join(directory(), 'a', 'b')
    const file = path.join(dir, 'state.json')
    assertRecoveryPath(file)
    expect(recoveryDirectoryExists(dir)).toBe(false)
    await expect(readRecoveryFile(file, 10)).resolves.toBeNull()
    await expect(hashRecoveryFile(file, 10)).resolves.toBeNull()
    await expect(readRecoveryFile(file, 0)).rejects.toThrow()
    ensureRecoveryDirectory(dir)
    ensureRecoveryDirectory(dir)
    expect(recoveryDirectoryExists(dir)).toBe(true)
    await expect(readRecoveryFile(dir, 10)).rejects.toThrow()
    fs.writeFileSync(file, 'data')
    expect(() => recoveryDirectoryExists(file)).toThrow()
    expect(() => ensureRecoveryDirectory(path.join(file, 'child'))).toThrow()
    await expect(readRecoveryFile(path.join(file, 'child'), 10)).rejects.toThrow()
  })

  it('rejects network, device, ambiguous and relative paths before using them', () => {
    const root = directory()
    for (const invalid of ['relative', '\\\\host\\share', '//host/share', '\\\\?\\C:\\dir', '\\\\.\\C:\\dir',
      root + path.sep + '..' + path.sep + 'escape', root + path.sep + 'file:ads', root + '\0tail']) {
      expect(() => assertRecoveryPath(invalid)).toThrow()
    }
    if (process.platform === 'win32') {
      for (const name of ['con.txt', 'NUL', 'aux', 'name.', 'ending ', 'CONOUT$', 'aux .txt']) {
        expect(() => assertRecoveryPath(path.join(root, name))).toThrow()
      }
    }
  })

  it.runIf(process.platform === 'win32')('refuses a mapped drive whose native root is a UNC path', () => {
    const root = directory()
    vi.spyOn(fs.realpathSync, 'native').mockReturnValueOnce('\\\\host\\share\\')
    expect(() => recoveryDirectoryExists(root)).toThrow()
  })

  it('refuses a raw junction even if the same-user relocation policy would follow it', async () => {
    const dir = directory()
    const target = directory()
    const alias = path.join(dir, 'alias')
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    setRelocatedFolderPolicy({ homeDirectories: [dir], acceptsTarget: () => true })
    fs.writeFileSync(path.join(target, 'file'), 'other')
    expect(() => ensureRecoveryDirectory(path.join(alias, 'child'))).toThrow()
    expect(() => recoveryDirectoryExists(alias)).toThrow()
    await expect(readRecoveryFile(path.join(alias, 'file'), 64)).rejects.toThrow()
    await expect(hashRecoveryFile(path.join(alias, 'file'), 64)).rejects.toThrow()
    await expect(writeRecoveryJson(path.join(alias, 'state.json'), null, state(1), current)).rejects.toThrow()
    await expect(createRecoveryPart(path.join(alias, 'a.part'), Buffer.from('x'), current)).rejects.toThrow()
    expect(fs.readdirSync(target)).toEqual(['file'])
  })

  it('refuses multi-link files and hashes several chunks within the byte budget', async () => {
    const root = directory()
    const file = path.join(root, 'asset.mp4')
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 17, 0xf3)
    fs.writeFileSync(file, bytes)
    await expect(readRecoveryFile(file, bytes.length - 1)).rejects.toThrow()
    await expect(hashRecoveryFile(file, bytes.length - 1)).rejects.toThrow()
    await expect(hashRecoveryFile(file, bytes.length)).resolves.toEqual({
      bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), prefix: bytes.subarray(0, 16),
    })
    fs.linkSync(file, path.join(root, 'other'))
    expect(() => assertRecoveryPath(file)).toThrow()
    await expect(readRecoveryFile(file, bytes.length)).rejects.toThrow()
    await expect(hashRecoveryFile(file, bytes.length)).rejects.toThrow()
  })

  it('reads parts of a large file only while it stays the one file that was checked', async () => {
    const root = directory()
    const file = path.join(root, 'film.mp4')
    const bytes = Buffer.from('0123456789')
    const part = async (handle: fs.promises.FileHandle, size: number) => {
      const { buffer } = await handle.read(Buffer.alloc(3), 0, 3, size - 3)
      return buffer.toString()
    }
    await expect(withRecoveryFile(file, 64, part)).resolves.toBeNull()
    fs.writeFileSync(file, bytes)
    await expect(withRecoveryFile(file, bytes.length, part)).resolves.toBe('789')
    const use = vi.fn(async () => 'x')
    await expect(withRecoveryFile(file, bytes.length - 1, use)).rejects.toThrow()
    fs.writeFileSync(path.join(root, 'empty.mp4'), '')
    await expect(withRecoveryFile(path.join(root, 'empty.mp4'), 64, use)).rejects.toThrow()
    await expect(withRecoveryFile(root, 64, use)).rejects.toThrow()
    // Exchanged between the check and the opening: what is open is not what was checked.
    const open = fs.promises.open.bind(fs.promises)
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...parameters) => {
      fs.rmSync(file)
      fs.writeFileSync(file, 'another one')
      return open(...parameters)
    })
    await expect(withRecoveryFile(file, 64, use)).rejects.toThrow()
    expect(use).not.toHaveBeenCalled()
    // Changed while it was read.
    await expect(withRecoveryFile(file, 64, async () => { fs.appendFileSync(file, '!') })).rejects.toThrow()
    fs.linkSync(file, path.join(root, 'second'))
    await expect(withRecoveryFile(file, 64, use)).rejects.toThrow()
    expect(use).not.toHaveBeenCalled()
  })

  it('never treats a path removed during a read as missing on entry', async () => {
    const file = path.join(directory(), 'state.json')
    fs.writeFileSync(file, 'initial')
    const read = readRecoveryFile(file, 100)
    fs.unlinkSync(file)
    await expect(read).rejects.toThrow()
  })

  it('resolves only verified physical userData roots for ownershipProbeRoot and stays strict in trusted-only mode', () => {
    const root = directory()
    const home = path.join(root, 'Users', 'alice')
    const relocated = path.join(root, 'MovedAppData')
    const realUserData = path.join(relocated, 'Roaming', 'Manager')
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(realUserData, { recursive: true })
    const appData = path.join(home, 'AppData')
    fs.symlinkSync(relocated, appData, process.platform === 'win32' ? 'junction' : 'dir')
    const userData = path.join(appData, 'Roaming', 'Manager')

    configureRelocatedFolderAccess('trusted-only', { homeDirectory: home })
    expect(ownershipProbeRoot(userData)).toBe(userData)
    expect(() => assertRecoveryPath(ownershipProbeRoot(userData))).toThrow(/符号链接|目录联接/)

    if (process.platform === 'win32') configureRelocatedFolderAccess('same-user', { homeDirectory: home })
    else setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: (target) => target === relocated })
    expect(ownershipProbeRoot(userData)).toBe(realUserData)
    expect(() => assertRecoveryPath(ownershipProbeRoot(userData))).not.toThrow()

    const missingPlain = path.join(root, 'plain-missing', 'Manager')
    fs.mkdirSync(path.join(root, 'plain-missing'))
    expect(ownershipProbeRoot(missingPlain)).toBe(missingPlain)
    expect(() => ownershipProbeRoot(path.join(root, 'outside-link', 'Manager'))).not.toThrow()
    fs.symlinkSync(relocated, path.join(root, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => ownershipProbeRoot(path.join(root, 'outside-link', 'Manager'))).toThrow(/符号链接|目录联接/)
  })
})

describe('recovery record publication', () => {
  it('matches the exact old bytes, rotates one previous version and rejects stale or missing evidence', async () => {
    const dir = directory()
    const file = path.join(dir, 'state.json')
    const backup = path.join(dir, '.state.json.bak')
    const first = Buffer.from(JSON.stringify(state(1), null, 2))
    fs.writeFileSync(file, first)
    await expect(writeRecoveryJson(file, null, state(2), current)).rejects.toThrow()
    await expect(writeRecoveryJson(file, Buffer.from(JSON.stringify(state(1))), state(2), current)).rejects.toThrow()
    await writeRecoveryJson(file, first, state(2), current)
    const second = fs.readFileSync(file)
    expect(JSON.parse(second.toString())).toEqual(state(2))
    expect(fs.readFileSync(backup)).toEqual(first)
    await expect(writeRecoveryJson(file, first, state(3), current)).rejects.toThrow()
    await writeRecoveryJson(file, second, state(3), current)
    expect(fs.readFileSync(backup)).toEqual(second)
    expect(fs.readdirSync(dir).sort()).toEqual(['.state.json.bak', 'state.json'])
    fs.unlinkSync(file)
    await expect(writeRecoveryJson(file, null, state(1), current)).rejects.toThrow()
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(backup)).toEqual(second)
  })

  it('leaves the original and unrelated backup untouched', async () => {
    const dir = directory()
    const file = path.join(dir, 'state.json')
    const backup = path.join(dir, '.state.json.bak')
    const original = Buffer.from(JSON.stringify(state(2)))
    fs.writeFileSync(file, original)
    for (const other of ['other', JSON.stringify({ ...state(1), userId: '11' }), JSON.stringify(state(4))]) {
      fs.writeFileSync(backup, other)
      await expect(writeRecoveryJson(file, original, state(3), current)).rejects.toThrow()
      expect(fs.readFileSync(backup, 'utf8')).toBe(other)
      expect(fs.readFileSync(file)).toEqual(original)
    }
  })

  it('reuses an exact interrupted backup and commits the next revision once', async () => {
    const dir = directory()
    const file = path.join(dir, 'state.json')
    const backup = path.join(dir, '.state.json.bak')
    const original = Buffer.from(JSON.stringify(state(1)))
    fs.writeFileSync(file, original)
    await expect(writeRecoveryJson(file, original, state(2), () => {
      if (fs.existsSync(backup)) throw new Error('expired')
    })).rejects.toThrow('expired')
    expect(fs.readFileSync(file)).toEqual(original)
    expect(fs.readFileSync(backup)).toEqual(original)
    const identity = fs.lstatSync(backup, { bigint: true })
    await writeRecoveryJson(file, original, state(2), current)
    expect(fs.lstatSync(backup, { bigint: true }).ino).toBe(identity.ino)
    expect(fs.readFileSync(backup)).toEqual(original)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(state(2))
  })

  it('only rotates evidence of the same delivery, source, task and request', async () => {
    const dir = directory()
    const deliveryId = '17ac16e6-b5c5-49b6-8266-d85f2ab1ccec'
    const file = path.join(dir, deliveryId + '.json')
    const backup = path.join(dir, '.' + deliveryId + '.json.bak')
    const record = {
      ...state(1), phase: 'pending', deliveryId, source: 'chat-video', taskId: 'task-1',
      requestId: 'request-1', projectId: null, imageSha256: null, attempt: null, asset: null, reason: null,
    }
    const original = Buffer.from(JSON.stringify({ ...record, revision: 2 }))
    const next = { ...record, revision: 3 }
    fs.writeFileSync(file, original)
    for (const other of [{ source: 'canvas-video' }, { taskId: 'task-2' }, { requestId: 'request-2' }]) {
      const unrelated = Buffer.from(JSON.stringify({ ...record, ...other }))
      fs.writeFileSync(backup, unrelated)
      await expect(writeRecoveryJson(file, original, next, current)).rejects.toThrow()
      expect(fs.readFileSync(backup)).toEqual(unrelated)
      expect(fs.readFileSync(file)).toEqual(original)
    }
    fs.writeFileSync(backup, JSON.stringify(record))
    await writeRecoveryJson(file, original, next, current)
    expect(fs.readFileSync(backup)).toEqual(original)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(next)
  })

  it('aborts on loss of authority or disk errors and never overwrites a competing create', async () => {
    const dir = directory()
    const file = path.join(dir, 'state.json')
    await expect(writeRecoveryJson(file, null, { text: '界'.repeat(32 * 1024) }, current)).rejects.toThrow()
    await expect(writeRecoveryJson(file, null, state(1), () => { throw new Error('expired') })).rejects.toThrow()
    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw new Error('disk full') })
    await expect(writeRecoveryJson(file, null, state(1), current)).rejects.toThrow()
    expect(fs.readdirSync(dir)).toEqual([])
    const link = fs.linkSync
    vi.spyOn(fs, 'linkSync').mockImplementationOnce((src, dest) => {
      fs.writeFileSync(dest, 'competitor')
      link(src, dest)
    })
    await expect(writeRecoveryJson(file, null, state(1), current)).rejects.toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('competitor')
    expect(fs.readdirSync(dir)).toEqual(['state.json'])
  })

  it('rechecks the user and target after backing up and does not undo a competing write', async () => {
    const dir = directory()
    const file = path.join(dir, 'state.json')
    const backup = path.join(dir, '.state.json.bak')
    await writeRecoveryJson(file, null, state(1), current)
    const first = fs.readFileSync(file)
    await expect(writeRecoveryJson(file, first, state(2), () => {
      if (fs.existsSync(backup)) fs.writeFileSync(file, 'competing write')
    })).rejects.toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('competing write')
    expect(fs.readFileSync(backup)).toEqual(first)
  })
})

describe('recovery media publication', () => {
  it('creates a durable part exclusively, publishes it in place and verifies a single link', async () => {
    const dir = directory()
    const part = path.join(dir, 'a.part')
    const final = path.join(dir, 'asset.png')
    const bytes = Buffer.from('image')
    await createRecoveryPart(part, bytes, current)
    await expect(createRecoveryPart(part, Buffer.from('different'), current)).rejects.toThrow()
    await expect(publishRecoveryFile(part, path.join(directory(), 'asset.png'), current)).rejects.toThrow()
    await expect(publishRecoveryFile(part, final, () => { throw new Error('expired') })).rejects.toThrow()
    await publishRecoveryFile(part, final, current)
    expect(fs.readdirSync(dir)).toEqual(['asset.png'])
    expect(fs.lstatSync(final).nlink).toBe(1)
    await expect(readRecoveryFile(final, bytes.length)).resolves.toEqual(bytes)
  })

  it('preserves failed attempt evidence and refuses late collisions with the final name', async () => {
    const dir = directory()
    const part = path.join(dir, 'a.part')
    const final = path.join(dir, 'asset.png')
    await expect(createRecoveryPart(part, Buffer.alloc(0), current)).rejects.toThrow()
    await expect(createRecoveryPart(part, Buffer.from('x'), () => { throw new Error('expired') })).rejects.toThrow()
    expect(fs.readdirSync(dir)).toEqual([])
    await createRecoveryPart(part, Buffer.from('data'), current)
    const link = fs.linkSync
    vi.spyOn(fs, 'linkSync').mockImplementationOnce((src, dest) => {
      fs.writeFileSync(dest, 'other')
      link(src, dest)
    })
    await expect(publishRecoveryFile(part, final, current)).rejects.toThrow()
    expect(fs.readFileSync(final, 'utf8')).toBe('other')
    expect(fs.readFileSync(part, 'utf8')).toBe('data')
  })

  it('keeps a double-link crash remnant inaccessible to normal readers and writers', async () => {
    const dir = directory()
    const part = path.join(dir, 'a.part')
    const final = path.join(dir, 'asset.png')
    await createRecoveryPart(part, Buffer.from('data'), current)
    vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('interrupted') })
    await expect(publishRecoveryFile(part, final, current)).rejects.toThrow()
    expect(fs.lstatSync(part).nlink).toBe(2)
    await expect(readRecoveryFile(final, 64)).rejects.toThrow()
    await expect(publishRecoveryFile(part, final, current)).rejects.toThrow()
  })

  it('stops when the part was replaced at the authorization boundary', async () => {
    const dir = directory()
    const part = path.join(dir, 'a.part')
    const final = path.join(dir, 'asset.png')
    await createRecoveryPart(part, Buffer.from('old'), current)
    let checks = 0
    await expect(publishRecoveryFile(part, final, () => {
      if (++checks !== 2) return
      fs.renameSync(part, path.join(dir, 'previous'))
      fs.writeFileSync(part, 'new')
    })).rejects.toThrow()
    expect(fs.existsSync(final)).toBe(false)
    expect(fs.readFileSync(part, 'utf8')).toBe('new')
    expect(fs.readFileSync(path.join(dir, 'previous'), 'utf8')).toBe('old')
  })

  it('leaves any interrupted exclusive part in place for the recorded attempt', async () => {
    const part = path.join(directory(), 'a.part')
    await expect(createRecoveryPart(part, Buffer.from('data'), () => {
      if (fs.existsSync(part)) throw new Error('expired')
    })).rejects.toThrow('expired')
    await expect(createRecoveryPart(part, Buffer.from('other'), current)).rejects.toThrow()
    expect(fs.lstatSync(part).size).toBe(0)
  })

  it('never replaces any existing final bytes with random inputs', async () => {
    const dir = directory()
    const part = path.join(dir, 'attempt.part')
    const final = path.join(dir, 'asset.png')
    fs.writeFileSync(part, 'prepared')
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 256 }), async (bytes) => {
      fs.writeFileSync(final, bytes)
      await expect(publishRecoveryFile(part, final, current)).rejects.toThrow()
      expect(fs.readFileSync(final)).toEqual(Buffer.from(bytes))
      expect(fs.readFileSync(part, 'utf8')).toBe('prepared')
    }), { numRuns: 12 })
  })
})

describe('streamRecoveryVideoPart', () => {
  it('writes before requesting another chunk and derives the prefix and digest from actual bytes', async () => {
    const part = path.join(directory(), 'attempt.part')
    const expected = Buffer.alloc(1024 * 1024 + 513, 0xd0)
    expected.write('ftyp', 4)
    let lateWrite!: (chunk: Buffer) => Promise<void>
    const result = await streamRecoveryVideoPart(part, async (write) => {
      expect(fs.lstatSync(part).size).toBe(0)
      lateWrite = write
      let offset = 0
      for (const end of [3, 9, 43, 71, expected.length]) {
        const transport = Buffer.from(expected.subarray(offset, end))
        await write(transport)
        transport.fill(0)
        expect(fs.lstatSync(part).size).toBe(end)
        offset = end
      }
      return Buffer.from('ignored transport return value')
    }, current)
    expect(result).toEqual({
      bytes: expected.length, sha256: createHash('sha256').update(expected).digest('hex'), prefix: expected.subarray(0, 64),
    })
    await expect(lateWrite(Buffer.from('extra'))).rejects.toThrow()
    expect(fs.readFileSync(part).equals(expected)).toBe(true)
  })

  it('keeps a short prefix without padding and acquires the exclusive name before receiving any data', async () => {
    const part = path.join(directory(), 'attempt.part')
    const bytes = Buffer.from('small test payload')
    const receive = vi.fn(async (write: (chunk: Buffer) => Promise<void>) => {
      await write(bytes)
      return Buffer.alloc(0)
    })
    const result = await streamRecoveryVideoPart(part, receive, current)
    expect(result.prefix).toEqual(bytes)
    await expect(streamRecoveryVideoPart(part, receive, current)).rejects.toThrow()
    expect(receive).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(part)).toEqual(bytes)
  })

  it('refuses an empty body or a chunk exceeding the remaining limit even when the receiver suppresses the error', async () => {
    const part = path.join(directory(), 'empty.part')
    await expect(streamRecoveryVideoPart(part, async () => Buffer.from('not written'), current)).rejects.toThrow()
    expect(fs.lstatSync(part).size).toBe(0)
    const large = path.join(directory(), 'large.part')
    await expect(streamRecoveryVideoPart(large, async (write) => {
      await write(Buffer.from('partial'))
      // Simulate a full-limit chunk without allocating or writing 512 MiB.
      const chunk = Object.defineProperty(Buffer.alloc(1), 'length', { value: 512 * 1024 * 1024 })
      await expect(write(chunk)).rejects.toThrow()
      return Buffer.alloc(0)
    }, current)).rejects.toThrow()
    expect(fs.readFileSync(large, 'utf8')).toBe('partial')
  })

  it('keeps interrupted bytes and stops before writing another chunk after a session change', async () => {
    for (const failure of ['disconnect', 'expired']) {
      const dir = directory()
      const part = path.join(dir, 'attempt.part')
      let authorized = true
      await expect(streamRecoveryVideoPart(part, async (write) => {
        await write(Buffer.from('partial'))
        if (failure === 'disconnect') throw new Error(failure)
        authorized = false
        await write(Buffer.from('extra'))
        return Buffer.alloc(0)
      }, () => { if (!authorized) throw new Error('expired') })).rejects.toThrow(failure)
      expect(fs.readdirSync(dir)).toEqual(['attempt.part'])
      expect(fs.readFileSync(part, 'utf8')).toBe('partial')
    }
  })

  it('does not return a digest when flushing the completed file fails', async () => {
    const part = path.join(directory(), 'attempt.part')
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args)
      vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('flush failed'))
      return handle
    })
    await expect(streamRecoveryVideoPart(part, async (write) => {
      await write(Buffer.from('unsynced'))
      return Buffer.alloc(0)
    }, current)).rejects.toThrow('flush failed')
    expect(fs.readFileSync(part, 'utf8')).toBe('unsynced')
  })

  it('calculates the same prefix and digest for arbitrary transport chunk boundaries', async () => {
    const chunks = fc.array(fc.uint8Array({ minLength: 1, maxLength: 128 }), { minLength: 1, maxLength: 7 })
    await fc.assert(fc.asyncProperty(chunks, async (values) => {
      const part = path.join(directory(), 'attempt.part')
      const expected = Buffer.concat(values)
      const result = await streamRecoveryVideoPart(part, async (write) => {
        for (const value of values) await write(Buffer.from(value))
        return Buffer.alloc(0)
      }, current)
      expect(result.bytes).toBe(expected.length)
      expect(result.sha256).toBe(createHash('sha256').update(expected).digest('hex'))
      expect(result.prefix).toEqual(expected.subarray(0, 64))
      expect(fs.readFileSync(part)).toEqual(expected)
    }), { numRuns: 12 })
  })

  it('rejects a same-size replacement or extra hard link before accepting the next chunk', async () => {
    for (const scenario of ['replace', 'link']) {
      const dir = directory()
      const part = path.join(dir, 'attempt.part')
      const saved = path.join(dir, 'saved')
      await expect(streamRecoveryVideoPart(part, async (write) => {
        await write(Buffer.from('partial'))
        if (scenario === 'replace') {
          fs.renameSync(part, saved)
          fs.writeFileSync(part, 'changed')
        } else {
          fs.linkSync(part, saved)
        }
        await write(Buffer.from('extra'))
        return Buffer.alloc(0)
      }, current)).rejects.toThrow()
      expect(fs.readFileSync(saved, 'utf8')).toBe('partial')
      expect(fs.readFileSync(part, 'utf8')).toBe(scenario === 'replace' ? 'changed' : 'partial')
    }
  })

  it('refuses concurrent writes and never certifies a partial result', async () => {
    const part = path.join(directory(), 'attempt.part')
    await expect(streamRecoveryVideoPart(part, async (write) => {
      await Promise.allSettled([write(Buffer.from('first')), write(Buffer.from('second'))])
      return Buffer.from('ignored')
    }, current)).rejects.toThrow()
    expect(fs.readFileSync(part, 'utf8')).toBe('first')
  })
})

describe('discardRecoveryPart', () => {
  const deliveryId = 'ec89c2fe-a579-4362-ae37-e26f199de680'
  const attemptId = '23c7ea1f-be29-4ff6-993c-f48a67b38cef'
  const name = attemptId + '.part'
  function interrupted(...segments: string[]): string {
    const dir = path.join(directory(), ...segments)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, name)
    fs.writeFileSync(file, 'partial')
    return file
  }

  it('removes only the recorded unpublished part, including a crash before the first byte', async () => {
    for (const data of ['', 'partial']) {
      const file = interrupted('recovered', 'v1', deliveryId)
      fs.writeFileSync(file, data)
      await discardRecoveryPart(file, attemptId, current)
      expect(fs.readdirSync(path.dirname(file))).toEqual([])
      await expect(discardRecoveryPart(file, attemptId, current)).rejects.toThrow()
    }
  })

  it('requires both exact UUIDs and the literal recovery layout', async () => {
    for (const segments of [['other', 'v1', deliveryId], ['recovered', 'v2', deliveryId],
      ['recovered', 'v1', deliveryId.toUpperCase()], ['recovered', 'v1', 'relative'], ['recovered', 'v1', deliveryId, 'extra']]) {
      const file = interrupted(...segments)
      await expect(discardRecoveryPart(file, attemptId, current)).rejects.toThrow()
      expect(fs.readFileSync(file, 'utf8')).toBe('partial')
    }
    const file = interrupted('recovered', 'v1', deliveryId)
    for (const id of [deliveryId, attemptId.toUpperCase(), '..']) {
      await expect(discardRecoveryPart(file, id, current)).rejects.toThrow()
    }
    const other = path.join(path.dirname(file), 'asset.png')
    fs.renameSync(file, other)
    await expect(discardRecoveryPart(other, attemptId, current)).rejects.toThrow()
    expect(fs.readFileSync(other, 'utf8')).toBe('partial')
  })

  it('refuses a second name, a published asset or loss of authority', async () => {
    const file = interrupted('recovered', 'v1', deliveryId)
    await expect(discardRecoveryPart(file, attemptId, () => { throw new Error('expired') })).rejects.toThrow('expired')
    const published = path.join(path.dirname(file), 'asset.mp4')
    fs.writeFileSync(published, 'published')
    await expect(discardRecoveryPart(file, attemptId, current)).rejects.toThrow()
    expect(fs.readFileSync(published, 'utf8')).toBe('published')
    expect(fs.readFileSync(file, 'utf8')).toBe('partial')
    const other = interrupted('recovered', 'v1', deliveryId)
    fs.linkSync(other, path.join(directory(), 'another'))
    await expect(discardRecoveryPart(other, attemptId, current)).rejects.toThrow()
    expect(fs.lstatSync(other).nlink).toBe(2)
  })

  it('does not unlink a replacement after the final session check', async () => {
    const file = interrupted('recovered', 'v1', deliveryId)
    let checks = 0
    await expect(discardRecoveryPart(file, attemptId, () => {
      if (++checks === 2) fs.writeFileSync(file, 'changed by another writer')
    })).rejects.toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('changed by another writer')
  })

  it('keeps a different file at the same path even when the open handle still matches', async () => {
    const file = interrupted('recovered', 'v1', deliveryId)
    const other = interrupted('recovered', 'v1', deliveryId)
    const lstat = fs.lstatSync
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {})
    let checks = 0
    await expect(discardRecoveryPart(file, attemptId, () => {
      if (++checks !== 2) return
      // Simulate a different inode at the name without changing the open file's ctime.
      vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => lstat(target === file ? other : target, options))
    })).rejects.toThrow(/已变化/)
    expect(unlink).not.toHaveBeenCalled()
    expect(fs.readFileSync(file, 'utf8')).toBe('partial')
  })
})
