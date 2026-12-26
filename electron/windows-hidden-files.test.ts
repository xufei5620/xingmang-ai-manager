import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildHiddenFilesScript, createHiddenFilesReader, parseHiddenFiles } from './windows-hidden-files'

let folder: string

beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-hidden-')) })
afterEach(async () => { await fs.promises.rm(folder, { recursive: true, force: true }) })

// 真的 PowerShell 由 e2e/windows-powershell-probes-smoke.mjs 跑。
describe('windows hidden files', () => {
  it('keeps the folder out of the script', () => {
    expect(buildHiddenFilesScript()).toContain('-LiteralPath $folder')
    expect(buildHiddenFilesScript()).toContain('$folder = $env:XINGMANG_HIDDEN_FILES_FOLDER')
  })

  it('reads the list, and refuses anything else', () => {
    expect(parseHiddenFiles('{"names":["a.txt","\\u5de5\\u8d44.xlsx"]}\r\n')).toEqual(new Set(['a.txt', '工资.xlsx']))
    expect(parseHiddenFiles('{"names":[]}')).toEqual(new Set())
    for (const output of ['', '{}', '{"names":"a.txt"}', '{"names":[1]}']) expect(() => parseHiddenFiles(output)).toThrow()
  })

  it('asks again only when the folder changed, a minute passed or the last answer failed', async () => {
    let time = 0
    let asked = 0
    let fails = true
    const list = createHiddenFilesReader({ now: () => time, read: async () => {
      asked += 1
      if (fails) throw new Error('blocked')
      return new Set(['a'])
    } })
    fs.utimesSync(folder, 1_000, 1_000)
    await expect(list(folder)).rejects.toThrow('blocked')
    fails = false
    await Promise.all([list(folder), list(folder)])
    expect(asked).toBe(2)
    fs.utimesSync(folder, 2_000, 2_000)
    await list(folder)
    expect(asked).toBe(3)
    time = 60_000
    expect(await list(folder)).toEqual(new Set(['a']))
    expect(asked).toBe(4)
  })
})
