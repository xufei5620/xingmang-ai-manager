import { describe, expect, it } from 'vitest'
import type { ChatConversationDetail, ChatErrorCode, ChatMessageRecord } from '../../../core/index'
import type { OutgoingMessage } from '../../pages/conversation/ConversationPage'
import { createFakeConversation, createFakeMessage } from '../fake-bridge'
import { decideTakeUp } from './take-up'

const asked = createFakeMessage('m1', 't1', 'user', '把首页改成蓝色')

function stopped(change: Partial<ChatMessageRecord>, detail: Partial<ChatConversationDetail> = {}) {
  return createFakeConversation('a', { messages: [asked, { ...createFakeMessage('m2', 't1', 'assistant', ''), status: 'failed', ...change }], ...detail })
}

function failed(code: ChatErrorCode, hasProgress: boolean) {
  return stopped({ failure: { code, customerMessage: '出错了', retryable: true }, hasProgress })
}

function outgoing(status: OutgoingMessage['status']): OutgoingMessage {
  return { text: '再加一个按钮', attachments: [], status }
}

describe('taking up a conversation that was cut off', () => {
  it('sends the same words again only when nothing had been done, and says continue otherwise', () => {
    expect(decideTakeUp({ detail: failed('NETWORK_ERROR', false) })).toEqual({ kind: 'retry', turnId: 't1' })
    expect(decideTakeUp({ detail: failed('NETWORK_ERROR', true) })).toEqual({ kind: 'continue' })
    expect(decideTakeUp({ detail: stopped({ status: 'stopped', stopReason: 'user-stopped', hasProgress: false }) })).toEqual({ kind: 'retry', turnId: 't1' })
    expect(decideTakeUp({ detail: stopped({ status: 'stopped', stopReason: 'user-stopped' }) })).toEqual({ kind: 'continue' })
  })

  it('leaves it to the card in the conversation when something else has to happen first', () => {
    for (const code of ['TOOL_NOT_INSTALLED', 'UNAUTHENTICATED', 'MODEL_UNAVAILABLE', 'CONTEXT_FULL', 'ATTACHMENT_LIMIT_EXCEEDED', 'SEND_UNCONFIRMED'] as const) {
      expect(decideTakeUp({ detail: failed(code, false) }), code).toEqual({ kind: 'look' })
    }
    expect(decideTakeUp({ detail: failed('INSUFFICIENT_BALANCE', false) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: failed('INSUFFICIENT_BALANCE', false), rechargedBalanceLabel: '￥10.00' })).toEqual({ kind: 'retry', turnId: 't1' })
    expect(decideTakeUp({ detail: failed('INSUFFICIENT_BALANCE', true), rechargedBalanceLabel: '￥10.00' })).toEqual({ kind: 'continue' })
  })

  it.each(['CHAT_ALLOWANCE_LIMIT', 'SUBSCRIPTION_LIMIT', 'MODEL_TEMPORARILY_UNAVAILABLE'] as const)('only opens the conversation for %s before or after work', code => {
    for (const progress of [false, true]) {
      expect(decideTakeUp({ detail: failed(code, progress) }, progress)).toEqual({ kind: 'look' })
    }
    const blocked = outgoing({ kind: 'blocked', code })
    expect(decideTakeUp({ detail: failed('NETWORK_ERROR', true), outgoing: blocked })).toEqual({ kind: 'look' })
  })

  it('does not repeat a request that needs a reinstall', () => {
    const failure = { code: 'PROVIDER_UNAVAILABLE', customerMessage: '请在星芒里重新安装 Codex。', retryable: false } as const
    expect(decideTakeUp({ detail: stopped({ failure, hasProgress: true }) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: createFakeConversation('a'), outgoing: outgoing({ kind: 'blocked', ...failure }) })).toEqual({ kind: 'look' })
  })

  it('does not send a request again by itself once it had left, because that may charge twice', () => {
    const failure = { code: 'NETWORK_ERROR' as const, customerMessage: '出错了', retryable: true }
    expect(decideTakeUp({ detail: stopped({ failure, hasProgress: false, requestSent: true }) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: stopped({ failure, hasProgress: false, requestSent: false }) })).toEqual({ kind: 'retry', turnId: 't1' })
    expect(decideTakeUp({ detail: stopped({ failure, hasProgress: true, requestSent: true }) })).toEqual({ kind: 'continue' })
  })

  it('never says anything into a conversation that is busy, finished or not read yet', () => {
    expect(decideTakeUp({})).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: createFakeConversation('a', { messages: [asked], activeTurnId: 't1', runState: 'running' }) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: createFakeConversation('a', { messages: [asked, createFakeMessage('m2', 't1', 'assistant', '做好了')] }) }, false)).toEqual({ kind: 'look' })
  })

  it('sends a message that never left with its own number, and never one whose fate is unknown', () => {
    const detail = createFakeConversation('a')
    expect(decideTakeUp({ detail, outgoing: outgoing({ kind: 'unsent' }) })).toEqual({ kind: 'resend' })
    expect(decideTakeUp({ detail, outgoing: outgoing({ kind: 'blocked', code: 'NETWORK_ERROR' }) })).toEqual({ kind: 'resend' })
    expect(decideTakeUp({ detail, outgoing: outgoing({ kind: 'blocked', code: 'INSUFFICIENT_BALANCE' }) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail, outgoing: outgoing({ kind: 'sending' }) })).toEqual({ kind: 'look' })
  })

  it('only opens an empty history even when a restart or the work list reports progress', () => {
    const detail = createFakeConversation('a', { messages: [], lastStopReason: 'app-restarted', lastStopHasProgress: true, lastStopRequestSent: true })
    expect(decideTakeUp({ detail })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail }, true)).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: { ...detail, lastStopReason: null } }, true)).toEqual({ kind: 'look' })
  })

  it('requires work in the transcript when a restored ending inherits the anti-replay flag', () => {
    const afterRestart = { lastStopReason: 'network-disconnected' as const, lastStopHasProgress: true, lastStopRequestSent: true }
    const end = { status: 'stopped' as const, stopReason: 'app-restarted' as const, hasProgress: true, requestSent: true }
    expect(decideTakeUp({ detail: stopped(end, afterRestart) }, true)).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: stopped({ ...end, content: '  ' }, afterRestart) }, true)).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: stopped({ ...end, content: '先写提纲' }, afterRestart) }, true)).toEqual({ kind: 'continue' })
    expect(decideTakeUp({ detail: stopped({ ...end, role: 'reasoning', content: '先看需求' }, afterRestart) }, true)).toEqual({ kind: 'continue' })
  })

  it('does not mistake a lost reason or an unconfirmed dispatch for work that can be continued', () => {
    const unclear = stopped({ hasProgress: true, requestSent: true })
    expect(decideTakeUp({ detail: unclear }, true)).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: stopped({ status: 'stopped', hasProgress: true }) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: failed('SEND_UNCONFIRMED', true) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: failed('BACKEND_GUARD_BLOCKED', true) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: unclear, outgoing: outgoing({ kind: 'blocked', code: 'ACCOUNT_SWITCHED' }) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: failed('NETWORK_ERROR', true), outgoing: outgoing({ kind: 'blocked', code: 'SEND_UNCONFIRMED' }) })).toEqual({ kind: 'look' })
  })

  it('does not use a previous answer as the missing turn or a local failure notice as an answer', () => {
    const answer = createFakeMessage('m2', 't1', 'assistant', '做好了')
    const end = { ...createFakeMessage('m3', 't2', 'system', ''), status: 'stopped' as const, stopReason: 'app-restarted' as const, hasProgress: true, requestSent: true }
    expect(decideTakeUp({ detail: createFakeConversation('a', { messages: [asked, answer, end] }) })).toEqual({ kind: 'look' })
    const failure = { code: 'NETWORK_ERROR' as const, customerMessage: '网络中断', retryable: true }
    const notice = { ...end, status: 'failed' as const, stopReason: 'network-disconnected' as const, failure }
    const question = { ...asked, turnId: 't2' }
    expect(decideTakeUp({ detail: createFakeConversation('a', { messages: [question, notice] }) })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: createFakeConversation('a', { messages: [question, { ...answer, turnId: 't2' }, notice] }) })).toEqual({ kind: 'continue' })
  })

  it('asks for the words again after a restart when nothing had been done and they are gone', () => {
    const detail = createFakeConversation('a', { messages: [] })
    expect(decideTakeUp({ detail }, false)).toEqual({ kind: 'retype' })
    expect(decideTakeUp({ detail: { ...detail, lastStopReason: 'network-disconnected', lastStopHasProgress: false } })).toEqual({ kind: 'retype' })
    expect(decideTakeUp({ detail: { ...detail, lastStopReason: 'context-full', lastStopHasProgress: false } })).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail: { ...detail, lastStopRequestSent: true } }, false)).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail }, true)).toEqual({ kind: 'look' })
    expect(decideTakeUp({ detail })).toEqual({ kind: 'look' })
  })
})
