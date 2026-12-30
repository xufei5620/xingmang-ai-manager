import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createChatAttachmentService, type ChatAttachmentService } from '../../ai-chat-attachments'
import type { PagePictureMaker } from '../../group-chat/page-picture'
import { createFakeHostedChatPort, type FakeHostedChatPort } from '../../native-chat/internal/fake.test-support'
import type { HostedChats } from '../../native-chat/internal/types'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import type { GroupChatDomainService, GroupChatEvent, GroupChatView } from '../../ui-bridge/core/group-chat-contract'
import { groupChatDomain } from '../../ui-bridge/domains/group-chat'
import { readBoundedOwnedFile } from '../../ai-asset-store'
import { inspectPickedFile } from '../../picked-file'
import { until } from '../../until.test-support'
import { createGroupChatRuntime } from './group-chat'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

const { showOpenDialog } = vi.hoisted(() => ({ showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ['a.png'] })) }))
vi.mock('electron', () => ({
  dialog: { showOpenDialog }, shell: {},
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() },
}))

let root: string
let lease: UiAccountLease | null
let switching: boolean
let chats: FakeHostedChatPort
// 只用来认是不是交给了系统的选择窗口。
const mainWindow = {} as Electron.BrowserWindow
let runtime: UiDomainRuntime<GroupChatDomainService>
let events: GroupChatEvent[]
let picked: string | null
let revealed: string[]
let subscribed: number

const pictures: PagePictureMaker = { draw: async () => ({ url: 'data:image/webp;base64,AA==', width: 10, height: 10 }) as never, dispose: vi.fn() }

function createEnvironment(hostedChats: HostedChats | null, chatAttachments?: ChatAttachmentService): UiDomainEnvironment {
  const environment: Partial<UiDomainEnvironment> = {
    userDataDirectory: path.join(root, 'data'),
    platform: process.platform,
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    accountSessionReady: Promise.resolve(),
    readAccountLease: () => lease,
    captureAccount: () => lease && !switching ? { lease, isCurrent: () => true } : null,
    hostedChats: () => hostedChats,
    mainWindow: () => mainWindow,
    hostOptions: {
      documentsDirectory: () => path.join(root, 'documents'),
      chatAttachments: chatAttachments ?? {
        pick: async (_userId: number, _remaining: number, pickFiles: () => Promise<string[]>) => (await pickFiles()).map(() => ({ assetId: 'asset-1', localUrl: '', mimeType: 'image/png', fileName: 'asset-1.png' })),
        paste: async () => [{ assetId: 'asset-2', localUrl: '', mimeType: 'image/png', fileName: 'asset-2.png' }],
        readDataUri: async () => 'data:image/png;base64,AQID',
      },
    } as never,
  }
  return environment as UiDomainEnvironment
}

/** 只有文件头的 PNG，宽度用来认是哪一张。 */
function picture(width: number): Buffer {
  const bytes = Buffer.alloc(64)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(10, 20)
  return bytes
}

function data<TData>(result: UiResult<TData, string>): TData {
  if (!result.ok) throw new Error(`${result.error.code} ${result.error.customerMessage}`)
  return result.data
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'group-domain-')))
  lease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  switching = false
  chats = createFakeHostedChatPort({ origin: 'group', lease })
  // 示例的假服务只给名字，这里补上可用和扣费来源。
  chats.port.listProviders = async () => ({
    ok: true,
    data: { providers: ['dsh', 'codex', 'claude'].map((id) => ({ id, displayName: id, availability: 'ready', billingSource: { activeSource: 'xingmang-account' } })) } as never,
  })
  const { subscribe } = chats.port
  subscribed = 0
  chats.port.subscribe = (listener) => {
    const unsubscribe = subscribe(listener)
    subscribed += 1
    return () => {
      unsubscribe()
      subscribed -= 1
    }
  }
  events = []
  revealed = []
  picked = path.join(root, 'shop')
  fs.mkdirSync(picked)
  fs.writeFileSync(path.join(picked, 'index.html'), 'old')
  runtime = createGroupChatRuntime(createEnvironment({ port: () => chats.port } as unknown as HostedChats), {
    pictures, pickFolder: async () => picked, reveal: (target) => { revealed.push(target) }, home: root, stopTimeoutMs: 200,
  })!
  runtime.service.subscribe((event) => events.push(event))
})

