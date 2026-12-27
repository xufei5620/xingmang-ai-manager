import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk, type AccountSessionSnapshot, type ChatDraft, type ChatDraftsSnapshot, type ChatErrorCode, type ChatSaveDraftInput, type ChatSendMessageInput, type UiResult, type UiSiteId } from '../../core/index'
import { createChatSession } from './chat/chat-session'
import type { UiDomainApis } from './bridge'
import { createFakeBridge, createFakeCatalog, createFakeConversation, createFakeProvider, createFakeSession, settle } from './fake-bridge'
import { createInitialHostState, mountHostSession, type HostUiState } from './host-state'
import { createTeamworkStarter } from './pages/teamwork/start-teamwork'

type DraftsResult = UiResult<ChatDraftsSnapshot, ChatErrorCode>

function sessionOf(siteId: UiSiteId, userId: number | null, revision: number, change: Partial<AccountSessionSnapshot> = {}): AccountSessionSnapshot {
  const session = createFakeSession({ userId, revision, ...change })
  return {
    ...session,
    lease: session.lease && { ...session.lease, siteId },
    capabilities: { ...session.capabilities, accountKind: siteId === 'api' ? 'legacy' : 'xingmang' },
  }
}

function restoringOf(userId: number | null, retrying = false): Partial<AccountSessionSnapshot> {
  return { restoring: { userId, retrying, customerMessage: retrying ? '暂时连不上账号服务，登录仍保留，正在重试恢复。' : '正在恢复上次登录，请稍候。' } }
}

interface OpenOptions {
  readonly siteId?: UiSiteId
  readonly restoring?: Partial<AccountSessionSnapshot>
  readonly drafts?: ReadonlyArray<ChatDraft>
  readonly listDrafts?: () => Promise<DraftsResult>
  readonly createConversation?: () => Promise<void>
}

/** 真的登录状态和真的对话那一块接在一起，主程序是假的。一开始是“正在恢复登录”。 */
async function open({ siteId = 'xm', restoring = restoringOf(7), drafts = [], listDrafts, createConversation }: OpenOptions = {}) {
  let person: { siteId: UiSiteId; userId: number } | null = null
  let revision = 1
  /** 按人存着的草稿，跟主程序一样只收正登着的那个人的。 */
  const kept: ChatSaveDraftInput[] = []
  const created: unknown[] = []
  const sent: ChatSendMessageInput[] = []
  const notes: string[] = []
  const phases: string[] = []
  const fake = createFakeBridge({
    account: { getSession: async () => uiOk(sessionOf(siteId, null, revision, restoring)) },
    chat: {
      listProviders: async () => person ? uiOk(createFakeCatalog([createFakeProvider('codex')])) : uiErr('UNAUTHENTICATED', '请先登录'),
      getDefaults: async ({ providerId }) => uiOk({ providerId, modelId: `${providerId}-large`, reasoningEffort: 'high', permissionMode: 'ask', interactionMode: 'default', fastMode: null, missingNotices: [], updatedAt: '' } as never),
      listConversations: async () => uiOk({ items: [], nextCursor: null, hasMore: false }),
      listDrafts: listDrafts ?? (async () => person ? uiOk({ owner: person, maxTextLength: 200, drafts: person.userId === 7 ? drafts : [] }) : uiErr('UNAUTHENTICATED', '请先登录')),
      async saveDraft(input) {
        kept.push(input)
        return uiOk({ kept: true })
      },
      selectAttachments: async () => uiOk({ added: [{ attachmentId: 'file-1', kind: 'text', name: '订单.csv', sizeBytes: 10 }], rejected: [] } as never),
      selectProjectFolder: async () => uiOk({ canceled: false, folder: { folderId: 'folder-1', displayName: '网店', isDefaultWorkspace: false } }),
      async createConversation(input) {
        created.push(input)
        await createConversation?.()
        return uiOk(createFakeConversation(`talk-${created.length}`))
      },
      async sendMessage(input) {
        sent.push(input)
        return uiOk({ accepted: true, conversationId: input.conversationId, turnId: 'turn-1', userMessageId: 'turn-1:user' })
      },
    },
  })
  let nextId = 0
  const chat = createChatSession({ chat: fake.bridge.chat, createId: () => `id-${nextId += 1}`, now: () => new Date('2026-12-28T00:00:00.000Z'), notify: (text) => notes.push(text) })
  let state: HostUiState = createInitialHostState()
  mountHostSession(fake.bridge, {
    chat,
    scheduleReadyFrame: () => () => undefined,
    updateState(updater) {
      state = updater(state)
      if (phases.at(-1) !== state.phase) phases.push(state.phase)
    },
  })
  await settle()

  /** 登录变了，主程序先说一声“换登录了”，紧接着说清现在是什么样。 */
  function report(next: AccountSessionSnapshot) {
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: next.sessionRevision, lease: next.lease })
    fake.emit.account({ type: 'session-changed', sessionRevision: next.sessionRevision, session: next })
  }

  return {
    chat, kept, created, sent, notes, phases, fake,
    home: () => chat.getState().homeText,
    phase: () => state.phase,
    async signIn(userId: number, at: UiSiteId = siteId) {
      person = { siteId: at, userId }
      report(sessionOf(at, userId, revision += 1))
      await settle()
    },
    async signOut() {
      person = null
      report(sessionOf(siteId, null, revision += 1))
      await settle()
    },
  }
}

