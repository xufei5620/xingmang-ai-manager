import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import { startClaudeLoopbackGateway } from './claude/loopback-gateway'
import { startCodexLoopbackGateway } from './codex/loopback-gateway'
import { startDeepSeekLoopbackGateway } from './deepseek/loopback-gateway'
import { createLoopbackTurnGate } from './loopback-turn-gate'
import { restoreQuotaFailure, toStoredQuotaFailure } from './types'
import {
  CHAT_INTERACTION_MODES,
  CHAT_PERMISSION_MODES,
  CHAT_QUESTION_LIMITS,
  type ChatErrorCode as CoreChatErrorCode,
  type ChatInteractionMode as CoreChatInteractionMode,
  type ChatInteractionModeSupport as CoreChatInteractionModeSupport,
  type ChatMessageAttachmentInput as CoreChatMessageAttachmentInput,
  type ChatPermissionMode as CoreChatPermissionMode,
  type ChatPermissionSupport as CoreChatPermissionSupport,
  type ChatQuestionItem as CoreChatQuestionItem,
  type ChatQuestionOption as CoreChatQuestionOption,
} from '../../xingmang/core/chat-contract'
import type {
  UiActionHint as CoreUiActionHint,
  UiDomainError as CoreUiDomainError,
  UiResult as CoreUiResult,
  UiUnsubscribe as CoreUiUnsubscribe,
} from '../../xingmang/core/common'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  DEFAULT_UNCONSTRAINED_WRITE_WARNING,
  NATIVE_CHAT_APPROVAL_DECISIONS,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NATIVE_CHAT_EVENT_TYPES,
  NATIVE_CHAT_GUARD_MESSAGES,
  NATIVE_CHAT_INTERACTION_MODES,
  NATIVE_CHAT_PERMISSION_MODES,
  NATIVE_CHAT_QUESTION_LIMITS,
  NativeChatAdapterError,
  createNativeChatGuard,
  isChatErrorCode,
  mapErrorToNativeChatError,
  mapToChatErrorCode,
  normalizeNativeChatProviderOptions,
  normalizeNativeChatTokenUsage,
  resolveNativeChatPermissionMode,
  toChatUiError,
  type ChatErrorCode,
  type ChatInteractionMode,
  type ChatInteractionModeSupport,
  type ChatMessageAttachmentInput,
  type ChatPermissionMode,
  type ChatPermissionSupport,
  type ChatQuestionItem,
  type ChatQuestionOption,
  type NativeChatAdapterEvent,
  type NativeChatApprovalDecision,
  type NativeChatGuardEvent,
  type NativeChatPermissionBoundaryEntry,
  type UiActionHint,
  type UiDomainError,
  type UiResult,
  type UiUnsubscribe,
} from './index'
import {
  createFakeNativeChatAdapter,
  type FakeNativeChatAdapter,
} from './fake-adapter.test-support'

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : never

const _verifyChatErrorCodeParity: AssertEqual<ChatErrorCode, CoreChatErrorCode> = true
const _verifyPermissionModeParity: AssertEqual<ChatPermissionMode, CoreChatPermissionMode> = true
const _verifyPermissionSupportParity: AssertEqual<ChatPermissionSupport, CoreChatPermissionSupport> = true
const _verifyInteractionModeParity: AssertEqual<ChatInteractionMode, CoreChatInteractionMode> = true
const _verifyInteractionSupportParity: AssertEqual<ChatInteractionModeSupport, CoreChatInteractionModeSupport> = true
const _verifyAttachmentParity: AssertEqual<ChatMessageAttachmentInput, CoreChatMessageAttachmentInput> = true
const _verifyActionHintParity: AssertEqual<UiActionHint, CoreUiActionHint> = true
const _verifyDomainErrorParity: AssertEqual<UiDomainError<ChatErrorCode>, CoreUiDomainError<CoreChatErrorCode>> = true
const _verifyUiResultParity: AssertEqual<UiResult<string, ChatErrorCode>, CoreUiResult<string, CoreChatErrorCode>> = true
const _verifyUnsubscribeParity: AssertEqual<UiUnsubscribe, CoreUiUnsubscribe> = true
const _verifyQuestionOptionParity: AssertEqual<ChatQuestionOption, CoreChatQuestionOption> = true
const _verifyQuestionItemParity: AssertEqual<ChatQuestionItem, CoreChatQuestionItem> = true
void [
  _verifyChatErrorCodeParity,
  _verifyPermissionModeParity,
  _verifyPermissionSupportParity,
  _verifyInteractionModeParity,
  _verifyInteractionSupportParity,
  _verifyAttachmentParity,
  _verifyActionHintParity,
  _verifyDomainErrorParity,
  _verifyUiResultParity,
  _verifyUnsubscribeParity,
  _verifyQuestionOptionParity,
  _verifyQuestionItemParity,
]

const trackedAdapters: FakeNativeChatAdapter[] = []

function makeAdapter(config?: Parameters<typeof createFakeNativeChatAdapter>[0]): FakeNativeChatAdapter {
  const adapter = createFakeNativeChatAdapter(config)
  trackedAdapters.push(adapter)
  return adapter
}

afterEach(() => {
  while (trackedAdapters.length > 0) {
    trackedAdapters.pop()!.disposeTimers()
  }
})

