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

async function start(initial = offline()) {
  const reads: Array<(drafts: readonly ChatDraft[]) => void> = []
  const listDrafts = vi.fn(() => new Promise<readonly ChatDraft[]>(resolve => { reads.push(resolve) }))
  const saveDraft = vi.fn(async (_input: ChatSaveDraftInput) => uiOk({ kept: true }))
  const fake = createFakeBridge({
    account: { getSession: async () => uiOk(initial) },
    chat: {
      selectAttachments: async () => uiOk({ canceled: false, added: [picture], limits: createFakeCatalog([]).attachmentLimits }),
      listDrafts: async () => uiOk({ owner, maxTextLength: 200, drafts: await listDrafts() }),
      saveDraft,
    },
  })
  const chat = createChatSession({ chat: fake.bridge.chat, createId: () => 'id', now: () => new Date(), notify: vi.fn() })
  const host = mountHostSession(fake.bridge, { chat, updateState: () => undefined, scheduleReadyFrame: () => () => undefined })
  await settle()
  chat.returnToHome('离线写的', null, ['整理'])
  await chat.addAttachments(null, 'paste')
  expect(chat.hasUnsentWords()).toBe(true)
  expect(listDrafts).not.toHaveBeenCalled()
  expect(saveDraft).not.toHaveBeenCalled()
  const change = (session: AccountSessionSnapshot) =>
    fake.emit.account({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
  const resetScope = () => fake.emit.account({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
  return { chat, host, change, resetScope, listDrafts, saveDraft, answer: (drafts: readonly ChatDraft[]) => reads.shift()!(drafts) }
}

describe('home while restoring the saved login', () => {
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
