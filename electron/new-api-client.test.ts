import { afterEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { BillingRejection } from './billing-rejection'
import { KeyQuotaReadError } from './relay-backend'
import {
  buildCliKeyName,
  computeBalanceDisplay,
  createNewApiClient,
  extractSessionCookies,
  findCliKeyIdByName,
  findNewestUsableCliKeyByGroup,
  isChatKeyName,
  knownCliKeyForRecord,
  loginIssuanceLimitMessage,
  loginRateLimitedMessage,
  loginSessionLimitMessage,
  hasExhaustedCappedCliKey,
  hasStoppedCliKey,
  NewApiAuthenticationError,
  NewApiLoginRejectedError,
  NewApiNetworkError,
  NewApiSessionChangedError,
  NewApiTwoFactorExpiredError,
  NewApiTwoFactorRequiredError,
  parseTwoFactorChallenge,
  twoFactorFlowTtlMs,
  twoFactorInvalidCodeMessage,
  twoFactorRateLimitedMessage,
  twoFactorUnsupportedMessage,
  parseAccountKey,
  parseAccountKeysPage,
  parseAccountProfile,
  parseAccountProfileDetail,
  parseAccountStatus,
  parseAccountUsagePage,
  parseAccountUsageDetails,
  parseAccountUsageRecord,
  parseAccountDashboardData,
  parseAccountDashboardRecord,
  parseAccountTaskPage,
  parseAccountTaskRecord,
  parseChangePasswordResponseData,
  parseCliKeySecret,
  parseCodexStartupTicket,
  parseGroupModels,
  parseModelPricing,
  parseLoginResponseData,
  parseLoginSessions,
  parsePaymentForm,
  parseRefreshResponseData,
  parseResetPasswordResponseData,
  parseSubscriptionPlans,
  parseSubscriptionCheckout,
  parseSubscriptionSelf,
  withRawNewApiSubscriptionQuotas,
  parseTopupAmountQuote,
  parseTopupInfo,
  parseTopupOrdersPage,
  readRefusedAfterRefreshMessage,
  type NewApiClientOptions,
  type NewApiFetch,
} from './new-api-client'
import { buildAccountKeyName, managedCliKeyProfiles } from './catalog'
import { createRelayEndpointRoutingSnapshot } from './relay-sites'
import { networkAuthenticationMessage, networkFailureMessages, proxyAuthRequiredMessage } from './network-failure'
import { accountKeyEnableExpiredMessage, accountKeyEnableUsedUpMessage, buildManagedCliKeyLimitUpdate, managedKeyStoppedMessage, resolveManagedCliKeyLimits } from './account-key-quota'
import { matchAccountErrorMessage } from '../src/renderer-v2/features/auth/account-errors'
import { classifyOperationError } from '../src/renderer-v2/operation-error'
import { noteRequestDiagnostics, requestDiagnosticsOf } from './request-diagnostics'
import { toUiSubscriptionSelf } from './adapters/billing-subscriptions'

function registerAckResponse(): Response {
  // RECON never confirmed a response shape for /api/user/register beyond the
  // shared {success, message, data} envelope, so the fixture keeps `data`
  // minimal on purpose -- see the comment on register() in new-api-client.ts.
  return jsonResponse({ success: true, message: '', data: null })
}

const testBaseUrl = 'https://xm.test.internal'

function jsonResponse(body: unknown, init: ResponseInit = {}, setCookies: string[] = []): Response {
  const headers = { 'Content-Type': 'application/json', ...(init.headers as Record<string, string> ?? {}) }
  const response = new Response(JSON.stringify(body), { status: 200, ...init, headers })
  for (const cookie of setCookies) response.headers.append('set-cookie', cookie)
  return response
}

/**
 * redirect:'manual' 下 fetch 交回来的不是那个 302，而是一个被过滤过的响应：
 * status 0、type 'opaqueredirect'、url 空串。门户认证页的重定向在真实运行时
 * 长的就是这个样子，手写的 302 fixture 反而测不到它。
 */
function opaqueRedirectResponse(): Response {
  const response = new Response(null, { status: 200 })
  Object.defineProperty(response, 'type', { value: 'opaqueredirect' })
  Object.defineProperty(response, 'status', { value: 0 })
  Object.defineProperty(response, 'ok', { value: false })
  Object.defineProperty(response, 'url', { value: '' })
  return response
}

function withUrl(response: Response, url: string): Response {
  Object.defineProperty(response, 'url', { value: url })
  return response
}

const statusData = {
  system_name: '星芒AI',
  version: 'v1.0.0-rc.22-solov1',
  setup: true,
  quota_per_unit: 500_000,
  quota_display_type: 'USD',
  usd_exchange_rate: 7.3,
  register_enabled: true,
  password_register_enabled: true,
  email_verification: true,
  turnstile_check: false,
}

function statusResponse(overrides: Record<string, unknown> = {}): Response {
  return jsonResponse({ success: true, message: '', data: { ...statusData, ...overrides } })
}

function userData(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    username: 'tester',
    group: 'default',
    role: 1,
    quota: 1_000_000,
    used_quota: 250_000,
    ...overrides,
  }
}

// buildSelfUserData's (controller/user.go) full field set -- what GET
// /api/user/self actually returns, confirmed identical at the v1.0.0-rc.22
// and v1.0.0-rc.24 tags. userData() above only models the narrower subset
// parseAccountProfile (used by login/session/balance) reads.
function userDetailData(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    username: 'tester',
    display_name: 'Tester Display',
    role: 1,
    status: 1,
    email: 'tester@example.com',
    group: 'default',
    quota: 1_000_000,
    used_quota: 250_000,
    request_count: 12,
    aff_code: 'ABC123',
    aff_count: 3,
    aff_quota: 125_000,
    aff_history_quota: 300_000,
    inviter_id: 0,
    ...overrides,
  }
}

function loginResponse(
  overrides: Record<string, unknown> = {},
  setCookies: string[] = ['refresh_token=cookie-value-1; Path=/; HttpOnly'],
): Response {
  return jsonResponse({
    success: true,
    message: '',
    data: {
      access_token: 'test-access-token-abc',
      access_expires_at: '2026-08-10T00:00:00.000Z',
      user: userData(overrides),
    },
  }, {}, setCookies)
}

function failureResponse(message: string, status = 200): Response {
  return jsonResponse({ success: false, message, data: null }, { status })
}

// What rc.24 writeAuthSessionError returns when the refresh cookie is dead.
function refreshRejectedResponse(): Response {
  return jsonResponse({ success: false, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 })
}

function usableGroupsResponse(): Response {
  return jsonResponse({
    success: true,
    message: '',
    data: {
      default: { desc: '默认分组', ratio: 1 },
      'codex-pro': { desc: 'Codex Pro', ratio: 1.2 },
      vip: { desc: 'VIP', ratio: 2 },
    },
  })
}

// Logs a fresh client in against a throwaway mock and hands back both, so
// balance/CLI-key tests can start from an authenticated session without
// repeating the login boilerplate.
async function authenticatedClient(
  fetchImpl: ReturnType<typeof vi.fn<NewApiFetch>>,
  options: Omit<NewApiClientOptions, 'baseUrl' | 'fetchImpl'> = {},
) {
  fetchImpl.mockResolvedValueOnce(loginResponse())
  const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, ...options })
  await client.login({ username: 'tester', password: 'correct horse battery staple' })
  fetchImpl.mockClear()
  return client
}

describe('parseAccountStatus', () => {
  it('reads the switches, version and quota_per_unit needed for onboarding decisions', () => {
    expect(parseAccountStatus({ ...statusData })).toEqual({
      systemName: '星芒AI',
      version: 'v1.0.0-rc.22-solov1',
      setupComplete: true,
      quotaPerUnit: 500_000,
      quotaDisplayType: 'USD',
      usdExchangeRate: 7.3,
      registerEnabled: true,
      passwordRegisterEnabled: true,
      emailVerificationEnabled: true,
      turnstileCheckEnabled: false,
    })
  })

  it('never invents a quota_per_unit when the field is missing', () => {
    const { quotaPerUnit } = parseAccountStatus({})
    expect(quotaPerUnit).toBe(0)
  })

  it('rejects a non-object payload', () => {
    expect(() => parseAccountStatus('nope')).toThrow('响应格式异常')
    expect(() => parseAccountStatus(null)).toThrow('响应格式异常')
  })
})

describe('parseAccountProfile', () => {
  it('extracts the fields required to build auth headers plus optional enrichment', () => {
    expect(parseAccountProfile(userData())).toEqual({
      userId: 42,
      username: 'tester',
      group: 'default',
      role: 1,
      quota: 1_000_000,
      usedQuota: 250_000,
    })
  })

  it('defaults optional fields to null without failing the whole parse', () => {
    expect(parseAccountProfile({ id: 7, username: 'bare' })).toEqual({
      userId: 7,
      username: 'bare',
      group: null,
      role: null,
      quota: null,
      usedQuota: null,
    })
  })

  it('requires a positive integer id and non-empty username', () => {
    expect(() => parseAccountProfile({ id: 0, username: 'x' })).toThrow('账号信息响应格式异常')
    expect(() => parseAccountProfile({ id: 1, username: '' })).toThrow('账号信息响应格式异常')
    expect(() => parseAccountProfile(null)).toThrow('账号信息响应格式异常')
  })
})

describe('parseAccountProfileDetail', () => {
  it('extracts the wider field set the 个人中心 profile/邀请 tabs need', () => {
    expect(parseAccountProfileDetail(userDetailData())).toEqual({
      userId: 42,
      username: 'tester',
      displayName: 'Tester Display',
      email: 'tester@example.com',
      group: 'default',
      quota: 1_000_000,
      usedQuota: 250_000,
      requestCount: 12,
      affCode: 'ABC123',
      affCount: 3,
      affQuota: 125_000,
      affHistoryQuota: 300_000,
    })
  })

  it('never leaks a plaintext apiKey/access_token field even if present on the payload (I3)', () => {
    const withSecrets = { ...userDetailData(), access_token: 'sk-should-never-appear', apiKey: 'sk-also-never' }
    const parsed = parseAccountProfileDetail(withSecrets) as unknown as Record<string, unknown>
    expect(parsed.access_token).toBeUndefined()
    expect(parsed.apiKey).toBeUndefined()
    expect(Object.values(parsed)).not.toContain('sk-should-never-appear')
    expect(Object.values(parsed)).not.toContain('sk-also-never')
  })

  it('defaults optional fields to null/0 without failing the whole parse', () => {
    expect(parseAccountProfileDetail({ id: 7, username: 'bare' })).toEqual({
      userId: 7,
      username: 'bare',
      displayName: null,
      email: null,
      group: null,
      quota: 0,
      usedQuota: 0,
      requestCount: 0,
      affCode: null,
      affCount: 0,
      affQuota: 0,
      affHistoryQuota: 0,
    })
  })

  it('requires a positive integer id and non-empty username', () => {
    expect(() => parseAccountProfileDetail({ id: 0, username: 'x' })).toThrow('账号资料响应格式异常')
    expect(() => parseAccountProfileDetail({ id: 1, username: '' })).toThrow('账号资料响应格式异常')
    expect(() => parseAccountProfileDetail(null)).toThrow('账号资料响应格式异常')
  })
})

describe('parseLoginResponseData / parseRefreshResponseData', () => {
  it('parses a full login payload', () => {
    const data = parseLoginResponseData({
      access_token: 'abc',
      access_expires_at: '2026-08-10T00:00:00.000Z',
      user: userData(),
    })
    expect(data.accessToken).toBe('abc')
    expect(data.accessExpiresAt).toBe('2026-08-10T00:00:00.000Z')
    expect(data.account.userId).toBe(42)
  })

  it('normalizes a numeric epoch-seconds expiry into an ISO string', () => {
    const data = parseLoginResponseData({ access_token: 'abc', access_expires_at: 0, user: userData() })
    expect(data.accessExpiresAt).toBe(new Date(0).toISOString())
  })

  it('requires access_token', () => {
    expect(() => parseLoginResponseData({ user: userData() })).toThrow('缺少访问令牌')
  })

  it('rejects a login payload with no user object', () => {
    expect(() => parseLoginResponseData({ access_token: 'abc' })).toThrow('账号信息响应格式异常')
  })

  it('parses a refresh payload without requiring a user object', () => {
    const data = parseRefreshResponseData({ access_token: 'new-token', access_expires_at: '2026-08-11T00:00:00.000Z' })
    expect(data).toEqual({ accessToken: 'new-token', accessExpiresAt: '2026-08-11T00:00:00.000Z' })
  })

  it('requires access_token on refresh too', () => {
    expect(() => parseRefreshResponseData({})).toThrow('缺少访问令牌')
  })
})

describe('parseResetPasswordResponseData', () => {
  it('wraps the bare password string the success envelope carries as `data`', () => {
    expect(parseResetPasswordResponseData('freshly-generated-1')).toEqual({ newPassword: 'freshly-generated-1' })
  })

  it('rejects a non-string payload', () => {
    expect(() => parseResetPasswordResponseData(null)).toThrow('未返回新密码')
    expect(() => parseResetPasswordResponseData({ key: 'not-this-shape' })).toThrow('未返回新密码')
    expect(() => parseResetPasswordResponseData(undefined)).toThrow('未返回新密码')
  })

  it('rejects an empty or whitespace-only string', () => {
    expect(() => parseResetPasswordResponseData('')).toThrow('未返回新密码')
    expect(() => parseResetPasswordResponseData('   ')).toThrow('未返回新密码')
  })
})

describe('extractSessionCookies', () => {
  it('strips cookie attributes down to bare name=value pairs', () => {
    const headers = new Headers()
    headers.append('set-cookie', 'refresh_token=abc123; Path=/; HttpOnly; SameSite=Lax')
    headers.append('set-cookie', 'other=xyz; Path=/')
    expect(extractSessionCookies(headers)).toEqual(['refresh_token=abc123', 'other=xyz'])
  })

  it('returns an empty array when no cookies were set', () => {
    expect(extractSessionCookies(new Headers())).toEqual([])
  })

  it('drops malformed entries without a name=value pair', () => {
    const headers = new Headers()
    headers.append('set-cookie', 'malformed-without-equals')
    expect(extractSessionCookies(headers)).toEqual([])
  })
})

describe('computeBalanceDisplay', () => {
  it('divides quota by quota_per_unit', () => {
    expect(computeBalanceDisplay(1_000_000, 500_000)).toBe(2)
  })

  it('refuses to divide by a zero or invalid conversion rate', () => {
    expect(() => computeBalanceDisplay(100, 0)).toThrow('无法获取余额换算比例')
    expect(() => computeBalanceDisplay(100, Number.NaN)).toThrow('无法获取余额换算比例')
    expect(() => computeBalanceDisplay(100, -1)).toThrow('无法获取余额换算比例')
  })
})

describe('parseAccountUsageRecord', () => {
  const rawLog = {
    id: 501,
    user_id: 42,
    created_at: 1_754_784_000, // 2025-08-10T00:00:00Z, arbitrary fixed epoch-seconds fixture
    type: 2,
    content: 'internal detail, not surfaced',
    username: 'tester',
    token_name: 'xingmang-desktop-abc',
    model_name: 'claude-3-5-sonnet',
    quota: 12_345,
    prompt_tokens: 1_000,
    completion_tokens: 200,
    use_time: 3,
    is_stream: true,
    channel: 7,
    channel_name: 'internal-channel',
    token_id: 99,
    group: 'default',
    ip: '203.0.113.1',
    other: '{}',
  }

  it('converts the wire\'s Unix-seconds created_at into an ISO string and picks the customer-facing fields', () => {
    expect(parseAccountUsageRecord(rawLog)).toMatchObject({
      id: 501,
      createdAt: new Date(1_754_784_000 * 1000).toISOString(),
      type: 2,
      modelName: 'claude-3-5-sonnet',
      promptTokens: 1_000,
      completionTokens: 200,
      quota: 12_345,
      isStream: true,
      tokenName: 'xingmang-desktop-abc',
      group: 'default',
      useTimeSeconds: 3,
      content: 'internal detail, not surfaced',
      details: { cacheTokens: 0 },
    })
  })

  it('drops relay-internal fields while forwarding only the explicit customer-facing whitelist', () => {
    const parsed = parseAccountUsageRecord(rawLog) as unknown as Record<string, unknown>
    for (const internalKey of ['user_id', 'username', 'channel', 'channel_name', 'token_id', 'token_name', 'ip', 'other']) {
      expect(parsed[internalKey]).toBeUndefined()
    }
    expect(parsed).toMatchObject({ tokenName: 'xingmang-desktop-abc', group: 'default', content: 'internal detail, not surfaced' })
  })

  it('reads only the logged billing source and a bounded subscription title from other', () => {
    const row = parseAccountUsageRecord({ ...rawLog, other: JSON.stringify({
      billing_source: 'subscription', subscription_plan_title: '  <b>测试套餐</b>  ',
      subscription: { group: { name: 'private-group' } }, admin_info: { notes: 'private-note' },
    }) })
    expect(row?.details).toMatchObject({ billingType: 'subscription', subscriptionPlanTitle: '<b>测试套餐</b>' })
    expect(JSON.stringify(row)).not.toMatch(/private-|subscription_plan_title|billing_source/)

    const longTitle = '测试'.repeat(64)
    expect(parseAccountUsageDetails({ billing_source: 'subscription', subscription_plan_title: '  ' + longTitle + '超长' }))
      .toMatchObject({ billingType: 'subscription', subscriptionPlanTitle: longTitle })
    const prefix = '测'.repeat(127)
    expect(parseAccountUsageDetails({ billing_source: 'subscription', subscription_plan_title: prefix + '🌟' }))
      .toMatchObject({ subscriptionPlanTitle: prefix })
    const wallet = parseAccountUsageDetails({ billing_source: 'wallet', subscription_plan_title: '测试套餐' })
    expect(wallet.billingType).toBe('balance')
    expect(wallet).not.toHaveProperty('subscriptionPlanTitle')
  })

  it('keeps subscription charges unnamed when the title is missing, blank or not a string', () => {
    for (const title of [undefined, null, '\t  ', 1, { name: '测试套餐' }, ['测试套餐']]) {
      const details = parseAccountUsageDetails({ billing_source: 'subscription', subscription_plan_title: title })
      expect(details.billingType).toBe('subscription')
      expect(details).not.toHaveProperty('subscriptionPlanTitle')
    }
  })

  it('never infers the source of a video charge from preferences, group, title or another backend', () => {
    for (const source of [undefined, null, 'balance', 'wallet ', 'Subscription', 0, 1, true, ['subscription']]) {
      const row = parseAccountUsageRecord({ ...rawLog, model_name: 'test-video', billing_source: 'wallet',
        other: JSON.stringify({ billing_source: source, billing_preference: 'subscription_first',
          billing_type: 1, subscription_plan_title: '测试套餐', task_id: 'test-video-task' }) })
      expect(row?.details.billingType).toBeNull()
      expect(row?.details).not.toHaveProperty('subscriptionPlanTitle')
    }
    for (const other of [undefined, '{broken', '[]', 'null']) {
      expect(parseAccountUsageDetails(other).billingType).toBeNull()
    }
  })

  it('returns null for a malformed entry instead of throwing, so one bad row degrades gracefully', () => {
    expect(parseAccountUsageRecord({ id: 0 })).toBeNull()
    expect(parseAccountUsageRecord({})).toBeNull()
    expect(parseAccountUsageRecord('not a record')).toBeNull()
    expect(parseAccountUsageRecord(null)).toBeNull()
  })

  it('falls back to an empty createdAt when created_at is missing or not a number', () => {
    expect(parseAccountUsageRecord({ id: 1 })?.createdAt).toBe('')
    expect(parseAccountUsageRecord({ id: 1, created_at: 'not-a-number' })?.createdAt).toBe('')
  })
})

describe('parseAccountUsagePage', () => {
  it('reads page/page_size/total from the PageInfo envelope and parses each item', () => {
    const page = parseAccountUsagePage({
      page: 2,
      page_size: 8,
      total: 17,
      items: [
        { id: 1, created_at: 1_754_784_000, type: 2, model_name: 'a', prompt_tokens: 1, completion_tokens: 2, quota: 3, is_stream: false },
        { id: 2, created_at: 1_754_784_100, type: 6, model_name: 'b', prompt_tokens: 4, completion_tokens: 5, quota: 6, is_stream: true },
      ],
    })
    expect(page.page).toBe(2)
    expect(page.pageSize).toBe(8)
    expect(page.total).toBe(17)
    expect(page.records).toHaveLength(2)
    expect(page.records[0].id).toBe(1)
    expect(page.records[1].id).toBe(2)
  })

  it('silently skips malformed rows instead of failing the whole page', () => {
    const page = parseAccountUsagePage({
      page: 1,
      page_size: 10,
      total: 2,
      items: [{ id: 1, model_name: 'ok' }, { id: 0 }, 'not-a-record', null],
    })
    expect(page.records).toHaveLength(1)
    expect(page.records[0].id).toBe(1)
  })

  it('defaults to page 1 / page size 10 / total 0 / empty records for a malformed envelope', () => {
    const emptyPage = { page: 1, pageSize: 10, total: 0, records: [], stats: { quota: 0, rpm: 0, tpm: 0 } }
    expect(parseAccountUsagePage(null)).toEqual(emptyPage)
    expect(parseAccountUsagePage({})).toEqual(emptyPage)
    expect(parseAccountUsagePage({ items: 'not-an-array' })).toEqual(emptyPage)
  })
})

describe('parseAccountTaskRecord / parseAccountTaskPage', () => {
  const wireTask = {
    id: 41,
    task_id: 'task_public_41',
    platform: 'openai',
    user_id: 36,
    channel_id: 9,
    username: 'hidden-user',
    group: 'sora-image',
    quota: 12_500,
    action: 'video',
    status: 'SUCCESS',
    fail_reason: '',
    result_url: 'https://cdn.example.test/result.mp4',
    submit_time: 1_754_784_000,
    start_time: 1_754_784_010,
    finish_time: 1_754_784_030,
    progress: '100%',
    properties: {
      input: 'private prompt',
      origin_model_name: 'sora-2',
      upstream_model_name: 'sora-2-pro',
      secret_future_field: 'hidden',
    },
    data: { api_key: 'must-not-cross-ipc' },
  }

  it('keeps only the customer-facing whitelist and the two documented model names', () => {
    const parsed = parseAccountTaskRecord(wireTask) as unknown as Record<string, unknown>
    expect(parsed).toMatchObject({
      id: 41, taskId: 'task_public_41', platform: 'openai', group: 'sora-image',
      quota: 12_500, action: 'video', status: 'SUCCESS', progress: '100%',
      originModelName: 'sora-2', upstreamModelName: 'sora-2-pro',
    })
    for (const key of ['user_id', 'channel_id', 'username', 'data', 'properties', 'input', 'secret_future_field']) {
      expect(parsed[key]).toBeUndefined()
    }
  })

  it('drops malformed task rows and preserves PageInfo pagination', () => {
    expect(parseAccountTaskPage({
      page: 3, page_size: 20, total: 42, items: [wireTask, { id: 0 }, null],
    })).toMatchObject({ page: 3, pageSize: 20, total: 42, tasks: [{ id: 41 }] })
    expect(parseAccountTaskRecord({ id: 0 })).toBeNull()
    expect(parseAccountTaskPage(null)).toEqual({ page: 1, pageSize: 10, total: 0, tasks: [] })
  })
})

describe('buildCliKeyName', () => {
  it('produces a unique, bounded-length name with the expected shape', () => {
    const name = buildCliKeyName()
    expect(name).toMatch(/^xingmang-desktop-[0-9a-z]+-[0-9a-f]{12}$/)
    expect(name.length).toBeLessThanOrEqual(128)
    expect(buildCliKeyName()).not.toBe(buildCliKeyName())
  })

  it('accepts a custom prefix', () => {
    expect(buildCliKeyName('custom')).toMatch(/^custom-/)
  })
})

describe('findCliKeyIdByName / parseCliKeySecret', () => {
  it('finds a matching id from a bare array', () => {
    expect(findCliKeyIdByName([{ id: 1, name: 'a' }, { id: 2, name: 'target' }], 'target')).toBe(2)
    expect(findCliKeyIdByName([{ id: 5, name: 'target' }, { id: 9, name: 'target' }, { id: 7, name: 'target' }], 'target')).toBe(9)
  })

  it('finds a matching id nested under common wrapper keys', () => {
    expect(findCliKeyIdByName({ items: [{ id: 5, name: 'target' }] }, 'target')).toBe(5)
    expect(findCliKeyIdByName({ data: [{ id: 6, name: 'target' }] }, 'target')).toBe(6)
  })

  it('returns null when nothing matches', () => {
    expect(findCliKeyIdByName([{ id: 1, name: 'other' }], 'target')).toBeNull()
    expect(findCliKeyIdByName('not a collection', 'target')).toBeNull()
  })

  it('extracts the plaintext key from a data.key field or a bare string', () => {
    expect(parseCliKeySecret({ key: 'sk-plain-text' })).toBe('sk-plain-text')
    expect(parseCliKeySecret('sk-plain-text')).toBe('sk-plain-text')
  })

  it('returns null when no usable key is present', () => {
    expect(parseCliKeySecret({})).toBeNull()
    expect(parseCliKeySecret({ key: '' })).toBeNull()
    expect(parseCliKeySecret(null)).toBeNull()
  })
})

describe('createNewApiClient construction', () => {
  it('defaults to the xm.solov.cc origin when no baseUrl is given', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(statusResponse())
    const client = createNewApiClient({ fetchImpl })
    await client.getStatus()
    expect(new URL(String(fetchImpl.mock.calls[0][0])).origin).toBe('https://xm.solov.cc')
  })

  it('rejects a non-https base URL', () => {
    expect(() => createNewApiClient({ baseUrl: 'http://xm.solov.cc' })).toThrow('https')
  })

  it('rejects a base URL carrying embedded credentials', () => {
    expect(() => createNewApiClient({ baseUrl: 'https://user:pass@xm.solov.cc' })).toThrow('不含凭据')
  })

  it('rejects a malformed base URL', () => {
    expect(() => createNewApiClient({ baseUrl: 'not a url' })).toThrow('格式无效')
  })

  it('rejects an out-of-range timeout', () => {
    expect(() => createNewApiClient({ timeoutMs: 0 })).toThrow(TypeError)
    expect(() => createNewApiClient({ timeoutMs: 200_000 })).toThrow(TypeError)
  })

  it('rejects an invalid response size cap', () => {
    expect(() => createNewApiClient({ maxResponseBytes: 0 })).toThrow(TypeError)
    expect(() => createNewApiClient({ maxResponseBytes: -1 })).toThrow(TypeError)
  })
})

