import { describe, expect, it } from 'vitest'
import type { ChatErrorCode } from '../../../core/chat-contract'
import { describeRecharged, describeStop } from './stop-notice'

function buttons(code: ChatErrorCode, hasProgress: boolean): ReadonlyArray<string> {
  return describeStop({ code, hasProgress, providerName: 'Codex' }).actions.map(({ id }) => id)
}

describe('why an answer stopped', () => {
  it('offers a top-up only for wallet failures and never replays completed work', () => {
    const cause = { providerName: 'Codex', hasProgress: false, requestSent: true }
    expect(buttons('INSUFFICIENT_BALANCE', false)).toEqual(['recharge'])
    const key = describeStop({ ...cause, code: 'CHAT_KEY_LIMIT' })
    expect(key.title).toContain('对话密钥')
    expect(key.detail).toContain('改额度')
    const named = describeStop({ ...cause, code: 'CHAT_KEY_LIMIT', customerMessage: '对话密钥（尾号 X7a9）的额度上限已用完，请调高上限。' })
    expect(named.title).toContain('尾号 X7a9')
    const untrusted = describeStop({ ...cause, code: 'CHAT_KEY_LIMIT', customerMessage: 'private account details' })
    expect(JSON.stringify(untrusted)).not.toContain('private')
    const subscription = describeStop({ ...cause, code: 'SUBSCRIPTION_LIMIT' })
    expect(subscription.title).toContain('订阅额度')
    const model = describeStop({ ...cause, code: 'MODEL_TEMPORARILY_UNAVAILABLE' })
    expect(model.title).toBe('这个模型暂时用不了，换一个模型试试')
    expect(model.actions.map(action => action.label)).toEqual(['更换模型', '重试'])
    expect(model.detail).toContain('重试可能再次扣费')
    for (const code of ['CHAT_KEY_LIMIT', 'SUBSCRIPTION_LIMIT', 'MODEL_TEMPORARILY_UNAVAILABLE'] as const) {
      expect(JSON.stringify(describeStop({ ...cause, code }))).not.toMatch(/余额不足|充值|recharge/)
      expect(buttons(code, true)).not.toContain('retry')
    }
  })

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
