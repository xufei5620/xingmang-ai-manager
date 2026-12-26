import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseUiTrialPreference,
  readUiTrialPreferenceSync,
  uiTrialPreferencePath,
  writeUiTrialPreference,
} from './ui-trial-preference'

const temporaryRoots: string[] = []

function createTempDirectory(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-ui-trial-'))
  temporaryRoots.push(dir)
  return dir
}

afterEach(() => {
  while (temporaryRoots.length > 0) {
    const target = temporaryRoots.pop()
    if (target) fs.rmSync(target, { recursive: true, force: true })
  }
})

describe('ui trial preference store', () => {
  it('parses only version 1 classic/1.0 records', () => {
    expect(parseUiTrialPreference(null)).toBeNull()
    expect(parseUiTrialPreference('{"version":1,"ui":"classic"}')).toBe('classic')
    expect(parseUiTrialPreference('{"version":1,"ui":"1.0"}')).toBe('1.0')
    expect(parseUiTrialPreference('{"version":2,"ui":"1.0"}')).toBeNull()
    expect(parseUiTrialPreference('{"version":1,"ui":"2.0"}')).toBeNull()
    expect(parseUiTrialPreference('[]')).toBeNull()
    expect(parseUiTrialPreference('{bad json')).toBeNull()
  })

  it('writes atomically inside safe data directory and reads back safely', async () => {
    const root = createTempDirectory()
    expect(readUiTrialPreferenceSync(root)).toBeNull()

    await writeUiTrialPreference(root, 'classic')
    expect(readUiTrialPreferenceSync(root)).toBe('classic')

    await writeUiTrialPreference(root, '1.0')
    expect(readUiTrialPreferenceSync(root)).toBe('1.0')

    fs.writeFileSync(uiTrialPreferencePath(root), 'not json', 'utf8')
    expect(readUiTrialPreferenceSync(root)).toBeNull()
  })

  it('ignores symlinks or junctions when reading preference', async () => {
    const root = createTempDirectory()
    const target = path.join(root, 'outside.json')
    fs.writeFileSync(target, '{"version":1,"ui":"classic"}\n', 'utf8')
    const linkPath = uiTrialPreferencePath(root)
    let created = false
    try {
      fs.symlinkSync(target, linkPath, 'file')
      created = true
    } catch {
      created = false
    }
    if (!created) return
    expect(readUiTrialPreferenceSync(root)).toBeNull()
    await expect(writeUiTrialPreference(root, '1.0')).rejects.toThrow(/符号链接|普通文件|目录联接/)
  })
})