afterEach(async () => {
  await runtime.prepareToQuit?.()
  runtime.dispose?.()
  fs.rmSync(root, { recursive: true, force: true })
})

async function start(): Promise<GroupChatView> {
  const folder = data(await runtime.service.chooseFolder())!
  const attachments = data(await runtime.service.chooseImages({ attached: 0 })).images
  const group = data(await runtime.service.start({
    clientRequestId: 'request-1', text: '做网页', providerIds: ['dsh', 'codex', 'claude'], folder: { kind: 'project', folderId: folder.folderId }, attachments,
  }))
  await until(() => expect(chats.turns).toHaveLength(3))
  return group
}

function turnOf(providerId: string) {
  const index = chats.opened().findIndex((conversation) => conversation.providerId === providerId)
  const { projectPath } = chats.opened()[index]
  const turn = chats.turns.find((candidate) => candidate.input.conversationId === conversationIds()[index])!
  return { turn, folder: projectPath! }
}

function conversationIds(): string[] {
  const texts = fs.readdirSync(path.join(root, 'data', 'group-chats', 'xm-7'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(root, 'data', 'group-chats', 'xm-7', name, 'group.json'), 'utf8')) as { members: Array<{ providerId: string; conversationId: string }> })
  return chats.opened().map(({ providerId }) => texts[0].members.find((member) => member.providerId === providerId)!.conversationId)
}

async function state(): Promise<GroupChatView> {
  return data(await runtime.service.getSnapshot()).groups[0]
}

