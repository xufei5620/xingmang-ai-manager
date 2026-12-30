import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { libraryFormat } from './canvas-library'
import { promptsFormat, type StoredPrompts } from './canvas-prompts'
import { readKeptJson, writeKeptJson } from './kept-json-file'

const format = { ...promptsFormat, maximumBytes: 128 }
const empty: StoredPrompts = { version: 1, favorites: [], own: [] }
const withFavorite: StoredPrompts = { ...empty, favorites: ['food-cream-cake'] }
const previous = JSON.stringify(empty)
const tooLarge = 'x'.repeat(format.maximumBytes + 1)

describe('kept JSON recovery', () => {
  let directory: string
  let file: string

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-kept-'))
    file = path.join(directory, 'prompts.json')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  it('only treats a safe integer above the supported version as a newer file', () => {
    fc.assert(fc.property(fc.oneof(fc.integer(), fc.double(), fc.jsonValue()), (version) => {
      const text = JSON.stringify({ version })
      // A version alone is never a valid current document, even if the number matches.
      const newer = typeof version === 'number' && Number.isSafeInteger(version)
      expect(promptsFormat.read(text).state).toBe(newer && version > 1 ? 'newer-version' : 'damaged')
      expect(libraryFormat.read(text).state).toBe(newer && version > 2 ? 'newer-version' : 'damaged')
    }))
  })

  it('does not parse oversized files, including a backup, and can write again without losing either copy', async () => {
    const read = vi.fn(format.read)
    fs.writeFileSync(file, tooLarge)
    fs.writeFileSync(file + '.bak', tooLarge)
    expect(await readKeptJson(file, { ...format, read })).toEqual({ state: 'damaged' })
    expect(read).not.toHaveBeenCalled()
    await writeKeptJson(file, empty, { ...format, read }, () => {})
    // Only the new, bounded text is checked. Neither oversized copy is parsed.
    expect(read.mock.calls).toEqual([[previous]])
    const aside = fs.readdirSync(directory).filter((name) => name.startsWith('prompts.damaged-'))
    expect(aside).toHaveLength(1)
    expect(fs.readFileSync(path.join(directory, aside[0]), 'utf8')).toBe(tooLarge)
    const backups = fs.readdirSync(directory).filter((name) => name.startsWith('prompts.json.damaged-') && name.endsWith('.bak'))
    expect(backups).toHaveLength(1)
    expect(fs.readFileSync(path.join(directory, backups[0]), 'utf8')).toBe(tooLarge)
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
  })

  it.each(['previous', 'current'] as const)('rejects unreadable output before rotating either copy in %s mode', async (mode) => {
    fs.writeFileSync(file, previous)
    const backup = JSON.stringify(withFavorite)
    fs.writeFileSync(file + '.bak', backup)
    const invalid: StoredPrompts = { ...empty, favorites: ['invalid id'] }
    await expect(writeKeptJson(file, invalid, format, () => {}, mode)).rejects.toMatchObject({ code: 'WRITE_FAILED' })
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(backup)
    expect(fs.readdirSync(directory).sort()).toEqual(['prompts.json', 'prompts.json.bak'])
  })

  it('rejects an unsupported output version before creating a file', async () => {
    const next = { ...empty, version: 2 }
    await expect(writeKeptJson<typeof next>(file, next, format, () => {})).rejects.toMatchObject({ code: 'WRITE_FAILED' })
    expect(fs.readdirSync(directory)).toEqual([])
  })

  it('moves an oversized primary out of the way even on a direct write', async () => {
    fs.writeFileSync(file, tooLarge)
    fs.writeFileSync(file + '.bak', previous)
    const next = { ...empty, favorites: ['food-cream-cake'] }
    await writeKeptJson(file, next, format, () => {})
    expect(await readKeptJson(file, format)).toEqual({ state: 'ready', value: next })
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(previous)
  })

  it('keeps a newer backup protected when a damaged primary cannot be used', async () => {
    fs.writeFileSync(file, '{')
    fs.writeFileSync(file + '.bak', '{"version":2}')
    expect(await readKeptJson(file, format)).toMatchObject({ state: 'newer-version' })
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe('{"version":2}')
  })

  it.each([
    { primary: 'missing', original: undefined, backup: '{' },
    { primary: 'damaged', original: '[', backup: tooLarge },
    { primary: 'ready', original: previous, backup: '{"version":1}' },
  ])('preserves damaged copies across two saves with a $primary primary', async ({ primary, original, backup }) => {
    if (original !== undefined) fs.writeFileSync(file, original)
    fs.writeFileSync(file + '.bak', backup)
    await writeKeptJson(file, withFavorite, format, () => {})
    await writeKeptJson(file, empty, format, () => {})

    const saved = fs.readdirSync(directory).filter((name) => name.includes('.damaged-'))
      .map((name) => fs.readFileSync(path.join(directory, name), 'utf8'))
    expect(saved.sort()).toEqual(primary === 'damaged' ? [original, backup].sort() : [backup])
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(JSON.stringify(withFavorite))
  })

  it('keeps damaged backup bytes intact even when they are not valid UTF-8', async () => {
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 256 }), async (bytes) => {
      const folder = fs.mkdtempSync(path.join(directory, 'case-'))
      const target = path.join(folder, 'prompts.json')
      const damaged = Buffer.from([0xff, ...bytes])
      fs.writeFileSync(target, previous)
      fs.writeFileSync(target + '.bak', damaged)
      await writeKeptJson(target, withFavorite, format, () => {})
      const kept = fs.readdirSync(folder).filter((name) => name.startsWith('prompts.json.damaged-') && name.endsWith('.bak'))
      expect(kept).toHaveLength(1)
      expect(fs.readFileSync(path.join(folder, kept[0]))).toEqual(damaged)
    }), { numRuns: 12 })
  })

  it.each([previous, '{', undefined])('sets a newer backup aside before saving with primary %s', async (original) => {
    if (original !== undefined) fs.writeFileSync(file, original)
    const newer = '{"version":2,"title":"新版原件"}'
    fs.writeFileSync(file + '.bak', newer)
    await writeKeptJson(file, withFavorite, format, () => {})
    if (original === previous) expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(previous)
    const saved = fs.readdirSync(directory).filter((name) => name.startsWith('prompts.json.newer-') && name.endsWith('.bak'))
    expect(saved).toHaveLength(1)
    await writeKeptJson(file, empty, format, () => {})
    expect(fs.readFileSync(path.join(directory, saved[0]), 'utf8')).toBe(newer)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(JSON.stringify(withFavorite))
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
  })

  it('never moves a newer primary or its backup on a direct write', async () => {
    const newer = '{"version":2}'
    fs.writeFileSync(file, newer)
    fs.writeFileSync(file + '.bak', '{')
    await expect(writeKeptJson(file, empty, format, () => {})).rejects.toThrow('更新的版本存的')
    expect(fs.readFileSync(file, 'utf8')).toBe(newer)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe('{')
    expect(fs.readdirSync(directory)).toHaveLength(2)
  })

  it('protects a newer primary on a direct write even with invalid UTF-8 in its body', async () => {
    fs.writeFileSync(file + '.bak', previous)
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2 }), fc.integer({ min: 0, max: 5 }), async (version, offset) => {
      const newer = Buffer.from(JSON.stringify({ title: '新版', version }))
      newer[newer.indexOf('新') + offset] = 0xff
      fs.writeFileSync(file, newer)
      await expect(writeKeptJson(file, withFavorite, format, () => {})).rejects.toThrow('更新的版本')
      expect(fs.readFileSync(file)).toEqual(newer)
      expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(previous)
      expect(fs.readdirSync(directory).sort()).toEqual(['prompts.json', 'prompts.json.bak'])
    }), { numRuns: 12 })
  })

  it('protects a complete newer version header before a broken JSON body on direct writes', async () => {
    fs.writeFileSync(file + '.bak', previous)
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2 }), fc.string({ maxLength: 10 }), async (version, tail) => {
      const newer = Buffer.from(' { "version" : ' + version + ', "text":"\\q' + tail + '"}')
      fs.writeFileSync(file, newer)
      await expect(writeKeptJson(file, withFavorite, format, () => {})).rejects.toThrow('更新的版本')
      expect(await readKeptJson(file, format)).toEqual({ state: 'newer-version' })
      expect(fs.readFileSync(file)).toEqual(newer)
      expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(previous)
      expect(fs.readdirSync(directory).sort()).toEqual(['prompts.json', 'prompts.json.bak'])
    }), { numRuns: 12 })
  })

  it('uses the same safe integer rule for complete numeric version tokens before broken prompt text', () => {
    for (const token of ['2.0', '2e0', '0.2e+1', '20E-1', '2.5', '1e0', '2e999', '9007199254740992.0']) {
      const header = '{ "version": ' + token + ', "text":'
      expect(promptsFormat.read(header + '"\\q"}').state).toBe(promptsFormat.read(header + '"x"}').state)
    }
    for (const token of ['2.', '2.e0', '.2e1', '02.0', '+2', '2e-', '2e0x', '0x2']) {
      expect(promptsFormat.read('{"version":' + token + ',').state).toBe('damaged')
    }
  })

  it('does not infer a newer prompt version from a nested, partial or invalid header', () => {
    for (const header of ['{"meta":{"version":2}', '{"version":2', '{"version":1,', '{"version":2.5,', '{"version":"2",',
      '{"version":02,', '{"version":9007199254740992,', '{"text":"\\"version\\":2,']) {
      expect(promptsFormat.read(header).state).toBe('damaged')
    }
  })

  it('does not replace a newer backup changed during the rename retry', async () => {
    fs.writeFileSync(file, previous)
    fs.writeFileSync(file + '.bak', '{"version":2}')
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce((source) => {
      fs.writeFileSync(source, '{"version":123}')
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    })
    await expect(writeKeptJson(file, withFavorite, format, () => {})).rejects.toThrow('没有存上')
    expect(rename).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe('{"version":123}')
  })

  it.each([previous, '{', undefined])('does not overwrite a backup replaced during a retry, starting with %s', async (backup) => {
    fs.writeFileSync(file, previous)
    if (backup !== undefined) fs.writeFileSync(file + '.bak', backup)
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
      fs.writeFileSync(file + '.bak', '{"version":3}')
      throw Object.assign(new Error('locked'), { code: 'EBUSY' })
    })
    await expect(writeKeptJson(file, withFavorite, format, () => {})).rejects.toThrow('没有存上')
    expect(rename).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe('{"version":3}')
  })

  it('stops before moving either copy if the backup cannot be read', async () => {
    fs.writeFileSync(file, '[')
    fs.writeFileSync(file + '.bak', previous)
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' })
    const open = fs.promises.open.bind(fs.promises)
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...parameters) => {
      if (parameters[0] === file + '.bak') throw denied
      return open(...parameters)
    })
    await expect(writeKeptJson(file, withFavorite, format, () => {})).rejects.toBe(denied)
    expect(fs.readFileSync(file, 'utf8')).toBe('[')
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(previous)
  })

  it('preserves a replacement saved after the damaged file was moved', async () => {
    fs.writeFileSync(file, '{')
    const move = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((source, target) => {
      move(source, target)
      fs.writeFileSync(source, '{"version":3}')
    })
    await expect(writeKeptJson(file, empty, format, () => {})).rejects.toThrow('没有存上')
    expect(fs.readFileSync(file, 'utf8')).toBe('{"version":3}')
  })

  it('does not treat an inaccessible primary as corrupt or hide it with the backup', async () => {
    fs.writeFileSync(file, previous)
    fs.writeFileSync(file + '.bak', previous)
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' })
    vi.spyOn(fs.promises, 'open').mockRejectedValue(denied)
    await expect(readKeptJson(file, format)).rejects.toBe(denied)
    await expect(writeKeptJson(file, empty, format, () => {})).rejects.toBe(denied)
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
  })

  it('retries a short lock while preserving a damaged original', async () => {
    fs.writeFileSync(file, '{')
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' })
    })
    await writeKeptJson(file, empty, format, () => {})
    expect(rename).toHaveBeenCalledTimes(2)
    expect(fs.readFileSync(rename.mock.calls[1][1], 'utf8')).toBe('{')
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
  })

  it.each(['account', 'target', 'source'])('stops if the %s changes before a retry', async (changed) => {
    fs.writeFileSync(file, '{')
    let switched = false
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce((source, target) => {
      if (changed === 'account') switched = true
      if (changed === 'target') fs.writeFileSync(target, 'keep')
      if (changed === 'source') fs.writeFileSync(source, '{"version":3}')
      throw Object.assign(new Error('locked'), { code: 'EPERM' })
    })
    await expect(writeKeptJson(file, empty, format, () => {
      if (switched) throw new Error('account changed')
    })).rejects.toThrow(changed === 'account' ? 'account changed' : '没有存上')
    expect(rename).toHaveBeenCalledTimes(1)
    if (changed === 'target') expect(fs.readFileSync(rename.mock.calls[0][1], 'utf8')).toBe('keep')
    expect(fs.readFileSync(file, 'utf8')).toBe(changed === 'source' ? '{"version":3}' : '{')
  })
})
