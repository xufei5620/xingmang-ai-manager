import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChatProjects } from '../bootstrap/chat-projects'
import type { ChatBridgeService, ChatDomainService, ChatSelectAttachmentsResult } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { uiBridgeValidators } from '../ui-bridge/validators'
import { failure, take } from './service-scope'
import { account, cleanUpServices, fixture } from './service.test-support'

// The real home page state on top of the real chat service and real files.

interface Screen {
  connect(): () => void
  signIn(owner: string | null, keepHomeDraft?: boolean): void
  setHomeText(text: string): void
  browseFolder(): Promise<void>
  selectFolder(id: string | null): void
  sendFromHome(): Promise<string | undefined>
  open(id: string): void
  setText(id: string, text: string): void
  send(id: string): void
  addAttachments(id: string, source: 'dialog'): Promise<void>
  reselectRetryAttachments(id: string): Promise<void>
  retryOrder(id: string): { onConfirm(): void } | undefined
  resend(id: string): void
  chooseProjectFolder(projectId: string, from: string): Promise<{ conversationId?: string } | undefined>
  getState(): {
    readonly homeText: string
    readonly folderId: string | null
    readonly folders: readonly { id: string; name: string }[]
    readonly homeMissing: readonly { kind: string; name: string }[]
    readonly choices: Readonly<Record<string, unknown>>
    readonly providerId: string
    readonly conversations: Readonly<Record<string, { readonly text: string; readonly status: string; readonly outgoing?: unknown } | undefined>>
  }
}

const colleague: UiAccountLease = { siteId: 'xm', userId: 271, sessionRevision: 7 }
const home = 'xm:314'

afterEach(cleanUpServices)

async function openScreen(chat: ChatDomainService & Partial<Pick<ChatBridgeService, 'reselectProjectFolder'>>): Promise<Screen> {
  // The window's code has its own type check, which knows about JSX. Here only its behaviour matters.
  const file = path.join(__dirname, '../../xingmang/panels/host/chat/chat-session.ts')
  const { createChatSession }: { createChatSession(options: object): Screen } = await import(/* @vite-ignore */ pathToFileURL(file).href)
  let next = 0
  const screen = createChatSession({ chat, createId: () => `request-${next += 1}`, now: () => new Date(), notify: () => undefined })
  screen.connect()
  return screen
}

async function ready(screen: Screen): Promise<void> {
  await vi.waitFor(() => {
    const { choices, providerId } = screen.getState()
    expect(choices[providerId]).toBeDefined()
  }, { timeout: 5000, interval: 10 })
  // One more round for whatever else is read when somebody signs in.
  await new Promise((resolve) => { setTimeout(resolve, 100) })
}

async function selectTable(): ReturnType<ChatDomainService['selectAttachments']> {
  const limits = { maxCount: 1, maxSingleFileBytes: 10, maxTotalBytes: 10, allowedKinds: ['text'] as const }
  return { ok: true, data: { canceled: false, limits, added: [{ attachmentId: 'a1', name: '表.csv', kind: 'text', sizeBytes: 1 }] } }
}