describe('the group chat domain', () => {
  it('restores an image-only follow-up on restart without sending it', async () => {
    const attachments = data(await runtime.service.chooseImages({ attached: 0 })).images
    const draft = { groupId: '0123456789ab', text: '', clientRequestId: 'request-1', attachments }
    const saving = runtime.service.saveFollowUpDraft(draft)
    await runtime.prepareToQuit?.()
    expect(data(await saving)).toBeNull()
    runtime.dispose?.()
    runtime = createGroupChatRuntime(createEnvironment({ port: () => chats.port } as unknown as HostedChats), { pictures, home: root })!
    expect(data(await runtime.service.listFollowUpDrafts())).toEqual([draft])
    expect(chats.turns).toHaveLength(0)
  })

  it('clears only the confirmed group draft and keeps the next draft on a duplicate receipt', async () => {
    const { groupId } = await start()
    const service = runtime.service
    const target = { providerIds: ['codex'], references: [] }
    const draft = { groupId, clientRequestId: 'request-2', text: '改成中文', attachments: [], target }
    const input = { groupId, clientRequestId: draft.clientRequestId, text: draft.text, ...target }
    data(await service.saveFollowUpDraft(draft))
    expect(await service.followUp({ ...input, groupId: '000000000000' })).toMatchObject({ ok: false })
    expect(data(await service.listFollowUpDrafts())).toEqual([draft])
    for (const turn of chats.turns) turn.complete('好了')
    await until(async () => expect((await state()).members.every((member) => member.state === 'ready')).toBe(true))
    data(await service.followUp(input))
    expect(data(await service.listFollowUpDrafts())).toEqual([])
    const next = { ...draft, text: '后面加一张图', clientRequestId: 'request-3' }
    data(await service.saveFollowUpDraft(next))
    data(await service.followUp(input))
    expect(data(await service.listFollowUpDrafts())).toEqual([next])
  })

  it('keeps a half-written new chat over a restart until it has started, whatever arrives late', async () => {
    const attachments = data(await runtime.service.chooseImages({ attached: 0 })).images
    const folder = { kind: 'project' as const, folderId: data(await runtime.service.chooseFolder())!.folderId }
    const draft = { clientRequestId: 'request-new', text: '做网页', providerIds: ['codex'], folder, attachments }
    expect(data(await runtime.service.readStartDraft())).toBeNull()
    void runtime.service.saveStartDraft({ ...draft, text: '做' })
    void runtime.service.saveStartDraft(draft)
    await runtime.prepareToQuit?.()
    runtime.dispose?.()
    runtime = createGroupChatRuntime(createEnvironment({ port: () => chats.port } as unknown as HostedChats), { pictures, home: root })!
    expect(data(await runtime.service.readStartDraft())).toEqual(draft)
    expect(data(await runtime.service.listFollowUpDrafts())).toEqual([])
    expect(chats.turns).toHaveLength(0)
    expect(await runtime.service.start({ ...draft, folder: { kind: 'project', folderId: 'folder-gone' } })).toMatchObject({ ok: false })
    expect(data(await runtime.service.readStartDraft())).toEqual(draft)
    data(await runtime.service.start(draft))
    data(await runtime.service.saveStartDraft(draft))
    expect(data(await runtime.service.readStartDraft())).toBeNull()
    const next = { ...draft, clientRequestId: 'request-next', text: '下一个' }
    data(await runtime.service.saveStartDraft(next))
    expect(data(await runtime.service.readStartDraft())).toEqual(next)
    data(await runtime.service.saveStartDraft({ ...next, text: '', attachments: [] }))
    expect(data(await runtime.service.readStartDraft())).toBeNull()
  })

  it('accepts only bounded new-chat drafts and keeps their contents private', () => {
    const { saveStartDraft, readStartDraft } = groupChatDomain.methods
    expect([saveStartDraft.log, readStartDraft.log]).toEqual(['secret', 'secret'])
    const draft = { clientRequestId: 'request-1', text: '  图\n', providerIds: [], folder: { kind: 'none' }, attachments: [] }
    expect(saveStartDraft.input(draft)).toEqual(draft)
    for (const invalid of [
      { userId: 8 }, { clientRequestId: 'x' }, { text: '字'.repeat(100_001) }, { providerIds: ['../x'] }, { providerIds: ['codex', 'codex'] },
      { folder: { kind: 'project' } }, { folder: { kind: 'none', folderId: 'folder-1' } }, { folder: { kind: 'project', folderId: 'folder-1', path: 'x' } },
      { attachments: [{ attachmentId: 'asset-1', name: '图片 1', kind: 'file', sizeBytes: 10 }] },
    ]) expect(() => saveStartDraft.input({ ...draft, ...invalid })).toThrow()
  })

  it('accepts only bounded follow-up drafts and keeps their contents private', () => {
    const { saveFollowUpDraft, listFollowUpDrafts } = groupChatDomain.methods
    expect([saveFollowUpDraft.log, listFollowUpDrafts.log]).toEqual(['secret', 'secret'])
    const image = { attachmentId: 'asset-1', name: '图片 1', kind: 'image', sizeBytes: 10 }
    const target = { providerIds: ['codex'], references: [{ providerId: 'codex', version: 1 }] }
    const draft = { groupId: '0123456789ab', text: '  图\n', clientRequestId: 'request-1', attachments: [image], target }
    expect(saveFollowUpDraft.input(draft)).toEqual(draft)
    for (const chosenIds of [[], ['codex', 'claude']]) {
      expect(saveFollowUpDraft.input({ ...draft, chosenIds, unconfirmed: true })).toEqual({ ...draft, chosenIds, unconfirmed: true })
    }
    for (const invalid of [
      { userId: 8 }, { groupId: '' }, { clientRequestId: 'x' }, { text: '字'.repeat(100_001) },
      { attachments: [{ ...image, path: 'x' }] }, { attachments: [{ ...image, kind: 'file' }] },
      { attachments: [{ ...image, sizeBytes: 6 * 1024 ** 2 + 1 }] }, { attachments: [image, image] },
      { chosenIds: 'codex' }, { chosenIds: ['codex', 'codex'] }, { chosenIds: ['../x'] }, { unconfirmed: false }, { unconfirmed: 1 },
      { target: { ...target, force: true } }, { target: { ...target, references: [{ ...target.references[0], extra: 1 }] } },
    ]) expect(() => saveFollowUpDraft.input({ ...draft, ...invalid })).toThrow()
  })

  it('runs three AIs at once, survives one failing, and adopts one without the interface ever seeing a full path', async () => {
    const { groupId } = await start()
    expect(runtime.activeWork?.()).toEqual([{ label: 'AI 群聊', count: 3, mayCost: true }])
    expect(chats.turns.every((turn) => turn.input.images?.[0].bytes.byteLength === 3)).toBe(true)
    const { turn, folder } = turnOf('codex')
    fs.writeFileSync(path.join(folder, 'index.html'), 'new')
    turn.complete('好了')
    turnOf('dsh').turn.fail()
    await until(async () => expect((await state()).members.map((member) => member.state)).toEqual(['failed', 'ready', 'running']))
    const reported = await runtime.messages!.read()
    expect(reported.map(({ detail, target }) => [detail, target])).toEqual([['dsh 未完成', { kind: 'group-chat', groupId }], ['codex 已完成', { kind: 'group-chat', groupId }]])
    const stopped = data(await runtime.service.stop({ groupId }))
    expect(stopped).toMatchObject({ stopped: ['claude'], unconfirmed: [] })
    expect(runtime.activeWork?.()).toEqual([])
    const page = path.join(root, 'shop', 'index.html')
    expect(fs.readFileSync(page, 'utf8')).toBe('old')
    const preview = data(await runtime.service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
    const adopted = data(await runtime.service.adopt({ previewId: preview.previewId }))
    expect(fs.readFileSync(page, 'utf8')).toBe('new')
    data(await runtime.service.showInFolder({ groupId }))
    data(await runtime.service.showInFolder({ groupId, relativePath: 'index.html', version: { providerId: 'codex', version: 1 } }))
    expect(revealed[0]).toBe(path.join(root, 'shop'))
    expect(fs.readFileSync(revealed[1], 'utf8')).toBe('new')
    expect(JSON.stringify([events, stopped, preview, adopted, data(await runtime.service.listFolders())])).not.toContain(JSON.stringify(root).slice(1, -1))
  })

  it('stops while the account is changing, tells nobody in between, and catches up afterwards', async () => {
    await start()
    // 换账号一开始代次就变了，对话服务那边也只认新的。
    lease = { ...lease!, sessionRevision: 2 }
    chats.changeLease(lease)
    switching = true
    events.length = 0
    await runtime.quiesce?.()
    expect(chats.turns.map((turn) => turn.settled)).toEqual(['stopped', 'stopped', 'stopped'])
    expect(events).toEqual([])
    switching = false
    runtime.transitionSettled?.()
    await until(() => expect(events.length).toBeGreaterThan(0))
    expect(events.every((event) => event.sessionRevision === 2)).toBe(true)
  })

  it('shows nothing of one account to another', async () => {
    await start()
    await runtime.quiesce?.()
    lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    chats.accountSwitched(lease)
    events.length = 0
    runtime.transitionSettled?.()
    expect(data(await runtime.service.getSnapshot()).groups).toEqual([])
    expect(data(await runtime.service.listFolders())).toEqual([])
    expect(events).toEqual([])
  })

  it('keeps work on renewal, cancels the page picture on expiry and continues only when asked', async () => {
    const draw = vi.spyOn(pictures, 'draw').mockImplementationOnce(({ signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason))
    }))
    try {
      const { groupId } = await start()
      const { turn, folder } = turnOf('codex')
      fs.writeFileSync(path.join(folder, 'index.html'), 'new')
      turn.complete('好了')
      await until(async () => expect((await state()).members[1].state).toBe('ready'))
      const picture = runtime.service.getPagePicture({ groupId, providerId: 'codex', version: 1, device: 'phone' })
      await until(() => expect(draw).toHaveBeenCalledTimes(1))
      const signal = draw.mock.calls[0][0].signal
      const previous = lease!
      runtime.accountChanged?.({ previous, lease, userChanged: false })
      expect(signal?.aborted).toBe(false)
      expect(runtime.activeWork?.()).toMatchObject([{ count: 2 }])

      const partial = turnOf('claude').turn
      partial.text('第一段')
      events.length = 0
      lease = null
      chats.changeLease(null)
      // 过期只停正在回复的对话，不会有整个对话服务的 account-reset，也没有切换收尾。
      runtime.accountChanged?.({ previous, lease, userChanged: true })
      chats.restart()
      expect(partial.settled).toBe('stopped')
      expect(turnOf('dsh').turn.settled).toBe('stopped')
      expect(signal?.aborted).toBe(true)
      expect(await picture).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
      expect(runtime.activeWork?.()).toEqual([])
      expect(events).toEqual([])

      lease = { ...previous, sessionRevision: 2 }
      chats.accountSwitched(lease)
      runtime.transitionSettled?.()
      expect((await state()).members[2]).toMatchObject({ state: 'stopped', answer: '第一段', failure: null })
      expect(chats.turns).toHaveLength(3)
      const resume = { groupId, providerId: 'claude', clientRequestId: 'request-2' }
      data(await runtime.service.resume(resume))
      data(await runtime.service.resume(resume))
      await until(() => expect(chats.turns).toHaveLength(4))
      expect(chats.turns[3].input).toMatchObject({ lease, conversationId: partial.input.conversationId, text: '继续' })
      expect(chats.turns[3].input.images).toBeUndefined()
    } finally {
      draw.mockRestore()
    }
  })

  it('opens the picture picker on the main window, and takes a pasted picture without opening it', async () => {
    showOpenDialog.mockClear()
    expect(data(await runtime.service.chooseImages({ attached: 0 })).images).toMatchObject([{ attachmentId: 'asset-1' }])
    expect(showOpenDialog).toHaveBeenCalledWith(mainWindow, expect.objectContaining({ properties: ['openFile', 'multiSelections'] }))
    showOpenDialog.mockClear()
    expect(data(await runtime.service.chooseImages({ attached: 1, source: 'paste' })).images).toMatchObject([{ attachmentId: 'asset-2', name: '图片 2' }])
    expect(showOpenDialog).not.toHaveBeenCalled()
  })

  // 上面的假附件服务什么张数都收，真的那份按 4 张核对过，群聊一张都加不进来。这里用真的。
  it('adds up to eight pictures through the real attachment service', async () => {
    const readClipboardImage = vi.fn(async (): Promise<Buffer | null> => picture(100))
    const saved = new Map<string, Buffer>()
    const describeAsset = (assetId: string) => ({ assetId, localUrl: '', mimeType: 'image/png' as const, fileName: `${assetId}.png` })
    const attachments = createChatAttachmentService({
      store: {
        readLocalFile: async (file) => picture(Number.parseInt(path.basename(file), 10)),
        inspectLocalFile: async () => 'unreadable',
        storeLocalBytes: async (_userId, bytes) => {
          const assetId = `asset-${bytes.readUInt32BE(16)}`
          saved.set(assetId, bytes)
          return describeAsset(assetId)
        },
        readOwned: async (_userId, assetId) => ({ asset: describeAsset(assetId), bytes: saved.get(assetId)! }),
      },
      codec: { decode: () => null }, pickFiles: async () => [], readClipboardImage, readClipboardFiles: async () => [],
    })
    const { service, dispose } = createGroupChatRuntime(createEnvironment({ port: () => chats.port } as unknown as HostedChats, attachments), { pictures, home: root })!
    const choose = async (count: number) => { showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: Array.from({ length: count }, (_, index) => `${index + 1}.png`) }) }
    showOpenDialog.mockClear()
    await choose(8)
    expect(data(await service.chooseImages({ attached: 0 })).images.map(({ attachmentId }) => attachmentId)).toEqual(Array.from({ length: 8 }, (_, index) => `asset-${index + 1}`))
    expect(data(await service.chooseImages({ attached: 0, source: 'paste' })).images).toMatchObject([{ attachmentId: 'asset-100', name: '图片 1' }])
    expect(data(await service.chooseImages({ attached: 7, source: 'paste' })).images).toMatchObject([{ name: '图片 8' }])
    // 选多了一张都不加，说清还能加几张。
    await choose(4)
    expect(await service.chooseImages({ attached: 5 })).toMatchObject({ ok: false, error: { customerMessage: expect.stringMatching(/还可添加 3 张图片，本次选择了 4 张/) } })
    await choose(3)
    expect(data(await service.chooseImages({ attached: 5 })).images.map(({ name }) => name)).toEqual(['图片 6', '图片 7', '图片 8'])
    expect(showOpenDialog).toHaveBeenCalledTimes(3)
    expect(readClipboardImage).toHaveBeenCalledTimes(2)
    for (const source of [undefined, 'paste'] as const) {
      expect(await service.chooseImages({ attached: 8, ...(source ? { source } : {}) })).toMatchObject({ ok: false, error: { customerMessage: '最多附加 8 张图片' } })
    }
    expect(showOpenDialog).toHaveBeenCalledTimes(3)
    expect(readClipboardImage).toHaveBeenCalledTimes(2)
    dispose?.()
  })

  it('says which picture is empty, too large or unreadable, and keeps the message box as it was', async () => {
    const files = { good: '好的.png', empty: '空的.png', large: '大的.png', gone: '走了.png' }
    const place = (name: string) => path.join(root, name)
    fs.writeFileSync(place(files.good), picture(100))
    fs.writeFileSync(place(files.empty), '')
    fs.writeFileSync(place(files.large), picture(100))
    fs.truncateSync(place(files.large), 20 * 1024 * 1024 + 1)
    const storeLocalBytes = vi.fn(async () => ({ assetId: 'asset-1', localUrl: '', mimeType: 'image/png' as const, fileName: 'asset-1.png' }))
    const attachments = createChatAttachmentService({
      store: { readLocalFile: readBoundedOwnedFile, inspectLocalFile: inspectPickedFile, storeLocalBytes, readOwned: async (_userId, assetId) => ({ asset: { assetId, localUrl: '', mimeType: 'image/png' as const, fileName: '' }, bytes: picture(100) }) },
      codec: { decode: () => null }, pickFiles: async () => [], readClipboardImage: async () => null, readClipboardFiles: async () => [],
    })
    const { service, dispose } = createGroupChatRuntime(createEnvironment({ port: () => chats.port } as unknown as HostedChats, attachments), { pictures, home: root })!
    const said = async (...names: string[]) => {
      showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: names.map(place) })
      const result = await service.chooseImages({ attached: 0 })
      return result.ok ? 'added' : result.error.customerMessage
    }
    expect(await said(files.empty)).toBe('“空的.png”是空文件，没有内容。')
    expect(await said(files.large)).toBe('“大的.png”超过 20 MB，请更换较小的图片。')
    expect(await said(files.gone)).toBe('“走了.png”无法读取，可能已被移走、正被其他程序使用，或没有权限。')
    fs.writeFileSync(place('改了后缀.png'), 'text file contents here!!')
    expect(await said('改了后缀.png')).toBe('“改了后缀.png”不是可用的图片，仅支持 PNG、JPG 和 WebP')
    expect(storeLocalBytes).not.toHaveBeenCalled()
    // 有好的就先加上好的，再说哪一张没加上。
    const added = async (...names: string[]) => {
      showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: names.map(place) })
      return data(await service.chooseImages({ attached: 2 }))
    }
    expect(await added(files.empty, files.good)).toMatchObject({ images: [{ attachmentId: 'asset-1', name: '图片 3' }], skippedReason: '“空的.png”是空文件，没有内容。' })
    expect(await added('改了后缀.png', files.good, files.empty)).toMatchObject({ images: [{ attachmentId: 'asset-1' }], skippedReason: '“改了后缀.png”等 2 张打不开。' })
    expect(await added(files.good)).toEqual({ images: [expect.anything()] })
    dispose?.()
  })

  it('refuses a whole desktop, home or disk as a project folder', async () => {
    for (const folder of [root, path.join(root, 'Desktop'), path.parse(root).root]) {
      // Windows 上对磁盘根目录建文件夹会报没有权限。
      if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true })
      picked = folder
      expect(await runtime.service.chooseFolder(), folder).toMatchObject({ ok: false, error: { code: 'FOLDER_UNAVAILABLE' } })
    }
    picked = null
    expect(data(await runtime.service.chooseFolder())).toBeNull()
  })

  it('has no entry without the service that talks to the AIs', () => {
    expect(createGroupChatRuntime(createEnvironment(null), { pictures })).toBeNull()
  })
})

