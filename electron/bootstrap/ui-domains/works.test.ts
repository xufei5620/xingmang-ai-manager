import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiMediaLibraryEntry } from '../../ai-media-asset-service'
import type { WorksDomainEvent, WorksOverview } from '../../ui-bridge/core/works-contract'
import { worksDomain } from '../../ui-bridge/domains/works'
import type { MediaWorkContent, WebWorkContent, WorkViewOptions } from '../../work-view'
import { createDomainFixture, deferred } from './domain-fixture.test-support'
import { createWorksRuntime, titleOfAsset, type WorksDependencies } from './works'
import { createWorksStore, parseSavedWorks } from './works-store'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, dialog: {}, WebContentsView: class {} }))

const imageId = `image-${'A'.repeat(43)}`
const videoId = `video-${'B'.repeat(43)}`
const library: AiMediaLibraryEntry[] = [
  { assetId: 'A'.repeat(43), mediaType: 'image', createdAt: '2026-12-26T06:30:00.000Z', fileName: 'a.png', prompt: '一只在屋顶上的猫' },
  { assetId: 'B'.repeat(43), mediaType: 'video', createdAt: '2026-12-26T06:20:00.000Z', fileName: 'b.mp4', name: '开场.mp4' },
]
const place = { bounds: { x: 0, y: 0, width: 800, height: 600 }, visible: true }

