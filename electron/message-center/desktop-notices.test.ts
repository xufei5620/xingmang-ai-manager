import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { NativeChatTurnOrigin } from '../native-chat/service'
import type { ChatDomainEvent } from '../ui-bridge/core/chat-contract'
import type { MessageSource } from '../ui-bridge/core/messages-contract'
import { buildArrivalNotices as build, watchHomeChat, type DesktopNotice, type HomeChat } from './desktop-notices'
import type { SourceMessage } from './types'

const secret = '给老板写辞职信'

function message(change: Partial<SourceMessage> = {}): SourceMessage {
  return { key: 'k1', category: 'task', title: secret, detail: secret, at: '2026-12-27T01:00:00.000Z', target: { kind: 'page', page: 'bots' }, ...change }
}

function createChat() {
  let listener: (event: ChatDomainEvent) => void = () => undefined
  const turns: { conversationId: string; origin: NativeChatTurnOrigin }[] = []
  const chat: HomeChat = {
    getActiveTurns: () => turns,
    subscribe(next) {
      listener = next
      return () => { listener = () => undefined }
    },
  }
  const notices: DesktopNotice[] = []
  const stop = watchHomeChat(chat, (notice) => notices.push(notice))
  const scope = { sessionRevision: 1, conversationId: 'c1', turnId: 't1' }
  function emit(event: { type: ChatDomainEvent['type'] } & Record<string, unknown>): void {
    listener({ ...scope, ...event } as unknown as ChatDomainEvent)
  }
  function open(providerId: string, origin: NativeChatTurnOrigin = 'home', conversationId = 'c1'): void {
    emit({ type: 'conversation-updated', conversation: { conversationId, providerId, title: secret } })
    turns.push({ conversationId, origin })
  }
  return { notices, stop, emit, open }
}

describe('desktop notices from the message centre', () => {
  const inGroup = (key: string, change: Partial<SourceMessage> = {}) => message({ key, target: { kind: 'group-chat', groupId: 'g1' }, ...change })

  it('says which part of the app it is, never what the conversation is about', () => {
    const sources: MessageSource[] = ['teamwork', 'groupChat']
    for (const source of sources) {
      for (const change of [{}, { category: 'waiting' }, { interrupted: true }] as const) {
        const notices = build(source, [message(change)])
        expect(notices).toMatchObject([{ title: source === 'teamwork' ? '多 AI 分工' : 'AI 群聊', key: `${source}:k1`, keys: ['k1'] }])
        expect(JSON.stringify(notices)).not.toContain(secret)
      }
    }
    // The customer named the Bot; what it wrote stays out.
    expect(build('bots', [message({ title: '早报' })])).toMatchObject([{ title: '早报', body: '已完成，请返回星芒查看结果。' }])
    // Which tools to open again is our own wording.
    expect(build('settings', [message({ category: 'waiting', title: '已切换到另一条', detail: '请退出 Codex' })])).toMatchObject([{ title: '已切换到另一条', body: '请退出 Codex' }])
  })

  it('keeps route reminders independent of task notifications and respects quiet settings', () => {
    const restart = message({ key: 'restart:123', category: 'waiting', title: '已换线', detail: '请重开工具' })
    const notices = build('settings', [restart])
    expect(notices).toMatchObject([{ key: 'settings:restart:123', title: '已换线', body: '请重开工具' }])
    expect(notices[0].kind).toBeUndefined()
    expect(build('settings', [{ ...restart, quiet: true }])).toEqual([])
    expect(build('teamwork', [message({ category: 'waiting' })])[0].kind).toBe('task')
  })

  it('goes by the switch for interrupted work only when nothing was finished', () => {
    expect(build('bots', [message()])[0]?.kind).toBe('task')
    expect(build('bots', [message({ category: 'waiting' })])[0]?.kind).toBe('task')
    expect(build('groupChat', [inGroup('a', { interrupted: true })])).toMatchObject([{ kind: 'cliTrouble', body: '未完成，请返回星芒查看原因。' }])
  })

  it('groups mail failures without copying account or message text to the lock screen', () => {
    const target = { kind: 'page', page: 'mail' } as const
    const keys = ['mailbox:m1:credential:since', 'stopped:r1:analysis-failed:since', 'records-unavailable', 'storage-unavailable', 'settings-lost']
    fc.assert(fc.property(fc.string(), fc.string(), (title, detail) => {
      const failures = keys.map((key) => message({ key, title, detail, category: 'waiting', target }))
      const report = message({ key: 'report:2026-12-27', target })
      const quiet = message({ key: 'silent', category: 'waiting', quiet: true, target })
      expect(build('mail', [...failures, report, quiet])).toEqual([{
        title: '邮件汇报', body: '待处理，请返回星芒查看。', target,
        topic: 'mail:waiting', key: 'mail:settings-lost', keys,
      }])
    }))
  })

  it('leaves out what tells the customer by itself, and what is not over yet', () => {
    for (const source of ['automations', 'mail', 'chat', 'announcements', 'diagnostics'] as const) expect(build(source, [message()])).toEqual([])
    expect(build('settings', [message({ category: 'announcement' })])).toEqual([])
    expect(build('groupChat', [inGroup('a', { quiet: true })])).toEqual([])
  })

  it('raises one notice for answers of the same group that came in together', () => {
    const other = message({ key: 'z', target: { kind: 'group-chat', groupId: 'g2' } })
    expect(build('groupChat', [inGroup('a'), inGroup('b'), other])).toMatchObject([
      { topic: 'groupChat:g1', body: '已完成，请返回星芒查看结果。', keys: ['a', 'b'] },
      { topic: 'groupChat:g2', keys: ['z'] },
    ])
    expect(build('groupChat', [inGroup('c', { partial: true }), inGroup('d', { interrupted: true, partial: true })])).toMatchObject([{ kind: 'task', body: '部分未完成，请返回星芒查看原因。' }])
    // Two Bots are two things, even though both lead to the same page.
    expect(build('bots', [message({ key: 'a' }), message({ key: 'b' })])).toHaveLength(2)
  })

  it('says so when only some of the group finished, whichever of them came last', () => {
    for (const change of [{ partial: true }, { partial: true, interrupted: true }] as const) {
      expect(build('groupChat', [inGroup('last', change)])).toMatchObject([{ kind: 'task', body: '部分未完成，请返回星芒查看原因。' }])
    }
    // Someone who asks while the others are done is told on its own.
    expect(build('groupChat', [inGroup('a', { quiet: true }), inGroup('ask', { category: 'waiting' })])).toMatchObject([{ body: '待处理，请返回星芒查看。', keys: ['ask'] }])
  })
})