describe('getStatus', () => {
  it('fetches and parses GET /api/status without authentication', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(statusResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.getStatus()).resolves.toMatchObject({ version: 'v1.0.0-rc.22-solov1', quotaPerUnit: 500_000 })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/status`)
    expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'manual' })
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined()
  })

  it('surfaces a clear error when the envelope reports failure', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('维护中', 503))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.getStatus().catch((cause: unknown) => cause)
    expect((error as Error).message).toContain('维护中')
    expect(error).toMatchObject({ reason: 'serviceUnavailable' })
  })
})

describe('login', () => {
  it('keeps account credentials on the selected direct line', async () => {
    const routing = createRelayEndpointRoutingSnapshot({ solov: 'direct' })
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValueOnce(loginResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: userDetailData() }))
    const client = createNewApiClient({ baseUrl: routing.require('solov').accountBaseUrl, fetchImpl })
    await client.login({ username: 'tester', password: 'fixture-password' })
    await client.getProfile()
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      'https://xm-direct.solov.cc/api/user/login', 'https://xm-direct.solov.cc/api/user/self',
    ])
    expect(fetchImpl.mock.calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer test-access-token-abc', 'New-Api-User': '42' })
    expect(fetchImpl.mock.calls.every(([, init]) => init?.redirect === 'manual' && init.credentials === 'omit')).toBe(true)
  })

  it('captures the access token and refresh cookie internally without leaking them in the result', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(loginResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    const result = await client.login({ username: 'tester', password: 'correct horse battery staple' })

    expect(result).toEqual({
      account: {
        userId: 42,
        username: 'tester',
        group: 'default',
        role: 1,
        quota: 1_000_000,
        usedQuota: 250_000,
      },
      accessExpiresAt: '2026-08-10T00:00:00.000Z',
    })
    expect(Object.keys(result)).not.toContain('accessToken')
    expect(JSON.stringify(result)).not.toContain('test-access-token-abc')
    expect(client.isAuthenticated()).toBe(true)
    expect(client.getSessionState()).toEqual({ authenticated: true, account: result.account })

    const [, init] = fetchImpl.mock.calls[0]
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ username: 'tester', password: 'correct horse battery staple' })
  })

  it('rejects empty credentials before making a network call', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.login({ username: '  ', password: '' })).rejects.toThrow('请输入用户名和密码')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('reports a clean failure message on invalid credentials without exposing the password', async () => {
    const password = 'hunter2-secret'
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse(`invalid login for password ${password}`))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    let message = ''
    try {
      await client.login({ username: 'tester', password })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('[REDACTED]')
    expect(message).not.toContain(password)
    expect(client.isAuthenticated()).toBe(false)
  })

  it.each([
    ['user.username_or_password_error', 200],
    ['用户名或密码错误，或用户已被封禁', 200],
    ['Username or password is incorrect, or user has been banned', 200],
    ['使用者名或密碼錯誤，或使用者已被封禁', 200],
    ['untrusted server response containing private-password', 401],
  ] as const)('classifies only verified login rejection %s (HTTP %s)', async (message, status) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse(message, status))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(NewApiLoginRejectedError)
    expect(error).toMatchObject({ message: '账号或密码错误，请检查后重试' })
    expect(String(error)).not.toContain('private-password')
    expect(client.isAuthenticated()).toBe(false)
  })

  it.each([
    ['管理员关闭了密码登录', 200], ['数据库出错，请联系管理员', 200],
    ['Turnstile token 为空', 200], ['Turnstile 校验失败，请刷新重试！', 200],
    ['invalid login', 200], ['用户名或密码错误，或用户已被封禁', 503],
    ['用户名或密码错误，或用户已被封禁', 429],
  ] as const)('does not classify configuration, captcha, unknown or transport failure as rejected credentials: %s/%s', async (message, status) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse(message, status))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(NewApiLoginRejectedError)
  })

  it('keeps a 2FA challenge distinct from credential rejection and hides its flow token', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true,
      data: { require_2fa: true, flow_token: 'private-flow-token' } }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((reason: unknown) => reason)
    expect(error).not.toBeInstanceOf(NewApiLoginRejectedError)
    expect(error).toMatchObject({ message: '此账号需要双重验证，请先完成验证' })
    expect(String(error)).not.toContain('private-flow-token')
  })

  it('carries the flow token only in a private field of the 2FA challenge', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true,
      data: { require_2fa: true, flow_token: 'private-flow-token', expires_at: 4_102_444_800 } }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(NewApiTwoFactorRequiredError)
    const challenge = error as NewApiTwoFactorRequiredError
    expect(challenge.flowToken).toBe('private-flow-token')
    expect(JSON.stringify(challenge)).not.toContain('private-flow-token')
    expect(Object.keys(challenge)).not.toContain('flowToken')
    expect(structuredClone(challenge)).not.toHaveProperty('flowToken', 'private-flow-token')
    expect(client.isAuthenticated()).toBe(false)
  })
})

describe('parseTwoFactorChallenge', () => {
  const now = 1_000_000_000_000
  it('caps the flow lifetime at five minutes and honours a sooner expires_at', () => {
    const late = parseTwoFactorChallenge({ require_2fa: true, flow_token: 'flow', expires_at: now / 1000 + 3600 }, now)
    expect(late).toBeInstanceOf(NewApiTwoFactorRequiredError)
    expect((late as NewApiTwoFactorRequiredError).expiresAt).toBe(now + twoFactorFlowTtlMs)
    const soon = parseTwoFactorChallenge({ require_2fa: true, flow_token: 'flow', expires_at: now / 1000 + 60 }, now)
    expect((soon as NewApiTwoFactorRequiredError).expiresAt).toBe(now + 60_000)
  })

  it('accepts the renamed require_verification challenge when it offers 2fa', () => {
    expect(parseTwoFactorChallenge({ require_verification: true, flow_token: 'flow',
      methods: [{ method: 'passkey', available: true }, { method: '2fa', available: true }] }, now)).toBeInstanceOf(NewApiTwoFactorRequiredError)
    expect(parseTwoFactorChallenge({ require_verification: true, flow_token: 'flow' }, now)).toBeInstanceOf(NewApiTwoFactorRequiredError)
  })

  it.each([
    [{ require_verification: true, flow_token: 'flow', methods: [{ method: 'passkey', available: true }] }],
    [{ require_verification: true, flow_token: 'flow', methods: [{ method: '2fa', available: false }] }],
    [{ require_2fa: true }],
    [{ require_2fa: true, flow_token: 'has space' }],
  ])('falls back to the website hint for a challenge the client cannot finish: %j', (data) => {
    const error = parseTwoFactorChallenge(data, now)
    expect(error).not.toBeInstanceOf(NewApiTwoFactorRequiredError)
    expect(error?.message).toBe(twoFactorUnsupportedMessage)
  })

  it('ignores ordinary login data', () => {
    expect(parseTwoFactorChallenge({ access_token: 'token' }, now)).toBeNull()
    expect(parseTwoFactorChallenge(null, now)).toBeNull()
  })
})

describe('completeTwoFactorLogin', () => {
  it('posts the code with the flow token and signs in like a password login', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(loginResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const result = await client.completeTwoFactorLogin({ flowToken: 'private-flow-token', code: ' 123456 ' })
    expect(result.account.userId).toBe(42)
    expect(JSON.stringify(result)).not.toContain('test-access-token-abc')
    expect(client.isAuthenticated()).toBe(true)
    expect(client.getPersistableSession()).toMatchObject({ userId: 42, cookies: ['refresh_token=cookie-value-1'] })
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/user/login/2fa`)
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ code: '123456', flow_token: 'private-flow-token' })
  })

  // Messages copied from rc.24 controller/twofa.go Verify2FALogin and model/twofa.go.
  it.each([
    ['验证码或备用码错误，请重试', 200, twoFactorInvalidCodeMessage],
    ['验证码或备用码不正确', 200, twoFactorInvalidCodeMessage],
    ['账户已被锁定，请在2026-09-25 12:00:00后重试', 200, twoFactorRateLimitedMessage],
    ['', 429, twoFactorRateLimitedMessage],
  ] as const)('explains the failure %s (HTTP %s) in plain words', async (message, status, expected) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse(message, status))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.completeTwoFactorLogin({ flowToken: 'flow', code: '123456' }).catch((reason: unknown) => reason)
    expect(error).toMatchObject({ message: expected })
    expect(error).not.toBeInstanceOf(NewApiTwoFactorExpiredError)
    expect(client.isAuthenticated()).toBe(false)
  })

  it('ends the second step when the server no longer knows the flow', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('会话已过期，请重新登录'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.completeTwoFactorLogin({ flowToken: 'flow', code: '123456' })).rejects.toBeInstanceOf(NewApiTwoFactorExpiredError)
  })

  it('keeps the code and flow token out of an unrecognised server message', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('rejected 654321 for private-flow'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.completeTwoFactorLogin({ flowToken: 'private-flow', code: '654321' }).catch((reason: unknown) => reason)
    expect(String(error)).not.toContain('654321')
    expect(String(error)).not.toContain('private-flow')
  })

  it('refuses an empty code without a network call', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.completeTwoFactorLogin({ flowToken: 'flow', code: '  ' })).rejects.toThrow(twoFactorInvalidCodeMessage)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('login failures', () => {
  it.each([new Error('network disconnected'), new DOMException('request aborted', 'AbortError')])('does not classify a network failure as rejected credentials', async (failure) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockRejectedValue(failure)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(NewApiLoginRejectedError)
  })

  // 校园网、酒店 Wi-Fi 的四种典型失败。以前它们全都掉进渲染层同一句兜底
  // 「登录没有成功，输入已保留，请稍后重试」，用户只会反复重输密码。
  it.each([
    ['域名解析不了', new Error('net::ERR_NAME_NOT_RESOLVED'), 'dns'],
    ['证书被替换', new Error('net::ERR_CERT_AUTHORITY_INVALID'), 'tls'],
    ['连接被切断', new Error('net::ERR_CONNECTION_RESET'), 'refused'],
    // 握手被网络掐断不是证书被换了（#1060）。
    ['握手被掐断', new Error('net::ERR_SSL_PROTOCOL_ERROR'), 'refused'],
    ['系统代理连不上', new Error('net::ERR_PROXY_CONNECTION_FAILED'), 'proxy'],
    // Electron 的 net.fetch 碰到跳转不交回 opaqueredirect，只报这一句（#1064）。
    ['跳转被拦下', new Error('Redirect was cancelled'), 'intercepted'],
  ] as const)('tells the user what a restricted network actually did: %s', async (_label, failure, reason) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockRejectedValue(failure)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(NewApiNetworkError)
    expect(error).toMatchObject({ reason })
    if (reason === 'intercepted') expect((error as Error).message).toBe(networkAuthenticationMessage)
    else expect((error as Error).message).toContain(networkFailureMessages[reason])
    expect(String(error)).not.toContain('private-password')
    expect(client.isAuthenticated()).toBe(false)
  })

  // 代理要账号密码（D32）：Electron 45 走 https 时先交出代理回的 407，读正文才报 ERR_TUNNEL_CONNECTION_FAILED；
  // 认证方式它不认、或者代理连认证方式都没说时，直接报 ERR_PROXY_AUTH_UNSUPPORTED（沙箱里实测的两种形状）。
  function proxyAuthAnswer(): Response {
    const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error('net::ERR_TUNNEL_CONNECTION_FAILED')) } })
    return new Response(body, { status: 407, headers: { 'Proxy-Authenticate': 'Basic realm="corp"' } })
  }

  it.each([
    ['a 407 answer whose body then fails', () => vi.fn<NewApiFetch>().mockImplementation(async () => proxyAuthAnswer())],
    ['a challenge Chromium cannot answer', () => vi.fn<NewApiFetch>().mockRejectedValue(new Error('net::ERR_PROXY_AUTH_UNSUPPORTED'))],
  ])('offers network authentication for %s, still as a proxy failure', async (_label, makeFetch) => {
    const fetchImpl = makeFetch()
    const retryOffProxy = vi.fn(async () => false)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(NewApiNetworkError)
    expect(error).toMatchObject({ reason: 'proxy' })
    expect((error as Error).message).toBe(networkAuthenticationMessage)
    expect((error as Error).message).not.toContain(networkFailureMessages.proxy)
    // 归类没变：照旧问一句要不要改直连再发。
    expect(retryOffProxy).toHaveBeenCalledWith(expect.objectContaining({ reason: 'proxy' }))
  })

  it('keeps the proxy-down wording when the proxy refused the tunnel without asking for a password', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockRejectedValue(new Error('net::ERR_TUNNEL_CONNECTION_FAILED'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'x' }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ reason: 'proxy' })
    expect((error as Error).message).toContain(networkFailureMessages.proxy)
    expect((error as Error).message).not.toContain(proxyAuthRequiredMessage)
  })

  it('keeps proxy authentication guidance unchanged outside login', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockImplementation(async () => proxyAuthAnswer())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getStatus()).rejects.toMatchObject({ reason: 'proxy', message: expect.stringContaining(proxyAuthRequiredMessage) })
  })

  it('names the timeout rather than leaving an aborted login unexplained', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockRejectedValue(new DOMException('aborted', 'AbortError'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'x' }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ reason: 'timeout' })
    expect((error as Error).message).toContain('账号登录请求超时')
  })

  it.each([
    ['a portal redirect', withUrl(jsonResponse({ success: true, data: {} }), 'https://portal.campus.test/login')],
    ['a 302 to the portal', new Response('', { status: 302, headers: { location: 'https://portal.campus.test/login' } })],
    ['the opaque redirect fetch actually hands back', opaqueRedirectResponse()],
    ['a portal page served as HTTP 200', new Response('<html>请先完成上网认证</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
  ])('reports %s as an interception instead of a login failure', async (_label, response) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(response)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(NewApiNetworkError)
    expect(error).toMatchObject({ reason: 'intercepted' })
    expect((error as Error).message).toBe(networkAuthenticationMessage)
    expect(client.isAuthenticated()).toBe(false)
  })

  it.each([
    ['a maintenance page', new Response('<html><title>502 Bad Gateway</title></html>', { status: 502, headers: { 'Content-Type': 'text/html' } })],
    ['an edge origin timeout', new Response('<html>error code: 522</html>', { status: 522, headers: { 'Content-Type': 'text/html' } })],
    ['a managed challenge', new Response('<!DOCTYPE html><title>Just a moment...</title>', { status: 403, headers: { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' } })],
    ['a JSON 503 from the gateway', jsonResponse({ success: false, message: 'service unavailable' }, { status: 503 })],
  ])('reports %s as the service being unavailable, not as a bad password or a portal', async (_label, response) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(response)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(NewApiNetworkError)
    expect(error).toMatchObject({ reason: 'serviceUnavailable' })
    expect((error as Error).message).toContain(networkFailureMessages.serviceUnavailable)
    // 渲染层有几处按「登录」二字兜底，detail 里不许带 label。
    expect((error as Error).message).not.toMatch(/登录/)
  })

  it('keeps new-api\'s own JSON 403 meaning what it says', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: false, message: '用户已被封禁' }, { status: 403, headers: { server: 'cloudflare' } }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'x' }).catch((cause: unknown) => cause)
    expect(error).not.toBeInstanceOf(NewApiNetworkError)
    expect((error as Error).message).toContain('用户已被封禁')
  })

  it('leaves a failure it cannot attribute to the network untouched', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockRejectedValue(new Error('本地安全存储不可用'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'x' }).catch((cause: unknown) => cause)
    expect(error).not.toBeInstanceOf(NewApiNetworkError)
    expect((error as Error).message).toBe('本地安全存储不可用')
  })

  it('rejects a response with no access_token', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      jsonResponse({ success: true, message: '', data: { user: userData() } }),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.login({ username: 'tester', password: 'x' })).rejects.toThrow('缺少访问令牌')
  })

  it('optionally forwards a Turnstile token', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(loginResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await client.login({ username: 'tester', password: 'x', turnstileToken: 'ts-token' })
    const [, init] = fetchImpl.mock.calls[0]
    expect(JSON.parse(String(init?.body))).toMatchObject({ turnstile: 'ts-token' })
  })
})

// 客户说登不上时，日志要记得出这一次走的哪条线路、服务器回了什么、服务端拿什么查（三线路 7b）。
describe('request diagnostics for the log', () => {
  const requestId = '20261013163012345678abcdEFGH'
  // 按线路发请求的那一层（relay-line-fetch.ts）在回应和失败上挂走的哪条线路，这里只模拟它挂的那一下。
  function onLine(line: 'direct' | 'primary', answer: () => Response | Error): ReturnType<typeof vi.fn<NewApiFetch>> {
    return vi.fn<NewApiFetch>(async () => {
      const value = answer()
      noteRequestDiagnostics(value, { line })
      if (value instanceof Error) throw value
      return value
    })
  }

  it('tells which line a rejected login went over, what came back and the request id', async () => {
    const fetchImpl = onLine('direct', () => jsonResponse(
      { success: false, message: 'user.username_or_password_error', data: null },
      { headers: { 'X-Oneapi-Request-Id': requestId } },
    ))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(NewApiLoginRejectedError)
    expect(requestDiagnosticsOf(error)).toEqual({ line: 'direct', status: 200, requestId })
  })

  it('keeps the line on a login that never got an answer', async () => {
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl: onLine('direct', () => new Error('net::ERR_CONNECTION_RESET')) })
    const error = await client.login({ username: 'tester', password: 'private-password' }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(NewApiNetworkError)
    expect(requestDiagnosticsOf(error)).toEqual({ line: 'direct' })

    const timedOut = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl: onLine('primary', () => new DOMException('aborted', 'AbortError')) })
    expect(requestDiagnosticsOf(await timedOut.login({ username: 'tester', password: 'x' }).catch((reason: unknown) => reason)))
      .toEqual({ line: 'primary' })
  })

  it('marks a refused redirect and a portal page with what came back too', async () => {
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl: onLine('direct', () => new Response('<html>portal</html>', { status: 200 })) })
    const error = await client.login({ username: 'tester', password: 'x' }).catch((reason: unknown) => reason)
    expect(error).toMatchObject({ reason: 'intercepted' })
    expect(requestDiagnosticsOf(error)).toEqual({ line: 'direct', status: 200 })
  })

  it('records the line a login and a second step went through when they succeed, without touching the result', async () => {
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl: onLine('primary', () => loginResponse()) })
    const result = await client.login({ username: 'tester', password: 'x' })
    expect(requestDiagnosticsOf(result)).toEqual({ line: 'primary', status: 200 })
    expect(Object.keys(result)).toEqual(['account', 'accessExpiresAt'])

    const second = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl: onLine('direct', () => loginResponse()) })
    expect(requestDiagnosticsOf(await second.completeTwoFactorLogin({ flowToken: 'private-flow-token', code: '123456' })))
      .toEqual({ line: 'direct', status: 200 })
  })

  it('marks an ordinary account request the service turned down', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: false, message: '无权进行此操作', data: null }, { headers: { 'X-Oneapi-Request-Id': requestId } }))
    const error = await client.getProfile().catch((reason: unknown) => reason)
    expect((error as Error).message).toContain('无权进行此操作')
    expect(requestDiagnosticsOf(error)).toEqual({ status: 200, requestId })
  })
})

describe('sendEmailVerification', () => {
  it('sends GET /api/verification with the email as a query parameter, no body or auth headers', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true, message: '', data: null }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await client.sendEmailVerification('New-User@Example.com')

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/verification?email=new-user%40example.com`)
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBeUndefined()
    expect(headers['New-Api-User']).toBeUndefined()
    expect(headers.turnstile).toBeUndefined()
  })

  it('trims and lowercases the email before building the query string', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true, message: '', data: null }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await client.sendEmailVerification('  Mixed-Case@Example.com  ')

    expect(String(fetchImpl.mock.calls[0][0])).toContain('email=mixed-case%40example.com')
  })

  it('percent-encodes characters that are not valid bare in a query string', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true, message: '', data: null }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await client.sendEmailVerification('a+tag@example.com')

    expect(String(fetchImpl.mock.calls[0][0])).toContain('email=a%2Btag%40example.com')
  })

  it('rejects an empty email before making a network call', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendEmailVerification('   ')).rejects.toThrow('请输入邮箱地址')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('resolves without a value on success', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true, message: '', data: null }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendEmailVerification('a@example.com')).resolves.toBeUndefined()
  })

  it('judges success from the response body, not the HTTP status -- 200 + success:false is still a failure', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('SMTP 服务器未配置'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendEmailVerification('a@example.com')).rejects.toThrow('SMTP 服务器未配置')
  })

  it('surfaces the server message on a 429 per-IP rate-limit response', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('发送过于频繁，请稍后再试', 429))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendEmailVerification('a@example.com')).rejects.toThrow('发送过于频繁')
  })

  it('surfaces an "already registered" rejection the same way as any other failure', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('该邮箱已注册'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendEmailVerification('a@example.com')).rejects.toThrow('该邮箱已注册')
  })
})

describe('sendPasswordResetEmail', () => {
  it('sends GET /api/reset_password with the email as a query parameter, no body or auth headers', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true, message: '', data: null }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await client.sendPasswordResetEmail('New-User@Example.com')

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/reset_password?email=new-user%40example.com`)
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBeUndefined()
    expect(headers['New-Api-User']).toBeUndefined()
  })

  it('trims and lowercases the email before building the query string', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true, message: '', data: null }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await client.sendPasswordResetEmail('  Mixed-Case@Example.com  ')

    expect(String(fetchImpl.mock.calls[0][0])).toContain('email=mixed-case%40example.com')
  })

  it('rejects an empty email before making a network call', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendPasswordResetEmail('   ')).rejects.toThrow('请输入邮箱地址')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('resolves without a value on success', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true, message: '', data: null }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendPasswordResetEmail('a@example.com')).resolves.toBeUndefined()
  })

  // Anti-enumeration is enforced server-side (controller/misc.go's
  // SendPasswordResetEmail unconditionally replies {success:true}, whether
  // or not model.GetUniqueUserByEmail finds an account for the address) --
  // there is nothing for the client to branch on, so a resolved call for an
  // address that has no account looks identical to one that does. This test
  // documents that indistinguishability rather than re-testing server logic
  // this file has no access to.
  it('resolves the same way regardless of whether the address has an account, by construction', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true, message: '', data: null }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendPasswordResetEmail('unregistered@example.com')).resolves.toBeUndefined()
  })

  it('judges success from the response body, not the HTTP status -- 200 + success:false is still a failure', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('参数错误'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendPasswordResetEmail('a@example.com')).rejects.toThrow('参数错误')
  })

  it('surfaces the server message on a rate-limit response', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('操作频繁，请稍后再试', 429))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.sendPasswordResetEmail('a@example.com')).rejects.toThrow('操作频繁')
  })
})

describe('register', () => {
  it('posts username, email, password and verification_code from the input', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(registerAckResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await client.register({
      username: 'new-user',
      email: 'new-user@example.com',
      password: 'correct horse battery staple',
      verificationCode: '123456',
    })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/user/register`)
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      username: 'new-user',
      password: 'correct horse battery staple',
      email: 'new-user@example.com',
      verification_code: '123456',
    })
  })

  it('trims the username the same way it trims the email', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(registerAckResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await client.register({
      username: '  padded-name  ',
      email: '  a@example.com  ',
      password: 'correct horse battery staple',
      verificationCode: '000000',
    })

    const body = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body))
    expect(body.username).toBe('padded-name')
    expect(body.email).toBe('a@example.com')
  })

  it('includes aff_code only when the caller supplies one', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(registerAckResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await client.register({
      username: 'user',
      email: 'a@example.com',
      password: 'correct horse battery staple',
      verificationCode: '000000',
    })
    expect(JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body))).not.toHaveProperty('aff_code')

    fetchImpl.mockClear().mockResolvedValue(registerAckResponse())
    await client.register({
      username: 'user',
      email: 'a@example.com',
      password: 'correct horse battery staple',
      verificationCode: '000000',
      affCode: 'promo-1',
    })
    const body = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body))
    expect(body.aff_code).toBe('promo-1')
  })

  it('rejects empty username, email, or password before making a network call', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.register({
      username: '  ',
      email: 'a@example.com',
      password: 'correct horse battery staple',
      verificationCode: '123456',
    })).rejects.toThrow('请输入用户名')
    await expect(client.register({
      username: 'user',
      email: '  ',
      password: 'correct horse battery staple',
      verificationCode: '123456',
    })).rejects.toThrow('请输入邮箱地址')
    await expect(client.register({
      username: 'user',
      email: 'a@example.com',
      password: '',
      verificationCode: '123456',
    })).rejects.toThrow('请输入密码')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('omits the verification field when the service has disabled email verification', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(registerAckResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await client.register({
      username: 'no-email-check',
      email: 'person@163.com',
      password: 'correct horse battery staple',
      verificationCode: '',
    })

    const body = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body))
    expect(body).toEqual({
      username: 'no-email-check',
      password: 'correct horse battery staple',
      email: 'person@163.com',
    })
  })

  it('resolves to undefined on success without assuming an undocumented response shape', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(registerAckResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.register({
      username: 'user',
      email: 'a@example.com',
      password: 'correct horse battery staple',
      verificationCode: '123456',
    })).resolves.toBeUndefined()
  })

  it('surfaces the server-reported failure message on a rejected registration', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('该邮箱已注册'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.register({
      username: 'user',
      email: 'a@example.com',
      password: 'correct horse battery staple',
      verificationCode: '123456',
    })).rejects.toThrow('该邮箱已注册')
  })

  it('redacts an echoed password and verification code from a failure message (I13)', async () => {
    const password = 'hunter2-secret-password'
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      failureResponse(`rejected: password ${password} code 654321 invalid`),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    let message = ''
    try {
      await client.register({ username: 'user', email: 'a@example.com', password, verificationCode: '654321' })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('[REDACTED]')
    expect(message).not.toContain(password)
    expect(message).not.toContain('654321')
  })
})

describe('resetPassword', () => {
  it('posts the trimmed email and token from the input', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      jsonResponse({ success: true, message: '', data: 'freshly-generated-1' }),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    const result = await client.resetPassword({ email: '  New-User@Example.com  ', token: '  abc123token  ' })

    expect(result).toEqual({ newPassword: 'freshly-generated-1' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/user/reset`)
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ email: 'new-user@example.com', token: 'abc123token' })
  })

  it('rejects an empty email or token before making a network call', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.resetPassword({ email: '   ', token: 'abc123' })).rejects.toThrow('请输入邮箱地址')
    await expect(client.resetPassword({ email: 'a@example.com', token: '   ' })).rejects.toThrow('请输入重置码')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('surfaces the server-reported failure message for an invalid or expired reset link', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(failureResponse('重置链接非法或已过期'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.resetPassword({ email: 'a@example.com', token: 'stale-token' })).rejects.toThrow('重置链接非法或已过期')
  })

  it('rejects a success envelope whose data is not a usable password string', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(jsonResponse({ success: true, message: '', data: null }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.resetPassword({ email: 'a@example.com', token: 'abc123' })).rejects.toThrow('未返回新密码')
  })

  it('redacts an echoed token from a failure message (I13) -- it is as sensitive as a password', async () => {
    const token = 'super-secret-reset-token-value'
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      failureResponse(`rejected: token ${token} invalid`),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    let message = ''
    try {
      await client.resetPassword({ email: 'a@example.com', token })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('[REDACTED]')
    expect(message).not.toContain(token)
  })
})

describe('logout / session guards', () => {
  it('requires login before balance or CLI-key operations', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getBalance()).rejects.toThrow('请先登录星芒账号')
    await expect(client.provisionCliKey()).rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('clears the session in memory and reports unauthenticated afterwards', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    expect(client.isAuthenticated()).toBe(true)

    client.logout()

    expect(client.isAuthenticated()).toBe(false)
    expect(client.getSessionState()).toEqual({ authenticated: false, account: null })
    await expect(client.getBalance()).rejects.toThrow('请先登录星芒账号')
  })
})

describe('endServerSession (explicit sign-out only)', () => {
  function neverSettlingFetch(): ReturnType<typeof vi.fn<NewApiFetch>> {
    return vi.fn<NewApiFetch>().mockImplementation((_url, init) => (
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    ))
  }

  it('sends exactly one POST to the rc.24 logout route with the bearer token, user id and refresh cookie', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValue(jsonResponse({ success: true, message: '', data: { revoked_sid: 'sid-1', cookie_cleared: true } }))

    await expect(client.endServerSession()).resolves.toBeUndefined()

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/user/auth/logout`)
    expect(init?.method).toBe('POST')
    expect(init?.body).toBeUndefined()
    expect(init?.redirect).toBe('manual')
    expect(init?.credentials).toBe('omit')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer test-access-token-abc',
      'New-Api-User': '42',
      Cookie: 'refresh_token=cookie-value-1',
    })
  })

  it('leaves the local session alone; only logout() clears it, and logout() itself never calls the server', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValue(jsonResponse({ success: true, message: '' }))
    client.logout()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(client.isAuthenticated()).toBe(false)

    const again = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValue(jsonResponse({ success: true, message: '' }))
    await again.endServerSession()
    expect(again.isAuthenticated()).toBe(true)
  })

  it('captures credentials synchronously so the caller can clear the local session right after starting it', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValue(jsonResponse({ success: true, message: '' }))
    const pending = client.endServerSession()
    client.logout()
    await pending
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer test-access-token-abc' })
    expect(client.isAuthenticated()).toBe(false)
  })

  it('makes no request when nobody is signed in', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.endServerSession()).resolves.toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
    ['a server error', () => Promise.resolve(jsonResponse({ success: false, code: 'AUTH_INTERNAL_ERROR', message: 'Internal Server Error' }, { status: 500 }))],
    ['an expired session', () => Promise.resolve(refreshRejectedResponse())],
    ['a redirect', () => Promise.resolve(new Response(null, { status: 302, headers: { Location: 'https://attacker.example/' } }))],
    ['a non-JSON page', () => Promise.resolve(new Response('<html>portal</html>', { status: 200 }))],
  ])('resolves quietly and keeps the session after %s', async (_label, respond) => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockImplementation(respond)
    await expect(client.endServerSession()).resolves.toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(client.isAuthenticated()).toBe(true)
  })

  it('gives up after a few seconds instead of the ordinary 10-second request budget', async () => {
    vi.useFakeTimers()
    try {
      const login = vi.fn<NewApiFetch>().mockResolvedValue(loginResponse())
      const fetchImpl = neverSettlingFetch()
      const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl: (url, init) => (
        String(url).endsWith('/api/user/login') ? login(url, init) : fetchImpl(url, init)
      ) })
      await client.login({ username: 'tester', password: 'correct horse battery staple' })
      let settled = false
      const pending = client.endServerSession().then(() => { settled = true })
      await vi.advanceTimersByTimeAsync(2_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(settled).toBe(true)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('honours a client timeout that is already shorter than the logout cap', async () => {
    const login = vi.fn<NewApiFetch>().mockResolvedValue(loginResponse())
    const fetchImpl = neverSettlingFetch()
    const client = createNewApiClient({ baseUrl: testBaseUrl, timeoutMs: 5, fetchImpl: (url, init) => (
      String(url).endsWith('/api/user/login') ? login(url, init) : fetchImpl(url, init)
    ) })
    await client.login({ username: 'tester', password: 'correct horse battery staple' })
    await expect(client.endServerSession()).resolves.toBeUndefined()
  })
})

describe('endPersistedServerSession (a stored credential a fresh login replaced)', () => {
  it('posts the stored refresh cookie alone to the logout route and leaves the running session untouched', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValue(jsonResponse({ success: true, message: '' }))
    await expect(client.endPersistedServerSession({ userId: 42, cookies: ['refresh_token=old-cookie'] })).resolves.toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/user/auth/logout`)
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('manual')
    expect(init?.headers).toMatchObject({ 'New-Api-User': '42', Cookie: 'refresh_token=old-cookie' })
    expect(init?.headers).not.toHaveProperty('Authorization')
    expect(client.isAuthenticated()).toBe(true)
  })

  it.each([
    ['no cookies', { userId: 42, cookies: [] }],
    ['a bad user id', { userId: 0, cookies: ['refresh_token=x'] }],
    ['a header-splitting cookie', { userId: 42, cookies: ['refresh_token=x\r\nHost: evil'] }],
  ])('sends nothing for %s', async (_label, persisted) => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.endPersistedServerSession(persisted)).resolves.toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('resolves quietly when the server cannot be reached', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockRejectedValue(new TypeError('fetch failed'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.endPersistedServerSession({ userId: 42, cookies: ['refresh_token=old'] })).resolves.toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe('login limits (rc.24 session caps and rate limiting)', () => {
  it('explains the 50-device cap instead of asking the user to retry', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      jsonResponse({ success: false, code: 'AUTH_SESSION_LIMIT', message: 'Conflict' }, { status: 409 }),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.login({ username: 'tester', password: 'correct horse battery staple' }).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(NewApiLoginRejectedError)
    expect((error as Error).message).toBe(loginSessionLimitMessage)
    expect(loginSessionLimitMessage).toContain('「账号安全」中将不再使用的设备下线')
    expect(loginSessionLimitMessage).not.toMatch(/https?:|solov|\.cc|稍后重试/)
    expect(client.isAuthenticated()).toBe(false)
  })

  it('tells the daily issuance cap apart from ordinary rate limiting', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
      .mockResolvedValueOnce(jsonResponse({ success: false, code: 'AUTH_SESSION_ISSUANCE_LIMIT', message: 'Too Many Requests' }, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.login({ username: 'tester', password: 'pw-1' })).rejects.toThrow(loginIssuanceLimitMessage)
    await expect(client.login({ username: 'tester', password: 'pw-1' })).rejects.toThrow(loginRateLimitedMessage)
  })

  // electron 不 import src 的运行时代码，渲染层那张表是有意复制的一份；这里钉住两边不走样。
  it('is recognised by the renderer-v2 error table word for word', () => {
    expect(matchAccountErrorMessage(`Error invoking remote method 'account:login': Error: ${loginSessionLimitMessage}`)).toBe(loginSessionLimitMessage)
    expect(matchAccountErrorMessage(loginIssuanceLimitMessage)).toBe(loginIssuanceLimitMessage)
    expect(matchAccountErrorMessage(loginRateLimitedMessage)).toBe(loginRateLimitedMessage)
  })

  it('leaves other 409 answers to the ordinary envelope handling', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      jsonResponse({ success: false, code: 'AUTH_SESSION_MISMATCH', message: 'Conflict' }, { status: 409 }),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.login({ username: 'tester', password: 'pw-1' })).rejects.toThrow('Conflict')
  })
})

describe('getBalance', () => {
  it('converts quota using the live quota_per_unit from /api/status, not a remembered value', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)

    fetchImpl
      .mockResolvedValueOnce(statusResponse({ quota_per_unit: 250_000 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userData({ quota: 1_000_000, used_quota: 500_000 }) }))

    const balance = await client.getBalance()

    expect(balance).toEqual({
      quota: 1_000_000,
      usedQuota: 500_000,
      quotaPerUnit: 250_000,
      quotaDisplayType: 'USD',
      usdExchangeRate: 7.3,
      displayAmount: 4,
    })
  })

  it('sends both Authorization and New-Api-User together on the authenticated call', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userData() }))

    await client.getBalance()

    const selfCall = fetchImpl.mock.calls.find(([url]) => String(url).includes('/api/user/self'))
    expect(selfCall).toBeDefined()
    const headers = selfCall?.[1]?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer test-access-token-abc')
    expect(headers['New-Api-User']).toBe('42')
  })

  it('clears the session and throws a typed error on a 401 response', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(failureResponse('AuthVersion 已变化', 401))
      .mockResolvedValueOnce(refreshRejectedResponse())

    await expect(client.getBalance()).rejects.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(false)
    await expect(client.getBalance()).rejects.toThrow('请先登录星芒账号')
  })

  it('fails clearly when the account has no numeric quota', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { id: 42, username: 'tester' } }))

    await expect(client.getBalance()).rejects.toThrow('服务未返回余额')
  })
})

