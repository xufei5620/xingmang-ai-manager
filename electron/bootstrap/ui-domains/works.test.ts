import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatHistoryDirectoryName } from '../../ai-chat-history-store'
import { createActiveIdentityReader } from '../../active-identity'
import { createRecoveryInbox } from '../../recovery-inbox'
import type { WorkHistoryPage } from '../../ui-bridge/core/works-contract'
import { videoStudioProjectsDirectoryName } from '../../video-studio-project-store'
import type { AiMediaLibraryEntry } from '../../ai-media-asset-service'
import type { RealmAccountOwner } from '../../realm-account'
import type { RealmAccountService } from '../../realm-account-service'
import type { WorksDomainEvent, WorksOverview } from '../../ui-bridge/core/works-contract'
import { worksDomain } from '../../ui-bridge/domains/works'
import { buildWorkStorageKey } from '../../work-storage'
import type { MediaWorkContent, WebWorkContent, WorkView, WorkViewOptions } from '../../work-view'
import { createDomainFixture, deferred } from './domain-fixture.test-support'
import { createWorksRuntime, titleOfAsset, type WorksDependencies } from './works'
import { createWorksStore, listWorksAccounts, parseWorksList } from './works-store'

const saveDialog = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, shell: {}, app: {}, dialog: { showSaveDialog: saveDialog }, session: {}, WebContentsView: class {} }))

const imageId = `image-${'A'.repeat(43)}`
const videoId = `video-${'B'.repeat(43)}`
const library: AiMediaLibraryEntry[] = [
  { assetId: 'A'.repeat(43), mediaType: 'image', createdAt: '2026-12-26T06:30:00.000Z', fileName: 'a.png', prompt: '一只在屋顶上的猫' },
  { assetId: 'B'.repeat(43), mediaType: 'video', createdAt: '2026-12-26T06:20:00.000Z', fileName: 'b.mp4', name: '开场.mp4' },
]
const place = { bounds: { x: 0, y: 0, width: 800, height: 600 }, visible: true }