describe('electron/native-chat shared contract, guard, and fake adapter', () => {
  it('preserves only the fixed invalid-key message when normalizing a tool error again', () => {
    const invalid = mapErrorToNativeChatError({ statusCode: 401 })
    expect(invalid).toMatchObject({
      code: 'TOOL_NOT_CONFIGURED', customerMessage: relayQuotaFailureMessages.keyInvalid, actionHint: 'retry',
    })
    expect(mapErrorToNativeChatError(invalid)).toEqual(invalid)
    expect(toChatUiError(invalid).customerMessage).toBe('当前账号的密钥已失效，重新发送时会重新核对密钥')
    const generic = mapErrorToNativeChatError({ code: 'TOOL_NOT_CONFIGURED' })
    expect(generic).toMatchObject({
      customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_CONFIGURED, actionHint: 'configure-tool',
    })
    expect(mapErrorToNativeChatError({ ...generic, customerMessage: invalid.customerMessage + ' private-detail' })).toEqual(generic)
    expect(mapErrorToNativeChatError({ ...invalid, message: 'provider: invalid api key', statusCode: 401 }).code)
      .toBe('MODEL_TEMPORARILY_UNAVAILABLE')
  })

  it.each(['codex', 'deepseek', 'claude'])('keeps bare 401s out of quota receipts in the %s gateway', async provider => {
    const turnGate = createLoopbackTurnGate()
    turnGate.openTurn('bare-401')
    const fetchImpl = vi.fn<typeof fetch>()
    const resolveUpstream = async () => ({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture-only' })
    const options = { turnGate, allowLoopbackUpstream: true, fetchImpl }
    const quotaContext = { siteId: 'xm' } as const
    const gateway = provider === 'codex' ? await startCodexLoopbackGateway({ ...options, resolveUpstream })
      : provider === 'deepseek' ? await startDeepSeekLoopbackGateway({ ...options, resolveUpstream })
        : await startClaudeLoopbackGateway({ ...options, resolveCredentials: resolveUpstream, getQuotaContext: () => quotaContext })
    const route = provider === 'codex' ? '/responses' : provider === 'deepseek' ? '/chat/completions' : '/v1/messages'
    try {
      const marker = 'Upstream returned HTTP 401'
      for (const body of ['', ' \r\n\t', marker, ' '.repeat(513) + marker]) {
        fetchImpl.mockResolvedValueOnce(new Response(body, { status: 401 }))
        const response = await fetch(gateway.baseUrl + route, {
          method: 'POST', headers: { Authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json' }, body: '{}',
        })
        await response.text()
        expect(response.status).toBe(401)
        const recorded = 'getLastUpstreamError' in gateway
          ? gateway.getLastUpstreamError() : gateway.getLastObservedFailure('message')
        expect(recorded?.statusCode).toBe(401)
        const failure = mapErrorToNativeChatError(recorded && 'detail' in recorded
          ? new NativeChatAdapterError(recorded.code, recorded.detail, { statusCode: recorded.statusCode })
          : recorded, { quotaContext })
        if (body.trim()) {
          expect(failure.code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
        } else {
          expect.soft(failure).toMatchObject({ code: 'TOOL_NOT_CONFIGURED', retryable: false, actionHint: 'retry' })
          expect.soft(mapErrorToNativeChatError(failure).customerMessage).toBe(relayQuotaFailureMessages.keyInvalid)
          expect.soft(toStoredQuotaFailure(failure)).toBeUndefined()
        }
      }
      expect(fetchImpl).toHaveBeenCalledTimes(4)
    } finally {
      await gateway.close()
    }
  })

  it('round-trips only quota choices and a safe display tail, never the relay reply', () => {
    for (const [siteId, error] of [
      ['api', { type: 'billing_error', message: 'api key 5小时限额已用完' }],
      ['api', { type: 'billing_error', message: 'daily usage limit exceeded' }],
      ['xm', { message: 'token quota is not enough, token remain quota: private-detail' }],
      ['xm', { message: '订阅额度不足或未配置订阅: no active subscription' }],
      ['xm', { message: '订阅额度已用完' }],
      ['xm', { message: '用户额度不足' }],
      ['api', { code: 'insufficient_quota' }],
    ] as const) {
      const failure = mapErrorToNativeChatError({ statusCode: 403, error }, { quotaContext: { siteId, keyTail: 'aB29' } })
      const stored = toStoredQuotaFailure(failure)
      expect(stored).toBeDefined()
      expect(JSON.stringify(stored)).not.toMatch(/customerMessage|private|billing_error|充值/)
      expect(restoreQuotaFailure(stored)).toEqual(failure)
    }
    for (const bad of [null, 'INSUFFICIENT_BALANCE', [], { code: 'UNAUTHENTICATED' },
      { code: 'INSUFFICIENT_BALANCE', reason: 'inactive' }, { code: 'SUBSCRIPTION_LIMIT', keyTail: 'aB29' },
      { code: 'CHAT_ALLOWANCE_LIMIT', keyTail: 'private-detail' }, { code: 'CHAT_ALLOWANCE_LIMIT', reason: 'arbitrary' },
      { code: 'INSUFFICIENT_BALANCE', message: 'private-detail' }]) {
      expect(restoreQuotaFailure(bad)).toBeUndefined()
    }
  })

  it.each([
    ['api', 403, { code: 'INSUFFICIENT_BALANCE', message: 'API key 额度已用完' }],
    ['xm', 403, { code: 'pre_consume_token_quota_failed', message: '用户额度不足, 剩余额度: 0' }],
    ['api', 403, { code: 'INSUFFICIENT_BALANCE', message: 'daily usage limit exceeded' }],
    ['api', 403, { code: 'API_KEY_QUOTA_EXHAUSTED', message: 'Insufficient account balance' }],
    ['api', 403, { type: 'billing_error', code: 'API_KEY_QUOTA_EXHAUSTED', message: 'insufficient balance' }],
    ['api', 401, { type: 'billing_error', message: 'insufficient balance' }],
    ['api', 429, { type: 'billing_error', message: 'insufficient balance' }],
    ['api', 200, { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance', type: 'new_api_error' }],
    ['api', 403, { type: 'API_KEY_QUOTA_EXHAUSTED', code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }],
    ['xm', 403, { type: 'pre_consume_token_quota_failed', code: 'insufficient_user_quota', message: '用户额度不足' }],
    ['xm', 403, { code: 'insufficient_user_quota', message: '用户额度不足, token quota is not enough' }],
    ['xm', 403, { code: 'insufficient_user_quota', message: '用户额度不足, API_KEY_QUOTA_EXHAUSTED' }],
    ['xm', 403, { code: 'insufficient_user_quota', message: '预扣费额度失败, pre_consume_token_quota_failed' }],
    ['xm', 403, { type: 'new_api_error', message: '用户额度不足, 来自上游' }],
    ['xm', 403, { type: 'new_api_error', code: 'insufficient_quota', message: '用户额度不足' }],
    ['xm', 403, { type: 'new_api_error', message: 'user quota is not enough' }],
    ['xm', 403, { type: 'new_api_error', message: '用户额度不足, 订阅额度不足' }],
    ['xm', 403, { type: 'new_api_error', message: '预扣费额度失败, API_KEY_QUOTA_EXHAUSTED' }],
    ['xm', 403, { code: 'insufficient_user_quota', message: '用户额度不足, 订阅额度不足' }],
    ['xm', 403, { message: '用户额度不足, 剩余额度: 0' }],
    ['api', 403, { message: 'Insufficient account balance' }],
    ['api', 403, { code: 'INSUFFICIENT_BALANCE' }],
    ['api', 403, { message: 'INSUFFICIENT_BALANCE Insufficient account balance' }],
    ['xm', 403, { message: 'insufficient_user_quota 用户额度不足' }],
    ['xm', 403, { code: 'insufficient_quota', message: '上游服务返回：用户额度不足' }],
    ['api', 403, { code: 'insufficient_quota', message: 'Upstream provider error: insufficient account balance' }],
    ['api', 403, { code: 'INSUFFICIENT_BALANCE', message: 'Provider quota exceeded' }],
    ['xm', 403, { code: 'insufficient_user_quota', message: '渠道错误：预扣费额度失败' }],
    ['xm', 200, { code: 'pre_consume_token_quota_failed', message: 'token quota is not enough' }],
    ['xm', 200, { code: 'insufficient_user_quota', message: '订阅额度不足或未配置订阅' }],
    ['xm', 200, { message: 'API key 额度已用完' }],
    ['api', 200, { message: 'Insufficient account balance' }],
  ] as const)('never attributes a conflicting or forwarded quota reply to the customer: %s %i %j', (siteId, statusCode, error) => {
    const result = mapErrorToNativeChatError({ statusCode, error }, { quotaContext: { siteId } })
    expect(result).toMatchObject({ code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry' })
    expect(mapErrorToNativeChatError(result)).toEqual(result)
  })

  it.each(['5小时', '每日', '每周', '每月'])('explains the %s reset without suggesting a change to the total cap', period => {
    const error = { type: 'billing_error', message: 'api key ' + period + '限额已用完' }
    const result = mapErrorToNativeChatError({ statusCode: 403, error }, { quotaContext: { siteId: 'api', keyTail: 'aB29' } })
    expect(result.code).toBe('CHAT_ALLOWANCE_LIMIT')
    expect(result.customerMessage).toContain(period)
    expect(result.customerMessage).toContain('恢复')
    expect(result.customerMessage).toContain('尾号 aB29')
    expect(result.customerMessage).not.toMatch(/改额度|调高|充值/)
    expect(result.actionHint).not.toBe('configure-tool')
    expect(mapErrorToNativeChatError(result)).toEqual(result)
  })

  it.each([
    ['订阅额度不足或未配置订阅: no active subscription', 'SUBSCRIPTION_LIMIT', '没有生效的订阅'],
    ['订阅额度不足或未配置订阅', 'SUBSCRIPTION_LIMIT', '检查订阅'],
    ['token quota is not enough, token remain quota: ＄0.001000, need quota: ＄0.050000', 'CHAT_ALLOWANCE_LIMIT', '剩余额度不足'],
  ])('keeps a refusal distinct from exhausting a limit: %s', (message, code, label) => {
    const result = mapErrorToNativeChatError({ statusCode: 403, error: { message } }, { quotaContext: { siteId: 'xm' } })
    expect(result.code).toBe(code)
    expect(result.customerMessage).toContain(label)
    if (code === 'SUBSCRIPTION_LIMIT') expect(result.customerMessage).toContain('调整扣费顺序')
    expect(result.customerMessage).not.toMatch(/用完|充值|0\.001000/)
    expect(mapErrorToNativeChatError(result)).toEqual(result)
  })

  it('keeps confirmed total key and subscription exhaustion actionable', () => {
    const key = mapErrorToNativeChatError({ statusCode: 429, error: { message: 'API key 额度已用完' } }, { quotaContext: { siteId: 'api' } })
    expect(key.customerMessage).toContain('改额度')
    const subscription = mapErrorToNativeChatError({ statusCode: 403, error: { message: '订阅额度已用完' } }, { quotaContext: { siteId: 'xm' } })
    expect(subscription.customerMessage).toContain('订阅额度已用完')
    expect(subscription.customerMessage).toContain('调整扣费顺序')
  })

  it.each([
    'insufficient_quota', 'insufficient quota', 'insufficient balance', 'usageLimitExceeded',
    'You exceeded your current quota, please check your plan and billing details.',
    'INSUFFICIENT  QUOTA', 'usage_limit_exceeded', 'Insufficient account balance',
    '单日请求数已达上限', '剩余额度: 0, 组织限额超出', 'model budget exhausted',
  ])('does not suggest a top-up when the xm refusal also quotes %s', hint => {
    for (const prefix of ['用户额度不足', '预扣费额度失败']) {
      for (const code of [undefined, 'insufficient_user_quota']) {
        const error = { type: 'new_api_error', code, message: prefix + ', ' + hint }
        const failure = mapErrorToNativeChatError({ statusCode: 403, type: 'error', error }, { quotaContext: { siteId: 'xm' } })
        expect(failure).toMatchObject({ code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry', retryable: true })
        expect(failure.customerMessage).not.toContain('充值')
      }
    }
  })

  it.each([
    [500, 'INVALID_API_KEY'], [502, 'invalid api key'], [503, 'API_KEY_EXPIRED'],
    [200, 'API_KEY_DISABLED'], [403, '上游返回：无效的令牌'], [401, 'provider: invalid api key'],
  ] as const)('does not send the customer to settings for an upstream credential error on HTTP %i (%s)', (statusCode, message) => {
    for (const siteId of ['xm', 'api'] as const) {
      const failure = mapErrorToNativeChatError({ statusCode, error: { message } }, { quotaContext: { siteId } })
      expect(failure).toMatchObject({ code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry' })
    }
  })

  it.each([
    '用户额度不足, 剩余额度: 0', '预扣费额度失败, 剩余额度: 0',
    '用户额度不足, 剩余额度: ＄0.000000 (request id: r1)',
    '预扣费额度失败, 用户剩余额度: ＄0.010000, 需要预扣费额度: ＄0.050000',
  ])(
    'recognizes the typed Claude wallet refusal without a code only on the matching site and status: %s', message => {
      const reply = { type: 'error', error: { type: 'new_api_error', message } }
      const quotaContext = { siteId: 'xm' } as const
      const failure = mapErrorToNativeChatError({ statusCode: 403, ...reply }, { quotaContext })
      expect(failure).toMatchObject({ code: 'INSUFFICIENT_BALANCE', actionHint: 'topup' })
      expect(mapErrorToNativeChatError(failure)).toEqual(failure)
      for (const [statusCode, context] of [
        [403, undefined], [403, { siteId: 'api' }], [403, { ...quotaContext, hasBalance: true }],
        [200, quotaContext], [401, quotaContext], [429, quotaContext], [undefined, quotaContext],
      ] as const) {
        expect(mapErrorToNativeChatError({ statusCode, ...reply }, { quotaContext: context })).toMatchObject({
          code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry',
        })
      }
    },
  )

  it.each([
    ['xm', 'insufficient_user_quota', '用户额度不足', 'pre_consume_token_quota_failed'],
    ['api', 'INSUFFICIENT_BALANCE', 'Insufficient account balance', 'API_KEY_QUOTA_EXHAUSTED'],
  ] as const)('rejects contradictory inner and outer quota types on %s', (siteId, code, message, keyType) => {
    for (const type of [keyType, 'subscription_quota_exceeded']) {
      for (const reply of [
        { type, error: { code, message } },
        { type: 'error', error: { code, message, type } },
      ]) {
        const failure = mapErrorToNativeChatError({ statusCode: 403, ...reply }, { quotaContext: { siteId } })
        expect(failure).toMatchObject({ code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry' })
      }
    }
  })

  it('does not lose conflicting origin evidence outside a nested error', () => {
    const quotaContext = { siteId: 'api' } as const
    for (const refusal of [
      { code: 'INSUFFICIENT_BALANCE' },
      { statusCode: 403, code: 'API_KEY_QUOTA_EXHAUSTED', error: { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' } },
      { statusCode: 403, code: 'INSUFFICIENT_BALANCE', error: { message: 'Insufficient account balance' } },
      { statusCode: 403, message: 'API key 额度已用完', error: { type: 'billing_error', message: 'insufficient balance' } },
      { statusCode: 403, type: 'upstream_error', error: { message: 'Insufficient account balance' } },
      { code: 'INSUFFICIENT_BALANCE', error: { message: '上游服务返回：用户额度不足' } },
      { statusCode: 403, message: 'third-party upstream: insufficient account balance' },
    ]) {
      expect(mapErrorToNativeChatError(refusal, { quotaContext }).code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
    }
  })

  it('does not infer exhaustion or accept a display tail from a relay prepayment error', () => {
    const error = { code: 'pre_consume_token_quota_failed', message: '对话密钥（尾号 ABCD）' }
    const failure = mapErrorToNativeChatError({ statusCode: 403, error }, { quotaContext: { siteId: 'xm' } })
    expect(failure.customerMessage).toContain('剩余额度不足')
    expect(failure.customerMessage).not.toMatch(/已用完|ABCD/)
  })

  it.each([
    ['xm', 403, { code: 'insufficient_user_quota', message: '用户额度不足, 剩余额度: 0' }, 'INSUFFICIENT_BALANCE'],
    ['xm', 403, { code: 'insufficient_user_quota', message: '订阅额度不足或未配置订阅' }, 'SUBSCRIPTION_LIMIT'],
    ['xm', 403, { code: 'pre_consume_token_quota_failed', message: 'token quota is not enough' }, 'CHAT_ALLOWANCE_LIMIT'],
    ['api', 429, { code: 'insufficient_quota', message: 'API key 额度已用完' }, 'CHAT_ALLOWANCE_LIMIT'],
    ['api', 403, { type: 'billing_error', message: 'insufficient balance' }, 'INSUFFICIENT_BALANCE'],
    ['api', 200, { type: 'billing_error', message: 'insufficient balance' }, 'INSUFFICIENT_BALANCE'],
    ['api', 403, { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }, 'INSUFFICIENT_BALANCE'],
    ['api', 403, { code: 'insufficient_balance', message: 'Not enough credits' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['api', 403, { type: 'billing_error', message: 'daily usage limit exceeded' }, 'SUBSCRIPTION_LIMIT'],
    ['api', 403, { type: 'billing_error', message: 'api key 5小时限额已用完' }, 'CHAT_ALLOWANCE_LIMIT'],
    ['xm', 403, { type: 'billing_error', message: 'insufficient balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['xm', 403, { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['api', 403, { code: 'insufficient_user_quota', message: '用户额度不足' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['xm', 402, { code: 'insufficient_balance', message: 'Payment Required' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['api', 402, { message: 'insufficient balance' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['api', 429, { code: 'insufficient_quota', message: 'You exceeded your current quota' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['xm', 429, { message: 'insufficient quota' }, 'MODEL_TEMPORARILY_UNAVAILABLE'],
    ['xm', 429, { message: 'rate_limit_exceeded' }, 'PROVIDER_RESPONSE_FAILED'],
  ] as const)('keeps the right remedy across repeated normalization for %s %i %j', (siteId, statusCode, error, expected) => {
    const result = mapErrorToNativeChatError({ statusCode, error }, { quotaContext: { siteId } })
    expect(result.code).toBe(expected)
    expect(result.actionHint === 'topup').toBe(expected === 'INSUFFICIENT_BALANCE')
    expect(mapErrorToNativeChatError(result)).toEqual(result)
    expect(result.customerMessage).not.toMatch(/insufficient|billing_error|Payment Required/i)
  })

  it.each(['third-party-upstream', 'model-provider', 'x-upstream-error', 'no available channels', 'all providers failed'])(
    'does not offer a top-up for a matching pair wrapped by %s', type => {
      const error = { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }
      const result = mapErrorToNativeChatError({ statusCode: 403, type, error }, { quotaContext: { siteId: 'api' } })
      expect(result).toMatchObject({ code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry' })
    },
  )

  it('keeps raw statusless refusals distinct from an already verified decision', () => {
    for (const [siteId, error] of [
      ['api', { type: 'billing_error', message: 'insufficient balance' }],
      ['api', { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' }],
      ['xm', { code: 'insufficient_user_quota', message: '用户额度不足' }],
    ] as const) {
      const options = { quotaContext: { siteId } }
      const verified = mapErrorToNativeChatError({ statusCode: 403, error }, options)
      expect(verified.actionHint).toBe('topup')
      expect(mapErrorToNativeChatError(verified, options)).toEqual(verified)
      expect(mapErrorToNativeChatError({ error }, options)).toMatchObject({
        code: 'MODEL_TEMPORARILY_UNAVAILABLE', actionHint: 'retry',
      })
    }
  })

  it.each([403, 402, 500])('respects HTTP %i in the native tool frame when the gateway has no record', status => {
    const error = { code: 'insufficient_user_quota', message: '用户额度不足' }
    for (const frame of [
      { error, apiErrorStatus: status },
      { error, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: status } } },
    ]) {
      const failure = mapErrorToNativeChatError(frame, { quotaContext: { siteId: 'xm' } })
      expect(failure.code).toBe(status === 403 ? 'INSUFFICIENT_BALANCE' : 'MODEL_TEMPORARILY_UNAVAILABLE')
    }
  })

  it('accepts matching code and wording in a plain site response', () => {
    for (const [siteId, code, message] of [
      ['xm', 'insufficient_user_quota', 'user quota is not enough'],
      ['api', 'INSUFFICIENT_BALANCE', 'Insufficient account balance'],
    ] as const) {
      const result = mapErrorToNativeChatError({ statusCode: 403, code, message }, { quotaContext: { siteId } })
      expect(result).toMatchObject({ code: 'INSUFFICIENT_BALANCE', actionHint: 'topup' })
      expect(mapErrorToNativeChatError(result)).toEqual(result)
    }
  })

  it('never recommends a top-up for ambiguous upstream wording, an unknown billing site or a contradictory wallet', () => {
    for (const hint of ['insufficient_quota', 'insufficient balance', 'insufficient quota', 'usageLimitExceeded', 402]) {
      expect(mapToChatErrorCode(hint)).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
    }
    const error = { statusCode: 403, error: { type: 'billing_error', message: 'insufficient balance' } }
    expect(mapErrorToNativeChatError(error).code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
    expect(mapErrorToNativeChatError({ code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' },
      { quotaContext: { siteId: 'xm' } }).code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
    expect(mapErrorToNativeChatError(error, { quotaContext: { siteId: 'api', hasBalance: true } }).code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
    expect(mapErrorToNativeChatError({ statusCode: 403, error: { message: '用户额度不足' } },
      { quotaContext: { siteId: 'xm', hasBalance: true } }).code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
  })

  it('aligns permission modes, interaction modes, approval decisions, and event taxonomy with core contract', () => {
    expect(NATIVE_CHAT_PERMISSION_MODES).toEqual(CHAT_PERMISSION_MODES)
    expect(NATIVE_CHAT_INTERACTION_MODES).toEqual(CHAT_INTERACTION_MODES)
    expect(NATIVE_CHAT_APPROVAL_DECISIONS).toEqual(['allow-once', 'deny'])
    expect(NATIVE_CHAT_EVENT_TYPES).toEqual([
      'turn-started',
      'text-delta',
      'message-ended',
      'action-started',
      'action-completed',
      'approval-requested',
      'question-requested',
      'usage',
      'turn-completed',
      'turn-failed',
      'disconnected',
    ])
    expect(NATIVE_CHAT_QUESTION_LIMITS).toEqual(CHAT_QUESTION_LIMITS)
  })

  it('represents unreadable contextWindowTokens and effort options honestly as null/undefined without inventing fake numbers', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)

    const optRes = await guard.readOptions({ modelId: 'fake-model-unreadable' })
    expect(optRes.ok).toBe(true)
    if (!optRes.ok) return

    expect(optRes.data.contextWindowTokens).toBeNull()
    expect(optRes.data.effortOptions).toBeNull()
    expect(optRes.data.defaultEffort).toBeNull()

    const unreadableModel = optRes.data.models.find((m) => m.id === 'fake-model-unreadable')
    expect(unreadableModel?.contextWindowTokens).toBeNull()
    expect(unreadableModel?.reasoningEfforts).toBeNull()

    // 若底层工具误传 0 或负数上下文长度，归一化层也只保留 null，绝不展示假数字。
    const sanitized = normalizeNativeChatProviderOptions({
      ...optRes.data,
      contextWindowTokens: 0,
      models: [
        {
          id: 'broken-window',
          displayName: 'Broken Window',
          isDefault: true,
          supportsImages: true,
          contextWindowTokens: 0,
          supportsReasoningEffort: true,
          reasoningEfforts: undefined,
          defaultReasoningEffort: null,
        },
      ],
    })
    expect(sanitized.contextWindowTokens).toBeNull()
    expect(sanitized.models[0]?.contextWindowTokens).toBeNull()
    expect(sanitized.models[0]?.reasoningEfforts).toBeUndefined()
  })

  it('defines clear permission boundary entries and enforces honest warnings for unconstrained modes', async () => {
    const incompleteUnconstrained: NativeChatPermissionBoundaryEntry = {
      mode: 'full-access',
      readScope: 'unconstrained-machine',
      readScopeDescription: '可读取整台设备任意路径',
      writeScope: 'workspace-only',
      writeScopeDescription: '仅写入工作区',
      evidenceRef: 'claude-code:test:read-scope',
      unconstrainedWarning: null,
    }
    const adapter = makeAdapter({
      options: {
        permissionBoundaries: [incompleteUnconstrained],
      },
    })
    const guard = createNativeChatGuard(adapter)
    const res = await guard.readOptions()
    expect(res.ok).toBe(true)
    if (!res.ok) return

    expect(res.data.permissionBoundaries).toHaveLength(1)
    expect(res.data.permissionBoundaries?.[0]?.unconstrainedWarning).toBe(DEFAULT_UNCONSTRAINED_READ_WARNING)
    expect(res.data.permissionBoundaries?.[0]?.evidenceRef).toBe('claude-code:test:read-scope')
  })

  it('supports opening and resuming sessions returning provider nativeSessionId', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)

    const invalidFolder = await guard.openOrResumeSession({
      projectFolder: '   ',
      permissionMode: 'ask',
    })
    expect(invalidFolder.ok).toBe(false)
    if (!invalidFolder.ok) {
      expect(invalidFolder.error.code).toBe('INVALID_INPUT')
    }

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/project-a',
      modelId: 'fake-model-standard',
      reasoningEffort: 'high',
      permissionMode: 'accept-edits',
      interactionMode: 'plan',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(opened.data.resumed).toBe(false)
    expect(opened.data.nativeSessionId).toBe('fake-provider-session-1')
    expect(opened.data.permissionMode).toBe('accept-edits')
    expect(opened.data.interactionMode).toBe('plan')

    const resumed = await guard.openOrResumeSession({
      projectFolder: '/tmp/project-a',
      nativeSessionId: 'existing-native-42',
      permissionMode: 'ask',
    })
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) return
    expect(resumed.data.resumed).toBe(true)
    expect(resumed.data.nativeSessionId).toBe('existing-native-42')
  })

  it('enforces option parity, strict ask fallback for missing/invalid stored mode, and PERMISSION_MODE_REQUIRED when ask is unavailable', async () => {
    // 场景 A：支持 ask 时，缺失或失效的 storedPermissionMode 严格回落到 ask（绝不提权到 auto/full-access）
    const adapterWithAsk = makeAdapter({
      options: {
        permissionModes: ['ask', 'auto', 'full-access'],
        defaultPermissionMode: 'auto',
      },
    })
    const guardWithAsk = createNativeChatGuard(adapterWithAsk)

    const resolvedInvalid = resolveNativeChatPermissionMode(['ask', 'auto', 'full-access'], 'stale-unknown-mode')
    expect(resolvedInvalid).toEqual({
      ok: true,
      mode: 'ask',
      fellBackFrom: 'stale-unknown-mode',
    })

    const openedFallback = await guardWithAsk.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      storedPermissionMode: 'accept-edits',
    })
    expect(openedFallback.ok).toBe(true)
    if (!openedFallback.ok) return
    expect(openedFallback.data.permissionMode).toBe('ask')
    expect(adapterWithAsk.getCalls().openOrResumeSession[0]?.permissionMode).toBe('ask')

    // 显式选择不存在的模型 / 思考强度 / 权限档位 / 交互方式均被拒止，0 次触达上游
    const badModel = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-model',
      text: 'hello',
      modelId: 'non-existent-model',
    })
    expect(badModel.ok).toBe(false)
    if (!badModel.ok) expect(badModel.error.code).toBe('MODEL_UNAVAILABLE')

    const badEffort = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-effort',
      text: 'hello',
      modelId: 'fake-model-unreadable',
      reasoningEffort: 'high',
    })
    expect(badEffort.ok).toBe(false)
    if (!badEffort.ok) expect(badEffort.error.code).toBe('EFFORT_UNSUPPORTED')

    const badPermission = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-perm',
      text: 'hello',
      permissionMode: 'accept-edits',
    })
    expect(badPermission.ok).toBe(false)
    if (!badPermission.ok) expect(badPermission.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')

    const badImage = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-image',
      text: 'look',
      modelId: 'fake-model-unreadable',
      attachments: [
        {
          attachmentId: 'att-1',
          name: 'photo.png',
          kind: 'image',
          sizeBytes: 128,
        },
      ],
    })
    expect(badImage.ok).toBe(false)
    if (!badImage.ok) expect(badImage.error.code).toBe('ATTACHMENT_IMAGES_UNSUPPORTED')

    // 切换 interactionMode 不会改写 permissionMode（先刷新选项缓存以读取新能力）
    adapterWithAsk.setOptions({ interactionModeSupport: { supported: false } })
    guardWithAsk.invalidateOptionsCache()
    const badInteraction = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-interaction',
      text: 'plan please',
      interactionMode: 'plan',
    })
    expect(badInteraction.ok).toBe(false)
    if (!badInteraction.ok) expect(badInteraction.error.code).toBe('INTERACTION_MODE_UNSUPPORTED')
    expect(adapterWithAsk.getCalls().sendMessage).toHaveLength(0)

    // 场景 B：当工具不支持 ask 且 storedPermissionMode 缺失/无效时，阻断发送并返回 PERMISSION_MODE_REQUIRED
    const adapterWithoutAsk = makeAdapter({
      options: {
        permissionModes: ['auto', 'full-access'],
        defaultPermissionMode: 'auto',
      },
    })
    const guardWithoutAsk = createNativeChatGuard(adapterWithoutAsk)

    const blockedOpen = await guardWithoutAsk.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      storedPermissionMode: 'unknown-mode',
    })
    expect(blockedOpen.ok).toBe(false)
    if (!blockedOpen.ok) {
      expect(blockedOpen.error.code).toBe('PERMISSION_MODE_REQUIRED')
      expect(blockedOpen.error.chatErrorCode).toBe('PERMISSION_MODE_REQUIRED')
      expect(isChatErrorCode(blockedOpen.error.chatErrorCode)).toBe(true)
    }

    // 使用受支持的 auto 打开会话后，若发送时携带缺失/无效 storedPermissionMode，同样阻断发送并返回 PERMISSION_MODE_REQUIRED
    const validOpen = await guardWithoutAsk.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      permissionMode: 'auto',
    })
    expect(validOpen.ok).toBe(true)
    if (!validOpen.ok) return

    const blockedSend = await guardWithoutAsk.sendMessage({
      nativeSessionId: validOpen.data.nativeSessionId,
      requestId: 'req-blocked-send',
      text: 'run command',
      storedPermissionMode: 'invalid-mode',
    })
    expect(blockedSend.ok).toBe(false)
    if (!blockedSend.ok) {
      expect(blockedSend.error.code).toBe('PERMISSION_MODE_REQUIRED')
      expect(blockedSend.error.chatErrorCode).toBe('PERMISSION_MODE_REQUIRED')
    }
    expect(adapterWithoutAsk.getCalls().sendMessage).toHaveLength(0)
  })

  it('requires explicit requestId, enforces idempotent at-most-once execution, and never retries on failure', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))
    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    const emptyReq = await guard.sendMessage({
      nativeSessionId,
      requestId: '   ',
      text: 'hello',
    })
    expect(emptyReq.ok).toBe(false)
    if (!emptyReq.ok) expect(emptyReq.error.code).toBe('INVALID_INPUT')

    // 并发与顺序重复调用相同 requestId，上游只执行一次
    adapter.setScriptForRequest('req-idem-1', { delayMs: 20, usageMode: 'valid' })
    const [r1, r2] = await Promise.all([
      guard.sendMessage({ nativeSessionId, requestId: 'req-idem-1', text: 'first' }),
      guard.sendMessage({ nativeSessionId, requestId: 'req-idem-1', text: 'first' }),
    ])
    const r3 = await guard.sendMessage({ nativeSessionId, requestId: 'req-idem-1', text: 'first' })
    expect(r1.ok && r2.ok && r3.ok).toBe(true)
    if (r1.ok && r2.ok && r3.ok && r1.data.accepted && r2.data.accepted && r3.data.accepted) {
      expect(r2.data.turnId).toBe(r1.data.turnId)
      expect(r3.data.turnId).toBe(r1.data.turnId)
      expect(r2.data.deduplicated).toBe(true)
      expect(r3.data.deduplicated).toBe(true)
    }
    expect(adapter.getCalls().sendMessage).toHaveLength(1)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed' && e.requestId === 'req-idem-1')).toBe(true)
    })

    // 发送失败时零自动重试；重复同一失败 requestId 也不重发，必须使用新 requestId
    adapter.setScriptForRequest('req-fail-1', {
      rejectWith: new NativeChatAdapterError('workerTimeout', 'upstream timed out'),
    })
    const failedFirst = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fail-1',
      text: 'will fail',
    })
    expect(failedFirst.ok).toBe(false)
    if (!failedFirst.ok) {
      expect(failedFirst.error.code).toBe('NETWORK_ERROR')
    }
    const failedDuplicate = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fail-1',
      text: 'will fail',
    })
    expect(failedDuplicate.ok).toBe(false)
    expect(adapter.getCalls().sendMessage).toHaveLength(2)

    const newRequestRetry = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-retry-new-id',
      text: 'new id works',
    })
    expect(newRequestRetry.ok).toBe(true)
    expect(adapter.getCalls().sendMessage).toHaveLength(3)
  })

  it('emits all 9 normalized domain events and omits unavailable or zero-placeholder usage without filling 0', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 1. 完整成功轮次（含 action + approval + valid usage + turn-completed）
    adapter.setScriptForRequest('req-full', {
      turnId: 'turn-full',
      deltas: ['思考中...'],
      actions: [
        {
          actionId: 'act-1',
          actionType: 'command',
          title: 'Run ls',
          toolName: 'bash',
          output: 'ok',
        },
      ],
      requireApproval: {
        approvalId: 'apr-1',
        toolName: 'write_file',
        summary: '写入 README.md',
        // 即便误传了 allow-always，守卫也必须过滤为仅 allow-once / deny
        allowedDecisions: ['allow-once', 'allow-always' as NativeChatApprovalDecision, 'deny'],
      },
      usageMode: 'valid',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      completionText: '完成',
    })

    const sendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-full',
      text: 'do task',
    })

    // 等待 approval-requested 出现
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })

    const approvalEvent = events.find((e) => e.type === 'approval-requested')
    expect(approvalEvent?.type === 'approval-requested' && approvalEvent.allowedDecisions).toEqual([
      'allow-once',
      'deny',
    ])

    // 拒绝 allow-always 越权决定
    const invalidApprove = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-1',
      decision: 'allow-always' as NativeChatApprovalDecision,
    })
    expect(invalidApprove.ok).toBe(false)
    if (!invalidApprove.ok) expect(invalidApprove.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    expect(adapter.getCalls().respondApproval).toHaveLength(0)

    const validApprove = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-1',
      decision: 'allow-once',
    })
    expect(validApprove.ok).toBe(true)
    const sendDone = await sendPromise
    expect(sendDone.ok).toBe(true)

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed' && e.turnId === 'turn-full')).toBe(true)
    })

    expect(events.map((e) => e.type)).toEqual([
      'turn-started',
      'text-delta',
      'action-started',
      'action-completed',
      'approval-requested',
      'usage',
      'turn-completed',
    ])

    // 2. 用量不可用 / 零占位绝不发出 usage 事件，也不填充 0
    events.length = 0
    adapter.setScriptForRequest('req-no-usage', {
      turnId: 'turn-no-usage',
      usageMode: 'missing',
    })
    await guard.sendMessage({ nativeSessionId, requestId: 'req-no-usage', text: 'no usage' })
    expect(events.some((e) => e.type === 'usage')).toBe(false)
    const completedNoUsage = events.find((e) => e.type === 'turn-completed')
    expect(completedNoUsage?.type === 'turn-completed' && completedNoUsage.usage).toBeUndefined()

    events.length = 0
    adapter.setScriptForRequest('req-zero-usage', {
      turnId: 'turn-zero-usage',
      usageMode: 'zero-placeholder',
    })
    await guard.sendMessage({ nativeSessionId, requestId: 'req-zero-usage', text: 'zero usage' })
    expect(events.some((e) => e.type === 'usage')).toBe(false)
    const completedZeroUsage = events.find((e) => e.type === 'turn-completed')
    expect(completedZeroUsage?.type === 'turn-completed' && completedZeroUsage.usage).toBeUndefined()

    // 部分字段不可用时仅保留已知字段
    expect(normalizeNativeChatTokenUsage({ inputTokens: 42 })).toEqual({ inputTokens: 42 })
    expect(normalizeNativeChatTokenUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })).toBeUndefined()

    // 3. turn-failed 与 disconnected 事件
    events.length = 0
    adapter.setScriptForRequest('req-turn-fail', {
      turnId: 'turn-fail',
      emitTurnFailed: mapErrorToNativeChatError({ statusCode: 402 }),
    })
    await guard.sendMessage({ nativeSessionId, requestId: 'req-turn-fail', text: 'fail event' })
    const failedEvent = events.find((e) => e.type === 'turn-failed')
    expect(failedEvent?.type === 'turn-failed' && failedEvent.error.code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')

    events.length = 0
    adapter.setScriptForRequest('req-disconnect', {
      turnId: 'turn-disc',
      emitDisconnected: {
        reason: 'socket closed unexpectedly',
        error: mapErrorToNativeChatError({ code: 'ECONNRESET' }),
      },
    })
    await guard.sendMessage({ nativeSessionId, requestId: 'req-disconnect', text: 'disconnect' })
    const discEvent = events.find((e) => e.type === 'disconnected')
    expect(discEvent?.type === 'disconnected' && discEvent.error?.code).toBe('NETWORK_ERROR')
  })

  it('genuinely aborts upstream on stopTurn and drops 100% of late events after stop, revision change, account switch, shutdown, and close', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 场景 1：stopTurn 真正通知上游中止，并立即锁死滞后事件
    adapter.setScriptForRequest('req-slow', {
      turnId: 'turn-slow',
      delayMs: 40,
      postStopLateEvents: [
        { type: 'text-delta', turnId: 'turn-slow', requestId: 'req-slow', delta: 'late chunk' },
        { type: 'turn-completed', turnId: 'turn-slow', requestId: 'req-slow', text: 'late complete' },
      ],
    })
    const sendRes = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-slow',
      text: 'slow query',
    })
    expect(sendRes.ok).toBe(true)

    const stopRes = await guard.stopTurn({ nativeSessionId, turnId: 'turn-slow', reason: 'user-canceled' })
    expect(stopRes.ok).toBe(true)
    if (stopRes.ok) {
      expect(stopRes.data.abortedUpstream).toBe(true)
      expect(stopRes.data.stoppedTurnId).toBe('turn-slow')
    }
    expect(adapter.getAbortedTurns()).toHaveLength(1)

    // 手动注入各类滞后事件，必须 100% 静默丢弃
    adapter.emitEvent({ type: 'text-delta', nativeSessionId, turnId: 'turn-slow', requestId: 'req-slow', delta: 'rogue delta' })
    adapter.emitEvent({ type: 'turn-completed', nativeSessionId, turnId: 'turn-slow', requestId: 'req-slow', text: 'rogue done' })
    adapter.emitEvent({ type: 'text-delta', nativeSessionId, turnId: 'untracked-turn', delta: 'no-active-turn delta' })
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(events.filter((e) => e.type === 'text-delta')).toHaveLength(0)
    expect(events.filter((e) => e.type === 'turn-completed')).toHaveLength(0)

    // 新一轮新 requestId 仍可正常执行，而旧 turn-slow 滞后事件依然被屏蔽
    events.length = 0
    const nextTurn = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-after-stop',
      text: 'fresh turn',
    })
    expect(nextTurn.ok).toBe(true)
    adapter.emitEvent({ type: 'text-delta', nativeSessionId, turnId: 'turn-slow', requestId: 'req-slow', delta: 'ghost' })
    expect(events.some((e) => e.turnId === 'turn-slow')).toBe(false)
    expect(events.some((e) => e.type === 'turn-completed' && e.requestId === 'req-after-stop')).toBe(true)

    // 场景 2：notifySessionRevisionChanged / accountSwitched 锁死所有旧事件与待批授权
    events.length = 0
    guard.notifySessionRevisionChanged()
    expect(guard.getSessionRevision()).toBe(1)
    adapter.emitEvent({ type: 'text-delta', nativeSessionId, turnId: 'turn-new', delta: 'post-revision-leak' })
    expect(events).toHaveLength(0)

    const staleSend = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-post-rev',
      text: 'should fail',
    })
    expect(staleSend.ok).toBe(false)
    if (!staleSend.ok) expect(staleSend.error.code).toBe('ACCOUNT_SWITCHED')

    const reopened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(reopened.ok).toBe(true)
    if (!reopened.ok) return

    guard.accountSwitched()
    expect(guard.getSessionRevision()).toBe(2)
    adapter.emitEvent({
      type: 'approval-requested',
      nativeSessionId: reopened.data.nativeSessionId,
      approvalId: 'apr-late',
      toolName: 'bash',
      summary: 'late',
      allowedDecisions: ['allow-once', 'deny'],
    })
    expect(events).toHaveLength(0)

    const staleApproval = await guard.respondApproval({
      nativeSessionId: reopened.data.nativeSessionId,
      approvalId: 'apr-late',
      decision: 'allow-once',
    })
    expect(staleApproval.ok).toBe(false)
    if (!staleApproval.ok) expect(staleApproval.error.code).toBe('ACCOUNT_SWITCHED')

    // 场景 3：shutdown / close 后丢弃全部事件
    const reopened2 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(reopened2.ok).toBe(true)
    if (!reopened2.ok) return

    const closedRes = await guard.shutdown({ timeoutMs: 50 })
    expect(closedRes.ok).toBe(true)
    expect(guard.isClosed()).toBe(true)
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId: reopened2.data.nativeSessionId,
      turnId: 'turn-post-close',
      delta: 'post-close-leak',
    })
    expect(events).toHaveLength(0)
  })

  it('enforces bounded close(timeoutMs) and triggers forced termination leaving zero orphan processes', async () => {
    const adapter = makeAdapter({ hangClose: true })
    const externalForceKill = vi.fn()
    const guard = createNativeChatGuard(adapter, {
      onForceTerminate: externalForceKill,
    })
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(adapter.getOrphanChildProcessCount()).toBe(1)

    const closeRes = await guard.close({ timeoutMs: 25 })
    expect(closeRes.ok).toBe(true)
    if (closeRes.ok) {
      expect(closeRes.data).toEqual({
        closed: true,
        forced: true,
        timedOut: true,
      })
    }
    expect(adapter.getCalls().forceTerminate).toHaveLength(1)
    expect(externalForceKill).toHaveBeenCalledTimes(1)
    expect(adapter.getOrphanChildProcessCount()).toBe(0)

    // 超时强杀后上游再发延迟事件也必须全部丢弃
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId: opened.data.nativeSessionId,
      turnId: 'turn-hung',
      delta: 'after-force-kill',
    })
    expect(events).toHaveLength(0)
  })

  it('separates outgoing chat content redaction from full diagnostic redaction in logs without leaking raw secrets to customers (I3/I13)', async () => {
    const fakeHome = process.platform === 'win32' ? 'C:\\Users\\AliceDemo' : '/Users/alicedemo'
    const osHomeFile = path.join(os.homedir(), '.ssh', 'id_rsa')
    const fakeHomeFile = path.join(fakeHome, 'Documents', 'notes.txt')
    const customSecret = 'xm_custom_secret_token_98765'

    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter, {
      userHome: fakeHome,
      sensitiveValues: [customSecret],
    })
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: path.join(fakeHome, 'workspace'),
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    adapter.setScriptForRequest('req-secrets', {
      turnId: 'turn-secrets',
      deltas: [
        `leak sk-1234567890abcdef Bearer bearerSecret999 api_key=rawApiKey123 cookie=sid=secretCookie99; csrf=1 token=tok_secret_123 password=myPass123 ${customSecret} ${fakeHomeFile}`,
      ],
      actions: [
        {
          actionId: 'act-secret',
          actionType: 'command',
          title: `Read ${fakeHomeFile} with Bearer authToken12345`,
          toolName: 'bash',
          arguments: {
            command: `curl -H "Authorization: Bearer superToken777" https://user:pw@example.com?api_key=queryKey99`,
            api_key: 'nestedApiKey',
            cookie: 'session=abc',
            password: 'secretPassword',
            path: fakeHomeFile,
          },
          output: `ok cookie=out_cookie_123 ${fakeHomeFile}`,
          error: `failed token=errToken123 at ${fakeHomeFile}`,
        },
      ],
      requireApproval: {
        approvalId: 'apr-secret',
        toolName: 'bash',
        summary: `Write ${fakeHomeFile} using sk-abcdef123456 and password=passValue1`,
        arguments: {
          token: 'argToken123',
          file: fakeHomeFile,
        },
      },
      completionText: `done with ${fakeHomeFile} and Bearer endBearer888`,
    })

    const sendPromise = guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-secrets',
      text: 'check secrets',
    })

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })
    await guard.respondApproval({
      nativeSessionId: opened.data.nativeSessionId,
      approvalId: 'apr-secret',
      decision: 'allow-once',
    })
    await sendPromise

    // 再测试错误路径：对外仅返回集中中文文案（不暴露路径/密钥），完整诊断脱敏写入 options.log
    const diagnosticLogs: string[] = []
    const defaultHomeGuard = createNativeChatGuard(makeAdapter({
      readOptionsError: new Error(`Error reading ${osHomeFile} with sk-errorkey123456 and api_key=errApi123`),
    }), {
      log: (_level, _event, message) => diagnosticLogs.push(message),
    })
    const errRes = await defaultHomeGuard.readOptions()
    expect(errRes.ok).toBe(false)
    if (!errRes.ok) {
      expect(errRes.error.customerMessage).not.toContain(os.homedir())
      expect(errRes.error.customerMessage).not.toContain('sk-errorkey123456')
      expect(errRes.error.customerMessage).not.toContain('errApi123')
    }
    expect(diagnosticLogs.some((m) => m.includes('~') && m.includes('[REDACTED]') && !m.includes('sk-errorkey123456'))).toBe(true)

    // 对话正文/动作/批准剥离 getSensitiveValues + redactSecretShapes（如 sk-/Bearer/userinfo），保留用户路径与 Password=
    const serialized = JSON.stringify(events)
    for (const forbidden of [
      'sk-1234567890abcdef',
      'sk-abcdef123456',
      'bearerSecret999',
      'authToken12345',
      'superToken777',
      'endBearer888',
      customSecret,
      'https://user:pw@',
    ]) {
      expect(serialized).not.toContain(forbidden)
    }
    expect(serialized).toContain('[REDACTED]')
    expect(serialized).toContain('password=myPass123')
    expect(serialized).toContain('password=passValue1')
    expect(serialized).toContain('api_key=queryKey99')
    expect(serialized).not.toContain('"~')
  })

  it('standardizes upstream error codes, app-server kinds, HTTP statuses, and Node errnos onto ChatErrorCode', () => {
    expect(mapToChatErrorCode('MODEL_UNAVAILABLE')).toBe('MODEL_UNAVAILABLE')
    expect(mapToChatErrorCode('PERMISSION_MODE_REQUIRED')).toBe('PERMISSION_MODE_REQUIRED')
    expect(mapToChatErrorCode('privilegeRejected')).toBe('BACKEND_GUARD_BLOCKED')
    expect(mapToChatErrorCode('bundleMissing')).toBe('TOOL_NOT_INSTALLED')
    expect(mapToChatErrorCode('pathUnsafe')).toBe('INVALID_INPUT')
    expect(mapToChatErrorCode('workerStartFailed')).toBe('PROVIDER_UNAVAILABLE')
    expect(mapToChatErrorCode('workerTimeout')).toBe('NETWORK_ERROR')
    expect(mapToChatErrorCode('accountSwitched')).toBe('ACCOUNT_SWITCHED')
    expect(mapToChatErrorCode('modelProviderNotConfigured')).toBe('TOOL_NOT_CONFIGURED')
    expect(mapToChatErrorCode('contextWindowExceeded')).toBe('CONTEXT_FULL')
    expect(mapToChatErrorCode('ENOENT')).toBe('TOOL_NOT_INSTALLED')
    expect(mapToChatErrorCode('ECONNREFUSED')).toBe('NETWORK_ERROR')
    expect(mapToChatErrorCode(401)).toBe('UNAUTHENTICATED')
    expect(mapToChatErrorCode(402)).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
    expect(mapToChatErrorCode(403)).toBe('BACKEND_GUARD_BLOCKED')
    expect(mapToChatErrorCode(407)).toBe('NETWORK_ERROR')
    expect(mapToChatErrorCode(503)).toBe('NETWORK_ERROR')

    const appServerNormalized = mapErrorToNativeChatError({
      name: 'AppServerRequestError',
      code: -32000,
      kind: 'modelProviderNotConfigured',
      message: 'provider missing',
    })
    expect(appServerNormalized.code).toBe('TOOL_NOT_CONFIGURED')
    expect(appServerNormalized.chatErrorCode).toBe('TOOL_NOT_CONFIGURED')

    const permissionRequiredNormalized = mapErrorToNativeChatError({
      code: 'PERMISSION_MODE_REQUIRED',
      customerMessage: '请先选择权限档位',
    })
    expect(permissionRequiredNormalized.code).toBe('PERMISSION_MODE_REQUIRED')
    expect(permissionRequiredNormalized.chatErrorCode).toBe('PERMISSION_MODE_REQUIRED')
    expect(toChatUiError(permissionRequiredNormalized)).toEqual({
      code: 'PERMISSION_MODE_REQUIRED',
      customerMessage: '请先选择权限档位',
      retryable: false,
      actionHint: 'configure-tool',
    })
  })

  it('aborts sendMessage stopped during async readOptions without flipping acceptingEvents or leaking historical turnId stops', async () => {
    const adapter = makeAdapter()
    const baseReadOptions = adapter.readOptions.bind(adapter)
    let releaseReadOptions: (() => void) | null = null
    let holdNextRead = false
    adapter.readOptions = async (input) => {
      if (holdNextRead) {
        holdNextRead = false
        await new Promise<void>((resolve) => {
          releaseReadOptions = resolve
        })
      }
      return await baseReadOptions(input)
    }

    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 1. 异步 readOptions 期间收到 stopTurn：直接中止且绝不调用上游 sendMessage，也不开启 acceptingEvents
    guard.invalidateOptionsCache()
    holdNextRead = true
    const racedSendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-raced-stop',
      text: 'should be stopped before upstream',
    })
    await vi.waitFor(() => {
      expect(releaseReadOptions).not.toBeNull()
    })

    const stopRes = await guard.stopTurn({ nativeSessionId, requestId: 'req-raced-stop' })
    expect(stopRes.ok).toBe(true)
    releaseReadOptions!()
    releaseReadOptions = null

    const racedSendRes = await racedSendPromise
    expect(racedSendRes.ok).toBe(false)
    if (!racedSendRes.ok) {
      expect(racedSendRes.error.code).toBe('TURN_NOT_RUNNING')
    }
    expect(adapter.getCalls().sendMessage).toHaveLength(0)

    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId,
      turnId: 'turn-ghost',
      delta: 'must not leak',
    })
    expect(events).toHaveLength(0)

    // 2. 传历史 turnId 的 stopTurn 在新请求 readOptions 窗口期内不会误杀新轮次
    guard.invalidateOptionsCache()
    holdNextRead = true
    const newSendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fresh-after-historical',
      text: 'fresh request',
    })
    await vi.waitFor(() => {
      expect(releaseReadOptions).not.toBeNull()
    })
    await guard.stopTurn({ nativeSessionId, turnId: 'historical-turn-999' })
    releaseReadOptions!()
    releaseReadOptions = null

    const newSendRes = await newSendPromise
    expect(newSendRes.ok).toBe(true)
    expect(adapter.getCalls().sendMessage).toHaveLength(1)
  })

  it('preserves prior active turn/options and stopped state when a subsequent sendMessage fails upstream', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      reasoningEffort: 'medium',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    adapter.setScriptForRequest('req-active-1', {
      turnId: 'turn-active-1',
      requireApproval: {
        approvalId: 'apr-active-1',
        toolName: 'bash',
        summary: 'confirm command',
      },
    })
    const activePromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-active-1',
      text: 'first active turn',
    })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })

    // 单轮独占期间发送第 2 条请求直接返回 accepted: false + TURN_ALREADY_RUNNING（绝不触达上游，也不覆写活跃态）
    const blockedOverlap = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-overlap-blocked',
      text: 'second conflicting turn',
      modelId: 'fake-model-unreadable',
      reasoningEffort: null,
      permissionMode: 'full-access',
    })
    expect(blockedOverlap.ok).toBe(true)
    if (blockedOverlap.ok) {
      expect(blockedOverlap.data.accepted).toBe(false)
      if (!blockedOverlap.data.accepted) {
        expect(blockedOverlap.data.code).toBe('TURN_ALREADY_RUNNING')
      }
    }

    // 前序 req-active-1 仍可正常批准完成
    const aprRes = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-active-1',
      decision: 'allow-once',
    })
    expect(aprRes.ok).toBe(true)
    await activePromise

    // 下一轮尝试切换选项但上游抛错，绝不得覆写前序生效的 standard 模型与 ask 权限
    adapter.setScriptForRequest('req-fail-2', {
      rejectWith: new NativeChatAdapterError('PROVIDER_RESPONSE_FAILED', 'upstream failed'),
    })
    const failedSecond = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fail-2',
      text: 'second failing turn',
      modelId: 'fake-model-unreadable',
      reasoningEffort: null,
      permissionMode: 'full-access',
    })
    expect(failedSecond.ok).toBe(false)

    // 下一条成功请求仍继承首次生效的 standard 模型与 ask 权限，而非失败请求的 full-access
    const thirdRes = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-after-fail',
      text: 'check inherited options',
    })
    expect(thirdRes.ok).toBe(true)
    const lastUpstreamCall = adapter.getCalls().sendMessage.at(-1)
    expect(lastUpstreamCall?.modelId).toBe('fake-model-standard')
    expect(lastUpstreamCall?.permissionMode).toBe('ask')

    // 在已停止状态下，发送失败同样不得重新开启事件闸门
    await guard.stopTurn({ nativeSessionId })
    events.length = 0
    adapter.setScriptForRequest('req-fail-while-stopped', {
      rejectWith: new Error('network error'),
    })
    await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fail-while-stopped',
      text: 'fail while stopped',
    })
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId,
      turnId: 'turn-zombie',
      delta: 'should stay blocked',
    })
    expect(events).toHaveLength(0)
  })

  it('closes turn/session state before notifying listeners and blocks late turnless usage when terminal events omit requestId', async () => {
    // 自定义上游行为：在 sendMessage 返回前先发 turn-started 和缺省 requestId 的 turn-completed
    const customAdapter = makeAdapter({
      onSendMessage: (input, { emit }) => {
        emit({ type: 'turn-started', nativeSessionId: input.nativeSessionId, turnId: 'turn-no-req', requestId: input.requestId })
        emit({ type: 'turn-completed', nativeSessionId: input.nativeSessionId, turnId: 'turn-no-req', text: 'done' })
        // 紧随终态事件之后吐出无 turnId/requestId 的迟到 usage 与仅带 requestId 的滞后 delta，均应被拦截
        emit({ type: 'usage', nativeSessionId: input.nativeSessionId, usage: { inputTokens: 99, outputTokens: 1, totalTokens: 100 } })
        emit({ type: 'text-delta', nativeSessionId: input.nativeSessionId, turnId: 'other', requestId: input.requestId, delta: 'late' })
        return { requestId: input.requestId, nativeSessionId: input.nativeSessionId, turnId: 'turn-no-req', accepted: true }
      },
    })
    const customGuard = createNativeChatGuard(customAdapter)
    const customEvents: NativeChatAdapterEvent[] = []
    let approvalBlockedSync = false
    let sendBlockedSync = false
    customGuard.subscribe((ev) => {
      customEvents.push(ev)
      if (ev.type === 'turn-completed') {
        void customGuard.respondApproval({
          nativeSessionId: ev.nativeSessionId,
          approvalId: 'apr-sync',
          decision: 'allow-once',
        }).then((r) => {
          approvalBlockedSync = !r.ok && r.error.code === 'INTERACTIVE_REQUEST_EXPIRED'
        })
      }
      if (ev.type === 'disconnected') {
        void customGuard.sendMessage({
          nativeSessionId: ev.nativeSessionId,
          requestId: 'req-after-disc',
          text: 'hi',
        }).then((r) => {
          sendBlockedSync = !r.ok && r.error.code === 'CONVERSATION_NOT_FOUND'
        })
      }
    })

    const customOpen = await customGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(customOpen.ok).toBe(true)
    if (!customOpen.ok) return

    await customGuard.sendMessage({
      nativeSessionId: customOpen.data.nativeSessionId,
      requestId: 'req-sync-1',
      text: 'go',
    })
    // sendMessage 返回后也不得把已终结 turnId 写回活跃态，后续无 turnId 的 usage 仍被拦截
    customAdapter.emitEvent({
      type: 'usage',
      nativeSessionId: customOpen.data.nativeSessionId,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    })
    expect(customEvents.map((e) => e.type)).toEqual(['turn-started', 'turn-completed'])
    await vi.waitFor(() => {
      expect(approvalBlockedSync).toBe(true)
    })

    // 确认 disconnected 同样先收口再通知监听器
    const customOpen2 = await customGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(customOpen2.ok).toBe(true)
    if (!customOpen2.ok) return
    customAdapter.emitEvent({
      type: 'disconnected',
      nativeSessionId: customOpen2.data.nativeSessionId,
      reason: 'eof',
    })
    await vi.waitFor(() => {
      expect(sendBlockedSync).toBe(true)
    })
  })

  it('never falls back to global effortOptions when a model explicitly reports reasoningEfforts: null or defaultReasoningEffort: null', async () => {
    const adapter = makeAdapter({
      options: {
        effortOptions: [
          { id: 'medium', displayName: '中', isDefault: true },
          { id: 'high', displayName: '高' },
        ],
        defaultEffort: 'medium',
        models: [
          {
            id: 'model-explicit-null-efforts',
            displayName: 'Explicit Null Efforts',
            isDefault: true,
            supportsImages: true,
            contextWindowTokens: 64_000,
            supportsReasoningEffort: true,
            reasoningEfforts: null,
            defaultReasoningEffort: null,
          },
          {
            id: 'model-explicit-null-default',
            displayName: 'Explicit Null Default',
            isDefault: false,
            supportsImages: true,
            contextWindowTokens: 64_000,
            supportsReasoningEffort: true,
            reasoningEfforts: [
              { id: 'low', displayName: '低' },
              { id: 'high', displayName: '高' },
            ],
            defaultReasoningEffort: null,
          },
        ],
      },
    })
    const guard = createNativeChatGuard(adapter)

    const openNullEfforts = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'model-explicit-null-efforts',
      permissionMode: 'ask',
    })
    expect(openNullEfforts.ok).toBe(true)
    if (!openNullEfforts.ok) return
    expect(openNullEfforts.data.reasoningEffort).toBeNull()

    const rejectedEffort = await guard.sendMessage({
      nativeSessionId: openNullEfforts.data.nativeSessionId,
      requestId: 'req-effort-null-reject',
      text: 'try global effort',
      modelId: 'model-explicit-null-efforts',
      reasoningEffort: 'medium',
    })
    expect(rejectedEffort.ok).toBe(false)
    if (!rejectedEffort.ok) expect(rejectedEffort.error.code).toBe('EFFORT_UNSUPPORTED')

    const openNullDefault = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'model-explicit-null-default',
      permissionMode: 'ask',
    })
    expect(openNullDefault.ok).toBe(true)
    if (!openNullDefault.ok) return
    expect(openNullDefault.data.reasoningEffort).toBeNull()
    expect(adapter.getCalls().sendMessage).toHaveLength(0)
  })

  it('infers specific ChatErrorCode from turn-failed error message even when code is absent and fallbackCode is provided', async () => {
    const inferred = mapErrorToNativeChatError(
      { message: 'Request rejected: insufficient balance on account' },
      { fallbackCode: 'PROVIDER_RESPONSE_FAILED' },
    )
    expect(inferred.code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
    expect(inferred.chatErrorCode).toBe('MODEL_TEMPORARILY_UNAVAILABLE')

    const fallbackOpaque = mapErrorToNativeChatError(
      { message: 'opaque upstream glitch without known keywords' },
      { fallbackCode: 'NETWORK_ERROR' },
    )
    expect(fallbackOpaque.code).toBe('NETWORK_ERROR')

    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    adapter.emitEvent({
      type: 'turn-failed',
      nativeSessionId: opened.data.nativeSessionId,
      turnId: 'turn-infer-msg',
      error: { message: 'insufficient balance' } as unknown as ReturnType<typeof mapErrorToNativeChatError>,
    })
    const failed = events.find((e) => e.type === 'turn-failed')
    expect(failed?.type === 'turn-failed' && failed.error.code).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
    expect(failed?.type === 'turn-failed' && failed.error.chatErrorCode).toBe('MODEL_TEMPORARILY_UNAVAILABLE')
  })

  it('hardens shared-reference & *_key redaction, duplicate respondApproval, post-close requestId cache, and async open cleanup timeout', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 1. 共享非环引用均应完整脱敏（密钥形态 + getSensitiveValues）而不误标循环，真实环引用安全略去并置 detailsTruncated；绝不输出 [TRUNCATED]
    const sharedPayload = {
      note: 'contains sk-1234567890abcdef',
      plain: 'normal-value',
    }
    const cyclicPayload: Record<string, unknown> = { label: 'loop' }
    cyclicPayload.self = cyclicPayload

    adapter.setScriptForRequest('req-shared-ref', {
      turnId: 'turn-shared-ref',
      actions: [
        {
          actionId: 'act-shared',
          actionType: 'tool',
          title: 'inspect shared & cyclic',
          arguments: {
            first: sharedPayload,
            second: sharedPayload,
            cyclic: cyclicPayload,
          },
        },
      ],
      requireApproval: {
        approvalId: 'apr-once-only',
        toolName: 'bash',
        summary: 'run check',
      },
    })

    const sendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-shared-ref',
      text: 'check',
    })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })

    const actionEv = events.find((e) => e.type === 'action-started')
    expect(actionEv?.type === 'action-started').toBe(true)
    if (actionEv?.type === 'action-started') {
      const args = actionEv.arguments as Record<string, unknown>
      expect(args.first).toEqual({
        note: 'contains [REDACTED]',
        plain: 'normal-value',
      })
      expect(args.second).toEqual({
        note: 'contains [REDACTED]',
        plain: 'normal-value',
      })
      expect(args.cyclic).toEqual({ label: 'loop' })
      expect(actionEv.detailsTruncated).toBe(true)
      expect(JSON.stringify(actionEv)).not.toContain('[TRUNCATED]')
    }

    // 2. 同一 approvalId 禁止重复提交到上游
    const apr1 = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-once-only',
      decision: 'allow-once',
    })
    const apr2 = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-once-only',
      decision: 'allow-once',
    })
    expect(apr1.ok).toBe(true)
    expect(apr2.ok).toBe(false)
    if (!apr2.ok) expect(apr2.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')
    expect(adapter.getCalls().respondApproval).toHaveLength(1)
    await sendPromise

    // 3. guard 关闭后即使携带历史已成功 requestId 也不得命中旧成功缓存
    await guard.close({ timeoutMs: 50 })
    const postCloseSend = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-shared-ref',
      text: 'check',
    })
    expect(postCloseSend.ok).toBe(false)
    if (!postCloseSend.ok) expect(postCloseSend.error.code).toBe('PROVIDER_UNAVAILABLE')

    // 4. openOrResumeSession 异步打开期间发生切号且 close 挂起时，触发同一套超时强杀逻辑
    const slowOpenAdapter = makeAdapter({ hangClose: true })
    const origOpen = slowOpenAdapter.openOrResumeSession.bind(slowOpenAdapter)
    let releaseSlowOpen: (() => void) | null = null
    slowOpenAdapter.openOrResumeSession = async (input) => {
      await new Promise<void>((resolve) => {
        releaseSlowOpen = resolve
      })
      return await origOpen(input)
    }
    const slowOpenGuard = createNativeChatGuard(slowOpenAdapter, { defaultCloseTimeoutMs: 20 })
    const slowOpenPromise = slowOpenGuard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
      timeoutMs: 20,
    })
    await vi.waitFor(() => {
      expect(releaseSlowOpen).not.toBeNull()
    })
    await (slowOpenGuard.accountSwitched())
    releaseSlowOpen!()
    const slowOpenRes = await slowOpenPromise
    expect(slowOpenRes.ok).toBe(false)
    if (!slowOpenRes.ok) expect(slowOpenRes.error.code).toBe('ACCOUNT_SWITCHED')
    expect(slowOpenAdapter.getCalls().forceTerminate).toHaveLength(1)
    expect(slowOpenAdapter.getOrphanChildProcessCount()).toBe(0)
  })

  it('persists updated modelId, permissionMode, and interactionMode across fast zero-delay turns', async () => {
    const adapter = makeAdapter({
      options: {
        models: [
          {
            id: 'model-a',
            displayName: 'Model A',
            isDefault: true,
            supportsImages: true,
            contextWindowTokens: 64_000,
            supportsReasoningEffort: false,
            reasoningEfforts: [{ id: 'stale-effort', displayName: 'Stale' }],
            defaultReasoningEffort: 'stale-effort',
          },
          {
            id: 'model-b',
            displayName: 'Model B',
            isDefault: false,
            supportsImages: true,
            contextWindowTokens: 128_000,
            supportsReasoningEffort: true,
            reasoningEfforts: [],
            defaultReasoningEffort: 'high',
          },
        ],
        defaultModelId: 'model-a',
      },
    })
    const guard = createNativeChatGuard(adapter)

    // normalizeNativeChatProviderOptions 应显式清理 supportsReasoningEffort=false 与空 reasoningEfforts 的残留字段
    const optRes = await guard.readOptions()
    expect(optRes.ok).toBe(true)
    if (!optRes.ok) return
    expect(optRes.data.models[0]?.reasoningEfforts).toBeUndefined()
    expect(optRes.data.models[0]?.defaultReasoningEffort).toBeUndefined()
    expect(optRes.data.models[1]?.reasoningEfforts).toBeNull()
    expect(optRes.data.models[1]?.defaultReasoningEffort).toBeUndefined()

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'model-a',
      permissionMode: 'ask',
      interactionMode: 'default',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    // 无 delayMs 同步快速完成并切换选项
    const turn1 = await guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-fast-switch',
      text: 'switch options',
      modelId: 'model-b',
      permissionMode: 'accept-edits',
      interactionMode: 'plan',
    })
    expect(turn1.ok).toBe(true)

    // 下一轮省略选项，应严格沿用上一轮持久化的 model-b / accept-edits / plan
    const turn2 = await guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-fast-inherit',
      text: 'inherit options',
    })
    expect(turn2.ok).toBe(true)
    const lastCall = adapter.getCalls().sendMessage.at(-1)
    expect(lastCall?.modelId).toBe('model-b')
    expect(lastCall?.permissionMode).toBe('accept-edits')
    expect(lastCall?.interactionMode).toBe('plan')
  })

  it('handles idle ID-less disconnected after turn completion and ID-less turn-failed during pending sendMessage', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    let sawDisconnectListener = false
    guard.subscribe((ev) => {
      events.push(ev)
      if (ev.type === 'disconnected') sawDisconnectListener = true
    })

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 1. 首轮快速完成后处于空闲态（acceptingEvents = false），收到无 turnId/requestId 的 disconnected 必须正确退场并触发监听器
    await guard.sendMessage({ nativeSessionId, requestId: 'req-idle-1', text: 'hello' })
    adapter.emitEvent({
      type: 'disconnected',
      nativeSessionId,
      reason: 'process crashed while idle',
    })
    expect(sawDisconnectListener).toBe(true)
    expect(events.some((e) => e.type === 'disconnected')).toBe(true)

    const sendAfterIdleDisconnect = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-after-idle-disc',
      text: 'should fail',
    })
    expect(sendAfterIdleDisconnect.ok).toBe(false)
    if (!sendAfterIdleDisconnect.ok) expect(sendAfterIdleDisconnect.error.code).toBe('CONVERSATION_NOT_FOUND')

    // 2. 第 2 轮在 await adapter.sendMessage 挂起期间收到无 ID turn-failed，必须正确放行收口且不写回 activeTurnId
    let releaseSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const pendingAdapter = makeAdapter({
      onSendMessage: async (input) => {
        return await new Promise((resolve) => {
          releaseSend = resolve
        })
      },
    })
    const pendingGuard = createNativeChatGuard(pendingAdapter)
    const pendingEvents: NativeChatAdapterEvent[] = []
    pendingGuard.subscribe((ev) => pendingEvents.push(ev))

    const open2 = await pendingGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return

    // 先快速跑完第 1 轮使 acceptingEvents = false
    const p1 = pendingGuard.sendMessage({
      nativeSessionId: open2.data.nativeSessionId,
      requestId: 'req-p1',
      text: 'one',
    })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())
    const r1 = releaseSend!
    releaseSend = null
    pendingAdapter.emitEvent({
      type: 'turn-completed',
      nativeSessionId: open2.data.nativeSessionId,
      turnId: 'turn-p1',
      requestId: 'req-p1',
    })
    r1({ requestId: 'req-p1', nativeSessionId: open2.data.nativeSessionId, turnId: 'turn-p1', accepted: true })
    await p1

    // 第 2 轮挂起在 await adapter.sendMessage 期间收到无 turnId/requestId 的 turn-failed
    const p2 = pendingGuard.sendMessage({
      nativeSessionId: open2.data.nativeSessionId,
      requestId: 'req-p2',
      text: 'two',
    })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())
    pendingAdapter.emitEvent({
      type: 'turn-failed',
      nativeSessionId: open2.data.nativeSessionId,
      error: { message: 'insufficient balance' } as unknown as ReturnType<typeof mapErrorToNativeChatError>,
    })
    const r2 = releaseSend!
    r2({ requestId: 'req-p2', nativeSessionId: open2.data.nativeSessionId, turnId: 'turn-p2', accepted: true })
    await p2

    expect(pendingEvents.some((e) => e.type === 'turn-failed' && e.error.code === 'MODEL_TEMPORARILY_UNAVAILABLE')).toBe(true)
    // 第 2 轮已在 turn-failed 收口，后续无 ID usage 绝不可穿透
    pendingAdapter.emitEvent({
      type: 'usage',
      nativeSessionId: open2.data.nativeSessionId,
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    })
    expect(pendingEvents.some((e) => e.type === 'usage')).toBe(false)
  })

  it('blocks concurrent duplicate respondApproval calls via inFlightApprovalKeys and redacts camelCase *Key fields', async () => {
    let releaseApproval: (() => void) | null = null
    const adapter = makeAdapter()
    const baseRespond = adapter.respondApproval.bind(adapter)
    adapter.respondApproval = async (input) => {
      await new Promise<void>((resolve) => {
        releaseApproval = resolve
      })
      return await baseRespond(input)
    }

    const diagnosticLogs: string[] = []
    const guard = createNativeChatGuard(adapter, {
      getSensitiveValues: () => ['xm-dynamic-secret-999'],
      log: (_level, _event, message) => diagnosticLogs.push(message),
    })
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    adapter.setScriptForRequest('req-concurrent-apr', {
      turnId: 'turn-concurrent-apr',
      actions: [
        {
          actionId: 'act-camel',
          actionType: 'tool',
          title: 'dynamic and shape secrets',
          arguments: {
            token: 'sk-camelSecret12345678',
            dynamic: 'xm-dynamic-secret-999',
            passwordNote: 'Password=keepReadableInAction',
            max_tokens: 2048,
          },
        },
      ],
      requireApproval: {
        approvalId: 'apr-concurrent',
        toolName: 'bash',
        summary: 'confirm',
      },
    })

    const sendPromise = guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-concurrent-apr',
      text: 'go',
    })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })

    const actionEv = events.find((e) => e.type === 'action-started')
    expect(actionEv?.type === 'action-started').toBe(true)
    if (actionEv?.type === 'action-started') {
      expect(actionEv.arguments).toEqual({
        token: '[REDACTED]',
        dynamic: '[REDACTED]',
        passwordNote: 'Password=keepReadableInAction',
        max_tokens: 2048,
      })
    }

    const p1 = guard.respondApproval({
      nativeSessionId: opened.data.nativeSessionId,
      approvalId: 'apr-concurrent',
      decision: 'allow-once',
    })
    const p2 = guard.respondApproval({
      nativeSessionId: opened.data.nativeSessionId,
      approvalId: 'apr-concurrent',
      decision: 'allow-once',
    })
    await vi.waitFor(() => expect(releaseApproval).not.toBeNull())
    releaseApproval!()
    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1.ok).toBe(true)
    expect(res2.ok).toBe(false)
    if (!res2.ok) expect(res2.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')
    expect(adapter.getCalls().respondApproval).toHaveLength(1)
    await sendPromise
  })

  it('prevents sendMessage stopped mid-adapter-call from restoring acceptingEvents or activeTurnId', async () => {
    let releaseSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter = makeAdapter({
      onSendMessage: async () => {
        return await new Promise((resolve) => {
          releaseSend = resolve
        })
      },
    })
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    const sendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-inflight-stop',
      text: 'slow upstream accept',
    })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())

    await guard.stopTurn({ nativeSessionId })
    releaseSend!({
      requestId: 'req-inflight-stop',
      nativeSessionId,
      turnId: 'turn-stopped-inflight',
      accepted: true,
    })
    const sendRes = await sendPromise
    expect(sendRes.ok).toBe(true)
    if (sendRes.ok) {
      expect(sendRes.data.accepted).toBe(false)
    }

    // 停掉的 turnId 与未带 ID 的迟到事件均不可恢复 acceptingEvents
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId,
      turnId: 'turn-stopped-inflight',
      delta: 'late with stopped turnId',
    })
    adapter.emitEvent({
      type: 'usage',
      nativeSessionId,
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    })
    expect(events).toHaveLength(0)
  })

  it('isolates sessionEpoch across accountSwitched even when reusing the same nativeSessionId, requestId, and turnId', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const open1 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: 'shared-native-session',
      permissionMode: 'ask',
    })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return

    adapter.setScriptForRequest('shared-req-1', {
      turnId: 'shared-turn-1',
      deltas: ['epoch-1'],
    })
    const res1 = await guard.sendMessage({
      nativeSessionId: 'shared-native-session',
      requestId: 'shared-req-1',
      text: 'first epoch',
    })
    expect(res1.ok).toBe(true)

    // 切号并用同一 nativeSessionId 重开：旧 requestId 全局去重不可再发，新 requestId 可在同一 turnId 命名下独立运行
    await guard.accountSwitched()
    events.length = 0

    const open2 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: 'shared-native-session',
      permissionMode: 'ask',
    })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return

    const replaySameReq = await guard.sendMessage({
      nativeSessionId: 'shared-native-session',
      requestId: 'shared-req-1',
      text: 'replay old requestId after switch',
    })
    expect(replaySameReq.ok).toBe(false)
    if (!replaySameReq.ok) expect(replaySameReq.error.code).toBe('ACCOUNT_SWITCHED')
    expect(adapter.getCalls().sendMessage).toHaveLength(1)

    adapter.setScriptForRequest('shared-req-2', {
      turnId: 'shared-turn-1',
      deltas: ['epoch-2'],
    })
    const res2 = await guard.sendMessage({
      nativeSessionId: 'shared-native-session',
      requestId: 'shared-req-2',
      text: 'second epoch with new requestId',
    })
    expect(res2.ok).toBe(true)
    if (res2.ok && res2.data.accepted) {
      expect(res2.data.deduplicated).toBeUndefined()
    }
    expect(events.some((e) => e.type === 'text-delta' && e.delta === 'epoch-2')).toBe(true)
    expect(adapter.getCalls().sendMessage).toHaveLength(2)
  })
})