describe('billing, subscription, and login-session parsers', () => {
  it('normalizes top-up configuration from both JSON strings and native values', () => {
    const parsed = parseTopupInfo({
      enable_online_topup: true,
      enable_stripe_topup: true,
      enable_creem_topup: true,
      enable_waffo_pancake_topup: true,
      enable_redemption: true,
      payment_compliance_confirmed: true,
      payment_compliance_terms_version: '2026-08',
      pay_methods: JSON.stringify([
        {
          name: '支付宝',
          type: 'alipay',
          color: '#1677ff',
          icon: 'https://cdn.example.com/alipay.png',
          min_topup: '10',
        },
        { name: 'Stripe', type: 'stripe', icon: 'http://unsafe.example/icon.png' },
        { name: 'Creem', type: 'creem' },
        { name: 'Waffo', type: 'waffo' },
        { name: 'Pancake', type: 'waffo_pancake' },
      ]),
      min_topup: '5',
      amount_options: [10, '20', 0, -1, 'bad'],
      discount: JSON.stringify({ 10: 0.9, 20: '0.8', bad: 1, 30: 20 }),
      topup_link: 'https://billing.example.com/topup',
      access_token: 'must-not-cross-parser',
    })

    expect(parsed).toEqual({
      onlineTopupEnabled: true,
      stripeTopupEnabled: true,
      creemTopupEnabled: true,
      waffoPancakeTopupEnabled: true,
      redemptionEnabled: true,
      paymentComplianceConfirmed: true,
      paymentComplianceTermsVersion: '2026-08',
      paymentMethods: [
        {
          name: '支付宝',
          type: 'alipay',
          provider: 'epay',
          color: '#1677ff',
          icon: 'https://cdn.example.com/alipay.png',
          minTopup: 10,
        },
        {
          name: 'Stripe', type: 'stripe', provider: 'stripe', color: null, icon: null, minTopup: 0,
        },
        {
          name: 'Creem', type: 'creem', provider: 'creem', color: null, icon: null, minTopup: 0,
        },
        {
          name: 'Waffo', type: 'waffo', provider: 'waffo', color: null, icon: null, minTopup: 0,
        },
        {
          name: 'Pancake', type: 'waffo_pancake', provider: 'waffo-pancake', color: null, icon: null, minTopup: 0,
        },
      ],
      minTopup: 5,
      amountOptions: [10, 20],
      discounts: { 10: 0.9, 20: 0.8 },
      topupLink: 'https://billing.example.com/topup',
    })
    expect(JSON.stringify(parsed)).not.toMatch(/access_token|refresh_token|must-not-cross-parser/i)
  })

  it('parses legacy amount quotes without inventing a currency', () => {
    expect(parseTopupAmountQuote('9.50', 10)).toEqual({ amount: 10, payableAmount: 9.5 })
    expect(() => parseTopupAmountQuote('not-a-number', 10)).toThrow('充值金额试算响应格式异常')
  })

  it('drops fractional top-up presets because the New API request accepts int64 amounts', () => {
    const parsed = parseTopupInfo({
      enable_online_topup: true,
      min_topup: '5.5',
      amount_options: [5.5, '10', 20.25],
      pay_methods: [{ name: '支付宝', type: 'alipay', min_topup: '3.5' }],
    })

    expect(parsed.minTopup).toBe(0)
    expect(parsed.amountOptions).toEqual([10])
    expect(parsed.paymentMethods[0]?.minTopup).toBe(0)
  })

  it('converts a safe HTTPS payment form into an explicit POST contract', () => {
    expect(parsePaymentForm({
      url: 'https://pay.example.com/submit',
      data: { pid: 42, out_trade_no: 'trade-123', sign: 'signed' },
    })).toEqual({
      action: 'https://pay.example.com/submit',
      allowedOrigin: 'https://pay.example.com',
      method: 'POST',
      fields: [
        { name: 'pid', value: '42' },
        { name: 'out_trade_no', value: 'trade-123' },
        { name: 'sign', value: 'signed' },
      ],
      tradeNo: 'trade-123',
    })
  })

  it('rejects unsafe payment actions and hostile form fields', () => {
    for (const url of [
      'http://pay.example.com/submit',
      'https://user:pass@pay.example.com/submit',
      'https://pay.example.com/submit#fragment',
    ]) {
      expect(() => parsePaymentForm({ url, data: { sign: 'x' } })).toThrow('支付地址格式异常')
    }
    expect(() => parsePaymentForm({
      url: 'https://pay.example.com/submit',
      data: { 'bad field': 'x' },
    })).toThrow('支付表单字段名称异常')
    expect(() => parsePaymentForm({
      url: 'https://pay.example.com/submit',
      data: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`field_${index}`, 'x'])),
    })).toThrow('支付表单字段数量异常')
    expect(() => parsePaymentForm({
      url: 'https://pay.example.com/submit',
      data: { value: 'x'.repeat(4_097) },
    })).toThrow('支付表单字段内容异常')
  })

  it('distinguishes missing subscription quota from an explicit zero', async () => {
    const plan = { title: '月卡', price_amount: 10, duration_unit: 'month' }
    expect(parseSubscriptionPlans([
      { plan: { ...plan, id: 1 } },
      { plan: { ...plan, id: 2, total_amount: 0 } },
    ]).map((item) => item.totalAmount)).toEqual([null, 0])
    const payload = { subscriptions: [
      { subscription: { id: 1, plan_id: 1, status: 'active', start_time: 1_700_000_000, end_time: 1_800_000_000 } },
      { subscription: { id: 2, plan_id: 2, status: 'active', amount_total: 0, amount_used: 0, start_time: 1_700_000_000, end_time: 1_800_000_000 } },
    ] }
    const rawSelf = await withRawNewApiSubscriptionQuotas(async () => parseSubscriptionSelf(payload))
    expect(rawSelf.activeSubscriptions).toMatchObject([
      { amountTotal: null, amountUsed: null },
      { amountTotal: 0, amountUsed: 0 },
    ])
    const uiSelf = toUiSubscriptionSelf('xm', rawSelf, [], 1_750_000_000 * 1_000)
    expect(uiSelf.activeSubscriptions).toMatchObject([
      { remainingQuotaStatus: 'unknown', remainingAmount: null },
      { remainingQuotaStatus: 'unlimited', remainingAmount: null },
    ])
    const defaultSelf = parseSubscriptionSelf(payload)
    expect(defaultSelf.billingDataIncomplete).toBe(true)
    expect(defaultSelf.activeSubscriptions).toMatchObject([
      { amountTotal: 0, amountUsed: 0 },
      { amountTotal: 0, amountUsed: 0 },
    ])
  })

  it('skips plans with missing, non-numeric, or negative prices while keeping explicit zero-price plans', () => {
    const base = { title: '套餐', duration_unit: 'month', duration_value: 1, quota_reset_period: 'never' }
    const plans = parseSubscriptionPlans([
      { plan: { ...base, id: 1, title: '缺价格' } },
      { plan: { ...base, id: 2, title: '空价格', price_amount: null } },
      { plan: { ...base, id: 3, title: '字符串价格', price_amount: '10' } },
      { plan: { ...base, id: 4, title: '字符串零', price_amount: '0' } },
      { plan: { ...base, id: 5, title: '免费文案', price_amount: 'free' } },
      { plan: { ...base, id: 6, title: '布尔价格', price_amount: true } },
      { plan: { ...base, id: 7, title: 'NaN价格', price_amount: Number.NaN } },
      { plan: { ...base, id: 8, title: '无穷价格', price_amount: Number.POSITIVE_INFINITY } },
      { plan: { ...base, id: 9, title: '负价格', price_amount: -1 } },
      { plan: { ...base, id: Number.MAX_SAFE_INTEGER + 1, title: '越界ID', price_amount: 5 } },
      { plan: { ...base, id: 10, title: '零元套餐', price_amount: 0 } },
      { plan: { ...base, id: 11, title: '负零套餐', price_amount: -0 } },
      { plan: { ...base, id: 12, title: '正常套餐', price_amount: 19.9 } },
    ])
    expect(plans.map((item) => ({ id: item.id, title: item.title, priceAmount: item.priceAmount }))).toEqual([
      { id: 10, title: '零元套餐', priceAmount: 0 },
      { id: 11, title: '负零套餐', priceAmount: 0 },
      { id: 12, title: '正常套餐', priceAmount: 19.9 },
    ])
    expect(Object.is(plans[1]!.priceAmount, -0)).toBe(false)
  })

  it('whitelists order, subscription, and session fields', () => {
    const orders = parseTopupOrdersPage({
      page: '2',
      page_size: '20',
      total: '1',
      items: [{
        id: 7,
        amount: '100',
        money: '88.5',
        trade_no: 'trade-7',
        payment_method: 'alipay',
        payment_provider: 'epay',
        create_time: 1_700_000_000,
        complete_time: 1_700_000_100,
        status: 'success',
        raw_gateway_response: 'secret',
      }],
    })
    const plans = parseSubscriptionPlans([{ plan: {
      id: 3,
      title: '月度套餐',
      subtitle: '每月重置',
      price_amount: 19.9,
      currency: 'CNY',
      duration_unit: 'month',
      duration_value: 1,
      custom_seconds: 0,
      allow_balance_pay: true,
      allow_wallet_overflow: false,
      max_purchase_per_user: 2,
      total_amount: 1_000_000,
      upgrade_group: 'vip',
      downgrade_group: 'default',
      quota_reset_period: 'monthly',
      quota_reset_custom_seconds: 0,
      stripe_price_id: 'price_monthly',
      creem_product_id: 'prod_monthly',
      waffo_pancake_product_id: 'pancake_monthly',
      internal_note: 'secret',
    } }])
    const subscriptions = parseSubscriptionSelf({
      billing_preference: 'subscription',
      subscriptions: [{ subscription: {
        id: 11,
        plan_id: 3,
        status: 'active',
        source: 'balance',
        amount_total: 1_000_000,
        amount_used: 250_000,
        start_time: 1_700_000_000,
        end_time: 1_702_592_000,
        next_reset_time: 1_701_000_000,
      } }],
      all_subscriptions: [],
    })
    const sessions = parseLoginSessions([{
      sid: '123e4567-e89b-42d3-a456-426614174000',
      current: true,
      login_method: 'password',
      ip: '127.0.0.1',
      user_agent: 'Desktop',
      created_at: 1_700_000_000,
      last_active_at: 1_700_000_100,
      expires_at: 1_800_000_000,
      refresh_token: 'must-not-cross-parser',
    }])

    expect(orders).toMatchObject({ page: 2, pageSize: 20, total: 1, orders: [{ id: 7, status: 'success' }] })
    expect(plans).toMatchObject([{
      id: 3,
      currency: 'CNY',
      quotaResetPeriod: 'monthly',
      stripePriceId: 'price_monthly',
      creemProductId: 'prod_monthly',
      waffoPancakeProductId: 'pancake_monthly',
    }])
    expect(subscriptions).toMatchObject({ activeSubscriptions: [{ id: 11, planId: 3 }] })
    expect(sessions).toMatchObject([{ sid: '123e4567-e89b-42d3-a456-426614174000', current: true }])
    expect(JSON.stringify({ orders, plans, subscriptions, sessions }))
      .not.toMatch(/raw_gateway_response|internal_note|refresh_token|must-not-cross-parser/i)
  })

  describe('subscription billing data', () => {
    const subscription = {
      id: 1, plan_id: 3, status: 'active', amount_total: 100, amount_used: 25,
      start_time: 1_700_000_000, end_time: 1_702_592_000,
    }
    const self = { billing_preference: 'subscription_first', subscriptions: [{ subscription }] }

    it('keeps explicit zero quotas and ignores incomplete historical subscriptions', () => {
      const result = parseSubscriptionSelf({
        ...self,
        subscriptions: [{ subscription: { ...subscription, amount_total: '0', amount_used: 0 } }],
        all_subscriptions: [{ subscription: { id: 2, plan_id: 3 } }],
      })
      expect(result).not.toHaveProperty('billingDataIncomplete')
      expect(result.activeSubscriptions).toMatchObject([{ amountTotal: 0, amountUsed: 0 }])
      expect(result.allSubscriptions).toMatchObject([{ id: 2, amountTotal: 0, amountUsed: 0 }])
    })

    it('flags missing quotas before applying the display defaults even alongside a complete plan', () => {
      for (const value of [undefined, null, '', 'invalid', -1]) {
        for (const field of ['amount_total', 'amount_used']) {
          const result = parseSubscriptionSelf({
            ...self, subscriptions: [{ subscription }, { subscription: { ...subscription, id: 2, [field]: value } }],
          })
          expect(result.billingDataIncomplete).toBe(true)
          expect(result.activeSubscriptions[1][field === 'amount_total' ? 'amountTotal' : 'amountUsed']).toBe(value === -1 ? -1 : 0)
        }
      }
    })

    it('distinguishes an empty active list from missing, filtered or truncated entries', () => {
      expect(parseSubscriptionSelf({ ...self, subscriptions: [] })).toStrictEqual({
        billingPreference: 'subscription_first', activeSubscriptions: [], allSubscriptions: [],
      })
      for (const subscriptions of [undefined, null, {}, [null], [{ subscription }, { subscription: { ...subscription, id: 0 } }]]) {
        expect(parseSubscriptionSelf({ ...self, subscriptions }).billingDataIncomplete).toBe(true)
      }
      const entries = Array.from({ length: 201 }, (_, index) => ({ subscription: { ...subscription, id: index + 1 } }))
      expect(parseSubscriptionSelf({ ...self, subscriptions: entries.slice(0, 200) })).not.toHaveProperty('billingDataIncomplete')
      const truncated = parseSubscriptionSelf({ ...self, subscriptions: entries })
      expect(truncated.activeSubscriptions).toHaveLength(200)
      expect(truncated.billingDataIncomplete).toBe(true)
    })

    it('flags missing status or dates needed to determine whether a subscription is active', () => {
      for (const field of ['status', 'start_time', 'end_time']) {
        const result = parseSubscriptionSelf({ ...self, subscriptions: [{ subscription: { ...subscription, [field]: null } }] })
        expect(result.billingDataIncomplete).toBe(true)
      }
    })

    it('marks missing or unknown billing preferences while preserving the fallback', () => {
      for (const billing_preference of [undefined, null, 'unknown']) {
        expect(parseSubscriptionSelf({ ...self, billing_preference })).toMatchObject({
          billingPreference: 'subscription_first', billingDataIncomplete: true,
        })
      }
    })
  })

  it('normalizes billing preferences and strips payment tokens from subscription checkouts', () => {
    expect(parseSubscriptionSelf({ billing_preference: 'not-supported' })).toEqual({
      billingPreference: 'subscription_first',
      billingDataIncomplete: true,
      activeSubscriptions: [],
      allSubscriptions: [],
    })
    expect(parseSubscriptionCheckout('stripe', {
      data: { pay_link: 'https://checkout.stripe.com/c/pay/cs_test_1' },
      url: null,
    })).toEqual({
      kind: 'url',
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
      tradeNo: null,
      expiresAt: null,
    })
    const pancake = parseSubscriptionCheckout('waffo-pancake', {
      data: {
        checkout_url: 'https://checkout.waffo.example/session#token=secret-fragment',
        order_id: 'WAFFO_PANCAKE_SUB-1',
        expires_at: '2026-08-15T12:30:00Z',
        token: 'must-not-cross-ipc',
        token_expires_at: '2026-08-15T12:20:00Z',
      },
      url: null,
    })
    expect(pancake).toEqual({
      kind: 'url',
      url: 'https://checkout.waffo.example/session#token=secret-fragment',
      tradeNo: 'WAFFO_PANCAKE_SUB-1',
      expiresAt: '2026-08-15T12:30:00.000Z',
    })
    expect(JSON.stringify(pancake)).not.toMatch(/must-not-cross-ipc|token_expires_at/)
    expect(() => parseSubscriptionCheckout('creem', {
      data: { checkout_url: 'http://unsafe.example/checkout' },
      url: null,
    })).toThrow('订阅支付地址格式异常')
  })
})

describe('billing and subscription requests', () => {
  it('uses both authentication headers and returns a normalized top-up configuration', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: {
        enable_online_topup: true,
        pay_methods: [{ name: '支付宝', type: 'alipay' }],
        amount_options: '[10,20]',
        discount: '{}',
        access_token: 'upstream-secret',
      },
    }))

    const result = await client.getTopupInfo()

    expect(result.paymentMethods[0]).toMatchObject({ name: '支付宝', provider: 'epay' })
    expect(JSON.stringify(result)).not.toMatch(/access_token|upstream-secret/i)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/user/topup/info`)
    expect(init?.method).toBe('GET')
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer test-access-token-abc')
    expect(headers['New-Api-User']).toBe('42')
  })

  it('supports the legacy quote envelope and surfaces a sanitized legacy error', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({ message: 'success', data: '8.80', url: '' }))

    await expect(client.quoteTopupAmount({ amount: 10 }))
      .resolves.toEqual({ amount: 10, payableAmount: 8.8 })
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ amount: 10 })

    fetchImpl.mockResolvedValueOnce(jsonResponse({
      message: 'error',
      data: 'Bearer test-access-token-abc rejected',
      url: '',
    }))
    await expect(client.quoteTopupAmount({ amount: 10 })).rejects.toThrow('[REDACTED]')
  })

  it('rechecks permission to place the order before every top-up request leaves the client', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    let changed = false
    const client = await authenticatedClient(fetchImpl, { retryOffProxy: async () => { changed = true; return true } })
    fetchImpl.mockRejectedValueOnce(new Error('net::ERR_PROXY_CONNECTION_FAILED')).mockResolvedValueOnce(jsonResponse({
      message: 'success', data: { out_trade_no: 'new', type: 'alipay' }, url: 'https://pay.example.com/submit',
    }))
    const input = { amount: 20, paymentMethod: 'alipay' }
    const stop = new Error('previous order changed')
    const beforeOrder = vi.fn(() => { if (changed) throw stop })
    await expect(client.createTopupPayment(input, beforeOrder)).rejects.toBe(stop)
    expect(beforeOrder).toHaveBeenCalledTimes(2)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ amount: 20, payment_method: 'alipay' })
    await expect(client.createTopupPayment(input, beforeOrder)).rejects.toBe(stop)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each(['online', 'balance'] as const)('rechecks the %s subscription before the first write and after a session refresh', async method => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    let changed = false
    fetchImpl.mockResolvedValueOnce(failureResponse('AuthVersion 已变化', 401)).mockImplementationOnce(async () => {
      changed = true
      return jsonResponse({ success: true, message: '', data: { access_token: 'rotated-token', access_expires_at: null } })
    }).mockResolvedValueOnce(jsonResponse({
      success: true, message: 'success', data: { out_trade_no: 'stale', sign: 'signed' }, url: 'https://pay.example.com/submit',
    }))
    const stop = new Error('previous order changed')
    const beforeOrder = vi.fn(() => { if (changed) throw stop })
    const purchase = () => method === 'online'
      ? client.createSubscriptionPayment({ planId: 3, provider: 'epay', paymentMethod: 'alipay' }, beforeOrder)
      : client.purchaseSubscriptionWithBalance(3, beforeOrder)
    await expect(purchase()).rejects.toBe(stop)
    expect(beforeOrder).toHaveBeenCalledTimes(2)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual(method === 'online'
      ? { plan_id: 3, payment_method: 'alipay' } : { plan_id: 3 })
    expect(String(fetchImpl.mock.calls[1][0])).toBe(`${testBaseUrl}/api/user/auth/refresh`)
    await expect(purchase()).rejects.toBe(stop)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each(['online', 'balance'] as const)('never replays a stale %s subscription after changing the proxy route', async method => {
    const fetchImpl = vi.fn<NewApiFetch>()
    let changed = false
    const client = await authenticatedClient(fetchImpl, { retryOffProxy: async () => { changed = true; return true } })
    fetchImpl.mockRejectedValueOnce(new Error('net::ERR_PROXY_CONNECTION_FAILED')).mockResolvedValueOnce(jsonResponse({
      success: true, message: 'success', data: { pay_link: 'https://checkout.stripe.com/stale' },
    }))
    const stop = new Error('previous order changed')
    const beforeOrder = vi.fn(() => { if (changed) throw stop })
    const purchase = method === 'online'
      ? client.createSubscriptionPayment({ planId: 3, provider: 'stripe' }, beforeOrder)
      : client.purchaseSubscriptionWithBalance(3, beforeOrder)
    await expect(purchase).rejects.toBe(stop)
    expect(beforeOrder).toHaveBeenCalledTimes(2)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('creates a bounded payment form without exposing the upstream response envelope', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      message: 'success',
      data: { out_trade_no: 'trade-9', type: 'alipay', sign: 'gateway-signature' },
      url: 'https://pay.example.com/submit',
      access_token: 'must-not-cross-ipc',
    }))

    const result = await client.createTopupPayment({ amount: 20, paymentMethod: ' alipay ' })

    expect(result).toMatchObject({
      action: 'https://pay.example.com/submit',
      allowedOrigin: 'https://pay.example.com',
      method: 'POST',
      tradeNo: 'trade-9',
    })
    expect(JSON.stringify(result)).not.toMatch(/access_token|must-not-cross-ipc/i)
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      amount: 20,
      payment_method: 'alipay',
    })
  })

  describe('Stripe top-ups', () => {
    const session = 'cs_test_a1B2'
    const derived = 'stripe_9cd6193cc517aef39d060e74b2b34b88'
    const refNo = (id: number) => `ref_${String(id).padStart(40, '0')}`
    const wireOrder = (id: number, over: Record<string, unknown> = {}) => ({
      id, user_id: 42, amount: 20, money: 20, trade_no: refNo(id), payment_method: 'stripe', payment_provider: 'stripe',
      create_time: 1_700_000_000, complete_time: 0, status: 'pending', ...over,
    })
    const ordersPage = (items: unknown[], total: unknown = items.length, page: Record<string, unknown> = {}) => jsonResponse({
      success: true, message: '', data: { page: 1, page_size: 100, total, items, ...page },
    })
    const linkResponse = () => jsonResponse({
      message: 'success', data: { pay_link: `https://checkout.stripe.com/c/pay/${session}#fid` },
    })
    const input = { amount: 20, paymentMethod: 'stripe' }
    // 只查 Stripe 那一个地址，旧代码走易支付下单也能蒙混过去。
    const orderPosts = (fetchImpl: ReturnType<typeof vi.fn<NewApiFetch>>) => fetchImpl.mock.calls
      .filter(([, init]) => init?.method === 'POST').map(([url]) => String(url).slice(testBaseUrl.length))
    async function pay(before: Response, after: Response) {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockResolvedValueOnce(before).mockResolvedValueOnce(linkResponse()).mockResolvedValueOnce(after)
      return { result: await client.createTopupPayment(input), fetchImpl }
    }

    it('matches the link with the single order that appeared', async () => {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockResolvedValueOnce(ordersPage([wireOrder(7)])).mockResolvedValueOnce(linkResponse())
        .mockResolvedValueOnce(ordersPage([wireOrder(9), wireOrder(8, { payment_method: 'alipay', payment_provider: 'epay' }), wireOrder(7)]))
      const beforeOrder = vi.fn()
      expect(await client.createTopupPayment(input, beforeOrder)).toMatchObject({
        kind: 'url', url: `https://checkout.stripe.com/c/pay/${session}#fid`, tradeNo: refNo(9),
      })
      expect(beforeOrder).toHaveBeenCalledTimes(1)
      expect(fetchImpl.mock.calls.map(([url]) => String(url).slice(testBaseUrl.length))).toEqual([
        '/api/user/topup/self?p=1&page_size=100', '/api/user/stripe/pay', '/api/user/topup/self?p=1&page_size=100',
      ])
      expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({ amount: 20, payment_method: 'stripe' })
    })

    it('orders through the ordinary channel for a code that only looks like Stripe', async () => {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockResolvedValueOnce(jsonResponse({
        message: 'success', data: { out_trade_no: 'trade-9' }, url: 'https://pay.example.com/submit',
      }))
      expect(await client.createTopupPayment({ amount: 20, paymentMethod: 'Stripe' })).toMatchObject({ tradeNo: 'trade-9' })
      expect(orderPosts(fetchImpl)).toEqual(['/api/user/pay'])
    })

    it('checks a derived order number against the session in the link', async () => {
      expect((await pay(ordersPage([]), ordersPage([wireOrder(8, { trade_no: derived })]))).result.tradeNo).toBe(derived)
      expect((await pay(ordersPage([]), ordersPage([wireOrder(8, { trade_no: `stripe_${'0'.repeat(32)}` })]))).result.tradeNo).toBeNull()
    })

    it('excludes a clearly different channel even beyond the order list display limit', async () => {
      const other = wireOrder(9, { payment_method: ' '.repeat(70) + 'alipay', payment_provider: ' '.repeat(70) + 'epay' })
      const { result } = await pay(ordersPage([wireOrder(7)]), ordersPage([other, wireOrder(8), wireOrder(7)]))
      expect(result.tradeNo).toBe(refNo(8))
      expect(parseTopupOrdersPage({ items: [other] }).orders[0]).toMatchObject({
        paymentMethod: ' '.repeat(64), paymentProvider: ' '.repeat(64),
      })
    })

    it('never picks a concurrent order when invisible characters split a channel, with random inputs', async () => {
      await fc.assert(fc.asyncProperty(
        fc.constantFrom('\u0000', '\u200b', '\u200d', '\u202e', '\u2060', '\ufe0f'),
        fc.integer({ min: 0, max: 6 }), fc.boolean(),
        async (hidden, index, reverse) => {
          const name = 'stripe'.slice(0, index) + hidden + 'stripe'.slice(index)
          const added = [wireOrder(9), wireOrder(8, { payment_method: name, payment_provider: 'unknown' })]
          const { result } = await pay(ordersPage([]), ordersPage(reverse ? added.reverse() : added))
          expect(result.tradeNo).toBeNull()
        },
      ))
    })

    it('compares only the newest page when the account has more orders', async () => {
      const older = Array.from({ length: 100 }, (_, index) => wireOrder(200 - index, { status: 'success' }))
      const { result } = await pay(ordersPage(older, 150), ordersPage([wireOrder(201), ...older.slice(0, 99)], 151))
      expect(result.tradeNo).toBe(refNo(201))
    })

    it.each([
      ['cannot be read', () => failureResponse('busy', 500)],
      ['are missing rows', () => ordersPage([], 1)],
      ['have no total', () => ordersPage([wireOrder(7)], null)],
      ['contain a broken row', () => ordersPage([wireOrder(7, { trade_no: '' })])],
      ['are another page', () => ordersPage([wireOrder(7)], 1, { page: 2 })],
      ['are cut to another page size', () => ordersPage([wireOrder(7)], 1, { page_size: 10 })],
      ['repeat a number', () => ordersPage([wireOrder(8, { trade_no: refNo(7) }), wireOrder(7)])],
    ])('never orders through any channel when the existing orders %s', async (_name, before) => {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockImplementation(async () => before())
      await expect(client.createTopupPayment(input)).rejects.toThrow()
      expect(orderPosts(fetchImpl)).toEqual([])
    })

    it('sends the order once when its answer is lost', async () => {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockResolvedValueOnce(ordersPage([])).mockRejectedValue(new Error('net::ERR_TIMED_OUT'))
      await expect(client.createTopupPayment(input)).rejects.toThrow()
      expect(orderPosts(fetchImpl)).toEqual(['/api/user/stripe/pay'])
    })

    it.each([
      ['nothing new', () => ordersPage([wireOrder(7)])],
      ['two new orders from two devices', () => ordersPage([wireOrder(9), wireOrder(8), wireOrder(7)])],
      ['two new orders of different amounts', () => ordersPage([wireOrder(9), wireOrder(8, { amount: 50 }), wireOrder(7)])],
      ['a second new order without a number', () => ordersPage([wireOrder(9), wireOrder(8, { trade_no: '' }), wireOrder(7)])],
      ['fewer rows than the total', () => ordersPage([wireOrder(8), wireOrder(7)], 3)],
      ['another amount', () => ordersPage([wireOrder(8, { amount: 50 }), wireOrder(7)])],
      ['another channel', () => ordersPage([wireOrder(8, { payment_method: 'alipay', payment_provider: 'epay' }), wireOrder(7)])],
      ['a method that disagrees with its channel', () => ordersPage([wireOrder(8, { payment_method: 'alipay' }), wireOrder(7)])],
      ['an order of someone else', () => ordersPage([wireOrder(8, { user_id: 42 + 1 }), wireOrder(7)])],
      ['an order without an owner', () => ordersPage([wireOrder(8, { user_id: undefined }), wireOrder(7)])],
      ['an order that is already paid', () => ordersPage([wireOrder(8, { status: 'success' }), wireOrder(7)])],
      ['a number seen before', () => ordersPage([wireOrder(8, { trade_no: refNo(7) })])],
      ['an old order under a new record', () => ordersPage([wireOrder(9), wireOrder(8, { trade_no: refNo(7) })])],
      ['an old record under a new number', () => ordersPage([wireOrder(9), wireOrder(7, { trade_no: refNo(8) })])],
      // 另一笔处处对得上，单看它会认出来；拦下来的只能是分不清渠道的那一行。
      ...['', ' ', '\t', '\u3000', 'unknown', ' Unknown ', undefined].map((name): [string, () => Response] => [
        `a new row whose channel is ${JSON.stringify(name)}`,
        () => ordersPage([wireOrder(9), wireOrder(8, { payment_method: name, payment_provider: name }), wireOrder(7)]),
      ]),
      ['a new row whose channel is padded', () => ordersPage([wireOrder(9), wireOrder(8, { payment_method: ' ', payment_provider: ' Stripe ' }), wireOrder(7)])],
      ['two zero-width channel fields', () => ordersPage([wireOrder(9), wireOrder(8, { payment_method: '\u200b', payment_provider: '\u2060' }), wireOrder(7)])],
      ['a split provider and no method', () => ordersPage([wireOrder(9), wireOrder(8, { payment_method: '', payment_provider: 'str\u200bipe' }), wireOrder(7)])],
      ['a provider cut in the middle of its name', () => ordersPage([wireOrder(9), wireOrder(8, { payment_method: '', payment_provider: ' '.repeat(61) + 'stripe' }), wireOrder(7)])],
      ['a method hidden beyond the display limit', () => ordersPage([wireOrder(9), wireOrder(8, { payment_method: ' '.repeat(70) + 'stripe', payment_provider: 'epay' }), wireOrder(7)])],
      ['just one order with malformed channels', () => ordersPage([wireOrder(8, { payment_method: 'stripe\u200b', payment_provider: 'stripe\u200b' }), wireOrder(7)])],
      ['another page', () => ordersPage([wireOrder(8), wireOrder(7)], 2, { page: 2 })],
      ['another page size', () => ordersPage([wireOrder(8), wireOrder(7)], 2, { page_size: 10 })],
      ['a number too long to look up', () => ordersPage([wireOrder(8, { trade_no: `ref_${'8'.repeat(125)}` }), wireOrder(7)])],
      ['a number that is cut short', () => ordersPage([wireOrder(8, { trade_no: refNo(8).slice(0, -1) }), wireOrder(7)])],
      ['an unknown kind of number', () => ordersPage([wireOrder(8, { trade_no: 'USR8' }), wireOrder(7)])],
      ['a failed read', () => failureResponse('busy', 500)],
    ])('does not guess the order when it finds %s', async (_name, after) => {
      const { result, fetchImpl } = await pay(ordersPage([wireOrder(7)]), after())
      expect(result).toMatchObject({ kind: 'url', tradeNo: null })
      expect(orderPosts(fetchImpl)).toEqual(['/api/user/stripe/pay'])
    })
  })

  it('bounds order queries and parses only known order fields', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: { page: 2, page_size: 25, total: 0, items: [] },
    }))

    await expect(client.listTopupOrders({ page: 2, pageSize: 25, keyword: ' trade 7 ' }))
      .resolves.toEqual({ page: 2, pageSize: 25, total: 0, orders: [] })
    expect(String(fetchImpl.mock.calls[0][0]))
      .toBe(`${testBaseUrl}/api/user/topup/self?p=2&page_size=25&keyword=trade+7`)
    await expect(client.listTopupOrders({ page: 0 })).rejects.toThrow('订单页码格式错误')
    await expect(client.listTopupOrders({ pageSize: 101 })).rejects.toThrow('订单分页大小格式错误')
    await expect(client.listTopupOrders({ keyword: 'x'.repeat(129) })).rejects.toThrow('订单搜索词')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('redeems a code and transfers referral quota with the documented request bodies', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: 500_000 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: null }))

    await expect(client.redeemTopupCode(' CODE-123 ')).resolves.toEqual({ quotaAdded: 500_000 })
    await expect(client.transferAffiliateQuota({ quota: 100_000 })).resolves.toBeUndefined()

    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ key: 'CODE-123' })
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({ quota: 100_000 })
    for (const [, init] of fetchImpl.mock.calls) {
      const headers = init?.headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer test-access-token-abc')
      expect(headers['New-Api-User']).toBe('42')
    }
  })

  it('marks only explicit billing refusals and keeps the existing translated messages and diagnostics', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: false, message: '兑换码无效或已使用' }))
      .mockResolvedValueOnce(englishFailureResponse('Invitation quota is insufficient!'))
      .mockResolvedValueOnce(jsonResponse({
        success: false, message: 'Minimum transfer quota is 500!', message_key: 'Minimum transfer quota is {{min}}!',
        message_params: { min: 500 },
      }))
      .mockResolvedValueOnce(englishFailureResponse('Insufficient balance'))
    const rejected = [
      [await client.redeemTopupCode('CODE-123').catch((error: unknown) => error), 'REDEMPTION_INVALID', '兑换码无效或已使用'],
      [await client.transferAffiliateQuota({ quota: 500 }).catch((error: unknown) => error), 'AFFILIATE_TRANSFER_REJECTED', '邀请额度不足！'],
      [await client.transferAffiliateQuota({ quota: 10 }).catch((error: unknown) => error), 'AFFILIATE_TRANSFER_REJECTED', '转移额度最小为500！'],
      [await client.purchaseSubscriptionWithBalance(3).catch((error: unknown) => error), 'INSUFFICIENT_BALANCE', '余额不足'],
    ] as const
    for (const [error, code, message] of rejected) {
      expect(error).toBeInstanceOf(BillingRejection)
      expect(error).toMatchObject({ code, message })
      expect(requestDiagnosticsOf(error)?.status).toBe(200)
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it.each(['500000', '＄1.000000', '¥7.300000', '¤0.010000', '€1.000000'])(
    'recognizes the formatted minimum from the transfer endpoint (%s)', async min => {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockResolvedValueOnce(jsonResponse({
        success: false, message: `Minimum transfer quota is ${min}!`,
        message_key: 'Minimum transfer quota is {{min}}!', message_params: { min },
      }))
      const error = await client.transferAffiliateQuota({ quota: 10 }).catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(BillingRejection)
      expect(error).toMatchObject({ code: 'AFFILIATE_TRANSFER_REJECTED' })
      expect(requestDiagnosticsOf(error)?.status).toBe(200)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    ['0', '0'], ['-1', '-1'], ['0.000000', '0.000000'], ['500000', '400000'], ['1e6', '1e6'],
    ['¥1.00', '¥1.00'], ['＄1.000000 EXTRA', '＄1.000000 EXTRA'], ['1\n', '1\n'],
  ])('does not classify an ambiguous minimum (%s) as a confirmed refusal', async (min, rendered) => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: false, message: `Minimum transfer quota is ${rendered}!`,
      message_key: 'Minimum transfer quota is {{min}}!', message_params: { min },
    }))
    const error = await client.transferAffiliateQuota({ quota: 10 }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(BillingRejection)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('does not infer a billing rejection from another operation, an ambiguous reply, or a lost response', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(englishFailureResponse('Redemption failed, please try again later'))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '兑换码无效或已使用', data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: false, message: '兑换码无效或已使用', data: 500_000 }))
      .mockResolvedValueOnce(jsonResponse({ message: '兑换码无效或已使用' }))
      .mockResolvedValueOnce(jsonResponse({ success: false, message: '兑换码无效或已使用 CODE-123 test-access-token-abc' }))
      .mockResolvedValueOnce(englishFailureResponse('Insufficient balance'))
      .mockResolvedValueOnce(jsonResponse({ success: false, message: '余额不足' }, { status: 503 }))
      .mockRejectedValueOnce(new Error('余额不足'))
    const errors = []
    for (let i = 0; i < 5; i++) {
      errors.push(await client.redeemTopupCode('CODE-123').catch((error: unknown) => error))
    }
    errors.push(await client.transferAffiliateQuota({ quota: 500 }).catch((error: unknown) => error))
    errors.push(await client.purchaseSubscriptionWithBalance(3).catch((error: unknown) => error))
    errors.push(await client.purchaseSubscriptionWithBalance(3).catch((error: unknown) => error))
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(BillingRejection)
      expect(String(error)).not.toMatch(/CODE-123|test-access-token-abc/)
    }
    expect(fetchImpl).toHaveBeenCalledTimes(8)
  })

  it('treats a balance purchase answer that does not say whether it worked as unanswered', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ message: 'ok', data: null }))
      .mockResolvedValueOnce(jsonResponse({ success: false, message: '已达到购买上限' }))
    await expect(client.purchaseSubscriptionWithBalance(3)).rejects.toBeInstanceOf(NewApiNetworkError)
    const refused: unknown = await client.purchaseSubscriptionWithBalance(3).catch((error: unknown) => error)
    expect(refused).not.toBeInstanceOf(NewApiNetworkError)
    expect(requestDiagnosticsOf(refused)?.status).toBe(200)
  })

  it('lists subscriptions, reads current subscriptions, and purchases a plan with balance', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: [{ plan: {
        id: 3,
        title: '月度套餐',
        price_amount: 19.9,
        duration_unit: 'month',
        duration_value: 1,
        quota_reset_period: 'monthly',
      } }] }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        message: '',
        data: { billing_preference: 'subscription', subscriptions: [], all_subscriptions: [] },
      }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: null }))

    await expect(client.listSubscriptionPlans()).resolves.toMatchObject([{ id: 3, title: '月度套餐' }])
    await expect(client.getSubscriptionSelf()).resolves.toEqual({
      billingPreference: 'subscription_first', billingDataIncomplete: true, activeSubscriptions: [], allSubscriptions: [],
    })
    await expect(client.purchaseSubscriptionWithBalance(3)).resolves.toEqual({ purchased: true })
    expect(JSON.parse(String(fetchImpl.mock.calls[2][1]?.body))).toEqual({ plan_id: 3 })
    await expect(client.purchaseSubscriptionWithBalance(0)).rejects.toThrow('订阅方案 ID 格式错误')
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('updates billing preference and creates every enabled subscription checkout shape', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({
        success: true, message: '', data: { billing_preference: 'wallet_first' },
      }))
      .mockResolvedValueOnce(jsonResponse({
        message: 'success',
        data: { out_trade_no: 'sub-epay-1', sign: 'signed' },
        url: 'https://pay.example.com/submit',
      }))
      .mockResolvedValueOnce(jsonResponse({
        message: 'success', data: { pay_link: 'https://checkout.stripe.com/session' },
      }))
      .mockResolvedValueOnce(jsonResponse({
        message: 'success',
        data: { checkout_url: 'https://checkout.creem.io/session', order_id: 'sub-creem-1' },
      }))
      .mockResolvedValueOnce(jsonResponse({
        message: 'success',
        data: {
          checkout_url: 'https://checkout.waffo.example/session#token=opaque',
          order_id: 'sub-waffo-1',
          expires_at: '2026-08-15T12:30:00Z',
          token: 'must-not-cross-ipc',
        },
      }))

    await expect(client.updateSubscriptionPreference('wallet_first')).resolves.toBe('wallet_first')
    await expect(client.createSubscriptionPayment({
      planId: 3, provider: 'epay', paymentMethod: ' alipay ',
    })).resolves.toMatchObject({ kind: 'form', tradeNo: 'sub-epay-1' })
    await expect(client.createSubscriptionPayment({ planId: 3, provider: 'stripe' }))
      .resolves.toMatchObject({ kind: 'url', url: 'https://checkout.stripe.com/session' })
    await expect(client.createSubscriptionPayment({ planId: 3, provider: 'creem' }))
      .resolves.toMatchObject({ kind: 'url', tradeNo: 'sub-creem-1' })
    const waffo = await client.createSubscriptionPayment({ planId: 3, provider: 'waffo-pancake' })
    expect(waffo).toMatchObject({ kind: 'url', tradeNo: 'sub-waffo-1' })
    expect(JSON.stringify(waffo)).not.toContain('must-not-cross-ipc')

    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      `${testBaseUrl}/api/subscription/self/preference`,
      `${testBaseUrl}/api/subscription/epay/pay`,
      `${testBaseUrl}/api/subscription/stripe/pay`,
      `${testBaseUrl}/api/subscription/creem/pay`,
      `${testBaseUrl}/api/subscription/waffo-pancake/pay`,
    ])
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ billing_preference: 'wallet_first' })
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      plan_id: 3, payment_method: 'alipay',
    })
    expect(JSON.parse(String(fetchImpl.mock.calls[2][1]?.body))).toEqual({ plan_id: 3 })
    await expect(client.updateSubscriptionPreference('bad' as never)).rejects.toThrow('扣费顺序')
    await expect(client.createSubscriptionPayment({
      planId: 3, provider: 'epay',
    })).rejects.toThrow('支付方式格式错误')
    expect(fetchImpl).toHaveBeenCalledTimes(5)
  })
})

