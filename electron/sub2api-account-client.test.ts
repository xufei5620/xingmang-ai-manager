import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { describe, it } from 'vitest'
import { createSub2ApiAccountClient, createSub2ApiSessionExecutor, provisionSub2ApiManagedCliKeys, type Sub2ApiAccountClientOptions } from './sub2api-account-client'
import { parseRealmSavedAccount, RealmAccountError, type RealmSavedAccount } from './realm-account'
import { networkAuthenticationMessage, networkFailureMessages, proxyAuthRequiredMessage } from './network-failure'

const secret = 'private-access-token'
const user = { id: 7, username: 'api-user', email: 'user@example.test', balance: 12.5, status: 'active' }
const auth = { access_token: secret, refresh_token: 'private-refresh-token', expires_in: 3600, token_type: 'Bearer', user }
const key = { id: 4, user_id: 7, key: 'sk-private-value', name: 'CLI', group_id: 3, status: 'active' }
const signal = () => new AbortController().signal
const input = { identifier: 'user@example.test', password: 'private-password' }
function response(data: unknown): Response { return Response.json({ code: 0, message: 'ok', data }) }
function saved(): RealmSavedAccount {
  return parseRealmSavedAccount({ version: 2, realmId: 'api-account', origin: 'https://api.solov.cc', userId: '7', username: user.username,
    credential: { kind: 'sub2api', accessToken: secret, refreshToken: 'private-refresh-token', expiresAt: null } })
}
function fixture(queue: (Response | Error)[], extra: Partial<Sub2ApiAccountClientOptions> = {}) {
  const calls: { url: string; init: RequestInit }[] = []
  const client = createSub2ApiAccountClient({ now: () => 1000000, fetchImpl: async (url, init) => {
    calls.push({ url, init }); const next = queue.shift()
    if (!next) throw new Error('unexpected request')
    if (next instanceof Error) throw next
    return next
  }, ...extra })
  return { client, calls }
}
function hasCode(code: string) { return (error: unknown) => error instanceof RealmAccountError && error.code === code }