describe('works domain', () => {
  let root = ''
  beforeEach(() => { root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-works-')) })
  afterEach(async () => { await fs.promises.rm(root, { recursive: true, force: true }) })

  function createFixture(overrides: Partial<WorksDependencies> = {}, onView?: () => void) {
    const views: Array<{ options: WorkViewOptions; place: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; capture: ReturnType<typeof vi.fn<WorkView['capture']>> }> = []
    const data = path.join(root, 'data')
    fs.mkdirSync(data, { recursive: true })
    const readMedia = vi.fn<WorksDependencies['readMedia']>(async (_userId, _kind, _assetId, select) => {
      const range = select(4)
      return { bytes: range ? Buffer.from('data').subarray(range.start, range.end + 1) : Buffer.alloc(0), totalBytes: 4, mimeType: 'image/png' }
    })
    const clearStorage = vi.fn(async (_storageKey: string) => undefined)
    const deleteStorage = vi.fn(async (_storageKey: string) => undefined)
    const dependencies: WorksDependencies = {
      legacyOutputRoot: () => path.join(root, 'output'),
      listLibrary: async () => ({ items: library }),
      recoverMetadata: async () => false,
      readMedia,
      store: (account) => createWorksStore(data, account),
      accounts: () => listWorksAccounts(data),
      clearStorage,
      deleteStorage,
      choose: async () => null,
      openView(options) {
        const view = { options, place: vi.fn(), close: vi.fn(), capture: vi.fn<WorkView['capture']>(async () => 'data:image/jpeg;base64,AA==') }
        views.push(view)
        onView?.()
        return view
      },
      ...overrides,
    }
    const expiry = new Set<(owner: RealmAccountOwner) => void>()
    const realmAccounts = {
      onSessionExpired(listener: (owner: RealmAccountOwner) => void) {
        expiry.add(listener)
        return () => { expiry.delete(listener) }
      },
    } as RealmAccountService
    const fixture = createDomainFixture({
      parts: { userDataDirectory: data },
      definition: worksDomain,
      create: (environment) => createWorksRuntime({ ...environment, hostOptions: { ...environment.hostOptions, realmAccounts } }, dependencies),
    })
    return {
      ...fixture, views, data, readMedia, clearStorage, deleteStorage,
      expire(owner: RealmAccountOwner = { realmId: 'xm-account', userId: '7' }) {
        for (const listener of expiry) listener(owner)
        fixture.finishSwitch(null)
      },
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

  it('opens an indexed classic conversation without touching the original or exposing the legacy key', async () => {
    const fixture = createFixture()
    const owner = 'xm-account:7'
    const directory = path.join(fixture.data, 'chat-history', chatHistoryDirectoryName(owner))
    fs.mkdirSync(directory, { recursive: true })
    const record = JSON.stringify({
      version: 3, owner,
      conversation: { id: 'private-id', title: '旧游记', messages: [{ id: '1', role: 'user', content: '一起去看海' }] },
    })
    fs.writeFileSync(path.join(directory, 'index.json'), JSON.stringify({ version: 3, owner, conversations: [{ key: 'private-key', id: 'private-id' }] }))
    const file = path.join(directory, 'c-private-key.json')
    fs.writeFileSync(file, record)
    const before = fs.statSync(file).mtimeMs
    const page = await fixture.call('listHistory', { section: 'conversation', query: '', offset: 0 })
    expect(page).toMatchObject({ ok: true, data: { total: 1, items: [{ title: '旧游记', kind: 'conversation' }] } })
    const { id } = (page as { data: { items: { id: string }[] } }).data.items[0]
    const detail = await fixture.call('readHistory', { id })
    expect(detail).toMatchObject({ ok: true, data: { text: expect.stringContaining('一起去看海') } })
    expect(JSON.stringify([page, detail])).not.toMatch(/private-|chat-history|xm-account/)
    expect(fs.readFileSync(file, 'utf8')).toBe(record)
    expect(fs.statSync(file).mtimeMs).toBe(before)
  })

  async function historyPage(fixture: ReturnType<typeof createFixture>, input: object = {}) {
    const result = await fixture.call('listHistory', { offset: 0, query: '', ...input })
    expect(result).toMatchObject({ ok: true })
    return (result as { data: WorkHistoryPage }).data
  }

  it('searches the entire classic index and never revives a selection after switching sites and back', async () => {
    let output = path.join(root, 'output')
    const fixture = createFixture({ legacyOutputRoot: () => output })
    const first = await historyPage(fixture)
    expect(first.counts).toEqual({ conversation: 0, media: 0, canvas: 0, studio: 0 })
    expect(fs.readdirSync(fixture.data)).toEqual([])
    for (const [owner, count] of [['xm-account:7', 32], ['api-account:7', 1]] as const) {
      const directory = path.join(fixture.data, 'chat-history', chatHistoryDirectoryName(owner))
      fs.mkdirSync(directory, { recursive: true })
      const conversations = Array.from({ length: count }, (_, i) => ({ key: 'k' + i, id: 'c' + i }))
      fs.writeFileSync(path.join(directory, 'index.json'), JSON.stringify({ version: 3, owner, conversations }))
      for (const { key, id } of conversations) {
        const title = count === 1 ? '另一站' : '旅行' + key
        fs.writeFileSync(path.join(directory, 'c-' + key + '.json'), key === 'k30' ? '{' : JSON.stringify({
          version: 3, owner, conversation: { id, title, messages: [{ id: '1', role: 'user', content: title }] },
        }))
      }
    }
    const page = await historyPage(fixture)
    expect(page.total).toBe(32)
    expect(page.items).toHaveLength(page.limit)
    const last = await historyPage(fixture, { section: page.section, offset: page.limit })
    expect([...page.items, ...last.items]).toHaveLength(32)
    const broken = last.items.find((item) => item.state === 'damaged')!
    expect(await fixture.call('readHistory', { id: broken.id })).toMatchObject({ ok: false })
    const match = await historyPage(fixture, { section: page.section, query: ' K31 ' })
    expect(match.items).toEqual([last.items.at(-1)])
    const { id } = match.items[0]
    expect(await fixture.call('readHistory', { id })).toMatchObject({ ok: true, data: { text: '我\n旅行k31' } })
    fixture.beginSwitch()
    output = path.join(root, 'output', 'realms', 'api-account')
    fixture.finishSwitch({ siteId: 'api', userId: 7, sessionRevision: 3 })
    const other = await historyPage(fixture)
    expect(other.items.map((item) => item.title)).toEqual(['另一站'])
    expect(await fixture.call('readHistory', { id })).toMatchObject({ ok: false })
    fixture.beginSwitch()
    output = path.join(root, 'output')
    fixture.finishSwitch({ siteId: 'xm', userId: 7, sessionRevision: 5 })
    expect((await historyPage(fixture)).total).toBe(32)
    for (const stale of [id, other.items[0].id]) expect(await fixture.call('readHistory', { id: stale })).toMatchObject({ ok: false })
  })

  it('keeps archived boards and studio drafts readable without creating or touching linked records', async () => {
    const fixture = createFixture()
    const folder = path.join(fixture.data, 'canvas-projects', 'user-7')
    const studio = path.join(fixture.data, 'video-projects', videoStudioProjectsDirectoryName('xm-account:7'))
    fs.mkdirSync(folder, { recursive: true })
    fs.mkdirSync(studio, { recursive: true })
    const id = '12345678-1234-4321-9999-123456789012'
    const board = path.join(folder, id + '.json')
    const clip = path.join(studio, 'p-first.json')
    fs.writeFileSync(board, JSON.stringify({ id, version: 3, archivedAt: '2026-01-01T00:00:00Z', workflow: { schemaVersion: 2, name: '第一幅', nodes: [], edges: [] } }))
    fs.writeFileSync(clip, JSON.stringify({ version: 1, name: '剪辑一', canvasProjectId: 'missing', project: { version: 1, settings: { idea: '夏天' }, shots: [{ caption: '去海边' }] } }))
    const read = () => [board, clip].map(file => [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs])
    const before = read()
    const page = await historyPage(fixture)
    expect(page.section).toBe('canvas')
    expect(page.items[0].preview).toContain('已归档')
    const next = await historyPage(fixture, { section: 'studio' })
    for (const [item, text] of [[page.items[0], '已归档'], [next.items[0], '去海边']] as const) {
      expect(await fixture.call('readHistory', { id: item.id })).toMatchObject({ ok: true, data: { text: expect.stringContaining(text) } })
    }
    expect(read()).toEqual(before)
    expect(fs.readdirSync(folder)).toEqual([id + '.json'])
  })

  it('puts saved phrases first among conversations and saved prompts first among boards, as text only', async () => {
    const fixture = createFixture()
    const owner = 'xm-account:7'
    const chats = path.join(fixture.data, 'chat-history', chatHistoryDirectoryName(owner))
    const presets = path.join(fixture.data, 'canvas-content', 'user-7')
    for (const directory of [chats, presets]) fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(chats, 'index.json'), JSON.stringify({ version: 3, owner, conversations: [{ key: 'k', id: 'c' }], phrases: ['每次都用中文回答'] }))
    fs.writeFileSync(path.join(chats, 'c-k.json'), JSON.stringify({ version: 3, owner, conversation: { id: 'c', title: '旅行', messages: [] } }))
    const date = '2026-01-01T00:00:00.000Z'
    fs.writeFileSync(path.join(presets, 'prompt-presets.json'), JSON.stringify({
      version: 1, userId: 7,
      items: [{ id: 'preset-0123456789abcdef', name: '商品图', prompt: '白底', tags: [], createdAt: date, updatedAt: date, provenance: 'user-created' }],
    }))
    const page = await historyPage(fixture)
    expect(page.counts).toEqual({ conversation: 2, media: 0, canvas: 1, studio: 0 })
    expect(page.items.map(({ kind, title }) => [kind, title])).toEqual([['phrases', '常用的话'], ['conversation', '旅行']])
    const { items: [prompts] } = await historyPage(fixture, { section: 'canvas' })
    expect(prompts).toMatchObject({ kind: 'prompts', title: '画布提示词', preview: '1 条' })
    expect(await fixture.call('readHistory', { id: page.items[0].id })).toMatchObject({ ok: true, data: { text: '每次都用中文回答' } })
    expect(await fixture.call('readHistory', { id: prompts.id })).toMatchObject({ ok: true, data: { text: '商品图\n白底' } })
    expect(await fixture.call('saveHistory', { id: prompts.id })).toMatchObject({ ok: false })
  })

  it('orders old boards, project media and conversations by date rather than by file name or directory', async () => {
    const fixture = createFixture()
    const projects = path.join(fixture.data, 'canvas-projects', 'user-7')
    const owner = 'xm-account:7'
    const chats = path.join(fixture.data, 'chat-history', chatHistoryDirectoryName(owner))
    const workspace = path.join(root, 'project')
    fs.mkdirSync(chats, { recursive: true })
    fs.mkdirSync(projects, { recursive: true })
    const keys = ['b', 'a']
    fs.writeFileSync(path.join(chats, 'index.json'), JSON.stringify({ version: 3, owner, conversations: keys.map(key => ({ id: key, key })) }))
    for (const [index, key] of keys.entries()) {
      const id = key.repeat(8) + '-1234-4321-9999-123456789012'
      const title = index ? '新记录' : '最早的'
      const day = index ? '2026-02-01' : '2026-01-01'
      const directory = path.join(index ? path.join(workspace, 'assets') : path.join(root, 'output'), 'user-7', day)
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(path.join(directory, 'xingmang-' + key.repeat(43) + '.png'), Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'))
      fs.writeFileSync(path.join(projects, id + '.json'), JSON.stringify({
        id, version: 3, updatedAt: day + 'T12:00:00Z', workspaceDirectory: index ? workspace : undefined,
        workflow: { schemaVersion: 2, name: title, nodes: [], edges: [] },
      }))
      fs.writeFileSync(path.join(chats, 'c-' + key + '.json'), JSON.stringify({
        version: 3, owner, conversation: { id: key, title, messages: [], updatedAt: Date.parse(day) },
      }))
    }
    for (const section of ['conversation', 'canvas', 'media']) {
      const { items } = await historyPage(fixture, { section })
      expect.soft(items.map(item => item.title), section).toEqual(section === 'media'
        ? ['图片 · 2026-02-01', '图片 · 2026-01-01'] : ['新记录', '最早的'])
    }
  })

  it('lists both classic output locations read-only and keeps the home fallback scoped to the selected realm', async () => {
    const home = path.join(root, 'home')
    const output = path.join(home, 'Documents', 'XingmangAI')
    const fallback = path.join(home, 'XingmangAI')
    let primary = output
    const fixture = createFixture({ legacyHome: home, legacyOutputRoot: () => primary })
    expect((await historyPage(fixture)).total).toBe(0)
    expect(fs.existsSync(home)).toBe(false)
    const files = [output, fallback, path.join(fallback, 'realms', 'api-account'), fallback].map((base, i) => {
      const directory = path.join(base, i === 3 ? 'user-8' : 'user-7', '2026-01-0' + (i + 1))
      fs.mkdirSync(directory, { recursive: true })
      const file = path.join(directory, 'xingmang-' + String(i).repeat(43) + '.mp4')
      fs.writeFileSync(file, Buffer.from('000000186674797069736f6d00000000', 'hex'))
      return file
    })
    const before = files.map((file) => [fs.readFileSync(file), fs.statSync(file).mtimeMs])
    const page = await historyPage(fixture)
    expect(page.items.map(({ title }) => title)).toEqual(['视频 · 2026-01-02', '视频 · 2026-01-01'])
    expect(JSON.stringify(page)).not.toMatch(/XingmangAI|user-7/)
    primary = fallback
    expect((await historyPage(fixture)).items).toMatchObject([{ title: '视频 · 2026-01-02', state: 'ready' }])
    fixture.beginSwitch()
    primary = path.join(output, 'realms', 'api-account')
    fixture.finishSwitch({ siteId: 'api', userId: 7, sessionRevision: 2 })
    expect((await historyPage(fixture)).items).toMatchObject([{ title: '视频 · 2026-01-03', state: 'ready' }])
    expect(files.map((file) => [fs.readFileSync(file), fs.statSync(file).mtimeMs])).toEqual(before)
  })

  async function recoverImage() {
    const data = path.join(root, 'data')
    const identities = createActiveIdentityReader({ siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://unit.test' }, {
      getSessionRevision: () => 1, getSessionState: () => ({ authenticated: true, account: { userId: 7 } }),
    })
    const recovery = createRecoveryInbox({
      userData: data, identities, assertReady() {}, media: { localVolumes: async () => [path.parse(root).root] },
      resolveLegacyVideo: async () => { throw new Error('unexpected video lookup') },
      takeover: { hasClassicWork: () => false, hasActiveGeneration: () => false, mayAlreadyBeStored: async () => false },
    })
    const ready = deferred<void>()
    const fixture = createFixture({ captureRecovery: recovery.capture }, () => ready.resolve())
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
    const stash = path.join(data, 'ai-unsaved-images', 'user-7')
    fs.mkdirSync(stash, { recursive: true })
    fs.writeFileSync(path.join(stash, createHash('sha256').update(png).digest('hex') + '.png'), png)
    const media = path.join(root, 'media')
    await recovery.takeOver(7)
    await recovery.chooseFirstRoot(7, media)
    expect((await historyPage(fixture)).total).toBe(0)
    expect(await recovery.images.flush(7)).toBe('complete')
    const location = path.join(media, 'xm-account', 'user-7', 'recovered', 'v1')
    const [deliveryId] = fs.readdirSync(location)
    return { fixture, ready, png, data, deliveryId, file: path.join(location, deliveryId, 'asset.png') }
  }

  it('offers a newly delivered image from the current inbox without disclosing its receipt or touching the file', async () => {
    const { fixture, ready, png, deliveryId, file } = await recoverImage()
    const before = fs.statSync(file).mtimeMs
    const page = await historyPage(fixture)
    expect(page.items).toMatchObject([{ kind: 'image', state: 'ready', title: expect.stringContaining('找回') }])
    expect(JSON.stringify(page)).not.toContain(deliveryId)
    expect(JSON.stringify(page)).not.toMatch(/xm-account|user-7|asset\.png|recovered\/v1/)
    const { id } = page.items[0]
    expect(await fixture.call('openWork', { workId: id, ...place })).toMatchObject({ ok: true })
    await ready.promise
    const { content } = fixture.views[0].options
    if (content.kind === 'web') throw new Error('unexpected web view')
    expect(await content.read((size) => ({ start: 0, end: size - 1 }))).toEqual({ mimeType: 'image/png', bytes: png, totalBytes: png.length })
    expect(fs.statSync(file).mtimeMs).toBe(before)
    fixture.beginSwitch()
    fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    await expect(content.read(() => null)).rejects.toThrow()
    expect((await historyPage(fixture)).total).toBe(0)
  })

  it('tells a moved file, a disconnected disk and an unreadable one apart, and never claims the original is still there', async () => {
    const { fixture, data, file } = await recoverImage()
    const listed = (await historyPage(fixture)).items[0]
    const aside = path.join(root, 'aside.png')
    fs.renameSync(file, aside)
    async function openFailure(id: string) {
      const seen = fixture.viewEvents().length
      await fixture.call('openWork', { workId: id, ...place })
      await vi.waitFor(() => expect(fixture.viewEvents().length).toBeGreaterThan(seen))
      return fixture.viewEvents().at(-1)
    }
    expect(await openFailure(listed.id)).toMatchObject({ state: 'failed', message: '找不到原文件，可能移走或删除了' })
    expect((await historyPage(fixture)).items).toMatchObject([{ kind: 'image', title: listed.title, state: 'missing' }])

    fs.renameSync(aside, file)
    const [table] = fs.readdirSync(path.join(data, 'media-roots'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('roots.json'))
    const roots = path.join(data, 'media-roots', table)
    const connected = fs.readFileSync(roots, 'utf8')
    const parsed = JSON.parse(connected) as { locations: Array<{ volumeId: string }> }
    fs.writeFileSync(roots, JSON.stringify({ ...parsed, locations: parsed.locations.map((location) => ({ ...location, volumeId: '1' })) }))
    expect((await historyPage(fixture)).items).toMatchObject([{ kind: 'image', title: listed.title, state: 'offline' }])
    fs.writeFileSync(roots, connected)
    expect((await historyPage(fixture)).items).toMatchObject([{ title: listed.title, state: 'ready' }])
    fs.writeFileSync(file, 'changed')
    expect((await historyPage(fixture)).items).toMatchObject([{ title: listed.title, state: 'damaged' }])
  })

  it('only offers an original media copy from the visible selection and revokes the preview on switch', async () => {
    let ready = deferred<void>()
    const fixture = createFixture({}, () => ready.resolve())
    const folder = path.join(root, 'output', 'user-7', '2026-01-01')
    fs.mkdirSync(folder, { recursive: true })
    const media = [
      ['png', 'image/png', '89504e470d0a1a0a0000000d494844520000000100000001'],
      ['mp4', 'video/mp4', '000000186674797069736f6d00000000'],
    ] as const
    for (const [ext, , contents] of media) fs.writeFileSync(path.join(folder, 'xingmang-' + ext[0].repeat(43) + '.' + ext), Buffer.from(contents, 'hex'))
    const page = await historyPage(fixture)
    expect(page.section).toBe('media')
    expect(page.total).toBe(2)
    expect(JSON.stringify(page)).not.toContain('xingmang-')
    saveDialog.mockReset().mockResolvedValue({ canceled: true })
    for (const [index, [, mimeType, contents]] of media.entries()) {
      ready = deferred<void>()
      const { id } = page.items.find((item) => mimeType.startsWith(item.kind))!
      expect(await fixture.call('saveHistory', { id })).toMatchObject({ ok: false })
      expect(await fixture.call('readHistory', { id })).toMatchObject({ ok: false })
      expect(await fixture.call('openWork', { workId: id, ...place })).toMatchObject({ ok: true })
      await ready.promise
      expect(fixture.views).toHaveLength(index + 1)
      const { content, onOpen } = fixture.views[index].options
      if (content.kind === 'web') throw new Error('unexpected web view')
      expect(await fixture.call('saveHistory', { id })).toMatchObject({ ok: false })
      onOpen()
      const bytes = Buffer.from(contents, 'hex')
      expect(await content.read(() => ({ start: 2, end: 5 }))).toEqual({ mimeType, bytes: bytes.subarray(2, 6), totalBytes: bytes.length })
      expect(await fixture.call('captureWork')).toEqual({ ok: true, data: { picture: null } })
      expect(await fixture.call('saveHistory', { id })).toEqual({ ok: true, data: { saved: false } })
      expect(await fixture.call('saveHistory', { id: page.items.find(item => item.id !== id)!.id })).toMatchObject({ ok: false })
      if (index === 0) await fixture.call('closeWork')
      else {
        fixture.beginSwitch()
        fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 3 })
      }
      await expect(content.read(() => null)).rejects.toThrow()
      expect(await fixture.call('saveHistory', { id })).toMatchObject({ ok: false })
    }
    expect(saveDialog).toHaveBeenCalledTimes(2)
    expect(fixture.readMedia).not.toHaveBeenCalled()
    expect((await historyPage(fixture)).total).toBe(0)
  })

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

  it('says a work could not be removed in those words, not that it was not saved', async () => {
    const fixture = createFixture()
    await fixture.call('addWork', { workId: imageId })
    const list = path.join(fixture.data, 'ui-works', 'xm-7', 'works.json')
    await fs.promises.rm(list, { force: true })
    fs.mkdirSync(list)
    expect(await fixture.call('removeWork', { workId: imageId })).toMatchObject({ ok: false, error: { customerMessage: '没能移除，请重试' } })
    expect(await fixture.call('setInSidebar', { workId: imageId, inSidebar: true })).toMatchObject({ ok: false, error: { customerMessage: '没有保存成功，请稍后再试' } })
  })

  it('tells the page when a work asks for things from the internet', async () => {
    const fixture = createFixture({ choose: async () => writePage('<script src="https://cdn.example.test/vue.js"></script>') })
    const online = await importPage(fixture)
    await fixture.call('openWork', { workId: online, ...place })
    await vi.waitFor(() => expect(fixture.views).toHaveLength(1))
    fixture.views[0].options.onOpen()
    expect(fixture.viewEvents()).toEqual([{ type: 'view', workId: online, state: 'open', wantsInternet: true, sessionRevision: 1 }])
  })

  it('keeps added works usable when the library cannot be read', async () => {
    const fixture = createFixture()
    await fixture.call('addWork', { workId: videoId })
    const broken = createFixture({ listLibrary: async () => { throw new Error('EIO') } })
    expect(await broken.overview()).toMatchObject({ recent: [], recentUnavailable: true, added: [{ id: videoId }] })
  })

  it('reports partial metadata without losing readable works and clears the warning on recovery', async () => {
    let partial = true
    const fixture = createDomainFixture({
      definition: worksDomain,
      create: createWorksRuntime,
      parts: {
        userDataDirectory: root,
        currentBusiness: () => ({
          mediaAssets: {
            async listOwnedLibrary() {
              return { items: [library[0]], ...(partial ? { metadataUnavailable: true } : {}) }
            },
          },
        } as never),
      },
    })
    const recent = [{ id: imageId, title: '一只在屋顶上的猫', kind: 'image' }]
    await expect(fixture.call('getWorks')).resolves.toMatchObject({ ok: true, data: { recent, recentUnavailable: false, metadataUnavailable: true } })
    await expect(fixture.call('addWork', { workId: videoId })).resolves.toMatchObject({
      ok: false, error: { code: 'FAILED', retryable: true, customerMessage: expect.stringContaining('回收站') },
    })
    await expect(fixture.call('addWork', { workId: imageId })).resolves.toMatchObject({ ok: true })
    await expect(fixture.call('getWorks')).resolves.toMatchObject({ data: { added: [{ id: imageId }], recent: [], metadataUnavailable: true } })
    partial = false
    await expect(fixture.call('getWorks')).resolves.toMatchObject({ data: { recentUnavailable: false, added: [{ id: imageId }] } })
    await expect(fixture.call('getWorks')).resolves.not.toHaveProperty('data.metadataUnavailable')
  })

  describe('metadata recovery', () => {
    const storageId = 'a'.repeat(32)
    const damaged = { items: [], metadataUnavailable: true as const, metadataRecoveryId: storageId }

    function createMetadataFixture() {
      const listOwnedLibrary = vi.fn<() => ReturnType<WorksDependencies['listLibrary']>>().mockResolvedValue(damaged)
      const recoverMetadata = vi.fn<WorksDependencies['recoverMetadata']>().mockResolvedValue(true)
      const fixture = createDomainFixture({
        definition: worksDomain,
        create: createWorksRuntime,
        parts: {
          userDataDirectory: root,
          currentBusiness: () => ({ mediaAssets: { listOwnedLibrary, recoverMetadata } } as never),
        },
      })
      return {
        ...fixture, listOwnedLibrary, recoverMetadata,
        readId: async () => (await fixture.call('getWorks') as { data: WorksOverview }).data.metadataRecoveryId,
        confirm: (recoveryId: string | undefined) => fixture.call('recoverMetadata', { recoveryId }),
      }
    }

    it('offers a separate confirmation only for known damage and refreshes once after confirmation', async () => {
      const fixture = createMetadataFixture()
      fixture.listOwnedLibrary.mockResolvedValueOnce({ items: [], metadataUnavailable: true })
      expect(await fixture.readId()).toBeUndefined()
      expect(fixture.listOwnedLibrary).toHaveBeenCalledWith(7, { limit: 30 }, { includeMetadataRecovery: true })
      expect(await fixture.confirm(storageId)).toMatchObject({ ok: false })
      const id = await fixture.readId()
      expect(id).toMatch(/^[0-9a-f]{32}$/)
      expect(id).not.toBe(storageId)
      expect(await fixture.readId()).toBe(id)
      expect(await fixture.confirm(storageId)).toMatchObject({ ok: false })
      expect(fixture.recoverMetadata).not.toHaveBeenCalled()
      expect(await fixture.confirm(id)).toEqual({ ok: true, data: { recovered: true } })
      expect(fixture.recoverMetadata).toHaveBeenCalledWith(7, storageId, expect.any(Function))
      expect(await fixture.confirm(id)).toMatchObject({ ok: false })
      expect(fixture.recoverMetadata).toHaveBeenCalledOnce()
      expect(fixture.events()).toEqual([{ type: 'changed', sessionRevision: 1 }])
    })

    it('revokes stale confirmations after new damage, a failed read or a late reply', async () => {
      const fixture = createMetadataFixture()
      const id = await fixture.readId()
      const started = deferred<void>()
      const late = deferred<typeof damaged>()
      fixture.listOwnedLibrary.mockImplementationOnce(() => {
        started.resolve()
        return late.promise
      })
      const pending = fixture.call('getWorks')
      await started.promise
      fixture.listOwnedLibrary.mockResolvedValueOnce({ ...damaged, metadataRecoveryId: 'b'.repeat(32) })
      const updated = await fixture.readId()
      expect(updated).not.toBe(id)
      late.resolve(damaged)
      await expect(pending).resolves.not.toHaveProperty('data.metadataRecoveryId')
      expect(await fixture.confirm(id)).toMatchObject({ ok: false })
      fixture.listOwnedLibrary.mockRejectedValueOnce(new Error('EIO'))
      expect(await fixture.readId()).toBeUndefined()
      expect(await fixture.confirm(updated)).toMatchObject({ ok: false })
      expect(fixture.recoverMetadata).not.toHaveBeenCalled()
    })

    it('never transfers a confirmation across sites, users, sessions or a released renderer', async () => {
      const fixture = createMetadataFixture()
      let previous = await fixture.readId()
      for (const lease of [
        { siteId: 'api', userId: 7, sessionRevision: 3 },
        { siteId: 'xm', userId: 7, sessionRevision: 5 },
        { siteId: 'xm', userId: 8, sessionRevision: 7 },
        { siteId: 'xm', userId: 8, sessionRevision: 9 },
      ] as const) {
        fixture.beginSwitch()
        fixture.finishSwitch(lease)
        const current = await fixture.readId()
        expect(current).not.toBe(previous)
        expect(await fixture.confirm(previous)).toMatchObject({ ok: false })
        previous = current
      }
      fixture.host.onRendererReleased()
      expect(await fixture.confirm(previous)).toMatchObject({ ok: false })
      expect(fixture.recoverMetadata).not.toHaveBeenCalled()
    })

    it('discards a late read without disturbing the new account confirmation', async () => {
      const fixture = createMetadataFixture()
      const started = deferred<void>()
      const late = deferred<typeof damaged>()
      fixture.listOwnedLibrary.mockImplementationOnce(() => {
        started.resolve()
        return late.promise
      })
      const pending = fixture.call('getWorks')
      await started.promise
      fixture.beginSwitch()
      fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 3 })
      const current = await fixture.readId()
      late.resolve({ ...damaged, metadataRecoveryId: 'b'.repeat(32) })
      await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
      expect(await fixture.confirm(current)).toEqual({ ok: true, data: { recovered: true } })
      expect(fixture.recoverMetadata).toHaveBeenCalledWith(8, storageId, expect.any(Function))
      expect(fixture.events()).toEqual([{ type: 'changed', sessionRevision: 3 }])
    })

    it('cancels a pending write even when the same person signs in again', async () => {
      const fixture = createMetadataFixture()
      const started = deferred<() => boolean>()
      const finished = deferred<boolean>()
      fixture.recoverMetadata.mockImplementationOnce(async (_userId, _id, isCurrent) => {
        started.resolve(isCurrent)
        return finished.promise
      })
      const id = await fixture.readId()
      expect(id).toMatch(/^[0-9a-f]{32}$/)
      const pending = fixture.confirm(id)
      const isCurrent = await started.promise
      expect(isCurrent()).toBe(true)
      expect(await fixture.confirm(id)).toMatchObject({ ok: false })
      expect(fixture.recoverMetadata).toHaveBeenCalledOnce()
      fixture.beginSwitch()
      fixture.finishSwitch({ siteId: 'xm', userId: 7, sessionRevision: 3 })
      expect(isCurrent()).toBe(false)
      finished.resolve(true)
      await expect(pending).resolves.toMatchObject({ ok: false })
      expect(fixture.events()).toEqual([])
    })

    it('requires a fresh read after the file changes and does not expose storage errors', async () => {
      const fixture = createMetadataFixture()
      fixture.recoverMetadata.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('private-file-path'))
      const id = await fixture.readId()
      expect(await fixture.confirm(id)).toMatchObject({ ok: false, error: { code: 'FAILED', customerMessage: expect.stringContaining('重新读取') } })
      expect(await fixture.confirm(id)).toMatchObject({ ok: false })
      expect(fixture.recoverMetadata).toHaveBeenCalledOnce()
      const result = await fixture.confirm(await fixture.readId())
      expect(result).toMatchObject({ ok: false, error: { code: 'FAILED', retryable: true, customerMessage: expect.stringContaining('重新读取') } })
      expect(JSON.stringify(result)).not.toContain('private-file-path')
      expect(fixture.recoverMetadata).toHaveBeenCalledTimes(2)
      expect(fixture.events()).toEqual([])
    })

    it('accepts only a single lowercase hexadecimal confirmation field', async () => {
      const fixture = createMetadataFixture()
      const recoveryId = await fixture.readId()
      for (const input of [
        undefined, null, {}, [recoveryId], { recoveryId, userId: 7 }, { recoveryId, path: 'file' },
        { recoveryId: 123 }, { recoveryId: storageId.toUpperCase() }, { recoveryId: storageId.slice(1) },
        { recoveryId: storageId + '0' }, { recoveryId: ' ' + storageId }, { recoveryId: storageId + '\n' },
      ]) {
        expect(await fixture.call('recoverMetadata', input)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
      }
      expect(fixture.recoverMetadata).not.toHaveBeenCalled()
      const { input, log } = worksDomain.methods.recoverMetadata
      expect(log).toBe('secret')
      fc.assert(fc.property(fc.string(), fc.anything(), (key, value) => {
        fc.pre(key !== 'recoveryId')
        expect(() => input({ recoveryId, [key]: value })).toThrow()
      }))
    })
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
    await vi.waitFor(() => expect(fs.existsSync(stored)).toBe(false))
    expect(fs.existsSync(path.join(folder, 'index.html'))).toBe(true)
  })

  async function importPage(fixture: ReturnType<typeof createFixture>): Promise<string> {
    const { data } = await fixture.call('importPage', { from: 'folder' }) as { data: { workId: string } }
    return data.workId
  }

  async function storageKeyOf(fixture: ReturnType<typeof createFixture>, workId: string): Promise<string> {
    const before = fixture.views.length
    await fixture.call('openWork', { workId, ...place })
    await vi.waitFor(() => expect(fixture.views).toHaveLength(before + 1))
    await fixture.call('closeWork')
    return (fixture.views[before].options.content as WebWorkContent).storageKey
  }

  it('opens a work with the same storage every time, and another one for the next person', async () => {
    const folder = writePage()
    const fixture = createFixture({ choose: async () => folder })
    const workId = await importPage(fixture)
    const mine = await storageKeyOf(fixture, workId)
    expect(await storageKeyOf(fixture, workId)).toBe(mine)
    expect(await storageKeyOf(createFixture(), workId)).toBe(mine)

    // 就算编号一样，换个人也是另外一份。
    fs.cpSync(path.join(fixture.data, 'ui-works', 'xm-7'), path.join(fixture.data, 'ui-works', 'xm-8'), { recursive: true })
    fixture.beginSwitch()
    fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 3 })
    expect(await storageKeyOf(fixture, workId)).not.toBe(mine)
  })

  it('clears what was typed when a work is removed, and an imported again page starts empty', async () => {
    const folder = writePage()
    const fixture = createFixture({ choose: async () => folder })
    const workId = await importPage(fixture)
    const mine = await storageKeyOf(fixture, workId)
    await fixture.call('addWork', { workId: imageId })
    await fixture.call('openWork', { workId, ...place })
    await vi.waitFor(() => expect(fixture.views).toHaveLength(2))
    await fixture.call('removeWork', { workId })
    expect(fixture.views[1].close).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(fixture.clearStorage).toHaveBeenCalledExactlyOnceWith(mine))
    await fixture.call('removeWork', { workId: imageId })
    expect(fixture.clearStorage).toHaveBeenCalledOnce()
    expect(await storageKeyOf(fixture, await importPage(fixture))).not.toBe(mine)
  })

  it('finishes clearing at the next start, and never clears a work that is still there', async () => {
    const folder = writePage()
    const first = createFixture({ choose: async () => folder })
    const kept = await importPage(first)
    const removed = await importPage(first)
    first.clearStorage.mockRejectedValue(new Error('EBUSY'))
    expect(await first.call('removeWork', { workId: removed })).toEqual({ ok: true, data: { removed: true } })
    const removedKey = buildWorkStorageKey({ siteId: 'xm', userId: 7 }, removed)

    const busy = createFixture({ deleteStorage: async () => { throw new Error('EBUSY') } })
    expect((await busy.overview()).added.map(({ id }) => id)).toEqual([kept])
    const next = createFixture()
    await next.overview()
    expect(next.deleteStorage.mock.calls).toEqual([[removedKey]])
    const after = createFixture()
    expect((await after.overview()).added.map(({ id }) => id)).toEqual([kept])
    expect(after.deleteStorage).not.toHaveBeenCalled()
  })

  it('keeps working when the list of another account is broken', async () => {
    const other = path.join(root, 'data', 'ui-works', 'api-3')
    fs.mkdirSync(other, { recursive: true })
    fs.writeFileSync(path.join(other, 'works.json'), '{')
    fs.mkdirSync(path.join(root, 'data', 'ui-works', 'xm-../7'), { recursive: true })
    const fixture = createFixture()
    expect((await fixture.overview()).added).toEqual([])
    expect(await listWorksAccounts(fixture.data)).toEqual([{ siteId: 'api', userId: 3 }])
    expect(await listWorksAccounts(path.join(root, 'nothing'))).toEqual([])
  })

  it('says what happened when a work stored too much', async () => {
    const folder = writePage()
    const fixture = createFixture({ choose: async () => folder })
    const workId = await importPage(fixture)
    await fixture.call('openWork', { workId, ...place })
    await vi.waitFor(() => expect(fixture.views).toHaveLength(1))
    fixture.views[0].options.onStorageFull()
    expect(fixture.viewEvents()).toMatchObject([{ workId, state: 'failed', message: '这个作品存的内容太多，已关闭。填写的内容还在' }])
  })

  it('gives a picture of the open work only while the account it belongs to is signed in, and never logs it', async () => {
    const fixture = createFixture({ choose: async () => writePage() })
    const none = { ok: true, data: { picture: null } }
    expect(await fixture.call('captureWork')).toEqual(none)
    const workId = await importPage(fixture)
    await fixture.call('openWork', { workId, ...place })
    await vi.waitFor(() => expect(fixture.views).toHaveLength(1))
    expect(await fixture.call('captureWork')).toEqual({ ok: true, data: { picture: 'data:image/jpeg;base64,AA==' } })

    // 截的这一会儿点了切换账号。
    const slow = deferred<string | null>()
    fixture.views[0].capture.mockReturnValueOnce(slow.promise)
    const asked = fixture.call('captureWork')
    await vi.waitFor(() => expect(fixture.views[0].capture).toHaveBeenCalledTimes(2))
    fixture.beginSwitch()
    slow.resolve('data:image/jpeg;base64,BB==')
    expect(JSON.stringify(await asked)).not.toContain('base64')
    fixture.finishSwitch({ siteId: 'xm', userId: 8, sessionRevision: 3 })
    expect(await fixture.call('captureWork')).toEqual(none)
    expect(fixture.views[0].capture).toHaveBeenCalledTimes(2)
    expect(JSON.stringify([fixture.runtimeLog.log.mock.calls, fixture.runtimeLog.exception.mock.calls])).not.toContain('base64')
  })

  it('passes on a shortcut pressed inside the open work, and none from a work that is no longer the one open', async () => {
    const fixture = createFixture({ choose: async () => writePage() })
    const workId = await importPage(fixture)
    await fixture.call('openWork', { workId, ...place })
    await vi.waitFor(() => expect(fixture.views).toHaveLength(1))
    fixture.views[0].options.onShortcut('settings')
    const shortcuts = () => (fixture.events() as WorksDomainEvent[]).filter((event) => event.type === 'shortcut')
    expect(shortcuts()).toEqual([{ type: 'shortcut', workId, shortcut: 'settings', sessionRevision: 1 }])
    await fixture.call('closeWork')
    fixture.views[0].options.onShortcut('search')
    expect(shortcuts()).toHaveLength(1)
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

  describe('while the account is being switched', () => {
    async function openPage(fixture: ReturnType<typeof createFixture>, shown = true) {
      const workId = await importPage(fixture)
      await fixture.call('openWork', { workId, ...place })
      await vi.waitFor(() => expect(fixture.views).toHaveLength(1))
      if (shown) fixture.views[0].options.onOpen()
      return { workId, view: fixture.views[0] }
    }

    it('hides a page the whole time and brings it back as it was when nobody else signed in', async () => {
      const folder = writePage()
      const fixture = createFixture({ choose: async () => folder })
      const { view } = await openPage(fixture)
      fixture.beginSwitch()
      expect(view.place.mock.lastCall).toEqual([{ ...place, visible: false }])
      // 菜单关掉了、窗口变了大小，界面照常来说一声，这时也不能露出来。
      const moved = { bounds: { ...place.bounds, width: 500 }, visible: true }
      expect(await fixture.call('placeWork', moved)).toEqual({ ok: true, data: { placed: true } })
      expect(view.place.mock.lastCall).toEqual([{ ...moved, visible: false }])

      fixture.finishSwitch({ siteId: 'xm', userId: 7, sessionRevision: 2 })
      expect(view.close).not.toHaveBeenCalled()
      expect(view.place.mock.lastCall).toEqual([moved])
      expect(await fixture.call('placeWork', place)).toEqual({ ok: true, data: { placed: true } })
      expect(fixture.views).toHaveLength(1)
    })

    it('keeps an expired page hidden through unmount and failed sign-in until its owner opens that page again', async () => {
      const fixture = createFixture({ choose: async () => writePage('<script src="https://cdn.example.test/vue.js"></script>') })
      const { workId, view } = await openPage(fixture)
      const slow = deferred<string | null>()
      view.capture.mockReturnValueOnce(slow.promise)
      const asked = fixture.call('captureWork')
      await vi.waitFor(() => expect(view.capture).toHaveBeenCalledOnce())

      // 过期不经“正在切换”。主程序先藏起来，随后作品页卸载，照常来关一次。
      fixture.expire()
      expect(view.place.mock.lastCall).toEqual([{ ...place, visible: false }])
      await fixture.call('closeWork')
      await fixture.call('placeWork', place)
      fixture.beginSwitch()
      fixture.finishSwitch(null)
      fixture.beginSwitch()
      fixture.finishSwitch({ siteId: 'xm', userId: 7, sessionRevision: 4 })
      // 刚登上时，登录框可能还在。旧界面的挪位置、清理、截屏、快捷键都不能接回或销毁网页。
      expect(await fixture.call('placeWork', place)).toEqual({ ok: true, data: { placed: false } })
      await fixture.call('closeWork')
      expect(await fixture.call('captureWork')).toEqual({ ok: true, data: { picture: null } })
      view.options.onShortcut('settings')
      expect(fixture.events()).not.toContainEqual(expect.objectContaining({ type: 'shortcut' }))
      expect(view.place.mock.calls.every(([given]) => given.visible === false)).toBe(true)
      expect(view.close).not.toHaveBeenCalled()

      const moved = { ...place, bounds: { ...place.bounds, width: 500 } }
      expect(await fixture.call('openWork', { workId, ...moved })).toEqual({ ok: true, data: { opening: true } })
      expect(view.place.mock.lastCall).toEqual([moved])
      expect(fixture.viewEvents().at(-1)).toEqual({ type: 'view', workId, state: 'open', wantsInternet: true, sessionRevision: 4 })
      expect(fixture.views).toHaveLength(1)
      slow.resolve('data:image/jpeg;base64,BB==')
      expect(JSON.stringify(await asked)).not.toContain('base64')
      expect(await fixture.call('captureWork')).toEqual({ ok: true, data: { picture: 'data:image/jpeg;base64,AA==' } })
      view.options.onShortcut('settings')
      expect(fixture.events().at(-1)).toEqual({ type: 'shortcut', workId, shortcut: 'settings', sessionRevision: 4 })
      await fixture.call('closeWork')
      expect(view.close).toHaveBeenCalledOnce()
      expect(await fixture.call('placeWork', place)).toEqual({ ok: true, data: { placed: false } })
    })

    it('opens a fresh view if the hidden page failed or the owner chose another work instead', async () => {
      const folder = writePage()
      for (const crashed of [true, false]) {
        const fixture = createFixture({ choose: async () => folder })
        const { workId, view } = await openPage(fixture)
        const next = crashed ? workId : await importPage(fixture)
        fixture.expire()
        await fixture.call('closeWork')
        if (crashed) view.options.onFailed('crashed')
        fixture.beginSwitch()
        fixture.finishSwitch({ siteId: 'xm', userId: 7, sessionRevision: 3 })
        await fixture.call('openWork', { workId: next, ...place })
        if (!crashed) expect(view.close).toHaveBeenCalledOnce()
        expect(view.place.mock.calls.every(([given]) => given.visible === false)).toBe(true)
        await vi.waitFor(() => expect(fixture.views).toHaveLength(2))
        fixture.views[1].options.onOpen()
        expect(fixture.viewEvents().at(-1)).toEqual({ type: 'view', workId: next, state: 'open', sessionRevision: 3 })
      }
    })

    it('discards an expired page on a different account, including the same user number at another site', async () => {
      const folder = writePage()
      for (const next of [{ siteId: 'xm', userId: 8 }, { siteId: 'api', userId: 7 }] as const) {
        const fixture = createFixture({ choose: async () => folder })
        const { workId, view } = await openPage(fixture)
        fixture.expire()
        await fixture.call('closeWork')
        expect(view.close).not.toHaveBeenCalled()
        fixture.beginSwitch()
        fixture.finishSwitch({ ...next, sessionRevision: 3 })
        expect(view.close).toHaveBeenCalledOnce()
        expect(await fixture.call('placeWork', place)).toEqual({ ok: true, data: { placed: false } })
        expect(await fixture.call('captureWork')).toEqual({ ok: true, data: { picture: null } })
        expect(await fixture.call('openWork', { workId, ...place })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
        expect(view.place.mock.calls.every(([given]) => given.visible === false)).toBe(true)
      }
    })

    it('does not keep a page on an unrelated expiry or when the renderer is released', async () => {
      const folder = writePage()
      for (const owner of [{ realmId: 'api-account', userId: '7' }, { realmId: 'xm-account', userId: '8' }] as const) {
        const fixture = createFixture({ choose: async () => folder })
        const { view } = await openPage(fixture)
        fixture.expire(owner)
        expect(view.close).toHaveBeenCalledOnce()
      }
      const fixture = createFixture({ choose: async () => folder })
      const { view } = await openPage(fixture)
      fixture.expire()
      expect(view.close).not.toHaveBeenCalled()
      fixture.host.onRendererReleased()
      expect(view.close).toHaveBeenCalledOnce()
    })

    it('takes the page down for good, without ever showing it again, once somebody else is in or nobody is', async () => {
      const folder = writePage()
      for (const [next, starts] of [
        [{ siteId: 'xm', userId: 8, sessionRevision: 3 }, true],
        [null, true],
        // 没收到当前账号的过期通知，不能把一次身份不明的退出当作可以接回的网页。
        [null, false],
      ] as const) {
        const fixture = createFixture({ choose: async () => folder })
        const { workId, view } = await openPage(fixture)
        view.place.mockClear()
        if (starts) fixture.beginSwitch()
        fixture.finishSwitch(next)
        expect(view.close).toHaveBeenCalledOnce()
        await fixture.call('placeWork', place)
        expect(view.place.mock.calls.every(([given]) => given.visible === false)).toBe(true)
        expect(await fixture.call('placeWork', place)).toEqual({ ok: true, data: { placed: false } })
        expect(await fixture.call('openWork', { workId, ...place })).toMatchObject({ ok: false })
        expect(fixture.views).toHaveLength(1)
      }
    })

    it('says a picture, a page still loading, and a page that broke meanwhile are gone, so they can be opened again', async () => {
      const folder = writePage()
      const picture = createFixture()
      await picture.call('addWork', { workId: imageId })
      await picture.call('openWork', { workId: imageId, ...place })
      await vi.waitFor(() => expect(picture.views).toHaveLength(1))
      picture.views[0].options.onOpen()
      const loading = createFixture({ choose: async () => folder })
      const loadingId = (await openPage(loading, false)).workId
      const broken = createFixture({ choose: async () => folder })
      const brokenId = (await openPage(broken)).workId
      for (const [fixture, workId] of [[picture, imageId], [loading, loadingId], [broken, brokenId]] as const) {
        const before = fixture.viewEvents().length
        fixture.beginSwitch()
        if (fixture === broken) fixture.views[0].options.onFailed('crashed')
        else expect(fixture.views[0].close).toHaveBeenCalledOnce()
        fixture.finishSwitch({ siteId: 'xm', userId: 7, sessionRevision: 2 })
        expect(fixture.viewEvents()).toHaveLength(before)
        expect(await fixture.call('placeWork', place)).toEqual({ ok: true, data: { placed: false } })
        expect(await fixture.call('openWork', { workId, ...place })).toEqual({ ok: true, data: { opening: true } })
        await vi.waitFor(() => expect(fixture.views).toHaveLength(2))
      }
    })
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
      ['listHistory', { query: '', offset: 0, siteId: 'api' }], ['listHistory', { query: '', offset: 0, section: 'task' }],
      ['listHistory', { query: '', offset: -1 }], ['listHistory', { query: 'x'.repeat(129), offset: 0 }],
      ['readHistory', { id: 'history-../' }], ['readHistory', { id: 'history-' + '0'.repeat(32), userId: 8 }],
      ['saveHistory', { id: 'history-' + '1'.repeat(32), path: '/tmp/x' }], ['saveHistory', { id: videoId }],
      ['openWork', { workId: 'history-123', ...place }], ['addWork', { workId: 'history-' + '0'.repeat(32) }],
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
    expect(parseWorksList(JSON.stringify({ works: [good, good, { ...good, id: 'page-../x' }, { ...good, id: videoId, title: 1 }, null] })))
      .toEqual({ works: [{ ...good, kind: 'image' }], clearing: [] })
    const page = `page-${'a'.repeat(24)}`
    const gone = `page-${'b'.repeat(24)}`
    // 名单上还有的绝不清，编号不对的不拿去拼路径。
    expect(parseWorksList(JSON.stringify({ works: [{ ...good, id: page }], clearing: [page, gone, gone, 'page-../x', imageId, 1] })).clearing).toEqual([gone])
    expect(() => parseWorksList('[]')).toThrow('作品记录格式错误')
    const at = new Date(2026, 11, 26, 9, 5).toISOString()
    expect(titleOfAsset({ mediaType: 'image', createdAt: at })).toBe('图片 12月26日 09:05')
    expect(titleOfAsset({ mediaType: 'video', createdAt: 'bad', prompt: '' })).toBe('视频')
  })
})