describe('profile update and login sessions', () => {
  it('preserves username when updating only the display name', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: null }))

    await expect(client.updateDisplayName({ displayName: '  新昵称  ' })).resolves.toEqual({ updated: true })

    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/user/self`)
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(String(init?.body))).toEqual({ username: 'tester', display_name: '新昵称' })
    await expect(client.updateDisplayName({ displayName: 'x'.repeat(21) })).rejects.toThrow('显示名称')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('lists and revokes login sessions while clearing local auth for the current session', async () => {
    const sid = '123e4567-e89b-42d3-a456-426614174000'
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: [{
        sid,
        current: true,
        login_method: 'password',
        ip: '127.0.0.1',
        user_agent: 'Desktop',
        created_at: 1_700_000_000,
        last_active_at: 1_700_000_100,
        expires_at: 1_800_000_000,
      }] }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        message: '',
        data: { revoked_sid: sid, current: true },
      }))

    await expect(client.listLoginSessions()).resolves.toMatchObject([{ sid, current: true }])
    await expect(client.revokeLoginSession(sid)).resolves.toEqual({ revokedSid: sid, current: true })
    expect(String(fetchImpl.mock.calls[1][0])).toBe(`${testBaseUrl}/api/user/sessions/${sid}`)
    expect(fetchImpl.mock.calls[1][1]?.method).toBe('DELETE')
    expect(client.isAuthenticated()).toBe(false)
    await expect(client.listLoginSessions()).rejects.toThrow('请先登录星芒账号')
  })

  it('revokes all other sessions and rejects malformed session IDs before I/O', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)

    await expect(client.revokeLoginSession('../current')).rejects.toThrow('登录会话 ID 格式错误')
    expect(fetchImpl).not.toHaveBeenCalled()

    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: { revoked_count: 4 },
    }))
    await expect(client.revokeOtherLoginSessions()).resolves.toEqual({ revokedCount: 4 })
    expect(String(fetchImpl.mock.calls[0][0])).toBe(`${testBaseUrl}/api/user/sessions/revoke-others`)
    expect(fetchImpl.mock.calls[0][1]?.method).toBe('POST')
  })
})

describe('getProfile', () => {
  it('requires login before it can be called', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getProfile()).rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('makes exactly one authenticated GET /api/user/self call -- unlike getBalance, no /api/status round trip', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userDetailData() }))

    const profile = await client.getProfile()

    expect(profile).toEqual({
      userId: 42,
      username: 'tester',
      displayName: 'Tester Display',
      email: 'tester@example.com',
      group: 'default',
      quota: 1_000_000,
      usedQuota: 250_000,
      requestCount: 12,
      affCode: 'ABC123',
      affCount: 3,
      affQuota: 125_000,
      affHistoryQuota: 300_000,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/user/self`)
    expect(init?.method).toBe('GET')
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer test-access-token-abc')
    expect(headers['New-Api-User']).toBe('42')
  })

  it('clears the session and throws a typed error on a 401 response', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(failureResponse('登录状态已失效', 401))
    fetchImpl.mockResolvedValueOnce(refreshRejectedResponse())

    await expect(client.getProfile()).rejects.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(false)
  })
})

describe('getUsage', () => {
  it('requires login before it can be called', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getUsage()).rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('calls GET /api/log/self with no query string when no input is given', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: { page: 1, page_size: 10, total: 0, items: [] },
    }))
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: { quota: 12_500, rpm: 2, tpm: 320 },
    }))

    const page = await client.getUsage()

    expect(page).toEqual({
      page: 1,
      pageSize: 10,
      total: 0,
      records: [],
      stats: { quota: 12_500, rpm: 2, tpm: 320 },
    })
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/log/self`)
    expect(init?.method).toBe('GET')
    expect(String(fetchImpl.mock.calls[1][0])).toBe(`${testBaseUrl}/api/log/self/stat`)
  })

  it('keeps incomplete or lossy usage replies out of a single picture settlement', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const item = { id: 1, type: 2, quota: 0, request_id: 'picture-id' }
    const page = { page: 1, page_size: 100, total: 1, items: [item] }
    const query = { page: 1, pageSize: 100, requestId: item.request_id, recordsOnly: true, requireCompleteRequest: true }
    for (const data of [
      { ...page, items: [{ ...item, quota: null }] },
      { ...page, items: [{ ...item, quota: '0' }] },
      { ...page, items: [{ ...item, quota: undefined }] },
      { ...page, items: [{ ...item, request_id: 'picture-id ' }] },
      { ...page, items: [{ ...item, user_id: 999_999 }] },
      { ...page, items: [{ ...item, other: '{' }] },
      { ...page, items: [{ ...item, other: '{"task_id":"async-task"}' }] },
      { ...page, items: [item, null] },
      { ...page, total: 2 }, { ...page, page: 2 }, { ...page, page: undefined },
    ]) {
      fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, data }))
      await expect(client.getUsage(query)).rejects.toThrow(/明细/)
    }
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, data: page }))
    expect((await client.getUsage(query)).records).toMatchObject([{ requestId: item.request_id, quota: 0 }])
    expect(fetchImpl.mock.calls.every(([url, init]) =>
      init?.method === 'GET' && new URL(url).searchParams.get('request_id') === item.request_id)).toBe(true)
  })

  it('forwards page/pageSize as the p/page_size query parameters', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: { page: 3, page_size: 8, total: 25, items: [] },
    }))
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { quota: 0, rpm: 0, tpm: 0 } }))

    await client.getUsage({ page: 3, pageSize: 8 })

    const [url] = fetchImpl.mock.calls[0]
    const parsed = new URL(String(url))
    expect(parsed.pathname).toBe('/api/log/self')
    expect(parsed.searchParams.get('p')).toBe('3')
    expect(parsed.searchParams.get('page_size')).toBe('8')
  })

  it('forwards supported filters to both endpoints and keeps request IDs list-only', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { page: 2, page_size: 20, total: 0, items: [] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { quota: 1, rpm: 2, tpm: 3 } }))

    await client.getUsage({
      page: 2,
      pageSize: 20,
      type: 2,
      startTimestamp: 1_700_000_000,
      endTimestamp: 1_700_086_400,
      modelName: 'gpt-5',
      tokenName: 'codex-key',
      group: 'codex-pro',
      requestId: 'req-local',
      upstreamRequestId: 'req-upstream',
    })

    const listUrl = new URL(String(fetchImpl.mock.calls[0][0]))
    const statUrl = new URL(String(fetchImpl.mock.calls[1][0]))
    expect(Object.fromEntries(listUrl.searchParams)).toMatchObject({
      p: '2', page_size: '20', type: '2', start_timestamp: '1700000000',
      end_timestamp: '1700086400', model_name: 'gpt-5', token_name: 'codex-key',
      group: 'codex-pro', request_id: 'req-local', upstream_request_id: 'req-upstream',
    })
    expect(statUrl.pathname).toBe('/api/log/self/stat')
    expect(statUrl.searchParams.get('model_name')).toBe('gpt-5')
    expect(statUrl.searchParams.has('p')).toBe(false)
    expect(statUrl.searchParams.has('request_id')).toBe(false)
    expect(statUrl.searchParams.has('upstream_request_id')).toBe(false)
  })

  it('asks only the totals endpoint when the caller wants the totals alone', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { quota: 4_200, rpm: 1, tpm: 9 } }))

    const page = await client.getUsage({ type: 2, startTimestamp: 1_700_000_000, endTimestamp: 1_700_086_400, statsOnly: true })

    expect(page).toEqual({ page: 1, pageSize: 0, total: 0, records: [], stats: { quota: 4_200, rpm: 1, tpm: 9 } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const statUrl = new URL(String(fetchImpl.mock.calls[0][0]))
    expect(statUrl.pathname).toBe('/api/log/self/stat')
    expect(Object.fromEntries(statUrl.searchParams)).toEqual({ type: '2', start_timestamp: '1700000000', end_timestamp: '1700086400' })
  })

  it('asks only the records endpoint when the caller wants the records alone', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: {
      items: [{ id: 3, created_at: 1_700_000_100, type: 2, model_name: 'gpt-image-2', quota: 30_000, request_id: 'req-1' }], total: 1, page: 1, page_size: 100,
    } }))

    const page = await client.getUsage({ type: 2, startTimestamp: 1_700_000_000, endTimestamp: 1_700_086_400, modelName: 'gpt-image-2', page: 1, pageSize: 100, recordsOnly: true })

    expect(page).toMatchObject({ total: 1, records: [{ requestId: 'req-1', quota: 30_000, type: 2 }], stats: { quota: 0, rpm: null, tpm: null } })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const listUrl = new URL(String(fetchImpl.mock.calls[0][0]))
    expect(listUrl.pathname).toBe('/api/log/self')
    expect(Object.fromEntries(listUrl.searchParams)).toEqual({ p: '1', page_size: '100', type: '2', start_timestamp: '1700000000', end_timestamp: '1700086400', model_name: 'gpt-image-2' })
  })

  it('rejects Sub2API-only usage filters instead of silently widening a NewAPI query', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    await expect(client.getUsage({ startDate: '2026-09-08', endDate: '2026-09-08', timezone: 'Asia/Shanghai' })).rejects.toThrow('不支持')
    await expect(client.getUsage({ apiKeyId: 4 })).rejects.toThrow('不支持')
    await expect(client.getUsage({ billingType: 0 })).rejects.toThrow('不支持')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('parses the returned items into usage records', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: {
        page: 1,
        page_size: 10,
        total: 1,
        items: [{
          id: 1, created_at: 1_754_784_000, type: 2, model_name: 'claude-3-5-sonnet',
          prompt_tokens: 10, completion_tokens: 20, quota: 30, is_stream: true,
          token_name: 'claude-key', group: 'Claude-MAX', use_time: 4, content: 'ok',
          request_id: 'req-1', upstream_request_id: 'up-1',
          other: JSON.stringify({ cache_tokens: 7, frt: 1200, reasoning_effort: 'high', group_ratio: 1.2 }),
        }],
      },
    }))
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { quota: 30, rpm: 1, tpm: 30 } }))

    const page = await client.getUsage()

    expect(page.records).toEqual([{
      id: 1,
      createdAt: new Date(1_754_784_000 * 1000).toISOString(),
      type: 2,
      modelName: 'claude-3-5-sonnet',
      promptTokens: 10,
      completionTokens: 20,
      quota: 30,
      isStream: true,
      tokenName: 'claude-key',
      group: 'Claude-MAX',
      useTimeSeconds: 4,
      content: 'ok',
      requestId: 'req-1',
      upstreamRequestId: 'up-1',
      details: expect.objectContaining({ cacheTokens: 7, firstResponseTimeMs: 1200, reasoningEffort: 'high', groupRatio: 1.2 }),
    }])
    expect(page.stats).toEqual({ quota: 30, rpm: 1, tpm: 30 })
  })

  it('whitelists log other data and never exposes admin or audit fields', () => {
    const details = parseAccountUsageDetails(JSON.stringify({
      cache_tokens: 9,
      billing_mode: 'tiered_expr',
      matched_tier: 'base',
      admin_info: { channel: 99, secret: 'hidden' },
      audit_info: { route: '/admin' },
      unknown_future_field: 'hidden',
    }))
    expect(details).toMatchObject({ cacheTokens: 9, billingMode: 'tiered_expr', matchedTier: 'base' })
    expect(details).not.toHaveProperty('admin_info')
    expect(details).not.toHaveProperty('audit_info')
    expect(details).not.toHaveProperty('unknown_future_field')
  })

  it('clears the session and throws a typed error on a 401 response', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockImplementation(async () => failureResponse('登录状态已失效', 401))

    await expect(client.getUsage()).rejects.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(false)
  })
})

describe('getDashboard', () => {
  it('calls GET /api/data/self with the requested range and strips identity fields', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: [{
        id: 1, user_id: 42, username: 'tester', created_at: 1_754_784_000,
        model_name: 'gpt-5.6-sol', token_used: 3_200, count: 4, quota: 5_000,
      }],
    }))

    const dashboard = await client.getDashboard({ startTimestamp: 1_754_780_000, endTimestamp: 1_754_790_000 })
    const requestUrl = new URL(String(fetchImpl.mock.calls[0][0]))
    expect(requestUrl.pathname).toBe('/api/data/self')
    expect(Object.fromEntries(requestUrl.searchParams)).toEqual({
      start_timestamp: '1754780000', end_timestamp: '1754790000',
    })
    expect(dashboard.buckets).toEqual([{
      timestamp: 1_754_784_000,
      quota: 5_000,
      count: 4,
      tokens: 3_200,
      models: { 'gpt-5.6-sol': { quota: 5_000, count: 4, tokens: 3_200 } },
    }])
    expect(dashboard.models).toEqual([{
      model: 'gpt-5.6-sol', quota: 5_000, count: 4, tokens: 3_200,
    }])
    expect(dashboard).toMatchObject({ quota: 5_000, count: 4, tokens: 3_200, discardedCount: 0 })
    expect(JSON.stringify(dashboard)).not.toContain('user_id')
    expect(JSON.stringify(dashboard)).not.toContain('username')
  })

  it('drops malformed rows, clamps negative metrics and caps response rows', () => {
    expect(parseAccountDashboardRecord({ created_at: 10, model_name: '', token_used: -1, count: '3', quota: 4 })).toEqual({
      createdAt: 10, modelName: '未知模型', tokenUsed: 0, count: 3, quota: 4,
    })
    expect(parseAccountDashboardRecord({ created_at: 0 })).toBeNull()
    const data = parseAccountDashboardData(Array.from({ length: 20_005 }, (_, index) => ({ created_at: (index + 1) * 86_400 })), { startTimestamp: 1, endTimestamp: 30 * 86_400 })
    expect(data.discardedCount).toBe(5)
    expect(data.buckets).toHaveLength(20_000)
    expect(data.models).toHaveLength(1)
  })

  it('aggregates rows into hourly or daily buckets and keeps deterministic totals', () => {
    const data = parseAccountDashboardData([
      { created_at: 3_601, model_name: 'b', token_used: 2, count: 1, quota: 4 },
      { created_at: 3_650, model_name: 'a', token_used: 3, count: 2, quota: 6 },
      { created_at: 86_401, model_name: 'b', token_used: 5, count: 1, quota: 3 },
    ], { startTimestamp: 0, endTimestamp: 24 * 60 * 60 })
    expect(data.buckets.map((bucket) => bucket.timestamp)).toEqual([3_600, 86_400])
    expect(data.models.map((model) => model.model)).toEqual(['b', 'a'])
    expect(data).toMatchObject({ quota: 13, count: 4, tokens: 10, discardedCount: 0 })
  })

  it('aggregates model names that collide with object built-ins without touching shared prototypes', () => {
    const data = parseAccountDashboardData([
      { created_at: 3_601, model_name: '__proto__', token_used: 1, count: 1, quota: 2 },
      { created_at: 3_602, model_name: '__proto__', token_used: 1, count: 1, quota: 3 },
      { created_at: 3_603, model_name: 'constructor', token_used: 2, count: 1, quota: 4 },
      { created_at: 3_604, model_name: 'toString', token_used: 3, count: 1, quota: 5 },
    ], { startTimestamp: 0, endTimestamp: 24 * 60 * 60 })
    expect(Object.prototype).not.toHaveProperty('quota')
    expect(Object).not.toHaveProperty('quota')
    expect(Object.prototype.toString).not.toHaveProperty('quota')
    const [bucket] = data.buckets
    expect(Object.keys(bucket.models).sort()).toEqual(['__proto__', 'constructor', 'toString'])
    expect(Object.getOwnPropertyDescriptor(bucket.models, '__proto__')?.value).toEqual({ quota: 5, count: 2, tokens: 2 })
    expect(Object.getOwnPropertyDescriptor(bucket.models, 'constructor')?.value).toEqual({ quota: 4, count: 1, tokens: 2 })
    expect(Object.getOwnPropertyDescriptor(bucket.models, 'toString')?.value).toEqual({ quota: 5, count: 1, tokens: 3 })
    expect(data.models).toEqual([
      { model: '__proto__', quota: 5, count: 2, tokens: 2 },
      { model: 'toString', quota: 5, count: 1, tokens: 3 },
      { model: 'constructor', quota: 4, count: 1, tokens: 2 },
    ])
    expect(JSON.parse(JSON.stringify(bucket.models))).toEqual(JSON.parse(
      '{"__proto__":{"quota":5,"count":2,"tokens":2},"constructor":{"quota":4,"count":1,"tokens":2},"toString":{"quota":5,"count":1,"tokens":3}}',
    ))
  })

  it('keeps hourly buckets when the 24 hour range starts at the whole hour before a day ago', () => {
    const start = 1_760_738_400
    const data = parseAccountDashboardData([
      { created_at: start, model_name: 'a', token_used: 1, count: 1, quota: 2 },
      { created_at: start + 3_600, model_name: 'a', token_used: 1, count: 1, quota: 3 },
    ], { startTimestamp: start, endTimestamp: start + 86_400 + 3_599 })
    expect(data.buckets.map((bucket) => bucket.timestamp)).toEqual([start, start + 3_600])
    const week = parseAccountDashboardData([{ created_at: start + 3_600, quota: 1 }], { startTimestamp: start, endTimestamp: start + 7 * 86_400 })
    expect(week.buckets.map((bucket) => bucket.timestamp)).toEqual([start - start % 86_400])
  })

  it('requires an authenticated account session', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getDashboard({ startTimestamp: 1, endTimestamp: 2 })).rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('getTasks', () => {
  it('forwards every supported filter to GET /api/task/self and parses the page', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: {
        page: 2,
        page_size: 20,
        total: 1,
        items: [{
          id: 7, task_id: 'task_7', platform: 'openai', group: 'video', quota: 50,
          action: 'video', status: 'IN_PROGRESS', progress: '70%', submit_time: 1_754_784_000,
          properties: { origin_model_name: 'sora-2', upstream_model_name: 'sora-2-pro' },
        }],
      },
    }))

    const page = await client.getTasks({
      page: 2, pageSize: 20, platform: 'openai', taskId: 'task_7',
      status: 'IN_PROGRESS', action: 'video',
      startTimestamp: 1_700_000_000, endTimestamp: 1_700_086_400,
    })

    const requestUrl = new URL(String(fetchImpl.mock.calls[0][0]))
    expect(requestUrl.pathname).toBe('/api/task/self')
    expect(Object.fromEntries(requestUrl.searchParams)).toEqual({
      p: '2', page_size: '20', platform: 'openai', task_id: 'task_7',
      status: 'IN_PROGRESS', action: 'video', start_timestamp: '1700000000',
      end_timestamp: '1700086400',
    })
    expect(page).toMatchObject({ page: 2, pageSize: 20, total: 1, tasks: [{ id: 7, progress: '70%' }] })
  })

  it('requires an authenticated account session', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getTasks()).rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('parseAccountKey', () => {
  it('reads the metadata fields and converts unix-second timestamps to ISO', () => {
    const key = parseAccountKey({
      id: 7,
      user_id: 42,
      key: 'sk-abcd**********1234',
      status: 1,
      name: 'xingmang-desktop-abc',
      created_time: 1_754_784_000,
      accessed_time: 1_754_800_000,
      expired_time: 1_754_900_000,
      remain_quota: 500_000,
      unlimited_quota: false,
      used_quota: 12_345,
      group: 'default',
    })
    expect(key).toEqual({
      id: 7,
      name: 'xingmang-desktop-abc',
      maskedKey: 'sk-abcd**********1234',
      group: 'default',
      status: 1,
      remainQuota: 500_000,
      unlimitedQuota: false,
      usedQuota: 12_345,
      createdAt: new Date(1_754_784_000 * 1000).toISOString(),
      expiredAt: new Date(1_754_900_000 * 1000).toISOString(),
      accessedAt: new Date(1_754_800_000 * 1000).toISOString(),
    })
  })

  it('drops a plaintext key instead of treating it as a display-safe masked value', () => {
    const payload = {
      id: 1,
      name: 'test',
      status: 1,
      key: 'sk-attacker-should-never-see-this-fragment',
      remain_quota: 0,
      unlimited_quota: true,
      used_quota: 0,
      created_time: 1_754_784_000,
    }
    const key = parseAccountKey(payload)
    expect(key).not.toBeNull()
    expect(Object.keys(key as object).sort()).toEqual(
      [
        'accessedAt',
        'createdAt',
        'expiredAt',
        'group',
        'id',
        'maskedKey',
        'name',
        'remainQuota',
        'status',
        'unlimitedQuota',
        'usedQuota',
      ].sort(),
    )
    expect(key?.maskedKey).toBe('')
    expect(JSON.stringify(key)).not.toContain('sk-attacker')
  })

  it('treats a non-positive expired_time (including the -1 never-expires sentinel) as no expiry', () => {
    expect(parseAccountKey({ id: 1, name: 'a', expired_time: -1, created_time: 1 })?.expiredAt).toBeNull()
    expect(parseAccountKey({ id: 1, name: 'a', expired_time: 0, created_time: 1 })?.expiredAt).toBeNull()
  })

  it('treats a zero accessed_time (never used yet) as null', () => {
    expect(parseAccountKey({ id: 1, name: 'a', accessed_time: 0, created_time: 1 })?.accessedAt).toBeNull()
  })

  it('returns null for a non-record payload or a missing/invalid id', () => {
    expect(parseAccountKey(null)).toBeNull()
    expect(parseAccountKey('not-a-record')).toBeNull()
    expect(parseAccountKey({ name: 'a' })).toBeNull()
    expect(parseAccountKey({ id: 0, name: 'a' })).toBeNull()
    expect(parseAccountKey({ id: -1, name: 'a' })).toBeNull()
  })
})

describe('parseAccountKeysPage', () => {
  it('reads page/page_size/total from the PageInfo envelope and parses each item', () => {
    const page = parseAccountKeysPage({
      page: 2,
      page_size: 8,
      total: 3,
      items: [
        { id: 1, name: 'a', status: 1, created_time: 1_754_784_000 },
        { id: 2, name: 'b', status: 2, created_time: 1_754_784_100 },
      ],
    })
    expect(page.page).toBe(2)
    expect(page.pageSize).toBe(8)
    expect(page.total).toBe(3)
    expect(page.keys).toHaveLength(2)
    expect(page.keys[0].id).toBe(1)
    expect(page.keys[1].id).toBe(2)
  })

  it('silently skips malformed rows instead of failing the whole page', () => {
    const page = parseAccountKeysPage({
      page: 1,
      page_size: 10,
      total: 1,
      items: [{ id: 1, name: 'ok' }, { id: 0 }, 'not-a-record', null],
    })
    expect(page.keys).toHaveLength(1)
    expect(page.keys[0].id).toBe(1)
  })

  it('defaults to page 1 / page size 10 / total 0 / empty keys for a malformed envelope', () => {
    expect(parseAccountKeysPage(null)).toEqual({ page: 1, pageSize: 10, total: 0, keys: [] })
    expect(parseAccountKeysPage({})).toEqual({ page: 1, pageSize: 10, total: 0, keys: [] })
    expect(parseAccountKeysPage({ items: 'not-an-array' })).toEqual({ page: 1, pageSize: 10, total: 0, keys: [] })
  })
})

describe('parseChangePasswordResponseData', () => {
  it('reads the fresh access token and expiry from a successful password-change bundle', () => {
    const data = parseChangePasswordResponseData({
      access_token: 'new-access-token-after-change',
      token_type: 'Bearer',
      access_expires_at: '2026-08-10T01:00:00.000Z',
      session: { sid: 'abc', current: true },
    })
    expect(data).toEqual({
      accessToken: 'new-access-token-after-change',
      accessExpiresAt: '2026-08-10T01:00:00.000Z',
    })
  })

  it('returns null instead of throwing when access_token is missing (e.g. a non-password-changing update)', () => {
    expect(parseChangePasswordResponseData({})).toBeNull()
    expect(parseChangePasswordResponseData(null)).toBeNull()
    expect(parseChangePasswordResponseData({ access_token: '' })).toBeNull()
  })
})

describe('listKeys', () => {
  it('requires login before it can be called', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.listKeys()).rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('calls GET /api/token/ with no query string when no input is given', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: { page: 1, page_size: 10, total: 0, items: [] },
    }))

    const page = await client.listKeys()

    expect(page).toEqual({ page: 1, pageSize: 10, total: 0, keys: [] })
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/token/`)
    expect(init?.method).toBe('GET')
  })

  it('forwards page/pageSize as the p/page_size query parameters', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: { page: 2, page_size: 5, total: 12, items: [] },
    }))

    await client.listKeys({ page: 2, pageSize: 5 })

    const [url] = fetchImpl.mock.calls[0]
    const parsed = new URL(String(url))
    expect(parsed.pathname).toBe('/api/token/')
    expect(parsed.searchParams.get('p')).toBe('2')
    expect(parsed.searchParams.get('page_size')).toBe('5')
  })

  it('never surfaces the wire key field through the full fetch -> parse round trip (I3)', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: {
        page: 1,
        page_size: 10,
        total: 1,
        items: [{ id: 1, name: 'a', status: 1, key: 'sk-should-never-leak', created_time: 1_754_784_000 }],
      },
    }))

    const page = await client.listKeys()

    expect(JSON.stringify(page)).not.toContain('sk-should-never-leak')
  })

  it('clears the session and throws a typed error on a 401 response', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(failureResponse('登录状态已失效', 401))
    fetchImpl.mockResolvedValueOnce(refreshRejectedResponse())

    await expect(client.listKeys()).rejects.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(false)
  })
})