describe('stopping before the pictures have been read', () => {
  async function startReading() {
    runtime.dispose?.()
    let finish = (): void => undefined
    const reading = vi.fn(async () => {
      if (reading.mock.calls.length === 1) await new Promise<void>((resolve) => { finish = resolve })
      return 'data:image/png;base64,AQID'
    })
    runtime = createGroupChatRuntime(createEnvironment({ port: () => chats.port } as unknown as HostedChats, { readDataUri: reading } as never), {
      pictures, home: root, stopTimeoutMs: 200,
    })!
    const attachments = [{ attachmentId: 'asset-1', kind: 'image' as const, name: '图片 1', sizeBytes: 3 }]
    const { groupId } = data(await runtime.service.start({ clientRequestId: 'request-1', text: '写口号', providerIds: ['codex'], folder: { kind: 'new' }, attachments }))
    await vi.waitFor(() => expect(reading).toHaveBeenCalledTimes(1), { timeout: 3000 })
    return { groupId, finish }
  }

  it('abandons the pending send on expiry even without quiesce or a hosted account reset', async () => {
    const send = vi.spyOn(chats.port, 'send')
    const { finish } = await startReading()
    const previous = lease!
    lease = null
    chats.changeLease(null)
    runtime.accountChanged?.({ previous, lease, userChanged: true })
    finish()
    await until(() => expect(runtime.activeWork?.()).toEqual([]))
    expect(send).not.toHaveBeenCalled()
    lease = { ...previous, sessionRevision: 2 }
    chats.accountSwitched(lease)
    runtime.transitionSettled?.()
    expect((await state()).members[0]).toMatchObject({ state: 'stopped', failure: null, hasProgress: false })
    expect(chats.turns).toEqual([])
  })

  it('sends nothing, says that it stopped, and starts over when the customer goes on', async () => {
    const { groupId, finish } = await startReading()
    expect(data(await runtime.service.stop({ groupId }))).toMatchObject({ stopped: ['codex'], unconfirmed: [] })
    finish()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect({ sent: chats.turns.length, member: (await state()).members[0] }).toMatchObject({ sent: 0, member: { state: 'stopped', failure: null } })
    data(await runtime.service.resume({ groupId, providerId: 'codex', clientRequestId: 'request-2' }))
    await vi.waitFor(() => expect(chats.turns).toHaveLength(1), { timeout: 3000 })
    expect(chats.turns[0].input).toMatchObject({ images: [{ bytes: Buffer.from([1, 2, 3]) }] })
  })
})

