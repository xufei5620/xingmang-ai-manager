import { describe, expect, it, vi } from 'vitest'
import { createBillingAdapter } from './adapters/billing'
import { createAccountWorkGate } from './account-work-gate'
import { createSub2ApiRelayBackend } from './sub2api-relay-backend'
import { KeyQuotaReadError } from './relay-backend'
import { parseRealmSavedAccount, RealmAccountError, type RealmSavedAccount } from './realm-account'
import { sub2ApiManagedCliKeyProfiles } from './catalog'
import { syncManagedCliKeySummary } from './account-cli-provisioner'
import { buildManagedCliKeyLimitUpdate, resolveManagedCliKeyLimits, sub2ApiManagedKeyStoppedMessage } from './account-key-quota'
import { networkFailureMessages } from './network-failure'
import { loadManagedCliGroups } from './managed-cli-groups'

const now = Date.parse('2026-09-09T00:00:00Z')
const user = (id = 7) => ({ id, username: `user-${id}`, email: 'same@example.test', balance: 100.25, status: 'active', role: 'user' })
const groups = Object.values(sub2ApiManagedCliKeyProfiles).map((profile, index) => ({
  id: index + 1, name: profile.group, platform: 'openai', status: 'active', rate_multiplier: 1.5,
}))
const codexGroup = groups.find((group) => group.name === 'Codex_pro')!
const auth = (id = 7, rotated = false) => ({ access_token: `${rotated ? 'rotated' : 'access'}-${id}`,
  refresh_token: `${rotated ? 'rotated-refresh' : 'refresh'}-${id}`, expires_in: 3600, token_type: 'Bearer', user: user(id) })
const loginInput = { username: 'same@example.test', password: 'test-password' }
const keyRecord = (id: number, extra: Record<string, unknown> = {}) => ({ id, user_id: 7,
  name: `key-${id}`, group_id: codexGroup.id, status: 'active', key: `sk-secret-${id}`, quota: 0, quota_used: 0,
  created_at: '2026-09-01T00:00:00Z', expires_at: null, last_used_at: null, ...extra })
// 后端可以整个省掉 quota / quota_used；夹具照样能摆出这种记录。
type Key = Omit<ReturnType<typeof keyRecord>, 'quota' | 'quota_used'> & { quota?: number; quota_used?: number }
const json = (data: unknown) => Response.json({ code: 0, data })
const unauthorized = () => new Response('', { status: 401 })
const noticeRecord = (id = 7, extra: Record<string, unknown> = {}) => ({
  id, title: `公告 ${id}`, content: `内容 ${id}`, updated_at: '2026-09-09T00:00:00Z', ...extra,
})
function saved(id = 7): RealmSavedAccount {
  return parseRealmSavedAccount({ version: 2, realmId: 'api-account', origin: 'https://api.solov.cc',
    userId: String(id), username: `user-${id}`, credential: { kind: 'sub2api', accessToken: `access-${id}`,
      refreshToken: `refresh-${id}`, expiresAt: now + 3600000 } })
}
interface Request { url: URL; init: RequestInit; token: string; body: Record<string, unknown> }
function fixture(options: { onCredentialRotation?: (saved: RealmSavedAccount) => void | Promise<void> } = {}) {
  const calls: Request[] = []
  const onSessionChange = vi.fn()
  const onCredentialRotation = vi.fn(options.onCredentialRotation)
  const state = { loginId: 7, expired: false, keys: [] as Key[], available: groups.map((group) => ({ ...group })),
    override: undefined as undefined | ((request: Request) => Promise<Response | undefined> | Response | undefined) }
  const backend = createSub2ApiRelayBackend({ now: () => now, onSessionChange, onCredentialRotation,
    fetchImpl: async (input, init) => {
      const request = { url: new URL(input), init,
        token: new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '') ?? '',
        body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} }
      calls.push(request)
      const overridden = await state.override?.(request)
      if (overridden) return overridden
      const route = request.url.pathname.replace('/api/v1', '')
      if (route === '/settings/public') return json({ site_name: '星芒 API', turnstile_enabled: false })
      if (route === '/auth/login') return json(auth(state.loginId))
      if (route === '/auth/refresh') return json(auth(Number(String(request.body.refresh_token).split('-').at(-1)), true))
      if (!request.token || (state.expired && request.token.startsWith('access-'))) return unauthorized()
      const id = Number(request.token.split('-').at(-1))
      if (route === '/auth/me' || route === '/user/profile') return json(user(id))
      if (route === '/user' && init.method === 'PUT') return json({ ...user(id), username: request.body.username })
      if (route === '/user/password' && init.method === 'PUT') return json({ message: 'Password changed successfully' })
      if (route === '/groups/available') return json(state.available)
      if (route === '/keys' && init.method === 'GET') {
        const page = Number(request.url.searchParams.get('page'))
        const size = Number(request.url.searchParams.get('page_size'))
        return json({ items: state.keys.slice((page - 1) * size, page * size), total: state.keys.length })
      }
      if (route === '/keys' && init.method === 'POST') {
        const key = keyRecord(Math.max(0, ...state.keys.map((entry) => entry.id)) + 1, request.body)
        state.keys.push(key)
        return json(key)
      }
      const keyId = Number(route.match(/^\/keys\/(\d+)$/)?.[1])
      const key = state.keys.find((entry) => entry.id === keyId)
      if (key && init.method === 'GET') return json(key)
      if (key && init.method === 'PUT') {
        Object.assign(key, request.body, request.body.expires_at === '' ? { expires_at: null } : {})
        return json(key)
      }
      if (key && init.method === 'DELETE') { state.keys = state.keys.filter((entry) => entry !== key); return json({ message: 'deleted' }) }
      throw new Error(`Unexpected fixture request: ${init.method} ${route}`)
    },
  })
  return { ...backend, state, calls, onSessionChange, onCredentialRotation }
}

function workbench(client: ReturnType<typeof fixture>['client']) {
  const assertReady = () => {}
  return createBillingAdapter({
    client, assertReady, accountWork: createAccountWorkGate({ assertReady, revision: () => client.getSessionRevision!() }),
    paymentWindow: { open: vi.fn(), openUrl: vi.fn(), close: vi.fn(), isOpen: () => false },
  }).service
}