describe('listGroupModels', () => {
  it.each([407, 403, 401, 200])('recognizes an HTTP %i network sign-in response when reading models without a replay', async status => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const retryOffProxy = vi.fn(async () => true)
    const client = await authenticatedClient(fetchImpl, { retryOffProxy })
    fetchImpl.mockResolvedValueOnce(new Response(status === 407 ? null : '<form>private-portal</form>', { status }))
    await expect(client.listGroupModels('GPT')).rejects.toMatchObject({ message: networkAuthenticationMessage })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(retryOffProxy).not.toHaveBeenCalled()
  })

  it('keeps group and model business refusals and known protection pages separate from network sign-in', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    for (const read of [client.listUsableGroups, () => client.listGroupModels('GPT')]) {
      fetchImpl.mockResolvedValueOnce(failureResponse('分组不可用', 403))
      await expect(read()).rejects.toThrow('分组不可用')
      fetchImpl.mockResolvedValueOnce(new Response('<html>private</html>', { status: 403, headers: { 'cf-mitigated': 'challenge' } }))
      await expect(read()).rejects.toMatchObject({ reason: 'serviceUnavailable' })
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it('requires login before it can be called', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.listGroupModels('GPT')).rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  // POST /api/token/:id/key shares a per-IP 20-per-20-minutes budget with
  // login and the session refresh; this read must never spend it.
  it('reads one group with the session and never touches a key', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: ['claude-opus-4-7', ' gpt-6-astra ', 'claude-opus-4-7', '', 3] }))

    await expect(client.listGroupModels(' Claude Max/订阅 ')).resolves.toEqual(['claude-opus-4-7', 'gpt-6-astra'])

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    const parsed = new URL(String(url))
    expect(parsed.pathname).toBe('/api/user/models')
    expect(parsed.searchParams.get('group')).toBe('Claude Max/订阅')
    expect(init?.method).toBe('GET')
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-access-token-abc', 'New-Api-User': '42' })
  })

  it('rejects a malformed group without touching the network', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    await expect(client.listGroupModels('   ')).rejects.toThrow('分组格式错误')
    await expect(client.listGroupModels('a\nb')).rejects.toThrow('分组格式错误')
    await expect(client.listGroupModels('x'.repeat(129))).rejects.toThrow('分组格式错误')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('getModelPricing', () => {
  it('requires login before it can be called', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getModelPricing()).rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('reads the price list with the session, so the ratios are this account\'s', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      data: [{ model_name: 'gpt-image-2', quota_type: 1, model_price: 0.06, model_ratio: 0, enable_groups: ['图片模型'] }],
      group_ratio: { 图片模型: 0.8 },
      usable_group: { 图片模型: '图片模型' },
    }))

    await expect(client.getModelPricing()).resolves.toEqual({
      models: [{ model: 'gpt-image-2', quotaType: 1, modelPrice: 0.06, expressionPriced: false, modelRatio: 0, groups: ['图片模型'] }],
      groupRatios: { 图片模型: 0.8 },
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(new URL(String(url)).pathname).toBe('/api/pricing')
    expect(init?.method).toBe('GET')
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-access-token-abc', 'New-Api-User': '42' })
  })

  it('accepts a long price list that would not fit the usual response limit', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    const data = Array.from({ length: 1500 }, (_, index) => ({ model_name: `model-${index}`, quota_type: 1, model_price: 0.01, description: 'x'.repeat(400) }))
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, data, group_ratio: {} }))
    const pricing = await client.getModelPricing()
    expect(pricing.models).toHaveLength(1500)
  })
})

describe('parseModelPricing', () => {
  it('keeps what it understands and skips the rest', () => {
    const pricing = parseModelPricing([
      { model_name: ' a ', quota_type: 1, model_price: 0.1 },
      { model_name: 'a', quota_type: 1, model_price: 0.2 },
      { model_name: 'tokens', quota_type: 0, model_price: 0, model_ratio: 2 },
      { model_name: 'expr', quota_type: 1, model_price: 0, billing_expr: 'p * 2' },
      { model_name: 'plugin', quota_type: 1, model_price: 0, billing_plugin_variants: [{ plugin_key: 'x' }] },
      { model_name: 'a\nb', quota_type: 1, model_price: 0.1 },
      { model_name: 'nan', quota_type: 1, model_price: Number.NaN },
      { model_name: 3 }, null,
    ], { group_ratio: { default: 1, vip: 0.5, auto: 'auto', bad: -1, '': 1 } })
    expect(pricing).toEqual({
      models: [
        { model: 'a', quotaType: 1, modelPrice: 0.1, expressionPriced: false },
        { model: 'tokens', quotaType: 0, modelPrice: 0, expressionPriced: false, modelRatio: 2 },
        { model: 'expr', quotaType: 1, modelPrice: 0, expressionPriced: true },
        { model: 'plugin', quotaType: 1, modelPrice: 0, expressionPriced: true },
      ],
      groupRatios: { default: 1, vip: 0.5 },
    })
  })

  it('keeps the token ratios and the groups that enable a model, for the price table', () => {
    const pricing = parseModelPricing([
      { model_name: 'chat', quota_type: 0, model_price: 0, model_ratio: 0.625, completion_ratio: 8, enable_groups: ['GPT', ' GPT ', '', 'a\nb', 3, 'x'.repeat(129), 'default'] },
      { model_name: 'odd', quota_type: 0, model_price: 0, model_ratio: -1, completion_ratio: 'x', enable_groups: 'GPT' },
    ], {})
    expect(pricing.models).toEqual([
      { model: 'chat', quotaType: 0, modelPrice: 0, expressionPriced: false, modelRatio: 0.625, completionRatio: 8, groups: ['GPT', 'default'] },
      { model: 'odd', quotaType: 0, modelPrice: 0, expressionPriced: false },
    ])
  })

  it('refuses a list that is not a list, and reads no ratios when there are none', () => {
    expect(() => parseModelPricing({}, {})).toThrow('价目响应格式异常')
    expect(parseModelPricing([], null)).toEqual({ models: [], groupRatios: {} })
  })
})

describe('parseGroupModels', () => {
  it('keeps unique non-empty model names', () => {
    expect(parseGroupModels(['a', ' a ', 'b', '', null, 'x'.repeat(201)])).toEqual(['a', 'b'])
  })

  it('rejects anything but a list', () => {
    expect(() => parseGroupModels({ data: [] })).toThrow('分组模型响应格式异常')
    expect(() => parseGroupModels(null)).toThrow('分组模型响应格式异常')
  })
})

describe('revokeKey', () => {
  it('requires login before it can be called', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.revokeKey(1)).rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('sends DELETE /api/token/:id with the authenticated headers', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))

    await client.revokeKey(99)

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/token/99`)
    expect(init?.method).toBe('DELETE')
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer test-access-token-abc')
    expect(headers['New-Api-User']).toBe('42')
  })

  it('rejects a non-integer or non-positive id before making a network call', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)

    await expect(client.revokeKey(1.5)).rejects.toThrow('密钥 ID 格式错误')
    await expect(client.revokeKey(0)).rejects.toThrow('密钥 ID 格式错误')
    await expect(client.revokeKey(-1)).rejects.toThrow('密钥 ID 格式错误')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('surfaces the server-reported failure message when the token cannot be deleted', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(failureResponse('记录不存在'))

    await expect(client.revokeKey(404)).rejects.toThrow('记录不存在')
  })

  it('clears the session and throws a typed error on a 401 response', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(failureResponse('登录状态已失效', 401))
    fetchImpl.mockResolvedValueOnce(refreshRejectedResponse())

    await expect(client.revokeKey(1)).rejects.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(false)
  })
})

describe('createKey', () => {
  it('requires login before it can be called', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.createKey({ name: 'k', group: 'default', remainQuota: 0, unlimitedQuota: true, expiredTime: -1 }))
      .rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('POSTs the wire-shaped body to /api/token/', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(usableGroupsResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))

    await client.createKey({
      name: ' my-key ',
      group: 'codex-pro',
      remainQuota: 5_000_000,
      unlimitedQuota: false,
      expiredTime: 1900000000,
    })

    const [groupsUrl, groupsInit] = fetchImpl.mock.calls[0]
    expect(String(groupsUrl)).toBe(`${testBaseUrl}/api/user/self/groups`)
    expect(groupsInit?.method).toBe('GET')
    const [url, init] = fetchImpl.mock.calls[1]
    expect(String(url)).toBe(`${testBaseUrl}/api/token/`)
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      name: 'my-key',
      group: 'codex-pro',
      remain_quota: 5_000_000,
      unlimited_quota: false,
      expired_time: 1900000000,
    })
  })

  it('rejects a name over the 50-char server cap without touching the network', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    await expect(client.createKey({
      name: 'x'.repeat(51),
      group: 'default',
      remainQuota: 0,
      unlimitedQuota: true,
      expiredTime: -1,
    }))
      .rejects.toThrow('密钥名称过长，中文最多 16 个字，英文和数字最多 50 个。')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('counts the name cap in UTF-8 bytes as the server does, so a 17-character Chinese name never reaches it', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    const input = { group: 'default', remainQuota: 0, unlimitedQuota: true, expiredTime: -1 }
    await expect(client.createKey({ ...input, name: '星'.repeat(17) })).rejects.toThrow('密钥名称过长，中文最多 16 个字，英文和数字最多 50 个。')
    await expect(client.updateKey({ ...input, id: 7, name: '星'.repeat(17) })).rejects.toThrow('密钥名称过长，中文最多 16 个字，英文和数字最多 50 个。')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects an unavailable group after the preflight without sending POST /api/token/', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(usableGroupsResponse())

    await expect(client.createKey({
      name: 'blocked-key',
      group: 'not-open',
      remainQuota: 0,
      unlimitedQuota: true,
      expiredTime: -1,
    })).rejects.toThrow('当前账号不可使用分组「not-open」')

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(String(fetchImpl.mock.calls[0][0])).toBe(`${testBaseUrl}/api/user/self/groups`)
  })
})

describe('changeKeyQuota', () => {
  const input = { id: 42, remainQuota: 125, unlimitedQuota: false }
  const fields = { name: ' 现在的名字 ', expired_time: -1, model_limits_enabled: true,
    model_limits: 'model-1', allow_ips: '192.0.2.1', group: 'other', cross_group_retry: true }
  const record = { ...fields, id: 42, status: 4, remain_quota: 0, unlimited_quota: false, key: 'masked' }
  const reply = (data: unknown) => jsonResponse({ success: true, data })
  const updated = { ...record, remain_quota: input.remainQuota }
  async function prepare() {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const writes = () => fetchImpl.mock.calls.filter(([, init]) => init?.method === 'PUT')
      .map(([url, init]) => [new URL(String(url)).search, JSON.parse(String(init?.body))])
    return { fetchImpl, client, change: client.changeKeyQuota!, writes }
  }

  it('keeps pre-write network failures distinguishable from an uncertain PUT, with the cause for diagnostics', async () => {
    const { fetchImpl, change, writes } = await prepare()
    const failure = new Error('read failed')
    fetchImpl.mockRejectedValueOnce(failure).mockResolvedValueOnce(failureResponse('unavailable', 503))
    const error = await change(input, vi.fn()).catch((cause: unknown) => cause)
    expect(error).toHaveProperty('cause', failure)
    expect(error).toBeInstanceOf(KeyQuotaReadError)
    await expect(change(input, vi.fn())).rejects.toMatchObject({ cause: { reason: 'serviceUnavailable' } })
    expect(writes()).toEqual([])
  })

  it('allows the pre-write GET to refresh once while never retrying a PUT', async () => {
    const { fetchImpl, change, writes } = await prepare()
    fetchImpl.mockResolvedValueOnce(refreshRejectedResponse()).mockResolvedValueOnce(reply({ access_token: 'refreshed' }))
      .mockResolvedValueOnce(reply(record)).mockResolvedValueOnce(refreshRejectedResponse())
    await expect(change(input, vi.fn())).resolves.toBe('unconfirmed')
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET', 'PUT'])
    expect(writes()).toHaveLength(1)
  })

  it('reports a read failure without signing out if the quota GET is refused again after refresh', async () => {
    const { fetchImpl, client, change, writes } = await prepare()
    fetchImpl.mockResolvedValueOnce(refreshRejectedResponse()).mockResolvedValueOnce(reply({ access_token: 'refreshed' }))
      .mockResolvedValueOnce(refreshRejectedResponse())
    const error = await change(input, vi.fn()).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(KeyQuotaReadError)
    expect(error).toMatchObject({
      message: '暂时无法读取额度，尚未修改，请稍后重试',
      cause: { message: readRefusedAfterRefreshMessage },
    })
    expect(requestDiagnosticsOf(error instanceof KeyQuotaReadError ? error.cause : null)).toMatchObject({ status: 401 })
    expect(client.isAuthenticated()).toBe(true)
    expect(fetchImpl.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
      ['GET', '/api/token/42'], ['POST', '/api/user/auth/refresh'], ['GET', '/api/token/42'],
    ])
    expect(writes()).toEqual([])
  })

  it('keeps a rejected refresh and a changed session distinct from quota read failures', async () => {
    const { fetchImpl, client, change, writes } = await prepare()
    fetchImpl.mockResolvedValueOnce(refreshRejectedResponse()).mockResolvedValueOnce(refreshRejectedResponse())
    await expect(change(input, vi.fn())).rejects.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(false)
    expect(writes()).toEqual([])

    const switched = await prepare()
    switched.fetchImpl.mockResolvedValueOnce(refreshRejectedResponse()).mockResolvedValueOnce(reply({ access_token: 'refreshed' }))
      .mockImplementationOnce(async () => {
        switched.client.logout()
        return refreshRejectedResponse()
      })
    await expect(switched.change(input, vi.fn())).rejects.toBeInstanceOf(NewApiSessionChangedError)
    expect(switched.writes()).toEqual([])
  })

  it('preserves the network failure when a pre-write 401 needs a refresh but cannot reach the service', async () => {
    const { fetchImpl, change, writes } = await prepare()
    const failure = new NewApiNetworkError('offline')
    fetchImpl.mockResolvedValueOnce(refreshRejectedResponse()).mockRejectedValueOnce(failure)
    await expect(change(input, vi.fn())).rejects.toMatchObject({ name: 'KeyQuotaReadError', cause: failure })
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST'])
    expect(writes()).toEqual([])
  })

  it('refuses a missing success flag or an explicit rejection before writing', async () => {
    const { fetchImpl, change, writes } = await prepare()
    fetchImpl.mockResolvedValueOnce(jsonResponse({ data: record })).mockResolvedValueOnce(failureResponse('refused'))
    await expect(change(input, vi.fn())).resolves.toBe('refused')
    await expect(change(input, vi.fn())).resolves.toBe('refused')
    expect(writes()).toEqual([])
  })

  it.each([1, 125])('confirms an exact concurrent spend of %i units without sending the usage counter back', async (spent) => {
    const { fetchImpl, change, writes } = await prepare()
    const before = { ...record, status: 1, used_quota: 500 }
    for (const data of [before, {}, { ...before, remain_quota: 125 - spent, used_quota: 500 + spent }]) {
      fetchImpl.mockResolvedValueOnce(reply(data))
    }
    await expect(change(input, vi.fn())).resolves.toBe('saved')
    expect(writes()).toEqual([['', { ...fields, id: 42, remain_quota: 125, unlimited_quota: false }]])
  })

  it('never enables or reports recovery when verified concurrent usage leaves no quota', async () => {
    for (const status of [1, 4]) {
      const { fetchImpl, change, writes } = await prepare()
      for (const data of [{ ...record, used_quota: 0 }, {}, { ...record, status, used_quota: 125 }]) fetchImpl.mockResolvedValueOnce(reply(data))
      await expect(change(input, vi.fn())).resolves.toBe('saved')
      expect(writes()).toHaveLength(1)
    }
  })

  it('requires matching units, owner, overwrite fields and valid counters before accepting a reduced balance', async () => {
    for (const patch of [{ used_quota: undefined }, { used_quota: '105' }, { used_quota: 104 }, { used_quota: 106 },
      { used_quota: 95 }, { remain_quota: 130 }, { remain_quota: -1, used_quota: 226 }, { unlimited_quota: true },
      { user_id: 99 }, { id: 99 }, { group: 'different' }, { status: 9 }, { model_limits: null }]) {
      const { fetchImpl, change, writes } = await prepare()
      for (const data of [{ ...record, used_quota: 100 }, {}, { ...record, remain_quota: 120, used_quota: 105, ...patch }]) {
        fetchImpl.mockResolvedValueOnce(reply(data))
      }
      await expect(change(input, vi.fn())).resolves.toBe('unconfirmed')
      expect(writes()).toHaveLength(1)
    }
  })

  it('does not invent the initial usage counter or round an unsafe counter into an exact spend', async () => {
    for (const used_quota of [undefined, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
      const { fetchImpl, change, writes } = await prepare()
      for (const data of [{ ...record, used_quota }, {}, { ...record, remain_quota: 124, used_quota: (used_quota ?? 0) + 1 }]) {
        fetchImpl.mockResolvedValueOnce(reply(data))
      }
      await expect(change(input, vi.fn())).resolves.toBe('unconfirmed')
      expect(writes()).toHaveLength(1)
    }
  })

  it('requires proof of additional spending between the quota and enable readbacks', async () => {
    for (const used_quota of [102, 103]) {
      const { fetchImpl, change, writes } = await prepare()
      for (const data of [{ ...record, used_quota: 100 }, {}, { ...updated, used_quota: 102 }, {},
        { ...updated, status: 1, used_quota, remain_quota: 124 }]) fetchImpl.mockResolvedValueOnce(reply(data))
      await expect(change(input, vi.fn())).resolves.toBe(used_quota === 103 ? 'enabled' : 'needs-enable')
      expect(writes()).toHaveLength(2)
    }
  })

  it('preserves the latest overwrite fields verbatim and verifies each write before reporting recovery', async () => {
    const { fetchImpl, change, writes } = await prepare()
    for (const data of [record, {}, updated, {}, { ...updated, status: 1 }]) fetchImpl.mockResolvedValueOnce(reply(data))
    await expect(change(input, vi.fn())).resolves.toBe('enabled')
    expect(fetchImpl.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
      ['GET', '/api/token/42'], ['PUT', '/api/token/'], ['GET', '/api/token/42'],
      ['PUT', '/api/token/'], ['GET', '/api/token/42'],
    ])
    expect(writes()).toEqual([
      ['', { ...fields, id: 42, remain_quota: 125, unlimited_quota: false }],
      ['?status_only=true', { id: 42, status: 1 }],
    ])
  })

  it('changes to explicit unlimited without erasing units, an empty group or nullable IP settings', async () => {
    const { fetchImpl, change, writes } = await prepare()
    const before = { ...record, status: 2, remain_quota: 17, group: '', allow_ips: null }
    for (const data of [before, {}, { ...before, unlimited_quota: true }]) fetchImpl.mockResolvedValueOnce(reply(data))
    await expect(change({ id: 42, remainQuota: 0, unlimitedQuota: true }, vi.fn())).resolves.toBe('saved')
    expect(writes()).toEqual([['', { ...fields, id: 42, group: '', allow_ips: null, remain_quota: 17, unlimited_quota: true }]])
  })

  it.each([[1, 1, -1], [2, 2, -1], [3, 3, -1], [4, 2, -1], [4, 3, -1], [4, 4, 1]])(
    'never enables on status %i → %i with expiry %i when not eligible', async (from, to, expiry) => {
      const { fetchImpl, change, writes } = await prepare()
      for (const data of [{ ...record, status: from, expired_time: expiry }, {}, { ...updated, status: to, expired_time: expiry }]) {
        fetchImpl.mockResolvedValueOnce(reply(data))
      }
      await expect(change(input, vi.fn())).resolves.toBe('saved')
      expect(writes()).toHaveLength(1)
    },
  )

  it('requires the right record, complete preservation fields and integral, positive finite units', async () => {
    const { fetchImpl, change, writes } = await prepare()
    for (const patch of [{ id: 0 }, { remainQuota: 1.5 }, { remainQuota: 0 }, { remainQuota: Infinity }, { unlimitedQuota: true }]) {
      await expect(change({ ...input, ...patch }, vi.fn())).resolves.toBe('refused')
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    for (const patch of [{ id: 9 }, { name: null }, { status: 0 }, { allow_ips: undefined }, { expired_time: null },
      { group: null }, { model_limits: null }, { cross_group_retry: undefined }, { unlimited_quota: null }]) {
      fetchImpl.mockResolvedValueOnce(reply({ ...record, ...patch }))
      await expect(change(input, vi.fn())).resolves.toBe('refused')
    }
    expect(writes()).toEqual([])
  })

  it('does not repeat the write or enable on a lost reply, a mismatched readback or a late 401', async () => {
    for (const after of [[], [reply({}), reply(record)], [reply({}), new Response('', { status: 401 })]]) {
      const { fetchImpl, change, writes } = await prepare()
      fetchImpl.mockResolvedValueOnce(reply(record))
      for (const response of after) fetchImpl.mockResolvedValueOnce(response)
      fetchImpl.mockRejectedValue(new Error('lost'))
      await expect(change(input, vi.fn())).resolves.toBe('unconfirmed')
      expect(writes()).toHaveLength(1)
    }
  })

  it('distinguishes a refused edit from a confirmed edit with recovery still pending', async () => {
    for (const edit of [true, false]) {
      const { fetchImpl, change, writes } = await prepare()
      for (const data of edit ? [record, {}, updated] : [record]) fetchImpl.mockResolvedValueOnce(reply(data))
      fetchImpl.mockResolvedValueOnce(jsonResponse({ success: false, message: 'refused' }))
      await expect(change(input, vi.fn())).resolves.toBe(edit ? 'needs-enable' : 'refused')
      expect(writes()).toHaveLength(edit ? 2 : 1)
    }
  })

  it('checks the caller’s account again before the quota write and before enabling', async () => {
    for (const afterEdit of [false, true]) {
      const { fetchImpl, change, writes } = await prepare()
      let current = true
      if (afterEdit) fetchImpl.mockResolvedValueOnce(reply(record)).mockResolvedValueOnce(reply({}))
      fetchImpl.mockImplementationOnce(async () => { current = false; return reply(afterEdit ? updated : record) })
      await expect(change(input, () => { if (!current) throw new Error('stale') })).rejects.toThrow('stale')
      expect(writes()).toHaveLength(afterEdit ? 1 : 0)
    }
  })
})

describe('updateKey', () => {
  it('reads the current record first and sends back every overwrite-list field it does not edit', async () => {
    // rc.24's UpdateToken overwrites model_limits/allow_ips/group/... wholesale
    // from the request -- the read-modify-write below is what keeps a simple
    // rename from wiping them (see updateKey's own doc comment).
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(usableGroupsResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: {
        id: 42,
        name: 'old-name',
        key: 'sk-MASKED',
        status: 1,
        remain_quota: 123,
        unlimited_quota: false,
        model_limits_enabled: true,
        model_limits: 'claude-3,gpt-4',
        allow_ips: '1.2.3.4',
        group: 'vip',
        cross_group_retry: true,
      },
    }))
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))

    await client.updateKey({
      id: 42,
      name: 'new-name',
      group: 'codex-pro',
      remainQuota: 999,
      unlimitedQuota: false,
      expiredTime: -1,
    })

    const [groupsUrl, groupsInit] = fetchImpl.mock.calls[0]
    expect(String(groupsUrl)).toBe(`${testBaseUrl}/api/user/self/groups`)
    expect(groupsInit?.method).toBe('GET')
    const [getUrl, getInit] = fetchImpl.mock.calls[1]
    expect(String(getUrl)).toBe(`${testBaseUrl}/api/token/42`)
    expect(getInit?.method).toBe('GET')
    const [putUrl, putInit] = fetchImpl.mock.calls[2]
    expect(String(putUrl)).toBe(`${testBaseUrl}/api/token/`)
    expect(putInit?.method).toBe('PUT')
    const body = JSON.parse(String(putInit?.body)) as Record<string, unknown>
    expect(body).toEqual({
      id: 42,
      name: 'new-name',
      expired_time: -1,
      remain_quota: 999,
      unlimited_quota: false,
      model_limits_enabled: true,
      model_limits: 'claude-3,gpt-4',
      allow_ips: '1.2.3.4',
      group: 'codex-pro',
      cross_group_retry: false,
    })
    // I3: the masked key fragment from the GET must never ride the PUT body.
    expect(Object.keys(body)).not.toContain('key')
  })

  it('keeps the existing remain_quota when switching to unlimited', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(usableGroupsResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: {
        id: 7,
        name: 'k',
        key: 'sk-abcd**********1234',
        status: 1,
        remain_quota: 555,
        unlimited_quota: false,
        model_limits_enabled: false,
        model_limits: '',
        allow_ips: null,
        group: 'default',
        cross_group_retry: false,
      },
    }))
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))

    await client.updateKey({
      id: 7,
      name: 'k',
      group: 'default',
      remainQuota: 0,
      unlimitedQuota: true,
      expiredTime: -1,
    })

    const body = JSON.parse(String(fetchImpl.mock.calls[2][1]?.body)) as Record<string, unknown>
    expect(body.unlimited_quota).toBe(true)
    expect(body.remain_quota).toBe(555)
  })

  it('does not send PUT when the current detail is missing an overwrite-list field', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(usableGroupsResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: {
        id: 42,
        remain_quota: 100,
        model_limits_enabled: false,
        model_limits: '',
        allow_ips: '',
        // cross_group_retry is intentionally absent.
      },
    }))

    await expect(client.updateKey({
      id: 42,
      name: 'new-name',
      group: 'default',
      remainQuota: 100,
      unlimitedQuota: false,
      expiredTime: -1,
    })).rejects.toThrow('密钥详情数据不完整，已取消更新')

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
  })

  it('writes one tool key\'s limit in quota units, then clears it back to unlimited', async () => {
    const managed = {
      id: 42, name: managedCliKeyProfiles.codex.keyName, maskedKey: 'sk-••••••••0042', group: 'codex-pro',
      status: 1, remainQuota: 0, unlimitedQuota: true, usedQuota: 1_000_000,
      createdAt: '2026-09-01T00:00:00.000Z', expiredAt: null, accessedAt: null,
    }
    const codex = () => resolveManagedCliKeyLimits([managed], 500_000, 'solov').find((limit) => limit.provider === 'codex')!
    const detail = (remainQuota: number, unlimited: boolean) => jsonResponse({
      success: true, message: '', data: { id: 42, name: managed.name, key: 'sk-MASKED', status: 1,
        remain_quota: remainQuota, unlimited_quota: unlimited, model_limits_enabled: false, model_limits: '',
        allow_ips: null, group: 'codex-pro', cross_group_retry: false },
    })
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(usableGroupsResponse())
    fetchImpl.mockResolvedValueOnce(detail(0, true))
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))
    await client.updateKey(buildManagedCliKeyLimitUpdate(codex(), 20, 500_000, 'solov'))
    const capped = JSON.parse(String(fetchImpl.mock.calls[2][1]?.body)) as Record<string, unknown>
    expect(capped).toMatchObject({ id: 42, name: managed.name, group: 'codex-pro',
      remain_quota: 10_000_000, unlimited_quota: false, expired_time: -1 })

    fetchImpl.mockClear()
    fetchImpl.mockResolvedValueOnce(usableGroupsResponse())
    fetchImpl.mockResolvedValueOnce(detail(10_000_000, false))
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))
    await client.updateKey(buildManagedCliKeyLimitUpdate({ ...codex(), unlimited: false, remaining: 20 }, null, 500_000, 'solov'))
    const cleared = JSON.parse(String(fetchImpl.mock.calls[2][1]?.body)) as Record<string, unknown>
    expect(cleared).toMatchObject({ unlimited_quota: true })
  })

  it('passes a refused tool limit back to the caller instead of reporting success', async () => {
    const managed = {
      id: 42, name: managedCliKeyProfiles.claude.keyName, maskedKey: 'sk-••••••••0042', group: 'codex-pro',
      status: 1, remainQuota: 0, unlimitedQuota: true, usedQuota: 0,
      createdAt: '2026-09-01T00:00:00.000Z', expiredAt: null, accessedAt: null,
    }
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(usableGroupsResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true, message: '', data: { id: 42, name: managed.name, key: 'sk-MASKED', status: 1,
        remain_quota: 0, unlimited_quota: true, model_limits_enabled: false, model_limits: '',
        allow_ips: null, group: 'codex-pro', cross_group_retry: false },
    }))
    fetchImpl.mockResolvedValueOnce(failureResponse('额度超出账户余额'))
    const claude = resolveManagedCliKeyLimits([managed], 500_000, 'solov')[0]
    await expect(client.updateKey(buildManagedCliKeyLimitUpdate(claude, 20, 500_000, 'solov')))
      .rejects.toThrow('额度超出账户余额')
  })

  it('rejects a non-positive id without touching the network', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    await expect(client.updateKey({
      id: 0,
      name: 'k',
      group: 'default',
      remainQuota: 0,
      unlimitedQuota: true,
      expiredTime: -1,
    }))
      .rejects.toThrow('密钥 ID 格式错误')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('disableKey', () => {
  it('sends one status-only request after checking the current login and never repeats a lost write', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const current = vi.fn()
    fetchImpl.mockClear()
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))
    await client.disableKey!(42, current)
    expect(current).toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/token/?status_only=true`)
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(String(init?.body))).toEqual({ id: 42, status: 2 })
    fetchImpl.mockClear()
    fetchImpl.mockRejectedValueOnce(new Error('offline'))
    await expect(client.disableKey!(42, current)).rejects.toThrow()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('does not send a disable request with a stale login or invalid id', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    await expect(client.disableKey!(42, () => { throw new Error('stale') })).rejects.toThrow('stale')
    for (const invalid of [0, 1.1, Number.MAX_SAFE_INTEGER + 1]) await expect(client.disableKey!(invalid, vi.fn())).rejects.toThrow()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('enableKey', () => {
  // GET /api/token/:id's record (controller/token.go GetToken), trimmed to the
  // fields enableKey reads plus the masked key it must never resend.
  function tokenDetail(fields: Record<string, unknown>): Response {
    return jsonResponse({
      success: true,
      message: '',
      data: {
        id: 42,
        name: 'yoyo-GPT',
        key: 'sk-abcd**********1234',
        status: 2,
        expired_time: -1,
        remain_quota: 0,
        unlimited_quota: true,
        group: 'GPT',
        ...fields,
      },
    })
  }
  const nowSeconds = () => Math.floor(Date.now() / 1_000)

  it('reads the key, then sends the web\'s status-only enable with nothing but the id and status', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    fetchImpl.mockResolvedValueOnce(tokenDetail({ status: 2 }))
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))

    await client.enableKey(42)

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const [getUrl, getInit] = fetchImpl.mock.calls[0]
    expect(String(getUrl)).toBe(`${testBaseUrl}/api/token/42`)
    expect(getInit?.method).toBe('GET')
    const [putUrl, putInit] = fetchImpl.mock.calls[1]
    expect(String(putUrl)).toBe(`${testBaseUrl}/api/token/?status_only=true`)
    expect(putInit?.method).toBe('PUT')
    // status_only copies only status (UpdateToken, rc.44/rc.51); the masked key
    // from the GET must never ride along (I3).
    expect(JSON.parse(String(putInit?.body))).toEqual({ id: 42, status: 1 })
  })

  it('enables an expired or used-up key once its expiry or quota has been changed', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    fetchImpl
      .mockResolvedValueOnce(tokenDetail({ id: 42, status: 3, expired_time: nowSeconds() + 86_400 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))
      .mockResolvedValueOnce(tokenDetail({ id: 43, status: 4, unlimited_quota: false, remain_quota: 500_000 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '' }))

    await client.enableKey(42)
    await client.enableKey(43)

    const puts = fetchImpl.mock.calls.filter(([, init]) => init?.method === 'PUT')
    expect(puts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ id: 42, status: 1 }, { id: 43, status: 1 }])
  })

  it('stops with what to change first when the key is past its expiry, whatever its status says', async () => {
    // The server only refuses status 3; a disabled (status 2) key past its
    // expiry would be switched on and flipped straight back on first use.
    for (const status of [1, 2, 3]) {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockClear()
      fetchImpl.mockResolvedValueOnce(tokenDetail({ status, expired_time: nowSeconds() - 60 }))

      await expect(client.enableKey(42)).rejects.toThrow(accountKeyEnableExpiredMessage)
      expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
    }
    expect(accountKeyEnableExpiredMessage).toBe('该密钥已过到期时间。请先点击该行右侧的「⋯」，选择「编辑」延后到期时间，再点击「启用」。')
  })

  it('stops with what to change first when a capped key has no quota left, whatever its status says', async () => {
    for (const status of [1, 2, 4]) {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockClear()
      fetchImpl.mockResolvedValueOnce(tokenDetail({ status, unlimited_quota: false, remain_quota: 0 }))

      await expect(client.enableKey(42)).rejects.toThrow(accountKeyEnableUsedUpMessage)
      expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
    }
    expect(accountKeyEnableUsedUpMessage).toBe('该密钥的额度已用完。请先点击该行右侧的「⋯」，选择「编辑」调高额度或改为「不限额度」，再点击「启用」。')
  })

  it('rejects negative remaining quota even if the key is still marked enabled', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(tokenDetail({ status: 1, unlimited_quota: false, remain_quota: -1 }))
    await expect(client.enableKey(42)).rejects.toThrow(accountKeyEnableUsedUpMessage)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('leaves an already enabled key alone', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    fetchImpl.mockResolvedValueOnce(tokenDetail({ status: 1 }))

    await expect(client.enableKey(42)).resolves.toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('does not send the enable when the key detail lacks a field it has to check', async () => {
    for (const missing of ['status', 'expired_time', 'remain_quota', 'unlimited_quota']) {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockClear()
      fetchImpl.mockResolvedValueOnce(tokenDetail({ [missing]: null }))

      await expect(client.enableKey(42)).rejects.toThrow('未能获取该密钥的当前状态，暂未启用。请稍后重试。')
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })

  it('passes the server\'s own refusal through in Chinese', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()
    fetchImpl.mockResolvedValueOnce(tokenDetail({ status: 2 }))
    // rc.43+ envelopes carry the i18n key next to the English sentence (common.ApiErrorT).
    const refusal = 'Token quota is exhausted and cannot be enabled. Please modify the remaining quota or set it to unlimited'
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: false, message: refusal, message_key: refusal }))

    await expect(client.enableKey(42)).rejects.toThrow('令牌可用额度已用尽，无法启用')
  })

  it('rejects a non-positive id without touching the network', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockClear()

    await expect(client.enableKey(0)).rejects.toThrow('密钥 ID 格式错误')
    await expect(client.enableKey(1.5)).rejects.toThrow('密钥 ID 格式错误')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

// POST /api/verify's success envelope on rc.40 (service/security_verification.go
// SecurityProof, written by controller/secure_verification.go UniversalVerify).
function proofResponse(proofToken = 'proof-token-1'): Response {
  return jsonResponse({
    success: true,
    message: '',
    data: { proof_token: proofToken, expires_at: 1_790_000_000, method: 'password', scope: 'account.password.change' },
  })
}

// A password change as rc.40 -- the version xm.solov.cc runs since 2026-10 --
// handles it, from controller/user.go UpdateSelf, middleware/
// secure_verification.go RequireSecurityProof, controller/secure_verification.go
// UniversalVerify + writeSecurityOperationError and service/
// security_verification.go: POST /api/verify trades the current password for a
// one-time proof, and PUT /api/user/self refuses to change anything without it
// in X-Security-Proof. An account with two-factor login may only prove itself
// with that second factor, never with its password.
function rc40PasswordServer(options: { password: string; twoFactor?: boolean }) {
  let password = options.password
  let issued = 0
  const unspent = new Set<string>()
  const fetchImpl = vi.fn<NewApiFetch>(async (input, init = {}) => {
    const pathname = new URL(String(input)).pathname
    const headers = (init.headers ?? {}) as Record<string, string>
    const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
    if (pathname === '/api/verify' && init.method === 'POST') {
      if (body.scope !== 'account.password.change') {
        return jsonResponse({ success: false, code: 'SECURITY_PROOF_SCOPE_MISMATCH', message: 'Verification does not match this action.' })
      }
      if (body.method !== 'password' || options.twoFactor) {
        return jsonResponse({ success: false, code: 'SECURITY_PROOF_METHOD_MISMATCH', message: 'This verification method is not allowed for this action.' })
      }
      if (body.password !== password) {
        return jsonResponse({ success: false, code: 'SECURITY_VERIFICATION_FAILED', message: 'Verification failed. Please try again.' })
      }
      issued += 1
      unspent.add(`proof-${issued}`)
      return proofResponse(`proof-${issued}`)
    }
    if (pathname === '/api/user/self' && init.method === 'PUT') {
      const proof = headers['X-Security-Proof']
      if (!proof) return jsonResponse({ success: false, code: 'SECURITY_PROOF_REQUIRED', message: '需要安全验证' }, { status: 403 })
      if (!unspent.delete(proof)) return jsonResponse({ success: false, code: 'SECURITY_PROOF_INVALID', message: '安全验证状态无效' }, { status: 403 })
      if (body.original_password !== password) {
        return jsonResponse({ success: false, code: 'CURRENT_PASSWORD_INVALID', message: 'Current password is incorrect.' })
      }
      password = String(body.password)
      return jsonResponse({
        success: true,
        message: '',
        data: { access_token: 'rotated-access-token', token_type: 'Bearer', access_expires_at: null, session: {}, has_password: true, notification_warning: false },
      })
    }
    throw new Error(`Unexpected rc.40 fixture request: ${init.method ?? 'GET'} ${pathname}`)
  })
  return { fetchImpl, password: () => password }
}

function requestsTo(fetchImpl: ReturnType<typeof vi.fn<NewApiFetch>>, pathname: string, method: string) {
  return fetchImpl.mock.calls.filter(([url, init]) => new URL(String(url)).pathname === pathname && init?.method === method)
}

describe('changePassword', () => {
  it('requires login before it can be called', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.changePassword({ originalPassword: 'old12345', newPassword: 'new12345' }))
      .rejects.toThrow('请先登录星芒账号')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects an empty original or new password before making a network call', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)

    await expect(client.changePassword({ originalPassword: '', newPassword: 'new12345' }))
      .rejects.toThrow('请输入原密码')
    await expect(client.changePassword({ originalPassword: 'old12345', newPassword: '' }))
      .rejects.toThrow('请输入新密码')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('changes the password on an rc.40 server, which refuses a change that carries no security proof', async () => {
    const server = rc40PasswordServer({ password: 'old-password-1' })
    const client = await authenticatedClient(server.fetchImpl)

    await expect(client.changePassword({ originalPassword: 'old-password-1', newPassword: 'new-password-2' }))
      .resolves.toEqual({ changed: true })

    expect(server.password()).toBe('new-password-2')
  })

  it('proves the original password through POST /api/verify, then spends that proof on PUT /api/user/self', async () => {
    const server = rc40PasswordServer({ password: 'old-password-1' })
    const client = await authenticatedClient(server.fetchImpl)

    await client.changePassword({ originalPassword: 'old-password-1', newPassword: 'new-password-2' })

    const [[verifyUrl, verifyInit], [changeUrl, changeInit]] = server.fetchImpl.mock.calls
    expect(String(verifyUrl)).toBe(`${testBaseUrl}/api/verify`)
    expect(verifyInit?.method).toBe('POST')
    expect(JSON.parse(String(verifyInit?.body))).toEqual({ method: 'password', scope: 'account.password.change', password: 'old-password-1' })
    expect((verifyInit?.headers as Record<string, string>).Authorization).toBe('Bearer test-access-token-abc')
    expect(String(changeUrl)).toBe(`${testBaseUrl}/api/user/self`)
    expect(changeInit?.method).toBe('PUT')
    expect(JSON.parse(String(changeInit?.body))).toEqual({ password: 'new-password-2', original_password: 'old-password-1' })
    const changeHeaders = changeInit?.headers as Record<string, string>
    expect(changeHeaders['X-Security-Proof']).toBe('proof-1')
    expect(changeHeaders.Authorization).toBe('Bearer test-access-token-abc')
    expect(server.fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('asks for a fresh proof every time, since rc.40 accepts each one only once', async () => {
    const server = rc40PasswordServer({ password: 'old-password-1' })
    const client = await authenticatedClient(server.fetchImpl)

    await client.changePassword({ originalPassword: 'old-password-1', newPassword: 'new-password-2' })
    await client.changePassword({ originalPassword: 'new-password-2', newPassword: 'new-password-3' })

    expect(server.password()).toBe('new-password-3')
    expect(requestsTo(server.fetchImpl, '/api/verify', 'POST')).toHaveLength(2)
    const proofs = requestsTo(server.fetchImpl, '/api/user/self', 'PUT')
      .map(([, init]) => (init?.headers as Record<string, string>)['X-Security-Proof'])
    expect(proofs).toEqual(['proof-1', 'proof-2'])
  })

  it('says the original password is wrong when the security check turns it down, without sending the new one', async () => {
    const server = rc40PasswordServer({ password: 'old-password-1' })
    const client = await authenticatedClient(server.fetchImpl)

    const failure = client.changePassword({ originalPassword: 'wrong-password', newPassword: 'new-password-2' })

    await expect(failure).rejects.toThrow(/^原密码错误$/)
    const error = await failure.catch((reason: unknown) => reason)
    expect(matchAccountErrorMessage(error)).toBe('原密码错误，请重新输入')
    // The log still names what the server answered (三线路 7b).
    expect(requestDiagnosticsOf(error)).toEqual({ status: 200 })
    expect(requestsTo(server.fetchImpl, '/api/user/self', 'PUT')).toHaveLength(0)
    expect(server.password()).toBe('old-password-1')
  })

  it('also reads CURRENT_PASSWORD_INVALID from the change itself as a wrong original password', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(proofResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: false, code: 'CURRENT_PASSWORD_INVALID', message: 'Current password is incorrect.' }))

    await expect(client.changePassword({ originalPassword: 'old-password-1', newPassword: 'new-password-2' }))
      .rejects.toThrow(/^原密码错误$/)
  })

  it('passes on the refusal for an account that must verify with its second factor, without sending the change', async () => {
    const server = rc40PasswordServer({ password: 'old-password-1', twoFactor: true })
    const client = await authenticatedClient(server.fetchImpl)

    await expect(client.changePassword({ originalPassword: 'old-password-1', newPassword: 'new-password-2' }))
      .rejects.toThrow('This verification method is not allowed for this action.')
    expect(requestsTo(server.fetchImpl, '/api/user/self', 'PUT')).toHaveLength(0)
    expect(server.password()).toBe('old-password-1')
  })

  it('leaves the server to refuse the change when the security check hands back no proof', async () => {
    const server = rc40PasswordServer({ password: 'old-password-1' })
    const client = await authenticatedClient(server.fetchImpl)
    server.fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: null }))

    await expect(client.changePassword({ originalPassword: 'old-password-1', newPassword: 'new-password-2' }))
      .rejects.toThrow(/^需要安全验证$/)
    const [[, changeInit]] = requestsTo(server.fetchImpl, '/api/user/self', 'PUT')
    expect(changeInit?.headers).not.toHaveProperty('X-Security-Proof')
    expect(server.password()).toBe('old-password-1')
  })

  it('adopts the fresh access token in place so the very next call uses it without a re-login', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(proofResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: { access_token: 'rotated-access-token', token_type: 'Bearer', access_expires_at: null, session: {} },
    }))
    await client.changePassword({ originalPassword: 'old-password-1', newPassword: 'new-password-2' })

    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userDetailData() }))
    await client.getProfile()

    const [, init] = fetchImpl.mock.calls[2]
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer rotated-access-token')
    expect(headers).not.toHaveProperty('X-Security-Proof')
  })

  it('still resolves successfully when the response carries no usable bundle, without touching the existing access token', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(proofResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: null }))

    await expect(client.changePassword({ originalPassword: 'old-password-1', newPassword: 'new-password-2' }))
      .resolves.toEqual({ changed: true })

    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userDetailData() }))
    await client.getProfile()
    const [, init] = fetchImpl.mock.calls[2]
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer test-access-token-abc')
  })

  it('surfaces the server-reported failure message from the change itself', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(proofResponse())
    fetchImpl.mockResolvedValueOnce(failureResponse('原密码错误'))

    await expect(client.changePassword({ originalPassword: 'wrong-password', newPassword: 'new-password-2' }))
      .rejects.toThrow('原密码错误')
  })

  it('redacts both plaintext passwords and the proof from an echoed failure message (I13)', async () => {
    const originalPassword = 'super-secret-original-pw'
    const newPassword = 'super-secret-new-pw'
    const proofToken = 'super-secret-proof-token'
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(proofResponse(proofToken))
    fetchImpl.mockResolvedValueOnce(failureResponse(`rejected: ${originalPassword} / ${newPassword} / ${proofToken} invalid`))

    let message = ''
    try {
      await client.changePassword({ originalPassword, newPassword })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('[REDACTED]')
    expect(message).not.toContain(originalPassword)
    expect(message).not.toContain(newPassword)
    expect(message).not.toContain(proofToken)
  })

  it('redacts the original password from an echoed security-check failure (I13)', async () => {
    const originalPassword = 'super-secret-original-pw'
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(failureResponse(`check rejected: ${originalPassword}`))

    const failure = client.changePassword({ originalPassword, newPassword: 'new-password-2' })

    await expect(failure).rejects.toThrow('[REDACTED]')
    await expect(failure).rejects.not.toThrow(originalPassword)
  })

  it('clears the session and throws a typed error on a 401 response', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(failureResponse('登录状态已失效', 401))
    fetchImpl.mockResolvedValueOnce(refreshRejectedResponse())

    await expect(client.changePassword({ originalPassword: 'old-password-1', newPassword: 'new-password-2' }))
      .rejects.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(false)
  })

  // N6: 记住密码 follows these reports (ipc/handlers/account.ts). A failed call
  // must not read as "the password is unchanged" once the change went out.
  describe('reporting where the change stands', () => {
    const input = { originalPassword: 'old-password-1', newPassword: 'new-password-2' }
    const refreshedResponse = () => jsonResponse({ success: true, message: '', data: { access_token: 'refreshed-token', access_expires_at: null } })
    const connectionReset = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) })

    async function changeAnswered(answer: () => Response | Error) {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockResolvedValueOnce(proofResponse())
      fetchImpl.mockImplementationOnce(async () => {
        const reply = answer()
        if (reply instanceof Error) throw reply
        return reply
      })
      const outcomes: string[] = []
      const failure = await client.changePassword(input, (outcome) => outcomes.push(outcome)).then(() => null, (error: unknown) => error)
      return { outcomes, failure, puts: requestsTo(fetchImpl, '/api/user/self', 'PUT').length }
    }

    it('reports unconfirmed while the change is out, then changed once the server stores it', async () => {
      const server = rc40PasswordServer({ password: 'old-password-1' })
      const client = await authenticatedClient(server.fetchImpl)
      const outcomes: string[] = []

      await client.changePassword(input, (outcome) => outcomes.push(outcome))

      expect(outcomes).toEqual(['unconfirmed', 'changed'])
    })

    it('reports nothing when the change never went out', async () => {
      const server = rc40PasswordServer({ password: 'old-password-1' })
      const refused = await authenticatedClient(server.fetchImpl)
      const outcomes: string[] = []
      await expect(refused.changePassword({ ...input, originalPassword: 'wrong-password' }, (outcome) => outcomes.push(outcome))).rejects.toThrow(/^原密码错误$/)

      const fetchImpl = vi.fn<NewApiFetch>()
      const unreachable = await authenticatedClient(fetchImpl)
      fetchImpl.mockRejectedValueOnce(connectionReset())
      await expect(unreachable.changePassword(input, (outcome) => outcomes.push(outcome))).rejects.toThrow()

      expect(outcomes).toEqual([])
      expect(requestsTo(fetchImpl, '/api/user/self', 'PUT')).toHaveLength(0)
    })

    it.each([
      ['a wrong current password', () => jsonResponse({ success: false, code: 'CURRENT_PASSWORD_INVALID', message: 'Current password is incorrect.' })],
      ['the password policy', () => jsonResponse({ success: false, code: 'PASSWORD_POLICY_REJECTED', message: 'password too short' })],
      ['a spent proof', () => jsonResponse({ success: false, code: 'SECURITY_PROOF_INVALID', message: '安全验证状态无效' }, { status: 403 })],
      ['a code-less refusal', () => failureResponse('Invalid parameters')],
      ['the rate limiter', () => new Response(null, { status: 429 })],
    ])('reports refused when the server turns the change down before storing it: %s', async (_name, answer) => {
      const { outcomes, failure } = await changeAnswered(answer)

      expect(failure).toBeInstanceOf(Error)
      expect(outcomes).toEqual(['unconfirmed', 'refused'])
    })

    it.each([
      ['a connection reset', connectionReset],
      ['a timeout', () => new DOMException('aborted', 'AbortError')],
      ['a gateway error page', () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })],
      ['a gateway timeout', () => new Response(null, { status: 504 })],
      ['a failure after the store', () => jsonResponse({ success: false, code: 'AUTH_INTERNAL_ERROR', message: 'Internal Server Error' }, { status: 500 })],
      ['a page that is not the server\'s JSON', () => new Response('<html>portal</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
    ])('leaves the change unconfirmed, and does not send it again, after %s', async (_name, answer) => {
      const { outcomes, failure, puts } = await changeAnswered(answer)

      expect(failure).toBeInstanceOf(Error)
      expect(outcomes).toEqual(['unconfirmed'])
      expect(puts).toBe(1)
    })

    it('keeps it unconfirmed when the retry after a 401 is turned down, since the first attempt may have landed', async () => {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl
        .mockResolvedValueOnce(proofResponse('proof-1'))
        // What writeAuthSessionError sends when AdvanceCurrentSessionToUserVersion fails after the store.
        .mockResolvedValueOnce(jsonResponse({ success: false, code: 'AUTH_SESSION_REVOKED', message: 'Unauthorized' }, { status: 401 }))
        .mockResolvedValueOnce(refreshedResponse())
        .mockResolvedValueOnce(proofResponse('proof-2'))
        .mockResolvedValueOnce(jsonResponse({ success: false, code: 'CURRENT_PASSWORD_INVALID', message: 'Current password is incorrect.' }))
      const outcomes: string[] = []

      await expect(client.changePassword(input, (outcome) => outcomes.push(outcome))).rejects.toThrow(/^原密码错误$/)

      expect(outcomes).toEqual(['unconfirmed', 'unconfirmed'])
      expect(requestsTo(fetchImpl, '/api/user/self', 'PUT')).toHaveLength(2)
    })

    it('reports changed when the retry after a 401 is stored', async () => {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl
        .mockResolvedValueOnce(proofResponse('proof-1'))
        .mockResolvedValueOnce(jsonResponse({ success: false, code: 'AUTH_TOKEN_EXPIRED', message: 'Unauthorized' }, { status: 401 }))
        .mockResolvedValueOnce(refreshedResponse())
        .mockResolvedValueOnce(proofResponse('proof-2'))
        .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { access_token: 'rotated-access-token', access_expires_at: null } }))
      const outcomes: string[] = []

      await expect(client.changePassword(input, (outcome) => outcomes.push(outcome))).resolves.toEqual({ changed: true })

      expect(outcomes).toEqual(['unconfirmed', 'unconfirmed', 'changed'])
    })
  })
})

