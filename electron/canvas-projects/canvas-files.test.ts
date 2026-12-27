import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCanvasCodec, type NativeImageFactory } from './canvas-codec'
import { addPictureToFolder, addVideoToFolder, copyPickedVideo, readPickedPicture, writePickedPicture } from './canvas-files'
import { plainVideo, solidPng } from './canvas-fixture.test-support'

let folder = ''

beforeEach(() => { folder = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-canvas-files-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.promises.rm(folder, { recursive: true, force: true })
})

describe('canvas files', () => {
  it('reads a picked picture and refuses an empty or linked one', async () => {
    const file = path.join(folder, '杯子.png')
    const bytes = await solidPng(4, 4)
    fs.writeFileSync(file, bytes)
    expect(await readPickedPicture(file)).toEqual({ name: '杯子.png', bytes })
    fs.linkSync(file, path.join(folder, 'link.png'))
    await expect(readPickedPicture(path.join(folder, 'link.png'))).rejects.toThrow()
  })

  it('says whether a picked picture is empty, too large or unreadable', async () => {
    fs.writeFileSync(path.join(folder, 'empty.png'), '')
    fs.writeFileSync(path.join(folder, 'large.png'), await solidPng(4, 4))
    fs.truncateSync(path.join(folder, 'large.png'), 64 * 1024 * 1024 + 1)
    for (const [name, message] of [
      ['empty.png', '“empty.png”是空文件，没有内容。'],
      ['large.png', '“large.png”超过 64 MB，请更换较小的图片。'],
      ['gone.png', '“gone.png”无法读取，可能已被移走、正被其他程序使用，或没有权限。'],
    ]) await expect(readPickedPicture(path.join(folder, name)), name).rejects.toMatchObject({ code: 'PICTURE_UNSUPPORTED', message })
  })

  it('replaces the file the customer agreed to replace', async () => {
    const file = path.join(folder, 'out.png')
    fs.writeFileSync(file, 'old')
    await writePickedPicture(file, Buffer.from('new'))
    expect(fs.readFileSync(file, 'utf8')).toBe('new')
    await expect(writePickedPicture('out.png', Buffer.from('new'))).rejects.toThrow()
  })

  it('never replaces a file when several go into one folder', async () => {
    fs.writeFileSync(path.join(folder, '杯子.png'), 'mine')
    await addPictureToFolder(folder, '杯子.png', Buffer.from('one'))
    await addPictureToFolder(folder, '杯子.png', Buffer.from('two'))
    expect(fs.readdirSync(folder).sort()).toEqual(['杯子 2.png', '杯子 3.png', '杯子.png'])
    expect(fs.readFileSync(path.join(folder, '杯子.png'), 'utf8')).toBe('mine')
    await expect(addPictureToFolder(folder, '../out.png', Buffer.from('x'))).rejects.toThrow()
  })

  it('copies a video as a file, over the one the customer agreed to replace and beside the others', async () => {
    const source = path.join(folder, 'source.mp4')
    const film = plainVideo(1280, 720, 5_000, 3 * 1024 * 1024)
    fs.writeFileSync(source, film)
    const readFile = vi.spyOn(fs.promises, 'readFile')
    const target = path.join(folder, 'out.mp4')
    fs.writeFileSync(target, 'old')
    await copyPickedVideo(source, target)
    expect(fs.readFileSync(target)).toEqual(film)
    await addVideoToFolder(folder, 'out.mp4', source)
    expect(fs.readdirSync(folder).sort()).toEqual(['out 2.mp4', 'out.mp4', 'source.mp4'])
    expect(readFile).not.toHaveBeenCalled()
    await expect(copyPickedVideo(source, 'out.mp4')).rejects.toThrow()
    await expect(addVideoToFolder(folder, '../out.mp4', source)).rejects.toThrow()
  })

  it('keeps the old copy and leaves nothing half done when a video cannot be written', async () => {
    const target = path.join(folder, 'out.mp4')
    fs.writeFileSync(target, 'old')
    await expect(copyPickedVideo(path.join(folder, 'gone.mp4'), target)).rejects.toThrow()
    await expect(addVideoToFolder(folder, 'new.mp4', path.join(folder, 'gone.mp4'))).rejects.toThrow()
    const source = path.join(folder, 'source.mp4')
    fs.writeFileSync(source, plainVideo())
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }))
    await expect(copyPickedVideo(source, target)).rejects.toThrow('full')
    expect(fs.readdirSync(folder).sort()).toEqual(['out.mp4', 'source.mp4'])
    expect(fs.readFileSync(target, 'utf8')).toBe('old')
  })

  it('leaves no half file behind when the disk is full', async () => {
    const open = fs.promises.open.bind(fs.promises)
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...parameters) => {
      const handle = await open(...parameters)
      vi.spyOn(handle, 'writeFile').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }))
      return handle
    })
    await expect(addPictureToFolder(folder, '杯子.png', Buffer.from('one'))).rejects.toThrow('full')
    expect(fs.readdirSync(folder)).toEqual([])
  })
})

describe('canvas codec', () => {
  function factory(width: number, height: number, alpha: number) {
    const resize = vi.fn(({ width: across = 0, height: down = 0 }: { width?: number; height?: number }) => image(across, down))
    function image(across: number, down: number): ReturnType<NativeImageFactory['createFromBuffer']> {
      const bitmap = Buffer.alloc(across * down * 4)
      for (let index = 0; index < bitmap.length; index += 4) bitmap.set([alpha, 0, 0, alpha], index)
      return {
        isEmpty: () => across === 0, getSize: () => ({ width: across, height: down }), toBitmap: () => bitmap,
        toPNG: () => Buffer.from('png'), toJPEG: () => Buffer.from('jpeg'), resize: resize as never,
      }
    }
    return { resize, createFromBuffer: vi.fn(() => image(width, height)) }
  }

  it('decodes to plain colour values and gives up on an unreadable picture', async () => {
    const native = factory(4, 2, 128)
    const pixels = createCanvasCodec(native).decode(await solidPng(4, 2))!
    expect([...pixels.rgba.subarray(0, 4)]).toEqual([0, 0, 255, 128])
    expect(createCanvasCodec(factory(0, 0, 0)).decode(await solidPng(4, 2))).toBeNull()
    expect(createCanvasCodec(native).decode(Buffer.from('nothing'))).toBeNull()
  })

  it('shrinks to the longest edge and keeps transparency', async () => {
    const clear = factory(1_000, 500, 10)
    expect(createCanvasCodec(clear).shrink(await solidPng(4, 2), 480)).toMatchObject({ mimeType: 'image/png' })
    expect(clear.resize).toHaveBeenCalledWith({ width: 480, height: 240, quality: 'good' })
    expect(createCanvasCodec(factory(1_000, 500, 255)).shrink(await solidPng(4, 2), 480)).toMatchObject({ mimeType: 'image/jpeg' })
  })
})
