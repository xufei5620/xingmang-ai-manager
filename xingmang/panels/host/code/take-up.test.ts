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

  it('asks for the words again after a restart when nothing had been done and they are gone', () => {
    const detail = createFakeConversation('a', { messages: [] })
    expect(decideTakeUp({ detail }, false)).toEqual({ kind: 'retype' })
    expect(decideTakeUp({ detail: { ...detail, lastStopReason: 'network-disconnected', lastStopHasProgress: false } })).toEqual({ kind: 'retype' })
    expect(decideTakeUp({ detail }, true)).toEqual({ kind: 'continue' })
    expect(decideTakeUp({ detail })).toEqual({ kind: 'continue' })
  })
})