describe('provisionCliKey with a used-up per-key cap', () => {
  const name = managedCliKeyProfiles.claude.keyName
  const capped = { id: 7, name, group: 'codex-pro', status: 4, remain_quota: 0, unlimited_quota: false, expired_time: -1 }

  it('recognizes only a capped, used-up key under this exact name and group', () => {
    expect(hasExhaustedCappedCliKey([capped], [name], 'codex-pro')).toBe(true)
    expect(hasExhaustedCappedCliKey([{ ...capped, status: 1 }], [name], 'codex-pro')).toBe(true)
    expect(hasExhaustedCappedCliKey([{ ...capped, unlimited_quota: true }], [name], 'codex-pro')).toBe(false)
    expect(hasExhaustedCappedCliKey([{ ...capped, status: 2 }], [name], 'codex-pro')).toBe(false)
    expect(hasExhaustedCappedCliKey([{ ...capped, status: 1, remain_quota: 10 }], [name], 'codex-pro')).toBe(false)
    expect(hasExhaustedCappedCliKey([capped], ['someone-else'], 'codex-pro')).toBe(false)
    expect(hasExhaustedCappedCliKey([capped], [name], 'vip')).toBe(false)
  })

  it('counts only used-up caps newer than the key that would be reused', () => {
    expect(hasExhaustedCappedCliKey([capped], [name], 'codex-pro', 6)).toBe(true)
    expect(hasExhaustedCappedCliKey([capped], [name], 'codex-pro', 8)).toBe(false)
    expect(hasExhaustedCappedCliKey([{ ...capped, id: 'broken' }], [name], 'codex-pro', 8)).toBe(true)
  })

  it('does not fall back to an older unlimited key under the same name when the newer cap is used up', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const olderUnlimited = { ...capped, id: 5, status: 1, remain_quota: 0, unlimited_quota: true }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [olderUnlimited, capped] } }))

    await expect(client.provisionCliKey({ name, group: 'codex-pro' })).rejects.toThrow('该工具的额度已用完')
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('refuses to create a fresh unlimited key and never sends POST /api/token/', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const other = { id: 9, name: 'hand-made', group: 'codex-pro', status: 1, remain_quota: 0, unlimited_quota: true, expired_time: -1 }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [capped, other] } }))

    await expect(client.provisionCliKey({ name, group: 'codex-pro' })).rejects.toThrow('该工具的额度已用完')
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('still reuses a usable key under the same name', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const raised = { ...capped, id: 8, status: 1, remain_quota: 500 }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [capped, raised] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-raised-cap-value' } }))

    await expect(client.provisionCliKey({ name, group: 'codex-pro' })).resolves.toEqual({ id: 8, name, key: 'sk-raised-cap-value' })
  })
  it('creates a capped replacement when asked for a fresh key, ignoring the used-up cap and unlimited siblings', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const other = { id: 9, name: 'hand-made', group: 'codex-pro', status: 1, remain_quota: 0, unlimited_quota: true, expired_time: -1 }
    const created = { id: 12, name: 'tester-codex-pro', group: 'codex-pro', status: 1, remain_quota: 500, unlimited_quota: false, expired_time: -1 }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [capped, other] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 3, items: [capped, created, other] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-capped-replacement' } }))

    await expect(client.provisionCliKey({
      name, group: 'codex-pro', fresh: true, unlimitedQuota: false, remainQuota: 500, expiredTime: -1,
    })).resolves.toEqual({ id: 12, name: 'tester-codex-pro', key: 'sk-capped-replacement' })
    const create = fetchImpl.mock.calls.find(([, init]) => init?.method === 'POST' && !String(init.body).includes('"key"'))
    expect(JSON.parse(String(create?.[1]?.body))).toEqual({
      name: 'tester-codex-pro', group: 'codex-pro', remain_quota: 500, unlimited_quota: false, expired_time: -1,
    })
  })

  it('holds a used-up cap on a key issued under the username-group name', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 1, items: [{ ...capped, name: 'tester-codex-pro' }] } }))

    await expect(client.provisionCliKey({ name, group: 'codex-pro' })).rejects.toThrow('该工具的额度已用完')
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  // 同一分组里谁新签都叫「用户名-分组」（AI 对话那边也是），新的一把同名 Key 说明不了是用户自己放开了上限。
  it('does not let a newer username-group key lift a used-up cap under the old name', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const newer = { ...capped, id: 8, name: 'tester-codex-pro', status: 1, remain_quota: 0, unlimited_quota: true }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [capped, newer] } }))

    await expect(client.provisionCliKey({ name, group: 'codex-pro' })).rejects.toThrow('该工具的额度已用完')
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })
})

// 0.2.24 深查 D3：工具那把 Key 在网页上停用了、到期了，以前会悄悄换一把不限额、永不过期的新 Key，
// 客户设的到期日和停用等于没设。被删掉、分组改名的照旧换新（#1074）。
describe('provisionCliKey with a tool key stopped on the web', () => {
  const name = managedCliKeyProfiles.codex.keyName
  const names = [name, 'tester-codex-pro']
  const now = 1_800_000_000
  const enabled = { id: 7, name: 'tester-codex-pro', group: 'codex-pro', status: 1, remain_quota: 0, unlimited_quota: true, expired_time: -1 }
  const disabled = { ...enabled, status: 2 }

  function listing(items: unknown[]): Response {
    return jsonResponse({ success: true, message: '', data: { total: items.length, items } })
  }

  it('recognizes a disabled or expired key under this name and group', () => {
    expect(hasStoppedCliKey([disabled], names, 'codex-pro', 0, now)).toBe(true)
    expect(hasStoppedCliKey([{ ...enabled, status: 3 }], names, 'codex-pro', 0, now)).toBe(true)
    expect(hasStoppedCliKey([{ ...disabled, name }], names, 'codex-pro', 0, now)).toBe(true)
    // 到期了、服务端还没来得及把状态改成「已过期」的，同样算。
    expect(hasStoppedCliKey([{ ...enabled, expired_time: now }], names, 'codex-pro', 0, now)).toBe(true)
    expect(hasStoppedCliKey([{ ...enabled, expired_time: now + 60 }], names, 'codex-pro', 0, now)).toBe(false)
    expect(hasStoppedCliKey([enabled], names, 'codex-pro', 0, now)).toBe(false)
    // 额度用完归 hasExhaustedCappedCliKey 管，说的是另一句话。
    expect(hasStoppedCliKey([{ ...enabled, status: 4, unlimited_quota: false }], names, 'codex-pro', 0, now)).toBe(false)
    expect(hasStoppedCliKey([disabled], ['someone-else'], 'codex-pro', 0, now)).toBe(false)
    expect(hasStoppedCliKey([disabled], names, 'vip', 0, now)).toBe(false)
  })

  it('counts only stopped keys newer than the key that would be reused', () => {
    expect(hasStoppedCliKey([disabled], names, 'codex-pro', 6, now)).toBe(true)
    expect(hasStoppedCliKey([disabled], names, 'codex-pro', 7, now)).toBe(false)
    expect(hasStoppedCliKey([{ ...disabled, id: 'broken' }], names, 'codex-pro', 8, now)).toBe(true)
  })

  it.each([
    ['disabled', { status: 2 }],
    ['marked expired', { status: 3, expired_time: 1_700_000_000 }],
    ['past its expiry', { expired_time: 1_700_000_000 }],
  ])('stops with the decided sentence instead of signing a new key when the tool key is %s', async (_label, change) => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(listing([{ ...enabled, ...change }]))

    await expect(client.provisionCliKey({ name, group: 'codex-pro' })).rejects.toThrow(managedKeyStoppedMessage)
    expect(managedKeyStoppedMessage).toBe('该工具的密钥已停用或到期，软件不会自动更换新密钥。请在「个人中心 › 密钥管理」中找到该密钥并点击「启用」，或将其撤销后重试。')
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('does not fall back to an older usable key of the same tool', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(listing([{ ...enabled, id: 5, name }, disabled]))

    await expect(client.provisionCliKey({ name, group: 'codex-pro' })).rejects.toThrow(managedKeyStoppedMessage)
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('reuses a usable key newer than the stopped one', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(listing([disabled, { ...enabled, id: 8 }]))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-newer-usable-value' } }))

    await expect(client.provisionCliKey({ name, group: 'codex-pro' }))
      .resolves.toEqual({ id: 8, name: 'tester-codex-pro', key: 'sk-newer-usable-value' })
    expect(String(fetchImpl.mock.calls[2][0])).toBe(`${testBaseUrl}/api/token/8/key`)
  })

  it('still signs a key when the stopped one was left behind in another group', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const old = { ...disabled, group: 'vip' }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(listing([old]))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(listing([old, { ...enabled, id: 9 }]))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-moved-group-value' } }))

    await expect(client.provisionCliKey({ name, group: 'codex-pro' }))
      .resolves.toEqual({ id: 9, name: 'tester-codex-pro', key: 'sk-moved-group-value' })
  })

  it('leaves the replacement of a key the user revoked alone', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const created = { ...enabled, id: 12, expired_time: 1_900_000_000 }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(listing([disabled]))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(listing([disabled, created]))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-revoked-replacement' } }))

    await expect(client.provisionCliKey({
      name, group: 'codex-pro', fresh: true, unlimitedQuota: true, remainQuota: 0, expiredTime: 1_900_000_000,
    })).resolves.toEqual({ id: 12, name: 'tester-codex-pro', key: 'sk-revoked-replacement' })
  })

  it('still issues a chat key when only another group has a disabled chat key', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const stoppedChat = { ...disabled, id: 6, name: 'tester-codex-pro-对话', group: 'vip' }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(listing([stoppedChat]))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(listing([stoppedChat, { ...enabled, id: 10, name: 'tester-codex-pro-对话' }]))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-chat-value' } }))

    await expect(client.provisionCliKey({ name: 'xingmang-chat-abc', group: 'codex-pro', purpose: 'chat' }))
      .resolves.toEqual({ id: 10, name: 'tester-codex-pro-对话', key: 'sk-chat-value' })
  })

  it.each(['tester-codex-pro-对话', 'xingmang-chat-older', 'xingmang-chat'])(
    'does not create an unlimited replacement for disabled chat key %s with no local cache', async (keyName) => {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl.mockResolvedValueOnce(usableGroupsResponse()).mockResolvedValueOnce(listing([
        { ...disabled, name: keyName, unlimited_quota: false, remain_quota: 20 },
        { ...enabled, id: 10 },
      ])).mockResolvedValueOnce(failureResponse('Unexpected key creation'))
      const result = await client.provisionCliKey({ name: 'xingmang-chat-abc', group: 'codex-pro', purpose: 'chat' })
        .catch((error: unknown) => error)
      expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET'])
      expect(result).toMatchObject({ name: 'ChatKeyDisabledError', message: '对话用的 API Key 被你停用了' })
    },
  )

  it('never falls back past a newer disabled chat key, with random inputs', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1_000_000 }), fc.boolean(), fc.boolean(),
      async (id, legacy, reversed) => {
        const fetchImpl = vi.fn<NewApiFetch>()
        const client = await authenticatedClient(fetchImpl)
        const names = ['tester-codex-pro-对话', 'xingmang-chat-older']
        if (legacy) names.reverse()
        const items = [{ ...enabled, id, name: names[0] }, { ...disabled, id: id + 1, name: names[1] }]
        fetchImpl.mockResolvedValueOnce(usableGroupsResponse()).mockResolvedValueOnce(listing(reversed ? items.reverse() : items))
          .mockResolvedValueOnce(failureResponse('Unexpected key reveal'))
        const result = await client.provisionCliKey({ name: 'xingmang-chat-abc', group: 'codex-pro', purpose: 'chat' })
          .catch((error: unknown) => error)
        expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET'])
        expect(result).toMatchObject({ name: 'ChatKeyDisabledError', message: '对话用的 API Key 被你停用了' })
      }))
  })

  it('reuses a newer chat key despite older disabled chat keys and unrelated disabled keys', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const active = { ...enabled, id: 8, name: 'tester-codex-pro-对话' }
    fetchImpl.mockResolvedValueOnce(usableGroupsResponse()).mockResolvedValueOnce(listing([
      { ...disabled, name: 'xingmang-chat-old' }, active,
      { ...disabled, id: 9 }, { ...disabled, id: 10, name: 'xingmang-chat-other', group: 'vip' },
      { ...disabled, id: 11, name: 'xingmang-chatter' },
    ])).mockResolvedValueOnce(jsonResponse({ success: true, data: { key: 'sk-chat-value' } }))
    await expect(client.provisionCliKey({ name: 'xingmang-chat-abc', group: 'codex-pro', purpose: 'chat' }))
      .resolves.toEqual({ id: 8, name: active.name, key: 'sk-chat-value' })
    expect(String(fetchImpl.mock.calls[2][0])).toBe(`${testBaseUrl}/api/token/8/key`)
  })
})

describe('provisionCliKey naming', () => {
  it('names a key created in a group after the account username and that group', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 0, items: [] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [
        { id: 3, name: managedCliKeyProfiles.codex.keyName, group: 'vip', status: 2 },
        { id: 4, name: 'tester-codex-pro', group: 'codex-pro', status: 1 },
      ] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-named-value' } }))

    await expect(client.provisionCliKey({ name: managedCliKeyProfiles.codex.keyName, group: 'codex-pro' }))
      .resolves.toEqual({ id: 4, name: 'tester-codex-pro', key: 'sk-named-value' })
    const create = fetchImpl.mock.calls.find(([, init]) => init?.method === 'POST' && !String(init.body).includes('"key"'))
    expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({ name: 'tester-codex-pro', group: 'codex-pro' })
    expect(String(fetchImpl.mock.calls[4][0])).toBe(`${testBaseUrl}/api/token/4/key`)
  })

  it('names an AI chat key apart from the tool keys in the same group', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 0, items: [] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 1, items: [{ id: 5, name: 'tester-codex-pro-对话', group: 'codex-pro', status: 1 }] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-chat-value' } }))

    await expect(client.provisionCliKey({ name: 'xingmang-chat-abc', group: 'codex-pro', purpose: 'chat' }))
      .resolves.toEqual({ id: 5, name: 'tester-codex-pro-对话', key: 'sk-chat-value' })
    const create = fetchImpl.mock.calls.find(([, init]) => init?.method === 'POST' && !String(init.body).includes('"key"'))
    expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({ name: 'tester-codex-pro-对话', group: 'codex-pro' })
  })

  // 两边额度互不牵连：工具的上限用完不拦对话，对话自己那把的上限由 chat-credential-coordinator.ts 认。
  it('does not stop an AI chat key on a used-up cap of a tool or chat key in the same group', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const usedUp = { status: 4, remain_quota: 0, unlimited_quota: false, expired_time: -1, group: 'codex-pro' }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [
        { ...usedUp, id: 3, name: 'tester-codex-pro' },
        { ...usedUp, id: 4, name: 'tester-codex-pro-对话' },
      ] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 1, items: [{ id: 9, name: 'tester-codex-pro-对话', group: 'codex-pro', status: 1 }] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-chat-new' } }))

    await expect(client.provisionCliKey({ name: 'xingmang-chat-abc', group: 'codex-pro', purpose: 'chat' }))
      .resolves.toEqual({ id: 9, name: 'tester-codex-pro-对话', key: 'sk-chat-new' })
  })

  it('keeps a tool cap even when a newer AI chat key sits in the same group', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [
        { id: 3, name: 'tester-codex-pro', group: 'codex-pro', status: 4, remain_quota: 0, unlimited_quota: false, expired_time: -1 },
        { id: 9, name: 'tester-codex-pro-对话', group: 'codex-pro', status: 1, remain_quota: 0, unlimited_quota: true, expired_time: -1 },
      ] } }))

    await expect(client.provisionCliKey({ name: managedCliKeyProfiles.codex.keyName, group: 'codex-pro' })).rejects.toThrow('该工具的额度已用完')
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

  it('keeps the name a key already carries when it is reused', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const older = { id: 6, name: managedCliKeyProfiles.codex.keyName, group: 'codex-pro', status: 1, remain_quota: 0, unlimited_quota: true, expired_time: -1 }
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 1, items: [older] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-older-value' } }))

    await expect(client.provisionCliKey({ name: managedCliKeyProfiles.codex.keyName, group: 'codex-pro' }))
      .resolves.toEqual({ id: 6, name: managedCliKeyProfiles.codex.keyName, key: 'sk-older-value' })
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST' && String(init.body ?? '').includes('"name"'))).toBe(false)
  })
})