describe('group chats when the update was not installed', () => {
  function startSmall(clientRequestId: string) {
    return runtime.service.start({ clientRequestId, text: '写口号', providerIds: ['codex'], folder: { kind: 'new' }, attachments: [] })
  }

  function shown(groupId: string): string | null | undefined {
    const last = events.filter((event) => event.type === 'group-updated' && event.group.groupId === groupId).at(-1)
    return last?.type === 'group-updated' ? last.group.members[0].answer : undefined
  }

  it('starts a new group and shows what the AI writes', async () => {
    const { groupId } = await start()
    await runtime.prepareToQuit?.()
    expect(chats.turns.map((turn) => turn.settled)).toEqual(['stopped', 'stopped', 'stopped'])
    expect(await startSmall('request-2')).toMatchObject({ ok: false })
    expect(await runtime.service.resume({ groupId, providerId: 'codex', clientRequestId: 'request-3' })).toMatchObject({ ok: false })
    expect(chats.turns).toHaveLength(3)

    await runtime.quitAborted?.()
    const group = data(await startSmall('request-4'))
    await until(() => expect(chats.turns).toHaveLength(4))
    chats.turns[3].text('第一句')
    await until(() => expect(shown(group.groupId)).toBe('第一句'))
    // 停下的那几家还停着，等客户点。
    const before = data(await runtime.service.getSnapshot()).groups.find((item) => item.groupId === groupId)
    expect(before?.members.map((member) => member.state)).toEqual(['stopped', 'stopped', 'stopped'])
    expect(chats.turns).toHaveLength(4)
    data(await runtime.service.resume({ groupId, providerId: 'codex', clientRequestId: 'request-5' }))
    await until(() => expect(chats.turns).toHaveLength(5))
  })

  it('goes on showing the text of an AI that could not be stopped in time', async () => {
    const { groupId } = data(await startSmall('request-1'))
    await until(() => expect(chats.turns).toHaveLength(1))
    // 叫停了没有回音；等停的时候它又出了一句，正攒着要送给界面。
    chats.port.stop = () => new Promise(() => undefined)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const quitting = runtime.prepareToQuit?.()
      await vi.advanceTimersByTimeAsync(150)
      chats.turns[0].text('停之前')
      await vi.advanceTimersByTimeAsync(50)
      await quitting
      await runtime.quitAborted?.()
      chats.turns[0].text('，撤回之后')
      await vi.advanceTimersByTimeAsync(100)
      expect(shown(groupId)).toBe('停之前，撤回之后')
    } finally {
      vi.useRealTimers()
    }
    chats.turns[0].complete()
  })

  it('does not bring back the group of the person who was signed in before', async () => {
    await start()
    await runtime.prepareToQuit?.()
    lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    chats.accountSwitched(lease)
    events.length = 0
    await runtime.quitAborted?.()
    expect(data(await runtime.service.getSnapshot()).groups).toEqual([])
    expect(events).toEqual([])
    expect(chats.turns).toHaveLength(3)
    data(await startSmall('request-2'))
    await until(() => expect(chats.turns).toHaveLength(4))
    expect(chats.turns[3].input.lease.userId).toBe(8)
  })

  it('starts nothing when nobody is signed in any more', async () => {
    await start()
    await runtime.prepareToQuit?.()
    lease = null
    chats.accountSwitched(null)
    await runtime.quitAborted?.()
    expect(await startSmall('request-2')).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(chats.turns).toHaveLength(3)
  })

  it('leaves no timer and no subscription behind when the app quits after all', async () => {
    await start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await runtime.prepareToQuit?.()
      await runtime.quitAborted?.()
      expect(subscribed).toBe(1)
      data(await startSmall('request-2'))
      await until(() => expect(chats.turns).toHaveLength(4))
      chats.turns[3].text('写到一半')
      await runtime.prepareToQuit?.()
      await runtime.prepareToQuit?.()
      runtime.dispose?.()
      expect({ timers: vi.getTimerCount(), subscribed }).toEqual({ timers: 0, subscribed: 0 })
      expect(chats.turns[3].settled).toBe('stopped')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('what the interface may send', () => {
  const groupId = '0123456789ab'
  const version = { groupId, providerId: 'codex', version: 1 }
  const inputs: Record<string, Record<string, unknown>> = {
    saveFollowUpDraft: { groupId, clientRequestId: 'request-1', text: '调整', attachments: [] },
    saveStartDraft: { clientRequestId: 'request-1', text: '做网页', providerIds: ['codex'], folder: { kind: 'new' }, attachments: [] },
    chooseImages: { attached: 0, source: 'paste' },
    showInFolder: { groupId },
    inspectFolder: { folderId: 'folder-1' },
    start: { clientRequestId: 'request-1', text: '做网页', providerIds: ['codex'], folder: { kind: 'new' } },
    cancelStart: { groupId },
    followUp: { groupId, clientRequestId: 'request-1', text: '改', providerIds: ['codex'] },
    resume: { groupId, providerId: 'codex', clientRequestId: 'request-1' },
    stop: { groupId },
    respond: { groupId, providerId: 'codex', response: { kind: 'permission', requestId: 'r', conversationId: 'c', decision: 'deny' } },
    readAnswers: { groupId },
    readRound: { groupId, round: 1 },
    selectVersion: version,
    describeVersion: version,
    getPagePicture: { ...version, device: 'phone' },
    previewAdoption: version,
    adopt: { previewId: groupId },
    previewUndo: { groupId },
    undoAdoption: { groupId, earlierFolder: true, keepNoticeId: groupId, notice: { noticeId: groupId, reason: 'busy' } },
    previewDeletion: { groupId },
    deleteGroup: { groupId },
  }

  it('refuses a missing or an extra field in every request', () => {
    for (const [name, definition] of Object.entries(groupChatDomain.methods)) {
      if (definition.input === 'none') continue
      const read = definition.input as (value: unknown) => unknown
      const good = inputs[name]
      expect(() => read(good), name).not.toThrow()
      expect(() => read({ ...good, extra: 1 }), name).toThrow()
      expect(() => read(Object.fromEntries(Object.entries(good).slice(1))), name).toThrow()
    }
  })

  it('accepts only the undo preview id, never a path or a simultaneous recovery choice', () => {
    const { undoAdoption } = groupChatDomain.methods
    const confirmed = { groupId, previewId: 'abcdef012345' }
    expect(undoAdoption.input(confirmed)).toEqual(confirmed)
    for (const other of [{ previewId: '../other' }, { earlierFolder: true }, { notice: { noticeId: groupId, reason: 'busy' } }, { keepNoticeId: groupId }, { remove: ['index.html'] }]) {
      expect(() => undoAdoption.input({ ...confirmed, ...other })).toThrow()
    }
  })

  it('validates an adoption stop separately from a single member or a whole group', () => {
    const read = groupChatDomain.methods.stop.input
    const scoped = { groupId, afterAdoption: 'abcdef012345' }
    expect(read(scoped)).toEqual(scoped)
    expect(() => read({ ...scoped, afterAdoption: '' })).toThrow()
    expect(() => read({ ...scoped, providerId: 'codex' })).toThrow()
  })

  it('refuses a place outside the project and an answer for always', () => {
    const { showInFolder, respond } = groupChatDomain.methods
    expect(() => showInFolder.input({ groupId, relativePath: '../secret' })).toThrow()
    expect(() => showInFolder.input({ groupId, relativePath: path.resolve('/etc/passwd') })).toThrow()
    expect(() => respond.input({ ...inputs.respond, response: { ...inputs.respond.response as object, decision: 'allow-always' } })).toThrow()
  })
})
