import { describe, expect, it } from 'vitest'
import type { ChatErrorCode } from '../../../core/chat-contract'
import { describeRecharged, describeStop } from './stop-notice'

function buttons(code: ChatErrorCode, hasProgress: boolean): ReadonlyArray<string> {
  return describeStop({ code, hasProgress, providerName: 'Codex' }).actions.map(({ id }) => id)
}

describe('why an answer stopped', () => {
  const occupied = { code: 'CONVERSATION_IN_USE', providerName: 'Codex', hasProgress: false, unsent: true } as const

  it('offers to start over only when nothing was done yet', () => {
    for (const code of ['PROVIDER_RESPONSE_FAILED', 'PROVIDER_UNAVAILABLE', 'NETWORK_ERROR', 'APP_RESTARTED', 'TOOL_EXITED', 'UNSUPPORTED'] as const) {
      expect(buttons(code, false), code).toEqual(['retry'])
      expect(buttons(code, true), code).toEqual(['continue'])
    }
    expect(describeRecharged('$1.00', true).actions[0]?.id).toBe('continue')
  })

  it('never offers to resend when it is unknown whether the message arrived', () => {
    expect(buttons('SEND_UNCONFIRMED', false)).toEqual([])
    expect(buttons('SEND_UNCONFIRMED', true)).toEqual([])
  })

  it('only offers to fork an unsent message in a standalone Codex conversation', () => {
    expect(describeStop({ ...occupied, canFork: true })).toMatchObject({
      title: '这段对话正在 Codex 里打开着',
      detail: '完全退出 Codex 后可以重试，也可以接着这些内容新开一条',
      actions: [
        { id: 'fork', label: '新开一条接着聊', primary: true },
        { id: 'retry', label: '重试', primary: false },
      ],
    })
  })

  it('offers only retry for an unsent message when Codex occupies a coding cell', () => {
    expect(describeStop({ ...occupied, canFork: false })).toMatchObject({
      title: '这段对话正在 Codex 里打开着',
      detail: '完全退出 Codex 后可以重试',
      actions: [{ id: 'retry', label: '重试', primary: true }],
    })
  })

  it('shows no actions for an occupied conversation when busy or after delivery or progress', () => {
    expect(describeStop(occupied).actions).toEqual([])
    for (const canFork of [false, true]) {
      for (const change of [{ unsent: false }, { requestSent: true }, { hasProgress: true }]) {
        expect(describeStop({ ...occupied, canFork, ...change })).toMatchObject({ title: '这段对话正在 Codex 里打开着', actions: [] })
      }
    }
    expect(buttons('CONVERSATION_IN_USE', false)).toEqual([])
  })

  it('only offers a new conversation once this one no longer fits', () => {
    for (const hasProgress of [true, false]) expect(buttons('ATTACHMENT_LIMIT_EXCEEDED', hasProgress)).toEqual(['new-conversation'])
  })

  it('goes by the stop reason when there is no error code', () => {
    expect(describeStop({ reason: 'insufficient-balance', hasProgress: true, providerName: 'Codex' }).title).toBe('余额不足')
    expect(describeStop({ reason: 'tool-exited', hasProgress: true, providerName: 'Codex' }).detail).toBe('Codex 已退出，未完成的部分需要手动继续')
  })

  it('never shows an error code to the customer', () => {
    const codes: ReadonlyArray<ChatErrorCode> = ['INVALID_INPUT', 'TURN_MISMATCH', 'MODEL_UNAVAILABLE', 'CONTEXT_FULL', 'ATTACHMENT_LIMIT_EXCEEDED', 'UNAUTHENTICATED']
    for (const code of codes) {
      const { title, detail = '' } = describeStop({ code, hasProgress: false, providerName: 'Codex' })
      expect(`${title}${detail}`).not.toMatch(/[A-Z]{3,}|_/)
    }
  })

  it('repeats what the app said about a message that never left, and only then', () => {
    const cause = { code: 'NETWORK_ERROR', providerName: 'Codex', hasProgress: false, customerMessage: '网络断了，没有发出去。连上网后再试。' } as const
    expect(describeStop({ ...cause, unsent: true })).toMatchObject({ title: '网络连接已断开', detail: cause.customerMessage })
    expect(describeStop(cause).detail).toBeUndefined()
  })

  it('warns about a second charge only where trying again is offered', () => {
    const cause = { code: 'NETWORK_ERROR', providerName: 'Codex', requestSent: true } as const
    expect(describeStop({ ...cause, hasProgress: false }).detail).toBe('重试可能再次扣费')
    expect(describeStop({ ...cause, hasProgress: true }).detail).not.toContain('扣费')
    expect(describeStop({ ...cause, requestSent: undefined, hasProgress: false }).detail).toBeUndefined()
  })
})
