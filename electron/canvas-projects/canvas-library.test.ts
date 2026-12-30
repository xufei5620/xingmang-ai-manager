import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as images from '../ai-asset-store'
import { publishGenerationResult, stashGenerationResult } from '../generation-results'
import { brokenPng, canvasFixture, plainVideo, removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { buildAssetTitle, createCanvasLibrary, libraryFormat } from './canvas-library'

afterEach(removeCanvasFixtures)

async function opened() {
  const fixture = await canvasFixture()
  return { fixture, folder: fixture.folder(), library: createCanvasLibrary({ now: fixture.now }), projectId: randomUUID() }
}

describe('canvas library', () => {
  it('drops pending slots if the session check at the end of the lock fails', async () => {
    const { library, folder } = await opened()
    const interrupted: typeof folder = {
      ...folder,
      async change(work) {
        await folder.change(work)
        throw new Error('login changed')
      },
    }
    const changed = vi.fn()
    await expect(library.reserve(interrupted, [randomUUID()], changed)).rejects.toThrow('login changed')
    await expect(library.requireRoom(folder, 5_000)).resolves.toBeUndefined()
    expect(changed).not.toHaveBeenCalled()
  })

  it('isolates occupied slots by site and user and keeps a slot across a fresh login', async () => {
    const { fixture, library, folder } = await opened()
    const historical = await canvasFixture({ siteId: 'solov-api' })
    const slot = randomUUID()
    await library.reserve(folder, [slot], vi.fn())
    await expect(library.requireRoom(historical.folder(), 5_000)).resolves.toBeUndefined()
    await fixture.switchAccount(8)
    await expect(library.requireRoom(fixture.folder(), 5_000)).resolves.toBeUndefined()
    await fixture.switchAccount(7)
    await expect(library.requireRoom(fixture.folder(), 5_000)).rejects.toMatchObject({ code: 'LIMIT_REACHED' })
    await library.release(fixture.folder(), [slot], vi.fn())
    await expect(library.requireRoom(fixture.folder(), 5_000)).resolves.toBeUndefined()
  })

  it('keeps every live entry when the library fills up and checks room before publishing an import', async () => {
    const { fixture, folder, library, projectId } = await opened()
    const directory = path.join(fixture.account(), 'projects', 'v1')
    fs.mkdirSync(directory, { recursive: true })
    const file = path.join(directory, 'library.json')
    const assets = Array.from({ length: 5_000 }, (_, index) => ({
      assetId: randomUUID(), title: `图 ${index}`, origin: 'generated', modelName: null, width: 8, height: 8,
      createdAt: new Date(fixture.now()).toISOString(), removedAt: index === 5 ? new Date(fixture.now()).toISOString() : null,
    }))
    fs.writeFileSync(file, JSON.stringify({ version: 1, assets }))
    const next = { assetId: randomUUID(), width: 10, height: 10 }
    await library.register(folder, next, { title: '最后一张', origin: 'generated' })
    const full = fs.readFileSync(file, 'utf8')
    expect(await library.describe(folder, assets[4999].assetId)).toMatchObject({ title: '图 4999' })
    await library.register(folder, next, { title: '同一张', origin: 'generated' })
    await expect(library.register(folder, { ...next, assetId: randomUUID() }, { title: '另一张', origin: 'generated' }))
      .rejects.toMatchObject({ code: 'LIMIT_REACHED', message: expect.stringContaining('5000') })
    await expect(library.add(folder, projectId, await solidPng(10, 10), { title: '导入', origin: 'imported' }))
      .rejects.toMatchObject({ code: 'LIMIT_REACHED' })
    expect(fs.existsSync(path.join(fixture.account(), 'stash', 'v1', projectId))).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(full)
  })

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

  it('keeps the first paid picture even when its dimensions cannot be measured', async () => {
    const { folder, library, projectId } = await opened()
    const bytes = await solidPng(30, 20)
    const key = { projectId, requestId: randomUUID() }
    const { objectId } = await folder.change(async (root) => publishGenerationResult(
      { owner: folder.owner, userData: folder.userData, assertCurrent: folder.assertCurrent }, root, key, await stashGenerationResult(root, key, bytes, folder.assertCurrent),
    ))
    const inspect = vi.spyOn(images, 'inspectAiImage').mockReturnValueOnce({ mimeType: 'image/png', extension: 'png' })
    try {
      const picture = await library.read(folder, objectId)
      const saved = await library.register(folder, picture, { title: '第一张', origin: 'generated' })
      expect((await createCanvasLibrary().list(folder, undefined, 9)).assets).toEqual([saved])
      expect(picture).toMatchObject({ width: 1, height: 1, bytes })
      expect(saved).toMatchObject({ assetId: objectId, width: 1, height: 1 })
      // Pixel limits for editing must still see the real dimensions, even above the list limit.
      inspect.mockReturnValueOnce({ mimeType: 'image/png', extension: 'png', width: 100_001, height: 4096 })
      expect(await library.read(folder, objectId)).toMatchObject({ width: 100_001, height: 4096 })
    } finally {
      inspect.mockRestore()
    }
  })

  it('keeps the newest picture and truncates only the display name at 120 code points', async () => {
    const { fixture, folder, library, projectId } = await opened()
    const previous = await library.add(folder, projectId, await solidPng(10, 10), { title: '原图', origin: 'local' })
    const prefix = '图'.repeat(119) + '🌌'
    const asset = { assetId: randomUUID(), width: 100_000, height: 1 }
    const saved = await library.register(folder, asset, { title: '新图', origin: 'generated', modelName: prefix + '完整版' })
    const file = path.join(fixture.account(), 'projects', 'v1', 'library.json')
    expect(libraryFormat.read(fs.readFileSync(file, 'utf8')).state).toBe('ready')
    expect(saved).toMatchObject({ ...asset, modelName: prefix })
    expect((await library.list(folder, undefined, 9)).assets).toEqual([saved, previous])
    expect(await library.describe(folder, asset.assetId)).toEqual(saved)
  })

  it('never lets an invalid size or empty model name poison the next save', async () => {
    const { fixture, folder, library } = await opened()
    const saved = []
    for (const [width, height] of [[0, 0], [-1, 40], [300, 1.5], [100_001, 10], [NaN, Infinity]]) {
      const entry = await library.register(folder, { assetId: randomUUID(), width, height }, { title: '图', origin: 'generated', modelName: '' })
      saved.unshift(entry)
      expect(entry).not.toHaveProperty('modelName')
      expect(entry).toMatchObject({ width: 1, height: 1 })
    }
    expect((await library.list(folder, undefined, 9)).assets).toEqual(saved)
    expect(fs.readdirSync(path.join(fixture.account(), 'projects', 'v1')).filter((name) => name.includes('.damaged-'))).toEqual([])
  })

  it('recovers only known bad display fields from old lists before falling back to a stale backup', async () => {
    const { fixture, folder, library, projectId } = await opened()
    const previous = await library.add(folder, projectId, await solidPng(10, 10), { title: '旧图', origin: 'local' })
    const newest = await library.add(folder, projectId, await solidPng(20, 10), { title: '新图', origin: 'generated' })
    const file = path.join(fixture.account(), 'projects', 'v1', 'library.json')
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const bad = { ...data.assets[0], width: 0, height: 0, modelName: '模'.repeat(128) }
    const original = JSON.stringify({ ...data, assets: [bad, data.assets[1]] })
    fs.writeFileSync(file, original)
    expect(libraryFormat.read(original).state).toBe('damaged')
    const fixed = { ...newest, width: 1, height: 1, modelName: '模'.repeat(120) }
    expect((await library.list(folder, undefined, 9)).assets).toEqual([fixed, previous])
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
    await library.setRemoved(folder, previous.assetId, true)
    expect(libraryFormat.read(fs.readFileSync(file, 'utf8')).state).toBe('ready')
    expect((await library.list(folder, undefined, 9)).assets).toEqual([fixed])
    const kept = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('library.damaged-'))
    expect(kept).toHaveLength(1)
    expect(fs.readFileSync(path.join(path.dirname(file), kept[0]), 'utf8')).toBe(original)
    for (const invalid of [{ ...bad, assetId: '../x' }, { ...bad, extra: 'x' }, { ...bad, assetId: previous.assetId }]) {
      fs.writeFileSync(file, JSON.stringify({ ...data, assets: [invalid, data.assets[1]] }))
      expect((await library.list(folder, undefined, 9)).assets).toEqual([previous])
    }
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

  it('plays a clip from the drive that came back, although the folder in use has it in its catalogue without the file', async () => {
    const { fixture, library, assetId, bytes } = await storedVideo()
    const before = path.join(fixture.base, '素材')
    fs.renameSync(before, before + '-unplugged')
    await fixture.inbox.mediaRoots.replaceLost(7, path.join(fixture.base, '新素材'))
    fs.renameSync(before + '-unplugged', before)
    await fixture.switchAccount(7)
    expect(fs.existsSync(path.join(fixture.base, '新素材', 'xm-account', 'user-7', 'objects', 'v1', assetId.slice(0, 2), assetId + '.json'))).toBe(true)
    expect(await library.openVideo(fixture.folder(), assetId, async (_handle, size) => size)).toBe(bytes.length)
  })

  it('makes a short one-line title from a description', () => {
    expect(buildAssetTitle('  一只\n橘猫   坐着 ', '图片')).toBe('一只 橘猫 坐着')
    expect(buildAssetTitle('长'.repeat(80), '图片')).toBe('长'.repeat(40))
    expect(buildAssetTitle(' \n ', '图片')).toBe('图片')
  })
})
