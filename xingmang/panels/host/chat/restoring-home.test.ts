import { describe, expect, it, vi } from 'vitest'
import { uiOk, type AccountSessionSnapshot, type ChatDraft, type ChatSaveDraftInput } from '../../../core/index'
import { createFakeBridge, createFakeCatalog, createFakeSession, settle } from '../fake-bridge'
import { mountHostSession } from '../host-state'
import { createChatSession } from './chat-session'

const owner = { siteId: 'xm', userId: 7 } as const
const picture = { attachmentId: 'picture-1', name: '截图.png', kind: 'image', sizeBytes: 42 } as const
const extras = [{ kind: 'attachment', name: picture.name }, { kind: 'skill', name: '整理' }] as const

function offline(userId: number | null = 7) {
  return createFakeSession({ userId: null, restoring: { userId, retrying: true, customerMessage: '正在重试' } })
}

function readingLogin(siteId: 'xm' | 'api' = 'xm'): AccountSessionSnapshot {
  const session = createFakeSession({ userId: null, restoring: { userId: null, retrying: false, customerMessage: '正在恢复上次登录' } })
  return { ...session, capabilities: { ...session.capabilities, accountKind: siteId === 'api' ? 'legacy' : 'xingmang' } }
}

async function start(initial = offline(), maxTextLength = 200, supportsHomeOverflow = false) {
  const draftOwner = initial.capabilities.accountKind === 'legacy' ? { ...owner, siteId: 'api' as const } : owner
  const reads: Array<(drafts: readonly ChatDraft[]) => void> = []
  const listDrafts = vi.fn(() => new Promise<readonly ChatDraft[]>(resolve => { reads.push(resolve) }))
  const saveDraft = vi.fn(async (_input: ChatSaveDraftInput) => uiOk({ kept: true }))
  const fake = createFakeBridge({
    account: { getSession: async () => uiOk(initial) },
    chat: {
      selectAttachments: async () => uiOk({ canceled: false, added: [picture], limits: createFakeCatalog([]).attachmentLimits }),
      listDrafts: async () => uiOk({ owner: draftOwner, maxTextLength, supportsHomeOverflow, drafts: await listDrafts() }),
      saveDraft,
    },
  })
  const notify = vi.fn()
  const chat = createChatSession({ chat: fake.bridge.chat, createId: () => 'id', now: () => new Date(), notify })
  const host = mountHostSession(fake.bridge, { chat, updateState: () => undefined, scheduleReadyFrame: () => () => undefined })
  await settle()
  chat.returnToHome('离线写的', null, ['整理'])
  await chat.addAttachments(null, 'paste')
  expect(chat.hasUnsentWords()).toBe(true)
  expect(listDrafts).not.toHaveBeenCalled()
  expect(saveDraft).not.toHaveBeenCalled()
  const change = (session: AccountSessionSnapshot) =>
    fake.emit.account({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
  const resetScope = (lease: AccountSessionSnapshot['lease'] = null) =>
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: lease?.sessionRevision ?? 2, lease })
  return { chat, host, change, resetScope, listDrafts, saveDraft, notify, answer: (drafts: readonly ChatDraft[]) => reads.shift()!(drafts) }
}

