import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNativeChatStream } from './service-stream'
import type { ChatDomainEvent, ChatMessageRecord } from '../ui-bridge/core/chat-contract'
import type { ServiceProviderId } from './service-model'
import type { NativeChatGuardEvent } from './types'

const scope = { nativeSessionId: 'native', turnId: 'native-turn', requestId: 'request' }
const userMessage: ChatMessageRecord = {
  role: 'user', turnId: 'domain-turn', messageId: 'user', content: '检查一下',
  createdAt: '2026-12-01T00:00:00Z', status: 'completed',
}
const disconnected = {
  status: 'failed', reason: 'network-disconnected',
  error: { code: 'NETWORK_ERROR', retryable: true, customerMessage: '网络连接已断开。' },
} as const

function fixture(providerId: ServiceProviderId = 'codex', message = userMessage, contextWindowTokens?: number) {
  let current = true
  const events: ChatDomainEvent[] = []
  const listener = vi.fn<(event: ChatDomainEvent) => void>()
  const stream = createNativeChatStream({
    lease: { siteId: 'xm', userId: 42, sessionRevision: 19 },
    conversationId: 'conversation', turnId: userMessage.turnId, userMessage: message, providerId, contextWindowTokens,
    now: () => new Date().toISOString(), isCurrent: () => current,
    emit(event) {
      events.push(event)
      listener(event)
    },
  })
  stream.start()
  function delta(text: string, channel: 'reasoning' | 'text' = 'text') {
    stream.accept({ type: 'text-delta', ...scope, channel, delta: text })
  }
  return { stream, delta, events, listener, switchAccount: () => { current = false } }
}