describe('words that were typed and not sent', () => {
  it('reopens a home draft in the last selected listed folder even after an immediate close and identical names', async () => {
    let chosen = ''
    const f = fixture({}, { chooseFolder: async () => chosen, rememberFolders: true })
    const locations = ['one', 'two'].map(part => path.join(f.root, part, '周报'))
    for (chosen of locations) {
      await fs.mkdir(chosen, { recursive: true })
      const folder = take(await f.chat.selectProjectFolder()).folder!
      take(await f.chat.createConversation({ projectFolderId: folder.folderId, providerId: 'codex', permissionMode: 'ask' }))
    }
    async function start(service: typeof f.chat) {
      const projects = createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat: service })
      const screen = await openScreen({
        ...service,
        listDrafts: () => service.listDrafts(projects.resolveDraftFolder),
        saveDraft(input) {
          uiBridgeValidators['xingmang-ui:chat.saveDraft']([input])
          return service.saveDraft(input)
        },
      })
      screen.signIn(home)
      await ready(screen)
      return screen
    }
    const first = await start(f.chat)
    chosen = locations[0]
    await first.browseFolder()
    first.setHomeText('  整理这周的报告\n')
    const original = first.getState().folderId
    chosen = locations[1]
    await first.browseFolder()
    const last = first.getState().folderId
    await f.chat.quiesce()
    const next = f.build()
    const reopened = await start(next)
    const { folderId, folders, homeMissing, homeText } = reopened.getState()
    expect(homeText).toBe('  整理这周的报告\n')
    expect(homeMissing).toEqual([])
    expect(folderId).toBeTruthy()
    expect([original, last]).not.toContain(folderId)
    expect(folders).toEqual([{ id: folderId, name: '周报' }])
    expect(take(await next.hosted.inspectFolder(folderId)).projectPath).toBe(locations[1])
    const disk = await fs.readFile(path.join(f.root, 'native-chat/v1/xm/user-314/drafts/home.json'), 'utf8')
    expect(disk).not.toContain('xm-chat-flow')
    expect(disk).not.toContain(String(last))
    expect(f.beginTurn).not.toHaveBeenCalled()
    reopened.selectFolder(null)
    await next.quiesce()
    expect((await start(f.build())).getState()).toMatchObject({ homeText, folderId: null, homeMissing: [] })
  })

  it('has one copy on disk after changing folders even if killed before the old draft can be rewritten', async () => {
    const { chat, create, build, read } = fixture()
    const from = await create()
    const to = await create()
    const target = await read(to)
    let hold = false
    let writing: ReturnType<ChatDomainService['saveDraft']> | undefined
    let release!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    const screen = await openScreen({
      ...chat,
      sendMessage: async () => ({ ok: false, error: failure('PROJECT_FOLDER_NOT_FOUND') }),
      reselectProjectFolder: async () => ({ ok: true, data: { canceled: false, folder: target.projectFolder } }),
      createConversation: async () => ({ ok: true, data: target }),
      async saveDraft(input) {
        if (hold && input.conversationId === from && !input.text) await paused
        writing = chat.saveDraft(input)
        return writing
      },
    })
    screen.signIn(home)
    screen.open(from)
    await ready(screen)
    await vi.waitFor(() => expect(screen.getState().conversations[from]?.status).toBe('ready'))
    screen.setText(from, '这句话只留一份')
    screen.send(from)
    await vi.waitFor(() => expect(screen.getState().conversations[from]?.outgoing).toMatchObject({ status: { code: 'PROJECT_FOLDER_NOT_FOUND' } }))
    expect(await writing).toMatchObject({ ok: true, data: { kept: true } })
    expect(take(await build().listDrafts()).drafts).toEqual([{ conversationId: from, text: '这句话只留一份' }])
    hold = true
    try {
      expect(await screen.chooseProjectFolder('project', from)).toEqual({ conversationId: to })
      expect(take(await build().listDrafts()).drafts).toEqual([{ conversationId: to, text: '这句话只留一份' }])
    } finally {
      release()
    }
  })

  it.each(['undo', 'append'])('persists the last visible draft and its file once during a folder handoff (%s)', async edit => {
    const { chat, create, build, read } = fixture()
    const from = await create()
    const to = await create()
    const target = await read(to)
    const original = '原文'.repeat(1800) + '请保留这段'
    const revised = edit === 'undo' ? original : original + '补'
    const copies: number[] = []
    let writing: ReturnType<ChatDomainService['saveDraft']> | undefined
    const screen = await openScreen({
      ...chat,
      sendMessage: async () => ({ ok: false, error: failure('PROJECT_FOLDER_NOT_FOUND') }),
      reselectProjectFolder: async () => ({ ok: true, data: { canceled: false, folder: target.projectFolder } }),
      async createConversation() {
        if (edit === 'undo') screen.setText(from, original + '丙')
        return { ok: true, data: target }
      },
      selectAttachments: selectTable,
      async saveDraft(input) {
        if (input.conversationId === to && input.folderMove && 'from' in input.folderMove) screen.setText(from, revised)
        // 每一笔交接写完都单独重读，不能靠正常退出时再冲刷一次把重复的消掉。
        const checkCopies = !!input.folderMove || copies.length > 0
        writing = chat.saveDraft(input).then(async result => {
          if (checkCopies) {
            const drafts = take(await build().listDrafts()).drafts
            copies.push(drafts.flatMap(draft => draft.extras ?? []).filter(extra => extra.name === '表.csv').length)
          }
          return result
        })
        return writing
      },
    })
    screen.signIn(home)
    screen.open(from)
    await ready(screen)
    await vi.waitFor(() => expect(screen.getState().conversations[from]?.status).toBe('ready'))
    screen.setText(from, '请按月份汇总')
    screen.send(from)
    await vi.waitFor(() => expect(screen.getState().conversations[from]?.outgoing).toMatchObject({ status: { code: 'PROJECT_FOLDER_NOT_FOUND' } }))
    screen.setText(from, original)
    await screen.addAttachments(from, 'dialog')
    expect(await writing).toMatchObject({ ok: true, data: { kept: true } })
    expect(take(await build().listDrafts()).drafts[0].text.endsWith(original)).toBe(true)
    expect(await screen.chooseProjectFolder('project', from)).toEqual({ conversationId: to })
    const drafts = take(await build().listDrafts()).drafts
    expect(drafts).toHaveLength(2)
    expect(drafts.find(draft => draft.conversationId === from)).toEqual({ conversationId: from, text: revised, extras: [{ kind: 'attachment', name: '表.csv' }] })
    expect(drafts.find(draft => draft.conversationId === to)).toEqual({ conversationId: to, text: '请按月份汇总' })
    await writing
    expect(copies.length).toBeGreaterThanOrEqual(2)
    expect(new Set(copies)).toEqual(new Set([1]))
  })

  it.each([[false, false], [false, true], [true, false], [true, true]])('moves a blocked retry once without taking the next draft (restart=%s, file=%s)', async (restart, file) => {
    const { chat, create, build, read } = fixture()
    const from = await create()
    const to = await create()
    const target = await read(to)
    const sendMessage = vi.fn<ChatDomainService['sendMessage']>()
      .mockResolvedValueOnce({ ok: false, error: failure('CONVERSATION_IN_USE') })
      .mockResolvedValue({ ok: false, error: failure('PROJECT_FOLDER_NOT_FOUND') })
    async function start(service: ChatDomainService) {
      const screen = await openScreen({
        ...service, sendMessage, selectAttachments: selectTable,
        reselectProjectFolder: async () => ({ ok: true, data: { canceled: false, folder: target.projectFolder } }),
        createConversation: async () => ({ ok: true, data: target }),
        async saveDraft(input) {
          uiBridgeValidators['xingmang-ui:chat.saveDraft']([input])
          return service.saveDraft(input)
        },
      })
      screen.signIn(home)
      screen.open(from)
      await ready(screen)
      await vi.waitFor(() => expect(screen.getState().conversations[from]?.status).toBe('ready'))
      return screen
    }
    let service = chat
    let screen = await start(service)
    if (file) await screen.addAttachments(from, 'dialog')
    screen.setText(from, '第一句')
    screen.send(from)
    await vi.waitFor(() => expect(screen.getState().conversations[from]?.outgoing).toMatchObject({ status: { code: 'CONVERSATION_IN_USE' } }))
    screen.setText(from, '留在这里')
    if (restart) {
      await service.dispose()
      screen.signIn(null)
      service = build()
      screen = await start(service)
      await vi.waitFor(() => expect(screen.getState().conversations[from]?.outgoing).toMatchObject({ text: '第一句' }))
      if (file) await screen.reselectRetryAttachments(from)
    }
    screen.resend(from)
    await vi.waitFor(() => expect(screen.getState().conversations[from]?.outgoing).toMatchObject({ status: { code: 'PROJECT_FOLDER_NOT_FOUND' } }))
    expect(await screen.chooseProjectFolder('project', from)).toEqual({ conversationId: to })
    expect(screen.getState().conversations[from]).toMatchObject({ text: '留在这里', outgoing: undefined })
    expect(screen.getState().conversations[to]?.text).toBe('第一句')
    expect(sendMessage.mock.calls.map(([input]) => input.text)).toEqual(['第一句', '第一句'])
    const drafts = take(await build().listDrafts()).drafts
    expect(drafts).toHaveLength(2)
    expect(drafts.find(draft => draft.conversationId === from)).toEqual({ conversationId: from, text: '留在这里' })
    expect(drafts.find(draft => draft.conversationId === to)).toEqual({
      conversationId: to, text: '第一句', ...(file && { extras: [{ kind: 'attachment', name: '表.csv' }] }),
    })
  })

  it('recovers both parts of an oversized home merge without shortening it before a restart', async () => {
    const { chat, build } = fixture()
    const saved = '原'.repeat(199_998)
    const owner = { siteId: account.siteId, userId: account.userId }
    expect(await chat.saveDraft({ owner, conversationId: null, text: saved })).toMatchObject({ ok: true, data: { kept: true } })
    const screen = await openScreen(chat)
    screen.setHomeText('新字')
    screen.signIn(home, true)
    await ready(screen)
    const merged = saved + '\n新字'
    expect(screen.getState().homeText === merged).toBe(true)
    await chat.dispose()

    const restarted = build()
    const stored = take(await restarted.listDrafts()).drafts
    expect(stored).toHaveLength(1)
    expect(stored[0].text === saved).toBe(true)
    expect(stored[0].homeOverflow).toBe('新字')
    const reopened = await openScreen(restarted)
    reopened.signIn(home)
    await ready(reopened)
    expect(reopened.getState().homeText).toHaveLength(200_001)
    expect(reopened.getState().homeText === merged).toBe(true)
    reopened.setHomeText(merged.slice(1))
    await restarted.dispose()

    const third = build()
    expect(take(await third.listDrafts()).drafts[0].homeOverflow).toBeUndefined()
    const shortened = await openScreen(third)
    shortened.signIn(home)
    await ready(shortened)
    expect(shortened.getState().homeText === merged.slice(1)).toBe(true)
    shortened.setHomeText('')
    await third.dispose()
    const last = build()
    expect(take(await last.listDrafts()).drafts).toEqual([])
    const cleared = await openScreen(last)
    cleared.signIn(home)
    await ready(cleared)
    expect(cleared.getState().homeText).toBe('')
  })

  it.each(['png', 'txt'])('requires individual picks when the attachment service shortens both %s names identically', async extension => {
    const [first, second] = ['甲', '乙'].map(label => path.resolve('a'.repeat(120) + label + '.' + extension))
    const picks = [[first, second], [second, first], [first], [second]]
    const files = extension === 'txt' ? [Buffer.from('第一份'), Buffer.from('第二份')] : [
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
    ]
    const read = (file: string) => files[file === first ? 0 : 1]
    const { chat, create, build, operations } = fixture({ defaultScript: { completionText: '收到' } }, {
      attachments: {
        codec: { decode: () => null },
        pickFiles: async () => picks.shift() ?? [],
        inspectFile: async (file, length) => ({ size: read(file).length, head: read(file).subarray(0, length) }),
        readLocalFile: async file => read(file),
        readClipboardImage: async () => null, readClipboardFiles: async () => [],
      },
    })
    const id = await create()
    const before = await openScreen({ ...chat, sendMessage: async () => ({ ok: false, error: failure('CONVERSATION_IN_USE') }) })
    before.signIn(home)
    before.open(id)
    await ready(before)
    await vi.waitFor(() => expect(before.getState().conversations[id]?.status).toBe('ready'))
    await before.addAttachments(id, 'dialog')
    before.setText(id, '按顺序对比')
    before.send(id)
    await vi.waitFor(() => expect(before.getState().conversations[id]?.outgoing).toMatchObject({ status: { code: 'CONVERSATION_IN_USE' } }))
    before.setText(id, '下一句')
    await chat.dispose()
    before.signIn(null)

    const restarted = build()
    const selections: ChatSelectAttachmentsResult[] = []
    const sendMessage = vi.fn(restarted.sendMessage)
    const screen = await openScreen({
      ...restarted, sendMessage,
      async selectAttachments(input) {
        const result = await restarted.selectAttachments(input)
        selections.push(take(result))
        return result
      },
    })
    screen.signIn(home)
    screen.open(id)
    await ready(screen)
    await vi.waitFor(() => expect(screen.getState().conversations[id]).toMatchObject({ status: 'ready', text: '下一句', outgoing: { text: '按顺序对比' } }))
    await screen.reselectRetryAttachments(id)
    const reversed = selections[0].added
    expect(reversed).toHaveLength(2)
    expect(reversed[0].name).toBe(reversed[1].name)
    expect(reversed[0].name).toHaveLength(120)
    expect(reversed[0].sizeBytes).toBe(reversed[1].sizeBytes)
    screen.retryOrder(id)!.onConfirm()
    screen.resend(id)
    expect(sendMessage).not.toHaveBeenCalled()

    await screen.reselectRetryAttachments(id)
    await screen.reselectRetryAttachments(id)
    expect(selections.map(result => result.added.length)).toEqual([2, 1, 1])
    const chosen = [selections[1].added[0], selections[2].added[0]]
    screen.resend(id)
    screen.retryOrder(id)!.onConfirm()
    expect(sendMessage).not.toHaveBeenCalled()
    screen.resend(id)
    screen.resend(id)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(await sendMessage.mock.results[0].value).toMatchObject({ ok: true, data: { accepted: true } })
    expect(operations.flatMap(op => op.getCalls().sendMessage)).toMatchObject([{ attachments: chosen }])
    expect(screen.getState().conversations[id]?.text).toBe('下一句')
  })

  it.each(['CONVERSATION_IN_USE', 'SEND_UNCONFIRMED'] as const)('recovers the full sentence after %s with a full draft folder', async code => {
    const { chat, create, build, store } = fixture()
    const owner = { siteId: account.siteId, userId: account.userId }
    const id = await create()
    const text = '再做一张表'
    const drafts = [{ conversationId: id, text }]
    for (let i = 0; i < 13; i++) drafts.push({ conversationId: 'other-' + i, text: '字'.repeat(200_000) })
    const last = { conversationId: 'last', text: '' }
    drafts.push(last)
    await store.update(account, index => {
      for (const { conversationId } of drafts.slice(1)) index.conversations.push({ ...index.conversations[0], conversationId })
    })
    const bytes = drafts.reduce((sum, draft) => sum + Buffer.byteLength(JSON.stringify({ version: 1, draft })) + 1, 0)
    const left = 8 * 1024 * 1024 - bytes - (code === 'CONVERSATION_IN_USE' ? 18 : 0)
    last.text = '字'.repeat(Math.floor(left / 3)) + 'x'.repeat(left % 3)
    for (const result of await Promise.all(drafts.map(draft => chat.saveDraft({ ...draft, owner })))) {
      expect(take(result)).toEqual({ kept: true })
    }
    const sendMessage = vi.fn<ChatDomainService['sendMessage']>(async () => ({ ok: false, error: failure(code) }))
    const screen = await openScreen({ ...chat, sendMessage })
    screen.signIn(home)
    screen.open(id)
    await vi.waitFor(() => expect(screen.getState().conversations[id]).toMatchObject({ status: 'ready', text }), { timeout: 5000 })
    screen.send(id)
    await vi.waitFor(() => expect(screen.getState().conversations[id]?.outgoing).toMatchObject({ text, status: { code } }))
    await chat.dispose()
    screen.signIn(null)
    const restarted = build()
    const again = await openScreen({ ...restarted, sendMessage })
    again.signIn(home)
    again.open(id)
    const recovered = code === 'CONVERSATION_IN_USE'
      ? { text, outgoing: undefined }
      : { text: '', outgoing: { text, status: { code: 'SEND_UNCONFIRMED' } } }
    await vi.waitFor(() => {
      const view = again.getState().conversations[id]
      expect(view?.status).toBe('ready')
      expect(view?.text || view?.outgoing).toBeTruthy()
    }, { timeout: 5000 })
    expect(again.getState().conversations[id]).toMatchObject(recovered)
    expect(take(await restarted.listDrafts()).drafts).toHaveLength(15)
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('are there again after signing out and after a restart, for the same person only, and gone once sent', async () => {
    const { chat, build, switchTo, idle } = fixture()
    const signedOut = async (screen: Screen) => {
      await chat.quiesce()
      screen.signIn(null)
      expect(screen.getState().homeText).toBe('')
    }
    let screen = await openScreen(chat)
    screen.signIn(home)
    await ready(screen)
    screen.setHomeText('帮我整理')
    screen.setHomeText('帮我整理这个月的订单')
    await signedOut(screen)

    // Somebody else on the same computer.
    await switchTo(colleague)
    screen.signIn('xm:271')
    await ready(screen)
    expect(screen.getState().homeText).toBe('')
    screen.setHomeText('同事写的一句')
    await signedOut(screen)

    await switchTo({ ...account, sessionRevision: 8 })
    screen.signIn(home)
    await ready(screen)
    expect(screen.getState().homeText).toBe('帮我整理这个月的订单')

    // Closed and opened again.
    screen.setHomeText('帮我整理这个月的订单，按金额排序')
    await chat.dispose()
    const restarted = build()
    screen = await openScreen(restarted)
    screen.signIn(home)
    await ready(screen)
    expect(screen.getState().homeText).toBe('帮我整理这个月的订单，按金额排序')

    const id = await screen.sendFromHome()
    expect(id).toBeDefined()
    expect(screen.getState().homeText).toBe('')
    await idle()
    await vi.waitFor(() => expect(restarted.getActiveTurnCount()).toBe(0), { timeout: 5000, interval: 10 })
    screen.setText(id!, '还要一份汇总')
    await restarted.dispose()

    const third = build()
    screen = await openScreen(third)
    screen.signIn(home)
    await ready(screen)
    expect(screen.getState().homeText).toBe('')
    screen.open(id!)
    await vi.waitFor(() => expect(screen.getState().conversations[id!]?.status).toBe('ready'), { timeout: 5000, interval: 10 })
    expect(screen.getState().conversations[id!]).toMatchObject({ text: '还要一份汇总', outgoing: undefined })
  })

  it('never land under the next person, however late they arrive', async () => {
    const { chat, switchTo } = fixture()
    const screen = await openScreen(chat)
    screen.signIn(home)
    await ready(screen)
    screen.setHomeText('只给自己看的一句')
    await switchTo(colleague)
    // The window has not heard of the switch yet and one more key arrives.
    screen.setHomeText('只给自己看的一句，还在写')
    await ready(screen)
    screen.signIn('xm:271')
    await ready(screen)
    expect(screen.getState().homeText).toBe('')
    await switchTo(account)
    screen.signIn(home)
    await ready(screen)
    expect(screen.getState().homeText).toBe('只给自己看的一句')
  })
})
