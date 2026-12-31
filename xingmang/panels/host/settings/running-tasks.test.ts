import { describe, expect, it } from 'vitest'
import { emptyChatState, type ChatSessionState } from '../chat/chat-session'
import { createFakeSession } from '../fake-bridge'
import { countRunningConversations, readAccountTasks } from './running-tasks'

function state(listed: Record<string, string | null>, opened: Record<string, string | null> = {}): Pick<ChatSessionState, 'list' | 'conversations'> {
  return {
    list: { items: Object.entries(listed).map(([conversationId, activeTurnId]) => ({ conversationId, activeTurnId })) },
    conversations: Object.fromEntries(Object.entries(opened).map(([id, activeTurnId]) => [id, { detail: { activeTurnId } }])),
  } as unknown as Pick<ChatSessionState, 'list' | 'conversations'>
}

describe('running conversations', () => {
  it('reads drafts again after each host reply and keeps unsaved works separate from active turns', async () => {
    const work = [{ label: '待保存作品', count: 1, mayCost: false, unsaved: true as const }]
    let local = { starting: 0, draftWarning: '待发送消息未发出。' }
    const session = createFakeSession({ runningWork: work })
    const opened = await readAccountTasks({ getSession: async () => ({ ok: true, data: session }) }, '退出登录', 0, () => local)
    expect(opened?.draftWarning).toMatch(/未发出。.*1 件生成好的作品/)
    const checking = opened!.recheckTasks()
    local = { starting: 1, draftWarning: '另有草稿。' }
    const next = await checking
    expect(next?.runningTaskCount).toBe(1)
    expect(next?.runningTaskWarning).toMatch(/消息发送 1 项.*可能已扣费/)
    expect(next?.draftWarning).toMatch(/^另有草稿。.*1 件生成好的作品/)
    work.length = 0
    local = { starting: 0, draftWarning: '' }
    expect(await opened!.recheckTasks()).toEqual({ runningTaskCount: 0 })
  })

  it.each(['切换账号', '退出登录'] as const)('reads the live first message again before confirming %s for the same session', async action => {
    const installing = { label: '首页工具安装', count: 1, mayCost: false, mayStop: true as const }
    let session = createFakeSession({ runningWork: [installing] })
    const opened = await readAccountTasks({ getSession: async () => ({ ok: true, data: session }) }, action, 0)
    expect(opened?.runningTaskWarning).toContain('可能会中断安装')
    session = createFakeSession({ runningWork: [], unconfirmedMessageCount: 1 })
    expect((await opened?.recheckTasks())?.runningTaskWarning).toContain('请先查看对话')
    session = createFakeSession({ runningWork: [{ label: '对话', count: 1, mayCost: true }] })
    expect(await opened?.recheckTasks()).toEqual({ runningTaskCount: 1, runningTaskWarning: `对话 1 项还在进行，${action}后将停止。正在进行的任务可能已扣费。` })
    session = createFakeSession({ runningWork: [] })
    expect(await opened?.recheckTasks()).toEqual({ runningTaskCount: 0 })
    session = createFakeSession({ revision: 2, runningWork: [installing] })
    expect(await opened?.recheckTasks()).toBeNull()
    session = createFakeSession({ userId: 8, runningWork: [installing] })
    expect(await opened?.recheckTasks()).toBeNull()
    session = createFakeSession({ lease: { siteId: 'api', userId: 7, sessionRevision: 1 }, runningWork: [installing] })
    expect(await opened?.recheckTasks()).toBeNull()
  })

  it.each(['切换账号', '退出登录'] as const)('warns before %s even when only the first message is unconfirmed', async action => {
    const runningWork = [
      { label: '首页工具安装', count: 1, mayCost: false, mayStop: true as const },
      { label: '工具安装', count: 1, mayCost: false, keepsRunning: 1 },
    ]
    const session = createFakeSession({ runningWork: [], unconfirmedMessageCount: 1 })
    const account = { getSession: async () => ({ ok: true as const, data: session }) }
    const warning = '有 1 条消息可能已经发出，请先查看对话，避免重复发送。'
    expect(await readAccountTasks(account, action, 0)).toEqual({ runningTaskCount: 1, runningTaskWarning: warning, recheckTasks: expect.any(Function) })
    const mixed = { getSession: async () => ({ ok: true as const, data: { ...session, runningWork } }) }
    expect(await readAccountTasks(mixed, action, 0)).toEqual({
      runningTaskCount: 2,
      runningTaskWarning: warning + `首页工具安装 1 项还在进行，${action}可能会中断安装。工具安装 1 项会继续，不受影响。`,
      recheckTasks: expect.any(Function),
    })
  })

  it('prefers the current host summary over an older list and never counts the same chat twice', async () => {
    const work = [{ label: '对话', count: 1, mayCost: true }, { label: 'AI 群聊', count: 2, mayCost: true }]
    const account = { getSession: async () => ({ ok: true as const, data: createFakeSession({ runningWork: work }) }) }
    const tasks = await readAccountTasks(account, '切换账号', 1)
    expect(tasks?.runningTaskCount).toBe(3)
    expect(tasks?.runningTaskWarning).toMatch(/对话.*AI 群聊.*切换账号.*可能已扣费/)
    work.length = 0
    expect(await readAccountTasks(account, '退出登录', 1)).toEqual({ runningTaskCount: 0, recheckTasks: expect.any(Function) })
  })

  it('only calls out the work that really stops and says an install carries on', async () => {
    const chat = { label: '对话', count: 1, mayCost: true }
    const install = { label: '安装', count: 1, mayCost: false, keepsRunning: 1 }
    const read = async (work: NonNullable<Parameters<typeof createFakeSession>[0]>['runningWork'], action: '退出登录' | '切换账号') => (
      readAccountTasks({ getSession: async () => ({ ok: true as const, data: createFakeSession({ runningWork: work }) }) }, action, 0)
    )
    for (const action of ['退出登录', '切换账号'] as const) {
      expect(await read([install], action)).toEqual({ runningTaskCount: 0, recheckTasks: expect.any(Function) })
      expect(await read([chat, install], action)).toEqual({ runningTaskCount: 1, runningTaskWarning: `对话 1 项还在进行，${action}后将停止。正在进行的任务可能已扣费。安装 1 项会继续，不受影响。`, recheckTasks: expect.any(Function) })
      // 停下来的不花钱，就不提扣费，哪怕会继续的那一项花过钱。
      expect(await read([{ label: '工具安装', count: 3, mayCost: false, keepsRunning: 2 }, { label: '等待取回的视频', count: 1, mayCost: true, keepsRunning: 1 }], action))
        .toEqual({ runningTaskCount: 1, runningTaskWarning: `工具安装 1 项还在进行，${action}后将停止。工具安装 2 项、等待取回的视频 1 项会继续，不受影响。`, recheckTasks: expect.any(Function) })
    }
  })

  it('says finished works are kept for this account but not after quitting, and never counts them as running', async () => {
    const works = { label: '生成好的作品', count: 3, mayCost: false, unsaved: true as const, keepsRunning: 1 }
    const read = (runningWork: NonNullable<Parameters<typeof createFakeSession>[0]>['runningWork'], draftWarning?: string) => (
      readAccountTasks({ getSession: async () => ({ ok: true as const, data: createFakeSession({ runningWork }) }) }, '退出登录', 0, () => ({ starting: 0, draftWarning }))
    )
    const kept = '有 2 件生成好的作品还没存进素材文件夹。退出登录后先留着，重新登录这个账号会自动接着存；退出星芒 AI 就没了，重新生成会再扣费。'
    expect(await read([works])).toEqual({ runningTaskCount: 0, draftWarning: kept, recheckTasks: expect.any(Function) })
    expect(await read([works], '草稿会丢。')).toEqual({ runningTaskCount: 0, draftWarning: '草稿会丢。' + kept, recheckTasks: expect.any(Function) })
    // What another account left behind is not touched by leaving this one.
    expect(await read([{ ...works, count: 1 }])).toEqual({ runningTaskCount: 0, recheckTasks: expect.any(Function) })
  })

  it('does not treat a failed activity read as permission to leave', async () => {
    const account = { getSession: async () => { throw new Error('disconnected') } }
    expect(await readAccountTasks(account, '退出登录', 0)).toBeNull()
  })

  it('counts a new conversation before it has an id', () => {
    const creating = { ...emptyChatState, creating: true }
    expect(countRunningConversations(creating)).toBe(1)
  })

  it('includes sends before the first turn event without double counting active turns or counting refusals', () => {
    const sending = { status: 'ready', text: '', attachments: [], skills: [], earlier: 'idle', diffs: {}, questionLog: [],
      outgoing: { text: 'hello', attachments: [], status: { kind: 'sending' } } } as const
    const refused = { ...sending, outgoing: { ...sending.outgoing, status: { kind: 'unsent' } } } as const
    expect(countRunningConversations({ ...state({ a: 'started' }), conversations: { a: sending, b: sending, c: refused } })).toBe(2)
  })

  it('counts each conversation once, whichever copy heard about it first', () => {
    expect(countRunningConversations(state({ a: null, b: null }))).toBe(0)
    expect(countRunningConversations(state({ a: 'turn', b: null }, { a: 'turn', b: 'turn' }))).toBe(2)
    expect(countRunningConversations(state({}, { fresh: 'turn' }))).toBe(1)
  })
})