// 对话和命令行工具各用各的 Key：以前只按分组挑，对话一开就拿到同组 Codex 那把，两边额度互相连累（#1077）。
describe('provisionCliKey reuse stays on its own side', () => {
  const usable = { group: 'codex-pro', status: 1, remain_quota: 0, unlimited_quota: true, expired_time: -1 }

  it('tells AI chat key names apart from tool key names', () => {
    expect(isChatKeyName('tester-codex-pro-对话', 'tester', 'codex-pro')).toBe(true)
    expect(isChatKeyName('xingmang-chat-mvbyybt3-be1d5adce5a6', 'tester', 'codex-pro')).toBe(true)
    expect(isChatKeyName('xingmang-chat', 'tester', 'codex-pro')).toBe(true)
    expect(isChatKeyName('tester-codex-pro', 'tester', 'codex-pro')).toBe(false)
    expect(isChatKeyName('tester-vip-对话', 'tester', 'codex-pro')).toBe(false)
    expect(isChatKeyName(managedCliKeyProfiles.codex.keyName, 'tester', 'codex-pro')).toBe(false)
    expect(isChatKeyName('xingmang-chatter', 'tester', 'codex-pro')).toBe(false)
  })

  // 分组名很长时「-对话」会被 50 字节截掉，跟工具那把撞名；撞了就不算对话的名字。
  it('never takes a tool key name for a chat key name when a long group cuts off the suffix', () => {
    const group = 'g'.repeat(43)
    const tool = buildAccountKeyName('tester', group)
    expect(buildAccountKeyName('tester', group, '对话')).toBe(tool)
    expect(isChatKeyName(tool!, 'tester', group)).toBe(false)
  })

  it('falls back to its random name when a long group would cut the chat suffix off', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const group = 'g'.repeat(43)
    const tool = { ...usable, group, id: 3, name: buildAccountKeyName('tester', group) }
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { [group]: { desc: '长分组', ratio: 1 } } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 1, items: [tool] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [
        tool, { ...usable, group, id: 5, name: 'xingmang-chat-abc' },
      ] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-chat-long-group' } }))

    await expect(client.provisionCliKey({ name: 'xingmang-chat-abc', group, purpose: 'chat' }))
      .resolves.toEqual({ id: 5, name: 'xingmang-chat-abc', key: 'sk-chat-long-group' })
  })

  it('takes over only names the caller accepts and skips keys limited to some models or IPs', () => {
    const records = [
      { ...usable, id: 4, name: 'tester-codex-pro' },
      { ...usable, id: 7, name: 'tester-codex-pro', model_limits_enabled: true, model_limits: 'gpt-5.4' },
      { ...usable, id: 8, name: 'tester-codex-pro', allow_ips: '203.0.113.7' },
      { ...usable, id: 9, name: 'hand-made' },
    ]
    const tool = (name: string) => name === 'tester-codex-pro'
    expect(findNewestUsableCliKeyByGroup(records, 'codex-pro', tool)).toEqual({ id: 4, name: 'tester-codex-pro' })
    expect(findNewestUsableCliKeyByGroup([{ ...records[2], allow_ips: ' ' }], 'codex-pro', tool)).toEqual({ id: 8, name: 'tester-codex-pro' })
    expect(findNewestUsableCliKeyByGroup([{ ...records[1], model_limits_enabled: false }], 'codex-pro', tool)).toEqual({ id: 7, name: 'tester-codex-pro' })
    expect(findNewestUsableCliKeyByGroup(records, 'codex-pro', () => false)).toBeNull()
  })

  it('issues an AI chat its own key instead of the tool key of the same group', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const tools = [
      { ...usable, id: 3, name: managedCliKeyProfiles.codex.keyName },
      { ...usable, id: 4, name: 'tester-codex-pro' },
    ]
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: tools } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 3, items: [
        ...tools, { ...usable, id: 5, name: 'tester-codex-pro-对话' },
      ] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-chat-own' } }))

    await expect(client.provisionCliKey({ name: 'xingmang-chat-abc', group: 'codex-pro', purpose: 'chat' }))
      .resolves.toEqual({ id: 5, name: 'tester-codex-pro-对话', key: 'sk-chat-own' })
    expect(String(fetchImpl.mock.calls[4][0])).toBe(`${testBaseUrl}/api/token/5/key`)
  })

  it.each(['tester-codex-pro-对话', 'xingmang-chat-mvbyybt3-be1d5adce5a6'])('lets an AI chat reuse its own earlier key %s', async (name) => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [
        { ...usable, id: 6, name },
        { ...usable, id: 9, name: 'tester-codex-pro' },
      ] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-chat-earlier' } }))

    await expect(client.provisionCliKey({ name: 'xingmang-chat-abc', group: 'codex-pro', purpose: 'chat' }))
      .resolves.toEqual({ id: 6, name, key: 'sk-chat-earlier' })
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'POST' && String(init.body ?? '').includes('"name"'))).toBe(false)
  })

  it('never hands a tool the AI chat key or a key the user made on the web', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const others = [
      { ...usable, id: 8, name: 'xingmang-chat-abc' },
      { ...usable, id: 9, name: 'tester-codex-pro-对话' },
      { ...usable, id: 10, name: '给同事的' },
    ]
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 3, items: others } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 4, items: [
        ...others, { ...usable, id: 11, name: 'tester-codex-pro' },
      ] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-tool-own' } }))

    await expect(client.provisionCliKey({ name: managedCliKeyProfiles.codex.keyName, group: 'codex-pro' }))
      .resolves.toEqual({ id: 11, name: 'tester-codex-pro', key: 'sk-tool-own' })
  })

  it.each([managedCliKeyProfiles.codex.keyName, 'tester-codex-pro', 'xingmang-desktop-l8x2k-0123456789ab'])(
    'lets a tool reuse its own earlier key %s',
    async (name) => {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl
        .mockResolvedValueOnce(usableGroupsResponse())
        .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [
          { ...usable, id: 6, name },
          { ...usable, id: 9, name: 'tester-codex-pro-对话' },
        ] } }))
        .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-tool-earlier' } }))

      await expect(client.provisionCliKey({ name: managedCliKeyProfiles.codex.keyName, group: 'codex-pro' }))
        .resolves.toEqual({ id: 6, name, key: 'sk-tool-earlier' })
    },
  )

  // 工具设了上限还没用完时，以前缓存一丢就会去复用同组更新、不限额的对话那把，等于绕过了上限。
  it('keeps a tool on its own capped key rather than a newer unlimited AI chat key', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { total: 2, items: [
        { ...usable, id: 3, name: 'tester-codex-pro', unlimited_quota: false, remain_quota: 300 },
        { ...usable, id: 9, name: 'tester-codex-pro-对话' },
      ] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-tool-capped' } }))

    await expect(client.provisionCliKey({ name: managedCliKeyProfiles.codex.keyName, group: 'codex-pro' }))
      .resolves.toEqual({ id: 3, name: 'tester-codex-pro', key: 'sk-tool-capped' })
  })
})

// 0.2.24 深查 R1：取明文跟登录共用按 IP 的严格限流，画图技能每次开机都取一次。本机加密缓存里已经知道
// 明文的那把，服务端这次挑出来复用的又正好是它、掩码也对得上，就直接用缓存的，不再取。
describe('provisionCliKey with plaintexts this machine already holds', () => {
  const usable = { group: 'codex-pro', status: 1, remain_quota: 0, unlimited_quota: true, expired_time: -1 }
  const secret = 'sk-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefWXYZ'
  const mask = 'AbCd**********WXYZ'

  function listing(items: unknown[]): Response {
    return jsonResponse({ success: true, message: '', data: { total: items.length, items } })
  }

  it('checks a cached plaintext against the mask of the very record it was picked for', () => {
    const match = { id: 6, name: 'tester-codex-pro' }
    const records = [{ ...usable, ...match, key: mask }]
    expect(knownCliKeyForRecord(records, match, [{ id: 6, key: secret }])).toBe(secret)
    // 列表里带不带 sk- 前缀都认。
    expect(knownCliKeyForRecord([{ ...records[0], key: `sk-${mask}` }], match, [{ id: 6, key: secret }])).toBe(secret)
    expect(knownCliKeyForRecord(records, match, [{ id: 7, key: secret }])).toBeNull()
    expect(knownCliKeyForRecord(records, match, [{ id: 6, key: 'sk-AbCd-0000-0000-0000-0000-XYZW' }])).toBeNull()
    expect(knownCliKeyForRecord(records, match, [{ id: 6, key: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefWXYZ' }])).toBeNull()
    expect(knownCliKeyForRecord([{ ...records[0], key: '' }], match, [{ id: 6, key: secret }])).toBeNull()
    expect(knownCliKeyForRecord([{ ...records[0], key: 'AbCd****WXYZ' }], match, [{ id: 6, key: secret }])).toBeNull()
    expect(knownCliKeyForRecord([{ ...records[0], id: 9 }], match, [{ id: 6, key: secret }])).toBeNull()
    expect(knownCliKeyForRecord(records, match, undefined)).toBeNull()
  })

  it('hands back the cached plaintext of the key it picks without revealing it again', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(listing([
        { ...usable, id: 6, name: 'tester-codex-pro', key: mask },
        { ...usable, id: 9, name: 'tester-codex-pro-对话', key: 'Zzzz**********zzzz' },
      ]))

    await expect(client.provisionCliKey({
      name: managedCliKeyProfiles.codex.keyName,
      group: 'codex-pro',
      knownKeys: [{ id: 3, key: 'sk-other-tool-secret-123456' }, { id: 6, key: secret }],
    })).resolves.toEqual({ id: 6, name: 'tester-codex-pro', key: secret })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls.some(([url]) => /\/api\/token\/\d+\/key$/.test(String(url)))).toBe(false)
  })

  it('reveals again when the key it picks is not the cached one or does not match its mask', async () => {
    for (const knownKeys of [
      // 网页上停用、删掉或换了新的：服务端挑的是另一把。
      [{ id: 5, key: secret }],
      // 编号碰巧一样，明文却不是这把（另一个站的、缓存坏了）。
      [{ id: 6, key: 'sk-QqQqEfGhIjKlMnOpQrStUvWxYz0123456789abcdefQqQq' }],
    ]) {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl)
      fetchImpl
        .mockResolvedValueOnce(usableGroupsResponse())
        .mockResolvedValueOnce(listing([{ ...usable, id: 6, name: 'tester-codex-pro', key: mask }]))
        .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-revealed-again' } }))

      await expect(client.provisionCliKey({ name: managedCliKeyProfiles.codex.keyName, group: 'codex-pro', knownKeys }))
        .resolves.toEqual({ id: 6, name: 'tester-codex-pro', key: 'sk-revealed-again' })
      expect(String(fetchImpl.mock.calls[2][0])).toBe(`${testBaseUrl}/api/token/6/key`)
    }
  })

  it('still stops at a used-up cap and still creates a fresh key when asked, whatever it knows', async () => {
    const capped = vi.fn<NewApiFetch>()
    const cappedClient = await authenticatedClient(capped)
    capped
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(listing([
        { ...usable, id: 4, name: 'tester-codex-pro', unlimited_quota: false, remain_quota: 0, key: 'Cccc**********cccc' },
        { ...usable, id: 3, name: 'tester-codex-pro', key: mask },
      ]))
    await expect(cappedClient.provisionCliKey({
      name: managedCliKeyProfiles.codex.keyName,
      group: 'codex-pro',
      knownKeys: [{ id: 3, key: secret }],
    })).rejects.toThrow('该工具的额度已用完')

    const fresh = vi.fn<NewApiFetch>()
    const freshClient = await authenticatedClient(fresh)
    fresh
      .mockResolvedValueOnce(usableGroupsResponse())
      .mockResolvedValueOnce(listing([{ ...usable, id: 6, name: 'tester-codex-pro', key: mask }]))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(listing([
        { ...usable, id: 6, name: 'tester-codex-pro', key: mask },
        { ...usable, id: 8, name: 'tester-codex-pro', key: 'Ffff**********ffff' },
      ]))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-fresh-secret' } }))
    await expect(freshClient.provisionCliKey({
      name: managedCliKeyProfiles.codex.keyName,
      group: 'codex-pro',
      fresh: true,
      knownKeys: [{ id: 6, key: secret }],
    })).resolves.toEqual({ id: 8, name: 'tester-codex-pro', key: 'sk-fresh-secret' })
  })
})

describe('provisionCliKey (create -> list -> reveal three-call flow)', () => {
  it('creates, looks up by name, and reveals the plaintext key in order', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)

    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockImplementationOnce(async () => {
        const createdName = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body)).name as string
        return jsonResponse({ success: true, message: '', data: [{ id: 99, name: createdName }] })
      })
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-plaintext-value' } }))

    const result = await client.provisionCliKey()

    expect(result.id).toBe(99)
    expect(result.key).toBe('sk-plaintext-value')
    expect(result.name).toMatch(/^xingmang-desktop-/)

    expect(fetchImpl).toHaveBeenCalledTimes(3)
    const [createUrl, createInit] = fetchImpl.mock.calls[0]
    expect(String(createUrl)).toBe(`${testBaseUrl}/api/token/`)
    expect(createInit?.method).toBe('POST')
    const [listUrl, listInit] = fetchImpl.mock.calls[1]
    expect(String(listUrl)).toBe(`${testBaseUrl}/api/token/?p=1&page_size=100`)
    expect(listInit?.method).toBe('GET')
    const [keyUrl, keyInit] = fetchImpl.mock.calls[2]
    expect(String(keyUrl)).toBe(`${testBaseUrl}/api/token/99/key`)
    expect(keyInit?.method).toBe('POST')

    for (const [, init] of fetchImpl.mock.calls) {
      const headers = init?.headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer test-access-token-abc')
      expect(headers['New-Api-User']).toBe('42')
    }
  })

  it('honors explicit name/quota overrides in the create request body', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: [{ id: 1, name: 'my-custom-name' }] }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: { key: 'sk-x' } }))

    await client.provisionCliKey({ name: 'my-custom-name', unlimitedQuota: false, remainQuota: 12_345, expiredTime: 999 })

    const body = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body))
    expect(body).toEqual({ name: 'my-custom-name', remain_quota: 12_345, unlimited_quota: false, expired_time: 999 })
  })

  it('fails the whole flow if the create call is rejected', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(failureResponse('已达到 Key 数量上限'))

    await expect(client.provisionCliKey()).rejects.toThrow('已达到 Key 数量上限')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('asks the caller to retry if the freshly created token cannot be found by name', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: [{ id: 1, name: 'someone-elses-key' }] }))

    await expect(client.provisionCliKey()).rejects.toThrow('未能定位新记录')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('fails clearly if the reveal-key step returns no usable key', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: true }))
      .mockImplementationOnce(async () => {
        const createdName = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body)).name as string
        return jsonResponse({ success: true, message: '', data: [{ id: 7, name: createdName }] })
      })
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: {} }))

    await expect(client.provisionCliKey()).rejects.toThrow('明文读取失败')
  })
})