describe('Sub2API account data contracts', () => {
  it('keeps concurrent subscription periods separate and never uses consumption as a limit', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/subscriptions') ? json([
      { id: 1, group_id: 9, status: 'active', monthly_usage_usd: 12, weekly_usage_usd: 4, daily_usage_usd: 1,
        group: { name: 'Native subscription', daily_limit_usd: 5, weekly_limit_usd: 20, monthly_limit_usd: 60 },
        user: { access_token: 'private' }, notes: 'admin-only' },
      { id: 2, group_id: 9, status: 'expired', daily_usage_usd: 0, group: { daily_limit_usd: null, weekly_limit_usd: 0 } },
      { id: 3, group_id: 9, status: 'active', monthly_usage_usd: 2.5 },
    ]) : undefined
    await f.client.login(loginInput)
    const result = await f.client.getSubscriptionSelf()
    expect(result.billingPreference).toBeNull()
    expect(result.activeSubscriptions).toHaveLength(2)
    expect(result.allSubscriptions[0]).toMatchObject({ amountTotal: null, amountUsed: null, groupName: 'Native subscription', quotaPeriods: [
      { period: 'daily', limit: 5, used: 1, limitState: 'limited' },
      { period: 'weekly', limit: 20, used: 4, limitState: 'limited' },
      { period: 'monthly', limit: 60, used: 12, limitState: 'limited' },
    ] })
    expect(result.allSubscriptions[1].quotaPeriods).toMatchObject([
      { limit: null, used: 0, limitState: 'unlimited' }, { limit: null, used: null, limitState: 'unlimited' },
      { limit: null, used: null, limitState: 'unknown' },
    ])
    expect(result.allSubscriptions[2].quotaPeriods?.[2]).toMatchObject({ used: 2.5, limit: null, limitState: 'unknown' })
    expect(JSON.stringify(result)).not.toMatch(/private|admin-only/)
  })

  it('rejects unsupported subscription writes and task reads without issuing requests', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    const count = f.calls.length
    expect(f.client.capabilities).toMatchObject({ supportsSubscriptions: true, supportsSubscriptionPreference: false,
      supportsSubscriptionPayment: true, supportsSubscriptionBalancePurchase: false, supportsTasks: false })
    await expect(f.client.updateSubscriptionPreference('wallet_first')).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    // Only the one online checkout Sub2API has; a malformed input never reaches the order endpoint.
    await expect(f.client.createSubscriptionPayment({ planId: 1, provider: 'epay' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(f.client.createSubscriptionPayment({ planId: 1, provider: 'stripe' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(f.client.createSubscriptionPayment({ planId: 0, provider: 'epay', paymentMethod: 'alipay' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(f.client.purchaseSubscriptionWithBalance(1)).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    await expect(f.client.getTasks()).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    expect(f.calls).toHaveLength(count)
  })

  it('labels dashboard data as all-time summary and distinguishes zero from a missing metric', async () => {
    const f = fixture()
    let payload: unknown = { total_actual_cost: 0, total_requests: 0, total_tokens: 0 }
    f.state.override = ({ url }) => url.pathname.endsWith('/usage/dashboard/stats') ? json(payload) : undefined
    await f.client.login(loginInput)
    const query = { startTimestamp: 1788825600, endTimestamp: 1788912000 }
    expect(await f.client.getDashboard(query)).toMatchObject({ coverage: 'all-time-summary', startTimestamp: 0, quota: 0, count: 0, tokens: 0 })
    expect(f.calls.at(-1)?.url.search).toBe('')
    payload = { total_requests: 0, total_tokens: 0 }
    await expect(f.client.getDashboard(query)).rejects.toMatchObject({ code: 'PROTOCOL' })
    expect(f.client.getSessionState().authenticated).toBe(true)
  })

  it('uses identical explicit date and supported filters for list and stats, including the full end day', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/usage') ? json({ items: [], total: 0 })
      : url.pathname.endsWith('/usage/stats') ? json({ total_actual_cost: 0 }) : undefined
    await f.client.login(loginInput)
    const result = await f.client.getUsage({ page: 2, pageSize: 10, startDate: '2026-09-08', endDate: '2026-09-08', timezone: 'Asia/Shanghai',
      modelName: 'test-model', apiKeyId: 4, groupId: 5, billingType: 0 })
    const queries = f.calls.filter(({ url }) => url.pathname.endsWith('/usage') || url.pathname.endsWith('/usage/stats')).map(({ url }) => Object.fromEntries(url.searchParams))
    expect(queries).toHaveLength(2)
    for (const query of queries) expect(query).toEqual({ page: '2', page_size: '10', start_date: '2026-09-08', end_date: '2026-09-08', timezone: 'Asia/Shanghai', model: 'test-model', api_key_id: '4', group_id: '5', billing_type: '0' })
    expect(result.dateRange).toEqual({ startDate: '2026-09-08', endDate: '2026-09-08', timezone: 'Asia/Shanghai' })
    expect(result.stats).toEqual({ quota: 0, rpm: null, tpm: null })
  })

  it.each(['group', 'tokenName', 'requestId', 'upstreamRequestId', 'type', 'startTimestamp', 'endTimestamp'])('rejects unsupported %s filters before network access', async (key) => {
    const f = fixture()
    await f.client.login(loginInput)
    const count = f.calls.length
    await expect(f.client.getUsage({ [key]: key.endsWith('Timestamp') || key === 'type' ? 2 : 'test' })).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    expect(f.calls).toHaveLength(count)
  })

  it.each([{ startDate: '2026-02-30' }, { timezone: 'invalid/timezone' }, { startDate: '2026-09-10', endDate: '2026-09-09' }, { apiKeyId: -1 }, { pageSize: 101 }])('rejects invalid calendar and filter values: %j', async (query) => {
    const f = fixture()
    await f.client.login(loginInput)
    const count = f.calls.length
    await expect(f.client.getUsage(query)).rejects.toMatchObject({ code: 'INVALID' })
    expect(f.calls).toHaveLength(count)
  })

  it('does not turn malformed subscription, usage, or stats responses into empty/zero data', async () => {
    const f = fixture()
    let rows: unknown = {}
    f.state.override = ({ url }) => url.pathname.endsWith('/usage') ? json(rows)
      : url.pathname.endsWith('/usage/stats') || url.pathname.endsWith('/subscriptions') ? json({}) : undefined
    await f.client.login(loginInput)
    await expect(f.client.getSubscriptionSelf()).rejects.toMatchObject({ code: 'PROTOCOL' })
    await expect(f.client.getUsage()).rejects.toMatchObject({ code: 'PROTOCOL' })
    rows = { items: [] }
    await expect(f.client.getUsage()).rejects.toMatchObject({ code: 'PROTOCOL' })
    expect(f.client.getSessionState().authenticated).toBe(true)
  })
})

describe('Sub2API announcement sessions', () => {
  it('requires a logged-in user before loading notices', async () => {
    const f = fixture()
    await expect(f.client.getNotice!()).rejects.toMatchObject({ code: 'SIGNED_OUT' })
    expect(f.calls).toHaveLength(0)
  })

  it('acknowledges only the selected unread announcement from the displayed snapshot', async () => {
    const f = fixture()
    let announcements = [noticeRecord(7), noticeRecord(8, { read_at: '2026-09-09T01:00:00Z' }), noticeRecord(9)]
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json(announcements)
      : /\/announcements\/\d+\/read$/.test(url.pathname) ? json({ message: 'ok' }) : undefined
    await f.client.login(loginInput)
    const first = (await f.client.getNotice!())!
    await expect(f.client.markNoticeRead!('7', '7')).rejects.toMatchObject({ code: 'INVALID' })
    await expect(f.client.markNoticeRead!(`sub2api-${'0'.repeat(64)}`, '7')).rejects.toMatchObject({ code: 'STALE' })
    await f.client.markNoticeRead!(first.id, '7')
    await f.client.markNoticeRead!(first.id, '7')
    await f.client.markNoticeRead!(first.id, '8')
    expect(f.calls.filter(({ init, url }) => init.method === 'POST' && url.pathname.includes('/announcements/'))
      .map(({ url, token, init }) => ({ path: url.pathname, token, body: init.body }))).toEqual([
      { path: '/api/v1/announcements/7/read', token: 'access-7', body: undefined },
    ])
    await f.client.markNoticeRead!(first.id, '9')
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/read')).map(({ url }) => url.pathname))
      .toEqual(['/api/v1/announcements/7/read', '/api/v1/announcements/9/read'])
    // The next server response remains authoritative, even after a successful POST.
    expect((await f.client.getNotice!())?.entries?.map(({ read }) => read)).toEqual([false, true, false])
    announcements = announcements.map((item) => ({ ...item, read_at: '2026-09-10T00:00:00Z' }))
    const readNotice = (await f.client.getNotice!())!
    expect(readNotice.id).toBe(first.id)
    expect(readNotice.entries?.every(({ read }) => read)).toBe(true)
    const before = f.calls.length
    await f.client.markNoticeRead!(readNotice.id, '9')
    expect(f.calls).toHaveLength(before)
  })

  it('rejects missing, malformed and unlisted entry IDs without marking any announcement read', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json([noticeRecord(7), noticeRecord(8)]) : undefined
    await f.client.login(loginInput)
    const notice = (await f.client.getNotice!())!
    for (const entryId of [undefined, null, {}, 7, '', '0', '-1', '01', '1.5', ' 7 ', '7/read', '9007199254740992', '9']) {
      await expect(f.client.markNoticeRead!(notice.id, entryId as string)).rejects.toMatchObject({ code: 'INVALID' })
    }
    expect(f.calls.some(({ url }) => url.pathname.endsWith('/read'))).toBe(false)
  })

  it('keeps the selected announcement unread after a failed write so it can be retried', async () => {
    const f = fixture()
    let failed = true
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json([noticeRecord(7), noticeRecord(8)])
      : url.pathname.endsWith('/read') ? failed ? new Response('', { status: 503 }) : json({ message: 'ok' }) : undefined
    await f.client.login(loginInput)
    const notice = (await f.client.getNotice!())!
    await expect(f.client.markNoticeRead!(notice.id, '7')).rejects.toThrow()
    failed = false
    await expect(f.client.markNoticeRead!(notice.id, '7')).resolves.toBeUndefined()
    await expect(f.client.markNoticeRead!(notice.id, '7')).resolves.toBeUndefined()
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/read')).map(({ url }) => url.pathname))
      .toEqual(['/api/v1/announcements/7/read', '/api/v1/announcements/7/read'])
    expect(f.client.getSessionState().authenticated).toBe(true)
  })

  it('invalidates a displayed snapshot after a newer publication is fetched', async () => {
    const f = fixture()
    let content = '第一版'
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json([noticeRecord(7, { content })]) : undefined
    await f.client.login(loginInput)
    const first = (await f.client.getNotice!())!
    content = '第二版'
    expect((await f.client.getNotice!())?.id).not.toBe(first.id)
    await expect(f.client.markNoticeRead!(first.id, '7')).rejects.toMatchObject({ code: 'STALE' })
    expect(f.calls.some(({ url }) => url.pathname.endsWith('/read'))).toBe(false)
  })

  it('clears announcement snapshots across logout and same-user login', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json([noticeRecord()]) : undefined
    await f.client.login(loginInput)
    const notice = (await f.client.getNotice!())!
    f.client.logout()
    await f.client.login(loginInput)
    await expect(f.client.markNoticeRead!(notice.id, '7')).rejects.toMatchObject({ code: 'STALE' })
    expect(f.calls.some(({ url }) => url.pathname.endsWith('/read'))).toBe(false)
  })

  it('returns null for an empty list but rejects malformed lists instead of hiding protocol errors', async () => {
    for (const payload of [[], null, {}, [{ id: '7', title: '公告', content: '内容' }]]) {
      const f = fixture()
      f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json(payload) : undefined
      await f.client.login(loginInput)
      if (Array.isArray(payload) && !payload.length) await expect(f.client.getNotice!()).resolves.toBeNull()
      else await expect(f.client.getNotice!()).rejects.toMatchObject({ code: 'PROTOCOL' })
      expect(f.client.getSessionState().authenticated).toBe(true)
      expect(f.onSessionChange).toHaveBeenCalledTimes(1)
    }
  })

  it('keeps the login and concurrent balance request when a notice response is rejected', async () => {
    const f = fixture()
    let release!: (response: Response) => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { started = resolve })
    f.state.override = ({ url }) => url.pathname.endsWith('/auth/me') ? new Promise<Response>((resolve) => { release = resolve; started() })
      : url.pathname.endsWith('/announcements') ? json({ unexpected: 'shape' }) : undefined
    await f.client.login(loginInput)
    const revision = f.client.getSessionRevision!()
    const balance = f.client.getBalance()
    await gate
    await expect(f.client.getNotice!()).rejects.toMatchObject({ code: 'PROTOCOL' })
    release(json(user()))
    await expect(balance).resolves.toMatchObject({ displayAmount: 100.25 })
    expect(f.client.getSessionRevision!()).toBe(revision)
    expect(f.getSavedAccount()?.userId).toBe('7')
  })

  it('does not sign out on a rejected usage response or an oversized announcement', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/usage') ? Response.json({ invalid: true })
      : url.pathname.endsWith('/usage/stats') ? json({ total_actual_cost: 0 })
        : url.pathname.endsWith('/announcements') ? new Response('', { headers: { 'content-type': 'application/json', 'content-length': '4194305' } }) : undefined
    await f.client.login(loginInput)
    await expect(f.client.getUsage()).rejects.toMatchObject({ code: 'PROTOCOL' })
    await expect(f.client.getNotice!()).rejects.toThrow('公告读取响应超过 4096 KB')
    await expect(f.client.getBalance()).resolves.toMatchObject({ displayAmount: 100.25 })
    expect(f.onSessionChange).toHaveBeenCalledTimes(1)
  })

  it('refreshes a 401 list request once and retries with the rotated bearer token', async () => {
    const f = fixture()
    f.state.override = ({ url, token }) => url.pathname.endsWith('/announcements')
      ? token === 'rotated-7' ? json([noticeRecord()]) : unauthorized() : undefined
    await f.client.login(loginInput)
    f.state.expired = true
    await expect(f.client.getNotice!()).resolves.toMatchObject({ entries: [{ id: '7', read: false }] })
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/announcements')).map(({ token }) => token)).toEqual(['access-7', 'rotated-7'])
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/auth/refresh'))).toHaveLength(1)
  })

  it('refreshes credentials after an acknowledgement 401 without replaying the write', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json([noticeRecord()])
      : url.pathname.endsWith('/read') ? unauthorized() : undefined
    await f.client.login(loginInput)
    const notice = (await f.client.getNotice!())!
    f.state.expired = true
    await expect(f.client.markNoticeRead!(notice.id, '7')).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/read'))).toHaveLength(1)
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/auth/refresh'))).toHaveLength(1)
    expect(f.getSavedAccount()?.credential).toMatchObject({ accessToken: 'rotated-7' })
  })

  it.each([7, 8])('discards an old notice response after switching to user %s', async (nextUser) => {
    const f = fixture()
    let release!: (response: Response) => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { started = resolve })
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? new Promise<Response>((resolve) => {
      release = resolve; started()
    }) : undefined
    await f.client.login(loginInput)
    const pending = expect(f.client.getNotice!()).rejects.toMatchObject({ code: 'STALE' })
    await gate
    f.client.logout()
    f.state.loginId = nextUser
    await f.client.login(loginInput)
    release(json([noticeRecord()]))
    await pending
    expect(f.client.getSessionState().account?.userId).toBe(nextUser)
  })

  it('discards a pending acknowledgement after an account switch', async () => {
    const f = fixture()
    let release!: (response: Response) => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { started = resolve })
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json([noticeRecord(7), noticeRecord(8)])
      : url.pathname.endsWith('/read') ? new Promise<Response>((resolve) => { release = resolve; started() }) : undefined
    await f.client.login(loginInput)
    const notice = (await f.client.getNotice!())!
    const pending = expect(f.client.markNoticeRead!(notice.id, '7')).rejects.toMatchObject({ code: 'STALE' })
    await gate
    f.state.loginId = 8
    await f.client.login(loginInput)
    release(json({ message: 'ok' }))
    await pending
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/read')).map(({ url, token }) => [url.pathname, token]))
      .toEqual([['/api/v1/announcements/7/read', 'access-7']])
    expect(f.client.getSessionState().account?.userId).toBe(8)
  })

  it('does not apply a late acknowledgement to a replacement snapshot', async () => {
    const f = fixture()
    let release!: (response: Response) => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { started = resolve })
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json([noticeRecord(7), noticeRecord(8)])
      : url.pathname.endsWith('/read') ? new Promise<Response>((resolve) => { release = resolve; started() }) : undefined
    await f.client.login(loginInput)
    const first = (await f.client.getNotice!())!
    const pending = expect(f.client.markNoticeRead!(first.id, '7')).rejects.toMatchObject({ code: 'STALE' })
    await gate
    const latest = (await f.client.getNotice!())!
    release(json({ message: 'ok' }))
    await pending
    f.state.override = ({ url }) => url.pathname.endsWith('/read') ? json({ message: 'ok' }) : undefined
    await f.client.markNoticeRead!(latest.id, '7')
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/read')).map(({ url }) => url.pathname))
      .toEqual(['/api/v1/announcements/7/read', '/api/v1/announcements/7/read'])
  })

  it('does not replace a newer announcement snapshot with an older concurrent response', async () => {
    const f = fixture()
    let release!: (response: Response) => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { started = resolve })
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? new Promise<Response>((resolve) => {
      release = resolve; started()
    }) : undefined
    await f.client.login(loginInput)
    const old = expect(f.client.getNotice!()).rejects.toMatchObject({ code: 'STALE' })
    await gate
    f.state.override = ({ url }) => url.pathname.endsWith('/announcements') ? json([noticeRecord(9, { read_at: '2026-09-10T00:00:00Z' })]) : undefined
    const latest = (await f.client.getNotice!())!
    release(json([noticeRecord(7)]))
    await old
    await expect(f.client.markNoticeRead!(latest.id, '9')).resolves.toBeUndefined()
  })
})

