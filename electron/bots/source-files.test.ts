import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readSourceFiles, sourceLimits } from './source-files'
import type { FolderGuardContext } from './tidy-folder'

let home = ''
let folder = ''

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-sources-')))
  folder = path.join(home, '资料')
  fs.mkdirSync(folder)
})
afterEach(async () => { await fs.promises.rm(home, { recursive: true, force: true }) })

function read(name: string) {
  const context: FolderGuardContext = { platform: process.platform === 'win32' ? 'win32' : 'linux', home, ownFolders: [] }
  return readSourceFiles(folder, context, [name], new AbortController().signal, () => undefined)
}

describe('reading the chosen files', () => {
  it('says whether a file is missing, too large, in use or empty', async () => {
    fs.writeFileSync(path.join(folder, '大的.csv'), '')
    fs.truncateSync(path.join(folder, '大的.csv'), sourceLimits.fileBytes + 1)
    fs.writeFileSync(path.join(folder, '空的.xlsx'), '')
    fs.writeFileSync(path.join(folder, '坏的.xlsx'), 'not a workbook')
    fs.mkdirSync(path.join(folder, '打不开.csv'))
    for (const [name, message] of [
      ['没有.csv', '找不到“没有.csv”'],
      ['大的.csv', '“大的.csv”超过 10 MB'],
      ['打不开.csv', '无法读取“打不开.csv”，可能正在使用'],
      ['空的.xlsx', '“空的.xlsx”是空文件，没有内容'],
      ['坏的.xlsx', '无法读取“坏的.xlsx”，文件可能已损坏或设有密码'],
    ]) await expect(read(name), name).rejects.toThrow(message)
  })

  it('still takes an empty text file', async () => {
    fs.writeFileSync(path.join(folder, '空的.txt'), '')
    expect(await read('空的.txt')).toEqual([{ kind: 'text', name: '空的.txt', text: '' }])
  })
})