describe('refreshAccessToken', () => {
  it('replays the captured Set-Cookie value and rotates the access token', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: true,
      message: '',
      data: { access_token: 'rotated-token', access_expires_at: '2026-08-12T00:00:00.000Z' },
    }))

    await client.refreshAccessToken()

    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/user/auth/refresh`)
    expect((init?.headers as Record<string, string>).Cookie).toBe('refresh_token=cookie-value-1')

    fetchImpl.mockResolvedValueOnce(statusResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userData() }))
    await client.getBalance()
    // calls[0] is the refresh above; getBalance then fires status (calls[1])
    // and self (calls[2]) in parallel, in that construction order.
    const selfHeaders = fetchImpl.mock.calls[2][1]?.headers as Record<string, string>
    expect(selfHeaders.Authorization).toBe('Bearer rotated-token')
  })

  it('refuses to refresh when no cookie was ever captured', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    fetchImpl.mockResolvedValueOnce(loginResponse({}, []))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await client.login({ username: 'tester', password: 'x' })
    fetchImpl.mockClear()

    await expect(client.refreshAccessToken()).rejects.toThrow('没有可用的登录凭据')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('issueCodexStartupTicket', () => {
  const issuedTicket = 'a'.repeat(43)

  function ticketResponse(data: unknown = { ticket: issuedTicket, expires_in: 120 }): Response {
    return jsonResponse({ success: true, message: '', data })
  }

  function rotatedTokenResponse(): Response {
    return jsonResponse({ success: true, message: '', data: { access_token: 'rotated-token', access_expires_at: null } })
  }

  it('posts to the tunnel ticket path with the account auth headers', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(ticketResponse())

    await expect(client.issueCodexStartupTicket()).resolves.toEqual({ ticket: issuedTicket, expiresInSeconds: 120 })

    const [url, init] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe(`${testBaseUrl}/api/xingmang-tunnel/v1/ticket`)
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('manual')
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer test-access-token-abc')
    expect(headers['New-Api-User']).toBe('42')
  })

  it('refreshes an expired access token once and retries', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(failureResponse('登录状态已失效', 401))
      .mockResolvedValueOnce(rotatedTokenResponse())
      .mockResolvedValueOnce(ticketResponse())

    await expect(client.issueCodexStartupTicket()).resolves.toMatchObject({ ticket: issuedTicket })

    expect(String(fetchImpl.mock.calls[1][0])).toBe(`${testBaseUrl}/api/user/auth/refresh`)
    expect((fetchImpl.mock.calls[2][1]?.headers as Record<string, string>).Authorization).toBe('Bearer rotated-token')
  })

  // A broken tunnel service must only send Codex back to acceleration; it can
  // never be allowed to sign the customer out of the account.
  it('keeps the account signed in when the tunnel service keeps refusing', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(failureResponse('ticket refused', 401))
      .mockResolvedValueOnce(rotatedTokenResponse())
      .mockResolvedValueOnce(failureResponse('ticket refused', 401))

    const error = await client.issueCodexStartupTicket().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(NewApiAuthenticationError)
    expect((error as Error).message).toBe('Codex 中文启动凭证被拒绝')
    expect(client.isAuthenticated()).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('keeps the account signed in when the refresh itself is rejected', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(failureResponse('ticket refused', 401))
      .mockResolvedValueOnce(refreshRejectedResponse())

    await expect(client.issueCodexStartupTicket()).rejects.toThrow()
    expect(client.isAuthenticated()).toBe(true)
  })

  it('reports a site without the tunnel service as a plain failure', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    // What new-api answers for an /api path it does not know.
    fetchImpl.mockResolvedValueOnce(jsonResponse({ error: { message: 'Invalid URL (POST /api/xingmang-tunnel/v1/ticket)', type: 'invalid_request_error' } }, { status: 404 }))

    await expect(client.issueCodexStartupTicket()).rejects.toThrow('HTTP 404')
    expect(client.isAuthenticated()).toBe(true)
  })

  it('rejects a malformed ticket and never calls out when signed out', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(ticketResponse({ ticket: 'short', expires_in: 120 }))
    await expect(client.issueCodexStartupTicket()).rejects.toThrow('格式无效')

    const signedOut = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl: vi.fn<NewApiFetch>() })
    await expect(signedOut.issueCodexStartupTicket()).rejects.toThrow()
  })
})

describe('withServiceAuthorization', () => {
  function rotatedTokenResponse(): Response {
    return jsonResponse({ success: true, message: '', data: { access_token: 'rotated-token', access_expires_at: null } })
  }

  it('lends the account headers to one call without sending anything itself', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const seen: Array<Readonly<Record<string, string>>> = []
    await expect(client.withServiceAuthorization(async (headers) => { seen.push(headers); return 'issued' }, () => false)).resolves.toBe('issued')
    expect(seen).toEqual([{ Authorization: 'Bearer test-access-token-abc', 'New-Api-User': '42' }])
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('renews the access token once when the other service did not recognise it', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(rotatedTokenResponse())
    const seen: string[] = []
    const result = await client.withServiceAuthorization(async (headers) => {
      seen.push(headers.Authorization)
      return seen.length === 1 ? 'login-required' : 'issued'
    }, (value) => value === 'login-required')
    expect(result).toBe('issued')
    expect(seen).toEqual(['Bearer test-access-token-abc', 'Bearer rotated-token'])
    expect(String(fetchImpl.mock.calls[0][0])).toBe(`${testBaseUrl}/api/user/auth/refresh`)
  })

  it('hands back a second refusal and keeps the account signed in', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(rotatedTokenResponse())
    const call = vi.fn(async () => 'login-required')
    await expect(client.withServiceAuthorization(call, (value) => value === 'login-required')).resolves.toBe('login-required')
    expect(call).toHaveBeenCalledTimes(2)
    expect(client.isAuthenticated()).toBe(true)
  })

  it('keeps the account signed in when the renewal itself is refused', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(refreshRejectedResponse())
    await expect(client.withServiceAuthorization(async () => 'login-required', (value) => value === 'login-required')).rejects.toThrow()
    expect(client.isAuthenticated()).toBe(true)
  })

  it('lends nothing when signed out', async () => {
    const signedOut = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl: vi.fn<NewApiFetch>() })
    const call = vi.fn(async () => 'issued')
    await expect(signedOut.withServiceAuthorization(call, () => false)).rejects.toThrow()
    expect(call).not.toHaveBeenCalled()
  })
})

describe('parseCodexStartupTicket', () => {
  it('accepts a url-safe ticket with a short bounded lifetime', () => {
    expect(parseCodexStartupTicket({ ticket: 'A-b_'.repeat(10), expires_in: 600 })).toEqual({ ticket: 'A-b_'.repeat(10), expiresInSeconds: 600 })
  })

  it.each([
    null,
    'ticket',
    { ticket: 'a'.repeat(31), expires_in: 120 },
    { ticket: 'a'.repeat(129), expires_in: 120 },
    { ticket: `${'a'.repeat(40)} x`, expires_in: 120 },
    { ticket: 'a'.repeat(40), expires_in: 9 },
    { ticket: 'a'.repeat(40), expires_in: 601 },
    { ticket: 'a'.repeat(40), expires_in: 12.5 },
    { ticket: 'a'.repeat(40), expires_in: '120' },
    { ticket: 'a'.repeat(40) },
  ])('rejects %#', (payload) => {
    expect(() => parseCodexStartupTicket(payload)).toThrow('Codex 中文启动凭证格式无效')
  })
})

describe('silent 401 refresh-and-retry (withSession)', () => {
  it('refreshes once and transparently retries the whole call on a single 401', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(failureResponse('AuthVersion 已变化', 401))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        message: '',
        data: { access_token: 'rotated-token', access_expires_at: null },
      }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userData() }))

    const balance = await client.getBalance()

    expect(balance.quota).toBe(1_000_000)
    expect(client.isAuthenticated()).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    // call order: status, self (401), refresh, self (retry); the retry reuses the status read
    const [refreshUrl] = fetchImpl.mock.calls[2]
    expect(String(refreshUrl)).toBe(`${testBaseUrl}/api/user/auth/refresh`)
    const retriedSelfHeaders = fetchImpl.mock.calls[3][1]?.headers as Record<string, string>
    expect(retriedSelfHeaders.Authorization).toBe('Bearer rotated-token')
  })

  it('attempts exactly one refresh, then clears the session and surfaces the original 401 when the refresh endpoint rejects the cookie', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(failureResponse('AuthVersion 已变化', 401))
      .mockResolvedValueOnce(jsonResponse({ success: false, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }))

    const error = await client.getBalance().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(NewApiAuthenticationError)
    expect((error as Error).message).toBe('AuthVersion 已变化')
    expect(client.isAuthenticated()).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(String(fetchImpl.mock.calls[2][0])).toBe(`${testBaseUrl}/api/user/auth/refresh`)
  })

  // The access token lives 15 minutes, so this refresh runs all day. Before
  // this, a network blip here signed the user out and removed the account.
  it('keeps the session and surfaces the refresh failure itself when the refresh call cannot reach the server', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(failureResponse('AuthVersion 已变化', 401))
      .mockRejectedValueOnce(new TypeError('network down'))

    const error = await client.getBalance().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(TypeError)
    expect(error).not.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('keeps the session when the refresh endpoint is rate limited or in maintenance', async () => {
    // A 5xx may have come after the server rotated the cookie, so it gets the
    // one catch-up refresh too (see the lost-answer block below); a 429 does not.
    for (const [refreshFailure, refreshCalls] of [
      [() => new Response('', { status: 429 }), 1],
      [() => jsonResponse({ success: false, code: 'AUTH_INTERNAL_ERROR', message: 'Internal Server Error' }, { status: 500 }), 2],
      [() => new Response('<html>maintenance</html>', { status: 503, headers: { 'content-type': 'text/html' } }), 2],
    ] as const) {
      const fetchImpl = vi.fn<NewApiFetch>()
      const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0 })
      fetchImpl
        .mockResolvedValueOnce(statusResponse())
        .mockResolvedValueOnce(failureResponse('AuthVersion 已变化', 401))
        .mockResolvedValueOnce(refreshFailure())
        .mockResolvedValueOnce(refreshFailure())

      const error = await client.getBalance().catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(NewApiAuthenticationError)
      expect(client.isAuthenticated()).toBe(true)
      expect(fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === '/api/user/auth/refresh')).toHaveLength(refreshCalls)
    }
  })

  it('recovers on the next call after a transient refresh failure kept the session', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(failureResponse('AuthVersion 已变化', 401))
      .mockRejectedValueOnce(new TypeError('network down'))
    await expect(client.getBalance()).rejects.toThrow('network down')

    fetchImpl
      .mockResolvedValueOnce(failureResponse('AuthVersion 已变化', 401))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        message: '',
        data: { access_token: 'rotated-token', access_expires_at: null },
      }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userData() }))

    const balance = await client.getBalance()
    expect(balance.quota).toBe(1_000_000)
    expect(client.isAuthenticated()).toBe(true)
  })

  it('gives up after exactly one refresh attempt when the retried call 401s again (bounded retry, no loop)', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(failureResponse('AuthVersion 已变化', 401))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        message: '',
        data: { access_token: 'rotated-token', access_expires_at: null },
      }))
      .mockResolvedValueOnce(failureResponse('AuthVersion 仍然异常', 401))

    await expect(client.getBalance()).rejects.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(false)
    // Exactly 4 calls -- a second refresh attempt would make this 5 or more.
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  // 用量账单一打开要读的这几样：续期刚成功、拿新令牌重问还被回 401，是这一项被服务器拒了，
  // 不是登录没了。以前照样清掉登录，客户每点一次「用量账单」都被退出来，重新登录也没用。
  it.each([
    ['getDashboard', '/api/data/self', (client: ReturnType<typeof createNewApiClient>) => client.getDashboard({ startTimestamp: 1_754_780_000, endTimestamp: 1_754_790_000 })],
    ['getUsage', '/api/log/self', (client: ReturnType<typeof createNewApiClient>) => client.getUsage({ page: 1, pageSize: 20 })],
    ['getTasks', '/api/task/self', (client: ReturnType<typeof createNewApiClient>) => client.getTasks({ page: 1, pageSize: 20 })],
    ['listKeys', '/api/token/', (client: ReturnType<typeof createNewApiClient>) => client.listKeys({ page: 1, pageSize: 100 })],
    ['listGroupModels', '/api/user/models', (client: ReturnType<typeof createNewApiClient>) => client.listGroupModels('GPT')],
  ])('keeps the login when %s is still refused after a successful refresh', async (_name, refusedPath, read) => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const requestId = '20261019192835301629182BIRd5DPd'
    fetchImpl.mockImplementation(async (url) => {
      if (new URL(String(url)).pathname === '/api/user/auth/refresh') {
        return jsonResponse({ success: true, message: '', data: { access_token: 'rotated-token', access_expires_at: null } })
      }
      return jsonResponse(
        { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized, invalid access token' },
        { status: 401, headers: { 'X-Oneapi-Request-Id': requestId } },
      )
    })

    const error = await read(client).catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(NewApiAuthenticationError)
    expect((error as Error).message).toBe(readRefusedAfterRefreshMessage)
    expect(client.isAuthenticated()).toBe(true)
    const paths = fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)
    expect(paths.filter((path) => path === '/api/user/auth/refresh')).toHaveLength(1)
    expect(paths).toContain(refusedPath)
    // 日志照样记得这一次是 401、请求编号是多少，客服拿它去服务端查。
    expect(requestDiagnosticsOf(error)).toEqual({ status: 401, requestId })
    const retried = fetchImpl.mock.calls.at(-1)?.[1]?.headers as Record<string, string>
    expect(retried.Authorization).toBe('Bearer rotated-token')
  })

  it('words the refused read so the renderer does not send people to sign in again', () => {
    expect(classifyOperationError(readRefusedAfterRefreshMessage)).not.toBe('sessionExpired')
    expect(matchAccountErrorMessage(readRefusedAfterRefreshMessage)).toBeNull()
  })

  it('still ends the login when the refresh endpoint rejects the cookie during a data read', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl
      .mockResolvedValueOnce(failureResponse('登录状态已失效', 401))
      .mockResolvedValueOnce(jsonResponse({ success: false, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }))

    await expect(client.getDashboard({ startTimestamp: 1_754_780_000, endTimestamp: 1_754_790_000 }))
      .rejects.toBeInstanceOf(NewApiAuthenticationError)
    expect(client.isAuthenticated()).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('does not attempt a refresh at all for a non-401 failure', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(failureResponse('已达到 Key 数量上限'))

    await expect(client.provisionCliKey()).rejects.toThrow('已达到 Key 数量上限')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(client.isAuthenticated()).toBe(true)
  })
})

// rc.44 hands out a new refresh cookie on every refresh and still honours the
// old one for 30 seconds afterwards (it answers with the same new cookie);
// after that, the old one coming back is treated as stolen and the whole login
// is revoked. A refresh whose answer is lost on the way back therefore has to
// be repeated with the same old cookie inside that window (10-27 排查).
describe('refresh whose answer was lost (catch-up inside the replay window)', () => {
  // What fetch hands back once the time limit aborted it: no answer came,
  // though the request may well have reached the server.
  function abortedFetch(): Promise<Response> {
    return Promise.reject(new DOMException('This operation was aborted', 'AbortError'))
  }

  function rotatedResponse(): Response {
    return jsonResponse(
      { success: true, message: '', data: { access_token: 'rotated-token', access_expires_at: null } },
      {},
      ['refresh_token=cookie-value-2; Path=/; HttpOnly'],
    )
  }

  function sessionRevokedResponse(headers: Record<string, string> = {}): Response {
    return jsonResponse({ success: false, code: 'AUTH_SESSION_REVOKED', message: 'Unauthorized' }, { status: 401, headers })
  }

  function accessExpiredResponse(): Response {
    return jsonResponse({ success: false, code: 'AUTH_TOKEN_EXPIRED', message: 'Unauthorized' }, { status: 401 })
  }

  function refreshCalls(fetchImpl: ReturnType<typeof vi.fn<NewApiFetch>>) {
    return fetchImpl.mock.calls.filter(([url]) => new URL(String(url)).pathname === '/api/user/auth/refresh')
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('refreshes once more with the same old cookie when the answer never came, and keeps the login', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const log = vi.fn()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0, log })
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(accessExpiredResponse())
      .mockImplementationOnce(abortedFetch)
      .mockResolvedValueOnce(rotatedResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userData() }))

    const balance = await client.getBalance()

    expect(balance.quota).toBe(1_000_000)
    expect(client.isAuthenticated()).toBe(true)
    const refreshes = refreshCalls(fetchImpl)
    expect(refreshes).toHaveLength(2)
    for (const [, init] of refreshes) {
      expect((init?.headers as Record<string, string>).Cookie).toBe('refresh_token=cookie-value-1')
    }
    expect(client.getPersistableSession()).toEqual({ userId: 42, cookies: ['refresh_token=cookie-value-2'] })
    expect(log).toHaveBeenCalledExactlyOnceWith('info', 'session.refresh.retried', expect.any(String), expect.objectContaining({ failure: 'timeout' }))
  })

  it.each([
    ['a connection reset mid-flight', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }))],
    ['a gateway timeout page', () => Promise.resolve(new Response('<html>504</html>', { status: 504, headers: { 'content-type': 'text/html' } }))],
    ['a server error after the rotation', () => Promise.resolve(jsonResponse({ success: false, code: 'AUTH_INTERNAL_ERROR', message: 'Internal Server Error' }, { status: 500 }))],
  ])('catches up after %s', async (_name, lostAnswer) => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0 })
    fetchImpl.mockImplementationOnce(lostAnswer).mockResolvedValueOnce(rotatedResponse())

    await client.refreshAccessToken()

    expect(refreshCalls(fetchImpl)).toHaveLength(2)
    expect(client.getPersistableSession()?.cookies).toEqual(['refresh_token=cookie-value-2'])
  })

  it.each([
    ['the refresh was rate limited', () => Promise.resolve(new Response('', { status: 429 }))],
    ['the address could not be resolved', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND xm.test.internal'), { code: 'ENOTFOUND' }) }))],
  ])('does not catch up when %s', async (_name, failure) => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const log = vi.fn()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0, log })
    fetchImpl.mockImplementationOnce(failure).mockResolvedValueOnce(rotatedResponse())

    await expect(client.refreshAccessToken()).rejects.toBeInstanceOf(Error)

    expect(refreshCalls(fetchImpl)).toHaveLength(1)
    expect(client.isAuthenticated()).toBe(true)
    expect(log).not.toHaveBeenCalled()
  })

  it('catches up only once and keeps the login when that answer is lost too', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const log = vi.fn()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0, log })
    fetchImpl.mockImplementationOnce(abortedFetch).mockImplementationOnce(abortedFetch).mockResolvedValueOnce(rotatedResponse())

    const error = await client.refreshAccessToken().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(NewApiNetworkError)
    expect((error as NewApiNetworkError).reason).toBe('timeout')
    expect(refreshCalls(fetchImpl)).toHaveLength(2)
    expect(client.isAuthenticated()).toBe(true)
    expect(client.getPersistableSession()?.cookies).toEqual(['refresh_token=cookie-value-1'])
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'session.refresh.retried', expect.any(String), expect.objectContaining({ failure: 'timeout', retryFailure: 'timeout' }))
  })

  it('shares one refresh and one catch-up between callers that arrive together', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0 })
    fetchImpl.mockImplementationOnce(abortedFetch).mockResolvedValueOnce(rotatedResponse())

    await Promise.all([client.refreshAccessToken(), client.refreshAccessToken(), client.refreshAccessToken()])

    expect(refreshCalls(fetchImpl)).toHaveLength(2)
    expect(client.getPersistableSession()?.cookies).toEqual(['refresh_token=cookie-value-2'])
  })

  it('does not present the old cookie again once the replay window is nearly over', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const log = vi.fn()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0, log })
    vi.useFakeTimers({ now: new Date('2026-10-27T07:00:00Z'), toFake: ['Date'] })
    fetchImpl.mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + 21_000)
      return abortedFetch()
    }).mockResolvedValueOnce(rotatedResponse())

    await expect(client.refreshAccessToken()).rejects.toBeInstanceOf(NewApiNetworkError)

    expect(refreshCalls(fetchImpl)).toHaveLength(1)
    expect(client.isAuthenticated()).toBe(true)
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'session.refresh.lost', expect.any(String), { failure: 'timeout', elapsedMs: 21_000 })
  })

  it('does not retry a lost refresh on a clock that jumped backwards during sleep', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0 })
    vi.useFakeTimers({ now: new Date('2026-10-27T07:00:00Z'), toFake: ['Date'] })
    fetchImpl.mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() - 60_000)
      return abortedFetch()
    }).mockResolvedValueOnce(rotatedResponse())

    await expect(client.refreshAccessToken()).rejects.toBeInstanceOf(NewApiNetworkError)
    expect(refreshCalls(fetchImpl)).toHaveLength(1)
    expect(client.isAuthenticated()).toBe(true)
  })

  it('does not catch up for a login that ended while it waited', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 50 })
    fetchImpl.mockImplementationOnce(abortedFetch).mockResolvedValueOnce(rotatedResponse())

    const pending = client.refreshAccessToken().catch((caught: unknown) => caught)
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    client.logout()

    expect(await pending).toBeInstanceOf(NewApiSessionChangedError)
    expect(refreshCalls(fetchImpl)).toHaveLength(1)
  })

  it('keeps the outcome when the log callback throws', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const log = vi.fn(() => { throw new Error('log store is gone') })
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0, log })
    fetchImpl.mockImplementationOnce(abortedFetch).mockResolvedValueOnce(rotatedResponse())

    await client.refreshAccessToken()

    expect(log).toHaveBeenCalledTimes(1)
    expect(client.getPersistableSession()?.cookies).toEqual(['refresh_token=cookie-value-2'])
  })

  it('logs one line naming the request, the server code and the request id when the server ends the login', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const log = vi.fn()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0, log })
    const requestId = '20261027145500000000000AbCdEfGh'
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(accessExpiredResponse())
      .mockResolvedValueOnce(sessionRevokedResponse({ 'X-Oneapi-Request-Id': requestId }))

    await expect(client.getBalance()).rejects.toBeInstanceOf(NewApiAuthenticationError)

    expect(client.isAuthenticated()).toBe(false)
    expect(refreshCalls(fetchImpl)).toHaveLength(1)
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'session.ended', expect.any(String), {
      trigger: '账号余额查询',
      refusedBy: '登录状态续期',
      code: 'AUTH_SESSION_REVOKED',
      message: expect.any(String),
      status: 401,
      requestId,
    })
    const logged = JSON.stringify(log.mock.calls)
    expect(logged).not.toContain('cookie-value')
    expect(logged).not.toContain('test-access-token-abc')
  })

  it('names the retried request when it is refused again right after a refresh', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const log = vi.fn()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0, log })
    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(accessExpiredResponse())
      .mockResolvedValueOnce(rotatedResponse())
      .mockResolvedValueOnce(sessionRevokedResponse())

    await expect(client.getBalance()).rejects.toBeInstanceOf(NewApiAuthenticationError)

    expect(client.isAuthenticated()).toBe(false)
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'session.ended', expect.any(String), expect.objectContaining({
      trigger: '账号余额查询',
      refusedBy: '账号余额查询',
      code: 'AUTH_SESSION_REVOKED',
    }))
  })

  it('says in that line when an earlier refresh lost its answer and could not catch up', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const log = vi.fn()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0, log })
    fetchImpl.mockImplementationOnce(abortedFetch).mockImplementationOnce(abortedFetch)
    await expect(client.refreshAccessToken()).rejects.toBeInstanceOf(NewApiNetworkError)
    log.mockClear()
    fetchImpl.mockResolvedValueOnce(sessionRevokedResponse())

    await expect(client.refreshAccessToken()).rejects.toBeInstanceOf(NewApiAuthenticationError)

    expect(client.isAuthenticated()).toBe(false)
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'session.ended', expect.any(String), expect.objectContaining({
      trigger: null,
      refusedBy: '登录状态续期',
      code: 'AUTH_SESSION_REVOKED',
      lostRefreshFailure: 'timeout',
      lostRefreshRetried: true,
      lostRefreshAgoMs: expect.any(Number),
    }))
  })

  it('forgets an earlier lost answer once a later refresh goes through', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const log = vi.fn()
    const client = await authenticatedClient(fetchImpl, { lostRefreshRetryDelayMs: 0, log })
    fetchImpl.mockImplementationOnce(abortedFetch).mockImplementationOnce(abortedFetch)
    await expect(client.refreshAccessToken()).rejects.toBeInstanceOf(NewApiNetworkError)
    fetchImpl.mockResolvedValueOnce(rotatedResponse())
    await client.refreshAccessToken()
    log.mockClear()
    fetchImpl.mockResolvedValueOnce(sessionRevokedResponse())

    await expect(client.refreshAccessToken()).rejects.toBeInstanceOf(NewApiAuthenticationError)

    const [, , , detail] = log.mock.calls[0]
    expect(detail).not.toHaveProperty('lostRefreshFailure')
  })

  it('rejects a catch-up delay outside 0 to 10 seconds', () => {
    for (const lostRefreshRetryDelayMs of [-1, 10_001, 1.5]) {
      expect(() => createNewApiClient({ baseUrl: testBaseUrl, lostRefreshRetryDelayMs })).toThrow(TypeError)
    }
  })
})

describe('onSessionChange', () => {
  it('fires with {userId, cookies} on login and with null on logout', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const onSessionChange = vi.fn()
    fetchImpl.mockResolvedValueOnce(loginResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, onSessionChange })

    await client.login({ username: 'tester', password: 'correct horse battery staple' })
    expect(onSessionChange).toHaveBeenCalledTimes(1)
    expect(onSessionChange).toHaveBeenLastCalledWith({ userId: 42, cookies: ['refresh_token=cookie-value-1'] })

    client.logout()
    expect(onSessionChange).toHaveBeenCalledTimes(2)
    expect(onSessionChange).toHaveBeenLastCalledWith(null)
  })

  it('fires again with rotated cookies after a silent refresh-and-retry', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const onSessionChange = vi.fn()
    fetchImpl.mockResolvedValueOnce(loginResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, onSessionChange })
    await client.login({ username: 'tester', password: 'x' })
    onSessionChange.mockClear()

    fetchImpl
      .mockResolvedValueOnce(statusResponse())
      .mockResolvedValueOnce(failureResponse('expired', 401))
      .mockResolvedValueOnce(jsonResponse(
        { success: true, message: '', data: { access_token: 'rotated-token', access_expires_at: null } },
        {},
        ['refresh_token=cookie-value-2'],
      ))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userData() }))

    await client.getBalance()

    expect(onSessionChange).toHaveBeenCalledWith({ userId: 42, cookies: ['refresh_token=cookie-value-2'] })
  })
})

describe('getPersistableSession', () => {
  it('returns null when signed out', () => {
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl: vi.fn<NewApiFetch>() })
    expect(client.getPersistableSession()).toBeNull()
  })

  it('returns the current userId and cookies when signed in', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    expect(client.getPersistableSession()).toEqual({ userId: 42, cookies: ['refresh_token=cookie-value-1'] })
  })
})

describe('restoreSession', () => {
  it('refreshes, re-fetches the profile, and authenticates on a valid persisted credential', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const onSessionChange = vi.fn()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, onSessionChange })
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        message: '',
        data: { access_token: 'restored-token', access_expires_at: null },
      }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userData() }))

    const restored = await client.restoreSession({ userId: 42, cookies: ['refresh_token=persisted-cookie'] })

    expect(restored).toBe(true)
    expect(client.isAuthenticated()).toBe(true)
    expect(client.getSessionState()).toEqual({
      authenticated: true,
      account: { userId: 42, username: 'tester', group: 'default', role: 1, quota: 1_000_000, usedQuota: 250_000 },
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const [refreshUrl, refreshInit] = fetchImpl.mock.calls[0]
    expect(String(refreshUrl)).toBe(`${testBaseUrl}/api/user/auth/refresh`)
    expect((refreshInit?.headers as Record<string, string>).Cookie).toBe('refresh_token=persisted-cookie')
    const [selfUrl, selfInit] = fetchImpl.mock.calls[1]
    expect(String(selfUrl)).toBe(`${testBaseUrl}/api/user/self`)
    expect((selfInit?.headers as Record<string, string>).Authorization).toBe('Bearer restored-token')
    expect((selfInit?.headers as Record<string, string>)['New-Api-User']).toBe('42')
    expect(onSessionChange).toHaveBeenCalledWith({ userId: 42, cookies: ['refresh_token=persisted-cookie'] })
  })

  it('is a no-op returning true when a session already exists', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)

    await expect(client.restoreSession({ userId: 1, cookies: ['whatever=x'] })).resolves.toBe(true)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('resolves false without any network call on a malformed persisted credential', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.restoreSession({ userId: 0, cookies: ['x=y'] })).resolves.toBe(false)
    await expect(client.restoreSession({ userId: 1, cookies: [] })).resolves.toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('throws the service-unavailable failure instead of calling the credential dead during maintenance', async () => {
    // 盲点 1：只有 401 才说明凭据死了；维护期间把它当成失效，会把用户登出。
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(new Response('<html>维护中</html>', { status: 503, headers: { 'Content-Type': 'text/html' } }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    const error = await client.restoreSession({ userId: 42, cookies: ['refresh_token=persisted'] }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ reason: 'serviceUnavailable' })
    expect(client.isAuthenticated()).toBe(false)
  })

  it('resolves false (does not throw) when the refresh cookie is already dead', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    fetchImpl.mockResolvedValueOnce(failureResponse('refresh token invalid', 401))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.restoreSession({ userId: 42, cookies: ['refresh_token=stale'] })).resolves.toBe(false)
    expect(client.isAuthenticated()).toBe(false)
  })

  it('resolves false when the post-refresh self call 401s', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        message: '',
        data: { access_token: 'x', access_expires_at: null },
      }))
      .mockResolvedValueOnce(failureResponse('nope', 401))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.restoreSession({ userId: 42, cookies: ['refresh_token=stale'] })).resolves.toBe(false)
    expect(client.isAuthenticated()).toBe(false)
  })

  it('rethrows (does not silently return false) on a network failure, so a caller can tell "gone" apart from "unreachable"', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockRejectedValueOnce(new TypeError('network down'))
    const onSessionChange = vi.fn()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, onSessionChange })

    await expect(client.restoreSession({ userId: 42, cookies: ['refresh_token=x'] })).rejects.toThrow()
    expect(client.isAuthenticated()).toBe(false)
    expect(onSessionChange).not.toHaveBeenCalled()
  })

  it('resolves false if the refreshed profile belongs to a different user than the persisted userId', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    fetchImpl
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        message: '',
        data: { access_token: 'x', access_expires_at: null },
      }))
      .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: userData({ id: 999 }) }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })

    await expect(client.restoreSession({ userId: 42, cookies: ['refresh_token=x'] })).resolves.toBe(false)
    expect(client.isAuthenticated()).toBe(false)
  })
})

describe('balance right after a restore', () => {
  afterEach(() => { vi.useRealTimers() })

  function restoringServer() {
    const fetchImpl = vi.fn<NewApiFetch>()
    let token = 0
    fetchImpl.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/user/auth/refresh') {
        token += 1
        return jsonResponse({ success: true, message: '', data: { access_token: `restored-token-${token}`, access_expires_at: null } })
      }
      if (path === '/api/status') return statusResponse()
      return jsonResponse({ success: true, message: '', data: userData() })
    })
    const selfReads = () => fetchImpl.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/api/user/self').length
    return { fetchImpl, selfReads }
  }

  it('reuses the profile the restore just read for the next balance, once', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-26T10:00:00Z'), toFake: ['Date'] })
    const { fetchImpl, selfReads } = restoringServer()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await client.restoreSession({ userId: 42, cookies: ['refresh_token=persisted-cookie'] })
    expect(selfReads()).toBe(1)

    vi.setSystemTime(new Date('2026-10-26T10:00:05Z'))
    await expect(client.getBalance()).resolves.toMatchObject({ quota: 1_000_000, usedQuota: 250_000, quotaPerUnit: 500_000 })
    expect(selfReads()).toBe(1)
    // 只给紧跟着的那一次：之后的余额（定时、回到前台、付完款）都去问服务器。
    await client.getBalance()
    expect(selfReads()).toBe(2)
  })

  it('asks the server again once the restored profile is ten seconds old', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-26T10:00:00Z'), toFake: ['Date'] })
    const { fetchImpl, selfReads } = restoringServer()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await client.restoreSession({ userId: 42, cookies: ['refresh_token=persisted-cookie'] })
    vi.setSystemTime(new Date('2026-10-26T10:00:10Z'))
    await client.getBalance()
    expect(selfReads()).toBe(2)
  })

  it('asks the server again when the session changed after the restore', async () => {
    const { fetchImpl, selfReads } = restoringServer()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await client.restoreSession({ userId: 42, cookies: ['refresh_token=persisted-cookie'] })
    // A 401 on an ordinary read rotates the access token in place.
    fetchImpl.mockImplementationOnce(async () => failureResponse('登录状态已失效', 401))
    await client.getUsage({ statsOnly: true })
    expect(fetchImpl.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/api/user/auth/refresh')).toHaveLength(2)
    await client.getBalance()
    expect(selfReads()).toBe(2)
  })

  it('never hands a login the profile the restore read', async () => {
    const { fetchImpl, selfReads } = restoringServer()
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await client.restoreSession({ userId: 42, cookies: ['refresh_token=persisted-cookie'] })
    fetchImpl.mockResolvedValueOnce(loginResponse({ id: 43 }))
    await client.login({ username: 'other', password: 'correct horse battery staple' })
    await client.getBalance()
    expect(selfReads()).toBe(2)
  })
})

describe('network hardening (I10)', () => {
  it('enforces the request timeout with a bounded AbortSignal', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockImplementation((_url, init) => (
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    ))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, timeoutMs: 5 })
    await expect(client.getStatus()).rejects.toThrow('请求超时')
  })

  it('rejects a response whose declared Content-Length exceeds the cap', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      jsonResponse({ success: true, message: '', data: {} }, { headers: { 'Content-Length': '99999999' } }),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, maxResponseBytes: 1024 })
    await expect(client.getStatus()).rejects.toThrow('安全上限')
  })

  it('rejects a response that streams past the cap even without a declared length', async () => {
    const oversized = JSON.stringify({ success: true, message: '', data: { blob: 'x'.repeat(2048) } })
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(new Response(oversized, { status: 200 }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, maxResponseBytes: 256 })
    await expect(client.getStatus()).rejects.toThrow('安全上限')
  })

  it('rejects a redirect response instead of following it', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      new Response(null, { status: 302, headers: { Location: 'https://attacker.example/api/status' } }),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getStatus()).rejects.toThrow('重定向')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('rejects a response reporting a final URL outside the configured origin', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      withUrl(statusResponse(), 'https://attacker.example/api/status'),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getStatus()).rejects.toThrow('不受信任的地址')
  })

  it('accepts a response whose final URL matches the configured origin', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(withUrl(statusResponse(), `${testBaseUrl}/api/status`))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.getStatus()).resolves.toMatchObject({ version: 'v1.0.0-rc.22-solov1' })
  })
})

// From v1.0.0-rc.43 new-api answers console calls in English whatever language
// the request states, and adds message_key / message_params for its web console
// to translate (common/message.go).
function englishFailureResponse(message: string, extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ success: false, message, message_key: message, ...extra })
}

describe('rc.43+ English console messages', () => {
  const registration = {
    username: 'new-user',
    email: 'new-user@example.com',
    password: 'correct horse battery staple',
    verificationCode: '123456',
  }

  it.each([
    ['Username already exists or has been deleted', '用户名已存在，或已注销'],
    ['Email address is already in use', '邮箱地址已被占用'],
    ['Verification code is incorrect or has expired', '验证码错误或已过期'],
    ['Email verification is enabled, please enter email address and verification code', '管理员开启了邮箱验证，请输入邮箱地址和验证码'],
  ])('shows "%s" in the Chinese that rc.42 and earlier sent', async (english, chinese) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(englishFailureResponse(english))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    const error = await client.register(registration).catch((reason: unknown) => reason)
    expect((error as Error).message).toBe(chinese)
    // The login box's own table reads it exactly as it read the old Chinese.
    expect(matchAccountErrorMessage(error)).not.toBeNull()
    expect(matchAccountErrorMessage(error)).toBe(matchAccountErrorMessage(chinese))
  })

  it('fills in the numbers of a payment-endpoint failure', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      message: 'error',
      data: 'Top-up amount cannot exceed 10000',
      message_key: 'Top-up amount cannot exceed {{max}}',
      message_params: { max: 10000 },
    }))
    await expect(client.quoteTopupAmount({ amount: 20000 })).rejects.toThrow(/^充值数量不能大于 10000$/)
  })

  it('keeps an English sentence it has no Chinese for instead of swallowing it', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(englishFailureResponse('A rule this client has never seen'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.register(registration)).rejects.toThrow(/^A rule this client has never seen$/)
  })

  it('still redacts a secret the server echoes inside message_params', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(englishFailureResponse('Transfer failed test-access-token-abc', {
      message_key: 'Transfer failed {{error}}',
      message_params: { error: 'test-access-token-abc' },
    }))
    const error = await client.transferAffiliateQuota({ quota: 100_000 }).catch((reason: unknown) => reason)
    expect((error as Error).message).toMatch(/^划转失败 /)
    expect((error as Error).message).toContain('[REDACTED]')
    expect((error as Error).message).not.toContain('test-access-token-abc')
  })

  it('still recognises rejected credentials by the English sentence', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(englishFailureResponse('Username or password is incorrect, or user has been banned'))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.login({ username: 'tester', password: 'x' })).rejects.toBeInstanceOf(NewApiLoginRejectedError)
  })

  // controller/secure_verification.go writeSecurityOperationError: a code plus
  // a fixed English sentence, which is also its message_key.
  it.each([
    ['TWOFA_CODE_INVALID', 'The authenticator code is incorrect.', twoFactorInvalidCodeMessage],
    ['SECURITY_VERIFICATION_LOCKED', 'Two-factor authentication is temporarily locked.', twoFactorRateLimitedMessage],
  ] as const)('still explains a %s second step in its own words', async (code, english, expected) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(englishFailureResponse(english, { code }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.completeTwoFactorLogin({ flowToken: 'flow', code: '123456' })).rejects.toThrow(expected)
  })

  // middleware/secure_verification.go securityProofError: 403, a code and a
  // bare English sentence with no message_key. rc.40 said it in Chinese.
  it('says a security-proof refusal in Chinese although it carries no message_key', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(proofResponse())
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      success: false,
      code: 'SECURITY_PROOF_REQUIRED',
      message: 'Additional verification required',
    }, { status: 403 }))
    await expect(client.changePassword({ originalPassword: 'old12345', newPassword: 'new12345' }))
      .rejects.toThrow(/^需要进一步验证$/)
  })

  it('still ends the second step when the flow has expired', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(englishFailureResponse('Verification flow expired', { code: 'AUTH_FLOW_INVALID' }))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await expect(client.completeTwoFactorLogin({ flowToken: 'flow', code: '123456' })).rejects.toBeInstanceOf(NewApiTwoFactorExpiredError)
  })
})

describe('redaction (I13)', () => {
  it('never lets an echoed access token surface in a CLI-key failure message', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    fetchImpl.mockResolvedValueOnce(failureResponse('token Bearer test-access-token-abc rejected by upstream'))

    let message = ''
    try {
      await client.provisionCliKey()
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('[REDACTED]')
    expect(message).not.toContain('test-access-token-abc')
  })

  it('never lets an echoed refresh cookie value surface in a refresh failure message', async () => {
    // Cookie name deliberately avoids every word redactCommandText's own
    // generic patterns already recognize (token/key/auth/secret/password) --
    // this test must fail if unwrapEnvelope's explicit secrets list is the
    // only thing standing between the echoed value and the caller, not
    // because the value happened to also look like a bearer/API-key pattern.
    const fetchImpl = vi.fn<NewApiFetch>()
    fetchImpl.mockResolvedValueOnce(loginResponse({}, ['sid=cookie-value-1']))
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    await client.login({ username: 'tester', password: 'x' })
    fetchImpl.mockClear()
    fetchImpl.mockResolvedValueOnce(
      failureResponse('rejected cookie: sid=cookie-value-1 not recognized'),
    )

    let message = ''
    try {
      await client.refreshAccessToken()
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('[REDACTED]')
    expect(message).not.toContain('cookie-value-1')
  })

  it('strips control characters and caps the length of upstream error text', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockResolvedValue(
      failureResponse(`broken\nmessage\twith control chars ${'x'.repeat(500)}`),
    )
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl })
    let message = ''
    try {
      await client.getStatus()
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).not.toContain('\n')
    expect(message).not.toContain('\t')
    expect(message.length).toBeLessThanOrEqual(300)
  })
})

describe('shared public status reads', () => {
  afterEach(() => { vi.useRealTimers() })

  function paths(fetchImpl: ReturnType<typeof vi.fn<NewApiFetch>>, from: number) {
    return fetchImpl.mock.calls.slice(from).map(([input]) => new URL(String(input)).pathname)
  }

  it('merges status reads that arrive together and reads again on the next refresh', async () => {
    vi.useFakeTimers({ now: new Date('2026-09-24T10:00:00Z'), toFake: ['Date'] })
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const start = fetchImpl.mock.calls.length
    fetchImpl.mockImplementation(async (input) => new URL(String(input)).pathname === '/api/status'
      ? statusResponse()
      : jsonResponse({ success: true, message: '', data: userData() }))
    await Promise.all([client.getBalance(), client.getBalance()])
    await client.getBalance()
    expect(paths(fetchImpl, start).filter((path) => path === '/api/status')).toHaveLength(1)
    expect(paths(fetchImpl, start).filter((path) => path === '/api/user/self')).toHaveLength(3)
    // The balance store paces refreshes a minute apart; each one brings a fresh timeline.
    vi.setSystemTime(new Date('2026-09-24T10:01:00Z'))
    await client.getBalance()
    expect(paths(fetchImpl, start).filter((path) => path === '/api/status')).toHaveLength(2)
  })

  it('hands the timeline from a balance refresh to the announcement check without another status read', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const start = fetchImpl.mock.calls.length
    fetchImpl.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/status') return statusResponse({ announcements: [{ publishDate: '2026-09-24T08:00:00Z', content: '**新公告**\n正文' }] })
      if (path === '/api/notice') return jsonResponse({ success: true, data: '' })
      return jsonResponse({ success: true, message: '', data: userData() })
    })
    await client.getBalance()
    const notice = await client.getNotice!('cached')
    expect(notice?.bulletins?.map(({ content }) => content)).toEqual(['**新公告**\n正文'])
    expect(paths(fetchImpl, start).filter((path) => path === '/api/status')).toHaveLength(1)
  })

  it('does not keep a failed status read', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
    const client = await authenticatedClient(fetchImpl)
    const start = fetchImpl.mock.calls.length
    let failStatus = true
    fetchImpl.mockImplementation(async (input) => new URL(String(input)).pathname === '/api/status'
      ? (failStatus ? failureResponse('服务暂时不可用', 503) : statusResponse())
      : jsonResponse({ success: true, message: '', data: userData() }))
    await expect(client.getBalance()).rejects.toThrow()
    failStatus = false
    await expect(client.getBalance()).resolves.toMatchObject({ quota: 1_000_000 })
    expect(paths(fetchImpl, start).filter((path) => path === '/api/status')).toHaveLength(2)
  })
})

describe('createNewApiClient retry off a broken system proxy', () => {
  function timedOut(): Promise<Response> {
    return Promise.reject(new DOMException('aborted', 'AbortError'))
  }

  it('sends a read once more after the host switches to direct when the proxy is alive but not forwarding', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockImplementationOnce(timedOut).mockResolvedValueOnce(statusResponse())
    const retryOffProxy = vi.fn(async () => true)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy })
    await expect(client.getStatus()).resolves.toBeTruthy()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(retryOffProxy).toHaveBeenCalledTimes(1)
    expect(retryOffProxy).toHaveBeenCalledWith(expect.objectContaining({ reason: 'timeout', method: 'GET', startedAt: expect.any(Number) }))
  })

  it('reports the original failure without a second request when no proxy is in the way', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockImplementation(timedOut)
    const retryOffProxy = vi.fn(async () => false)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy })
    await expect(client.getStatus()).rejects.toMatchObject({ reason: 'timeout' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(retryOffProxy).toHaveBeenCalledTimes(1)
  })

  it('reports the direct attempt\'s failure when going direct does not help either, and tries only once', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
      .mockRejectedValueOnce(new Error('net::ERR_PROXY_CONNECTION_FAILED'))
      .mockRejectedValueOnce(new Error('net::ERR_CONNECTION_RESET'))
    const retryOffProxy = vi.fn(async () => true)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy })
    const error = await client.getStatus().catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(NewApiNetworkError)
    expect(error).toMatchObject({ reason: 'refused' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(retryOffProxy).toHaveBeenCalledTimes(1)
  })

  it('treats a throwing host hook as no retry', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockImplementation(timedOut)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy: async () => { throw new Error('session gone') } })
    await expect(client.getStatus()).rejects.toMatchObject({ reason: 'timeout' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['certificate', new Error('net::ERR_CERT_AUTHORITY_INVALID')],
    ['name resolution', new Error('net::ERR_NAME_NOT_RESOLVED')],
    ['unrecognised', new Error('本地安全存储不可用')],
  ])('never asks to leave the proxy over a %s failure', async (_label, failure) => {
    const fetchImpl = vi.fn<NewApiFetch>().mockRejectedValue(failure)
    const retryOffProxy = vi.fn(async () => true)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy })
    await expect(client.getStatus()).rejects.toBeTruthy()
    expect(retryOffProxy).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('switches to direct but does not replay a login that timed out, since it may already have reached the service', async () => {
    const fetchImpl = vi.fn<NewApiFetch>().mockImplementationOnce(timedOut).mockResolvedValueOnce(loginResponse())
    const retryOffProxy = vi.fn(async () => true)
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy })
    await expect(client.login({ username: 'tester', password: 'x' })).rejects.toMatchObject({ reason: 'timeout' })
    expect(retryOffProxy).toHaveBeenCalledWith(expect.objectContaining({ reason: 'timeout', method: 'POST' }))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('replays a login the proxy refused outright, because it never left this machine', async () => {
    const fetchImpl = vi.fn<NewApiFetch>()
      .mockRejectedValueOnce(new Error('net::ERR_PROXY_CONNECTION_FAILED'))
      .mockResolvedValueOnce(loginResponse())
    const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy: async () => true })
    await client.login({ username: 'tester', password: 'correct horse battery staple' })
    expect(client.isAuthenticated()).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  // Both are GETs, yet each one that reaches the service mails a fresh code
  // or link that supersedes the previous one.
  const emailSends = [
    ['verification code', (client: ReturnType<typeof createNewApiClient>) => client.sendEmailVerification('a@example.com')],
    ['password reset', (client: ReturnType<typeof createNewApiClient>) => client.sendPasswordResetEmail('a@example.com')],
  ] as const

  describe.each(emailSends)('a %s email', (_label, send) => {
    it.each([
      ['timed out', timedOut, 'timeout'],
      ['was cut off mid-flight', () => Promise.reject(new Error('net::ERR_CONNECTION_RESET')), 'refused'],
    ] as const)('switches to direct but is not sent again when it %s, since the first one may already be on its way', async (_case, failure, reason) => {
      const fetchImpl = vi.fn<NewApiFetch>()
        .mockImplementationOnce(failure)
        .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: null }))
      const retryOffProxy = vi.fn(async () => true)
      const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy })
      await expect(send(client)).rejects.toMatchObject({ reason })
      expect(retryOffProxy).toHaveBeenCalledWith(expect.objectContaining({ reason, method: 'GET' }))
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['net::ERR_PROXY_CONNECTION_FAILED'],
      ['net::ERR_TUNNEL_CONNECTION_FAILED'],
    ])('is sent again after %s, because the proxy refused it before it left this machine', async (failure) => {
      const fetchImpl = vi.fn<NewApiFetch>()
        .mockRejectedValueOnce(new Error(failure))
        .mockResolvedValueOnce(jsonResponse({ success: true, message: '', data: null }))
      const client = createNewApiClient({ baseUrl: testBaseUrl, fetchImpl, retryOffProxy: async () => true })
      await expect(send(client)).resolves.toBeUndefined()
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    })
  })
})