describe('home while restoring the saved login', () => {
  it('keeps offline words separately at the limit, including later edits, and collapses them once they fit', async () => {
    const { chat, host, change, saveDraft, notify, answer } = await start(offline(), 8, true)
    const text = '上次写的六字'
    chat.setHomeText('新字')
    change(createFakeSession())
    answer([{ conversationId: null, text }])
    await settle()
    const home = { owner, conversationId: null, text, extras }
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith({ ...home, homeOverflow: '新字' })
    expect(chat.hasUnsentWords()).toBe(false)
    chat.setHomeText(text + '\n新字\n后来补的')
    change(createFakeSession({ revision: 2 }))
    await settle()
    expect(saveDraft).toHaveBeenCalledTimes(2)
    expect(saveDraft).toHaveBeenLastCalledWith({ ...home, homeOverflow: '新字\n后来补的' })
    expect(notify).not.toHaveBeenCalled()
    chat.setHomeText(text.slice(1) + '\n新字')
    await settle()
    expect(saveDraft).toHaveBeenLastCalledWith({ ...home, text: text.slice(1) + '\n新字' })
    host.dispose()
  })

  it('reopens a split draft once, keeps the last saved parts on overflow and allows explicit clearing', async () => {
    const { chat, host, change, saveDraft, notify, answer } = await start(offline(), 8, true)
    const text = '原'.repeat(8)
    const homeOverflow = '新'.repeat(8)
    chat.setHomeText('')
    change(createFakeSession())
    const saved = { conversationId: null, text, homeOverflow, extras }
    answer([saved])
    await settle()
    const merged = text + '\n' + homeOverflow
    expect(chat.getState().homeText).toBe(merged)
    expect(saveDraft).not.toHaveBeenCalled()
    chat.setHomeText(merged + '字')
    await settle()
    expect(chat.hasUnsentWords()).toBe(true)
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('太长'))
    expect(saveDraft).not.toHaveBeenCalled()
    chat.setHomeText(merged.slice(0, -1))
    await settle()
    expect(saveDraft).toHaveBeenLastCalledWith({ owner, ...saved, homeOverflow: homeOverflow.slice(0, -1) })
    expect(chat.hasUnsentWords()).toBe(false)
    chat.setHomeText('')
    await settle()
    expect(saveDraft).toHaveBeenLastCalledWith({ owner, conversationId: null, text: '', extras })
    host.dispose()
  })

  it('retries the complete split draft on renewal and preserves the original line endings', async () => {
    const { chat, host, change, saveDraft, notify, answer } = await start(offline(), 8, true)
    const text = '原'.repeat(6) + '\r\n'
    chat.setHomeText('新字')
    saveDraft.mockResolvedValueOnce(uiOk({ kept: false, problem: 'not-written' }))
    change(createFakeSession())
    answer([{ conversationId: null, text }])
    await settle()
    expect(chat.hasUnsentWords()).toBe(true)
    expect(notify).toHaveBeenCalledOnce()
    change(createFakeSession({ revision: 2 }))
    await settle()
    const input = { owner, conversationId: null, text, homeOverflow: '新字', extras }
    expect(saveDraft.mock.calls).toEqual([[input], [input]])
    expect(chat.hasUnsentWords()).toBe(false)
    chat.setHomeText('改了原来的字\n新字')
    await settle()
    expect(saveDraft).toHaveBeenLastCalledWith({ ...input, text: '改了原来的字' })
    host.dispose()
  })

  it('leaves the saved draft intact while the merged text is too long and saves as soon as it fits', async () => {
    const { chat, host, change, saveDraft, notify, answer } = await start(offline(), 200_000)
    const saved = '原'.repeat(199_998)
    chat.setHomeText('新字')
    change(createFakeSession())
    answer([{ conversationId: null, text: saved }])
    await settle()
    expect(chat.getState().homeText).toBe(saved + '\n新字')
    expect(chat.hasUnsentWords()).toBe(true)
    chat.setHomeText(saved + '\n新字又改')
    change(createFakeSession({ revision: 2 }))
    await settle()
    expect(saveDraft).not.toHaveBeenCalled()
    expect(notify.mock.calls.filter(([message]) => message.includes('太长'))).toHaveLength(1)

    const shortened = saved.slice(1) + '\n新字'
    chat.setHomeText(shortened)
    await settle()
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith({ owner, conversationId: null, text: shortened, extras })
    expect(chat.hasUnsentWords()).toBe(false)
    host.dispose()
  })

  it.each([
    ['文'.repeat(100_000) + '\n', '文'.repeat(100_000)],
    ['第一行\r\n第二行\r\n', '第一行\n第二行'],
    ['第一行\n第二行', '第一行\r第二行\n'],
  ])('keeps the original formatting when only line endings differ (case %#)', async (saved, typed) => {
    const { chat, host, change, saveDraft, answer } = await start(offline(), 200_000)
    chat.setHomeText(typed)
    change(createFakeSession())
    answer([{ conversationId: null, text: saved, extras }])
    await settle()
    expect(chat.getState().homeText.length).toBe(saved.length)
    expect(chat.getState().homeText).toBe(saved)
    expect(saveDraft).not.toHaveBeenCalled()
    expect(chat.hasUnsentWords()).toBe(false)
    host.dispose()
  })

  it('does not collapse a change in indentation or an internal blank line', async () => {
    const { chat, host, change, saveDraft, answer } = await start()
    chat.setHomeText('  甲\n\n乙')
    change(createFakeSession())
    answer([{ conversationId: null, text: '甲\n乙' }])
    await settle()
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith({ owner, conversationId: null, text: '甲\n乙\n  甲\n\n乙', extras })
    host.dispose()
  })

  it.each(['xm', 'api'] as const)('binds a direct startup success on %s even without an intermediate user id', async siteId => {
    const initial = readingLogin(siteId)
    const { chat, host, change, resetScope, listDrafts, saveDraft, answer } = await start(initial)
    const lease = { siteId, userId: 7, sessionRevision: initial.sessionRevision }
    const signedIn = createFakeSession({ lease, capabilities: initial.capabilities })
    resetScope(lease)
    change(signedIn)
    expect(chat.getState().homeText).toBe('离线写的')
    change(signedIn)
    answer(siteId === 'xm' ? [{ conversationId: null, text: '旧稿' }] : [])
    await settle()
    const text = siteId === 'xm' ? '旧稿\n离线写的' : '离线写的'
    expect(chat.getState()).toMatchObject({ homeText: text, homeAttachments: [picture], homeSkills: [{ id: '整理' }] })
    expect(listDrafts).toHaveBeenCalledOnce()
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith({ owner: { ...owner, siteId }, conversationId: null, text, extras })
    host.dispose()
  })

  it.each([
    ['a later sign-in', createFakeSession({ revision: 2, userId: 8 })],
    ['a different site', createFakeSession({ lease: { siteId: 'api', userId: 7, sessionRevision: 1 } })],
    ['a mismatched lease', createFakeSession({ userId: 8, lease: { ...owner, sessionRevision: 1 } })],
    ['a missing lease', createFakeSession({ lease: null })],
  ] as const)('never binds an unidentified startup draft to %s', async (_, session) => {
    const { chat, host, change, saveDraft } = await start(readingLogin())
    change(session)
    expect(chat.getState()).toMatchObject({ homeText: '', homeAttachments: [], homeSkills: [] })
    expect(saveDraft).not.toHaveBeenCalled()
    host.dispose()
  })

  it('does not treat a manual sign-in as a direct startup result', async () => {
    const { chat, host, saveDraft } = await start(readingLogin())
    host.applySession(createFakeSession())
    expect(chat.getState()).toMatchObject({ homeText: '', homeAttachments: [], homeSkills: [] })
    expect(saveDraft).not.toHaveBeenCalled()
    host.dispose()
  })

  it('clears unbound input before a different site reports its saved account', async () => {
    const { chat, host, change, saveDraft } = await start(readingLogin('api'))
    change(offline())
    expect(chat.getState()).toMatchObject({ homeText: '', homeAttachments: [], homeSkills: [] })
    change(createFakeSession())
    expect(saveDraft).not.toHaveBeenCalled()
    host.dispose()
  })

  it('never forgets the known owner when another recovery snapshot lacks a user id', async () => {
    const { chat, host, change, saveDraft } = await start()
    change(readingLogin())
    change(createFakeSession({ userId: 8 }))
    expect(chat.getState()).toMatchObject({ homeText: '', homeAttachments: [], homeSkills: [] })
    expect(saveDraft).not.toHaveBeenCalled()
    host.dispose()
  })

  it('keeps the live choices and merges the previous draft once, including edits made during the read', async () => {
    const { chat, host, change, listDrafts, saveDraft, answer } = await start()
    change(offline())
    change(createFakeSession({ revision: 2 }))
    expect(chat.getState().homeText).toBe('离线写的')
    chat.setHomeText('离线写的，又补了一句')
    expect(saveDraft).not.toHaveBeenCalled()
    answer([{ conversationId: null, text: '上次写的', extras: [...extras, { kind: 'attachment', name: '另一张.png' }] }])
    await settle()
    const text = '上次写的\n离线写的，又补了一句'
    expect(chat.getState()).toMatchObject({
      homeText: text, homeAttachments: [picture], homeSkills: [{ id: '整理' }],
      homeMissing: [{ kind: 'attachment', name: '另一张.png' }],
    })
    expect(saveDraft).toHaveBeenCalledTimes(1)
    expect(saveDraft).toHaveBeenCalledWith({ owner, conversationId: null, text, extras: [{ kind: 'attachment', name: '另一张.png' }, ...extras] })
    host.applySession(createFakeSession({ revision: 3 }))
    await settle()
    expect(listDrafts).toHaveBeenCalledOnce()
    expect(chat.getState().homeText).toBe(text)
    host.dispose()
  })

  it('does not duplicate an identical saved draft or mark a present choice as missing', async () => {
    const { chat, host, saveDraft, answer } = await start()
    host.applySession(createFakeSession())
    answer([{ conversationId: null, text: '离线写的', extras }])
    await settle()
    expect(chat.getState()).toMatchObject({ homeText: '离线写的', homeAttachments: [picture], homeSkills: [{ id: '整理' }], homeMissing: [] })
    expect(saveDraft).not.toHaveBeenCalled()
    host.dispose()
  })

  it('retains the offline draft through startup expiry and a manual sign-in by the same owner', async () => {
    const { chat, host, change, answer } = await start()
    change(createFakeSession({ userId: null, expiredNotice: {
      expiredUserId: null, identifierHint: null, reason: 'sessionExpired', customerMessage: '登录已过期',
    } }))
    host.applySession(createFakeSession())
    answer([])
    await settle()
    expect(chat.getState()).toMatchObject({ homeText: '离线写的', homeAttachments: [picture], homeSkills: [{ id: '整理' }] })
    host.dispose()
  })

  it('binds to the saved account when the local read finishes and ignores an intermediate scope reset', async () => {
    const { chat, host, change, resetScope, answer } = await start(offline(null))
    change(offline())
    change(offline(null))
    resetScope()
    change(createFakeSession({ revision: 2 }))
    answer([])
    await settle()
    expect(chat.getState().homeText).toBe('离线写的')
    host.dispose()
  })

  it('clears the offline draft on explicit logout or a switch to a different saved account', async () => {
    for (const next of [createFakeSession({ userId: null }), offline(8)]) {
      const { chat, host, change } = await start()
      change(next)
      expect(chat.getState()).toMatchObject({ homeText: '', homeAttachments: [], homeSkills: [] })
      host.dispose()
    }
  })

  it('drops the previous read if the owner changes before it finishes', async () => {
    const { chat, host, change, saveDraft, answer } = await start()
    change(createFakeSession())
    change(createFakeSession({ userId: 8, revision: 2 }))
    answer([{ conversationId: null, text: '甲的草稿' }])
    await settle()
    expect(chat.getState()).toMatchObject({ homeText: '', homeAttachments: [], homeSkills: [] })
    expect(saveDraft).not.toHaveBeenCalled()
    host.dispose()
  })

  it.each([
    ['another user', createFakeSession({ userId: 8 })],
    ['the same number on the other site', createFakeSession({ lease: { siteId: 'api', userId: 7, sessionRevision: 1 } })],
  ] as const)('clears every choice before reading drafts for %s', async (_, next) => {
    const { chat, host, change, saveDraft } = await start()
    change(next)
    expect(chat.getState()).toMatchObject({ homeText: '', homeAttachments: [], homeSkills: [], homeMissing: [] })
    expect(saveDraft).not.toHaveBeenCalled()
    host.dispose()
  })
})