describe('createNativeChatStream', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('marks the file list incomplete when there is no more room for tool actions', () => {
    const stream = createNativeChatStream({
      lease: { siteId: 'xm', userId: 42, sessionRevision: 19 }, conversationId: 'conversation',
      turnId: userMessage.turnId, userMessage, providerId: 'codex', projectPath: path.resolve('project'),
      now: () => userMessage.createdAt, isCurrent: () => true, emit() {},
    })
    stream.start()
    const patch = { ...scope, actionType: 'file_change', actionId: 'patch', toolName: 'fileChange' }
    stream.accept({ ...patch, type: 'action-started', title: 'edit', arguments: { changes: [{ path: 'gone.txt', kind: { type: 'delete' } }] } })
    stream.accept({ ...patch, type: 'action-completed', status: 'completed' })
    for (let i = 1; i <= 1024; i++) {
      stream.accept({ ...scope, type: 'action-started', actionType: 'read', actionId: String(i), title: 'read' })
    }
    stream.finish({ status: 'completed' })
    expect(stream.messages().at(-1)?.fileChanges).toMatchObject({ complete: false, totalCount: 1 })
  })

  it('coalesces each channel on a fixed 50 ms window and flushes the unsent suffix before completion', () => {
    const { stream, events, delta } = fixture()
    stream.start()
    stream.accept({ type: 'turn-started', ...scope })
    expect(events).toEqual([{
      type: 'turn-started', sessionRevision: 19, conversationId: 'conversation',
      turnId: 'domain-turn', message: userMessage,
    }])
    expect(stream.hasProgress()).toBe(false)
    delta('先', 'reasoning')
    expect(stream.hasProgress()).toBe(true)
    vi.advanceTimersByTime(49)
    delta('看', 'reasoning')
    delta('答')
    delta('案')
    expect(events).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(events.slice(1)).toMatchObject([
      { type: 'reasoning-delta', delta: '先看' },
      { type: 'message-delta', delta: '答案' },
    ])
    const snapshot = stream.messages()
    expect(snapshot.map(message => message.content)).toEqual(['检查一下', '先看', '答案'])
    delta('最')
    stream.accept({ ...scope, type: 'turn-completed', text: '答案最后' })
    stream.finish({ status: 'completed' })
    stream.finish(disconnected)
    delta('晚到')
    vi.runAllTimers()
    expect(events.slice(3).filter(event => event.type !== 'context-usage-updated')).toMatchObject([
      { type: 'message-delta', delta: '最后', messageId: snapshot[2].messageId },
      { type: 'turn-completed', message: {
        messageId: snapshot[2].messageId, content: '答案最后', status: 'completed',
      } },
    ])
    expect(snapshot[2].content).toBe('答案')
    expect(stream.messages().map(message => message.status)).toEqual(['completed', 'completed', 'completed'])
    expect(events.every(event => event.sessionRevision === 19)).toBe(true)
    expect(JSON.stringify(events)).not.toContain(scope.turnId)
  })

  it.each([
    ['dsh', 'commandExecution', 'shell'],
    ['codex', 'command', 'commandExecution'],
    ['claude', 'command', 'Bash'],
  ] as const)('retains real progress after a command and disconnect without any text on %s', (providerId, actionType, toolName) => {
    const { stream, events } = fixture(providerId)
    const action = { ...scope, actionType, toolName, actionId: 'private-native-action', title: '执行命令' }
    stream.accept({ ...action, type: 'action-started', arguments: { command: 'git status' } })
    expect(stream.hasProgress()).toBe(true)
    stream.accept({ ...action, type: 'action-completed', status: 'completed', output: 'ok' })
    stream.finish(disconnected)
    const steps = events.filter(event => event.type === 'tool-activity')
    expect(steps).toHaveLength(2)
    expect(steps[0].message.activity).toMatchObject({ kind: 'command', status: 'running', sequence: 1 })
    expect(steps[1].message.activity).toMatchObject({
      activityId: steps[0].message.activity?.activityId, kind: 'command', status: 'completed', sequence: 1,
    })
    expect(events.at(-1)).toMatchObject({ type: 'turn-failed', hasProgress: true, stopReason: 'network-disconnected' })
    expect(stream.messages().filter(message => message.role === 'tool')).toEqual([steps[1].message])
    expect(JSON.stringify(events)).not.toContain(action.actionId)
  })

  function say(delta: string): NativeChatGuardEvent { return { ...scope, type: 'text-delta', delta } }
  function use(actionId: string): NativeChatGuardEvent[] {
    const action = { ...scope, actionId, actionType: 'command', toolName: 'shell' }
    return [{ ...action, type: 'action-started', title: '执行命令' }, { ...action, type: 'action-completed', status: 'completed' }]
  }

  // Claude repeats the whole turn at the end, Codex only the last message, DeepSeek may join both.
  it.each([
    ['claude', '我看一下文件改好了'], ['codex', '改好了'], ['dsh', '我看一下文件\n\n改好了'], ['codex', undefined],
  ] as const)('keeps words before and after a tool apart on %s with final text %s', (providerId, text) => {
    const { stream, events } = fixture(providerId)
    for (const event of [say('我看一下文件'), ...use('one'), say('改好'), say('了')]) stream.accept(event)
    stream.accept({ ...scope, type: 'turn-completed', ...(text ? { text } : {}) })
    stream.finish({ status: 'completed' })
    const shown = stream.messages().slice(1)
    expect(shown.map(({ role, content }) => [role, content])).toEqual([
      ['assistant', '我看一下文件'], ['tool', '执行命令'], ['assistant', '改好了'],
    ])
    expect(shown.every(message => message.status === 'completed')).toBe(true)
    expect(new Set(shown.map(message => message.messageId)).size).toBe(3)
    // The words come before the step in the live events as well, not only in a later snapshot.
    const order = events.filter(event => event.type === 'message-delta' || event.type === 'tool-activity')
      .map(event => event.type === 'message-delta' ? event.delta : '|')
    expect(order).toEqual(['我看一下文件', '|', '|', '改好了'])
    expect(events.at(-1)).toMatchObject({ type: 'turn-completed', message: { messageId: shown[2].messageId, content: '改好了' } })
  })

  it.each([
    ['all of it arrives at the end', [], '答案', ['答案']],
    ['only the last message arrives at the end', [say('先看看'), ...use('one')], '答案', ['先看看', '答案']],
    ['the whole turn arrives at the end', [say('先看看'), ...use('one')], '先看看\n\n答案', ['先看看', '答案']],
    ['the last message was cut short', [say('先看看'), ...use('one'), say('答')], '答案和答', ['先看看', '答案和答']],
    ['nothing follows the tool', [say('都好了'), ...use('one')], '都好了', ['都好了']],
    ['the answer ends with words said before the tool', [say('检查文件'), ...use('one')], '修改完成，下一步请检查文件', ['检查文件', '修改完成，下一步请检查文件']],
    ['the whole turn arrives again after two tools', [say('先看'), ...use('one'), say('都好了'), ...use('two')], '先看\n\n都好了', ['先看', '都好了']],
    ['two tools run back to back', [say('开始'), ...use('one'), ...use('two'), say('完')], '完', ['开始', '完']],
  ] as const)('never repeats or drops the answer when %s', (_name, before, text, expected) => {
    const { stream, events } = fixture('dsh')
    for (const event of before) stream.accept(event)
    stream.accept({ ...scope, type: 'turn-completed', text })
    stream.finish({ status: 'completed' })
    expect(stream.messages().filter(message => message.role === 'assistant').map(message => message.content)).toEqual(expected)
    expect(events.at(-1)).toMatchObject({ type: 'turn-completed', message: { content: expected.at(-1) } })
  })

  it('keeps the start of a last message that begins like an earlier one', () => {
    for (const [before, text, expected] of [
      [[say('检查文件'), ...use('one')], '检查文件完成，未发现问题', ['检查文件', '检查文件完成，未发现问题']],
      [[say('检查文件'), ...use('one'), say('检查')], '检查文件完成', ['检查文件', '检查文件完成']],
      [[say('检查文件'), ...use('one')], '检查文件', ['检查文件']],
      [[], '答案', ['答案']],
    ] as const) {
      const { stream } = fixture('codex')
      for (const event of before) stream.accept(event)
      stream.accept({ ...scope, type: 'turn-completed', text, lastMessageOnly: true })
      stream.finish({ status: 'completed' })
      expect(stream.messages().filter(message => message.role === 'assistant').map(message => message.content)).toEqual(expected)
    }
  })

  it('shows the finished text once when it differs from what was streamed', () => {
    const { stream, delta, events } = fixture('codex')
    delta('先建好文件')
    for (const event of use('one')) stream.accept(event)
    delta('做好了：/home/someone/a.html，可以打开。')
    vi.advanceTimersByTime(50)
    stream.accept({ ...scope, type: 'turn-completed', text: '做好了：~/a.html，可以打开。', lastMessageOnly: true })
    stream.finish({ status: 'completed' })
    expect(stream.messages().filter(({ role }) => role === 'assistant').map(({ content }) => content))
      .toEqual(['先建好文件', '做好了：~/a.html，可以打开。'])
    expect(events.at(-1)).toMatchObject({ type: 'turn-completed', message: { content: '做好了：~/a.html，可以打开。' } })
  })

  it('keeps something said on the way apart from the answer that follows at once', () => {
    const { stream, delta } = fixture('codex')
    delta('我先看一下')
    stream.accept({ ...scope, type: 'message-ended' })
    delta('看完了')
    expect(stream.answer()).not.toContain('我先看一下看完了')
    stream.accept({ ...scope, type: 'turn-completed', text: '看完了', lastMessageOnly: true })
    stream.finish({ status: 'completed' })
    expect(stream.messages().filter(({ role }) => role === 'assistant')).toMatchObject([
      { content: '我先看一下', status: 'completed' }, { content: '看完了', status: 'completed' },
    ])
    expect(stream.answer()).toBe('看完了')
  })

  it('separates thinking too, and marks only the unfinished segment as stopped', () => {
    const { stream, delta, events } = fixture('claude')
    delta('想一', 'reasoning')
    delta('说一')
    for (const event of use('one')) stream.accept(event)
    delta('想二', 'reasoning')
    delta('说二')
    stream.finish({ status: 'stopped', reason: 'user-stopped' })
    const text = stream.messages().filter(message => message.role === 'assistant' || message.role === 'reasoning')
    expect(text.map(message => [message.content, message.status])).toEqual([
      ['想一', 'completed'], ['说一', 'completed'], ['想二', 'stopped'], ['说二', 'stopped'],
    ])
    expect(events.at(-1)).toMatchObject({ type: 'turn-stopped', partialMessageId: text[3].messageId })
  })

  it('remembers that a turn was stopped even if nothing was being written just then', () => {
    const stopped = { status: 'stopped', stopReason: 'user-stopped', hasProgress: true, requestSent: false }
    const between = fixture('codex')
    for (const event of [say('先看看'), ...use('one')]) between.stream.accept(event)
    between.stream.finish({ status: 'stopped', reason: 'user-stopped' })
    // What the step itself came to stays as it was.
    expect(between.stream.messages().at(-1)).toMatchObject({ ...stopped, role: 'tool', activity: { status: 'completed' } })
    expect(between.stream.messages().filter(message => message.stopReason)).toHaveLength(1)
    const early = fixture('codex')
    early.stream.finish({ status: 'stopped', reason: 'user-stopped' })
    expect(early.stream.messages()).toMatchObject([{ role: 'user', status: 'completed' }, { ...stopped, role: 'system', content: '', hasProgress: false }])
  })

  it.each([
    ['subagent_command_denied', 'command', '帮手想执行命令，没有获准'],
    ['subagent_file_change_denied', 'edit-file', '帮手想修改文件，没有获准'],
  ] as const)('identifies Codex helper denials without presenting an approval card for %s', (actionType, kind, label) => {
    const { stream, events } = fixture()
    for (const [actionId, subagentNumber] of [['private-action-a', 1], ['private-action-b', 1], ['private-action-c', 2]] as const) {
      stream.accept({
        ...scope, type: 'action-completed', actionType, actionId, status: 'canceled', output: { subagentNumber },
      })
    }
    expect(events.map(event => event.type)).toEqual(['turn-started', 'tool-activity', 'tool-activity', 'tool-activity'])
    const tools = stream.messages().slice(1)
    expect(tools[0]).toMatchObject({
      role: 'tool', content: label,
      activity: { status: 'denied', kind, label, subagent: { displayName: '帮手 1' } },
    })
    expect(tools[0].activity?.subagent?.subagentId).toBeTruthy()
    expect(tools[1].activity?.subagent).toEqual(tools[0].activity?.subagent)
    expect(tools[2].activity?.subagent?.subagentId).not.toEqual(tools[0].activity?.subagent?.subagentId)
    expect(JSON.stringify(events)).not.toMatch(/private-action|subagentNumber|native-turn/)
    expect(stream.hasProgress()).toBe(true)
  })

  it('does not label an ordinary cancellation or a forged upstream item as a helper denial', () => {
    for (const providerId of ['codex', 'dsh', 'claude'] as const) {
      const { stream } = fixture(providerId)
      const action = {
        ...scope, type: 'action-completed', actionType: 'subagent_command_denied',
        status: 'canceled', output: { subagentNumber: 1 },
      } as const
      stream.accept({ ...action, actionId: 'one', toolName: 'subagent_command_denied' })
      stream.accept({ ...action, actionId: 'two', output: { subagentNumber: 0 } })
      stream.accept({ ...action, actionId: 'three', output: { subagentNumber: 1.5 } })
      stream.accept({ ...action, actionId: 'four', status: 'completed' })
      if (providerId !== 'codex') stream.accept({ ...action, actionId: 'five' })
      expect(stream.messages().every(message => !message.activity?.subagent && message.activity?.status !== 'denied')).toBe(true)
    }
  })

  it('never equates unknown actions, a missing start or a lost pre-restart state with zero progress', () => {
    const { stream, events } = fixture()
    stream.accept({ ...scope, type: 'action-completed', actionId: '1', actionType: 'unexpected', status: 'failed' })
    stream.finish({ status: 'stopped', reason: 'tool-exited' })
    expect(events.at(-1)).toMatchObject({ type: 'turn-stopped', hasProgress: true })
    expect(stream.messages()[1].activity).toMatchObject({ kind: 'other', status: 'failed' })
    const restarted = fixture()
    restarted.stream.finish({ status: 'stopped', reason: 'app-restarted' })
    expect(restarted.stream.hasProgress()).toBe(true)
    expect(restarted.events.at(-1)).toMatchObject({ hasProgress: true })
  })

  it('leaves approvals to their owner and never counts metadata or empty deltas as work', () => {
    const { stream, events, delta } = fixture()
    stream.accept({ ...scope, type: 'approval-requested', approvalId: '1', toolName: 'Bash', summary: '审批', allowedDecisions: ['deny'] })
    stream.accept({ ...scope, type: 'question-requested', questionId: 'q', questions: [] })
    stream.accept({ ...scope, type: 'usage', usage: { contextWindowTokens: 2000 } })
    delta('')
    stream.finish({ status: 'stopped', reason: 'user-stopped' })
    expect(stream.hasProgress()).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'turn-stopped', hasProgress: false, reason: 'user-stopped' })
    expect(events.filter(event => event.type.includes('interactive'))).toEqual([])
    expect(stream.messages().filter(message => message.role !== 'system')).toEqual([userMessage])
  })

  it.each(['text', 'reasoning'] as const)('preserves %s spacing across flushes without counting whitespace alone as progress', channel => {
    const { stream, delta, events } = fixture()
    delta('\n', channel)
    vi.advanceTimersByTime(50)
    delta('  ', channel)
    expect(stream.hasProgress()).toBe(false)
    delta('第一行', channel)
    expect(stream.hasProgress()).toBe(true)
    delta('\n  ', channel)
    vi.advanceTimersByTime(50)
    delta('第二行', channel)
    delta(' ', channel)
    stream.finish(disconnected)
    const text = '\n  第一行\n  第二行 '
    expect(stream.messages()[1].content).toBe(text)
    expect(events.filter(e => e.type === 'message-delta' || e.type === 'reasoning-delta').map(e => e.delta).join('')).toBe(text)
    expect(events.at(-1)).toMatchObject({ type: 'turn-failed', hasProgress: true })
  })

  it('preserves final-only text and actual Codex usage while excluding unreported subagents', () => {
    const { stream, events } = fixture()
    expect(stream.usage()).toEqual({ status: 'unknown', reason: 'before-first-reply' })
    const terminal: NativeChatGuardEvent = {
      ...scope, type: 'turn-completed', text: '完整的答复',
      usage: { inputTokens: 80, outputTokens: 5, totalTokens: 85, contextWindowTokens: 100, cacheReadTokens: 50 },
    }
    stream.accept(terminal)
    stream.accept(terminal)
    stream.finish({ status: 'completed' })
    expect(stream.usage()).toEqual({
      status: 'known', usedTokens: 85, windowTokens: 100, percentage: 85,
      estimated: false, critical: true, excludesSubagents: true, breakdown: [],
    })
    expect(events.filter(event => event.type === 'context-usage-updated')).toHaveLength(1)
    expect(events.filter(event => event.type === 'message-delta')).toMatchObject([{ delta: '完整的答复' }])
    expect(events.at(-1)).toMatchObject({ type: 'turn-completed', contextUsage: stream.usage() })
  })

  it('uses the selected model window for synchronous replies that arrive before the send receipt', () => {
    const { stream } = fixture('codex', userMessage, 1000)
    expect(stream.usage()).toEqual({ status: 'window-only', windowTokens: 1000, reason: 'before-first-reply' })
    stream.accept({ ...scope, type: 'turn-completed', usage: { totalTokens: 600 } })
    stream.finish({ status: 'completed' })
    expect(stream.usage()).toMatchObject({
      status: 'known', windowTokens: 1000, usedTokens: 600, percentage: 60, excludesSubagents: true,
    })
    const other = fixture('dsh', userMessage, 900).stream
    other.finish({ status: 'completed' })
    expect(other.usage()).toEqual({ status: 'window-only', windowTokens: 900, reason: 'usage-unreported' })
  })

  it('does not invent a window or turn a missing usage value into a zero', () => {
    const { stream } = fixture('dsh')
    stream.accept({ ...scope, type: 'usage', usage: { totalTokens: 321 } })
    expect(stream.usage().status).toBe('unknown')
    stream.finish({ status: 'completed' })
    expect(stream.usage()).toEqual({ status: 'unknown', reason: 'provider-unreported' })
    const other = fixture('claude').stream
    other.accept({ ...scope, type: 'usage', usage: { contextWindowTokens: 100, totalTokens: 0, inputTokens: NaN } })
    expect(other.usage()).toEqual({ status: 'window-only', windowTokens: 100, reason: 'usage-unreported' })
    other.accept({ ...scope, type: 'usage', usage: { inputTokens: 60, outputTokens: 2 } })
    expect(other.usage()).toMatchObject({ status: 'known', usedTokens: 62, windowTokens: 100, percentage: 62 })
    expect(other.usage()).not.toHaveProperty('excludesSubagents')
  })

  it('flushes partial text on stop, closes running tools and rejects reentrant or late completion', () => {
    const { stream, events, delta, listener } = fixture()
    stream.accept({ ...scope, type: 'action-started', actionId: 'run', title: '读取', actionType: 'read' })
    delta('没说完')
    listener.mockImplementation(event => {
      if (event.type === 'message-delta') stream.finish({ status: 'completed' })
    })
    stream.finish({ status: 'stopped', reason: 'user-stopped' })
    vi.runAllTimers()
    const partial = stream.messages().find(message => message.role === 'assistant')
    expect(partial).toMatchObject({ content: '没说完', status: 'stopped', stopReason: 'user-stopped', hasProgress: true })
    expect(stream.messages()[1].activity?.status).toBe('stopped')
    expect(events.at(-1)).toMatchObject({ type: 'turn-stopped', partialMessageId: partial?.messageId, hasProgress: true })
    expect(events.filter(event => event.type === 'turn-completed')).toHaveLength(0)
  })

  it('revokes queued and later events on account switch or disposal, including inside a flush', () => {
    for (const revoke of ['switch', 'dispose', 'reentrant'] as const) {
      const { stream, events, delta, listener, switchAccount } = fixture()
      delta('思考', 'reasoning')
      delta('回答')
      if (revoke === 'dispose') stream.dispose()
      if (revoke === 'switch') switchAccount()
      if (revoke === 'reentrant') listener.mockImplementation(switchAccount)
      vi.advanceTimersByTime(50)
      delta('晚到')
      stream.finish(disconnected)
      vi.runAllTimers()
      expect(events.map(event => event.type)).toEqual(revoke === 'reentrant' ? ['turn-started', 'reasoning-delta'] : ['turn-started'])
    }
  })

  it('does not duplicate a partially streamed final Codex message after earlier commentary', () => {
    const { stream, delta, events } = fixture()
    delta('先查一下。')
    vi.advanceTimersByTime(50)
    delta('已经')
    stream.accept({ ...scope, type: 'turn-completed', text: '已经完成。' })
    stream.finish({ status: 'completed' })
    expect(stream.messages().at(-1)?.content).toBe('先查一下。已经完成。')
    expect(events.filter(event => event.type === 'message-delta').map(event => event.delta).join('')).toBe('先查一下。已经完成。')
  })

  it('keeps unfinished credential values private across separate batch windows', () => {
    const { stream, delta, events } = fixture()
    delta('结果 sk-part')
    delta('password=my-pri', 'reasoning')
    vi.advanceTimersByTime(50)
    expect(JSON.stringify([events, stream.messages()])).not.toMatch(/sk-part|my-pri/)
    delta('ial-private-key 结束')
    delta('vate-pass', 'reasoning')
    vi.advanceTimersByTime(50)
    stream.finish({ status: 'completed' })
    expect(stream.messages().map(message => message.content)).toContain('结果 [REDACTED] 结束')
    expect(stream.messages().map(message => message.content)).toContain('password=[REDACTED]')
    expect(JSON.stringify([events, stream.messages()])).not.toMatch(/sk-part|ial-private|my-pri|vate-pass/)
  })

  it('cannot reassemble a credential even when a batch ends inside its marker', () => {
    for (const value of ['sk-private-credential', 'Bearer private-credential', 'password=private-credential']) {
      for (let offset = 1; offset < value.length; offset++) {
        const { stream, delta, events } = fixture()
        delta(value.slice(0, offset))
        vi.advanceTimersByTime(50)
        delta(value.slice(offset))
        stream.finish({ status: 'completed' })
        const display = events.filter(event => event.type === 'message-delta').map(event => event.delta).join('')
        expect(display).not.toContain('private-credential')
        expect(display).toContain('[REDACTED]')
        expect(stream.messages().at(-1)?.content).toBe(display)
      }
    }
  })

  it('never exposes private fields of caller records or native tool payloads with random inputs', () => {
    fc.assert(fc.property(fc.string({ maxLength: 60 }), suffix => {
      const secret = 'private-marker-' + suffix
      const user = { ...userMessage, accessToken: secret, attachments: [{
        attachmentId: 'attachment', kind: 'text' as const, name: '示例', sizeBytes: 3, path: secret,
      }] }
      const { stream, events } = fixture('dsh', user)
      const action = { ...scope, actionId: secret, actionType: 'command', title: '执行命令' }
      stream.accept({ ...action, type: 'action-started', arguments: { command: 'git status', env: { secret } } })
      stream.accept({ ...action, type: 'action-completed', status: 'completed', output: { hidden: secret } })
      stream.finish({ status: 'completed' })
      expect(JSON.stringify([stream.messages(), events])).not.toContain('private-marker-')
      expect(stream.messages()[0].attachments?.[0]).toEqual({ attachmentId: 'attachment', kind: 'text', name: '示例', sizeBytes: 3 })
    }))
  })

  it('deduplicates the final reply across random delta sizes and refresh intervals', () => {
    fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom('甲', '乙', '丙', '🙂'), fc.integer({ min: 0, max: 80 })), {
      minLength: 1, maxLength: 32,
    }), chunks => {
      const { stream, events, delta } = fixture()
      for (const [part, ms] of chunks) {
        delta(part)
        vi.advanceTimersByTime(ms)
      }
      const text = chunks.map(([part]) => part).join('') + '。'
      stream.accept({ ...scope, type: 'turn-completed', text })
      stream.finish({ status: 'completed' })
      expect(stream.messages().at(-1)?.content).toBe(text)
      expect(events.filter(event => event.type === 'message-delta').map(event => event.delta).join('')).toBe(text)
      expect(vi.getTimerCount()).toBe(0)
    }))
  })

  it('omits raw structured tool internals, redacts display fields and bounds long output', () => {
    const { events, stream, delta } = fixture('claude', { ...userMessage, content: 'password=my-private-pass' })
    const action = { ...scope, actionId: 'private-id', actionType: 'command', title: '运行', toolName: 'Bash' }
    stream.accept({ ...action, type: 'action-started', arguments: { command: 'print --token private-value', hidden: 'do-not-serialize' } })
    stream.accept({ ...action, type: 'action-completed', status: 'completed', output: 'api_key=secret-key ' + 'x'.repeat(200_000) })
    delta('sk-part')
    delta('ial-private-key')
    stream.finish(disconnected)
    const display = JSON.stringify([events, stream.messages()])
    expect(display).not.toMatch(/private-value|secret-key|partial-private|my-private-pass|do-not-serialize|private-id/)
    expect(display.length).toBeLessThan(100_000)
    expect(stream.messages()[1].activity?.outputTruncated).toBe(true)
  })

  it('marks only the running step the customer is being asked about', () => {
    const { stream, events } = fixture('claude')
    const action = { ...scope, actionType: 'command', toolName: 'Bash' }
    function waiting() {
      return stream.messages().filter(message => message.activity?.awaitingApproval).map(message => message.activity?.label)
    }
    stream.accept({ ...action, type: 'action-started', actionId: 'one', title: 'Bash: 看一眼' })
    stream.awaitApproval('one')
    expect(waiting()).toEqual(['看一眼'])
    expect(events.at(-1)).toMatchObject({ type: 'tool-activity', message: { activity: { awaitingApproval: true } } })
    stream.awaitApproval('two')
    expect(waiting()).toEqual([])
    stream.accept({ ...action, type: 'action-started', actionId: 'two', title: '第二步' })
    expect(waiting()).toEqual(['第二步'])
    stream.accept({ ...action, type: 'action-completed', actionId: 'two', status: 'completed' })
    expect(waiting()).toEqual([])
    stream.awaitApproval('one')
    stream.finish({ status: 'stopped', reason: 'user-stopped' })
    expect(waiting()).toEqual([])
    expect(JSON.stringify(events.filter(event => event.type === 'tool-activity').at(-1))).not.toContain('awaitingApproval')
  })
})
