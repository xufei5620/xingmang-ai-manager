import { describe, expect, it, vi } from 'vitest'
import { uiOk } from '../../../core/index'
import type { FirstRunPendingSendSnapshot } from '../../../core/first-run-contract'
import { createChatSession, emptyChatState } from '../chat/chat-session'
import { createFakeBridge, createFakeSession, settle } from '../fake-bridge'
import { mailMemoryOf, trackPendingDraft } from '../page-drafts'
import { teamworkDraftsOf } from '../pages/teamwork/drafts'
import { readAccountTasks } from '../settings/running-tasks'
import { pendingChatDraft } from '../unsaved-work'
import { readLocalAccountWork } from './leave-drafts'

const message: FirstRunPendingSendSnapshot = {
  pendingSendId: 'p1', phase: 'queued-for-install', dispatchedConversationId: null, dispatchedTurnId: null,
  draft: {
    providerId: 'codex', billingSourceKind: 'xingmang-account', text: '私有内容', attachmentIds: [], skillIds: [], folderId: null,
    modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null,
  },
  canEdit: true, canWithdraw: true, canRetryInstall: false, canRetryDispatch: false, failureCode: null, failureMessage: null,
  actionHint: 'none', restoreToComposer: false, customerMessage: '',
}

describe('leaving an account', () => {
  it('says nothing about words that are still being written, and warns as soon as they could not be kept', async () => {
    const owner = { siteId: 'xm', userId: 7 } as const
    let finish: (result: ReturnType<typeof uiOk<{ kept: boolean; problem?: 'no-room' }>>) => void = () => undefined
    const { bridge } = createFakeBridge({
      chat: { listDrafts: async () => uiOk({ owner, maxTextLength: 100, drafts: [] }), saveDraft: () => new Promise((resolve) => { finish = resolve }) },
    })
    const chat = createChatSession({ chat: bridge.chat, createId: () => 'id', now: () => new Date(), notify: vi.fn() })
    chat.signIn('xm:7', true)
    await settle()
    chat.setHomeText('刚打完就退出')
    // Still busy for everything that would close the page to save memory.
    expect(chat.hasUnsentWords()).toBe(true)
    expect(pendingChatDraft(chat.getState())).toBeUndefined()
    expect(readLocalAccountWork({}, chat.getState(), chat).draftWarning).toBeUndefined()
    finish(uiOk({ kept: false, problem: 'no-room' }))
    await settle()
    expect(pendingChatDraft(chat.getState())).toBe('text')
    expect(readLocalAccountWork({}, chat.getState(), chat).draftWarning).toMatch(/对话草稿.*不会保留.*复制/)
  })

  it('warns before losing offline home text and keeps it until the original account saves it', async () => {
    const owner = { siteId: 'xm', userId: 7 } as const
    const saveDraft = vi.fn(async () => uiOk({ kept: true }))
    const { bridge } = createFakeBridge({
      chat: { listDrafts: async () => uiOk({ owner, maxTextLength: 12, drafts: [] }), saveDraft },
    })
    const chat = createChatSession({ chat: bridge.chat, createId: () => 'id', now: () => new Date(), notify: vi.fn() })
    const scope = {}
    const warning = () => readLocalAccountWork(scope, chat.getState(), chat).draftWarning
    chat.setHomeText('离线写的私有内容')
    expect(saveDraft).not.toHaveBeenCalled()
    expect(pendingChatDraft(chat.getState())).toBe('text')
    expect(warning()).toMatch(/对话草稿.*退出登录.*不会保留.*复制/)
    expect(warning()).not.toContain('私有内容')
    chat.signIn('xm:7', true)
    await settle()
    expect(chat.getState().homeText).toBe('离线写的私有内容')
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith({ owner, conversationId: null, text: '离线写的私有内容' })
    expect(warning()).toBeUndefined()
    expect(pendingChatDraft(chat.getState())).toBeUndefined()
    chat.setHomeText('太长'.repeat(10))
    await settle()
    expect(warning()).toMatch(/对话草稿.*退出登录.*不会保留.*复制/)
    expect(pendingChatDraft(chat.getState())).toBe('text')
    chat.signIn('xm:8')
    expect(chat.getState().homeText).toBe('')
    expect(warning()).toBeUndefined()
  })

  it('checks all page drafts when the task read returns, without passing their contents to the dialog', async () => {
    const scope = {}
    const account = { getSession: async () => ({ ok: true, data: createFakeSession({ runningWork: [] }) } as const) }
    const reading = readAccountTasks(account, '切换账号', 0, () => readLocalAccountWork(scope, emptyChatState, null, message))
    teamworkDraftsOf(scope, () => 'r').change('conversation', '私有内容')
    mailMemoryOf(scope).replyWork.change('mail', draft => ({ ...draft, instruction: '私有内容' }))
    const tasks = await reading
    expect(tasks?.runningTaskCount).toBe(0)
    for (const label of ['邮件汇报', '多 AI 分工', '待发送消息']) expect(tasks?.draftWarning).toContain(label)
    expect(tasks?.draftWarning).not.toContain('私有内容')
    expect(readLocalAccountWork({}, emptyChatState, null, { ...message, phase: 'dispatched' }).draftWarning).toBeUndefined()
    expect(readLocalAccountWork({}, emptyChatState, null, { ...message, phase: 'auto-dispatching' }).draftWarning).toContain('核对发送结果')
  })

  it('says where a waiting message goes, and only asks to check one whose result is unknown', () => {
    const warn = (change: Partial<FirstRunPendingSendSnapshot>) => readLocalAccountWork({}, emptyChatState, null, { ...message, ...change }).draftWarning
    expect(warn({ savedForReturn: true })).toMatch(/未发出.*再次登录后.*放回输入框.*自己点发送/)
    expect(warn({ savedForReturn: true })).not.toMatch(/不会保留|丢失|核对/)
    expect(warn({})).toMatch(/未发出.*还没存到这台电脑.*可能丢失.*复制/)
    const refused = { phase: 'dispatch-failed', failureCode: 'INSUFFICIENT_BALANCE', actionHint: 'topup' } as const
    expect(warn({ ...refused, savedForReturn: true })).toMatch(/未发出.*放回输入框/)
    expect(warn(refused)).not.toContain('核对')
    expect(warn({ phase: 'dispatch-failed', failureCode: 'DISPATCH_UNCONFIRMED' })).toMatch(/还没确认送达.*核对发送结果/)
  })

  it('never calls an edit saved just because the original wording is', () => {
    const scope = {}
    const endEdit = trackPendingDraft(scope)
    const warning = readLocalAccountWork(scope, emptyChatState, null, { ...message, phase: 'editing', savedForReturn: true }).draftWarning
    expect(warning).toMatch(/待发送消息中的草稿还没保存.*可能丢失/)
    expect(warning).toContain('已存好的原文')
    endEdit()
  })

  it.each(['退出登录', '切换账号'] as const)('protects both creating and sending before any reply is reported on %s', async (action) => {
    const sending = {
      status: 'ready', text: '', attachments: [], skills: [], earlier: 'idle', diffs: {}, questionLog: [],
      outgoing: { text: '内容', attachments: [], status: { kind: 'sending' } },
    } as const
    const state = { ...emptyChatState, creating: true, conversations: { a: sending } }
    const account = { getSession: async () => ({ ok: true, data: createFakeSession({ runningWork: [] }) } as const) }
    const tasks = await readAccountTasks(account, action, 0, () => readLocalAccountWork({}, state, null))
    expect(tasks?.runningTaskCount).toBe(2)
    expect(tasks?.runningTaskWarning).toContain(action)
    expect(tasks?.runningTaskWarning).not.toContain('内容')
  })

  it('does not merge a continuing install into the warning or treat an unreadable list as empty', async () => {
    const runningWork = [
      { label: '安装', count: 1, mayCost: false, keepsRunning: 1 },
      { label: 'Bot', count: 1, mayCost: true },
    ]
    const account = { getSession: async () => ({ ok: true, data: createFakeSession({ runningWork }) } as const) }
    const tasks = await readAccountTasks(account, '退出登录', 0)
    expect(tasks?.runningTaskCount).toBe(1)
    expect(tasks?.runningTaskWarning).toMatch(/Bot 1 项.*可能已扣费.*安装 1 项会继续/)
    expect(await readAccountTasks({ getSession: async () => { throw new Error('failed') } }, '退出登录', 0)).toBeNull()
  })

  it('does not claim that a message with no receipt was never sent', () => {
    const uncertain = {
      status: 'ready', text: '', attachments: [], skills: [], earlier: 'idle', diffs: {}, questionLog: [],
      outgoing: { text: '不要放进提示', attachments: [], status: { kind: 'blocked', code: 'SEND_UNCONFIRMED' } },
    } as const
    const risk = readLocalAccountWork({}, { ...emptyChatState, conversations: { a: uncertain } }, null)
    expect(risk.draftWarning).toContain('还没确认送达')
    expect(risk.draftWarning).not.toMatch(/还没发出|不要放进提示/)
  })
})
