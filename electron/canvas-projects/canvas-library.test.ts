import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { publishGenerationResult, stashGenerationResult } from '../generation-results'
import { brokenPng, canvasFixture, plainVideo, removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { buildAssetTitle, createCanvasLibrary, libraryFormat } from './canvas-library'

afterEach(removeCanvasFixtures)

async function opened() {
  const fixture = await canvasFixture()
  return { fixture, folder: fixture.folder(), library: createCanvasLibrary({ now: fixture.now }), projectId: randomUUID() }
}

describe('canvas library', () => {
  it('recovers a previous list for a fractional version but protects a real newer version', async () => {
    const { fixture, folder, library, projectId } = await opened()
    const saved = await library.add(folder, projectId, await solidPng(10, 10), { title: '杯子', origin: 'imported' })
    const file = path.join(fixture.account(), 'projects', 'v1', 'library.json')
    fs.copyFileSync(file, file + '.bak')
    fs.writeFileSync(file, '{"version":2.5}')
    expect((await library.list(folder, undefined, 9)).assets).toEqual([saved])
    fs.writeFileSync(file, '{"version":3}')
    await expect(library.list(folder, undefined, 9)).rejects.toMatchObject({ code: 'NEWER_VERSION' })
    expect(libraryFormat.read('{"version":1.5}').state).toBe('damaged')
  })

  it('can register a picture while keeping the only newer backup of the asset list', async () => {
    const { fixture, folder, library, projectId } = await opened()
    const directory = path.join(fixture.account(), 'projects', 'v1')
    fs.mkdirSync(directory, { recursive: true })
    const newer = '{"version":3,"title":"原清单"}'
    fs.writeFileSync(path.join(directory, 'library.json.bak'), newer)
    await expect(library.list(folder, undefined, 9)).rejects.toMatchObject({ code: 'NEWER_VERSION' })
    const asset = await library.add(folder, projectId, await solidPng(10, 10), { title: '杯子', origin: 'imported' })
    expect((await library.list(folder, undefined, 9)).assets).toEqual([asset])
    const kept = fs.readdirSync(directory).filter((name) => name.startsWith('library.json.newer-'))
    expect(kept).toHaveLength(1)
    expect(fs.readFileSync(path.join(directory, kept[0]), 'utf8')).toBe(newer)
  })

  it('stores an imported picture and reads back the same bytes by its number', async () => {
    const { fixture, folder, library, projectId } = await opened()
    const bytes = await solidPng(30, 20)
    const asset = await library.add(folder, projectId, bytes, { title: '杯子', origin: 'imported' })
    expect(asset).toMatchObject({ title: '杯子', origin: 'imported', width: 30, height: 20 })
    expect(await library.read(folder, asset.assetId)).toMatchObject({ bytes, mimeType: 'image/png', width: 30, height: 20 })
    expect(fs.existsSync(path.join(fixture.account(), 'stash', 'v1', projectId))).toBe(true)
    const left = fs.readdirSync(path.join(fixture.account(), 'stash'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    expect(left).toEqual([])
  })

  it('pages through the newest first and hides what was put away', async () => {
    const { folder, library, projectId } = await opened()
    const ids: string[] = []
    for (let index = 0; index < 3; index += 1) {
      ids.unshift((await library.add(folder, projectId, await solidPng(10 + index, 10), { title: `图 ${index}`, origin: 'local' })).assetId)
    }
    const first = await library.list(folder, undefined, 2)
    expect(first.assets.map(({ assetId }) => assetId)).toEqual(ids.slice(0, 2))
    const rest = await library.list(folder, first.nextCursor, 2)
    expect(rest.assets.map(({ assetId }) => assetId)).toEqual(ids.slice(2))
    expect(rest.nextCursor).toBeUndefined()
    await library.setRemoved(folder, ids[0], true)
    expect((await library.list(folder, undefined, 9)).assets).toHaveLength(2)
    // A canvas that uses it still shows it.
    expect((await library.read(folder, ids[0])).width).toBe(12)
    await library.setRemoved(folder, ids[0], false)
    expect((await library.list(folder, undefined, 9)).assets).toHaveLength(3)
  })

  it('refuses files that are not pictures', async () => {
    const { folder, library, projectId } = await opened()
    for (const bytes of [Buffer.from('<svg/>'), Buffer.alloc(0), brokenPng()]) {
      await expect(library.add(folder, projectId, bytes, { title: 'x', origin: 'imported' })).rejects.toMatchObject({ code: 'PICTURE_UNSUPPORTED' })
    }
    expect((await library.list(folder, undefined, 9)).assets).toEqual([])
  })

  it('says that a picture stayed in the folder on the lost drive, and shows it again once the drive is back', async () => {
    const { fixture, folder, library, projectId } = await opened()
    const later = vi.spyOn(performance, 'now')
    const bytes = await solidPng(30, 20)
    const { assetId } = await library.add(folder, projectId, bytes, { title: '杯子', origin: 'imported' })
    const before = path.join(fixture.base, '素材')
    fs.renameSync(before, before + '-unplugged')
    await fixture.inbox.mediaRoots.replaceLost(7, path.join(fixture.base, '新素材'))
    const current = fixture.folder()
    await expect(library.read(current, assetId)).rejects.toMatchObject({ code: 'PICTURE_ELSEWHERE', message: '图片在原来的素材文件夹里，接上那块硬盘后再试。' })

    fs.renameSync(before + '-unplugged', before)
    later.mockReturnValue(performance.now() + 60_000)
    expect(await library.read(current, assetId)).toMatchObject({ bytes, width: 30, height: 20 })
    // 两边都接着，还是没有它：不能再说在原来那边。
    await expect(library.read(current, randomUUID())).rejects.toMatchObject({ code: 'NOT_FOUND' })
    // 原来那边的一个字都没动，新加的只进现在这个文件夹。
    fs.writeFileSync(path.join(before, 'xm-account', 'user-7', 'assets', 'v1', projectId, assetId + '.png'), await solidPng(30, 20, [0, 0, 0, 255]))
    await expect(library.read(current, assetId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    later.mockRestore()
  })

  it('does not show a picture that was changed on disk or belongs to someone else', async () => {
    const { fixture, folder, library, projectId } = await opened()
    const { assetId } = await library.add(folder, projectId, await solidPng(10, 10), { title: 'x', origin: 'imported' })
    await expect(library.read(folder, randomUUID())).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(library.read(folder, '../../../secret')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    fs.writeFileSync(path.join(fixture.account(), 'assets', 'v1', projectId, assetId + '.png'), await solidPng(10, 10, [0, 0, 0, 255]))
    await expect(library.read(folder, assetId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await fixture.switchAccount(8)
    await expect(library.read(fixture.folder(), assetId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('keeps a damaged list aside and starts a new one', async () => {
    const { fixture, folder, library, projectId } = await opened()
    const { assetId } = await library.add(folder, projectId, await solidPng(10, 10), { title: 'x', origin: 'imported' })
    const directory = path.join(fixture.account(), 'projects', 'v1')
    fs.writeFileSync(path.join(directory, 'library.json'), '[')
    await library.add(folder, projectId, await solidPng(11, 10), { title: 'y', origin: 'imported' })
    expect(fs.readdirSync(directory).some((name) => name.startsWith('library.damaged-'))).toBe(true)
    expect((await library.read(folder, assetId)).width).toBe(10)
  })

  /** The way generation-desk.ts puts a finished clip into the folder. */
  async function storedVideo(bytes = plainVideo(720, 1280, 10_040)) {
    const context = await opened()
    const { fixture, folder, projectId } = context
    const key = { projectId, requestId: randomUUID() }
    const { objectId, relativePath } = await folder.change(async (root) => publishGenerationResult(
      { owner: folder.owner, userData: folder.userData, assertCurrent: folder.assertCurrent }, root, key, await stashGenerationResult(root, key, bytes, folder.assertCurrent),
    ))
    return { ...context, bytes, assetId: objectId, file: path.join(fixture.account(), relativePath) }
  }

  it('measures a stored video and lists it without ever taking it for a picture', async () => {
    const { fixture, folder, library, assetId, bytes } = await storedVideo()
    const video = await library.measureVideo(folder, assetId)
    expect(video).toEqual({ assetId, kind: 'video', width: 720, height: 1280, durationSeconds: 10.04 })
    expect(await library.register(folder, video, { title: '跑鞋', origin: 'generated', modelName: 'MiniMax H3 Base' })).toMatchObject({ kind: 'video', durationSeconds: 10.04 })
    expect((await library.list(folder, undefined, 9)).assets).toMatchObject([{ assetId, kind: 'video', title: '跑鞋', width: 720, height: 1280, durationSeconds: 10.04 }])
    // A version that knows no videos says "please update" instead of putting the list aside as damaged.
    expect(JSON.parse(fs.readFileSync(path.join(fixture.account(), 'projects', 'v1', 'library.json'), 'utf8')).version).toBe(2)
    await expect(library.read(folder, assetId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await library.openVideo(folder, assetId, async (handle, size) => (await handle.read(Buffer.alloc(size), 0, size, 0)).buffer)).toEqual(bytes)
  })

  it('keeps a paid clip whose size cannot be told', async () => {
    const { folder, library, assetId } = await storedVideo(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]))
    const video = await library.measureVideo(folder, assetId)
    expect(video).toEqual({ assetId, kind: 'video', width: 1, height: 1 })
    expect(await library.register(folder, video, { title: '', origin: 'generated' })).toMatchObject({ title: '视频' })
  })

  it('opens no video that was exchanged, linked, moved away or belongs to someone else', async () => {
    const { fixture, folder, library, assetId, bytes, file } = await storedVideo()
    const open = (from = folder, id = assetId) => library.openVideo(from, id, async (_handle, size) => size)
    expect(await open()).toBe(bytes.length)
    await expect(open(folder, '../../../secret')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const aside = path.join(fixture.base, 'aside.mp4')
    fs.renameSync(file, aside)
    await expect(open()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    // Not the size on record, the right size but no MP4, a second name for the file.
    fs.writeFileSync(file, Buffer.concat([bytes, Buffer.from('x')]))
    await expect(open()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    fs.writeFileSync(file, Buffer.alloc(bytes.length, 1))
    await expect(open()).rejects.toThrow('MP4')
    fs.rmSync(file)
    fs.linkSync(aside, file)
    await expect(open()).rejects.toThrow()
    fs.rmSync(file)
    fs.renameSync(aside, file)
    // Changed while it is being read.
    await expect(library.openVideo(folder, assetId, async () => fs.writeFileSync(file, Buffer.alloc(bytes.length, 2)))).rejects.toThrow()
    fs.writeFileSync(file, bytes)
    await fixture.switchAccount(8)
    await expect(open()).rejects.toThrow()
    await expect(open(fixture.folder())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('says that a video stayed in the folder on the lost drive, and plays it again once the drive is back', async () => {
    const { fixture, library, assetId, bytes, file } = await storedVideo()
    const later = vi.spyOn(performance, 'now')
    const before = path.join(fixture.base, '素材')
    fs.renameSync(before, before + '-unplugged')
    await fixture.inbox.mediaRoots.replaceLost(7, path.join(fixture.base, '新素材'))
    const current = fixture.folder()
    const open = () => library.openVideo(current, assetId, async (_handle, size) => size)
    await expect(open()).rejects.toMatchObject({ code: 'PICTURE_ELSEWHERE', message: '视频在原来的素材文件夹里，接上那块硬盘后再试。' })

    fs.renameSync(before + '-unplugged', before)
    later.mockReturnValue(performance.now() + 60_000)
    expect(await open()).toBe(bytes.length)
    expect(await library.measureVideo(current, assetId)).toMatchObject({ kind: 'video', width: 720, height: 1280 })
    // The clip is there and was opened: a full disk on the other end is not a missing drive.
    await expect(library.openVideo(current, assetId, async () => { throw new Error('ENOSPC') })).rejects.toThrow('ENOSPC')
    fs.rmSync(file)
    await expect(open()).rejects.toMatchObject({ code: 'NOT_FOUND', message: '没有找到这段视频，可能已经移走了。' })
    later.mockRestore()
  })

  it('makes a short one-line title from a description', () => {
    expect(buildAssetTitle('  一只\n橘猫   坐着 ', '图片')).toBe('一只 橘猫 坐着')
    expect(buildAssetTitle('长'.repeat(80), '图片')).toBe('长'.repeat(40))
    expect(buildAssetTitle(' \n ', '图片')).toBe('图片')
  })
})
