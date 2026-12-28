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
    expect(read).not.toHaveBeenCalled()
    const aside = fs.readdirSync(directory).filter((name) => name.startsWith('prompts.damaged-'))
    expect(aside).toHaveLength(1)
    expect(fs.readFileSync(path.join(directory, aside[0]), 'utf8')).toBe(tooLarge)
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(tooLarge)
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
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