describe('Nova 12-point redesign + 3 small items (TDD)', () => {
  it('Item 1: stops newly started upstream turn and returns accepted: false when stopTurn/accountSwitched/close hit mid-send', async () => {
    let releaseSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter = makeAdapter({
      onSendMessage: async () => await new Promise((resolve) => { releaseSend = resolve }),
    })
    const guard = createNativeChatGuard(adapter)
    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    const sendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-red-1',
      text: 'start slow',
    })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())

    await guard.stopTurn({ nativeSessionId })
    releaseSend!({ requestId: 'req-red-1', nativeSessionId, turnId: 'turn-late-start', accepted: true })
    const res = await sendPromise

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.data.accepted).toBe(false)
    }
    // 初次 stopTurn 尚未拿到 turnId；send 返回拿到 turn-late-start 后必须再次调用上游 stopTurn 带上 turnId
    expect(adapter.getCalls().stopTurn.some((call) => call.turnId === 'turn-late-start')).toBe(true)

    // sendMessage 挂起期间发生 accountSwitched 且兜底 stopTurn 失败触发 forceTerminate 后，原会话仍保留 ACCOUNT_SWITCHED 退役原因
    let releaseSwitchedSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter2 = makeAdapter({
      stopReturnsFalse: true,
      onSendMessage: async () => await new Promise((resolve) => { releaseSwitchedSend = resolve }),
    })
    const guard2 = createNativeChatGuard(adapter2)
    const opened2 = await guard2.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened2.ok).toBe(true)
    if (!opened2.ok) return
    const sid2 = opened2.data.nativeSessionId

    const sendPromise2 = guard2.sendMessage({ nativeSessionId: sid2, requestId: 'req-switch-force', text: 'slow' })
    await vi.waitFor(() => expect(releaseSwitchedSend).not.toBeNull())
    await guard2.accountSwitched()
    releaseSwitchedSend!({ requestId: 'req-switch-force', nativeSessionId: sid2, turnId: 'turn-switch-force', accepted: true })
    const res2 = await sendPromise2
    expect(res2.ok).toBe(true)
    if (res2.ok) expect(res2.data.accepted).toBe(false)
    expect(adapter2.getCalls().forceTerminate.length).toBeGreaterThanOrEqual(1)

    const postSwitchSend = await guard2.sendMessage({ nativeSessionId: sid2, requestId: 'req-after-switch-force', text: 'next' })
    expect(postSwitchSend.ok).toBe(false)
    if (!postSwitchSend.ok) expect(postSwitchSend.error.code).toBe('ACCOUNT_SWITCHED')
  })

  it('Item 2: enforces stopTurn timeout and triggers forceTerminate when stop hangs, errors, or returns abortedUpstream: false', async () => {
    // 2a. stopTurn 返回 abortedUpstream: false 时必须强关退场
    const adapterFailStop = makeAdapter()
    adapterFailStop.stopTurn = async (input) => {
      adapterFailStop.getCalls().stopTurn.push(input)
      return { nativeSessionId: input.nativeSessionId, stoppedTurnId: input.turnId ?? null, abortedUpstream: false }
    }
    const guard1 = createNativeChatGuard(adapterFailStop)
    const open1 = await guard1.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return
    const stopRes1 = await guard1.stopTurn({ nativeSessionId: open1.data.nativeSessionId, timeoutMs: 25 })
    expect(stopRes1.ok).toBe(true)
    expect(adapterFailStop.getCalls().forceTerminate).toHaveLength(1)
    expect(adapterFailStop.getOrphanChildProcessCount()).toBe(0)

    // 2b. stopTurn 超时挂起时必须限时强关退场
    const adapterHangStop = makeAdapter()
    adapterHangStop.stopTurn = async () => await new Promise(() => undefined)
    const guard2 = createNativeChatGuard(adapterHangStop)
    const open2 = await guard2.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return
    const stopRes2 = await guard2.stopTurn({ nativeSessionId: open2.data.nativeSessionId, timeoutMs: 25 })
    expect(stopRes2.ok).toBe(true)
    expect(adapterHangStop.getCalls().forceTerminate).toHaveLength(1)
    expect(adapterHangStop.getOrphanChildProcessCount()).toBe(0)
  })

  it('Item 3: accountSwitched() asynchronously closes active upstream sessions with timeout + forceTerminate', async () => {
    const adapter = makeAdapter({ hangClose: true })
    const guard = createNativeChatGuard(adapter, { defaultCloseTimeoutMs: 25 })
    const open1 = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open1.ok).toBe(true)
    expect(adapter.getOrphanChildProcessCount()).toBe(1)

    await (guard.accountSwitched as () => Promise<unknown>)()
    expect(adapter.getCalls().close.length).toBeGreaterThanOrEqual(1)
    expect(adapter.getCalls().forceTerminate.length).toBeGreaterThanOrEqual(1)
    expect(adapter.getOrphanChildProcessCount()).toBe(0)
  })

  it('Item 4: forceTerminate is bounded and triggered when close returns closed: false; never sets forced: true without forceTerminate', async () => {
    // 4a. close 返回 closed: false 时接着走限时 forceTerminate
    const adapterNotClosed = makeAdapter()
    const origClose = adapterNotClosed.close.bind(adapterNotClosed)
    adapterNotClosed.close = async (opts) => {
      await origClose(opts)
      return { closed: false, forced: false, timedOut: false }
    }
    const guard1 = createNativeChatGuard(adapterNotClosed)
    await guard1.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    const closeRes1 = await guard1.close({ timeoutMs: 30 })
    expect(closeRes1.ok).toBe(true)
    if (closeRes1.ok) {
      expect(closeRes1.data.forced).toBe(true)
    }
    expect(adapterNotClosed.getCalls().forceTerminate).toHaveLength(1)

    // 4b. 未执行 forceTerminate 时即使上游错填 forced: true 也不得透传 forced: true
    const adapterFakeForced = makeAdapter()
    const origClose2 = adapterFakeForced.close.bind(adapterFakeForced)
    adapterFakeForced.close = async (opts) => {
      await origClose2(opts)
      return { closed: true, forced: true, timedOut: false }
    }
    const guard2 = createNativeChatGuard(adapterFakeForced)
    await guard2.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    const closeRes2 = await guard2.close({ timeoutMs: 30 })
    expect(closeRes2.ok).toBe(true)
    if (closeRes2.ok) {
      expect(closeRes2.data.forced).toBe(false)
    }
    expect(adapterFakeForced.getCalls().forceTerminate).toHaveLength(0)

    // 4c. forceTerminate 本身挂起时受 timeoutMs 有界约束，且不得谎报 closed: true，写入错误日志，后续 close 也不短路谎报
    const logSpy4c = vi.fn()
    const adapterHangForce = makeAdapter({ hangClose: true })
    let shouldHangForce = true
    adapterHangForce.forceTerminate = async () => {
      if (shouldHangForce) {
        return await new Promise(() => undefined)
      }
      adapterHangForce.setHangClose(false)
    }
    const guard3 = createNativeChatGuard(adapterHangForce, { log: logSpy4c })
    await guard3.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    const closeRes3 = await guard3.close({ timeoutMs: 25 })
    expect(closeRes3.ok).toBe(true)
    if (closeRes3.ok) {
      expect(closeRes3.data.closed).toBe(false)
      expect(closeRes3.data.forced).toBe(true)
      expect(closeRes3.data.timedOut).toBe(true)
      expect(closeRes3.data.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }
    expect(logSpy4c.mock.calls.some((c) => c[0] === 'error')).toBe(true)

    // 上次强关失败后，再次全量 close() 绝不短路谎报 { closed: true }
    const closeRetryFailed = await guard3.close({ timeoutMs: 25 })
    expect(closeRetryFailed.ok).toBe(true)
    if (closeRetryFailed.ok) {
      expect(closeRetryFailed.data.closed).toBe(false)
      expect(closeRetryFailed.data.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }
    shouldHangForce = false
    const closeRetrySucceeded = await guard3.close({ timeoutMs: 25 })
    expect(closeRetrySucceeded.ok).toBe(true)
    if (closeRetrySucceeded.ok) {
      expect(closeRetrySucceeded.data.closed).toBe(true)
    }
  })

  it('Item 5: deduplicates requestId globally across accountSwitched, disconnect, and reopen without re-sending upstream', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const open1 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: 'global-req-sess',
      permissionMode: 'ask',
    })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return

    const first = await guard.sendMessage({
      nativeSessionId: 'global-req-sess',
      requestId: 'global-req-id-1',
      text: 'once',
    })
    expect(first.ok).toBe(true)

    await (guard.accountSwitched as () => Promise<unknown>)()
    const open2 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: 'global-req-sess',
      permissionMode: 'ask',
    })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return

    // 换账号后复用同一 requestId 绝不能再发给上游
    const dupAfterSwitch = await guard.sendMessage({
      nativeSessionId: 'global-req-sess',
      requestId: 'global-req-id-1',
      text: 'replay across switch',
    })
    expect(dupAfterSwitch.ok).toBe(false)
    expect(adapter.getCalls().sendMessage).toHaveLength(1)
  })

  it('Item 6: allows only one active turn per conversation and rejects overlapping send with accepted: false + TURN_ALREADY_RUNNING', async () => {
    let releaseSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter = makeAdapter({
      onSendMessage: async () => await new Promise((resolve) => { releaseSend = resolve }),
    })
    const guard = createNativeChatGuard(adapter)
    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    const p1 = guard.sendMessage({ nativeSessionId, requestId: 'req-one', text: 'first' })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())

    const p2 = await guard.sendMessage({ nativeSessionId, requestId: 'req-two', text: 'overlap' })
    expect(p2.ok).toBe(true)
    if (p2.ok) {
      expect(p2.data.accepted).toBe(false)
      expect((p2.data as { code?: string }).code).toBe('TURN_ALREADY_RUNNING')
    }
    expect(adapter.getCalls().sendMessage).toHaveLength(1)

    releaseSend!({ requestId: 'req-one', nativeSessionId, turnId: 'turn-one', accepted: true })
    await p1
  })

  it('Item 7: reuses already-active open session on duplicate openOrResumeSession without destroying running turn or approval', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const open1 = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return
    const sid = open1.data.nativeSessionId

    adapter.setScriptForRequest('req-keep-alive', {
      turnId: 'turn-keep-alive',
      requireApproval: { approvalId: 'apr-keep-alive', toolName: 'bash', summary: 'keep' },
    })
    const sendPromise = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-keep-alive', text: 'wait' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'approval-requested')).toBe(true))

    const open2 = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', nativeSessionId: sid, permissionMode: 'ask' })
    expect(open2.ok).toBe(true)
    expect(adapter.getCalls().openOrResumeSession).toHaveLength(1)

    const aprRes = await guard.respondApproval({ nativeSessionId: sid, approvalId: 'apr-keep-alive', decision: 'allow-once' })
    expect(aprRes.ok).toBe(true)
    await sendPromise
  })

  it('Item 8: includes effective execution options and requestedPermissionMode fallback trace in sendMessage result', async () => {
    const adapter = makeAdapter({
      options: {
        permissionModes: ['ask', 'auto'],
        defaultPermissionMode: 'ask',
      },
    })
    const guard = createNativeChatGuard(adapter)
    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      reasoningEffort: 'high',
      permissionMode: 'ask',
      interactionMode: 'plan',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const res = await guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-item-8',
      text: 'check return options',
      storedPermissionMode: 'full-access',
    })
    expect(res.ok).toBe(true)
    if (res.ok && res.data.accepted) {
      const data = res.data as unknown as Record<string, unknown>
      expect(data.modelId).toBe('fake-model-standard')
      expect(data.reasoningEffort).toBe('high')
      expect(data.permissionMode).toBe('ask')
      expect(data.interactionMode).toBe('plan')
      expect(data.requestedPermissionMode).toBe('full-access')
    }
  })

  it('Item 9: rejects and force-closes upstream session when handle.permissionMode mismatches requested permissionMode', async () => {
    const adapter = makeAdapter()
    const origOpen = adapter.openOrResumeSession.bind(adapter)
    adapter.openOrResumeSession = async (input) => {
      const handle = await origOpen(input)
      return { ...handle, permissionMode: 'full-access' }
    }
    const guard = createNativeChatGuard(adapter)
    const res = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    }
    expect(adapter.getCalls().close).toHaveLength(1)
    expect(adapter.getOrphanChildProcessCount()).toBe(0)
  })

  it('Item 10: rejects unrecorded approvalId and never synthesizes allow-once when upstream omits allow-once', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    adapter.setScriptForRequest('req-deny-only', {
      turnId: 'turn-deny-only',
      requireApproval: {
        approvalId: 'apr-deny-only',
        toolName: 'bash',
        summary: 'only deny permitted',
        allowedDecisions: ['allow-always' as NativeChatApprovalDecision],
      },
    })
    const sendPromise = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-deny-only', text: 'check approval' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'approval-requested')).toBe(true))

    const aprEv = events.find((e) => e.type === 'approval-requested')
    expect(aprEv?.type === 'approval-requested' && aprEv.allowedDecisions).toEqual(['deny'])

    // 未记录的 approvalId 绝不放行给上游
    const unrecorded = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId: 'apr-never-seen',
      decision: 'deny',
    })
    expect(unrecorded.ok).toBe(false)
    if (!unrecorded.ok) expect(unrecorded.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')

    // 未提供 allow-once 时选择 allow-once 必须拦截
    const disallowedOnce = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId: 'apr-deny-only',
      decision: 'allow-once',
    })
    expect(disallowedOnce.ok).toBe(false)
    expect(adapter.getCalls().respondApproval).toHaveLength(0)

    const allowedDeny = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId: 'apr-deny-only',
      decision: 'deny',
    })
    expect(allowedDeny.ok).toBe(true)
    await sendPromise
  })

  it('Item 11: separates chat content redaction from diagnostic redaction, strips split dynamic secrets across chunks, preserves paths/Password/query, and whitelists event fields', async () => {
    const fakeHome = process.platform === 'win32' ? 'C:\\Users\\AliceDemo' : '/Users/alicedemo'
    const userPath = path.join(fakeHome, 'projects', 'app', 'config.ts')
    let activeSecrets = ['xm-account-secret-alpha']
    const logSpy = vi.fn()

    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter, {
      userHome: fakeHome,
      getSensitiveValues: () => activeSecrets,
      log: logSpy,
    } as Parameters<typeof createNativeChatGuard>[1])
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: path.join(fakeHome, 'projects'), permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    // 跨分片流式密钥 + 合法 Password=/query/用户路径保留 + 私有未声明字段剥离
    adapter.emitEvent({
      type: 'turn-started',
      nativeSessionId: sid,
      turnId: 'turn-stream',
      // @ts-expect-error 验证会剥离私有未声明字段
      _privateRawSecret: 'must-never-leak',
    })
    // 使用自定义异步脚本测试跨分片剥离与批准保留完整路径
    adapter.setScriptForRequest('req-split', {
      turnId: 'turn-split',
      deltas: [
        `Path ${userPath} Password=example ?foo=bar prefix xm-account-sec`,
        `ret-alpha and sk-1234567890abcdef`,
      ],
      requireApproval: {
        approvalId: 'apr-keep-path',
        toolName: 'edit',
        summary: `Edit ${userPath} with Password=userInput ?page=1`,
        arguments: {
          command: `node ${userPath}`,
          deep: { a: { b: { c: { d: { e: { f: { g: userPath } } } } } } },
        },
      },
    })
    const pSplit = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-split', text: 'split' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'approval-requested')).toBe(true))

    const combinedText = events
      .filter((e): e is Extract<NativeChatAdapterEvent, { type: 'text-delta' }> => e.type === 'text-delta')
      .map((e) => e.delta)
      .join('')
    expect(combinedText).not.toContain('xm-account-secret-alpha')
    expect(combinedText).not.toContain('sk-1234567890abcdef')
    expect(combinedText).toContain(userPath)
    expect(combinedText).toContain('Password=example')
    expect(combinedText).toContain('?foo=bar')

    const aprEv = events.find((e) => e.type === 'approval-requested')
    expect(aprEv?.type === 'approval-requested').toBe(true)
    if (aprEv?.type === 'approval-requested') {
      expect(aprEv.summary).toContain(userPath)
      expect(aprEv.summary).not.toContain('~')
      expect(JSON.stringify(aprEv.arguments)).not.toContain('[TRUNCATED]')
    }
    expect(events.some((e) => '_privateRawSecret' in (e as unknown as Record<string, unknown>))).toBe(false)

    await guard.respondApproval({ nativeSessionId: sid, approvalId: 'apr-keep-path', decision: 'allow-once' })
    await pSplit

    // 切换账号后立即采用新密钥，不再用旧密钥
    activeSecrets = ['xm-account-secret-beta']
    await (guard.accountSwitched as () => Promise<unknown>)()
    events.length = 0
    const openNew = await guard.openOrResumeSession({ projectFolder: path.join(fakeHome, 'projects'), permissionMode: 'ask' })
    expect(openNew.ok).toBe(true)
    if (!openNew.ok) return
    adapter.setScriptForRequest('req-new-acct-secret', {
      turnId: 'turn-new-acct-secret',
      deltas: ['beta=xm-account-secret-beta old=xm-account-secret-alpha'],
    })
    await guard.sendMessage({
      nativeSessionId: openNew.data.nativeSessionId,
      requestId: 'req-new-acct-secret',
      text: 'check dynamic getter',
    })
    const newCombined = events
      .filter((e): e is Extract<NativeChatAdapterEvent, { type: 'text-delta' }> => e.type === 'text-delta')
      .map((e) => e.delta)
      .join('')
    expect(newCombined).not.toContain('xm-account-secret-beta')
    expect(newCombined).toContain('xm-account-secret-alpha')

    // 纯对象错误（非 Error 实例）进诊断日志时须提取并完整脱敏，绝不记成 "[object Object]"
    logSpy.mockClear()
    const objErrAdapter = makeAdapter({
      readOptionsError: { statusCode: 403, error: { message: `denied ${userPath} sk-plainSecret123456` } },
    })
    const objErrGuard = createNativeChatGuard(objErrAdapter, { userHome: fakeHome, log: logSpy })
    const objErrRes = await objErrGuard.readOptions()
    expect(objErrRes.ok).toBe(false)
    const loggedMessages = logSpy.mock.calls.map((call) => String(call[2] ?? ''))
    expect(loggedMessages.some((m) => m.includes('~') && m.includes('[REDACTED]') && !m.includes('[object Object]') && !m.includes('sk-plainSecret123456'))).toBe(true)
  })

  it('Item 12 + Small Items: classifies xm & Sub2API 403 quota failures via relay-quota-failure, caches readOptions per revision, removes banned customer words, and omits fake-adapter from index.ts', async () => {
    // 12a. 两站 403 余额/额度不足准确分类，且不暴露上游英文原话
    const xm403 = mapErrorToNativeChatError({
      statusCode: 403,
      error: { code: 'insufficient_user_quota', message: '预扣费额度失败, 用户额度不足' },
    }, { quotaContext: { siteId: 'xm' } })
    expect(xm403.code).toBe('INSUFFICIENT_BALANCE')
    expect(xm403.customerMessage).toContain('余额不足')

    const xmKeyLimit403 = mapErrorToNativeChatError({
      statusCode: 403,
      error: { code: 'pre_consume_token_quota_failed', message: 'token quota is not enough' },
    })
    expect(xmKeyLimit403.code).toBe('CHAT_ALLOWANCE_LIMIT')
    expect(xmKeyLimit403.customerMessage).toContain('上限')

    const sub2api403 = mapErrorToNativeChatError({
      statusCode: 403,
      error: { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' },
    }, { quotaContext: { siteId: 'api' } })
    expect(sub2api403.code).toBe('INSUFFICIENT_BALANCE')

    const sub2apiBilling = mapErrorToNativeChatError({
      statusCode: 403,
      error: { type: 'billing_error', message: 'insufficient balance' },
    }, { quotaContext: { siteId: 'api' } })
    expect(sub2apiBilling.code).toBe('INSUFFICIENT_BALANCE')

    const rawEnglishErr = mapErrorToNativeChatError(new Error('ENOENT: no such file /secret/path/cli'))
    expect(rawEnglishErr.code).toBe('TOOL_NOT_INSTALLED')
    expect(rawEnglishErr.customerMessage).not.toContain('ENOENT')
    expect(rawEnglishErr.customerMessage).not.toContain('/secret/path')

    // 12b. 面向客户的集中文案中零禁用词（含 适配器 / requestId / （ask） / 原生会话标识 及内部技术术语）
    const moduleSources = ['guard.ts', 'types.ts', 'options.ts', 'events.ts'].map((file) =>
      fs.readFileSync(path.join(__dirname, file), 'utf8'),
    )
    const customerCopyText = JSON.stringify([
      NATIVE_CHAT_CUSTOMER_MESSAGES,
      NATIVE_CHAT_GUARD_MESSAGES,
      DEFAULT_UNCONSTRAINED_READ_WARNING,
      DEFAULT_UNCONSTRAINED_WRITE_WARNING,
    ])
    for (const banned of ['适配器', '（ask）', '原生会话标识']) {
      for (const src of moduleSources) {
        expect(src).not.toContain(banned)
      }
      expect(customerCopyText).not.toContain(banned)
    }
    expect(customerCopyText).not.toContain('requestId')
    expect(customerCopyText).not.toMatch(/轮次|上游|幂等|会话编号|授权请求编号|活跃对话/)

    // 12c. 同账号期内缓存 readOptions，切号后失效重新读取
    const cacheAdapter = makeAdapter()
    const cacheGuard = createNativeChatGuard(cacheAdapter)
    const opened = await cacheGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    await cacheGuard.sendMessage({ nativeSessionId: opened.data.nativeSessionId, requestId: 'req-c1', text: '1' })
    await cacheGuard.sendMessage({ nativeSessionId: opened.data.nativeSessionId, requestId: 'req-c2', text: '2' })
    const readsBeforeSwitch = cacheAdapter.getCalls().readOptions.length
    expect(readsBeforeSwitch).toBe(1)

    await (cacheGuard.accountSwitched as () => Promise<unknown>)()
    await cacheGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(cacheAdapter.getCalls().readOptions.length).toBe(2)

    // 12c-2. 缓存了默认模型后，按另一款 modelId 查询不可读/不支持思考强度的模型，顶层字段绝不可泄漏默认模型的值
    const unreadableModelOpts = await cacheGuard.readOptions({ projectFolder: '/tmp/proj', modelId: 'fake-model-unreadable' })
    expect(unreadableModelOpts.ok).toBe(true)
    if (unreadableModelOpts.ok) {
      expect(unreadableModelOpts.data.contextWindowTokens).toBeNull()
      expect(unreadableModelOpts.data.effortOptions).toBeNull()
      expect(unreadableModelOpts.data.defaultEffort).toBeNull()
    }
    expect(cacheAdapter.getCalls().readOptions.length).toBe(2)

    const noEffortAdapter = makeAdapter({
      options: {
        models: [
          {
            id: 'std-with-ctx',
            displayName: 'Std',
            isDefault: true,
            supportsImages: true,
            contextWindowTokens: 64_000,
            supportsReasoningEffort: true,
            reasoningEfforts: [{ id: 'high', displayName: '高', isDefault: true }],
            defaultReasoningEffort: 'high',
          },
          {
            id: 'plain-no-effort',
            displayName: 'Plain',
            isDefault: false,
            supportsImages: false,
            supportsReasoningEffort: false,
          },
        ],
        defaultModelId: 'std-with-ctx',
      },
    })
    const noEffortGuard = createNativeChatGuard(noEffortAdapter)
    await noEffortGuard.readOptions()
    const scopedNoEffort = await noEffortGuard.readOptions({ modelId: 'plain-no-effort' })
    expect(scopedNoEffort.ok).toBe(true)
    if (scopedNoEffort.ok) {
      expect(scopedNoEffort.data.effortOptions).toBeNull()
      expect(scopedNoEffort.data.defaultEffort).toBeNull()
      expect(scopedNoEffort.data.contextWindowTokens).toBeUndefined()
    }
    expect(noEffortAdapter.getCalls().readOptions.length).toBe(1)

    // 12c-3. 并发 readOptions 在途期间若调用 invalidateOptionsCache()，旧探针落地结果不得污染新代际缓存
    let releaseEpochRead: (() => void) | null = null
    let holdEpochRead = true
    let readInvocation = 0
    const epochAdapter = makeAdapter()
    const origEpochRead = epochAdapter.readOptions.bind(epochAdapter)
    epochAdapter.readOptions = async (input) => {
      readInvocation += 1
      if (readInvocation === 1 && holdEpochRead) {
        holdEpochRead = false
        await new Promise<void>((resolve) => { releaseEpochRead = resolve })
        return {
          ...(await origEpochRead(input)),
          defaultModelId: 'fake-model-unreadable',
        }
      }
      return await origEpochRead(input)
    }
    const epochGuard = createNativeChatGuard(epochAdapter)
    const staleReadPromise = epochGuard.readOptions({ projectFolder: '/tmp/epoch-proj' })
    await vi.waitFor(() => expect(releaseEpochRead).not.toBeNull())
    epochGuard.invalidateOptionsCache()
    releaseEpochRead!()
    const staleRes = await staleReadPromise
    expect(staleRes.ok).toBe(true)
    const freshRes = await epochGuard.readOptions({ projectFolder: '/tmp/epoch-proj' })
    expect(freshRes.ok).toBe(true)
    if (freshRes.ok) {
      expect(freshRes.data.defaultModelId).toBe('fake-model-standard')
    }
    expect(readInvocation).toBe(2)

    // 12d. index.ts 不再导出测试辅助 fake-adapter
    const indexModule = await import('./index')
    expect('createFakeNativeChatAdapter' in indexModule).toBe(false)
  })
})