describe('changeKeyQuota', () => {
  const input = { id: 42, remainQuota: 2.25, unlimitedQuota: false }
  async function prepare(patch: Record<string, unknown> = {}) {
    const f = fixture()
    await f.restore(saved())
    const record: Key = keyRecord(42, { status: 'quota_exhausted', quota: 3.5, quota_used: 3.5, ...patch })
    f.state.keys = [record]
    f.calls.length = 0
    const writes = () => f.calls.filter(({ init }) => init.method === 'PUT').map(({ body }) => body)
    return { ...f, record, change: f.client.changeKeyQuota!, writes }
  }

  it('preserves network and service failures from the initial read and sends no write', async () => {
    const { state, change, writes } = await prepare()
    const failure = new Error('read failed')
    state.override = () => { throw failure }
    const error = await change(input, vi.fn()).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ cause: { code: 'NETWORK', cause: failure } })
    expect(error).toBeInstanceOf(KeyQuotaReadError)
    state.override = () => new Response('', { status: 503 })
    await expect(change(input, vi.fn())).rejects.toMatchObject({ cause: { code: 'UNAVAILABLE' } })
    expect(writes()).toEqual([])
  })

  it('does not label a network failure after the PUT as a retryable read failure', async () => {
    const { state, change, writes } = await prepare()
    state.override = ({ init }) => {
      if (init.method === 'GET' && writes().length > 0) throw new Error('lost readback')
      return undefined
    }
    await expect(change(input, vi.fn())).resolves.toBe('unconfirmed')
    expect(writes()).toEqual([{ quota: 5.75 }])
  })

  it.each([false, true])('sends only the fresh USD total, then verifies automatic recovery (unlimited %s)', async (unlimitedQuota) => {
    const { record, calls, state, change, writes } = await prepare({
      group_id: null, expires_at: '2034-03-04T05:06:07.321Z', quota_used: 4,
    })
    state.override = ({ init, body }) => {
      if (init.method !== 'PUT') return
      Object.assign(record, body, { status: 'active' })
      return json(record)
    }
    await expect(change({ id: 42, remainQuota: unlimitedQuota ? 0 : 2.25, unlimitedQuota }, vi.fn())).resolves.toBe('enabled')
    expect(writes()).toEqual([{ quota: unlimitedQuota ? 0 : 6.25 }])
    expect(calls.map(({ init, url }) => [init.method, url.pathname])).toEqual([
      ['GET', '/api/v1/keys/42'], ['PUT', '/api/v1/keys/42'], ['GET', '/api/v1/keys/42'],
    ])
  })

  it.each(['active', 'inactive', 'expired', 'quota_exhausted'])('does not force a status change on %s', async (status) => {
    const { change, writes } = await prepare({ status, expires_at: status === 'expired' ? '2020-01-01T00:00:00Z' : null })
    await expect(change(input, vi.fn())).resolves.toBe(status === 'quota_exhausted' ? 'needs-enable' : 'saved')
    expect(writes()).toEqual([{ quota: 5.75 }])
  })

  it('does not let a quota-only edit reactivate an already expired exhausted key', async () => {
    const { change, writes } = await prepare({ expires_at: new Date(now).toISOString() })
    await expect(change(input, vi.fn())).resolves.toBe('refused')
    expect(writes()).toEqual([])
  })

  it.each(['quota', 'whole key'])('keeps the IP lists on a backend that clears the ones a %s write leaves out', async (edit) => {
    const lists = { ip_whitelist: ['203.0.113.7', '198.51.100.0/24'], ip_blacklist: ['192.0.2.1'] }
    const { client, record, state, change, writes } = await prepare({ status: 'active', quota_used: 1, ...lists })
    // sub2api 0.1.161 and older: both lists are overwritten with whatever the body has, present or not.
    state.override = ({ init, body }) => {
      if (init.method !== 'PUT') return
      Object.assign(record, { ip_whitelist: [], ip_blacklist: [] }, body, body.expires_at === '' ? { expires_at: null } : {})
      return json(record)
    }
    if (edit === 'quota') await expect(change(input, vi.fn())).resolves.toBe('saved')
    else await client.updateKey({ id: 42, name: 'renamed', group: 'Codex_pro', remainQuota: 2.25, unlimitedQuota: false, expiredTime: -1 })
    expect(record).toMatchObject({ quota: 3.25, ...lists })
    expect(writes()).toHaveLength(1)
  })

  it('sends an empty IP list back as empty, leaves out the ones it was not told about, and stops at anything else', async () => {
    const empty = await prepare({ status: 'active', ip_whitelist: [], ip_blacklist: null })
    await expect(empty.change(input, vi.fn())).resolves.toBe('saved')
    expect(empty.writes()).toEqual([{ quota: 5.75, ip_whitelist: [] }])
    for (const ip_whitelist of ['203.0.113.7', [7], [null]]) {
      const odd = await prepare({ status: 'active', ip_whitelist })
      await expect(odd.change(input, vi.fn())).resolves.toBe('refused')
      expect(odd.writes()).toEqual([])
    }
  })

  it('refuses missing raw quota or expiry and invalid, unrepresentable or overflowing USD amounts', async () => {
    for (const patch of [{ quota: undefined }, { quota_used: undefined }, { expires_at: undefined }, { quota_used: 999_999_999_999 }]) {
      const { change, writes } = await prepare(patch)
      await expect(change(input, vi.fn())).resolves.toBe('refused')
      expect(writes()).toEqual([])
    }
    const { change, writes } = await prepare()
    for (const patch of [{ id: 0 }, { remainQuota: NaN }, { remainQuota: -1 }, { remainQuota: 0 }, { remainQuota: 1e-10 }, { unlimitedQuota: true }]) {
      await expect(change({ ...input, ...patch }, vi.fn())).resolves.toBe('refused')
    }
    expect(writes()).toEqual([])
  })

  it('preserves amounts at the server’s eight-decimal precision', async () => {
    const { change, writes } = await prepare({ status: 'active', quota_used: 0.1 })
    await expect(change({ ...input, remainQuota: 0.2 }, vi.fn())).resolves.toBe('saved')
    expect(writes()).toEqual([{ quota: 0.3 }])
  })

  it('preserves a representable decimal total even when binary subtraction loses cents', async () => {
    const { change, writes } = await prepare({ status: 'active', quota_used: 999_999_999_999 })
    await expect(change({ ...input, remainQuota: 0.1 }, vi.fn())).resolves.toBe('saved')
    expect(writes()).toEqual([{ quota: 999_999_999_999.1 }])
  })

  it('does not replay an uncertain edit or trust the status from the PUT alone', async () => {
    for (const lost of [false, true]) {
      const { change, record, state, writes } = await prepare()
      state.override = ({ init, body }) => {
        if (init.method !== 'PUT') return
        if (lost) throw new Error('lost')
        return json({ ...record, ...body, status: 'active' })
      }
      await expect(change(input, vi.fn())).resolves.toBe('unconfirmed')
      expect(writes()).toEqual([{ quota: 5.75 }])
    }
  })

  it('does not write when the caller switched away during the fresh read', async () => {
    const { change, state, writes } = await prepare()
    let current = true
    state.override = () => { current = false; return undefined }
    await expect(change(input, () => { if (!current) throw new Error('stale') })).rejects.toThrow('stale')
    expect(writes()).toEqual([])
  })
})