describe('works domain', () => {
  let root = ''
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-works-')) })
  afterEach(async () => { await fs.promises.rm(root, { recursive: true, force: true }) })

  function createFixture(overrides: Partial<WorksDependencies> = {}) {
    const views: Array<{ options: WorkViewOptions; place: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = []
    const data = path.join(root, 'data')
    fs.mkdirSync(data, { recursive: true })
    const readMedia = vi.fn<WorksDependencies['readMedia']>(async (_userId, _kind, _assetId, select) => {
      const range = select(4)
      return { bytes: range ? Buffer.from('data').subarray(range.start, range.end + 1) : Buffer.alloc(0), totalBytes: 4, mimeType: 'image/png' }
    })
    const dependencies: WorksDependencies = {
      listLibrary: async () => library,
      readMedia,
      store: (account) => createWorksStore(data, account),
      choose: async () => null,
      openView(options) {
        const view = { options, place: vi.fn(), close: vi.fn() }
        views.push(view)
        return view
      },
      ...overrides,
    }
    const fixture = createDomainFixture({ definition: worksDomain, create: (environment) => createWorksRuntime(environment, dependencies) })
    return {
      ...fixture, views, data, readMedia,
      viewEvents: () => (fixture.events() as WorksDomainEvent[]).filter((event) => event.type === 'view'),
      overview: async () => (await fixture.call('getWorks') as { data: WorksOverview }).data,
    }
  }

  function writePage(html = '<title>记账小工具</title>') {
    const folder = path.join(root, 'page')
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'index.html'), html)
    return folder
  }

  it('lists what was made lately and moves a chosen one into the app center', async () => {
    const fixture = createFixture()
    expect(await fixture.overview()).toEqual({
      added: [], recentUnavailable: false,
      recent: [{ id: imageId, title: '一只在屋顶上的猫', kind: 'image' }, { id: videoId, title: '开场', kind: 'video' }],
    })
    expect(await fixture.call('addWork', { workId: imageId })).toEqual({ ok: true, data: { workId: imageId } })
    expect(await fixture.call('addWork', { workId: imageId })).toMatchObject({ ok: true })
    await fixture.call('setInSidebar', { workId: imageId, inSidebar: true })
    expect(fixture.events()).toContainEqual({ type: 'changed', sessionRevision: 1 })
    const after = await fixture.overview()
    expect(after.added).toEqual([{ id: imageId, title: '一只在屋顶上的猫', kind: 'image', inSidebar: true, previewUrl: `xingmang-asset://thumb/v2/image/${'A'.repeat(43)}` }])
    expect(after.recent.map(({ id }) => id)).toEqual([videoId])
    expect(await fixture.call('removeWork', { workId: imageId })).toEqual({ ok: true, data: { removed: true } })
    expect((await fixture.overview()).added).toEqual([])
    expect(await fixture.call('addWork', { workId: `image-${'Z'.repeat(43)}` })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  })

  it('keeps added works usable when the library cannot be read', async () => {
    const fixture = createFixture()
    await fixture.call('addWork', { workId: videoId })
    const broken = createFixture({ listLibrary: async () => { throw new Error('EIO') } })
    expect(await broken.overview()).toMatchObject({ recent: [], recentUnavailable: true, added: [{ id: videoId }] })
  })

  it('copies a chosen page in, and removing it deletes only that copy', async () => {
    const folder = writePage()
    const fixture = createFixture({ choose: async () => folder })
    const result = await fixture.call('importPage', { from: 'folder' }) as { data: { workId: string } }
    const { workId } = result.data
    expect(workId).toMatch(/^page-[0-9a-f]{24}$/)
    expect((await fixture.overview()).added).toEqual([{ id: workId, title: '记账小工具', kind: 'web', inSidebar: false }])
    expect(JSON.stringify([result, await fixture.overview()])).not.toContain(path.basename(root))
    const stored = path.join(fixture.data, 'ui-works', 'xm-7', `${workId}.json`)
    expect(fs.existsSync(stored)).toBe(true)
    await fixture.call('removeWork', { workId })
    expect(fs.existsSync(stored)).toBe(false)
    expect(fs.existsSync(path.join(folder, 'index.html'))).toBe(true)
  })

  it('says plainly why a folder cannot be used and keeps raw errors to itself', async () => {
    const empty = path.join(root, 'empty')
    fs.mkdirSync(empty)
    const choose = vi.fn<WorksDependencies['choose']>().mockResolvedValueOnce(null).mockResolvedValueOnce(empty).mockResolvedValue(path.join(root, 'missing'))
    const fixture = createFixture({ choose })
    expect(await fixture.call('importPage', { from: 'folder' })).toEqual({ ok: true, data: { workId: null } })
    expect(await fixture.call('importPage', { from: 'folder' })).toMatchObject({ ok: false, error: { code: 'NOT_A_PAGE' } })
    expect(await fixture.call('importPage', { from: 'folder' })).toMatchObject({ ok: false, error: { code: 'FAILED', customerMessage: '没有添加成功，请检查文件后再试' } })
    expect((await fixture.overview()).added).toEqual([])
  })

  it('opens one work at a time and tells the page when it is really open', async () => {
    const folder = writePage()
    const fixture = createFixture({ choose: async () => folder })
    const { data: { workId } } = await fixture.call('importPage', { from: 'folder' }) as { data: { workId: string } }
    await fixture.call('addWork', { workId: imageId })
    expect(await fixture.call('openWork', { workId, ...place })).toEqual({ ok: true, data: { opening: true } })
    await vi.waitFor(() => expect(fixture.views).toHaveLength(1))
    const content = fixture.views[0].options.content as WebWorkContent
    expect([...content.work.files.keys()]).toEqual(['index.html'])
    expect(fixture.viewEvents()).toEqual([])
    fixture.views[0].options.onOpen()
    expect(fixture.viewEvents()).toEqual([{ type: 'view', workId, state: 'open', sessionRevision: 1 }])
    const moved = { bounds: { x: 5, y: 5, width: 10, height: 10 }, visible: false }
    expect(await fixture.call('placeWork', moved)).toEqual({ ok: true, data: { placed: true } })
    expect(fixture.views[0].place).toHaveBeenCalledExactlyOnceWith(moved)

    await fixture.call('openWork', { workId: imageId, ...place })
    expect(fixture.views[0].close).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(fixture.views).toHaveLength(2))
    fixture.views[0].options.onFailed('late')
    expect(fixture.viewEvents()).toHaveLength(1)
    fixture.views[1].options.onFailed('crashed')
    expect(fixture.viewEvents().at(-1)).toMatchObject({ workId: imageId, state: 'failed', message: '作品没有打开，请重新打开' })
    expect(await fixture.call('placeWork', place)).toEqual({ ok: true, data: { placed: false } })
  })

  it('says the file is gone instead of opening an empty page', async () => {
    const fixture = createFixture()
    await fixture.call('addWork', { workId: imageId })
    fixture.readMedia.mockRejectedValue(new Error('C:\\Users\\demo\\a.png'))
    await fixture.call('openWork', { workId: imageId, ...place })
    await vi.waitFor(() => expect(fixture.viewEvents()).toMatchObject([{ state: 'failed', message: '这个作品的文件找不到了' }]))
    expect(fixture.views).toEqual([])
    expect(await fixture.call('openWork', { workId: videoId, ...place })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  })

  it('opens nothing when the page was left while the work was still loading', async () => {
    const pending = deferred<{ bytes: Buffer; totalBytes: number; mimeType: string }>()
    const fixture = createFixture()
    await fixture.call('addWork', { workId: imageId })
    fixture.readMedia.mockReturnValue(pending.promise)
    await fixture.call('openWork', { workId: imageId, ...place })
    await fixture.call('closeWork')
    pending.resolve({ bytes: Buffer.alloc(0), totalBytes: 4, mimeType: 'image/png' })
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(fixture.views).toEqual([])
    expect(fixture.viewEvents()).toEqual([])
  })

  it('takes the open work down as soon as the account starts to change, and shows the next person nothing of it', async () => {
    const fixture = createFixture()
    await fixture.call('addWork', { workId: imageId })
    await fixture.call('openWork', { workId: imageId, ...place })
    await vi.waitFor(() => expect(fixture.views).toHaveLength(1))
    const content = fixture.views[0].options.content as MediaWorkContent
    fixture.beginSwitch()
    expect(fixture.views[0].close).toHaveBeenCalledOnce()
    fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 3 })
    await expect(content.read(() => null)).rejects.toThrow('账号已经换了')
    fixture.views[0].options.onOpen()
    expect(fixture.viewEvents()).toEqual([])
    expect((await fixture.overview()).added).toEqual([])
  })

  it('does not keep a page picked for the previous account', async () => {
    const folder = writePage()
    const chosen = deferred<string | null>()
    const fixture = createFixture({ choose: () => chosen.promise })
    const pending = fixture.call('importPage', { from: 'folder' })
    await Promise.resolve()
    fixture.beginSwitch()
    fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 3 })
    chosen.resolve(folder)
    expect(await pending).toMatchObject({ ok: false })
    expect(fs.existsSync(path.join(fixture.data, 'ui-works'))).toBe(false)
  })

  it('refuses extra, missing, and malformed fields', async () => {
    const fixture = createFixture()
    for (const [name, input] of [
      ['getWorks', {}], ['closeWork', { workId: imageId }],
      ['addWork', undefined], ['addWork', {}], ['addWork', { workId: 'page-../../x' }], ['addWork', { workId: imageId, title: 'x' }],
      ['importPage', {}], ['importPage', { from: 'url' }], ['importPage', { from: 'folder', path: 'C:/x' }],
      ['removeWork', {}], ['removeWork', { workId: 'image-short' }], ['removeWork', { workId: imageId, purge: true }],
      ['setInSidebar', { workId: imageId }], ['setInSidebar', { workId: imageId, inSidebar: 1 }], ['setInSidebar', { workId: imageId, inSidebar: true, x: 1 }],
      ['openWork', { workId: imageId }], ['openWork', { workId: imageId, visible: true, bounds: { x: 0, y: 0, width: 1 } }],
      ['openWork', { workId: imageId, visible: true, bounds: { x: 0, y: 0, width: Number.NaN, height: 1 } }], ['openWork', { workId: imageId, ...place, url: 'https://a.test' }],
      ['placeWork', { bounds: place.bounds }], ['placeWork', { ...place, workId: imageId }], ['placeWork', { visible: true, bounds: { ...place.bounds, x: -1 } }], ['placeWork', { visible: true, bounds: { ...place.bounds, z: 1 } }],
    ] as const) expect(await fixture.call(name, input), `${name} ${JSON.stringify(input)}`).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  })

  it('leaves no view and no events behind when disposed', async () => {
    const fixture = createFixture()
    await fixture.call('addWork', { workId: imageId })
    await fixture.call('openWork', { workId: imageId, ...place })
    await vi.waitFor(() => expect(fixture.views).toHaveLength(1))
    fixture.host.dispose()
    expect(fixture.views[0].close).toHaveBeenCalledOnce()
    const before = fixture.events().length
    fixture.views[0].options.onOpen()
    expect(fixture.events()).toHaveLength(before)
    expect(fixture.handlers.size).toBe(0)
  })

  it('drops broken saved entries one by one and names untitled pictures by time', () => {
    const good = { id: imageId, title: '猫', inSidebar: true }
    expect(parseSavedWorks(JSON.stringify({ works: [good, good, { ...good, id: 'page-../x' }, { ...good, id: videoId, title: 1 }, null] })))
      .toEqual([{ ...good, kind: 'image' }])
    expect(() => parseSavedWorks('[]')).toThrow('作品记录格式错误')
    const at = new Date(2026, 11, 26, 9, 5).toISOString()
    expect(titleOfAsset({ mediaType: 'image', createdAt: at })).toBe('图片 12月26日 09:05')
    expect(titleOfAsset({ mediaType: 'video', createdAt: 'bad', prompt: '' })).toBe('视频')
  })
})