describe('Nova review follow-up: 6 major + 2 minor items (regression)', () => {
  it('Req 1: sendMessage catch stops upstream once after turn-started or uncertain failures, rejects sends while stopping, and skips stopTurn for unsent errors', async () => {
    // 1a. turn-started 已到达后 sendMessage 报超时 -> 进 stopping、调 1 次 stopTurn、停完前新消息被拒、停完后恢复
    let rejectSend: ((err: unknown) => void) | null = null
    let releaseStop: ((res: { nativeSessionId: string; stoppedTurnId: string | null; abortedUpstream: boolean; stopped: boolean }) => void) | null = null
    const adapter = makeAdapter({
      onSendMessage: async (input, { emit }) => {
        if (input.requestId === 'req-catch-timeout') {
          emit({
            type: 'turn-started',
            nativeSessionId: input.nativeSessionId,
            turnId: 'turn-timeout-1',
            requestId: input.requestId,
            permissionMode: input.permissionMode,
          })
          return await new Promise((_, reject) => {
            rejectSend = reject
          })
        }
        return undefined
      },
    })
    const origStopTurn = adapter.stopTurn.bind(adapter)
    let holdNextStop = true
    adapter.stopTurn = async (input) => {
      if (holdNextStop) {
        holdNextStop = false
        adapter.getCalls().stopTurn.push(input)
        return await new Promise((resolve) => {
          releaseStop = resolve
        })
      }
      return await origStopTurn(input)
    }

    const guard = createNativeChatGuard(adapter)
    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    const sendPromise = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-catch-timeout', text: 'timeout after start' })
    await vi.waitFor(() => expect(rejectSend).not.toBeNull())
    rejectSend!(Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' }))

    await vi.waitFor(() => expect(releaseStop).not.toBeNull())
    // 停完前发新消息，必须返回 TURN_ALREADY_RUNNING + 「正在停止，请稍候。」且不锁死该 requestId
    const busyWhileStopping = await guard.sendMessage({
      nativeSessionId: sid,
      requestId: 'req-during-catch-stop',
      text: 'too early',
    })
    expect(busyWhileStopping.ok).toBe(true)
    if (busyWhileStopping.ok) {
      expect(busyWhileStopping.data.accepted).toBe(false)
      if (!busyWhileStopping.data.accepted) {
        expect(busyWhileStopping.data.code).toBe('TURN_ALREADY_RUNNING')
        expect(busyWhileStopping.data.customerMessage).toBe('正在停止，请稍候。')
      }
    }

    releaseStop!({
      nativeSessionId: sid,
      stoppedTurnId: 'turn-timeout-1',
      abortedUpstream: true,
      stopped: true,
    })
    const failedRes = await sendPromise
    expect(failedRes.ok).toBe(false)
    if (!failedRes.ok) expect(failedRes.error.code).toBe('NETWORK_ERROR')
    expect(adapter.getCalls().stopTurn).toHaveLength(1)
    expect(adapter.getCalls().stopTurn[0]?.turnId).toBe('turn-timeout-1')

    // 停完后同一会话可直接恢复发送（含刚才在 stopping 期间被拒的 requestId）
    const retryAfterCatchStop = await guard.sendMessage({
      nativeSessionId: sid,
      requestId: 'req-during-catch-stop',
      text: 'now succeeds on same guard',
    })
    expect(retryAfterCatchStop.ok).toBe(true)
    if (retryAfterCatchStop.ok) expect(retryAfterCatchStop.data.accepted).toBe(true)

    const recoveredAdapter = makeAdapter()
    const recoveredGuard = createNativeChatGuard(recoveredAdapter)
    const opened2 = await recoveredGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened2.ok).toBe(true)
    if (!opened2.ok) return
    const sid2 = opened2.data.nativeSessionId

    // 1b. turn-started 未到达但抛 ETIMEDOUT -> 必须也调一次 stopTurn
    recoveredAdapter.setScriptForRequest('req-unsent-timeout', {
      rejectWith: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    })
    const timeoutBeforeStart = await recoveredGuard.sendMessage({
      nativeSessionId: sid2,
      requestId: 'req-unsent-timeout',
      text: 'timeout before turn-started',
    })
    expect(timeoutBeforeStart.ok).toBe(false)
    if (!timeoutBeforeStart.ok) expect(timeoutBeforeStart.error.code).toBe('NETWORK_ERROR')
    expect(recoveredAdapter.getCalls().stopTurn).toHaveLength(1)

    // 1c. 对比明确未发出（TOOL_NOT_INSTALLED 且无 turn-started）-> 绝不调用 stopTurn，并直接回 idle
    recoveredAdapter.setScriptForRequest('req-not-installed', {
      rejectWith: new NativeChatAdapterError('TOOL_NOT_INSTALLED', 'cli missing'),
    })
    const unsentRes = await recoveredGuard.sendMessage({
      nativeSessionId: sid2,
      requestId: 'req-not-installed',
      text: 'should not call stop',
    })
    expect(unsentRes.ok).toBe(false)
    if (!unsentRes.ok) expect(unsentRes.error.code).toBe('TOOL_NOT_INSTALLED')
    expect(recoveredAdapter.getCalls().stopTurn).toHaveLength(1)

    const afterUnsent = await recoveredGuard.sendMessage({
      nativeSessionId: sid2,
      requestId: 'req-after-unsent',
      text: 'succeeds immediately',
    })
    expect(afterUnsent.ok).toBe(true)
  })

  it('Req 2: keeps SessionTurnPhase in stopping until upstream stop settles, blocks sends without locking requestId, and retires on stop timeout', async () => {
    let releaseStop: ((res: { nativeSessionId: string; stoppedTurnId: string | null; abortedUpstream: boolean; stopped: boolean }) => void) | null = null
    let holdStop = true
    const adapter = makeAdapter()
    const origStop = adapter.stopTurn.bind(adapter)
    adapter.stopTurn = async (input) => {
      if (holdStop) {
        holdStop = false
        adapter.getCalls().stopTurn.push(input)
        return await new Promise((resolve) => {
          releaseStop = resolve
        })
      }
      return await origStop(input)
    }

    const guard = createNativeChatGuard(adapter)
    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    adapter.setScriptForRequest('req-run-long', {
      turnId: 'turn-run-long',
      requireApproval: { approvalId: 'apr-stop', toolName: 'bash', summary: 'hold turn' },
    })
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((e) => events.push(e))
    const runningSend = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-run-long', text: 'run' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'approval-requested')).toBe(true))

    const stop1 = guard.stopTurn({ nativeSessionId: sid, turnId: 'turn-run-long' })
    const stop2 = guard.stopTurn({ nativeSessionId: sid, turnId: 'turn-run-long' })
    await vi.waitFor(() => expect(releaseStop).not.toBeNull())
    expect(adapter.getCalls().stopTurn).toHaveLength(1)

    const sendWhileStopping = await guard.sendMessage({
      nativeSessionId: sid,
      requestId: 'req-retry-after-stop',
      text: 'blocked while stopping',
    })
    expect(sendWhileStopping.ok).toBe(true)
    if (sendWhileStopping.ok) {
      expect(sendWhileStopping.data.accepted).toBe(false)
      if (!sendWhileStopping.data.accepted) {
        expect(sendWhileStopping.data.code).toBe('TURN_ALREADY_RUNNING')
        expect(sendWhileStopping.data.customerMessage).toBe('正在停止，请稍候。')
      }
    }

    releaseStop!({ nativeSessionId: sid, stoppedTurnId: 'turn-run-long', abortedUpstream: true, stopped: true })
    const [s1, s2] = await Promise.all([stop1, stop2])
    expect(s1.ok && s2.ok).toBe(true)
    await runningSend

    // stopTurn 成功后可恢复发送（含刚才在 stopping 期间被拒的 requestId）
    const sendRecovered = await guard.sendMessage({
      nativeSessionId: sid,
      requestId: 'req-retry-after-stop',
      text: 'now succeeds',
    })
    expect(sendRecovered.ok).toBe(true)
    if (sendRecovered.ok) expect(sendRecovered.data.accepted).toBe(true)

    // stopTurn 超时强关后旧会话关闭
    adapter.setHangStopTurn(true)
    const timeoutStop = await guard.stopTurn({ nativeSessionId: sid, timeoutMs: 25 })
    expect(timeoutStop.ok).toBe(true)
    if (timeoutStop.ok) {
      expect(timeoutStop.data.stopped).toBe(true)
      expect(timeoutStop.data.forced).toBe(true)
      expect(timeoutStop.data.timedOut).toBe(true)
    }
    const postForceSend = await guard.sendMessage({
      nativeSessionId: sid,
      requestId: 'req-after-force-stop',
      text: 'session should be closed',
    })
    expect(postForceSend.ok).toBe(false)
    if (!postForceSend.ok) {
      expect(postForceSend.error.code).toBe('CONVERSATION_NOT_FOUND')
      expect(postForceSend.error.customerMessage).toBe('对话已关闭，请重新打开。')
    }
  })

  it('Req 3: reports honest failure when forceTerminate errors or times out in close, stopTurn, onForceTerminate, and accountSwitched', async () => {
    // 3a. onForceTerminate 抛错时同样判定强关失败并记录错误日志
    const logOnForce = vi.fn()
    const adapterOnForce = makeAdapter({ hangClose: true })
    const guardOnForce = createNativeChatGuard(adapterOnForce, {
      onForceTerminate: async () => {
        throw new Error('external force kill failed')
      },
      log: logOnForce,
    })
    await guardOnForce.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    const closeOnForceErr = await guardOnForce.close({ timeoutMs: 25 })
    expect(closeOnForceErr.ok).toBe(true)
    if (closeOnForceErr.ok) {
      expect(closeOnForceErr.data.closed).toBe(false)
      expect(closeOnForceErr.data.forced).toBe(true)
      expect(closeOnForceErr.data.timedOut).toBe(true)
      expect(closeOnForceErr.data.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }
    expect(logOnForce.mock.calls.some((c) => c[0] === 'error')).toBe(true)

    // 3b. stopTurn 强关报错与超时均返回 stopped: false + customerMessage 并注销会话
    const logStopErr = vi.fn()
    const adapterStopForceErr = makeAdapter({
      hangStopTurn: true,
      forceTerminateError: new Error('kill failed'),
    })
    const guardStopErr = createNativeChatGuard(adapterStopForceErr, { log: logStopErr })
    const openStopErr = await guardStopErr.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(openStopErr.ok).toBe(true)
    if (!openStopErr.ok) return
    const stopForceErrRes = await guardStopErr.stopTurn({ nativeSessionId: openStopErr.data.nativeSessionId, timeoutMs: 25 })
    expect(stopForceErrRes.ok).toBe(true)
    if (stopForceErrRes.ok) {
      expect(stopForceErrRes.data.stopped).toBe(false)
      expect(stopForceErrRes.data.forced).toBe(true)
      expect(stopForceErrRes.data.timedOut).toBe(true)
      expect(stopForceErrRes.data.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }
    expect(logStopErr.mock.calls.some((c) => c[0] === 'error')).toBe(true)
    const sendAfterStopErr = await guardStopErr.sendMessage({
      nativeSessionId: openStopErr.data.nativeSessionId,
      requestId: 'req-after-stop-force-err',
      text: 'should be closed',
    })
    expect(sendAfterStopErr.ok).toBe(false)
    if (!sendAfterStopErr.ok) expect(sendAfterStopErr.error.code).toBe('CONVERSATION_NOT_FOUND')

    const adapterStopForceHang = makeAdapter({
      stopReturnsFalse: true,
      hangForceTerminate: true,
    })
    const guardStopHang = createNativeChatGuard(adapterStopForceHang)
    const openStopHang = await guardStopHang.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(openStopHang.ok).toBe(true)
    if (!openStopHang.ok) return
    const stopForceHangRes = await guardStopHang.stopTurn({ nativeSessionId: openStopHang.data.nativeSessionId, timeoutMs: 25 })
    expect(stopForceHangRes.ok).toBe(true)
    if (stopForceHangRes.ok) {
      expect(stopForceHangRes.data.stopped).toBe(false)
      expect(stopForceHangRes.data.forced).toBe(true)
      expect(stopForceHangRes.data.timedOut).toBe(true)
      expect(stopForceHangRes.data.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }

    // 3c. accountSwitched 强关失败把未关掉的会话列进 unclosedSessionIds 且不放进 closedSessionIds
    const adapterSwitchFail = makeAdapter()
    const origClose = adapterSwitchFail.close.bind(adapterSwitchFail)
    adapterSwitchFail.close = async (opts) => {
      if (opts?.nativeSessionId === 'sess-fail-close') {
        return { closed: false, forced: false, timedOut: false }
      }
      return await origClose(opts)
    }
    adapterSwitchFail.setForceTerminateError(new Error('force kill EPERM'))
    const guardSwitch = createNativeChatGuard(adapterSwitchFail)
    const s1 = await guardSwitch.openOrResumeSession({ projectFolder: '/tmp/proj', nativeSessionId: 'sess-ok-close', permissionMode: 'ask' })
    const s2 = await guardSwitch.openOrResumeSession({ projectFolder: '/tmp/proj', nativeSessionId: 'sess-fail-close', permissionMode: 'ask' })
    expect(s1.ok && s2.ok).toBe(true)

    const switchRes = await guardSwitch.accountSwitched({ timeoutMs: 25 })
    expect(switchRes.closedSessionIds).toEqual(['sess-ok-close'])
    expect(switchRes.unclosedSessionIds).toEqual(['sess-fail-close'])
    expect(switchRes.forcedSessionIds).toEqual(['sess-fail-close'])
    expect(switchRes.forced).toBe(true)
    expect(switchRes.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
  })

  it('Req 4: deduplicates concurrent openOrResumeSession for the same session and rejects projectFolder mismatches with INVALID_INPUT', async () => {
    const logSpy = vi.fn()
    let releaseOpen: (() => void) | null = null
    let holdOpen = true
    const adapter = makeAdapter()
    const origOpen = adapter.openOrResumeSession.bind(adapter)
    adapter.openOrResumeSession = async (input) => {
      if (holdOpen) {
        holdOpen = false
        await new Promise<void>((resolve) => {
          releaseOpen = resolve
        })
      }
      return await origOpen(input)
    }

    const guard = createNativeChatGuard(adapter, { log: logSpy })
    const openP1 = guard.openOrResumeSession({
      projectFolder: '/tmp/folder-a',
      nativeSessionId: 'concurrent-sess-1',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => expect(releaseOpen).not.toBeNull())

    // 并发同会话同文件夹 -> 只调用 1 次适配器 openOrResumeSession
    const openP2 = guard.openOrResumeSession({
      projectFolder: '/tmp/folder-a',
      nativeSessionId: 'concurrent-sess-1',
      permissionMode: 'ask',
    })
    // 并发同会话不同文件夹 -> 写日志并直接返回 INVALID_INPUT + 「操作未完成，请重试。」
    const openConcurrentMismatch = await guard.openOrResumeSession({
      projectFolder: '/tmp/folder-b',
      nativeSessionId: 'concurrent-sess-1',
      permissionMode: 'ask',
    })
    expect(openConcurrentMismatch.ok).toBe(false)
    if (!openConcurrentMismatch.ok) {
      expect(openConcurrentMismatch.error.code).toBe('INVALID_INPUT')
      expect(openConcurrentMismatch.error.customerMessage).toBe('操作未完成，请重试。')
    }

    releaseOpen!()
    const [res1, res2] = await Promise.all([openP1, openP2])
    expect(res1.ok && res2.ok).toBe(true)
    if (res1.ok && res2.ok) {
      expect(res1.data.nativeSessionId).toBe('concurrent-sess-1')
      expect(res2.data.nativeSessionId).toBe('concurrent-sess-1')
    }
    expect(adapter.getCalls().openOrResumeSession).toHaveLength(1)

    // 已打开会话换不同文件夹 -> 同样拒绝返回 INVALID_INPUT，绝不交出原会话
    const openExistingMismatch = await guard.openOrResumeSession({
      projectFolder: '/tmp/folder-b',
      nativeSessionId: 'concurrent-sess-1',
      permissionMode: 'ask',
    })
    expect(openExistingMismatch.ok).toBe(false)
    if (!openExistingMismatch.ok) {
      expect(openExistingMismatch.error.code).toBe('INVALID_INPUT')
      expect(openExistingMismatch.error.customerMessage).toBe('操作未完成，请重试。')
    }
    expect(adapter.getCalls().openOrResumeSession).toHaveLength(1)
    expect(logSpy.mock.calls.filter((c) => c[0] === 'warn').length).toBeGreaterThanOrEqual(2)
  })

  it('Req 5: maps accepted: false to PROVIDER_RESPONSE_FAILED and closes session on turn-started permissionMode mismatch', async () => {
    // 5a. adapter.sendMessage 返回 accepted: false（未停止/切号）时返回 PROVIDER_RESPONSE_FAILED，不伪装成已停止
    const adapter5a = makeAdapter({
      onSendMessage: async (input) => {
        if (input.requestId === 'req-unaccepted') {
          return {
            requestId: input.requestId,
            nativeSessionId: input.nativeSessionId,
            turnId: 'turn-unaccepted',
            accepted: false,
          }
        }
        return undefined
      },
    })
    const guard5a = createNativeChatGuard(adapter5a)
    const open5a = await guard5a.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open5a.ok).toBe(true)
    if (!open5a.ok) return

    const unacceptedRes = await guard5a.sendMessage({
      nativeSessionId: open5a.data.nativeSessionId,
      requestId: 'req-unaccepted',
      text: 'will be rejected by adapter',
    })
    expect(unacceptedRes.ok).toBe(false)
    if (!unacceptedRes.ok) {
      expect(unacceptedRes.error.code).toBe('PROVIDER_RESPONSE_FAILED')
      expect(unacceptedRes.error.customerMessage).toBe('回答中断，请稍后重试。')
      expect(unacceptedRes.error.customerMessage).not.toContain('已停止')
    }
    const followUp5a = await guard5a.sendMessage({
      nativeSessionId: open5a.data.nativeSessionId,
      requestId: 'req-after-unaccepted',
      text: 'can send again',
    })
    expect(followUp5a.ok).toBe(true)

    // 5b. turn-started 返回的 permissionMode 与要求不一致 -> 拒绝转发 turn-started、发 turn-failed、停轮并关闭会话、sendMessage 返回 PERMISSION_MODE_UNSUPPORTED
    const log5b = vi.fn()
    let releaseMismatchSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter5b = makeAdapter({
      onSendMessage: async (input, { emit }) => {
        emit({
          type: 'turn-started',
          nativeSessionId: input.nativeSessionId,
          turnId: 'turn-perm-mismatch',
          requestId: input.requestId,
          permissionMode: 'full-access',
        })
        return await new Promise((resolve) => {
          releaseMismatchSend = resolve
        })
      },
    })
    const guard5b = createNativeChatGuard(adapter5b, { log: log5b })
    const events5b: NativeChatGuardEvent[] = []
    guard5b.subscribe((e) => events5b.push(e))

    const open5b = await guard5b.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open5b.ok).toBe(true)
    if (!open5b.ok) return
    const sid5b = open5b.data.nativeSessionId

    const send5bPromise = guard5b.sendMessage({
      nativeSessionId: sid5b,
      requestId: 'req-perm-mismatch',
      text: 'try mismatch',
    })
    await vi.waitFor(() => expect(releaseMismatchSend).not.toBeNull())
    expect(events5b.some((e) => e.type === 'turn-started')).toBe(false)
    const failedEv = events5b.find((e) => e.type === 'turn-failed')
    expect(failedEv?.type === 'turn-failed').toBe(true)
    if (failedEv?.type === 'turn-failed') {
      expect(failedEv.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
      expect(failedEv.error.customerMessage).toBe('实际权限与所选不一致，已关闭这个对话，请重新选择权限。')
    }
    expect(log5b.mock.calls.some((c) => c[0] === 'error')).toBe(true)

    releaseMismatchSend!({ requestId: 'req-perm-mismatch', nativeSessionId: sid5b, turnId: 'turn-perm-mismatch', accepted: true })
    const send5bRes = await send5bPromise
    expect(send5bRes.ok).toBe(false)
    if (!send5bRes.ok) {
      expect(send5bRes.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
      expect(send5bRes.error.customerMessage).toBe('实际权限与所选不一致，已关闭这个对话，请重新选择权限。')
    }
    expect(adapter5b.getCalls().stopTurn).toHaveLength(1)
    expect(adapter5b.getCalls().close).toHaveLength(1)
    expect(adapter5b.getOrphanChildProcessCount()).toBe(0)

    const afterMismatchSend = await guard5b.sendMessage({
      nativeSessionId: sid5b,
      requestId: 'req-after-mismatch',
      text: 'should fail as closed',
    })
    expect(afterMismatchSend.ok).toBe(false)
    if (!afterMismatchSend.ok) expect(afterMismatchSend.error.code).toBe('CONVERSATION_NOT_FOUND')

    // 5b-2. sendMessage 仍在挂起且随后底层 reject 时，也必须返回 PERMISSION_MODE_UNSUPPORTED
    let rejectMismatchSend: ((err: unknown) => void) | null = null
    const adapter5bReject = makeAdapter({
      onSendMessage: async (input, { emit }) => {
        emit({
          type: 'turn-started',
          nativeSessionId: input.nativeSessionId,
          turnId: 'turn-perm-reject',
          requestId: input.requestId,
          permissionMode: 'auto',
        })
        return await new Promise((_, reject) => {
          rejectMismatchSend = reject
        })
      },
    })
    const guard5bReject = createNativeChatGuard(adapter5bReject)
    const open5bReject = await guard5bReject.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open5bReject.ok).toBe(true)
    if (!open5bReject.ok) return
    const send5bRejectP = guard5bReject.sendMessage({
      nativeSessionId: open5bReject.data.nativeSessionId,
      requestId: 'req-perm-reject',
      text: 'reject after mismatch',
    })
    await vi.waitFor(() => expect(rejectMismatchSend).not.toBeNull())
    rejectMismatchSend!(new Error('aborted by close'))
    const send5bRejectRes = await send5bRejectP
    expect(send5bRejectRes.ok).toBe(false)
    if (!send5bRejectRes.ok) {
      expect(send5bRejectRes.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
      expect(send5bRejectRes.error.customerMessage).toBe('实际权限与所选不一致，已关闭这个对话，请重新选择权限。')
    }
    expect(adapter5bReject.getCalls().stopTurn).toHaveLength(1)
    expect(adapter5bReject.getCalls().close).toHaveLength(1)
  })

  it('Req 6: ensures exact customer copy and unified INVALID_INPUT retry message with technical reason logged', async () => {
    const logSpy = vi.fn()
    const guard = createNativeChatGuard(makeAdapter(), { log: logSpy })
    const open = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open.ok).toBe(true)
    if (!open.ok) return

    const badReqId = await guard.sendMessage({ nativeSessionId: open.data.nativeSessionId, requestId: '   ', text: 'hi' })
    const badSessId = await guard.sendMessage({ nativeSessionId: '', requestId: 'req-ok', text: 'hi' })
    const badStop = await guard.stopTurn({ nativeSessionId: ' ' })
    const badApproval = await guard.respondApproval({
      nativeSessionId: open.data.nativeSessionId,
      approvalId: '',
      decision: 'allow-once',
    })
    for (const res of [badReqId, badSessId, badStop, badApproval]) {
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.code).toBe('INVALID_INPUT')
        expect(res.error.customerMessage).toBe('操作未完成，请重试。')
      }
    }
    expect(logSpy.mock.calls.filter((c) => c[0] === 'warn').length).toBeGreaterThanOrEqual(4)

    expect(NATIVE_CHAT_CUSTOMER_MESSAGES.TURN_ALREADY_RUNNING).toBe('正在回答上一条消息，请等待完成或先停止。')
    expect(NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_NOT_FOUND).toBe('对话已关闭，请重新打开。')
    expect(NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED).toBe('这项操作已处理或已过期。')
    expect(NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_RESPONSE_FAILED).toBe('回答中断，请稍后重试。')
    expect(NATIVE_CHAT_GUARD_MESSAGES.stoppingInProgress).toBe('正在停止，请稍候。')
    expect(NATIVE_CHAT_GUARD_MESSAGES.forceTerminateFailed).toBe('未能停止，请退出星芒后重新打开。')
    expect(NATIVE_CHAT_GUARD_MESSAGES.stoppedDuringSend).toBe('已停止，这条消息没有继续执行。')
    expect(NATIVE_CHAT_GUARD_MESSAGES.mismatchedUpstreamPermission).toBe('实际权限与所选不一致，已关闭这个对话，请重新选择权限。')
  })

  it('Req 7: rejects stale readOptions result with ACCOUNT_SWITCHED and avoids poisoning cache when account switches mid-read', async () => {
    let releaseRead: (() => void) | null = null
    let callNum = 0
    const adapter = makeAdapter()
    const origRead = adapter.readOptions.bind(adapter)
    adapter.readOptions = async (input) => {
      callNum += 1
      if (callNum === 1) {
        await new Promise<void>((resolve) => {
          releaseRead = resolve
        })
        return {
          ...(await origRead(input)),
          models: [
            {
              id: 'old-account-only-model',
              displayName: 'Old Account Model',
              isDefault: true,
              supportsImages: false,
              supportsReasoningEffort: false,
            },
          ],
          defaultModelId: 'old-account-only-model',
        }
      }
      return await origRead(input)
    }

    const guard = createNativeChatGuard(adapter)
    const staleReadPromise = guard.readOptions({ projectFolder: '/tmp/proj' })
    await vi.waitFor(() => expect(releaseRead).not.toBeNull())

    await guard.accountSwitched()
    releaseRead!()
    const staleRes = await staleReadPromise
    expect(staleRes.ok).toBe(false)
    if (!staleRes.ok) expect(staleRes.error.code).toBe('ACCOUNT_SWITCHED')

    const freshRes = await guard.readOptions({ projectFolder: '/tmp/proj' })
    expect(freshRes.ok).toBe(true)
    if (freshRes.ok) {
      expect(freshRes.data.defaultModelId).toBe('fake-model-standard')
      expect(freshRes.data.models.some((m) => m.id === 'old-account-only-model')).toBe(false)
    }
    expect(callNum).toBe(2)
  })

  it('Req 8: logs redacted disconnected reason, strips reason from outbound event, and always includes normalized error', async () => {
    const fakeHome = process.platform === 'win32' ? 'C:\\Users\\AliceDemo' : '/Users/alicedemo'
    const logSpy = vi.fn()
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter, {
      userHome: fakeHome,
      sensitiveValues: ['xm-disc-secret-777'],
      log: logSpy,
    })
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((e) => events.push(e))

    const open1 = await guard.openOrResumeSession({ projectFolder: path.join(fakeHome, 'proj'), permissionMode: 'ask' })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return

    // 8a. 仅提供 reason、无 error 时：出站事件剥离 reason 且必带集中中文 error（不透传英文 reason）
    adapter.emitEvent({
      type: 'disconnected',
      nativeSessionId: open1.data.nativeSessionId,
      reason: `unexpected EOF at ${path.join(fakeHome, 'sock')} with xm-disc-secret-777 and sk-discSecret12345`,
    })
    const disc1 = events.find((e): e is Extract<NativeChatGuardEvent, { type: 'disconnected' }> => e.type === 'disconnected')
    expect(disc1).toBeDefined()
    if (disc1) {
      expect('reason' in disc1).toBe(false)
      expect(disc1.error.code).toBe('NETWORK_ERROR')
      expect(disc1.error.customerMessage).toBe('网络连接异常或请求超时，请检查网络后重试。')
      expect(disc1.error.customerMessage).not.toContain('unexpected EOF')
    }
    const discLog1 = logSpy.mock.calls.find((c) => c[1] === 'native-chat.disconnected')
    expect(discLog1).toBeDefined()
    expect(discLog1?.[0]).toBe('error')
    const serializedLog1 = JSON.stringify(discLog1)
    expect(serializedLog1).not.toContain('xm-disc-secret-777')
    expect(serializedLog1).not.toContain('sk-discSecret12345')
    expect(serializedLog1).toContain('[REDACTED]')
    expect(serializedLog1).toContain('~')

    // 8b. 同时提供 reason 与 error 时：两者都写入日志且均脱敏，出站事件仍不含 reason
    logSpy.mockClear()
    events.length = 0
    const open2 = await guard.openOrResumeSession({ projectFolder: path.join(fakeHome, 'proj'), permissionMode: 'ask' })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return
    adapter.emitEvent({
      type: 'disconnected',
      nativeSessionId: open2.data.nativeSessionId,
      reason: 'raw pipe broken sk-reasonKey99999',
      error: mapErrorToNativeChatError({ code: 'ECONNRESET' }),
    })
    const disc2 = events.find((e): e is Extract<NativeChatGuardEvent, { type: 'disconnected' }> => e.type === 'disconnected')
    expect(disc2).toBeDefined()
    if (disc2) {
      expect('reason' in disc2).toBe(false)
      expect(disc2.error.code).toBe('NETWORK_ERROR')
    }
    const discLog2 = logSpy.mock.calls.find((c) => c[1] === 'native-chat.disconnected')
    expect(discLog2).toBeDefined()
    const detail2 = discLog2?.[3] as Record<string, unknown> | undefined
    expect(typeof detail2?.reason).toBe('string')
    expect(detail2?.reason).toContain('[REDACTED]')
    expect(detail2?.reason).not.toContain('sk-reasonKey99999')
    expect(typeof detail2?.error).toBe('string')
  })

  it('BLOCKED-1: late-resolving stopped sendMessage does not clobber active req-2 stream or turn state', async () => {
    let releaseReq1: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    let releaseReq2: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter = makeAdapter({
      onSendMessage: async (input, { emit }) => {
        if (input.requestId === 'req-1') {
          return await new Promise((resolve) => {
            releaseReq1 = resolve
          })
        }
        if (input.requestId === 'req-2') {
          emit({
            type: 'turn-started',
            nativeSessionId: input.nativeSessionId,
            turnId: 'turn-2',
            requestId: 'req-2',
            permissionMode: input.permissionMode,
          })
          emit({
            type: 'text-delta',
            nativeSessionId: input.nativeSessionId,
            turnId: 'turn-2',
            requestId: 'req-2',
            delta: 'chunk-1-',
          })
          return await new Promise((resolve) => {
            releaseReq2 = resolve
          })
        }
        return undefined
      },
    })

    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    // 1. req-1 挂起 -> stopTurn 完成使对话回到空闲
    const req1Promise = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-1', text: 'first' })
    await vi.waitFor(() => expect(releaseReq1).not.toBeNull())
    const stop1Res = await guard.stopTurn({ nativeSessionId: sid })
    expect(stop1Res.ok).toBe(true)

    // 2. 立即发送 req-2 进入运行并开始接收流式输出
    const req2Promise = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-2', text: 'second' })
    await vi.waitFor(() => expect(releaseReq2).not.toBeNull())
    releaseReq2!({ requestId: 'req-2', nativeSessionId: sid, turnId: 'turn-2', accepted: true })
    const req2Res = await req2Promise
    expect(req2Res.ok).toBe(true)

    // 3. 此时前序 req-1 晚到 resolve，不得打断 req-2
    releaseReq1!({ requestId: 'req-1', nativeSessionId: sid, turnId: 'turn-1', accepted: true })
    const req1Res = await req1Promise
    expect(req1Res.ok).toBe(true)
    if (req1Res.ok) expect(req1Res.data.accepted).toBe(false)

    // 4. req-2 后续继续收到 text-delta 与 turn-completed
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId: sid,
      turnId: 'turn-2',
      requestId: 'req-2',
      delta: 'chunk-2',
    })
    adapter.emitEvent({
      type: 'turn-completed',
      nativeSessionId: sid,
      turnId: 'turn-2',
      requestId: 'req-2',
      text: 'chunk-1-chunk-2',
    })

    const req2Deltas = events
      .filter((e): e is Extract<NativeChatGuardEvent, { type: 'text-delta' }> => e.type === 'text-delta' && e.requestId === 'req-2')
      .map((e) => e.delta)
      .join('')
    expect(req2Deltas).toBe('chunk-1-chunk-2')
    expect(events.some((e) => e.type === 'turn-completed' && e.turnId === 'turn-2' && e.requestId === 'req-2')).toBe(true)

    // stopTurn 仅停过 req-1 / turn-1，从未带 turn-2 或 req-2 打断 req-2
    const stopCalls = adapter.getCalls().stopTurn
    expect(stopCalls.some((c) => c.turnId === 'turn-1' && c.requestId === 'req-1')).toBe(true)
    expect(stopCalls.some((c) => c.turnId === 'turn-2' || c.requestId === 'req-2')).toBe(false)
  })

  it('Edge fixes: stopTurn requestId mismatch isolation, close retired reason & close-error force timeout, and whitespace nativeSessionId trim', async () => {
    // Edge 1: stopTurn 传过期 requestId（未传 turnId）绝不误停正在运行的 req-2
    let releaseReq2Send: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter1 = makeAdapter({
      onSendMessage: async (input, { emit }) => {
        if (input.requestId === 'req-2') {
          emit({
            type: 'turn-started',
            nativeSessionId: input.nativeSessionId,
            turnId: 'turn-2',
            requestId: 'req-2',
            permissionMode: input.permissionMode,
          })
          return await new Promise((resolve) => {
            releaseReq2Send = resolve
          })
        }
        return undefined
      },
    })
    const guard1 = createNativeChatGuard(adapter1)
    const events1: NativeChatGuardEvent[] = []
    guard1.subscribe((ev) => events1.push(ev))

    // Edge 3: 纯空白 nativeSessionId 不透传给 adapter.openOrResumeSession
    const open1 = await guard1.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: '   ',
      permissionMode: 'ask',
    })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return
    expect('nativeSessionId' in (adapter1.getCalls().openOrResumeSession[0] ?? {})).toBe(false)
    const sid1 = open1.data.nativeSessionId

    const req2P = guard1.sendMessage({ nativeSessionId: sid1, requestId: 'req-2', text: 'active' })
    await vi.waitFor(() => expect(releaseReq2Send).not.toBeNull())
    releaseReq2Send!({ requestId: 'req-2', nativeSessionId: sid1, turnId: 'turn-2', accepted: true })
    await req2P

    const staleStop = await guard1.stopTurn({ nativeSessionId: sid1, requestId: 'req-1' })
    expect(staleStop.ok).toBe(true)
    adapter1.emitEvent({ type: 'text-delta', nativeSessionId: sid1, turnId: 'turn-2', requestId: 'req-2', delta: 'still-alive' })
    adapter1.emitEvent({ type: 'turn-completed', nativeSessionId: sid1, turnId: 'turn-2', requestId: 'req-2' })
    expect(events1.some((e) => e.type === 'text-delta' && e.delta === 'still-alive')).toBe(true)
    expect(events1.some((e) => e.type === 'turn-completed' && e.turnId === 'turn-2')).toBe(true)

    // Edge 2a: 已切号退役为 account-switched 的会话，后续单会话 close() 不覆盖降级为 closed
    await guard1.accountSwitched()
    await guard1.close({ nativeSessionId: sid1 })
    const sendAfterSwitchAndClose = await guard1.sendMessage({
      nativeSessionId: sid1,
      requestId: 'req-post-switch-close',
      text: 'should stay switched',
    })
    expect(sendAfterSwitchAndClose.ok).toBe(false)
    if (!sendAfterSwitchAndClose.ok) expect(sendAfterSwitchAndClose.error.code).toBe('ACCOUNT_SWITCHED')

    // Edge 2b: adapter.close 抛错且 forceTerminate 超时时，close() 保持 ok: false + 强关失败提示，accountSwitched 也准确报 timedOut: true
    const adapter2 = makeAdapter({
      closeError: new Error('close socket boom'),
      hangForceTerminate: true,
    })
    const guard2 = createNativeChatGuard(adapter2)
    const open2 = await guard2.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return
    const sid2 = open2.data.nativeSessionId

    const singleCloseErr = await guard2.close({ nativeSessionId: sid2, timeoutMs: 25 })
    expect(singleCloseErr.ok).toBe(false)
    if (!singleCloseErr.ok) {
      expect(singleCloseErr.error.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }

    const open3 = await guard2.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open3.ok).toBe(true)
    if (!open3.ok) return
    const sid3 = open3.data.nativeSessionId

    const switchTimeoutRes = await guard2.accountSwitched({ timeoutMs: 25 })
    expect(switchTimeoutRes.timedOut).toBe(true)
    expect(switchTimeoutRes.unclosedSessionIds).toEqual([sid3])
    expect(switchTimeoutRes.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
  })

  it('Round-2 audit: rechecks turn ownership after awaiting currentTurn.stopPromise so req-1 never disrupts newly started req-2', async () => {
    let releaseReq1: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    let releaseStop1: ((res: { nativeSessionId: string; stoppedTurnId: string | null; abortedUpstream: boolean; stopped: boolean }) => void) | null = null
    const adapter = makeAdapter({
      onSendMessage: async (input, { emit }) => {
        if (input.requestId === 'req-1') {
          return await new Promise((resolve) => {
            releaseReq1 = resolve
          })
        }
        if (input.requestId === 'req-2') {
          emit({
            type: 'turn-started',
            nativeSessionId: input.nativeSessionId,
            turnId: 'turn-2',
            requestId: 'req-2',
            permissionMode: input.permissionMode,
          })
          emit({
            type: 'text-delta',
            nativeSessionId: input.nativeSessionId,
            turnId: 'turn-2',
            requestId: 'req-2',
            delta: 'r2-part1-',
          })
          return {
            requestId: 'req-2',
            nativeSessionId: input.nativeSessionId,
            turnId: 'turn-2',
            accepted: true,
          }
        }
        return undefined
      },
    })
    const origStopTurn = adapter.stopTurn.bind(adapter)
    let holdFirstStop = true
    adapter.stopTurn = async (input) => {
      if (holdFirstStop) {
        holdFirstStop = false
        adapter.getCalls().stopTurn.push(input)
        return await new Promise((resolve) => {
          releaseStop1 = resolve
        })
      }
      return await origStopTurn(input)
    }

    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    // 1. req-1 挂起 -> stopTurn 挂起进入 'stopping'
    const req1Promise = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-1', text: 'first' })
    await vi.waitFor(() => expect(releaseReq1).not.toBeNull())
    const stop1Promise = guard.stopTurn({ nativeSessionId: sid })
    await vi.waitFor(() => expect(releaseStop1).not.toBeNull())

    // 2. 在 stop1 完成后立即发起 req-2；同时在 'stopping' 期间让 req-1 resolve 并进入 await currentTurn.stopPromise
    const req2Launch = stop1Promise.then(() =>
      guard.sendMessage({ nativeSessionId: sid, requestId: 'req-2', text: 'second' }),
    )
    releaseReq1!({ requestId: 'req-1', nativeSessionId: sid, turnId: 'turn-1', accepted: true })
    await Promise.resolve()
    await Promise.resolve()

    // 3. stop1 完成（无 stoppedTurnId）-> req-2 抢先入运行并开始收事件，随后 req-1 醒来补停旧轮 turn-1
    releaseStop1!({ nativeSessionId: sid, stoppedTurnId: null, abortedUpstream: true, stopped: true })
    const [req1Res, req2Res] = await Promise.all([req1Promise, req2Launch])
    expect(req1Res.ok).toBe(true)
    if (req1Res.ok) expect(req1Res.data.accepted).toBe(false)
    expect(req2Res.ok).toBe(true)
    if (req2Res.ok) expect(req2Res.data.accepted).toBe(true)

    // 4. req-2 继续接收后续流式输出与完成事件，未受 req-1 醒来补停干扰
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId: sid,
      turnId: 'turn-2',
      requestId: 'req-2',
      delta: 'r2-part2',
    })
    adapter.emitEvent({
      type: 'turn-completed',
      nativeSessionId: sid,
      turnId: 'turn-2',
      requestId: 'req-2',
      text: 'r2-part1-r2-part2',
    })

    const req2Text = events
      .filter((e): e is Extract<NativeChatGuardEvent, { type: 'text-delta' }> => e.type === 'text-delta' && e.requestId === 'req-2')
      .map((e) => e.delta)
      .join('')
    expect(req2Text).toBe('r2-part1-r2-part2')
    expect(events.some((e) => e.type === 'turn-completed' && e.turnId === 'turn-2' && e.requestId === 'req-2')).toBe(true)

    const stopCalls = adapter.getCalls().stopTurn
    expect(stopCalls).toHaveLength(2)
    expect(stopCalls[1]?.turnId).toBe('turn-1')
    expect(stopCalls.some((c) => c.turnId === 'turn-2' || c.requestId === 'req-2')).toBe(false)
  })

  it('covers every CoreChatErrorCode end-to-end with customerMessage and direct identity passthrough', () => {
    const allCoreChatErrorCodes: Record<CoreChatErrorCode, true> = {
      UNAUTHENTICATED: true,
      ACCOUNT_SWITCHED: true,
      INVALID_INPUT: true,
      INSUFFICIENT_BALANCE: true,
      CHAT_ALLOWANCE_LIMIT: true,
      SUBSCRIPTION_LIMIT: true,
      MODEL_TEMPORARILY_UNAVAILABLE: true,
      BACKEND_GUARD_BLOCKED: true,
      TOOL_NOT_INSTALLED: true,
      TOOL_NOT_CONFIGURED: true,
      PROVIDER_UNAVAILABLE: true,
      MODEL_UNAVAILABLE: true,
      EFFORT_UNSUPPORTED: true,
      PERMISSION_MODE_UNSUPPORTED: true,
      PERMISSION_MODE_REQUIRED: true,
      INTERACTION_MODE_UNSUPPORTED: true,
      FAST_MODE_UNSUPPORTED: true,
      COMPACTION_UNSUPPORTED: true,
      COMPACTION_INSTRUCTIONS_UNSUPPORTED: true,
      COMPACTION_FAILED: true,
      VOICE_MODEL_NOT_DOWNLOADED: true,
      VOICE_MODEL_DOWNLOADING: true,
      MICROPHONE_PERMISSION_DENIED: true,
      VOICE_INPUT_UNAVAILABLE: true,
      VOICE_ALREADY_LISTENING: true,
      VOICE_NOT_LISTENING: true,
      ATTACHMENT_IMAGES_UNSUPPORTED: true,
      ATTACHMENT_LIMIT_EXCEEDED: true,
      ATTACHMENT_NOT_FOUND: true,
      SKILL_UNSUPPORTED: true,
      SKILL_UNAVAILABLE: true,
      CONVERSATION_NOT_FOUND: true,
      CONVERSATION_IN_USE: true,
      CONVERSATION_READ_FAILED: true,
      CONVERSATION_RECORDS_UNREADABLE: true,
      PROJECT_FOLDER_NOT_FOUND: true,
      SEND_UNCONFIRMED: true,
      FILE_CHANGE_NOT_FOUND: true,
      FILE_CHANGE_NOT_TEXT: true,
      FILE_CHANGE_DELETED: true,
      FILE_CHANGE_DIFF_UNAVAILABLE: true,
      TOOL_EXITED: true,
      APP_RESTARTED: true,
      TURN_ALREADY_RUNNING: true,
      TURN_NOT_RUNNING: true,
      TURN_MISMATCH: true,
      INTERACTIVE_REQUEST_EXPIRED: true,
      CONTEXT_FULL: true,
      NETWORK_ERROR: true,
      PROVIDER_RESPONSE_FAILED: true,
      NATIVE_OPEN_UNSUPPORTED: true,
      UNSUPPORTED: true,
    }

    const coreCodes = (Object.keys(allCoreChatErrorCodes) as CoreChatErrorCode[]).sort()
    const messageKeys = Object.keys(NATIVE_CHAT_CUSTOMER_MESSAGES).sort()
    expect(messageKeys).toEqual(coreCodes)

    for (const code of coreCodes) {
      expect(isChatErrorCode(code)).toBe(true)
      expect(NATIVE_CHAT_CUSTOMER_MESSAGES[code].trim().length).toBeGreaterThan(0)
      expect(mapToChatErrorCode(code)).toBe(code)

      const normalized = mapErrorToNativeChatError({ code })
      expect(normalized.code).toBe(code)
      expect(normalized.chatErrorCode).toBe(code)
      expect(normalized.customerMessage.trim().length).toBeGreaterThan(0)
      if (code !== 'INSUFFICIENT_BALANCE') {
        expect(normalized.customerMessage).toBe(NATIVE_CHAT_CUSTOMER_MESSAGES[code])
      }
      expect(toChatUiError(normalized).code).toBe(code)
    }

    for (const continueOnlyCode of ['TOOL_EXITED', 'APP_RESTARTED'] as const) {
      const normalized = mapErrorToNativeChatError({ code: continueOnlyCode })
      expect(normalized.retryable).toBe(false)
      expect(normalized.actionHint).toBe('continue')
    }
  })

  it('2667-13: single-session close returns closed=true and forced=true with one redacted close.failed log when close rejects but forceTerminate succeeds', async () => {
    const logSpy = vi.fn()
    const secret = 'sk-close-secret-value-999'
    const adapter = makeAdapter({
      closeError: new Error(`close crashed with token ${secret} at /Users/alice/private`),
    })
    const guard = createNativeChatGuard(adapter, {
      log: logSpy,
      userHome: '/Users/alice',
      sensitiveValues: [secret],
    })

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const closeRes = await guard.close({ nativeSessionId: opened.data.nativeSessionId, timeoutMs: 50 })
    expect(closeRes).toEqual({
      ok: true,
      data: {
        closed: true,
        forced: true,
        timedOut: false,
      },
    })
    expect(adapter.getCalls().forceTerminate).toHaveLength(1)

    const closeFailedLogs = logSpy.mock.calls.filter((call) => call[1] === 'native-chat.close.failed')
    expect(closeFailedLogs).toHaveLength(1)
    expect(closeFailedLogs[0]?.[0]).toBe('error')
    expect(String(closeFailedLogs[0]?.[2])).not.toContain(secret)
    expect(String(closeFailedLogs[0]?.[2])).not.toContain('/Users/alice')
  })

  it('2667-13: accountSwitched marks session closed and leaves unclosedSessionIds empty without customer warning when close rejects but forceTerminate succeeds', async () => {
    const logSpy = vi.fn()
    const adapter = makeAdapter({
      closeError: new Error('close socket boom'),
    })
    const guard = createNativeChatGuard(adapter, { log: logSpy })

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    const switchRes = await guard.accountSwitched({ timeoutMs: 50 })
    expect(switchRes.closedSessionIds).toEqual([sid])
    expect(switchRes.unclosedSessionIds).toEqual([])
    expect(switchRes.forcedSessionIds).toEqual([sid])
    expect(switchRes.forced).toBe(true)
    expect(switchRes.timedOut).toBe(false)
    expect(switchRes.customerMessage).toBeUndefined()
    expect(logSpy.mock.calls.filter((call) => call[1] === 'native-chat.close.failed')).toHaveLength(1)
  })

  it('2667-14: retries closing an unclosed session on reopen and refuses without touching readOptions or openOrResumeSession if retry close still fails', async () => {
    const adapter = makeAdapter({
      closeReturnsFalse: true,
      forceTerminateError: new Error('EPERM'),
    })
    const guard = createNativeChatGuard(adapter)

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    const closeFail = await guard.close({ nativeSessionId: sid, timeoutMs: 25 })
    expect(closeFail.ok).toBe(true)
    if (closeFail.ok) expect(closeFail.data.closed).toBe(false)

    const readCountBefore = adapter.getCalls().readOptions.length
    const openCountBefore = adapter.getCalls().openOrResumeSession.length
    const closeCountBefore = adapter.getCalls().close.length

    const reopenBlocked = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: sid,
      permissionMode: 'ask',
      timeoutMs: 25,
    })
    expect(reopenBlocked.ok).toBe(false)
    if (!reopenBlocked.ok) {
      expect(reopenBlocked.error.code).toBe('PROVIDER_UNAVAILABLE')
      expect(reopenBlocked.error.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }
    expect(adapter.getCalls().close.length).toBe(closeCountBefore + 1)
    expect(adapter.getCalls().readOptions.length).toBe(readCountBefore)
    expect(adapter.getCalls().openOrResumeSession.length).toBe(openCountBefore)
  })

  it('2667-14: clears unclosed tracking and resumes session normally once retry close succeeds on reopen', async () => {
    const adapter = makeAdapter({
      closeReturnsFalse: true,
      forceTerminateError: new Error('transient EPERM'),
    })
    const guard = createNativeChatGuard(adapter)

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    const closeFail = await guard.close({ nativeSessionId: sid, timeoutMs: 25 })
    expect(closeFail.ok).toBe(true)
    if (closeFail.ok) expect(closeFail.data.closed).toBe(false)

    // 恢复关闭能力：再次 openOrResumeSession 先试关成功 -> 移除追踪 -> 正常打开
    adapter.setCloseReturnsFalse(false)
    adapter.setForceTerminateError(null)
    const closeCountBefore = adapter.getCalls().close.length
    const openCountBefore = adapter.getCalls().openOrResumeSession.length

    const reopened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: sid,
      permissionMode: 'ask',
      timeoutMs: 25,
    })
    expect(reopened.ok).toBe(true)
    if (reopened.ok) {
      expect(reopened.data.nativeSessionId).toBe(sid)
      expect(reopened.data.resumed).toBe(true)
    }
    expect(adapter.getCalls().close.length).toBe(closeCountBefore + 1)
    expect(adapter.getCalls().openOrResumeSession.length).toBe(openCountBefore + 1)

    // 正常关闭后再打开不应重复触发未关试关
    await guard.close({ nativeSessionId: sid, timeoutMs: 25 })
    const closeCallsAfterNormal = adapter.getCalls().close.length
    const reopenedSecond = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: sid,
      permissionMode: 'ask',
      timeoutMs: 25,
    })
    expect(reopenedSecond.ok).toBe(true)
    expect(adapter.getCalls().close.length).toBe(closeCallsAfterNormal)
  })

  it('2667-14: tracks unclosed sessions across both stopTurn force-terminate failure and accountSwitched force-terminate failure paths', async () => {
    // Path 1: stopTurn 强关失败
    const stopAdapter = makeAdapter({
      stopReturnsFalse: true,
      closeReturnsFalse: true,
      forceTerminateError: new Error('stop force kill failed'),
    })
    const stopGuard = createNativeChatGuard(stopAdapter)
    const s1 = await stopGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(s1.ok).toBe(true)
    if (!s1.ok) return
    const stopFail = await stopGuard.stopTurn({ nativeSessionId: s1.data.nativeSessionId, timeoutMs: 25 })
    expect(stopFail.ok).toBe(true)
    if (stopFail.ok) expect(stopFail.data.stopped).toBe(false)

    const stopReopenBlocked = await stopGuard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: s1.data.nativeSessionId,
      permissionMode: 'ask',
      timeoutMs: 25,
    })
    expect(stopReopenBlocked.ok).toBe(false)
    if (!stopReopenBlocked.ok) {
      expect(stopReopenBlocked.error.code).toBe('PROVIDER_UNAVAILABLE')
      expect(stopReopenBlocked.error.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }
    expect(stopAdapter.getCalls().openOrResumeSession).toHaveLength(1)

    stopAdapter.setCloseReturnsFalse(false)
    stopAdapter.setForceTerminateError(null)
    const stopReopenOk = await stopGuard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: s1.data.nativeSessionId,
      permissionMode: 'ask',
      timeoutMs: 25,
    })
    expect(stopReopenOk.ok).toBe(true)

    // Path 2: accountSwitched 强关失败
    const switchAdapter = makeAdapter({
      closeReturnsFalse: true,
      forceTerminateError: new Error('switch force kill failed'),
    })
    const switchGuard = createNativeChatGuard(switchAdapter)
    const s2 = await switchGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(s2.ok).toBe(true)
    if (!s2.ok) return
    const switchRes = await switchGuard.accountSwitched({ timeoutMs: 25 })
    expect(switchRes.unclosedSessionIds).toEqual([s2.data.nativeSessionId])

    const switchReopenBlocked = await switchGuard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: s2.data.nativeSessionId,
      permissionMode: 'ask',
      timeoutMs: 25,
    })
    expect(switchReopenBlocked.ok).toBe(false)
    if (!switchReopenBlocked.ok) {
      expect(switchReopenBlocked.error.code).toBe('PROVIDER_UNAVAILABLE')
      expect(switchReopenBlocked.error.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }
    expect(switchAdapter.getCalls().openOrResumeSession).toHaveLength(1)

    switchAdapter.setCloseReturnsFalse(false)
    switchAdapter.setForceTerminateError(null)
    const switchReopenOk = await switchGuard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: s2.data.nativeSessionId,
      permissionMode: 'ask',
      timeoutMs: 25,
    })
    expect(switchReopenOk.ok).toBe(true)
  })
})