describe('Sub2API RelayBackend adapter', () => {
  it('uses the subscription group before the row group and never looks up a plan', async () => {
    const f = fixture()
    const longTitle = '测试'.repeat(64)
    const group = { name: '测试分组', notes: 'private-row-note' }
    const subscription = { group: { name: '  <b>测试订阅分组</b>  ', notes: 'private-group-note' }, notes: 'private-note' }
    f.state.override = ({ url }) => url.pathname.endsWith('/usage') ? json({ items: [
      { id: 1, billing_type: 1, subscription, group },
      { id: 2, billing_type: 1, group: { name: '  ' + longTitle + '超长' } },
      { id: 3, billing_type: 1, subscription: { group: { name: '  ' } }, group },
      { id: 4, billing_type: 1, subscription: { group: { name: 42 } }, group },
      { id: 5, billing_type: 1, subscription: { group: [] }, group: { name: ['测试分组'] } },
      { id: 6, billing_type: 1, subscription_plan_title: 'private-name' },
      { id: 7, billing_type: 0, subscription, group },
    ] }) : url.pathname.endsWith('/usage/stats') ? json({ total_actual_cost: 0 }) : undefined
    await f.client.login(loginInput)
    const before = f.calls.length
    const { records } = await f.client.getUsage()
    expect(f.calls.slice(before).map(({ url }) => url.pathname).sort()).toEqual(['/api/v1/usage', '/api/v1/usage/stats'])
    expect(records[0]).toMatchObject({ group: '测试分组', details: { billingType: 'subscription', subscriptionPlanTitle: '<b>测试订阅分组</b>' } })
    expect(records[1].details).toMatchObject({ billingType: 'subscription', subscriptionPlanTitle: longTitle })
    for (const { details } of records.slice(2, 4)) {
      expect(details).toMatchObject({ billingType: 'subscription', subscriptionPlanTitle: '测试分组' })
    }
    expect(records.slice(4).map(({ details }) => details.billingType)).toEqual(['subscription', 'subscription', 'balance'])
    for (const row of records) expect(row).toMatchObject({ quota: 0, details: { costs: { actual: null } } })
    for (const { details } of records.slice(4)) expect(details).not.toHaveProperty('subscriptionPlanTitle')
    expect(JSON.stringify(records)).not.toContain('private-')
  })

  it('rejects missing, unsupported or non-numeric billing types even when a group or a new-api source is present', async () => {
    const f = fixture()
    const items = [undefined, null, '0', '1', 2, -1, true, false, [1]].map((billing_type, index) => ({
      id: index + 1, billing_type, billing_source: 'subscription', other: { billing_source: 'wallet' },
      subscription: { group: { name: '测试订阅分组' } }, group: { name: '测试分组' },
    }))
    f.state.override = ({ url }) => url.pathname.endsWith('/usage') ? json({ items })
      : url.pathname.endsWith('/usage/stats') ? json({ total_actual_cost: 0 }) : undefined
    await f.client.login(loginInput)
    const { records } = await f.client.getUsage()
    expect(records).toHaveLength(items.length)
    for (const { details } of records) {
      expect(details.billingType).toBeNull()
      expect(details.costs?.actual).toBeNull()
      expect(details).not.toHaveProperty('subscriptionPlanTitle')
    }
  })

  it('preserves user usage costs and token breakdown without exposing administrator fields', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/usage') ? json({ items: [{
      id: 42, created_at: '2026-09-08T01:00:00Z', model: 'claude-opus', request_id: 'request-42',
      input_tokens: 600, output_tokens: 300, cache_read_tokens: 1200, cache_creation_tokens: 500,
      cache_creation_5m_tokens: 200, cache_creation_1h_tokens: 300,
      input_cost: 0.006, output_cost: 0.009, cache_read_cost: 0.0012, cache_creation_cost: 0.008,
      total_cost: 0.0242, actual_cost: 0.0121, rate_multiplier: 0.5, billing_type: 1,
      billing_mode: 'token', long_context_billing_applied: true, service_tier: 'priority',
      reasoning_effort: 'max', duration_ms: 16321, first_token_ms: 4778, stream: true,
      api_key: { name: 'desktop-claude', key: 'private-key-value' }, group: { name: 'Claude-MAX(不限客户端)' },
      user: { email: 'private-owner-value' }, account_id: 444, account: { name: 'private-account-value' },
      account_rate_multiplier: 9, account_stats_cost: 99, channel_id: 555,
      upstream_request_id: 'private-upstream-request', upstream_model: 'private-upstream-model',
      upstream_reasoning_effort: 'private-upstream-effort', billing_tier: 'private-admin-tier',
    }] }) : url.pathname.endsWith('/usage/stats') ? json({ total_actual_cost: 0.0121 }) : undefined
    await f.client.login(loginInput)
    const usage = await f.client.getUsage()
    expect(usage.records).toHaveLength(1)
    const row = usage.records[0]
    expect(row).toMatchObject({
      quota: 0.0121, tokenName: 'desktop-claude', group: 'Claude-MAX(不限客户端)', requestId: 'request-42',
      promptTokens: 600, completionTokens: 300, isStream: true, useTimeSeconds: 16.321,
      upstreamRequestId: '',
      details: {
        cacheTokens: 1200, cacheCreationTokens: 500, cacheCreationTokens5m: 200, cacheCreationTokens1h: 300,
        firstResponseTimeMs: 4778, reasoningEffort: 'max', groupRatio: 0.5,
        billingMode: 'token', billingType: 'subscription', longContextBillingApplied: true, serviceTier: 'priority',
        costs: { input: 0.006, output: 0.009, cacheRead: 0.0012, cacheCreation: 0.008,
          total: 0.0242, actual: 0.0121, imageInput: null, imageOutput: null },
        modelPrice: null, modelRatio: null, matchedTier: '', upstreamModelName: '',
      },
    })
    expect(row.details.unitPrices).toBeUndefined()
    expect(row.details.pricingTiers).toBeUndefined()
    expect(JSON.stringify(usage)).not.toContain('private-')
    for (const field of ['account_id', 'account_rate_multiplier', 'account_stats_cost', 'channel_id', 'user']) {
      expect(row).not.toHaveProperty(field)
      expect(row.details).not.toHaveProperty(field)
    }
  })

  it('keeps native image token and cost fields without deriving or duplicating image charges', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/usage') ? json({ items: [{
      id: 43, input_tokens: 1400, output_tokens: 2000, image_input_tokens: 1000, image_output_tokens: 1800,
      input_cost: 0.014, output_cost: 0.04, image_input_cost: 0.01, image_output_cost: 0.036,
      total_cost: 0.1, actual_cost: 0.05, image_count: 2, image_size: '1024x1536', billing_mode: 'image',
      rate_multiplier: 0.5, billing_type: 0, long_context_billing_applied: false,
    }] }) : url.pathname.endsWith('/usage/stats') ? json({ total_actual_cost: 0 }) : undefined
    await f.client.login(loginInput)
    const [row] = (await f.client.getUsage()).records
    expect(row).toMatchObject({ promptTokens: 1400, completionTokens: 2000, quota: 0.05,
      details: { imageInputTokens: 1000, imageOutputTokens: 1800, imageCount: 2, imageSize: '1024x1536',
        billingMode: 'image', billingType: 'balance', longContextBillingApplied: false,
        costs: { input: 0.014, output: 0.04, imageInput: 0.01, imageOutput: 0.036, total: 0.1, actual: 0.05 } } })
    expect(row.details.unitPrices).toBeUndefined()
  })

  it('distinguishes valid zero charges from unavailable historical costs and multipliers', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/usage') ? json({ items: [
      { id: 1, input_cost: 0, output_cost: 0, cache_read_cost: 0, cache_creation_cost: 0,
        total_cost: 0.5, actual_cost: 0, rate_multiplier: 0, first_token_ms: 0, billing_type: 0 },
      { id: 2, total_cost: 0.75 },
      { id: 3, input_cost: '0', output_cost: -1, cache_read_cost: true, cache_creation_cost: {},
        actual_cost: '0', rate_multiplier: -1, first_token_ms: '0', long_context_billing_applied: 'false', billing_type: '0' },
    ] }) : url.pathname.endsWith('/usage/stats') ? json({ total_actual_cost: 0 }) : undefined
    await f.client.login(loginInput)
    const rows = (await f.client.getUsage()).records
    expect(rows[0]).toMatchObject({ quota: 0, details: { groupRatio: 0, firstResponseTimeMs: 0,
      costs: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0.5, actual: 0 } } })
    expect(rows[1]).toMatchObject({ quota: 0.75, details: { groupRatio: null, firstResponseTimeMs: null,
      costs: { input: null, output: null, cacheRead: null, cacheCreation: null, total: 0.75, actual: null } } })
    expect(rows[2]).toMatchObject({ details: { groupRatio: null, firstResponseTimeMs: null, billingType: null,
      longContextBillingApplied: null, costs: { input: null, output: null, cacheRead: null, cacheCreation: null, total: null, actual: null } } })
  })

  it('does not invent a subscription title when the catalog omits a name', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/plans')
      ? json([{ id: 5, group_id: 9, group_name: 'Codex', validity_days: 30, price: 2 },
        { id: 6, name: '订阅套餐', group_id: 9, validity_days: 30, price: 3 }])
      : undefined
    await f.client.login(loginInput)
    const service = workbench(f.client)
    const [plans, existing] = await Promise.all([service.subscription.listPlans(), f.client.listSubscriptionPlans()])
    expect(plans).toMatchObject({ ok: true, data: [{ id: 5, title: '' }, { id: 6, title: '订阅套餐' }] })
    expect(existing.map(plan => plan.title)).toEqual(['订阅套餐', '订阅套餐'])
  })

  it('skips malformed sub2api plans without failing valid or explicit zero-price entries', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/plans')
      ? json([
        null,
        { id: 1, name: '缺价格', validity_days: 30 },
        { id: 2, name: '负价格', validity_days: 30, price: -1 },
        { id: 3, name: '字符串价格', validity_days: 30, price: '0' },
        { id: 4, name: '空价格', validity_days: 30, price: null },
        { name: '缺ID', validity_days: 30, price: 10 },
        { id: 0, name: '零ID', validity_days: 30, price: 10 },
        { id: '7', name: '字符串ID', validity_days: 30, price: 10 },
        { id: 8, name: '缺天数', price: 10 },
        { id: 9, name: '零天数', validity_days: 0, price: 10 },
        { id: 10, name: '负天数', validity_days: -5, price: 10 },
        { id: 11, name: '字符串天数', validity_days: '30', price: 10 },
        { id: 12, name: '合法零元', validity_days: 30, price: 0 },
        { id: 13, name: '合法收费', validity_days: 30, price: 15.5 },
      ])
      : url.pathname.endsWith('/payment/checkout-info')
        ? json({ methods: { alipay: { display_name: '支付宝', single_min: 0 } }, global_min: 0 })
        : url.pathname.endsWith('/payment/orders')
          ? json({ out_trade_no: 'sub-zero-1', pay_url: 'https://pay.example.test/zero' })
          : undefined
    await f.client.login(loginInput)
    const service = workbench(f.client)
    const [plans, classic] = await Promise.all([service.subscription.listPlans(), f.client.listSubscriptionPlans()])
    expect(plans).toMatchObject({ ok: true, data: [
      { id: 12, title: '合法零元', priceAmount: 0, durationValue: 30 },
      { id: 13, title: '合法收费', priceAmount: 15.5, durationValue: 30 },
    ] })
    expect(classic.map(item => ({ id: item.id, priceAmount: item.priceAmount }))).toEqual([
      { id: 12, priceAmount: 0 },
      { id: 13, priceAmount: 15.5 },
    ])
    expect(await service.subscription.createSubscriptionPayment({ planId: 1, provider: 'epay', paymentMethod: 'alipay' }))
      .toMatchObject({ ok: false, error: { code: 'PLAN_NOT_FOUND' } })
    expect(await service.subscription.createSubscriptionPayment({ planId: 12, provider: 'epay', paymentMethod: 'alipay' }))
      .toMatchObject({ ok: true, data: { opened: true, tradeNo: 'sub-zero-1' } })
  })

  it('converts sub2api weekly validity plans to days * 7 and maps unknown units to days', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/plans')
      ? json([
        { id: 21, name: '周卡', validity_days: 2, validity_unit: 'week', price: 10 },
        { id: 22, name: '月卡', validity_days: 3, validity_unit: 'month', price: 30 },
        { id: 23, name: '天卡', validity_days: 15, validity_unit: 'day', price: 8 },
        { id: 24, name: '未知单位', validity_days: 5, validity_unit: 'quarter', price: 12 },
        { id: 25, name: '溢出周数', validity_days: Number.MAX_VALUE / 2, validity_unit: 'week', price: 9 },
        { id: 26, name: '安全整数溢出周数', validity_days: Math.floor(Number.MAX_SAFE_INTEGER / 7) + 1, validity_unit: 'week', price: 9 },
        { id: 27, name: '安全整数溢出天数', validity_days: Number.MAX_SAFE_INTEGER + 2, validity_unit: 'day', price: 9 },
      ])
      : undefined
    await f.client.login(loginInput)
    expect(await f.client.listSubscriptionPlans()).toMatchObject([
      { id: 21, title: '周卡', durationUnit: 'day', durationValue: 14 },
      { id: 22, title: '月卡', durationUnit: 'month', durationValue: 3 },
      { id: 23, title: '天卡', durationUnit: 'day', durationValue: 15 },
      { id: 24, title: '未知单位', durationUnit: 'day', durationValue: 5 },
    ])
  })

  it('maps account-center reads from native endpoints without exposing credentials', async () => {
    const f = fixture()
    f.state.override = ({ url }) => {
      const path = url.pathname
      if (path.endsWith('/usage')) return json({ page: 2, page_size: 10, total: 12, items: [{ id: 9, created_at: '2026-09-08T01:00:00Z', model: 'gpt-5.6-sol', input_tokens: 10, output_tokens: 20, actual_cost: 0.12, stream: true, api_key: { name: 'Codex', key: 'do-not-return' }, group: { name: 'Codex_pro' } }] })
      if (path.endsWith('/usage/stats')) return json({ total_actual_cost: 0.12, rpm: 1, tpm: 30 })
      if (path.endsWith('/payment/checkout-info')) return json({ methods: { alipay: { display_name: '支付宝', single_min: 5 } }, global_min: 5 })
      if (path.endsWith('/payment/orders/my')) return json({ page: 1, page_size: 10, total: 1, items: [{ id: 3, amount: 10, pay_amount: 70, out_trade_no: 'trade-3', payment_type: 'alipay', status: 'COMPLETED', created_at: '2026-09-08T00:00:00Z' }] })
      if (path.endsWith('/payment/plans')) return json([{ id: 4, group_id: 1, name: '月度订阅', description: '套餐', price: 20, validity_days: 30, validity_unit: 'day', group_name: 'Codex_pro' }])
      if (path.endsWith('/subscriptions')) return json([{ id: 5, group_id: 1, status: 'active', starts_at: '2026-09-01T00:00:00Z', expires_at: '2026-10-01T00:00:00Z', monthly_usage_usd: 2.5 }])
      if (path.endsWith('/user/aff')) return json({ aff_code: 'invite7', aff_count: 2, aff_quota: 1.2, aff_history_quota: 3.4 })
      if (path.endsWith('/announcements')) return json([{ id: 12, title: '系统公告', content: '充值后额度会自动到账。' }])
      if (path.endsWith('/redeem')) return json({ type: 'balance', value: 7.5, new_balance: 107.75 })
    }
    await f.client.login(loginInput)
    const usage = await f.client.getUsage({ page: 2, pageSize: 10, modelName: 'gpt-5.6-sol' })
    expect(usage).toMatchObject({ page: 2, total: 12, records: [{ quota: 0.12, modelName: 'gpt-5.6-sol', group: 'Codex_pro' }] })
    expect(await f.client.getTopupInfo()).toMatchObject({ minTopup: 5, paymentMethods: [{ type: 'alipay', name: '支付宝' }], creditMultiplier: 1 })
    expect(await f.client.listTopupOrders()).toMatchObject({ orders: [{ tradeNo: 'trade-3', money: 70, status: 'success' }] })
    expect(await f.client.listSubscriptionPlans()).toMatchObject([{ title: '月度订阅', durationValue: 30 }])
    expect(await f.client.getSubscriptionSelf()).toMatchObject({ activeSubscriptions: [{ id: 5, amountUsed: null,
      quotaPeriods: [{ period: 'daily', limitState: 'unknown' }, { period: 'weekly', limitState: 'unknown' }, { period: 'monthly', used: 2.5, limit: null }] }] })
    expect(await f.client.getProfile()).toMatchObject({ affCode: 'invite7', affCount: 2, affQuota: 1.2 })
    await expect(f.client.getNotice?.()).resolves.toEqual({ id: expect.stringMatching(/^sub2api-[a-f0-9]{64}$/),
      text: '系统公告\n\n充值后额度会自动到账。', entries: [{ id: '12', title: '系统公告', text: '充值后额度会自动到账。', read: false }] })
    await expect(f.client.redeemTopupCode('CARD-7')).resolves.toEqual({ type: 'balance', quotaAdded: 7.5 })
    expect(JSON.stringify(usage)).not.toContain('do-not-return')
  })
  it.each([
    ['subscription', 0, 0],
    ['concurrency', 5, 0],
    ['balance', -2.5, -2.5],
  ] as const)('accepts committed %s redemptions without replaying the code or exposing native fields', async (type, value, quotaAdded) => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/redeem') ? json({
      id: 42, code: 'PRIVATE-CARD', type, value, status: 'used', used_by: 7,
      validity_days: 30, user: { access_token: 'private-token' },
    }) : undefined
    await f.client.login(loginInput)
    await expect(f.client.redeemTopupCode('PRIVATE-CARD')).resolves.toEqual({ type, quotaAdded })
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/redeem'))).toHaveLength(1)
    expect(f.client.getSessionState().authenticated).toBe(true)
  })
  it.each([
    { type: 'balance', amount: 10 },
    { type: 'subscription', value: '30' },
    { type: 'unknown-balance', value: 10 },
  ])('rejects malformed redemption receipts without retrying or clearing the session: %j', async (receipt) => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/redeem') ? json(receipt) : undefined
    await f.client.login(loginInput)
    await expect(f.client.redeemTopupCode('CARD')).rejects.toMatchObject({ code: 'PROTOCOL' })
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/redeem'))).toHaveLength(1)
    expect(f.client.getSessionState().authenticated).toBe(true)
  })
  it('distinguishes a confirmed full-balance mismatch from missing affiliate data before sending money', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    const service = workbench(f.client)
    for (const available of [1.25, 0, undefined, '1.25', -1]) {
      f.state.override = ({ url }) => url.pathname.endsWith('/user/aff') ? json({ aff_quota: available }) : undefined
      const result = await service.topup.transferAffiliateQuota({ quota: available === 0 ? 1e-10 : 1.2 })
      const code = available === 1.25 || available === 0 ? 'AFFILIATE_TRANSFER_REJECTED' : 'SERVER_ERROR'
      expect(result).toMatchObject({ ok: false, error: { code, retryable: false } })
    }
    expect(f.calls.some(({ url }) => url.pathname.endsWith('/user/aff/transfer'))).toBe(false)
  })

  it('keeps the invite code during a concurrent rejected transfer against a zero balance', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.override = ({ url }) => url.pathname.endsWith('/user/aff')
      ? json({ aff_code: 'invite7', aff_count: 2, aff_quota: 0, aff_history_quota: 3.4 }) : undefined
    const [transfer, profile] = await Promise.all([
      workbench(f.client).topup.transferAffiliateQuota({ quota: 1e-10 }), f.client.getProfile(),
    ])
    expect(transfer).toMatchObject({ error: { code: 'AFFILIATE_TRANSFER_REJECTED' } })
    expect(profile).toMatchObject({ affCode: 'invite7', affCount: 2, affQuota: 0, affHistoryQuota: 3.4 })
    expect(f.calls.some(({ url }) => url.pathname.endsWith('/user/aff/transfer'))).toBe(false)
  })

  it('transfers an exact fractional balance with one empty POST and no client-side quota fields', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    let available = 1.254321
    f.state.override = ({ url }) => {
      if (url.pathname.endsWith('/user/aff')) return json({ aff_quota: available })
      if (url.pathname.endsWith('/user/aff/transfer')) {
        available = 0
        return json({ transferred: 1.254321 })
      }
    }
    const service = workbench(f.client)
    const result = await service.topup.transferAffiliateQuota({ quota: 1.254321 })
    expect(result).toMatchObject({ ok: true, data: { transferred: true } })
    expect(await service.topup.transferAffiliateQuota({ quota: 1.254321 })).toMatchObject({
      ok: false, error: { code: 'AFFILIATE_TRANSFER_REJECTED' },
    })
    const transfers = f.calls.filter(({ url }) => url.pathname.endsWith('/user/aff/transfer'))
    expect(transfers).toHaveLength(1)
    expect(transfers[0].init.method).toBe('POST')
    expect(transfers[0].body).toEqual({})
    expect(transfers[0].url.search).toBe('')
  })

  it.each(['401', 'disconnected'] as const)('sends the fractional full balance once without retrying a %s response', async failure => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.override = ({ url }) => {
      if (url.pathname.endsWith('/user/aff')) return json({ aff_quota: 1.254321 })
      if (url.pathname.endsWith('/user/aff/transfer')) {
        if (failure === '401') return unauthorized()
        throw new Error('connection lost')
      }
    }
    const result = await workbench(f.client).topup.transferAffiliateQuota({ quota: 1.254321 })
    expect(result).toMatchObject({ ok: false, error: { retryable: false } })
    expect(!result.ok && result.error.code).not.toBe('AFFILIATE_TRANSFER_REJECTED')
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/user/aff/transfer'))).toHaveLength(1)
  })

  it.each([[100, 10, 110], [100, 0.07, 100.07], [7, 1.25, 7.09]])('rounds the fee up only for a fractional cent on %s at %s percent', async (amount, rate, payableAmount) => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/checkout-info')
      ? json({ balance_recharge_multiplier: 1, recharge_fee_rate: rate, methods: { alipay: { currency: 'CNY' } } }) : undefined
    await f.client.login(loginInput)
    expect(await f.client.quoteTopupAmount({ amount })).toEqual({ amount, payableAmount })
  })
  it('stops at the last checkout read and sends only the newly confirmed historical order', async () => {
    const f = fixture()
    let currency = 'CNY'
    f.state.override = ({ url, init }) => {
      if (url.pathname.endsWith('/payment/checkout-info')) return json({
        balance_recharge_multiplier: 1.2, recharge_fee_rate: 2, methods: { alipay: { currency } },
      })
      if (url.pathname.endsWith('/payment/orders') && init.method === 'POST') return json({
        pay_url: 'https://pay.example.test/recharge', out_trade_no: 'trade-new', pay_amount: 7.5, currency,
      })
    }
    await f.client.login(loginInput)
    const { topup } = workbench(f.client)
    const input = { amount: 10, paymentMethod: 'alipay' }
    const orders = () => f.calls.filter(({ url, init }) => url.pathname.endsWith('/payment/orders') && init.method === 'POST')
    await topup.quoteTopupAmount({ amount: input.amount })
    await topup.getTopupInfo()
    currency = 'USD'
    expect(await topup.createTopupPayment(input)).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(orders()).toHaveLength(0)
    await topup.quoteTopupAmount({ amount: input.amount })
    expect(await topup.getTopupInfo()).toMatchObject({ ok: true, data: { creditUnknownFrom: 0 } })
    expect(await topup.createTopupPayment(input)).toMatchObject({ ok: true, data: { tradeNo: 'trade-new' } })
    expect(orders().map(({ body }) => body)).toEqual([{ amount: 10, payment_type: 'alipay', order_type: 'balance', is_mobile: false }])
  })
  it.each([
    [2, 3, 'CNY', 'CNY'], [2, 1, 'CNY', 'CNY'], [2, 2, 'USD', 'EUR'],
  ] as const)('checks the last rules as one offer (fee %s to %s, currency %s to %s)', async (before, after, first, last) => {
    const f = fixture()
    let changed = false
    let reads = 0
    const submitted = vi.fn()
    f.state.override = ({ url }) => {
      if (url.pathname.endsWith('/payment/checkout-info')) return json({
        balance_recharge_multiplier: 1.5, recharge_fee_rate: changed ? after : before,
        methods: { alipay: { currency: changed ? last : first } },
      })
      if (url.pathname.endsWith('/payment/orders')) {
        submitted()
        return json({ pay_url: 'https://pay.example.test/recharge', out_trade_no: 'trade-confirmed' })
      }
    }
    await f.client.login(loginInput)
    const topup = workbench({
      ...f.client,
      getTopupInfo: () => {
        // Only the final rules read sees the change. All preceding quotes still agree.
        if (++reads === 2) changed = true
        return f.client.getTopupInfo()
      },
    }).topup
    const input = { amount: 10, paymentMethod: 'alipay' }
    await topup.quoteTopupAmount({ amount: input.amount })
    await topup.getTopupInfo()
    expect(await topup.createTopupPayment(input)).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(submitted).not.toHaveBeenCalled()
    await topup.quoteTopupAmount({ amount: input.amount })
    await topup.getTopupInfo()
    expect(await topup.createTopupPayment(input)).toMatchObject({ ok: true })
    expect(submitted).toHaveBeenCalledTimes(1)
  })

  it.each([
    [{ pay_amount: 7.15, currency: 'usd' }, { amount: 7.15, currency: 'USD' }],
    [{ pay_amount: 9.8, currency: 'CNY' }, { amount: 9.8, currency: 'CNY' }],
    [{ pay_amount: 10, currency: 'CNY' }, { amount: 10, currency: 'CNY' }],
    [{ pay_amount: 10, currency: 'USD' }, { amount: 10, currency: 'USD' }],
    [{ pay_amount: 10.2, currency: 'CNY' }, { amount: 10.2, currency: 'CNY' }],
    [{ currency: 'USD' }, null], [{ pay_amount: 7.15 }, null], [{}, null],
  ] as const)('keeps the same real price through QR, payment tracking and order history: %j', async (price, expected) => {
    const f = fixture()
    const order = { id: 9, amount: 16, out_trade_no: 'qr-order', payment_type: 'alipay', ...price }
    f.state.override = ({ url }) => {
      if (url.pathname.endsWith('/payment/checkout-info')) return json({
        balance_recharge_multiplier: 1.6, methods: { alipay: { currency: 'CNY' } },
      })
      if (url.pathname.endsWith('/payment/orders')) return json({ ...order, qr_code: 'weixin://wxpay/bizpayurl?pr=test' })
      if (url.pathname.endsWith('/payment/orders/my')) return json({ items: [order] })
    }
    await f.client.login(loginInput)
    const openQrCode = vi.fn()
    const assertReady = () => {}
    const adapter = createBillingAdapter({
      client: f.client, assertReady, accountWork: createAccountWorkGate({ assertReady, revision: () => f.client.getSessionRevision!() }),
      paymentWindow: { open: vi.fn(), openUrl: vi.fn(), openQrCode, close: vi.fn(), isOpen: () => false },
      payments: { store: { read: async () => [], write: vi.fn() }, readStatus: async () => 'pending' },
    })
    try {
      const { topup } = adapter.service
      await topup.getTopupInfo()
      await topup.quoteTopupAmount({ amount: 10 })
      if (expected?.amount === 10 && expected.currency === 'CNY') {
        expect(await topup.createTopupPayment({ amount: 10, paymentMethod: 'alipay' })).toMatchObject({ ok: true })
      } else {
        expect(await topup.createTopupPayment({ amount: 10, paymentMethod: 'alipay' }))
          .toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
        expect(openQrCode).not.toHaveBeenCalled()
        expect(await adapter.paymentService?.getCurrent()).toMatchObject({
          data: { tradeNo: 'qr-order', payable: expected, confirmation: { quoted: { amount: 10, currency: 'CNY' } } },
        })
        expect(await adapter.paymentService?.reopen({ tradeNo: 'qr-order', confirm: true })).toMatchObject({ ok: true })
      }
      expect(f.calls.filter(({ url, init }) => url.pathname.endsWith('/payment/orders') && init.method === 'POST')).toHaveLength(1)
      expect(openQrCode).toHaveBeenCalledTimes(1)
      expect(openQrCode.mock.calls[0][0]).toMatchObject(expected ?? { priceUnknown: true })
      expect(await adapter.paymentService?.getCurrent()).toMatchObject({ data: { tradeNo: 'qr-order', payable: expected } })
      const result = await topup.listTopupOrders()
      expect(result).toMatchObject({ ok: true, data: { orders: [{
        tradeNo: 'qr-order', paidAmount: expected?.amount ?? 0, paidCurrency: expected?.currency ?? null,
      }] } })
    } finally { adapter.dispose() }
  })

  it('checks a delayed historical order again inside the session operation without sending it', async () => {
    const f = fixture()
    const stop = new Error('previous order changed')
    const refused = vi.fn(() => { throw stop })
    await f.client.login(loginInput)
    await expect(f.client.createTopupPayment({ amount: 10, paymentMethod: 'alipay' }, refused)).rejects.toBe(stop)
    expect(refused).toHaveBeenCalledOnce()
    expect(f.calls.some(({ url }) => url.pathname.endsWith('/payment/orders'))).toBe(false)
  })

  it('rechecks a queued subscription after credential rotation and sends no stale order', async () => {
    let release!: () => void
    let publishStarted!: () => void
    const started = new Promise<void>(resolve => { publishStarted = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const f = fixture({ onCredentialRotation: async () => { publishStarted(); await gate } })
    await f.client.login(loginInput)
    f.state.expired = true
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/orders')
      ? json({ out_trade_no: 'stale', pay_url: 'https://pay.example.test/plan' }) : undefined
    const profile = f.client.getProfile()
    await started
    const stop = new Error('previous order changed')
    let changed = false
    const beforeOrder = vi.fn(() => { if (changed) throw stop })
    const order = f.client.createSubscriptionPayment({ planId: 5, provider: 'epay', paymentMethod: 'alipay' }, beforeOrder)
    changed = true
    release()
    await expect(order).rejects.toBe(stop)
    await expect(profile).resolves.toMatchObject({ userId: 7 })
    expect(beforeOrder).toHaveBeenCalledOnce()
    expect(f.calls.some(({ url }) => url.pathname.endsWith('/payment/orders'))).toBe(false)
  })

  it('creates a Sub2API recharge order and supports QR-only providers', async () => {
    const f = fixture()
    f.state.override = ({ url, init, body }) => {
      if (url.pathname.endsWith('/payment/checkout-info')) return json({ payment_enabled: true, balance_recharge_multiplier: 1.5, recharge_fee_rate: 2, methods: { alipay: { display_name: '支付宝', single_min: 1 } }, global_min: 1 })
      if (url.pathname.endsWith('/payment/orders') && init.method === 'POST') return json({ amount: 15, pay_amount: 10.2, qr_code: 'weixin://wxpay/bizpayurl?pr=test', out_trade_no: 'trade-qr', expires_at: '2026-09-10T01:00:00Z', currency: 'CNY', received_amount: body.amount })
    }
    await f.client.login(loginInput)
    await expect(f.client.quoteTopupAmount({ amount: 10 })).resolves.toEqual({ amount: 10, payableAmount: 10.2 })
    expect((await f.client.getTopupInfo()).creditMultiplier).toBe(1.5)
    await expect(f.client.createTopupPayment({ amount: 10, paymentMethod: 'alipay' })).resolves.toMatchObject({ kind: 'qrcode', code: 'weixin://wxpay/bizpayurl?pr=test', tradeNo: 'trade-qr', amount: 10.2 })
    expect(f.calls.filter(({ url, init }) => url.pathname.endsWith('/payment/orders') && init.method === 'POST').map(({ body }) => body))
      .toEqual([{ amount: 10, payment_type: 'alipay', order_type: 'balance', is_mobile: false }])
  })
  it('orders a subscription plan through the shared order endpoint without sending an amount', async () => {
    const f = fixture()
    f.state.override = ({ url, init }) => url.pathname.endsWith('/payment/orders') && init.method === 'POST'
      ? json({ out_trade_no: 'sub2_trade-plan', pay_url: 'https://pay.example.test/plan', expires_at: '2026-09-10T01:00:00Z' })
      : undefined
    await f.client.login(loginInput)
    await expect(f.client.createSubscriptionPayment({ planId: 5, provider: 'epay', paymentMethod: ' alipay ' }))
      .resolves.toEqual({ kind: 'url', url: 'https://pay.example.test/plan', tradeNo: 'sub2_trade-plan', expiresAt: '2026-09-10T01:00:00.000Z' })
    expect(f.calls.filter(({ url, init }) => url.pathname.endsWith('/payment/orders') && init.method === 'POST').map(({ body }) => body))
      .toEqual([{ plan_id: 5, payment_type: 'alipay', order_type: 'subscription', is_mobile: false }])
  })
  it.each(['alipay', 'wxpay', 'wechat', 'wechatpay', 'qqpay'])('does not assume a currency from the %s payment channel', async type => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/checkout-info')
      ? json({ balance_recharge_multiplier: 2, methods: { [type]: {}, other: { currency: 'CNY' } } }) : undefined
    await f.client.login(loginInput)
    expect(await f.client.getTopupInfo()).toMatchObject({
      creditUnknownFrom: 0,
      paymentMethods: [{ type, currency: null }, { type: 'other', currency: 'CNY' }],
    })
  })
  it.each([
    [{}, undefined],
    [{ recharge_bonus_tiers: [] }, undefined],
    [{ recharge_bonus_tiers: [{ min_amount: 100, bonus_percent: 10 }, { min_amount: 50, bonus_percent: 5 }, { min_amount: 10, bonus_percent: 0 }] }, 50],
    [{ recharge_bonus_tiers: [{ bonus_percent: 5 }] }, 0],
    [{ recharge_bonus_tiers: 'later' }, 0],
    [{ balance_recharge_multiplier: undefined }, 0],
    [{ balance_recharge_multiplier: -1 }, 0],
    [{ recharge_fee_rate: 'invalid' }, 0],
    [{ recharge_fee_rate: 101 }, 0],
    [{ methods: {} }, 0],
    [{ methods: { alipay: {} } }, 0],
    [{ methods: { alipay: { available: false, currency: 'CNY' } } }, 0],
    [{ methods: { alipay: { currency: 'cny' }, wxpay: { available: false } } }, undefined],
    [{ methods: { alipay: { currency: 'CNY' }, other: { currency: 'USD', available: false } } }, undefined],
    [{ methods: { other: { currency: 'USD' }, alipay: { currency: 'CNY' } } }, 0],
    [{ methods: { other: {} } }, 0],
    [{ methods: { stripe: { currency: 'USD' } } }, 0],
    [{ methods: { alipay: { currency: 'CNY' } } }, undefined],
  ])('says from which amount the credited balance cannot be worked out: %j', async (change, from) => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/checkout-info')
      ? json({ balance_recharge_multiplier: 2, methods: { alipay: { currency: 'CNY' } }, ...change }) : undefined
    await f.client.login(loginInput)
    expect((await f.client.getTopupInfo()).creditUnknownFrom).toBe(from)
  })
  it('passes a scan-to-pay subscription checkout through as a QR code', async () => {
    const f = fixture()
    f.state.override = ({ url, init }) => url.pathname.endsWith('/payment/orders') && init.method === 'POST'
      ? json({ out_trade_no: 'sub2_trade-qr', qr_code: 'weixin://wxpay/bizpayurl?pr=plan', pay_amount: 71.5, currency: 'CNY' })
      : undefined
    await f.client.login(loginInput)
    await expect(f.client.createSubscriptionPayment({ planId: 5, provider: 'epay', paymentMethod: 'wxpay' }))
      .resolves.toMatchObject({ kind: 'qrcode', code: 'weixin://wxpay/bizpayurl?pr=plan', tradeNo: 'sub2_trade-qr', amount: 71.5, currency: 'CNY' })
  })
  it.each([
    ['PENDING', 'pending'], ['PAID', 'pending'], ['RECHARGING', 'pending'], ['COMPLETED', 'success'],
    ['FAILED', 'failed'], ['CANCELLED', 'failed'], ['EXPIRED', 'expired'], ['REFUNDED', 'unknown'],
    ['REFUND_REQUESTED', 'unknown'], ['REFUNDING', 'unknown'], ['PARTIALLY_REFUNDED', 'unknown'], ['NEW_STATUS', 'unknown'],
  ])('reconciles %s without declaring fulfillment until COMPLETED', async (status, expected) => {
    const f = fixture()
    const order = { id: 31, user_id: 7, out_trade_no: 'sub2_trade-31', status }
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/orders/verify') ? json(order)
      : url.pathname.endsWith('/payment/orders/my') ? json({ items: [order] }) : undefined
    await f.client.login(loginInput)
    await expect(f.client.getTopupOrderStatus!('sub2_trade-31')).resolves.toBe(expected)
    expect((await f.client.listTopupOrders()).orders[0].status).toBe(expected)
    const verification = f.calls.find(({ url }) => url.pathname.endsWith('/payment/orders/verify'))!
    expect(verification.init.method).toBe('POST')
    expect(verification.body).toEqual({ out_trade_no: 'sub2_trade-31' })
    expect(f.calls.some(({ url }) => url.pathname === '/api/v1/payment/orders')).toBe(false)
  })
  it.each([
    ['PAID', 'processing'], ['RECHARGING', 'processing'], ['FAILED', 'review'],
    ['PENDING', 'pending'], ['CANCELLED', 'failed'], ['COMPLETED', 'success'], ['EXPIRED', 'expired'], ['REFUNDED', 'unknown'],
  ])('reports %s as %s so a paid order is never mistaken for an unpaid one', async (status, expected) => {
    const f = fixture()
    const order = { id: 31, user_id: 7, out_trade_no: 'sub2_trade-31', status }
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/orders/verify') ? json(order)
      : url.pathname.endsWith('/payment/orders/my') ? json({ items: [order] }) : undefined
    await f.client.login(loginInput)
    await expect(f.client.getTopupOrderProgress!('sub2_trade-31')).resolves.toBe(expected)
    const listed = (await f.client.listTopupOrders()).orders[0]
    expect(listed.settlement).toBe(expected === 'processing' || expected === 'review' ? expected : undefined)
  })
  it.each([
    ['REFUND_REQUESTED', 'refunding'], ['REFUNDING', 'refunding'], ['REFUND_PENDING', 'refunding'],
    ['PARTIALLY_REFUNDED', 'partially-refunded'], ['REFUNDED', 'refunded'],
    ['REFUND_FAILED', undefined], ['COMPLETED', undefined], ['NEW_STATUS', undefined],
  ])('lists a %s order with refund %s and its kind', async (status, refund) => {
    const f = fixture()
    const order = { id: 31, user_id: 7, out_trade_no: 'sub2_trade-31', status }
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/orders/my')
      ? json({ items: [{ ...order, order_type: 'subscription' }, { ...order, order_type: 'balance' }, { ...order, order_type: 'later' }] }) : undefined
    await f.client.login(loginInput)
    const { orders } = await f.client.listTopupOrders()
    expect(orders.map(({ kind }) => kind)).toEqual(['subscription', 'balance', undefined])
    expect(orders[0].refund).toBe(refund)
  })
  it('keeps the amount this order really charges on a payment page', async () => {
    const f = fixture()
    f.state.override = ({ url, init }) => url.pathname.endsWith('/payment/orders') && init.method === 'POST'
      ? json({ out_trade_no: 'sub2_fee', pay_url: 'https://pay.example.test/fee', pay_amount: 71.5, currency: 'CNY' })
      : undefined
    await f.client.login(loginInput)
    await expect(f.client.createTopupPayment({ amount: 70, paymentMethod: 'alipay' }))
      .resolves.toMatchObject({ kind: 'url', payable: { amount: 71.5, currency: 'CNY' } })
  })
  it('retries an authenticated order lookup once after refreshing a 401 response', async () => {
    const f = fixture()
    f.state.override = ({ url, token }) => url.pathname.endsWith('/payment/orders/verify')
      ? token === 'access-7' ? unauthorized() : json({ id: 31, user_id: 7, out_trade_no: 'sub2_trade-31', status: 'COMPLETED' }) : undefined
    await f.client.login(loginInput)
    f.state.expired = true
    await expect(f.client.getTopupOrderStatus!('sub2_trade-31')).resolves.toBe('success')
    expect(f.calls.filter(({ url }) => url.pathname.endsWith('/payment/orders/verify')).map(({ token }) => token))
      .toEqual(['access-7', 'rotated-7'])
    expect(f.client.getSessionState().authenticated).toBe(true)
  })
  it('keeps the session and permits another poll after a transient reconciliation failure', async () => {
    const f = fixture()
    let unavailable = true
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/orders/verify')
      ? unavailable ? new Response('', { status: 503 }) : json({ id: 31, user_id: 7, out_trade_no: 'sub2_trade-31', status: 'COMPLETED' }) : undefined
    await f.client.login(loginInput)
    await expect(f.client.getTopupOrderStatus!('sub2_trade-31')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    expect(f.client.getSessionState().authenticated).toBe(true)
    unavailable = false
    await expect(f.client.getTopupOrderStatus!('sub2_trade-31')).resolves.toBe('success')
  })
  it('does not accept a completed order belonging to another account', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/orders/verify')
      ? json({ id: 31, user_id: 8, out_trade_no: 'sub2_trade-31', status: 'COMPLETED' }) : undefined
    await f.client.login(loginInput)
    await expect(f.client.getTopupOrderStatus!('sub2_trade-31')).rejects.toMatchObject({ code: 'PROTOCOL' })
    expect(f.getSavedAccount()).toBeNull()
  })
  it('rejects a mismatched order response without signing the account out', async () => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/orders/verify')
      ? json({ id: 32, user_id: 7, out_trade_no: 'sub2_trade-32', status: 'COMPLETED' }) : undefined
    await f.client.login(loginInput)
    await expect(f.client.getTopupOrderStatus!('sub2_trade-31')).rejects.toMatchObject({ code: 'PROTOCOL' })
    expect(f.client.getSessionState().authenticated).toBe(true)
  })
  it.each(['COMPLETED', '401'])('discards a late %s verification response after changing accounts', async (result) => {
    const f = fixture()
    let release!: (response: Response) => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { started = resolve })
    f.state.override = ({ url }) => url.pathname.endsWith('/payment/orders/verify')
      ? new Promise<Response>((resolve) => { release = resolve; started() }) : undefined
    await f.client.login(loginInput)
    const pending = expect(f.client.getTopupOrderStatus!('sub2_trade-31')).rejects.toMatchObject({ code: 'STALE' })
    await gate
    f.state.loginId = 8
    await f.client.login(loginInput)
    release(result === '401' ? unauthorized() : json({ id: 31, user_id: 7, out_trade_no: 'sub2_trade-31', status: result }))
    await pending
    expect(f.getSavedAccount()?.userId).toBe('8')
    expect(f.calls.some(({ url }) => url.pathname.endsWith('/auth/refresh'))).toBe(false)
  })
  it('keeps a new recharge write in its captured account and drops the checkout after account change', async () => {
    const f = fixture()
    let release!: (response: Response) => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { started = resolve })
    f.state.override = ({ url }) => url.pathname === '/api/v1/payment/orders'
      ? new Promise<Response>((resolve) => { release = resolve; started() }) : undefined
    await f.client.login(loginInput)
    const pending = expect(f.client.createTopupPayment({ amount: 10, paymentMethod: 'alipay' })).rejects.toMatchObject({ code: 'STALE' })
    await gate
    f.state.loginId = 8
    await f.client.login(loginInput)
    release(json({ out_trade_no: 'sub2_trade-31', pay_url: 'https://pay.example.test/order' }))
    await pending
    expect(f.getSavedAccount()?.userId).toBe('8')
    expect(f.calls.filter(({ url }) => url.pathname === '/api/v1/payment/orders').map(({ token, body }) => ({ token, body })))
      .toEqual([{ token: 'access-7', body: { amount: 10, payment_type: 'alipay', order_type: 'balance', is_mobile: false } }])
  })
  it('implements public settings and exposes the supported account-center blocks', async () => {
    const f = fixture()
    expect(await f.client.getStatus()).toMatchObject({ systemName: '星芒 API', quotaPerUnit: 1, quotaDisplayType: 'USD',
      registerEnabled: false, passwordRegisterEnabled: false })
    expect(f.client.capabilities).toMatchObject({ supportsRegistration: false, supportsBilling: true,
      supportsUsage: true, supportsSubscriptions: true, supportsSessionManagement: false,
      supportsKeyManagement: true, supportsAccountSession: true, supportsAutoKeyProvision: true })
    await expect(f.client.register({ username: 'user', password: 'test-password', email: 'same@example.test' })).rejects.toThrow('暂不支持')
    await expect(f.client.listLoginSessions()).rejects.toThrow('暂不支持')
    await expect(f.client.restoreSession({ userId: 7, username: 'x', cookies: ['private'] } as never)).rejects.toThrow('暂不支持')
    expect(f.calls).toHaveLength(1)
  })

  it('logs in only to api.solov.cc and keeps bearer credentials out of renderer DTOs', async () => {
    const f = fixture()
    const result = await f.client.login(loginInput)
    expect(result.account).toMatchObject({ userId: 7, username: 'user-7', quota: 100.25 })
    expect(f.client.getActiveSiteId?.()).toBe('solov-api')
    expect(f.calls.map((call) => call.url.origin)).toEqual(['https://api.solov.cc', 'https://api.solov.cc'])
    expect(f.calls[0].body).toEqual({ email: loginInput.username, password: loginInput.password })
    expect(JSON.stringify([result, f.client.getSessionState()])).not.toMatch(/access-7|refresh-7|test-password/)
    expect(f.getSavedAccount()?.credential.kind).toBe('sub2api')
  })

  it('preserves the active account on failed login and increments revision to stop old work', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    const before = f.getSavedAccount()
    const revision = f.client.getSessionRevision!()
    f.state.override = ({ url }) => url.pathname.endsWith('/auth/login') ? unauthorized() : undefined
    await expect(f.client.login(loginInput)).rejects.toThrow('账号或密码错误')
    expect(f.getSavedAccount()).toBe(before)
    expect(f.client.getSessionState().account?.userId).toBe(7)
    expect(f.client.getSessionRevision!()).toBeGreaterThan(revision)
    expect(f.onSessionChange).toHaveBeenCalledTimes(1)
    f.state.override = undefined
    f.state.expired = true
    await expect(f.client.getProfile()).resolves.toMatchObject({ userId: 7 })
    expect(f.getSavedAccount()?.credential).toMatchObject({ refreshToken: 'rotated-refresh-7' })
  })

  it('rejects late login completion after logout without resurrecting credentials', async () => {
    const f = fixture()
    let release!: (response: Response) => void
    f.state.override = ({ url }) => url.pathname.endsWith('/auth/login')
      ? new Promise<Response>((resolve) => { release = resolve }) : undefined
    const pending = f.client.login(loginInput)
    f.client.logout()
    release(json(auth()))
    await expect(pending).rejects.toThrow('账号刚刚切换')
    expect(f.getSavedAccount()).toBeNull()
    expect(f.calls).toHaveLength(1)
  })

  it('returns native dollar balance and reads/updates the actual profile route', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    expect(await f.client.getBalance()).toEqual({ quota: 100.25, usedQuota: 0, quotaPerUnit: 1,
      quotaDisplayType: 'USD', usdExchangeRate: 1, displayAmount: 100.25 })
    expect(await f.client.getProfile()).toMatchObject({ email: 'same@example.test', displayName: 'user-7', quota: 100.25 })
    expect(await f.client.updateDisplayName({ displayName: 'renamed' })).toEqual({ updated: true })
    expect(f.calls.at(-1)).toMatchObject({ init: { method: 'PUT' }, body: { username: 'renamed' } })
    expect(f.calls.at(-1)?.url.pathname).toBe('/api/v1/user')
    expect(f.getSavedAccount()?.username).toBe('renamed')
  })

  it('restores only the matching realm and validates profile before activation', async () => {
    const f = fixture()
    expect(await f.restore(saved())).toBe(true)
    expect(f.client.getSessionState().authenticated).toBe(true)
    const foreign = parseRealmSavedAccount({ version: 2, realmId: 'xm-account', origin: 'https://xm.solov.cc',
      userId: '7', username: 'xm-user', credential: { kind: 'new-api', cookies: ['xm=secret'] } })
    await expect(f.restore(foreign)).rejects.toThrow('参数无效')
    expect(f.calls.map((call) => call.url.pathname)).toEqual(['/api/v1/auth/me', '/api/v1/user/profile'])
  })

  it('serializes refresh and persists the rotated token when concurrent GET retries fail', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    const revision = f.client.getSessionRevision!()
    f.state.expired = true
    f.state.override = ({ url, token }) => url.pathname.endsWith('/user/profile') && token.startsWith('rotated-')
      ? new Response('', { status: 503 }) : undefined
    const results = await Promise.allSettled([f.client.getProfile(), f.client.getProfile()])
    expect(results.every((result) => result.status === 'rejected')).toBe(true)
    expect(f.calls.filter((call) => call.url.pathname.endsWith('/auth/refresh'))).toHaveLength(1)
    expect(f.getSavedAccount()?.credential).toMatchObject({ accessToken: 'rotated-7', refreshToken: 'rotated-refresh-7' })
    expect(f.onSessionChange).toHaveBeenLastCalledWith(expect.objectContaining({ credential: expect.objectContaining({ refreshToken: 'rotated-refresh-7' }) }))
    expect(f.client.getSessionRevision!()).toBe(revision)
  })

  it('persists rotation even when /me verification times out after refresh', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.expired = true
    f.state.override = ({ url, token }) => url.pathname.endsWith('/auth/me') && token.startsWith('rotated-')
      ? new Response('', { status: 503 }) : undefined
    await expect(f.client.getProfile()).rejects.toThrow(networkFailureMessages.serviceUnavailable)
    expect(f.getSavedAccount()?.credential).toMatchObject({ refreshToken: 'rotated-refresh-7' })
    expect(f.client.getSessionState().authenticated).toBe(true)
  })

  it('awaits encrypted credential persistence before retrying with a rotated token', async () => {
    let release!: () => void
    let publishStarted!: () => void
    const started = new Promise<void>((resolve) => { publishStarted = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const f = fixture({ onCredentialRotation: async () => { publishStarted(); await gate } })
    await f.client.login(loginInput)
    f.state.expired = true
    const pending = f.client.getProfile()
    await started
    expect(f.calls.some((call) => call.token.startsWith('rotated-'))).toBe(false)
    release()
    await expect(pending).resolves.toMatchObject({ userId: 7 })
  })

  it('saves a restored candidate rotation without changing the current identity if verification fails', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.expired = true
    f.state.override = ({ url, token }) => url.pathname.endsWith('/auth/me') && token === 'rotated-8'
      ? new Response('', { status: 503 }) : undefined
    await expect(f.restore(saved(8))).rejects.toThrow(networkFailureMessages.serviceUnavailable)
    expect(f.client.getSessionState().account?.userId).toBe(7)
    expect(f.onCredentialRotation).toHaveBeenCalledWith(expect.objectContaining({ userId: '8',
      credential: expect.objectContaining({ refreshToken: 'rotated-refresh-8' }) }))
    expect(f.onSessionChange).toHaveBeenCalledTimes(1)
  })

  it('clears expired sessions only after refresh is definitively rejected', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.expired = true
    f.state.override = ({ url }) => url.pathname.endsWith('/auth/refresh') ? unauthorized() : undefined
    await expect(f.client.getProfile()).rejects.toThrow('登录已失效')
    expect(f.getSavedAccount()).toBeNull()
    expect(f.onSessionChange).toHaveBeenLastCalledWith(null)
  })

  it('rejects a different refresh user and clears the potentially foreign credential', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.expired = true
    f.state.override = ({ url, token }) => url.pathname.endsWith('/auth/me') && token.startsWith('rotated-') ? json(user(8)) : undefined
    await expect(f.client.getProfile()).rejects.toThrow('响应格式不兼容')
    expect(f.getSavedAccount()).toBeNull()
  })

  it.each(['/auth/me', '/user/profile', '/keys'])('still revokes sessions if %s returns another account identity', async (route) => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.override = ({ url }) => url.pathname === `/api/v1${route}`
      ? json(route === '/keys' ? { items: [keyRecord(1, { user_id: 8 })], total: 1 } : user(8)) : undefined
    const operation = route === '/auth/me' ? f.client.getBalance() : route === '/keys' ? f.client.listKeys() : f.client.getProfile()
    await expect(operation).rejects.toMatchObject({ code: 'PROTOCOL' })
    expect(f.getSavedAccount()).toBeNull()
  })

  it('revokes the session if rotated credential data is malformed', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.expired = true
    f.state.override = ({ url }) => url.pathname.endsWith('/auth/refresh') ? json({ ...auth(), access_token: '' }) : undefined
    await expect(f.client.getBalance()).rejects.toMatchObject({ code: 'PROTOCOL' })
    expect(f.getSavedAccount()).toBeNull()
  })

  it.each([7, 8])('does not persist an old refresh after a new login for user %s', async (newUserId) => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.expired = true
    let release!: (response: Response) => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { started = resolve })
    f.state.override = ({ url }) => url.pathname.endsWith('/auth/refresh') ? new Promise<Response>((resolve) => {
      release = resolve; started()
    }) : undefined
    const pending = f.client.getProfile()
    const rejected = expect(pending).rejects.toThrow('账号刚刚切换')
    await gate
    f.state.expired = false
    f.state.loginId = newUserId
    await f.client.login(loginInput)
    release(json(auth(7, true)))
    await rejected
    expect(f.getSavedAccount()?.userId).toBe(String(newUserId))
    expect(f.onSessionChange).toHaveBeenLastCalledWith(expect.objectContaining({ userId: String(newUserId) }))
    expect(f.onCredentialRotation).not.toHaveBeenCalled()
  })

  it('does not persist a late restored-candidate rotation after disposal and same-user login', async () => {
    const f = fixture()
    f.state.expired = true
    let release!: (response: Response) => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => { started = resolve })
    f.state.override = ({ url }) => url.pathname.endsWith('/auth/refresh') ? new Promise<Response>((resolve) => {
      release = resolve; started()
    }) : undefined
    const pending = expect(f.restore(saved())).rejects.toThrow('账号刚刚切换')
    await gate
    f.client.logout()
    f.state.expired = false
    await f.client.login(loginInput)
    release(json(auth(7, true)))
    await pending
    expect(f.onCredentialRotation).not.toHaveBeenCalled()
    expect(f.getSavedAccount()?.credential).toMatchObject({ accessToken: 'access-7', refreshToken: 'refresh-7' })
  })

  it('passes each group\'s upstream platform through so a renamed Claude group is still recognised', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.available = [
      { id: 21, name: 'MAX 专线', platform: 'anthropic', status: 'active', rate_multiplier: 1 },
      { id: 22, name: 'Codex_pro', platform: 'openai', status: 'active', rate_multiplier: 1 },
    ]
    expect(await f.client.listUsableGroups()).toEqual([
      { name: 'MAX 专线', description: 'anthropic', ratio: 1, platform: 'anthropic' },
      { name: 'Codex_pro', description: 'openai', ratio: 1, platform: 'openai' },
    ])
    const resolved = await loadManagedCliGroups({ listUsableGroups: () => f.client.listUsableGroups(), getActiveSiteId: () => 'solov-api' })
    expect(resolved?.claude).toEqual({ group: 'MAX 专线', source: 'detected' })
    await f.client.provisionCliKey({ name: sub2ApiManagedCliKeyProfiles.claude.keyName, group: resolved!.claude.group })
    expect(f.calls.find((call) => call.init.method === 'POST' && call.url.pathname.endsWith('/keys'))?.body).toMatchObject({ group_id: 21 })
  })

  it.each(['with', 'without'])('provisions only active CLI keys on login %s a Gemini group', async (availability) => {
    const f = fixture()
    f.state.override = ({ url }) => url.pathname.endsWith('/subscriptions') ? json([]) : undefined
    f.state.available = [
      { id: 21, name: 'Codex_pro', platform: 'openai', status: 'active', rate_multiplier: 1 },
      { id: 42, name: 'Claude-MAX(不限客户端)', platform: 'anthropic', status: 'active', rate_multiplier: 1 },
      { id: 67, name: 'grok-heavy', platform: 'grok', status: 'active', rate_multiplier: 1 },
    ]
    if (availability === 'with') {
      f.state.available.push({ id: 53, name: 'Gemini', platform: 'gemini', status: 'active', rate_multiplier: 1 })
    }
    await f.client.login(loginInput)
    const summary = await syncManagedCliKeySummary(f.client)
    expect(summary.failed).toEqual([])
    expect(summary.ready).toEqual([
      { provider: 'claude', group: 'Claude-MAX(不限客户端)', name: 'xingmang-desktop-claude' },
      { provider: 'codex', group: 'Codex_pro', name: 'xingmang-desktop-codex' },
      { provider: 'grok', group: 'grok-heavy', name: 'xingmang-desktop-grok' },
    ])
    expect(f.calls.filter(({ init, url }) => init.method === 'POST' && url.pathname === '/api/v1/keys').map(({ body }) => body)).toEqual([
      { name: 'xingmang-desktop-claude', group_id: 42, quota: 0 },
      { name: 'xingmang-desktop-codex', group_id: 21, quota: 0 },
      { name: 'xingmang-desktop-grok', group_id: 67, quota: 0 },
    ])
    expect(f.calls.filter(({ init, url }) => init.method === 'GET' && url.pathname.startsWith('/api/v1/keys/')).map(({ url }) => url.pathname))
      .toEqual(['/api/v1/keys/1', '/api/v1/keys/2', '/api/v1/keys/3'])
  })

  it('traverses every key page and reuses only an exact active group/name match', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = Array.from({ length: 100 }, (_, index) => keyRecord(index + 1))
    f.state.keys.push(keyRecord(101, { name: sub2ApiManagedCliKeyProfiles.codex.keyName }))
    f.state.keys.unshift(keyRecord(200, { name: sub2ApiManagedCliKeyProfiles.codex.keyName, group_id: groups[0].id }))
    const result = await f.client.provisionCliKey({ ...sub2ApiManagedCliKeyProfiles.codex, name: sub2ApiManagedCliKeyProfiles.codex.keyName })
    expect(result).toMatchObject({ id: 101, key: 'sk-secret-101' })
    expect(f.calls.filter((call) => call.url.pathname === '/api/v1/keys' && call.init.method === 'GET')).toHaveLength(2)
    expect(f.calls.some((call) => call.init.method === 'POST' && call.url.pathname.endsWith('/keys'))).toBe(false)
  })

  it('stops instead of creating an unlimited key when the same-named key used up its cap', async () => {
    const profile = sub2ApiManagedCliKeyProfiles.codex
    for (const capped of [{ status: 'quota_exhausted', quota: 5, quota_used: 5 }, { status: 'active', quota: 5, quota_used: 5 }]) {
      const f = fixture()
      await f.client.login(loginInput)
      f.state.keys = [keyRecord(31, { name: profile.keyName, ...capped })]
      await expect(f.client.provisionCliKey({ name: profile.keyName, group: profile.group })).rejects.toThrow('该工具的额度已用完')
      expect(f.calls.some((call) => call.init.method === 'POST' && call.url.pathname.endsWith('/keys'))).toBe(false)
      expect(f.state.keys).toHaveLength(1)
    }
  })

  it('does not fall back to an older unlimited same-named key when the newer cap is used up', async () => {
    const profile = sub2ApiManagedCliKeyProfiles.codex
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = [keyRecord(31, { name: profile.keyName }), keyRecord(32, { name: profile.keyName, status: 'quota_exhausted', quota: 5, quota_used: 5 })]
    await expect(f.client.provisionCliKey({ name: profile.keyName, group: profile.group })).rejects.toThrow('该工具的额度已用完')
    expect(f.calls.some((call) => call.url.pathname.endsWith('/keys/31') || (call.init.method === 'POST' && call.url.pathname.endsWith('/keys')))).toBe(false)
  })

  it('still reuses a same-named key created after the used-up cap', async () => {
    const profile = sub2ApiManagedCliKeyProfiles.codex
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = [keyRecord(31, { name: profile.keyName, status: 'quota_exhausted', quota: 5, quota_used: 5 }), keyRecord(32, { name: profile.keyName })]
    await expect(f.client.provisionCliKey({ name: profile.keyName, group: profile.group })).resolves.toMatchObject({ id: 32 })
  })

  // 0.2.24 Fable 复查第 2 条（yoyo 11-11「历史账号也停」）：网页上停用了、到期了的那把，跟星芒账号
  // （new-api-client.ts 的 hasStoppedCliKey）一样停下来，不签一把不限额、永不过期的新 Key 顶上。
  it('stops instead of issuing a new key when the same-named key was disabled or expired on the web', async () => {
    const profile = sub2ApiManagedCliKeyProfiles.codex
    expect(sub2ApiManagedKeyStoppedMessage).toBe('该工具的密钥已停用或到期，软件不会自动更换新密钥。请在历史账号官网的「API 密钥」中点击「启用」（如已到期，请点击「编辑」延后过期时间），或在「个人中心 › 密钥管理」中将其撤销后重试。')
    // Upstream leaves an expired key 'active'; the date alone stops it, from the very second usable() drops it.
    for (const stopped of [{ status: 'inactive' }, { status: 'expired' }, { expires_at: '2026-09-08T00:00:00Z' }, { expires_at: new Date(now).toISOString() }]) {
      const f = fixture()
      await f.client.login(loginInput)
      f.state.keys = [keyRecord(31, { name: profile.keyName, ...stopped })]
      await expect(f.client.provisionCliKey({ name: profile.keyName, group: profile.group })).rejects.toThrow(sub2ApiManagedKeyStoppedMessage)
      expect(f.calls.some((call) => call.init.method === 'POST' && call.url.pathname.endsWith('/keys'))).toBe(false)
      expect(f.state.keys).toHaveLength(1)
    }
  })

  it('does not fall back to an older usable same-named key when the newer one was disabled', async () => {
    const profile = sub2ApiManagedCliKeyProfiles.codex
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = [keyRecord(31, { name: profile.keyName }), keyRecord(32, { name: profile.keyName, status: 'inactive' })]
    await expect(f.client.provisionCliKey({ name: profile.keyName, group: profile.group })).rejects.toThrow(sub2ApiManagedKeyStoppedMessage)
    expect(f.calls.some((call) => call.url.pathname.endsWith('/keys/31') || (call.init.method === 'POST' && call.url.pathname.endsWith('/keys')))).toBe(false)
  })

  it('keeps using a same-named key that is newer than the stopped one or was re-enabled', async () => {
    const profile = sub2ApiManagedCliKeyProfiles.codex
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = [keyRecord(31, { name: profile.keyName, status: 'inactive' }), keyRecord(32, { name: profile.keyName, expires_at: '2026-09-08T00:00:00Z' }),
      keyRecord(33, { name: profile.keyName, expires_at: '2026-10-01T00:00:00Z' })]
    await expect(f.client.provisionCliKey({ name: profile.keyName, group: profile.group })).resolves.toMatchObject({ id: 33, key: 'sk-secret-33' })
    f.state.keys = [keyRecord(31, { name: profile.keyName })]
    await expect(f.client.provisionCliKey({ name: profile.keyName, group: profile.group })).resolves.toMatchObject({ id: 31 })
    expect(f.calls.some((call) => call.init.method === 'POST' && call.url.pathname.endsWith('/keys'))).toBe(false)
  })

  it('still issues a key when the stopped one sits under another name or group, and for fresh or chat keys', async () => {
    const profile = sub2ApiManagedCliKeyProfiles.codex
    const otherGroup = groups.find((group) => group.id !== codexGroup.id)!
    const f = fixture()
    await f.client.login(loginInput)
    // Deleted on the web = gone from the listing; a group rename leaves the old key in the old group.
    f.state.keys = [keyRecord(31, { name: profile.keyName, group_id: otherGroup.id, status: 'inactive' }), keyRecord(32, { status: 'inactive' })]
    await expect(f.client.provisionCliKey({ name: profile.keyName, group: profile.group })).resolves.toMatchObject({ id: 33 })

    f.state.keys = [keyRecord(31, { name: profile.keyName, status: 'inactive' })]
    // fresh: the customer revoked a key in use and its limits carry over to the replacement.
    await expect(f.client.provisionCliKey({ name: profile.keyName, group: profile.group, fresh: true, unlimitedQuota: false, remainQuota: 3, expiredTime: -1 }))
      .resolves.toMatchObject({ id: 32 })
    f.state.keys = [keyRecord(31, { name: 'xingmang-chat', status: 'inactive' })]
    await expect(f.client.provisionCliKey({ name: 'xingmang-chat', group: profile.group, purpose: 'chat' })).resolves.toMatchObject({ id: 32 })
  })

  it('creates a capped replacement instead of reusing an unlimited same-named key when asked for a fresh key', async () => {
    const profile = sub2ApiManagedCliKeyProfiles.codex
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = [keyRecord(31, { name: profile.keyName, status: 'quota_exhausted', quota: 5, quota_used: 5 }), keyRecord(32, { name: profile.keyName })]
    const result = await f.client.provisionCliKey({ name: profile.keyName, group: profile.group, fresh: true, unlimitedQuota: false, remainQuota: 3, expiredTime: -1 })
    expect(result.id).toBe(33)
    expect(f.state.keys.find((key) => key.id === 33)).toMatchObject({ name: profile.keyName, quota: 3 })
  })

  it('creates the four requested groups once even with concurrent provisioning', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    const profile = sub2ApiManagedCliKeyProfiles.codex
    const [first, second] = await Promise.all([f.client.provisionCliKey({ name: profile.keyName, group: profile.group }),
      f.client.provisionCliKey({ name: profile.keyName, group: profile.group })])
    expect(first.id).toBe(second.id)
    for (const entry of Object.values(sub2ApiManagedCliKeyProfiles)) {
      await f.client.provisionCliKey({ name: entry.keyName, group: entry.group })
    }
    expect(f.state.keys).toHaveLength(4)
    expect(new Set(f.state.keys.map((key) => key.group_id))).toEqual(new Set(groups.map((group) => group.id)))
    expect(f.state.keys.every((key) => key.quota === 0)).toBe(true)
  })

  it('rejects unavailable or duplicate group names before creating anything', async () => {
    for (const duplicate of [false, true]) {
      const f = fixture()
      await f.client.login(loginInput)
      f.state.available = duplicate ? [codexGroup, { ...codexGroup, id: 50 }] : [{ ...codexGroup, status: 'inactive' }]
      await expect(f.client.provisionCliKey()).rejects.toThrow('分组不存在、不可用或名称重复')
      expect(f.state.keys).toHaveLength(0)
    }
  })

  it('returns masked key metadata and supports USD limits, exact expiry, update and deletion', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    const expires = now / 1000 + 3600
    await f.client.createKey({ name: 'my-key', group: 'Codex_pro', remainQuota: 5.25, unlimitedQuota: false, expiredTime: expires })
    const createRequest = f.calls.find((call) => call.url.pathname.endsWith('/keys') && call.init.method === 'POST')!
    expect(createRequest.body).toEqual({ name: 'my-key', group_id: codexGroup.id, quota: 5.25, expires_in_days: 1 })
    f.state.keys[0].quota_used = 2
    const page = await f.client.listKeys()
    expect(page.keys[0]).toMatchObject({ remainQuota: 3.25, unlimitedQuota: false, usedQuota: 2,
      expiredAt: new Date(expires * 1000).toISOString(), group: 'Codex_pro' })
    expect(JSON.stringify(page)).not.toContain('sk-secret')
    expect(page.keys[0].maskedKey).toBe('••••••••')
    expect(JSON.stringify(page)).not.toContain('keyFingerprint')
    expect(await f.client.revealKey(1)).toBe('sk-secret-1')
    await f.client.updateKey({ id: 1, name: 'renamed', group: 'Codex_pro', remainQuota: 4, unlimitedQuota: false, expiredTime: -1 })
    expect(f.calls.at(-1)?.body).toEqual({ name: 'renamed', group_id: codexGroup.id, quota: 6, expires_at: '' })
    await f.client.revokeKey(1)
    expect(f.state.keys).toHaveLength(0)
  })

  it('reports a key the backend sent no quota for as unlimited to every consumer of that key', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    const profile = sub2ApiManagedCliKeyProfiles.codex
    // 后端可以整个省掉 quota 字段。这个缺省只有一种读法：这个后端用 0 表示
    // 不限额，所以缺省就是不限额。曾经密钥页把它读成「限额 0，已用尽」，
    // 自动签发那边却把它读成「不限额、可复用」，同一把 Key 两个说法。
    const { quota: _quota, quota_used: _quotaUsed, ...withoutQuota } = keyRecord(1, { name: profile.keyName })
    f.state.keys = [withoutQuota]
    const listed = (await f.client.listKeys()).keys[0]
    expect(listed).toMatchObject({ unlimitedQuota: true, remainQuota: 0, usedQuota: 0 })
    expect(await f.client.provisionCliKey({ name: profile.keyName, group: profile.group })).toMatchObject({ id: 1 })
    expect(f.calls.filter((call) => call.init.method === 'POST' && call.url.pathname === '/api/v1/keys')).toHaveLength(0)
    expect(f.state.keys).toHaveLength(1)
  })

  it('shows the observed prefix and last four characters while stripping fingerprints from list DTOs', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = [keyRecord(1, { key: 'sk-full-private-key-xy89' }), keyRecord(2, { key: 'custom-key-secret-ABCD' }),
      keyRecord(3, { key: 'sk-masked********zz99' })]
    const page = await f.client.listKeys()
    expect(page.keys.map((key) => key.maskedKey)).toEqual(['sk-••••••••xy89', '••••••••ABCD', 'sk-••••••••zz99'])
    expect(JSON.stringify(page)).not.toMatch(/full-private|custom-key-secret|keyFingerprint|sk-masked/)
    expect(page.keys.every((key) => !Object.hasOwn(key, 'key'))).toBe(true)
  })

  it('identifies a configured secret across pages using an exact fingerprint without sending the secret', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = Array.from({ length: 100 }, (_, index) => keyRecord(index + 1))
    const configured = 'sk-private-configured-value-1234'
    f.state.keys.push(keyRecord(101, { name: 'configured-key', key: configured }))
    const result = await f.client.identifyKey!(configured)
    expect(result).toEqual({ id: 101, name: 'configured-key', group: 'Codex_pro' })
    const reads = f.calls.filter((call) => call.url.pathname === '/api/v1/keys')
    expect(reads).toHaveLength(2)
    expect(reads.every((call) => call.init.method === 'GET' && call.token === 'access-7')).toBe(true)
    expect(JSON.stringify(f.calls)).not.toContain(configured)
    expect(Object.keys(result!)).toEqual(['id', 'name', 'group'])
  })

  it('does not identify a key from a shared suffix, an upstream mask, duplicate secret or unavailable group', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    const configured = 'sk-private-configured-value-1234'
    f.state.keys = [keyRecord(1, { key: 'sk-different-private-key-1234' }), keyRecord(2, { key: 'sk-********1234' })]
    expect(await f.client.identifyKey!(configured)).toBeNull()
    expect(await f.client.identifyKey!('sk-********1234')).toBeNull()
    f.state.keys = [keyRecord(1, { key: configured }), keyRecord(2, { key: configured })]
    expect(await f.client.identifyKey!(configured)).toBeNull()
    f.state.keys = [keyRecord(1, { key: configured, group_id: 999 })]
    expect(await f.client.identifyKey!(configured)).toBeNull()
  })

  it('never repeats a possibly committed key write after a network failure', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.override = ({ url, init }) => url.pathname.endsWith('/keys') && init.method === 'POST'
      ? new Response('', { status: 503 }) : undefined
    await expect(f.client.provisionCliKey()).rejects.toBeInstanceOf(RealmAccountError)
    expect(f.calls.filter((call) => call.url.pathname.endsWith('/keys') && call.init.method === 'POST')).toHaveLength(1)
    expect(f.client.getSessionState().authenticated).toBe(true)
  })

  it('keeps quarter-dollar limits for create/update and rejects a zero limited quota', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    const input = { name: 'small-limit', group: 'Codex_pro', remainQuota: 0.25, unlimitedQuota: false, expiredTime: -1 }
    await f.client.createKey(input)
    expect(f.state.keys[0].quota).toBe(0.25)
    f.state.keys[0].quota_used = 0.125
    await f.client.updateKey({ ...input, id: 1 })
    expect(f.state.keys[0].quota).toBe(0.375)
    const writes = f.calls.filter((call) => ['POST', 'PUT'].includes(call.init.method ?? '')).length
    await expect(f.client.createKey({ ...input, remainQuota: 0 })).rejects.toThrow('限额必须大于 0')
    await expect(f.client.updateKey({ ...input, id: 1, remainQuota: 0 })).rejects.toThrow('限额必须大于 0')
    expect(f.calls.filter((call) => ['POST', 'PUT'].includes(call.init.method ?? ''))).toHaveLength(writes)
  })

  it('caps and uncaps one tool without losing what that key already spent', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = [keyRecord(1, { name: sub2ApiManagedCliKeyProfiles.codex.keyName, quota: 0, quota_used: 3.5 })]
    const limits = async () => resolveManagedCliKeyLimits((await f.client.listKeys()).keys, 1, 'solov-api')
    const codex = (await limits()).find((limit) => limit.provider === 'codex')!
    expect(codex).toMatchObject({ unlimited: true, used: 3.5 })
    // 这个后端的 quota 是总额,上限只说「还能再用多少」,所以写回去的是
    // 上限加已用;不然一封顶就把已经花掉的也算进额度里了。
    await f.client.updateKey(buildManagedCliKeyLimitUpdate(codex, 10, 1, 'solov-api'))
    expect(f.state.keys[0].quota).toBe(13.5)
    const capped = (await limits()).find((limit) => limit.provider === 'codex')!
    expect(capped).toMatchObject({ unlimited: false, remaining: 10, used: 3.5 })
    await f.client.updateKey(buildManagedCliKeyLimitUpdate(capped, null, 1, 'solov-api'))
    expect(f.state.keys[0].quota).toBe(0)
    expect((await limits()).find((limit) => limit.provider === 'codex')).toMatchObject({ unlimited: true, remaining: null })
  })

  it('leaves the tool limit untouched when the backend refuses the write', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = [keyRecord(1, { name: sub2ApiManagedCliKeyProfiles.codex.keyName, quota: 0, quota_used: 1 })]
    const codex = resolveManagedCliKeyLimits((await f.client.listKeys()).keys, 1, 'solov-api').find((limit) => limit.provider === 'codex')!
    f.state.override = ({ url, init }) => url.pathname.endsWith('/keys/1') && init.method === 'PUT'
      ? new Response('', { status: 503 }) : undefined
    await expect(f.client.updateKey(buildManagedCliKeyLimitUpdate(codex, 10, 1, 'solov-api'))).rejects.toThrow(networkFailureMessages.serviceUnavailable)
    expect(f.state.keys[0].quota).toBe(0)
  })

  it('refreshes after an unauthorized write without replaying the mutation', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    f.state.keys = [keyRecord(1)]
    f.state.expired = true
    await expect(f.client.revokeKey(1)).rejects.toThrow('登录已失效')
    expect(f.calls.filter((call) => call.init.method === 'DELETE')).toHaveLength(1)
    expect(f.calls.filter((call) => call.url.pathname.endsWith('/auth/refresh'))).toHaveLength(1)
    expect(f.getSavedAccount()?.credential).toMatchObject({ refreshToken: 'rotated-refresh-7' })
    expect(f.state.keys).toHaveLength(1)
  })

  it('changes password through PUT /user/password and clears invalidated login tokens', async () => {
    const f = fixture()
    await f.client.login(loginInput)
    expect(await f.client.changePassword({ originalPassword: 'old-password', newPassword: 'new-password' })).toEqual({ changed: true })
    expect(f.calls.at(-1)?.url.pathname).toBe('/api/v1/user/password')
    expect(f.calls.at(-1)).toMatchObject({ init: { method: 'PUT' }, body: { old_password: 'old-password', new_password: 'new-password' } })
    expect(f.getSavedAccount()).toBeNull()
    expect(f.onSessionChange).toHaveBeenLastCalledWith(null)
  })
})
