import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brokenPng, canvasFixture, removeCanvasFixtures, solidPng } from './canvas-fixture.test-support'
import { buildAssetTitle, createCanvasLibrary } from './canvas-library'

afterEach(removeCanvasFixtures)

async function opened() {
  const fixture = await canvasFixture()
  return { fixture, folder: fixture.folder(), library: createCanvasLibrary({ now: fixture.now }), projectId: randomUUID() }
}

describe('canvas library', () => {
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

  it('makes a short one-line title from a description', () => {
    expect(buildAssetTitle('  一只\n橘猫   坐着 ', '图片')).toBe('一只 橘猫 坐着')
    expect(buildAssetTitle('长'.repeat(80), '图片')).toBe('长'.repeat(40))
    expect(buildAssetTitle(' \n ', '图片')).toBe('图片')
  })
})