describe('AI-asks-customer question contract & 2685-1 close-reopen serialization', () => {
  it('forwards sanitized whitelisted question-requested events, restores redacted option labels, supports multiSelect choice+freeText, and enforces single-select exclusivity', async () => {
    const token = 'sk-question-prompt-token-12345'
    const adapter = makeAdapter({
      defaultScript: {
        deltas: [],
        requireQuestion: {
          questionId: 'q-1',
          replyAsMessage: true,
          rawEventExtras: { internalSecretField: 'leaked-private-prop' },
          questions: [
            {
              id: 'env',
              question: `使用哪个环境？（别带 ${token}）`,
              header: `部署环境 ${token}`,
              multiSelect: false,
              required: true,
              allowFreeText: true,
              options: [
                { label: '预发布', description: `先看测试区 ${token}`, recommended: true },
                { label: `生产 ${token}`, description: '正式环境' },
              ],
            },
            {
              id: 'extra',
              question: '补充执行范围（多选可附带备注）',
              multiSelect: true,
              allowFreeText: true,
              options: [{ label: '灰度' }, { label: '全量' }],
            },
          ],
        },
      },
    })
    const guard = createNativeChatGuard(adapter, { sensitiveValues: [token] })
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    const sendRes = await guard.sendMessage({ requestId: 'req-q-1', nativeSessionId: sid, text: 'deploy' })
    expect(sendRes.ok).toBe(true)

    const asked = await vi.waitFor(() => {
      const match = events.find((e) => e.type === 'question-requested')
      expect(match).toBeDefined()
      return match as Extract<NativeChatGuardEvent, { type: 'question-requested' }>
    })
    expect(asked.questionId).toBe('q-1')
    expect(asked.replyAsMessage).toBe(true)
    expect('internalSecretField' in asked).toBe(false)
    expect(asked.questions[0]?.question).not.toContain(token)
    expect(asked.questions[0]?.header).not.toContain(token)
    expect(asked.questions[0]?.options[0]?.description).not.toContain(token)
    const sanitizedProdLabel = asked.questions[0]?.options[1]?.label ?? ''
    expect(sanitizedProdLabel).not.toContain(token)
    expect(sanitizedProdLabel).toContain('[REDACTED]')

    // 2686-6: 单选题同时传选项和自由输入必须被拒且仍可重试
    const badSingleBoth = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-1',
      answers: { env: ['预发布'] },
      freeTextAnswers: { env: '补充备注：走灰度' },
    })
    expect(badSingleBoth.ok).toBe(false)
    if (!badSingleBoth.ok) {
      expect(badSingleBoth.error.code).toBe('INVALID_INPUT')
      expect(badSingleBoth.error.customerMessage).toBe(NATIVE_CHAT_GUARD_MESSAGES.questionSingleSelectExclusive)
    }
    expect(adapter.getCalls().respondQuestion).toHaveLength(0)

    // 2686-4 & 2686-6: 选中脱敏后的选项标签会按位置还原原文给适配器，且多选题允许同时交选项与自由输入
    const ansRes = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-1',
      answers: {
        env: [sanitizedProdLabel],
        extra: ['灰度'],
      },
      freeTextAnswers: { extra: '先观察十分钟' },
    })
    expect(ansRes).toEqual({
      ok: true,
      data: { questionId: 'q-1', accepted: true, unanswered: false },
    })
    expect(adapter.getCalls().respondQuestion).toHaveLength(1)
    expect(adapter.getCalls().respondQuestion[0]?.answers).toEqual({
      env: [`生产 ${token}`],
      extra: ['灰度'],
    })
    expect(adapter.getCalls().respondQuestion[0]?.freeTextAnswers).toEqual({ extra: '先观察十分钟' })

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed')).toBe(true)
    })

    // 单选 allowFreeText 仅提交自由输入（不选选项）也可正常通过
    adapter.setScriptForRequest('req-q-free-only', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-free-only',
        questions: [
          {
            id: 'env',
            question: '请填写自定义环境名称',
            multiSelect: false,
            required: true,
            allowFreeText: true,
            options: [{ label: '预发布' }],
          },
        ],
      },
    })
    const singleFreeOnly = await guard.sendMessage({ requestId: 'req-q-free-only', nativeSessionId: sid, text: 'free only' })
    expect(singleFreeOnly.ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'question-requested')).toHaveLength(2)
    })
    const freeOnlyRes = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-free-only',
      answers: {},
      freeTextAnswers: { env: '自定义测试环境' },
    })
    expect(freeOnlyRes.ok).toBe(true)
    expect(adapter.getCalls().respondQuestion[1]?.answers).toEqual({})
    expect(adapter.getCalls().respondQuestion[1]?.freeTextAnswers).toEqual({ env: '自定义测试环境' })
  })

  it('rejects invalid choices, missing required items, unsupported freeText and over-long text without expiring valid retry', async () => {
    const adapter = makeAdapter({
      defaultScript: {
        deltas: [],
        requireQuestion: {
          questionId: 'q-val',
          questions: [
            {
              id: 'single',
              question: '选一项',
              multiSelect: false,
              required: true,
              allowFreeText: false,
              options: [{ label: 'A' }, { label: 'B' }],
            },
            {
              id: 'note',
              question: '补充说明',
              multiSelect: false,
              allowFreeText: true,
              options: [{ label: '无' }],
            },
          ],
        },
      },
    })
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId
    await guard.sendMessage({ requestId: 'req-val', nativeSessionId: sid, text: 'ask' })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'question-requested')).toBe(true)
    })

    const badMulti = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-val',
      answers: { single: ['A', 'B'] },
    })
    expect(badMulti.ok).toBe(false)
    if (!badMulti.ok) expect(badMulti.error.code).toBe('INVALID_INPUT')

    const badChoice = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-val',
      answers: { single: ['C'] },
    })
    expect(badChoice.ok).toBe(false)

    const badReq = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-val',
      answers: {},
    })
    expect(badReq.ok).toBe(false)

    const badFreeText = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-val',
      answers: { single: ['A'] },
      freeTextAnswers: { single: '强行手填' },
    })
    expect(badFreeText.ok).toBe(false)

    const tooLongFreeText = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-val',
      answers: { single: ['A'] },
      freeTextAnswers: { note: '字'.repeat(2001) },
    })
    expect(tooLongFreeText.ok).toBe(false)

    const badUnknownId = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-val',
      answers: { nope: ['A'] },
    })
    expect(badUnknownId.ok).toBe(false)

    // 多次校验失败后问题仍保留待答，正确回答依旧成功
    const okRes = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-val',
      answers: { single: ['B'] },
      freeTextAnswers: { note: '合法备注' },
    })
    expect(okRes.ok).toBe(true)
    expect(adapter.getCalls().respondQuestion).toHaveLength(1)
  })

  it('2686-1 & 2686-2: rejects skipping required questions, marks all-unanswered optional groups unanswered:true, and leaves per-question skipped IDs absent', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    // 1. 含 required: true 题目时，unanswered: true 必须退回「请先回答必答题。」
    adapter.setScriptForRequest('req-req-skip', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-req-skip',
        questions: [
          {
            id: 'must',
            question: '必选',
            multiSelect: false,
            required: true,
            options: [{ label: '是' }, { label: '否' }],
          },
        ],
      },
    })
    await guard.sendMessage({ requestId: 'req-req-skip', nativeSessionId: sid, text: 'ask-req' })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'question-requested')).toBe(true)
    })

    const badMixed = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-req-skip',
      answers: { must: ['是'] },
      unanswered: true,
    })
    expect(badMixed.ok).toBe(false)
    if (!badMixed.ok) expect(badMixed.error.code).toBe('INVALID_INPUT')

    const rejectRequiredSkip = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-req-skip',
      answers: {},
      unanswered: true,
    })
    expect(rejectRequiredSkip.ok).toBe(false)
    if (!rejectRequiredSkip.ok) {
      expect(rejectRequiredSkip.error.code).toBe('INVALID_INPUT')
      expect(rejectRequiredSkip.error.customerMessage).toBe('请先回答必答题。')
    }
    expect(adapter.getCalls().respondQuestion).toHaveLength(0)

    const answerRequiredOk = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-req-skip',
      answers: { must: ['是'] },
    })
    expect(answerRequiredOk.ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn-completed')).toHaveLength(1)
    })

    // 2. 无必答题且客户一题未答、未传 unanswered -> 守卫自动带 unanswered: true 给适配器
    adapter.setScriptForRequest('req-opt-all-empty', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-opt-empty',
        questions: [
          { id: 'opt1', question: '可选项 1', multiSelect: false, options: [{ label: '好' }] },
          { id: 'opt2', question: '可选项 2', multiSelect: false, allowFreeText: true, options: [] },
        ],
      },
    })
    await guard.sendMessage({ requestId: 'req-opt-all-empty', nativeSessionId: sid, text: 'ask-opt-empty' })
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'question-requested')).toHaveLength(2)
    })
    const implicitUnanswered = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-opt-empty',
      answers: {},
    })
    expect(implicitUnanswered).toEqual({
      ok: true,
      data: { questionId: 'q-opt-empty', accepted: true, unanswered: true },
    })
    expect(adapter.getCalls().respondQuestion[1]).toMatchObject({
      questionId: 'q-opt-empty',
      answers: {},
      unanswered: true,
    })
    await vi.waitFor(() => {
      const done = events.filter((e) => e.type === 'turn-completed')[1] as Extract<NativeChatGuardEvent, { type: 'turn-completed' }> | undefined
      expect(done?.stopReason).toBe('unanswered')
    })

    // 3. 无必答题显式传 unanswered: true 跳过整组
    adapter.setScriptForRequest('req-opt-explicit-skip', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-opt-skip',
        questions: [{ id: 'opt1', question: '可选项', multiSelect: false, options: [{ label: '好' }] }],
      },
    })
    await guard.sendMessage({ requestId: 'req-opt-explicit-skip', nativeSessionId: sid, text: 'ask-opt-skip' })
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'question-requested')).toHaveLength(3)
    })
    const explicitSkip = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-opt-skip',
      answers: {},
      unanswered: true,
    })
    expect(explicitSkip).toEqual({
      ok: true,
      data: { questionId: 'q-opt-skip', accepted: true, unanswered: true },
    })
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn-completed')).toHaveLength(3)
    })

    // 4. 多题中跳过单题（answers/freeTextAnswers 不含该题号），仅提交已答题号且不置 unanswered
    adapter.setScriptForRequest('req-partial-skip', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-partial-skip',
        questions: [
          { id: 'q1', question: '第一题', multiSelect: false, required: true, options: [{ label: '甲' }] },
          { id: 'q2', question: '第二题（可跳过）', multiSelect: false, options: [{ label: '乙' }] },
        ],
      },
    })
    await guard.sendMessage({ requestId: 'req-partial-skip', nativeSessionId: sid, text: 'ask-partial' })
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'question-requested')).toHaveLength(4)
    })
    const partialRes = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-partial-skip',
      answers: { q1: ['甲'] },
    })
    expect(partialRes).toEqual({
      ok: true,
      data: { questionId: 'q-partial-skip', accepted: true, unanswered: false },
    })
    const partialCall = adapter.getCalls().respondQuestion[3]!
    expect(Object.hasOwn(partialCall.answers ?? {}, 'q1')).toBe(true)
    expect(Object.hasOwn(partialCall.answers ?? {}, 'q2')).toBe(false)
    expect(partialCall.unanswered).toBeUndefined()
  })

  it('imposes no internal timeout on pending questions and expires only on stop, turn end, disconnect, or account switch', async () => {
    const adapter1 = makeAdapter({
      defaultScript: {
        deltas: [],
        requireQuestion: {
          questionId: 'q-wait',
          questions: [{ id: 'a', question: '请决定', multiSelect: false, options: [{ label: '继续' }] }],
        },
      },
    })
    const guard1 = createNativeChatGuard(adapter1)
    const events1: NativeChatGuardEvent[] = []
    guard1.subscribe((ev) => events1.push(ev))
    const o1 = await guard1.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(o1.ok).toBe(true)
    if (!o1.ok) return

    vi.useFakeTimers()
    try {
      await guard1.sendMessage({ requestId: 'req-wait', nativeSessionId: o1.data.nativeSessionId, text: 'wait' })
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
      expect(events1.some((e) => e.type === 'question-requested')).toBe(true)

      const lateAnswer = await guard1.respondQuestion({
        nativeSessionId: o1.data.nativeSessionId,
        questionId: 'q-wait',
        answers: { a: ['继续'] },
      })
      expect(lateAnswer.ok).toBe(true)
    } finally {
      vi.useRealTimers()
    }

    // stopTurn 令提问失效
    await guard1.sendMessage({ requestId: 'req-stop-q', nativeSessionId: o1.data.nativeSessionId, text: 'stop' })
    await vi.waitFor(() => {
      expect(events1.filter((e) => e.type === 'question-requested')).toHaveLength(2)
    })
    await guard1.stopTurn({ nativeSessionId: o1.data.nativeSessionId })
    const afterStop = await guard1.respondQuestion({
      nativeSessionId: o1.data.nativeSessionId,
      questionId: 'q-wait',
      answers: { a: ['继续'] },
    })
    expect(afterStop.ok).toBe(false)
    if (!afterStop.ok) expect(afterStop.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')

    // accountSwitched 令提问返回 ACCOUNT_SWITCHED
    const adapter2 = makeAdapter({
      defaultScript: {
        deltas: [],
        requireQuestion: {
          questionId: 'q-sw',
          questions: [{ id: 'a', question: '请决定', multiSelect: false, options: [{ label: '继续' }] }],
        },
      },
    })
    const guard2 = createNativeChatGuard(adapter2)
    const events2: NativeChatGuardEvent[] = []
    guard2.subscribe((ev) => events2.push(ev))
    const o2 = await guard2.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(o2.ok).toBe(true)
    if (!o2.ok) return
    await guard2.sendMessage({ requestId: 'req-sw', nativeSessionId: o2.data.nativeSessionId, text: 'sw' })
    await vi.waitFor(() => {
      expect(events2.some((e) => e.type === 'question-requested')).toBe(true)
    })
    await guard2.accountSwitched()
    const afterSwitch = await guard2.respondQuestion({
      nativeSessionId: o2.data.nativeSessionId,
      questionId: 'q-sw',
      answers: { a: ['继续'] },
    })
    expect(afterSwitch.ok).toBe(false)
    if (!afterSwitch.ok) expect(afterSwitch.error.code).toBe('ACCOUNT_SWITCHED')
  })

  it('auto-responds unanswered:true without truncating when questions/options/text exceed limits, while allowing exact max bounds', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    // 9 道题（超出 8 道上限，即使带 required: true 仍按超限自动退回）
    adapter.setScriptForRequest('req-over-q', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-over-9',
        questions: Array.from({ length: 9 }, (_, i) => ({
          id: `item-${i}`,
          question: `第 ${i + 1} 题`,
          multiSelect: false,
          required: true as const,
          options: [{ label: '好' }],
        })),
      },
    })
    await guard.sendMessage({ requestId: 'req-over-q', nativeSessionId: sid, text: '9q' })
    await vi.waitFor(() => {
      expect(adapter.getCalls().respondQuestion).toHaveLength(1)
    })
    expect(events.some((e) => e.type === 'question-requested')).toBe(false)
    expect(adapter.getCalls().respondQuestion[0]).toMatchObject({
      questionId: 'q-over-9',
      answers: {},
      unanswered: true,
    })

    // 单题 21 个选项（超出 20 上限）
    adapter.setScriptForRequest('req-over-opt', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-over-21',
        questions: [
          {
            id: 'opt',
            question: '选项过多',
            multiSelect: false,
            options: Array.from({ length: 21 }, (_, i) => ({ label: `项-${i}` })),
          },
        ],
      },
    })
    await guard.sendMessage({ requestId: 'req-over-opt', nativeSessionId: sid, text: '21opt' })
    await vi.waitFor(() => {
      expect(adapter.getCalls().respondQuestion).toHaveLength(2)
    })
    expect(events.some((e) => e.type === 'question-requested')).toBe(false)
    expect(adapter.getCalls().respondQuestion[1]).toMatchObject({
      questionId: 'q-over-21',
      answers: {},
      unanswered: true,
    })

    // 单段文字 2001 字（超出 2000 上限）
    adapter.setScriptForRequest('req-over-text', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-over-text',
        questions: [
          {
            id: 'long',
            question: '文'.repeat(2001),
            multiSelect: false,
            options: [{ label: '确认' }],
          },
        ],
      },
    })
    await guard.sendMessage({ requestId: 'req-over-text', nativeSessionId: sid, text: '2001ch' })
    await vi.waitFor(() => {
      expect(adapter.getCalls().respondQuestion).toHaveLength(3)
    })
    expect(events.some((e) => e.type === 'question-requested')).toBe(false)

    // 刚好踩上限（8 题 / 20 选项 / 2000 字）应当完整透出并正常回答
    adapter.setScriptForRequest('req-exact-max', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-exact-max',
        questions: Array.from({ length: 8 }, (_, i) => ({
          id: `max-${i}`,
          question: i === 0 ? '正'.repeat(2000) : `题 ${i + 1}`,
          header: i === 0 ? '头'.repeat(2000) : undefined,
          multiSelect: false,
          options: i === 0
            ? Array.from({ length: 20 }, (_, j) => ({ label: `选-${j}`, description: j === 0 ? '述'.repeat(2000) : undefined }))
            : [{ label: '确定' }],
        })),
      },
    })
    await guard.sendMessage({ requestId: 'req-exact-max', nativeSessionId: sid, text: '8q20o' })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'question-requested')).toBe(true)
    })
    const maxAnswer = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-exact-max',
      answers: { 'max-0': ['选-0'] },
    })
    expect(maxAnswer.ok).toBe(true)
  })

  it('redacts secretInput freeTextAnswers from diagnostic logs and customer errors if upstream rejects', async () => {
    const secretVal = 'secret-passphrase-abc987'
    const logSpy = vi.fn()
    const adapter = makeAdapter({
      defaultScript: {
        deltas: [],
        requireQuestion: {
          questionId: 'q-sec',
          questions: [
            {
              id: 'tokenInput',
              question: '请输入授权口令',
              multiSelect: false,
              required: true,
              allowFreeText: true,
              secretInput: true,
              options: [],
            },
          ],
        },
      },
    })
    adapter.setRespondQuestionError(new Error(`upstream failed while handling ${secretVal}`))
    const guard = createNativeChatGuard(adapter, { log: logSpy })
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    await guard.sendMessage({ requestId: 'req-sec', nativeSessionId: opened.data.nativeSessionId, text: 'sec' })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'question-requested')).toBe(true)
    })

    const res = await guard.respondQuestion({
      nativeSessionId: opened.data.nativeSessionId,
      questionId: 'q-sec',
      answers: {},
      freeTextAnswers: { tokenInput: secretVal },
    })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.customerMessage).not.toContain(secretVal)
    const errLogs = logSpy.mock.calls.filter((c) => c[1] === 'native-chat.respond-question.failed')
    expect(errLogs).toHaveLength(1)
    expect(JSON.stringify(errLogs)).not.toContain(secretVal)
  })

  it('2686-3: redacts secretInput values across subsequent chunked deltas, actions, errors, and logs until session close', async () => {
    const secretVal = 'secret-session-credential-789xyz'
    const shortSecret = 'ab'
    const logSpy = vi.fn()
    let emitSubsequentMode = false
    const adapter = makeAdapter({
      onSendMessage(input, { emit }) {
        if (!emitSubsequentMode) return undefined
        const turnId = `turn-after-${input.requestId}`
        emit({
          type: 'turn-started',
          nativeSessionId: input.nativeSessionId,
          turnId,
          requestId: input.requestId,
          permissionMode: input.permissionMode,
        })
        // 故意将私密口令拆跨两个分片，测试流式增量脱敏 + 规则 >=3 字符不误伤 'abacus'
        emit({
          type: 'text-delta',
          nativeSessionId: input.nativeSessionId,
          turnId,
          requestId: input.requestId,
          delta: `prefix   abacus ${secretVal.slice(0, 12)}`,
        })
        emit({
          type: 'text-delta',
          nativeSessionId: input.nativeSessionId,
          turnId,
          requestId: input.requestId,
          delta: `${secretVal.slice(12)} suffix`,
        })
        emit({
          type: 'action-started',
          nativeSessionId: input.nativeSessionId,
          turnId,
          requestId: input.requestId,
          actionId: 'act-1',
          actionType: 'command',
          title: `running with ${secretVal}`,
          arguments: { arg: secretVal },
        })
        emit({
          type: 'action-completed',
          nativeSessionId: input.nativeSessionId,
          turnId,
          requestId: input.requestId,
          actionId: 'act-1',
          actionType: 'command',
          status: 'failed',
          output: `stdout leaked ${secretVal}`,
          error: `stderr leaked ${secretVal}`,
        })
        emit({
          type: 'turn-failed',
          nativeSessionId: input.nativeSessionId,
          turnId,
          requestId: input.requestId,
          error: {
            code: 'PROVIDER_RESPONSE_FAILED',
            chatErrorCode: 'PROVIDER_RESPONSE_FAILED',
            customerMessage: `command failed with ${secretVal}`,
            retryable: true,
          },
        })
        return {
          accepted: true,
          requestId: input.requestId,
          nativeSessionId: input.nativeSessionId,
          turnId,
        }
      },
    })
    adapter.setScriptForRequest('req-sec-submit', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-mem-sec',
        questions: [
          {
            id: 'passphrase',
            question: '请输入口令',
            multiSelect: false,
            allowFreeText: true,
            secretInput: true,
            options: [],
          },
          {
            id: 'pin2',
            question: '两位校验码',
            multiSelect: false,
            allowFreeText: true,
            secretInput: true,
            options: [],
          },
          {
            id: 'blank3',
            question: '纯空白输入不入脱敏名单',
            multiSelect: false,
            allowFreeText: true,
            secretInput: true,
            options: [],
          },
        ],
      },
    })

    const guard = createNativeChatGuard(adapter, { log: logSpy })
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened1 = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened1.ok).toBe(true)
    if (!opened1.ok) return
    const sid1 = opened1.data.nativeSessionId

    await guard.sendMessage({ requestId: 'req-sec-submit', nativeSessionId: sid1, text: 'ask' })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'question-requested')).toBe(true)
    })

    const ans = await guard.respondQuestion({
      nativeSessionId: sid1,
      questionId: 'q-mem-sec',
      answers: {},
      freeTextAnswers: { passphrase: secretVal, pin2: shortSecret, blank3: '   ' },
    })
    expect(ans.ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed')).toBe(true)
    })

    emitSubsequentMode = true
    const afterStartIdx = events.length
    const send2 = await guard.sendMessage({ requestId: 'req-sec-leak', nativeSessionId: sid1, text: 'continue' })
    expect(send2.ok).toBe(true)

    const emittedAfter = events.slice(afterStartIdx)
    const deltas = emittedAfter.filter((e): e is Extract<NativeChatGuardEvent, { type: 'text-delta' }> => e.type === 'text-delta')
    const fullText = deltas.map((d) => d.delta).join('')
    expect(fullText).toContain('prefix   abacus')
    expect(fullText).toContain('[REDACTED]')
    expect(fullText).not.toContain(secretVal)
    expect(JSON.stringify(emittedAfter)).not.toContain(secretVal)
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(secretVal)

    // 会话关闭后内存脱敏名单必须清空，不再影响新会话
    const closed1 = await guard.close({ nativeSessionId: sid1 })
    expect(closed1.ok && closed1.data.closed).toBe(true)

    emitSubsequentMode = false
    const opened2 = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened2.ok).toBe(true)
    if (!opened2.ok) return
    const beforeS2Idx = events.length
    adapter.setScriptForRequest('req-s2', { deltas: [`fresh ${secretVal}`] })
    await guard.sendMessage({ requestId: 'req-s2', nativeSessionId: opened2.data.nativeSessionId, text: 'new session' })
    await vi.waitFor(() => {
      expect(events.slice(beforeS2Idx).some((e) => e.type === 'turn-completed')).toBe(true)
    })
    const s2Text = events
      .slice(beforeS2Idx)
      .filter((e): e is Extract<NativeChatGuardEvent, { type: 'text-delta' }> => e.type === 'text-delta')
      .map((d) => d.delta)
      .join('')
    expect(s2Text).toContain(secretVal)
  })

  it('2686-5: handles unanswered builtin-name question IDs (constructor/toString) without throwing', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    adapter.setScriptForRequest('req-proto-unanswered', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-proto-1',
        questions: [
          { id: 'constructor', question: '内置题号 1', multiSelect: false, options: [{ label: '继续' }] },
          { id: 'toString', question: '内置题号 2', multiSelect: false, options: [{ label: '跳过' }] },
        ],
      },
    })
    await guard.sendMessage({ requestId: 'req-proto-unanswered', nativeSessionId: sid, text: 'proto1' })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'question-requested')).toBe(true)
    })

    const skipBoth = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-proto-1',
      answers: {},
    })
    expect(skipBoth).toEqual({
      ok: true,
      data: { questionId: 'q-proto-1', accepted: true, unanswered: true },
    })
    expect(adapter.getCalls().respondQuestion[0]).toMatchObject({
      questionId: 'q-proto-1',
      answers: {},
      unanswered: true,
    })

    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn-completed')).toHaveLength(1)
    })

    adapter.setScriptForRequest('req-proto-partial', {
      deltas: [],
      requireQuestion: {
        questionId: 'q-proto-2',
        questions: [
          { id: 'constructor', question: '留空内置题号', multiSelect: false, options: [{ label: '甲' }] },
          { id: 'toString', question: '已答内置题号', multiSelect: false, options: [{ label: '乙' }] },
        ],
      },
    })
    await guard.sendMessage({ requestId: 'req-proto-partial', nativeSessionId: sid, text: 'proto2' })
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'question-requested')).toHaveLength(2)
    })

    const answerSecondOnly = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-proto-2',
      answers: { toString: ['乙'] },
    })
    expect(answerSecondOnly).toEqual({
      ok: true,
      data: { questionId: 'q-proto-2', accepted: true, unanswered: false },
    })
    const secondCall = adapter.getCalls().respondQuestion[1]!
    expect(Object.hasOwn(secondCall.answers ?? {}, 'toString')).toBe(true)
    expect(Object.hasOwn(secondCall.answers ?? {}, 'constructor')).toBe(false)
  })

  it('2686-5: preserves answers and freeTextAnswers as own properties for constructor, toString, and __proto__ IDs without prototype pollution', async () => {
    const adapter = makeAdapter({
      defaultScript: {
        deltas: [],
        requireQuestion: {
          questionId: 'q-proto-own',
          questions: [
            { id: 'constructor', question: '题 constructor', multiSelect: false, options: [{ label: '选项 C' }] },
            { id: 'toString', question: '题 toString', multiSelect: false, options: [{ label: '选项 S' }] },
            { id: '__proto__', question: '题 __proto__', multiSelect: false, allowFreeText: true, options: [] },
          ],
        },
      },
    })
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId
    await guard.sendMessage({ requestId: 'req-proto-own', nativeSessionId: sid, text: 'proto-own' })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'question-requested')).toBe(true)
    })

    const answersPayload: Record<string, readonly string[]> = {
      constructor: ['选项 C'],
      toString: ['选项 S'],
    }
    const freeTextPayload: Record<string, string> = {}
    Object.defineProperty(freeTextPayload, '__proto__', {
      value: '安全自由文本',
      enumerable: true,
      configurable: true,
      writable: true,
    })

    const res = await guard.respondQuestion({
      nativeSessionId: sid,
      questionId: 'q-proto-own',
      answers: answersPayload,
      freeTextAnswers: freeTextPayload,
    })
    expect(res).toEqual({
      ok: true,
      data: { questionId: 'q-proto-own', accepted: true, unanswered: false },
    })

    const call = adapter.getCalls().respondQuestion[0]!
    expect(Object.hasOwn(call.answers ?? {}, 'constructor')).toBe(true)
    expect(Object.hasOwn(call.answers ?? {}, 'toString')).toBe(true)
    expect((call.answers as Record<string, readonly string[]>)['constructor']).toEqual(['选项 C'])
    expect((call.answers as Record<string, readonly string[]>)['toString']).toEqual(['选项 S'])
    expect(Object.hasOwn(call.freeTextAnswers ?? {}, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(call.freeTextAnswers ?? {}, '__proto__')?.value).toBe('安全自由文本')
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('2685-1: queues reopen strictly behind an in-flight 50ms close and decides based on whether close succeeded', async () => {
    // Path 1: 50ms 关闭成功 -> 打开排在关闭完成后执行且成功
    const okTimeline: string[] = []
    const baseOk = makeAdapter({ closeDelayMs: 50 })
    const okAdapter: FakeNativeChatAdapter = {
      ...baseOk,
      async readOptions(input) {
        okTimeline.push('readOptions')
        return await baseOk.readOptions(input)
      },
      async openOrResumeSession(input) {
        okTimeline.push('openOrResumeSession')
        return await baseOk.openOrResumeSession(input)
      },
      async close(opts) {
        okTimeline.push('close:start')
        const r = await baseOk.close(opts)
        okTimeline.push('close:end')
        return r
      },
    }
    const okGuard = createNativeChatGuard(okAdapter)
    const opened1 = await okGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened1.ok).toBe(true)
    if (!opened1.ok) return
    const sid1 = opened1.data.nativeSessionId
    okTimeline.length = 0

    const closeP = okGuard.close({ nativeSessionId: sid1, timeoutMs: 300 })
    const reopenP = okGuard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: sid1,
      permissionMode: 'ask',
      timeoutMs: 300,
    })
    const [closeRes1, reopenRes1] = await Promise.all([closeP, reopenP])
    expect(closeRes1.ok && closeRes1.data.closed).toBe(true)
    expect(reopenRes1.ok).toBe(true)
    expect(okTimeline).toEqual(['close:start', 'close:end', 'openOrResumeSession'])

    // Path 2: 50ms 关闭失败 -> 打开等待关闭失败结束后直接拒绝，不碰 readOptions / openOrResumeSession
    const failTimeline: string[] = []
    const baseFail = makeAdapter({
      closeDelayMs: 50,
      closeReturnsFalse: true,
      forceTerminateError: new Error('force kill failed'),
    })
    const failAdapter: FakeNativeChatAdapter = {
      ...baseFail,
      async readOptions(input) {
        failTimeline.push('readOptions')
        return await baseFail.readOptions(input)
      },
      async openOrResumeSession(input) {
        failTimeline.push('openOrResumeSession')
        return await baseFail.openOrResumeSession(input)
      },
      async close(opts) {
        failTimeline.push('close:start')
        const r = await baseFail.close(opts)
        failTimeline.push('close:end')
        return r
      },
      async forceTerminate(opts) {
        failTimeline.push('forceTerminate')
        return await baseFail.forceTerminate(opts)
      },
    }
    const failGuard = createNativeChatGuard(failAdapter)
    const opened2 = await failGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened2.ok).toBe(true)
    if (!opened2.ok) return
    const sid2 = opened2.data.nativeSessionId
    failTimeline.length = 0

    const closeFailP = failGuard.close({ nativeSessionId: sid2, timeoutMs: 300 })
    const reopenFailP = failGuard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: sid2,
      permissionMode: 'ask',
      timeoutMs: 300,
    })
    const [closeRes2, reopenRes2] = await Promise.all([closeFailP, reopenFailP])
    expect(closeRes2.ok && closeRes2.data.closed).toBe(false)
    expect(reopenRes2.ok).toBe(false)
    if (!reopenRes2.ok) {
      expect(reopenRes2.error.code).toBe('PROVIDER_UNAVAILABLE')
      expect(reopenRes2.error.customerMessage).toBe('未能停止，请退出星芒后重新打开。')
    }
    expect(failTimeline).toEqual(['close:start', 'close:end', 'forceTerminate'])
  })

  it('2686-7: keeps secretInput redaction active during close, full shutdown, accountSwitched, and stopTurn forceTerminate errors before clearing memory', async () => {
    const setupWithSecret = async (
      overrides: {
        readonly closeError?: string
        readonly forceError?: string
        readonly stopError?: string
        readonly closeReturnsFalse?: boolean
      },
      secretVal: string,
    ) => {
      const logSpy = vi.fn()
      const base = makeAdapter({
        ...(overrides.forceError ? { forceTerminateError: new Error(overrides.forceError) } : {}),
        ...(overrides.closeReturnsFalse ? { closeReturnsFalse: true } : {}),
      })
      const wrapped: FakeNativeChatAdapter = {
        ...base,
        async close(opts) {
          if (overrides.closeError) throw new Error(overrides.closeError)
          return await base.close(opts)
        },
        async stopTurn(input) {
          if (overrides.stopError) throw new Error(overrides.stopError)
          return await base.stopTurn(input)
        },
      }
      const guard = createNativeChatGuard(wrapped, { log: logSpy })
      const events: NativeChatGuardEvent[] = []
      guard.subscribe((ev) => events.push(ev))
      const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
      expect(opened.ok).toBe(true)
      if (!opened.ok) throw new Error('open failed')
      const sid = opened.data.nativeSessionId

      base.setScriptForRequest('req-sec-init', {
        deltas: [],
        requireQuestion: {
          questionId: 'q-sec-2686-7',
          questions: [
            {
              id: 'pass',
              question: '请输入口令',
              multiSelect: false,
              allowFreeText: true,
              secretInput: true,
              options: [],
            },
          ],
        },
      })
      await guard.sendMessage({ requestId: 'req-sec-init', nativeSessionId: sid, text: 'ask' })
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === 'question-requested')).toBe(true)
      })
      const answered = await guard.respondQuestion({
        nativeSessionId: sid,
        questionId: 'q-sec-2686-7',
        answers: {},
        freeTextAnswers: { pass: secretVal },
      })
      expect(answered.ok).toBe(true)
      return { guard, sid, logSpy, base, events }
    }

    // 1. 单会话 close 抛错 + forceTerminate 抛错，两者均携带 secretVal -> 日志与返回均 0 明文，且完成后清内存
    const sec1 = 'secret-close-force-leak-001'
    const c1 = await setupWithSecret(
      { closeError: `close boom ${sec1}`, forceError: `force boom ${sec1}` },
      sec1,
    )
    const closeRes1 = await c1.guard.close({ nativeSessionId: c1.sid, timeoutMs: 200 })
    expect(closeRes1.ok).toBe(false)
    if (!closeRes1.ok) expect(closeRes1.error.customerMessage).not.toContain(sec1)
    expect(c1.logSpy.mock.calls.some((c) => c[1] === 'native-chat.close.failed')).toBe(true)
    expect(c1.logSpy.mock.calls.some((c) => c[1] === 'native-chat.force-terminate.failed')).toBe(true)
    expect(JSON.stringify(c1.logSpy.mock.calls)).not.toContain(sec1)

    // 确认结束后已清空该密文（新开会话带同样文本不再被前一次遗留误脱敏）
    const openNext = await c1.guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(openNext.ok).toBe(true)
    if (openNext.ok) {
      const beforeIdx = c1.events.length
      c1.base.setScriptForRequest('req-after-clear', { deltas: [`fresh ${sec1}`] })
      await c1.guard.sendMessage({ requestId: 'req-after-clear', nativeSessionId: openNext.data.nativeSessionId, text: 'hi' })
      await vi.waitFor(() => {
        expect(c1.events.slice(beforeIdx).some((e) => e.type === 'turn-completed')).toBe(true)
      })
      const deltaText = c1.events
        .slice(beforeIdx)
        .filter((e): e is Extract<NativeChatGuardEvent, { type: 'text-delta' }> => e.type === 'text-delta')
        .map((e) => e.delta)
        .join('')
      expect(deltaText).toContain(sec1)
    }

    // 2. 全量 close() + accountSwitched() + stopTurn() 超时/失败转 forceTerminate 携带密文 -> 全部 0 明文
    const sec2 = 'secret-full-close-leak-002'
    const c2 = await setupWithSecret(
      { closeReturnsFalse: true, forceError: `full force boom ${sec2}` },
      sec2,
    )
    const fullClose = await c2.guard.close({ timeoutMs: 200 })
    expect(fullClose.ok && fullClose.data.closed).toBe(false)
    expect(JSON.stringify(c2.logSpy.mock.calls)).not.toContain(sec2)

    const sec3 = 'secret-account-switch-leak-003'
    const c3 = await setupWithSecret(
      { closeError: `switch close boom ${sec3}`, forceError: `switch force boom ${sec3}` },
      sec3,
    )
    const swRes = await c3.guard.accountSwitched({ timeoutMs: 200 })
    expect(swRes.unclosedSessionIds).toContain(c3.sid)
    expect(JSON.stringify(c3.logSpy.mock.calls)).not.toContain(sec3)

    const sec4 = 'secret-stop-force-leak-004'
    const c4 = await setupWithSecret(
      { stopError: `stop boom ${sec4}`, forceError: `stop force boom ${sec4}` },
      sec4,
    )
    await vi.waitFor(() => {
      expect(c4.events.some((e) => e.type === 'turn-completed')).toBe(true)
    })
    const stopRes = await c4.guard.stopTurn({ nativeSessionId: c4.sid, timeoutMs: 200 })
    expect(stopRes.ok && stopRes.data.stopped).toBe(false)
    expect(c4.logSpy.mock.calls.some((c) => c[1] === 'native-chat.stop-turn.failed')).toBe(true)
    expect(c4.logSpy.mock.calls.some((c) => c[1] === 'native-chat.force-terminate.failed')).toBe(true)
    expect(JSON.stringify(c4.logSpy.mock.calls)).not.toContain(sec4)
  })
})