describe('sub2api user-account adapter', () => {
  it('authenticates only against the fixed api realm with no cookies or redirects', async () => {
    const example = fixture([response(auth)])
    const account = await example.client.authenticate(input, signal())
    assert.equal(account.realmId, 'api-account'); assert.equal(account.credential.kind, 'sub2api')
    assert.equal(example.calls[0].url, 'https://api.solov.cc/api/v1/auth/login')
    assert.equal(example.calls[0].init.credentials, 'omit'); assert.equal(example.calls[0].init.redirect, 'manual')
    assert.equal(new Headers(example.calls[0].init.headers).get('authorization'), null)
    assert.deepEqual(JSON.parse(String(example.calls[0].init.body)), { email: input.identifier, password: input.password })
  })
  it('does not coerce a username to an email or try another site', async () => {
    const example = fixture([])
    await assert.rejects(example.client.authenticate({ ...input, identifier: 'not-an-email' }, signal()), hasCode('INVALID'))
    assert.equal(example.calls.length, 0)
  })
  it('classifies only the login POST 401 as rejected credentials', async () => {
    const example = fixture([new Response('', { status: 401 }), new Response('', { status: 401 })])
    await assert.rejects(example.client.authenticate(input, signal()), hasCode('LOGIN_REJECTED'))
    await assert.rejects(example.client.getProfile(saved(), signal()), hasCode('UNAUTHORIZED'))
  })
  for (const reply of [Response.json({ code: 401, reason: 'INVALID_CREDENTIALS' }),
    Response.json({ code: 400, reason: 'TURNSTILE_VERIFICATION_FAILED' }, { status: 400 }),
    new Response('', { status: 503 })]) {
    it(`does not infer rejected credentials from a non-401 failure (${reply.status})`, async () => {
      await assert.rejects(fixture([reply]).client.authenticate(input, signal()), (error: unknown) =>
        error instanceof RealmAccountError && error.code !== 'LOGIN_REJECTED')
    })
  }
  it('rejects 2FA challenges without persisting or exposing their temporary token', async () => {
    const example = fixture([response({ requires_2fa: true, temp_token: 'very-private-temporary-token' })])
    await assert.rejects(example.client.authenticate(input, signal()), (error: unknown) => hasCode('TWO_FACTOR_REQUIRED')(error)
      && !String(error).includes('very-private'))
  })
  it('reads native balance without inventing a new-api quota conversion', async () => {
    const example = fixture([response(user)])
    assert.deepEqual(await example.client.getBalance(saved(), signal()), { amount: '12.5', unit: 'sub2api-balance' })
    assert.equal(new Headers(example.calls[0].init.headers).get('authorization'), `Bearer ${secret}`)
    assert.equal(new Headers(example.calls[0].init.headers).get('new-api-user'), null)
  })
  it('loads account-center endpoints with native pagination and filter names', async () => {
    const page = { items: [], total: 0, page: 2, page_size: 12, pages: 1 }
    const example = fixture([response(page), response({ total_actual_cost: 3 }), response({ enabled: true }),
      response({ methods: {} }), response(page), response([]), response([]), response({ aff_code: 'JOIN' }), response({ transferred_quota: 1, balance: 2 })])
    assert.deepEqual(await example.client.getUsage(saved(), { page: 2, pageSize: 12, groupId: 3, nativeCompactionV2: true }, signal()), page)
    await example.client.getDashboard(saved(), {}, signal())
    await example.client.getPaymentConfig(saved(), signal())
    await example.client.getPaymentCheckoutInfo(saved(), signal())
    await example.client.listPaymentOrders(saved(), { page: 2, pageSize: 12 }, signal())
    await example.client.listSubscriptionPlans(saved(), signal())
    await example.client.getSubscriptions(saved(), 'active', signal())
    await example.client.getAffiliate(saved(), signal())
    await example.client.transferAffiliate(saved(), signal())
    assert.deepEqual(example.calls.map(({ url }) => new URL(url).pathname), [
      '/api/v1/usage', '/api/v1/usage/dashboard/stats', '/api/v1/payment/config', '/api/v1/payment/checkout-info',
      '/api/v1/payment/orders/my', '/api/v1/payment/plans', '/api/v1/subscriptions/active', '/api/v1/user/aff', '/api/v1/user/aff/transfer',
    ])
    assert.equal(new URL(example.calls[0].url).search, '?page=2&page_size=12&group_id=3&native_compaction_v2=true')
    assert.equal(new URL(example.calls[4].url).search, '?page=2&page_size=12')
    for (const { init } of example.calls) assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${secret}`)
    assert.equal(example.calls.at(-1)?.init.method, 'POST')
  })
  it('does not substitute usage logs for unsupported task records', async () => {
    const example = fixture([])
    await assert.rejects(example.client.getTasks(saved(), {}, signal()), hasCode('UNSUPPORTED'))
    assert.equal(example.calls.length, 0)
  })
  it('verifies one owned order through the authenticated reconciliation endpoint and strips unrelated fields', async () => {
    const example = fixture([response({ id: 31, user_id: 7, out_trade_no: 'sub2_trade-31', status: 'COMPLETED',
      access_token: secret, provider_config: { api_key: 'provider-secret' }, user: { email: user.email } })])
    assert.deepEqual(await example.client.verifyPaymentOrder(saved(), 'sub2_trade-31', signal()), {
      id: '31', userId: '7', tradeNo: 'sub2_trade-31', status: 'COMPLETED',
    })
    assert.equal(example.calls[0].url, 'https://api.solov.cc/api/v1/payment/orders/verify')
    assert.equal(example.calls[0].init.method, 'POST')
    assert.equal(new Headers(example.calls[0].init.headers).get('authorization'), `Bearer ${secret}`)
    assert.deepEqual(JSON.parse(String(example.calls[0].init.body)), { out_trade_no: 'sub2_trade-31' })
    assert.equal(example.calls[0].init.credentials, 'omit')
    assert.equal(example.calls[0].init.redirect, 'manual')
  })
  it('rejects malformed order identifiers before sending reconciliation requests', async () => {
    const example = fixture([])
    for (const tradeNo of ['', ' leading-space', 'trailing-space ', 'a/b', '订单', 'a'.repeat(65), 31, null, {}]) {
      await assert.rejects(example.client.verifyPaymentOrder(saved(), tradeNo as string, signal()), hasCode('INVALID'))
    }
    assert.equal(example.calls.length, 0)
  })
  it('requires exact order and user identity in reconciliation responses', async () => {
    const valid = { id: 31, user_id: 7, out_trade_no: 'sub2_trade-31', status: 'COMPLETED' }
    for (const patch of [{ id: '31' }, { user_id: 8 }, { user_id: '7' }, { user_id: undefined },
      { out_trade_no: 'sub2_trade-32' }, { out_trade_no: ' sub2_trade-31' }, { status: true }, { status: '' }]) {
      const example = fixture([response({ ...valid, ...patch })])
      await assert.rejects(example.client.verifyPaymentOrder(saved(), 'sub2_trade-31', signal()), hasCode('PROTOCOL'))
    }
  })
  it('loads user announcements with bearer authentication and acknowledges without a body', async () => {
    const example = fixture([response([{ id: 42, title: '公告', content: '内容', read_at: null }]), response({ message: 'ok' })])
    assert.deepEqual(await example.client.listAnnouncements(saved(), signal()), [
      { id: '42', title: '公告', content: '内容', readAt: null, updatedAt: null, publishedAt: null },
    ])
    await example.client.markAnnouncementRead(saved(), '42', signal())
    assert.deepEqual(example.calls.map(({ url }) => url), [
      'https://api.solov.cc/api/v1/announcements', 'https://api.solov.cc/api/v1/announcements/42/read',
    ])
    for (const { init } of example.calls) {
      assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${secret}`)
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'manual')
      assert.equal(init.body, undefined)
    }
    assert.equal(example.calls[1].init.method, 'POST')
    assert.equal(new Headers(example.calls[1].init.headers).get('content-type'), null)
  })

  it('uses the larger rich-notice limit only for announcements', async () => {
    const content = '<img src="data:image/png;base64,' + 'A'.repeat(2_600_000) + '">'
    const example = fixture([response([{ id: 42, title: '公告', content }]), response({ ...user, unused: content })])
    assert.equal((await example.client.listAnnouncements(saved(), signal()))[0].content, content)
    await assert.rejects(example.client.getBalance(saved(), signal()), hasCode('PROTOCOL'))
  })

  it('rejects oversized notices with a readable limit error and respects injected limits', async () => {
    const example = fixture([response([{ id: 42, title: '公告', content: 'x'.repeat(2048) }])], { maxResponseBytes: 1024 })
    await assert.rejects(example.client.listAnnouncements(saved(), signal()), /公告读取响应超过 1 KB 安全上限/)
    const declared = new Response('', { headers: { 'content-type': 'application/json', 'content-length': String(4 * 1024 * 1024 + 1) } })
    await assert.rejects(fixture([declared]).client.listAnnouncements(saved(), signal()), /公告读取响应超过 4096 KB 安全上限/)
  })
  it('rejects unsafe announcement ids before issuing a write', async () => {
    const example = fixture([])
    for (const id of ['0', '-1', '1/../2', '01', '1.5', String(Number.MAX_SAFE_INTEGER + 1), '']) {
      await assert.rejects(example.client.markAnnouncementRead(saved(), id, signal()), hasCode('INVALID'))
    }
    assert.equal(example.calls.length, 0)
  })
  it('does not retry an unauthorized native announcement acknowledgement', async () => {
    const example = fixture([new Response('', { status: 401 })])
    await assert.rejects(example.client.markAnnouncementRead(saved(), '42', signal()), hasCode('UNAUTHORIZED'))
    assert.equal(example.calls.length, 1)
  })
  it('strips full key values and retains numeric group ids in list summaries', async () => {
    const example = fixture([response({ items: [key], total: 1 })])
    const page = await example.client.listKeys(saved(), 1, 20, signal())
    assert.deepEqual(page, { items: [{ id: '4', name: 'CLI', groupId: '3', status: 'active', quota: 0, maskedKey: 'sk-••••••••alue',
      keyFingerprint: createHash('sha256').update(key.key).digest('hex') }], total: 1 })
    assert.ok(!JSON.stringify(page).includes('sk-private'))
  })
  it('reads an omitted quota as this backend\'s unlimited encoding rather than leaving it unset', async () => {
    const example = fixture([response({ items: [{ ...key, quota: 7.5, quota_used: 2.5 }, { ...key, id: 5 }], total: 2 })])
    const items = (await example.client.listKeys(saved(), 1, 20, signal())).items
    assert.equal(items[0].quota, 7.5)
    assert.equal(items[0].quotaUsed, 2.5)
    assert.equal(items[1].quota, 0)
    assert.equal(Object.hasOwn(items[1], 'quotaUsed'), false)
  })
  for (const [wireKey, display, hasFingerprint] of [
    ['sk-long-secret-ABCD', 'sk-••••••••ABCD', true],
    ['custom-long-secret-WXYZ', '••••••••WXYZ', true],
    ['sk-abcd', '••••••••', true],
    ['tiny', '••••••••', true],
    ['sk-head********tail', 'sk-••••••••tail', false],
    ['head********ZZ', '••••••••ZZ', false],
    ['sk-********', 'sk-••••••••', false],
    ['********tail', '••••••••tail', false],
    ['sk-********TOO-LONG-SUFFIX', 'sk-••••••••', false],
    [undefined, '••••••••', false],
  ] as const) {
    it(`derives only an observed bounded key summary ${display}`, async () => {
      const example = fixture([response({ items: [{ ...key, key: wireKey }], total: 1 })])
      const entry = (await example.client.listKeys(saved(), 1, 20, signal())).items[0]
      assert.equal(entry.maskedKey, display)
      assert.equal(typeof entry.keyFingerprint === 'string', hasFingerprint)
      assert.equal(Object.hasOwn(entry, 'key'), false)
      if (wireKey) assert.ok(!JSON.stringify(entry).includes(wireKey))
    })
  }
  it('reveals a key only through the explicit operation', async () => {
    assert.equal(await fixture([response(key)]).client.revealKey(saved(), '4', signal()), 'sk-private-value')
  })
  it('creates a key with a group id rather than a new-api group name', async () => {
    const example = fixture([response(key)])
    await example.client.createKey(saved(), { name: 'CLI', groupId: '3' }, signal())
    assert.deepEqual(JSON.parse(String(example.calls[0].init.body)), { name: 'CLI', group_id: 3 })
  })
  it('lists user-visible groups from the native groups endpoint', async () => {
    const example = fixture([response([
      { id: 11, name: 'Codex_pro', platform: 'openai', status: 'active', description: 'hidden fields ignored' },
      { id: 12, name: 'Claude-MAX(不限客户端)', platform: 'anthropic', status: 'active' },
    ])])
    assert.deepEqual(await example.client.listGroups(saved(), signal()), [
      { id: '11', name: 'Codex_pro', platform: 'openai', status: 'active' },
      { id: '12', name: 'Claude-MAX(不限客户端)', platform: 'anthropic', status: 'active' },
    ])
    assert.equal(new URL(example.calls[0].url).pathname, '/api/v1/groups/available')
  })
  it('reads and updates the native user profile', async () => {
    const profile = { ...user, email: 'user@example.test', role: 'user', avatar_url: 'https://img.example/avatar.png',
      balance_notify_enabled: true, balance_notify_threshold: 2.5 }
    const example = fixture([response(profile), response({ ...profile, username: 'renamed' })])
    assert.deepEqual(await example.client.getProfile(saved(), signal()), {
      userId: '7', email: profile.email, username: profile.username, balance: profile.balance, status: 'active', role: 'user',
      avatarUrl: profile.avatar_url, balanceNotifyEnabled: true, balanceNotifyThreshold: 2.5,
    })
    assert.equal(new URL(example.calls[0].url).pathname, '/api/v1/user/profile')
    const updated = await example.client.updateProfile(saved(), { username: 'renamed', avatarUrl: null, balanceNotifyEnabled: false }, signal())
    assert.equal(updated.username, 'renamed')
    assert.deepEqual(JSON.parse(String(example.calls[1].init.body)), { username: 'renamed', avatar_url: null, balance_notify_enabled: false })
    assert.equal(new URL(example.calls[1].url).pathname, '/api/v1/user')
    assert.equal(example.calls[1].init.method, 'PUT')
  })

  it('creates and reveals the managed group key of every active tool without duplicate active keys', async () => {
    const groups = [
      { id: '1', name: 'Codex_pro', platform: 'openai', status: 'active' },
      { id: '2', name: 'Claude-MAX(不限客户端)', platform: 'anthropic', status: 'active' },
      { id: '3', name: 'Gemini', platform: 'gemini', status: 'active' },
      { id: '4', name: 'grok-heavy', platform: 'grok', status: 'active' },
    ]
    const created: Array<{ name: string; groupId: string | null }> = []
    const managed = await provisionSub2ApiManagedCliKeys({
      listGroups: async () => groups,
      listKeys: async () => ({ items: [], total: 0 }),
      createKey: async (_saved, input) => {
        created.push(input)
        return { id: String(created.length), name: input.name, groupId: input.groupId, status: 'active', quota: 0 }
      },
      revealKey: async (_saved, id) => `sk-managed-${id}`,
    }, saved(), signal())
    assert.deepEqual(created, [
      { name: 'xingmang-desktop-claude', groupId: '2' },
      { name: 'xingmang-desktop-codex', groupId: '1' },
      { name: 'xingmang-desktop-grok', groupId: '4' },
    ])
    assert.deepEqual(managed.map(({ provider, group, key }) => ({ provider, group, key })), [
      { provider: 'claude', group: 'Claude-MAX(不限客户端)', key: 'sk-managed-1' },
      { provider: 'codex', group: 'Codex_pro', key: 'sk-managed-2' },
      { provider: 'grok', group: 'grok-heavy', key: 'sk-managed-3' },
    ])
  })
  // Gemini CLI 下线（2026-10-14）：历史账号里 Gemini 分组没了，也不该让整个账号签不出 Key。
  it('still signs every active tool when the account no longer has a Gemini group', async () => {
    const created: string[] = []
    const managed = await provisionSub2ApiManagedCliKeys({
      listGroups: async () => [
        { id: '1', name: 'Codex_pro', platform: 'openai', status: 'active' },
        { id: '2', name: 'Claude-MAX(不限客户端)', platform: 'anthropic', status: 'active' },
        { id: '4', name: 'grok-heavy', platform: 'grok', status: 'active' },
      ],
      listKeys: async () => ({ items: [], total: 0 }),
      createKey: async (_saved, input) => {
        created.push(input.name)
        return { id: String(created.length), name: input.name, groupId: input.groupId, status: 'active', quota: 0 }
      },
      revealKey: async (_saved, id) => `sk-managed-${id}`,
    }, saved(), signal())
    assert.deepEqual(managed.map(({ provider }) => provider), ['claude', 'codex', 'grok'])
    assert.equal(created.includes('xingmang-desktop-gemini'), false)
  })
  it('does not automatically retry a possibly committed write', async () => {
    const example = fixture([new Error('private transport detail')])
    await assert.rejects(example.client.createKey(saved(), { name: 'CLI', groupId: '3' }, signal()), RealmAccountError)
    assert.equal(example.calls.length, 1)
  })
  it('refreshes a failed saved session once and verifies the same user before accepting it', async () => {
    const example = fixture([new Response('', { status: 401 }), response({ ...auth, access_token: 'rotated-access' }), response(user)])
    const restored = await example.client.restore(saved(), signal())
    assert.equal(restored.credential.kind === 'sub2api' && restored.credential.accessToken, 'rotated-access')
    assert.deepEqual(example.calls.map((call) => new URL(call.url).pathname), ['/api/v1/auth/me', '/api/v1/auth/refresh', '/api/v1/auth/me'])
    assert.deepEqual(JSON.parse(String(example.calls[1].init.body)), { refresh_token: 'private-refresh-token' })
  })
  // 老账号这一侧的传输失败一律收敛成 NETWORK，文案只有一句「请重试」。归得出
  // 具体网络原因时，错误文案要跟着换成用户能照做的那句。
  it('says what a restricted network did instead of a bare retry prompt', async () => {
    const example = fixture([new Error('net::ERR_NAME_NOT_RESOLVED')])
    await assert.rejects(example.client.authenticate(input, signal()), (error: unknown) =>
      hasCode('NETWORK')(error) && (error as Error).message === networkFailureMessages.dns)
  })
  // 代理要账号密码（D32）：叫人去开代理软件说错了，换成单子上那句。
  it('offers network settings for a proxy challenge during login and preserves normal profile guidance', async () => {
    const challenge = new Error('net::ERR_PROXY_AUTH_UNSUPPORTED')
    const example = fixture([challenge, challenge])
    await assert.rejects(example.client.authenticate(input, signal()), (error: unknown) =>
      hasCode('NETWORK')(error) && (error as Error).message === networkAuthenticationMessage)
    await assert.rejects(example.client.getProfile(saved(), signal()), (error: unknown) =>
      hasCode('NETWORK')(error) && (error as Error).message === proxyAuthRequiredMessage)
  })
  it('limits login guidance to the first profile check for each candidate in the same operation', async () => {
    const portal = () => new Response('<html>login</html>', { status: 403, headers: { 'content-type': 'text/html' } })
    const { client } = fixture([response(auth), response(auth), portal(), portal(), portal(), portal()])
    const login = signal()
    const first = await client.authenticate(input, login)
    const second = await client.authenticate(input, login)
    const ordinary = (error: unknown) => hasCode('NETWORK')(error) && (error as Error).message !== networkAuthenticationMessage
    await assert.rejects(client.getProfile(saved(), login), ordinary)
    await assert.rejects(client.getProfile(second, signal()), ordinary)
    await assert.rejects(client.getProfile(first, login), (error: unknown) =>
      hasCode('NETWORK')(error) && (error as Error).message === networkAuthenticationMessage)
    await assert.rejects(client.getProfile(first, login), ordinary)
  })
  it('keeps the generic message for a server failure that is neither the network nor an outage', async () => {
    const example = fixture([Response.json({ code: 404, message: 'not found' }, { status: 404 })])
    await assert.rejects(example.client.authenticate(input, signal()), (error: unknown) =>
      hasCode('NETWORK')(error) && (error as Error).message === '账号服务请求失败，请重试')
  })
  // 盲点 1：维护、网关错误、防护层验证页是服务那一侧的事，不能说成「请求失败，请重试」
  // 让用户去反复输密码。
  it('says the service is unavailable for a gateway error or an edge challenge', async () => {
    for (const reply of [
      new Response('', { status: 503 }),
      new Response('<html>error code: 522</html>', { status: 522, headers: { 'content-type': 'text/html' } }),
      new Response('<html>Just a moment...</html>', { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }),
    ]) {
      await assert.rejects(fixture([reply]).client.authenticate(input, signal()), (error: unknown) =>
        hasCode('UNAVAILABLE')(error) && (error as Error).message === networkFailureMessages.serviceUnavailable)
    }
  })
  it('does not refresh on a temporary server failure', async () => {
    const example = fixture([new Response('', { status: 503 })])
    await assert.rejects(example.client.restore(saved(), signal()), hasCode('UNAVAILABLE'))
    assert.equal(example.calls.length, 1)
  })
  it('does not refresh indefinitely after repeated unauthorized responses', async () => {
    const example = fixture([new Response('', { status: 401 }), response(auth), new Response('', { status: 401 })])
    await assert.rejects(example.client.restore(saved(), signal()), hasCode('UNAUTHORIZED'))
    assert.equal(example.calls.length, 3)
  })
  it('rejects a different user after refreshing', async () => {
    const example = fixture([new Response('', { status: 401 }), response(auth), response({ ...user, id: 8 })])
    await assert.rejects(example.client.restore(saved(), signal()), hasCode('PROTOCOL'))
  })
  it('does not send xm credentials to api', async () => {
    const example = fixture([])
    const xm = parseRealmSavedAccount({ version: 2, realmId: 'xm-account', origin: 'https://xm.solov.cc', userId: '7', username: 'xm', credential: { kind: 'new-api', cookies: ['xm-cookie'] } })
    await assert.rejects(example.client.getBalance(xm, signal()), hasCode('INVALID'))
    assert.equal(example.calls.length, 0)
  })
  for (const status of [301, 302, 303, 307, 308]) {
    it(`rejects redirect ${status}`, async () => {
      const example = fixture([new Response('', { status, headers: { location: 'https://other.example.test' } })])
      await assert.rejects(example.client.authenticate(input, signal()), hasCode('PROTOCOL'))
      assert.equal(example.calls.length, 1)
    })
  }
  it('rejects an unexpected response URL even if a transport followed the redirect', async () => {
    const reply = response(auth)
    Object.defineProperty(reply, 'url', { value: 'https://other.example.test/auth/login' })
    await assert.rejects(fixture([reply]).client.authenticate(input, signal()), hasCode('PROTOCOL'))
  })
  for (const data of [{ ...auth, user: { ...user, id: Number.MAX_SAFE_INTEGER + 1 } },
    { ...auth, access_token: 'bad\r\nheader' }, { ...auth, token_type: 'Basic' },
    { ...auth, expires_in: -1 }, { ...auth, user: { ...user, balance: null } }]) {
    it(`rejects incompatible auth data ${JSON.stringify(data).slice(-55)}`, async () => {
      await assert.rejects(fixture([response(data)]).client.authenticate(input, signal()), hasCode('PROTOCOL'))
    })
  }
  for (const data of [{ ...key, user_id: 8 }, { ...key, id: 5 }, { ...key, key: 'sk-****' }]) {
    it(`rejects an invalid or foreign key ${data.id}:${data.user_id}:${data.key.length}`, async () => {
      await assert.rejects(fixture([response(data)]).client.revealKey(saved(), '4', signal()), hasCode('PROTOCOL'))
    })
  }
  it('rejects invalid pagination before issuing a request', async () => {
    const example = fixture([])
    for (const [page, size] of [[0, 20], [1, 101], [1.5, 10]]) await assert.rejects(example.client.listKeys(saved(), page, size, signal()), hasCode('INVALID'))
    assert.equal(example.calls.length, 0)
  })
  for (const reply of [new Response('<html>oops</html>', { headers: { 'content-type': 'text/html' } }),
    Response.json({ code: 9, message: 'private token in upstream message' }), response({ ...auth, padding: 'x'.repeat(2000) })]) {
    it(`rejects unexpected or oversized JSON without exposing upstream content`, async () => {
      await assert.rejects(fixture([reply], { maxResponseBytes: 1024 }).client.authenticate(input, signal()), (error: unknown) =>
        error instanceof RealmAccountError && !String(error).includes('private token'))
    })
  }
  it('enforces the timeout even when an injected transport ignores abort', async () => {
    const client = createSub2ApiAccountClient({ timeoutMs: 20, fetchImpl: async () => new Promise<Response>(() => undefined) })
    await assert.rejects(client.authenticate(input, signal()), hasCode('TIMEOUT'))
  })
  it('enforces the timeout while reading a stalled body', async () => {
    let canceled = false
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('{')) }, cancel() { canceled = true } })
    const reply = new Response(stream, { headers: { 'content-type': 'application/json' } })
    await assert.rejects(fixture([reply], { timeoutMs: 20 }).client.authenticate(input, signal()), hasCode('TIMEOUT'))
    assert.equal(canceled, true)
  })
  it('closes a response that only arrives after the request has timed out', async () => {
    let canceled = false
    let deliver: (response: Response) => void = () => undefined
    const late = new Promise<Response>((resolve) => { deliver = resolve })
    const client = createSub2ApiAccountClient({ timeoutMs: 20, fetchImpl: async () => late })
    await assert.rejects(client.authenticate(input, signal()), hasCode('TIMEOUT'))
    deliver(new Response(new ReadableStream<Uint8Array>({ cancel() { canceled = true } }), { headers: { 'content-type': 'application/json' } }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(canceled, true)
  })
  it('does not start a request with an already aborted signal', async () => {
    const example = fixture([]); const controller = new AbortController(); controller.abort()
    await assert.rejects(example.client.authenticate(input, controller.signal), hasCode('ABORTED'))
    assert.equal(example.calls.length, 0)
  })
})

