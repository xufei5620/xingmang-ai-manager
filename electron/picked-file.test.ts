import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { describePickedPicture, inspectPickedFile, PickedPictureError } from './picked-file'

const limit = 20 * 1024 * 1024
let folder = ''

beforeEach(() => { folder = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-picked-file-')) })
afterEach(async () => { await fs.promises.rm(folder, { recursive: true, force: true }) })

function write(name: string, size: number): string {
  const filePath = path.join(folder, name)
  fs.writeFileSync(filePath, '')
  fs.truncateSync(filePath, size)
  return filePath
}

describe('a picked file that cannot be used', () => {
  it('tells an empty file, one that is too large and one that cannot be read apart', async () => {
    expect(await inspectPickedFile(write('empty.png', 0), limit)).toBe('empty')
    expect(await inspectPickedFile(write('large.png', limit + 1), limit)).toBe('too-large')
    expect(await inspectPickedFile(write('fine.png', limit), limit)).toBe('unreadable')
    expect(await inspectPickedFile(path.join(folder, 'gone.png'), limit)).toBe('unreadable')
    expect(await inspectPickedFile(folder, limit)).toBe('unreadable')
  })

  it('says one thing at a time', () => {
    expect((['empty', 'too-large', 'unreadable'] as const).map((problem) => describePickedPicture(problem, 'a.png', limit))).toEqual([
      '“a.png”是空文件，没有内容。',
      '“a.png”超过 20 MB，请更换较小的图片。',
      '“a.png”无法读取，可能已被移走、正被其他程序使用，或没有权限。',
    ])
  })

  it('names the file to the customer only, without its folder', () => {
    const error = new PickedPictureError('empty', path.join(folder, 'a.png'), limit)
    expect(error).toMatchObject({ message: '有图片是空文件，没有内容。', customerMessage: '“a.png”是空文件，没有内容。' })
  })
})