describe('desktop notices from the home page', () => {
  it('tells when an answer is there, when it failed, and when the AI waits', () => {
    const { notices, emit, open } = createChat()
    open('codex')
    emit({ type: 'interactive-request-opened', request: { kind: 'permission', requestId: 'r1' } })
    emit({ type: 'interactive-request-opened', request: { kind: 'question', requestId: 'r2' } })
    emit({ type: 'turn-completed', message: { content: secret } })
    emit({ type: 'turn-failed', turnId: 't2', error: { code: 'INSUFFICIENT_BALANCE' }, stopReason: 'insufficient-balance' })
    emit({ type: 'turn-failed', turnId: 't3', error: { code: 'NETWORK_ERROR' } })
    const target = { kind: 'conversation', conversationId: 'c1' }
    const topic = 'chat:c1'
    expect(notices).toEqual([
      { key: 'chat:r1', kind: 'task', title: 'Codex 待确认', body: '有操作需要确认，请返回星芒处理。', target, topic },
      { key: 'chat:r2', kind: 'task', title: 'Codex 待回答', body: '有问题需要回答，请返回星芒查看。', target, topic },
      { key: 'chat:t1', kind: 'task', title: 'Codex 已完成', body: '请返回星芒查看结果。', target, topic },
      { key: 'chat:t2', kind: 'cliTrouble', title: 'Codex 未完成', body: '余额不足，请返回星芒查看。', target, topic },
      { key: 'chat:t3', kind: 'cliTrouble', title: 'Codex 未完成', body: '请返回星芒查看原因。', target, topic },
    ])
  })

  it('names every tool, and says AI for one it has not heard of', () => {
    for (const [providerId, name] of [['claude', 'Claude Code'], ['dsh', 'DeepSeek'], ['later', 'AI']]) {
      const { notices, emit, open } = createChat()
      open(providerId)
      emit({ type: 'turn-completed' })
      expect(notices[0]?.title).toBe(`${name} 已完成`)
    }
  })

  it('stays silent for what the customer stopped, for text still coming, and for work of others in the same list', () => {
    const { notices, emit, open } = createChat()
    open('claude')
    emit({ type: 'turn-started' })
    emit({ type: 'message-delta', delta: '你' })
    emit({ type: 'turn-stopped', reason: 'user-stopped' })
    for (const origin of ['automation', 'remote'] as const) {
      open('codex', origin, origin)
      emit({ type: 'interactive-request-opened', conversationId: origin, request: { kind: 'permission', requestId: 'r' } })
      emit({ type: 'turn-completed', conversationId: origin })
    }
    expect(notices).toEqual([])
  })

  it('hears nothing after it was stopped', () => {
    const { notices, emit, open, stop } = createChat()
    open('codex')
    stop()
    emit({ type: 'turn-completed' })
    expect(notices).toEqual([])
  })
})
