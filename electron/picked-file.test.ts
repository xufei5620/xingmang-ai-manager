import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { describePickedPicture, describeRefusedFiles, inspectPickedFile, namePicture, PickedPictureError } from './picked-file'
import { RuntimeLogStore } from './runtime-log'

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

  it('puts the name where a sentence only spoke of a picture', () => {
    expect(['该文件不是可用的图片。', '这张图片打不开。', '图片太大了。', '硬盘空间不足。'].map((message) => namePicture(message, '$&.png')))
      .toEqual(['“$&.png”不是可用的图片。', '“$&.png”打不开。', '“$&.png”太大了。', '硬盘空间不足。'])
  })

  it('says why for one file, and only how many for more', () => {
    const refused = (name: string) => ({ name, reason: `“${name}”是空文件，没有内容。` })
    expect(describeRefusedFiles([])).toBeUndefined()
    expect(describeRefusedFiles([refused('a.png')])).toBe('“a.png”是空文件，没有内容。')
    expect(describeRefusedFiles([refused('a.png'), refused('b.png'), refused('c.png')])).toBe('“a.png”等 3 张打不开。')
    expect(describeRefusedFiles([refused('a.zip'), refused('b.png')], '个文件')).toBe('“a.zip”等 2 个文件打不开。')
  })

  it('leaves the file name out of the log and out of the exported feedback', async () => {
    const store = new RuntimeLogStore({ directory: path.join(folder, 'logs'), appName: '星芒AI管理工具', appVersion: '1.0.0', packaged: false })
    store.exception('ipc', 'invoke.failed', new PickedPictureError('empty', path.join(folder, '张三的身份证.png'), limit))
    const report = (await store.captureFeedbackReport()).text
    expect(report).toContain('有图片是空文件，没有内容。')
    expect(report + JSON.stringify(await store.snapshot())).not.toContain('张三')
  })
})