describe('sub2api session executor', () => {
  it('serializes concurrent refreshes and returns the rotated credential', async () => {
    const first = saved()
    const rotated = parseRealmSavedAccount({ ...first, credential: {
      kind: 'sub2api', accessToken: 'rotated-access-token', refreshToken: 'rotated-refresh-token', expiresAt: 2000000,
    } })
    let restoreCalls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const executor = createSub2ApiSessionExecutor(first, {
      restore: async () => { restoreCalls += 1; await gate; return rotated },
    })
    let attempts = 0
    const operation = async (session: RealmSavedAccount) => {
      attempts += 1
      if (session.credential.kind === 'sub2api' && session.credential.accessToken === secret) {
        throw new RealmAccountError('UNAUTHORIZED')
      }
      return 'ok'
    }
    const one = executor.executeWithRefresh(operation, signal(), { retryOnUnauthorized: true })
    const two = executor.executeWithRefresh(operation, signal(), { retryOnUnauthorized: true })
    await Promise.resolve()
    assert.equal(restoreCalls, 1)
    release()
    const [a, b] = await Promise.all([one, two])
    assert.equal(a.value, 'ok'); assert.equal(b.value, 'ok')
    assert.equal(a.session.credential.kind, 'sub2api')
    assert.equal(a.session.credential.accessToken, 'rotated-access-token')
    const latest = executor.session()
    assert.equal(latest.credential.kind, 'sub2api')
    if (latest.credential.kind === 'sub2api') assert.equal(latest.credential.refreshToken, 'rotated-refresh-token')
    assert.equal(attempts, 4)
  })

  it('does not retry writes when retry is disabled', async () => {
    const executor = createSub2ApiSessionExecutor(saved(), { restore: async () => {
      throw new Error('refresh must not run')
    } })
    let calls = 0
    await assert.rejects(executor.executeWithRefresh(async () => {
      calls += 1
      throw new RealmAccountError('UNAUTHORIZED')
    }, signal()), hasCode('UNAUTHORIZED'))
    assert.equal(calls, 1)
  })
})