const savedWords: ChatDraft = { conversationId: null, text: '上次没发的' }

describe('words written while the last sign-in is being restored', () => {
  it.each(['xm', 'api'] as const)('stay in the box and are kept for that person once the sign-in is back (%s)', async (siteId) => {
    const { chat, home, kept, signIn } = await open({ siteId })
    chat.setHomeText('刚打的')
    await signIn(7)
    expect(home()).toBe('刚打的')
    expect(kept).toEqual([{ owner: { siteId, userId: 7 }, conversationId: null, text: '刚打的' }])
  })

  it('come after the words left from last time, and both are kept', async () => {
    const { chat, home, kept, signIn } = await open({ drafts: [savedWords] })
    chat.setHomeText('刚打的')
    await signIn(7)
    expect(home()).toBe('上次没发的\n刚打的')
    expect(kept.map(({ text }) => text)).toEqual(['上次没发的\n刚打的'])
  })

  it('are not handed over before the words from last time are known', async () => {
    let answer!: () => void
    const listDrafts = () => new Promise<DraftsResult>((resolve) => { answer = () => resolve(uiOk({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [savedWords] })) })
    const { chat, home, kept, signIn } = await open({ listDrafts })
    chat.setHomeText('刚打的')
    await signIn(7)
    chat.setHomeText('刚打的，又写')
    await settle()
    expect(home()).toBe('刚打的，又写')
    expect(kept).toEqual([])
    answer()
    await settle()
    expect(kept.map(({ text }) => text)).toEqual(['上次没发的\n刚打的，又写'])
  })

  it('stay with the files and skills chosen for them, and say which folder has to be chosen again', async () => {
    const { chat, signIn } = await open()
    chat.returnToHome('刚打的', null, ['周报整理'])
    await chat.addAttachments(null, 'dialog')
    await chat.browseFolder()
    await signIn(7)
    expect(chat.getState()).toMatchObject({ homeText: '刚打的', homeAttachments: [{ name: '订单.csv' }], homeSkills: [{ id: '周报整理' }], folderId: null, homeMissing: [{ kind: 'folder', name: '网店' }] })
  })

  it('are cleared when it was never said who was coming back', async () => {
    const { chat, home, kept, signIn } = await open({ restoring: restoringOf(null) })
    chat.setHomeText('刚打的')
    await signIn(7)
    expect(home()).toBe('')
    expect(kept).toEqual([])
  })

  // 两个站各编各的号，同一个号码是两个人。
  it.each([
    { from: 'xm', to: 'api', userId: 7, who: 'the same number at the other site' },
    { from: 'api', to: 'xm', userId: 7, who: 'the same number at the other site' },
    { from: 'xm', to: 'xm', userId: 8, who: 'somebody else picked in the account menu' },
  ] as const)('never show up for $who ($from to $to)', async ({ from, to, userId }) => {
    const { chat, home, kept, signIn } = await open({ siteId: from, restoring: restoringOf(7, true) })
    chat.setHomeText('刚打的')
    await signIn(userId, to)
    expect(home()).toBe('')
    expect(kept).toEqual([])
  })

  it.each([7, 8])('are gone once the login page was reached, whoever signs in there (%i)', async (userId) => {
    const { chat, home, kept, phase, signIn, signOut } = await open()
    chat.setHomeText('刚打的')
    await signOut()
    expect(phase()).toBe('signed-out')
    expect(home()).toBe('')
    await signIn(userId)
    expect(home()).toBe('')
    expect(kept).toEqual([])
  })

  it('are cleared when somebody else is said to be coming back instead', async () => {
    const { chat, home, fake } = await open()
    chat.setHomeText('刚打的')
    fake.emit.account({ type: 'session-changed', sessionRevision: 2, session: sessionOf('xm', null, 2, restoringOf(8, true)) })
    expect(home()).toBe('')
  })

  it('cannot be sent yet, and go out exactly once afterwards', async () => {
    const { chat, created, home, sent, signIn } = await open()
    chat.setHomeText('刚打的')
    expect(await chat.sendFromHome()).toBeUndefined()
    expect(home()).toBe('刚打的')
    await signIn(7)
    expect([created, sent]).toEqual([[], []])
    expect(await chat.sendFromHome()).toBe('talk-1')
    await settle()
    expect(sent.map(({ text }) => text)).toEqual(['刚打的'])
    expect(home()).toBe('')
  })

  // 新对话、多 AI 分工、工具还没装好时先由主程序收着：三条路发走以后都要把那一句从首页拿掉。
  it.each(['a conversation', 'a teamwork', 'the queue'] as const)('are not left behind to be sent again when the words from last time arrive while they go out to %s', async (way) => {
    const extras = [{ kind: 'skill', name: '周报整理' }] as const
    let answer!: () => void
    let finish!: () => void
    const accepted = new Promise<void>((resolve) => { finish = resolve })
    const { chat, home, kept, signIn } = await open({
      listDrafts: () => new Promise((resolve) => { answer = () => resolve(uiOk({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [{ ...savedWords, extras }] })) }),
      createConversation: () => accepted,
    })
    chat.setHomeText('刚打的')
    await signIn(7)
    const create = vi.fn(async () => { await accepted; return uiOk({}) })
    const sending = way === 'a conversation' ? chat.sendFromHome()
      : way === 'a teamwork' ? createTeamworkStarter({ chat, notify: () => undefined })({ create } as unknown as UiDomainApis['teamwork'], 'xm:7')
        : accepted.then(() => chat.clearHome('刚打的'))
    await settle()
    answer()
    await settle()
    expect(home()).toBe('上次没发的\n刚打的')
    finish()
    await sending
    await settle()
    expect(home()).toBe('上次没发的')
    expect(chat.getState().homeMissing).toEqual(extras)
    expect(kept.filter(({ conversationId }) => conversationId === null).at(-1)).toMatchObject({ text: '上次没发的', extras })
  })

  describe('with a clock', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('stay on screen, and are not handed over, while the words from last time cannot be read', async () => {
      let readable = false
      const owner = { siteId: 'xm', userId: 7 } as const
      const { chat, home, kept, notes, signIn } = await open({
        listDrafts: async () => uiOk({ owner, maxTextLength: 200, drafts: readable ? [savedWords] : [], unread: readable ? [] : [null] }),
      })
      chat.setHomeText('刚打的')
      await signIn(7)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(home()).toBe('刚打的')
      expect(kept).toEqual([])
      expect(notes).toEqual(['有一段上次没发出去的文字暂时读不出来，读到以前，在那里新写的内容退出账号或关闭星芒后不会保留'])
      readable = true
      await vi.advanceTimersByTimeAsync(10_000)
      expect(home()).toBe('上次没发的\n刚打的')
      expect(kept.map(({ text }) => text)).toEqual(['上次没发的\n刚打的'])
    })
  })
})
