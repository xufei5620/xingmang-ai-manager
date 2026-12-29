import { describe, expect, it } from 'vitest'
import type { FirstRunPendingSendSnapshot } from '../../../core/first-run-contract'
import { emptyChatState } from '../chat/chat-session'
import { createFakeSession } from '../fake-bridge'
import { mailMemoryOf } from '../page-drafts'
import { teamworkDraftsOf } from '../pages/teamwork/drafts'
import { readAccountTasks } from '../settings/running-tasks'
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
