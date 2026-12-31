// 注册、找回、改密码、改名、换账号、登录设备：用真的账号客户端、真的多账号服务和真的本机账号库，
// 只把网络换成内存里的假账号服务，不发任何真实请求。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountDomainEvent, AccountDomainService } from '../../xingmang/core/account-contract'
import { createNewApiClient, type NewApiFetch } from '../new-api-client'
import { parseRealmSavedAccount, RealmAccountError, type RealmSavedAccount } from '../realm-account'
import { createRealmAccountService, type RealmAccountSiteId } from '../realm-account-service'
import { createRealmAccountVault } from '../realm-account-vault'
import type { RelayBackendClient } from '../relay-backend'
import { savedAccountId } from '../saved-accounts'
import { createAccountAdapter } from './account'

const origin = 'https://xm.solov.cc'
const resetToken = '0123456789abcdef0123456789abcdef'
const secrets = ['old-password-1', 'new-password-1', 'Temp-Password-9', 'legacy-old-1', 'legacy-new-1', resetToken, '3fa9c1']

interface FakeUser {
  id: number
  username: string
  email: string
  password: string
  displayName: string
  twoFactor: boolean
}

interface FakeSession {
  userId: number
  sid: string
  access: string
}

type Rule = (path: string, body: Record<string, unknown>) => 'lose-reply' | 'broken-stream' | 'never-sent' | 'network-changed' | Response | undefined

function json(body: unknown, status = 200, cookie?: string): Response {
  const response = new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  if (cookie) response.headers.append('set-cookie', cookie)
  return response
}

const fail = (message: string, extra: Record<string, unknown> = {}, status = 200) => json({ success: false, message, ...extra }, status)
const done = (data: unknown = null) => json({ success: true, message: '', data })

function createFakeAccountServer() {
  const users: FakeUser[] = [
    { id: 7, username: 'lin', email: 'lin@example.com', password: 'old-password-1', displayName: '林', twoFactor: false },
    { id: 8, username: 'chen', email: 'chen@example.com', password: 'old-password-1', displayName: '', twoFactor: false },
  ]
  const sessions = new Map<string, FakeSession>()
  const calls: string[] = []
  const state = { registerOpen: true, turnstile: false, emailCode: true, resetToken: resetToken as string | null, sequence: 0 }
  let rule: Rule = () => undefined
  let held: { readonly matches: (path: string, body: Record<string, unknown>) => boolean; readonly released: Promise<void>; arrived(): void } | null = null

  function openSession(user: FakeUser): Response {
    state.sequence += 1
    const refresh = `refresh-${state.sequence}`
    const session = { userId: user.id, sid: `00000000-0000-4000-8000-${String(state.sequence).padStart(12, '0')}`, access: `access-${state.sequence}` }
    sessions.set(refresh, session)
    return json({ success: true, message: '', data: {
      access_token: session.access, access_expires_at: 4_000_000_000,
      user: { id: user.id, username: user.username, group: 'default', role: 1, quota: 1, used_quota: 0 },
    } }, 200, `session=${refresh}; Path=/; HttpOnly`)
  }

  function answer(method: string, url: URL, body: Record<string, unknown>, headers: Headers): Response {
    const path = url.pathname
    if (path === '/api/status') {
      return done({ system_name: 'x', version: 'v', setup: true, quota_per_unit: 500_000, quota_display_type: 'USD', usd_exchange_rate: 7,
        register_enabled: state.registerOpen, password_register_enabled: true, email_verification: state.emailCode, turnstile_check: state.turnstile })
    }
    if (path === '/api/verification') {
      return users.some(user => user.email === url.searchParams.get('email')) ? fail('邮箱地址已被占用') : done()
    }
    if (path === '/api/reset_password') return done()
    if (path === '/api/user/register') {
      if (state.emailCode && body.verification_code !== '3fa9c1') return fail('验证码错误或已过期')
      if (users.some(user => user.username === body.username || user.email === body.email)) return fail('用户名已存在，或已注销')
      users.push({ id: 100 + users.length, username: String(body.username), email: String(body.email), password: String(body.password), displayName: '', twoFactor: false })
      return done()
    }
    if (path === '/api/user/login') {
      const user = users.find(entry => (entry.username === body.username || entry.email === body.username) && entry.password === body.password)
      if (!user) return fail('用户名或密码错误，或用户已被封禁')
      return user.twoFactor ? done({ require_2fa: true, flow_token: `flow-${user.id}` }) : openSession(user)
    }
    if (path === '/api/user/login/2fa') {
      const user = users.find(entry => `flow-${entry.id}` === body.flow_token)
      return user && body.code === '123456' ? openSession(user) : fail('验证码错误')
    }
    if (path === '/api/user/reset') {
      const user = users.find(entry => entry.email === body.email)
      if (!user || !state.resetToken || body.token !== state.resetToken) return fail('重置链接非法或已过期')
      state.resetToken = null
      user.password = 'Temp-Password-9'
      return done(user.password)
    }
    if (path === '/api/user/auth/refresh') {
      const refresh = headers.get('cookie')?.replace('session=', '') ?? ''
      const session = sessions.get(refresh)
      return session ? done({ access_token: session.access, access_expires_at: 4_000_000_000 }) : fail('AUTH_SESSION_REVOKED', { code: 'AUTH_SESSION_REVOKED' }, 401)
    }
    if (path === '/api/user/auth/logout') return done()
    const access = headers.get('authorization')?.replace('Bearer ', '')
    const current = [...sessions.values()].find(entry => entry.access === access)
    const user = users.find(entry => entry.id === current?.userId)
    if (!current || !user) return fail('unauthorized', { code: 'AUTH_SESSION_REVOKED' }, 401)
    if (path === '/api/verify') {
      return body.password === user.password ? done({ proof_token: 'proof' }) : fail('Security verification failed', { code: 'SECURITY_VERIFICATION_FAILED' })
    }
    if (path === '/api/user/self' && method === 'GET') {
      return done({ id: user.id, username: user.username, display_name: user.displayName, email: user.email, group: 'default', role: 1, quota: 1, used_quota: 0 })
    }
    if (path === '/api/user/self') {
      if (body.password === undefined) { user.displayName = String(body.display_name); return done() }
      if (body.original_password !== user.password) return fail('原密码错误')
      user.password = String(body.password)
      return done({ access_token: current.access, access_expires_at: 4_000_000_000 })
    }
    if (path === '/api/user/sessions') {
      return done([...sessions.values()].filter(entry => entry.userId === user.id).map(entry => ({
        sid: entry.sid, current: entry === current, login_method: 'password', ip: '203.0.113.7', user_agent: 'Mozilla/5.0', created_at: 1_790_000_000, last_active_at: 1_790_000_000, expires_at: 1_800_000_000,
      })))
    }
    if (path === '/api/user/sessions/revoke-others') {
      const others = [...sessions].filter(([, entry]) => entry.userId === user.id && entry !== current)
      for (const [refresh] of others) sessions.delete(refresh)
      return done({ revoked_count: others.length })
    }
    const sid = path.split('/').pop()
    const found = [...sessions].find(([, entry]) => entry.sid === sid && entry.userId === user.id)
    if (!found) return fail('session not found')
    sessions.delete(found[0])
    return done({ revoked_sid: sid, current: found[1] === current })
  }

  const fetchImpl: NewApiFetch = async (input, init) => {
    const url = new URL(String(input))
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
    const path = url.pathname
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    const verdict = rule(path, body)
    if (verdict instanceof Response) return verdict
    if (verdict === 'network-changed') throw new Error('net::ERR_NETWORK_CHANGED')
    if (verdict === 'never-sent') throw new Error('net::ERR_NAME_NOT_RESOLVED')
    const reply = answer(init?.method ?? 'GET', url, body, new Headers(init?.headers))
    if (held?.matches(path, body)) {
      const { arrived, released } = held
      held = null
      arrived()
      await released
    }
    if (verdict === 'lose-reply') throw new Error('net::ERR_CONNECTION_RESET')
    if (verdict === 'broken-stream') throw new Error('net::ERR_HTTP2_PROTOCOL_ERROR')
    return reply
  }

  return {
    fetchImpl, calls, state, sessions, users,
    user: (id: number) => users.find(entry => entry.id === id)!,
    setRule: (next: Rule) => { rule = next },
    /** 服务端照办了，回话先扣着：等 `arrived` 再动手，`release` 才放行。 */
    holdReply(matches: (path: string, body: Record<string, unknown>) => boolean) {
      let release = () => {}
      const released = new Promise<void>((resolve) => { release = resolve })
      const arrived = new Promise<void>((resolve) => { held = { matches, released, arrived: resolve } })
      return { arrived, release: () => release() }
    },
    openSession,
    count: (call: string) => calls.filter(entry => entry === call).length,
  }
}

function createFlowFixture(verifyBeforeSwitch = false) {
  const server = createFakeAccountServer()
  let vaultContent: string | null = null
  let vaultWritesFail = false
  const vault = createRealmAccountVault({
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(text),
    decryptString: value => Buffer.from(value).toString('utf8'),
    read: async () => vaultContent,
    writeAtomic: async value => {
      if (vaultWritesFail) throw new Error('disk failure')
      vaultContent = value
    },
    recoverAtomic: async (_expected, value) => { vaultContent = value },
  })
  const legacyChange = vi.fn<RelayBackendClient['changePassword']>()
  const remembered: Partial<Record<RealmAccountSiteId, { identifier: string; password: string }>> = {}
  const clipboard = vi.fn(async (_text: string) => undefined)
  let adapter: ReturnType<typeof createAccountAdapter>

  const quiesce = vi.fn(async () => undefined)
  const realm = createRealmAccountService({
    vault,
    verifyBeforeSwitch,
    quiesce,
    onChanged: () => adapter?.onSessionChanged(),
    onTransitionSettled: () => adapter?.onSessionChanged(),
    createClient: (siteId, onSessionChange) => {
      if (siteId === 'solov-api') return createLegacyHandle(onSessionChange, legacyChange)
      const client = createNewApiClient({ baseUrl: origin, fetchImpl: server.fetchImpl, lostRefreshRetryDelayMs: 0, onSessionChange: () => onSessionChange(saved()) })
      function saved(): RealmSavedAccount | null {
        const persisted = client.getPersistableSession()
        const profile = client.getSessionState().account
        return persisted && profile
          ? parseRealmSavedAccount({ version: 2, realmId: 'xm-account', origin, userId: String(persisted.userId), username: profile.username, credential: { kind: 'new-api', cookies: persisted.cookies } })
          : null
      }
      return {
        client,
        getSavedAccount: saved,
        restore: async record => record.credential.kind === 'new-api' && client.restoreSession({ userId: Number(record.userId), cookies: [...record.credential.cookies] }),
      }
    },
  })
  adapter = createAccountAdapter({
    realmAccounts: realm,
    supportsRememberLogin: () => true,
    writeSensitiveClipboard: clipboard,
    credentialsStore: siteId => ({
      read: async () => {
        const entry = remembered[siteId]
        return entry ? { version: 1 as const, ...entry } : null
      },
      save: async (identifier, password) => { remembered[siteId] = { identifier, password } },
      clear: async () => { delete remembered[siteId] },
    }),
  })
  const service: AccountDomainService = adapter.service
  const events: AccountDomainEvent[] = []
  service.subscribe(event => events.push(event))
  return { server, realm, adapter, service, events, remembered, clipboard, legacyChange, quiesce, failVaultWrites: (value: boolean) => { vaultWritesFail = value } }
}

function createLegacyHandle(onSessionChange: (account: RealmSavedAccount | null) => void, changePassword: RelayBackendClient['changePassword']) {
  let current: RealmSavedAccount | null = null
  const emit = (value: RealmSavedAccount | null) => { current = value; onSessionChange(value) }
  const getSessionState = () => ({
    authenticated: current !== null,
    account: current ? { userId: 21, username: '老客户', group: null, role: null, quota: 0, usedQuota: 0 } : null,
  })
  const client = {
    capabilities: { supportsRegistration: false, supportsPasswordReset: false, supportsProfileUpdate: true, supportsSessionManagement: false, supportsAccountSession: true },
    getSessionState,
    login: async () => {
      emit(parseRealmSavedAccount({ version: 2, realmId: 'api-account', origin: 'https://api.solov.cc', userId: '21', username: '老客户', credential: { kind: 'sub2api', accessToken: 'a', refreshToken: 'r', expiresAt: null } }))
      return { account: getSessionState().account!, accessExpiresAt: null }
    },
    logout: () => emit(null),
    changePassword: async (input: { originalPassword: string; newPassword: string }) => {
      const result = await changePassword(input)
      emit(null)
      return result
    },
  } as unknown as RelayBackendClient
  return { client, getSavedAccount: () => current, restore: async () => false }
}

const resetInput = { email: 'lin@example.com', resetInput: `${origin}/user/reset?email=lin@example.com&token=${resetToken}`, newLoginPassword: 'new-password-1' }
const registerInput = { username: '', email: 'new@example.com', registerPassword: 'new-password-1', verificationCode: ' 3FA9C1' }

function expectNoSecrets(...values: unknown[]): void {
  const text = JSON.stringify(values)
  for (const secret of secrets) expect(text).not.toContain(secret)
}

describe('account flows on the real client and account service', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => { while (cleanups.length) cleanups.pop()?.() })

  function fixture(verifyBeforeSwitch = false) {
    const f = createFlowFixture(verifyBeforeSwitch)
    cleanups.push(() => { expectNoSecrets(f.events); f.adapter.dispose() })
    return f
  }

  async function signedIn(identifier = 'lin@example.com') {
    const f = fixture()
    await expect(f.service.login({ identifier, loginPassword: 'old-password-1', rememberLogin: true })).resolves.toMatchObject({ ok: true })
    f.events.length = 0
    return f
  }

  describe('verified account switches', () => {
    const target = { identifier: 'chen@example.com', loginPassword: 'old-password-1' }

    async function online() {
      const f = fixture(true)
      await expect(f.service.login({ identifier: 'lin@example.com', loginPassword: 'old-password-1' })).resolves.toMatchObject({ ok: true })
      // 先让界面记下昵称，下面的资料查询不会因第一次拿到昵称另外发布一次会话更新。
      await expect(f.service.getProfile()).resolves.toMatchObject({ ok: true, data: { userId: 7 } })
      f.events.length = 0
      f.quiesce.mockClear()
      return f
    }

    it.each(['bad password', 'offline'] as const)('keeps the current request and lease intact when login fails (%s)', async reason => {
      const f = await online()
      const before = await f.service.getSession()
      const profile = f.server.holdReply(path => path === '/api/user/self')
      const reading = f.service.getProfile()
      await profile.arrived
      if (reason === 'offline') f.server.setRule(path => path === '/api/user/login' ? 'never-sent' : undefined)
      const result = await f.service.login({ ...target, loginPassword: 'wrong' })
      profile.release()
      expect(result).toMatchObject({ ok: false, error: { code: reason === 'offline' ? 'NETWORK_ERROR' : 'INVALID_CREDENTIALS' } })
      await expect(reading).resolves.toMatchObject({ ok: true, data: { userId: 7 } })
      expect(await f.service.getSession()).toEqual(before)
      expect(f.quiesce).not.toHaveBeenCalled()
      expect(f.events).toEqual([])
    })

    it('keeps the current account usable until the second factor succeeds and rejects overlapping sign-ins', async () => {
      const f = await online()
      const revision = f.realm.client.getSessionRevision!()
      f.server.user(8).twoFactor = true
      await expect(f.service.login(target)).resolves.toMatchObject({ ok: true, data: { status: 'two-factor-required' } })
      const waiting = f.server.holdReply(path => path === '/api/user/login/2fa')
      const rejected = f.service.submitTwoFactorCode({ twoFactorCode: '000000' })
      await waiting.arrived
      try {
        await expect(f.service.getProfile()).resolves.toMatchObject({ ok: true, data: { userId: 7 } })
        await expect(f.service.login(target)).resolves.toMatchObject({ ok: false, error: { code: 'BUSY' } })
        await expect(f.service.logout()).resolves.toMatchObject({ ok: false, error: { code: 'BUSY' } })
      } finally { waiting.release() }
      await expect(rejected).resolves.toMatchObject({ ok: false, error: { code: 'TWO_FACTOR_INVALID_CODE' } })
      expect(f.realm.client.getSessionRevision!()).toBe(revision)
      expect(f.events.map(event => event.type)).toEqual(['two-factor-required', 'session-changed'])
      expect(f.quiesce).not.toHaveBeenCalled()
      await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({ ok: true, data: { lease: { userId: 8 } } })
      expect(f.quiesce).toHaveBeenCalledOnce()
      expect(f.events.filter(event => event.type === 'account-scope-reset')).toHaveLength(1)
    })

    it.each(['expired', 'offline'] as const)('preserves the working session when saved-account verification fails (%s)', async reason => {
      const f = await online()
      await expect(f.service.login(target)).resolves.toMatchObject({ ok: true })
      const before = await f.service.getSession()
      f.quiesce.mockClear()
      f.events.length = 0
      if (reason === 'offline') f.server.setRule(path => path === '/api/user/auth/refresh' ? 'never-sent' : undefined)
      else for (const [key, value] of f.server.sessions) if (value.userId === 7) f.server.sessions.delete(key)
      const result = await f.service.switchSavedAccount({ savedAccountId: savedAccountId(origin, 7) })
      expect(result).toMatchObject({ ok: false, error: { code: reason === 'offline' ? 'NETWORK_ERROR' : 'SAVED_ACCOUNT_EXPIRED' } })
      await expect(f.service.getProfile()).resolves.toMatchObject({ ok: true, data: { userId: 8 } })
      expect(await f.service.getSession()).toEqual(before)
      expect(f.quiesce).not.toHaveBeenCalled()
      expect(f.events.map(event => event.type)).toEqual(['saved-accounts-changed'])
    })

    it('does not send a second credential operation while a switch is being verified', async () => {
      const f = await online()
      const waiting = f.server.holdReply(path => path === '/api/user/login')
      const pending = f.service.login(target)
      await waiting.arrived
      let registration
      try { registration = await f.service.register(registerInput) } finally { waiting.release() }
      await expect(pending).resolves.toMatchObject({ ok: true, data: { session: { lease: { userId: 8 } } } })
      expect(registration).toMatchObject({ ok: false, error: { code: 'BUSY' } })
      expect(f.server.count('POST /api/user/register')).toBe(0)
    })
  })

  describe('registration', () => {
    it('tells an address that already has an account apart from an accepted request', async () => {
      const f = fixture()
      await expect(f.service.sendRegistrationCode({ email: 'lin@example.com' })).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_ALREADY_EXISTS' } })
      const accepted = await f.service.sendRegistrationCode({ email: 'new@example.com' })
      expect(accepted).toMatchObject({ ok: true, data: { sent: true, cooldownSeconds: 60 } })
      // 新版服务对注册过的邮箱也这样回，所以不能说「已发送」。
      expect(JSON.stringify(accepted)).not.toContain('已发送')
      f.server.setRule(path => path === '/api/verification' ? fail('发送过于频繁，请等待 30 秒后再试', {}, 429) : undefined)
      await expect(f.service.sendRegistrationCode({ email: 'new@example.com' })).resolves.toMatchObject({ ok: false, error: { code: 'BUSY' } })
    })

    it('registers, signs in, and picks another username on its own when the first is taken', async () => {
      const f = fixture()
      f.server.users.push({ id: 9, username: 'new', email: 'other@example.com', password: 'x', displayName: '', twoFactor: false })
      const result = await f.service.register(registerInput)
      expect(result).toMatchObject({ ok: true, data: { status: 'signed-in', session: { authenticated: true } } })
      expect(f.server.count('POST /api/user/register')).toBe(2)
      expect(f.server.users.at(-1)!.username).toMatch(/^new\d{6}$/)
      expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed', 'saved-accounts-changed'])
      expectNoSecrets(result)
    })

    it('refuses a wrong or missing code, a short password, a taken address and closed registration', async () => {
      const f = fixture()
      const refused = async (input: object, code: string) => {
        await expect(f.service.register({ ...registerInput, ...input })).resolves.toMatchObject({ ok: false, error: { code } })
      }
      await refused({ verificationCode: '000000' }, 'EMAIL_CODE_INVALID')
      await refused({ verificationCode: '' }, 'EMAIL_CODE_REQUIRED')
      await refused({ registerPassword: 'short' }, 'INVALID_INPUT')
      await refused({ registerPassword: 'x'.repeat(21) }, 'INVALID_INPUT')
      await refused({ email: 'lin@example.com' }, 'ACCOUNT_ALREADY_EXISTS')
      f.server.state.turnstile = true
      await refused({}, 'REGISTRATION_DISABLED')
      f.server.state.registerOpen = false
      await refused({}, 'REGISTRATION_DISABLED')
      expect(f.server.users).toHaveLength(2)
      expect((await f.service.getSession())).toMatchObject({ ok: true, data: { authenticated: false } })
    })

    it('signs in when only the reply to the registration was lost, and reports a failure when nothing was created', async () => {
      const f = fixture()
      f.server.setRule(path => path === '/api/user/register' ? 'lose-reply' : undefined)
      await expect(f.service.register(registerInput)).resolves.toMatchObject({ ok: true, data: { status: 'signed-in' } })

      const offline = fixture()
      offline.server.setRule(path => path === '/api/user/register' ? 'never-sent' : undefined)
      await expect(offline.service.register(registerInput)).resolves.toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR', retryable: true } })
      expect(offline.server.count('POST /api/user/login')).toBe(0)
      offline.server.setRule(() => undefined)
      await expect(offline.service.register(registerInput)).resolves.toMatchObject({ ok: true, data: { status: 'signed-in' } })
    })

    it('says the account exists when only the automatic sign-in failed', async () => {
      const f = fixture()
      f.server.setRule(path => path === '/api/user/login' ? 'never-sent' : undefined)
      await expect(f.service.register(registerInput)).resolves.toMatchObject({
        ok: true, data: { status: 'registered-login-failed', identifier: 'new@example.com', failureCode: 'NETWORK_ERROR' },
      })
    })
  })

  describe('password reset', () => {
    it('ends with the customer\'s own password and never hands out the temporary one', async () => {
      const f = fixture()
      f.remembered.solov = { identifier: 'lin@example.com', password: 'old-password-1' }
      const result = await f.service.resetPassword({ ...resetInput, rememberLogin: true })
      expect(result).toMatchObject({ ok: true, data: { status: 'signed-in', session: { authenticated: true, pendingNewPasswordSetup: false } } })
      expect(f.server.user(7).password).toBe('new-password-1')
      expect(f.remembered.solov).toEqual({ identifier: 'lin@example.com', password: 'new-password-1' })
      expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed', 'saved-accounts-changed'])
      expectNoSecrets(result)
      await expect(f.adapter.service.copyResetTemporaryPassword()).resolves.toMatchObject({ ok: false })
    })

    it('forgets the remembered password of that address only', async () => {
      const f = fixture()
      f.remembered.solov = { identifier: 'chen@example.com', password: 'old-password-1' }
      await f.service.resetPassword(resetInput)
      expect(f.remembered.solov).toEqual({ identifier: 'chen@example.com', password: 'old-password-1' })
      const own = fixture()
      own.remembered.solov = { identifier: 'lin@example.com', password: 'old-password-1' }
      own.server.setRule(path => path === '/api/user/login' ? 'never-sent' : undefined)
      await own.service.resetPassword(resetInput)
      expect(own.remembered.solov).toBeUndefined()
    })

    it('refuses an expired link without touching the account', async () => {
      const f = fixture()
      f.server.state.resetToken = null
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: false, error: { code: 'EMAIL_CODE_INVALID' } })
      await expect(f.service.resetPassword({ ...resetInput, resetInput: 'https://evil.test/?token=abcd1234' })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
      await expect(f.service.resetPassword({ ...resetInput, newLoginPassword: 'short' })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
      expect(f.server.count('POST /api/user/reset')).toBe(1)
      expect(f.server.user(7).password).toBe('old-password-1')
    })

    it('stays signed in on the temporary password when the new one is refused, and finishes later', async () => {
      const f = fixture()
      f.server.setRule((path, body) => path === '/api/user/self' && body.password !== undefined ? fail('password policy', { code: 'PASSWORD_POLICY' }) : undefined)
      const result = await f.service.resetPassword({ ...resetInput, rememberLogin: true })
      expect(result).toMatchObject({ ok: true, data: {
        status: 'newPasswordApplyFailed', activeCredentialKind: 'temporary', authenticated: true, canRetryApplyNewPassword: true,
        session: { authenticated: true, pendingNewPasswordSetup: true },
      } })
      expectNoSecrets(result)
      // 勾了记住密码，记的是眼下能登录的那一个。
      expect(f.remembered.solov?.password).toBe('Temp-Password-9')
      await expect(f.adapter.service.copyResetTemporaryPassword()).resolves.toEqual({ ok: true, data: { copied: true } })
      expect(f.clipboard).toHaveBeenCalledWith('Temp-Password-9')

      f.server.setRule(() => undefined)
      const changed = await f.service.changePassword({ useResetTemporaryCredential: true, newPassword: 'new-password-1' })
      expect(changed).toMatchObject({ ok: true, data: { changed: true, requiresRelogin: false } })
      expect(f.server.user(7).password).toBe('new-password-1')
      expect(f.remembered.solov?.password).toBe('new-password-1')
      expect((await f.service.getSession())).toMatchObject({ ok: true, data: { pendingNewPasswordSetup: false } })
      await expect(f.service.changePassword({ useResetTemporaryCredential: true, newPassword: 'other-password' })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    })

    it('finds out which password works when the reply to the change was lost', async () => {
      const f = fixture()
      f.server.setRule((path, body) => path === '/api/user/self' && body.password !== undefined ? 'lose-reply' : undefined)
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'signed-in' } })
      expect(f.server.user(7).password).toBe('new-password-1')
    })

    it('says it does not know when the check itself cannot be made', async () => {
      const f = fixture()
      f.server.setRule((path, body) => {
        if (path === '/api/user/self' && body.password !== undefined) return 'lose-reply'
        return path === '/api/user/login' && body.password === 'new-password-1' ? 'never-sent' : undefined
      })
      await expect(f.service.resetPassword({ ...resetInput, rememberLogin: true })).resolves.toMatchObject({ ok: true, data: {
        status: 'newPasswordApplyFailed', activeCredentialKind: 'unknown', authenticated: true,
      } })
      expect(f.remembered.solov).toBeUndefined()
      f.server.setRule(() => undefined)
      await expect(f.service.changePassword({ useResetTemporaryCredential: true, newPassword: 'another-pass-1' })).resolves.toMatchObject({
        ok: false, error: { code: 'INVALID_CREDENTIALS', customerMessage: expect.stringContaining('新密码可能已经生效') },
      })
    })

    it.each([407, 401, 403])('does not resend the temporary password after a readable HTTP %i authentication reply', async status => {
      const f = fixture()
      f.server.setRule(path => path === '/api/user/login'
        ? new Response(status === 407 ? 'proxy' : '<html>portal</html>', { status })
        : undefined)
      const result = await f.service.resetPassword(resetInput)
      expect(f.server.count('POST /api/user/reset')).toBe(1)
      expect(f.server.count('POST /api/user/login')).toBe(1)
      expect(result).toMatchObject({ ok: true, data: {
        status: 'newPasswordApplyFailed', activeCredentialKind: 'temporary', authenticated: false,
      } })
      expectNoSecrets(result)
    })

    it.each([407, 401, 403])('keeps the existing retry if the HTTP %i body breaks during a temporary login', async status => {
      const f = fixture()
      f.server.setRule(path => {
        if (path !== '/api/user/login' || f.server.count('POST /api/user/login') > 1) return undefined
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) { controller.error(new Error('net::ERR_CONNECTION_RESET')) },
        }), { status })
      })
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'signed-in' } })
      expect(f.server.count('POST /api/user/reset')).toBe(1)
      expect(f.server.count('POST /api/user/login')).toBe(2)
    })

    it('retries a temporary login after a network interruption without resetting twice', async () => {
      const f = fixture()
      f.server.setRule(path => path === '/api/user/login' && f.server.count('POST /api/user/login') === 1 ? 'never-sent' : undefined)
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'signed-in' } })
      expect(f.server.count('POST /api/user/reset')).toBe(1)
      expect(f.server.count('POST /api/user/login')).toBe(2)
    })

    it('reuses the temporary password instead of burning the link twice when signing in failed', async () => {
      const f = fixture()
      f.server.setRule(path => path === '/api/user/login' ? 'never-sent' : undefined)
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: {
        status: 'newPasswordApplyFailed', activeCredentialKind: 'temporary', authenticated: false, canRetryApplyNewPassword: false,
        session: { authenticated: false, pendingNewPasswordSetup: false },
      } })
      f.server.setRule(() => undefined)
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'signed-in' } })
      expect(f.server.count('POST /api/user/reset')).toBe(1)
      expect(f.server.user(7).password).toBe('new-password-1')
    })

    it('asks for a new mail when the reply to the reset itself was lost', async () => {
      const f = fixture()
      f.server.setRule(path => path === '/api/user/reset' ? 'lose-reply' : undefined)
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: false, error: {
        code: 'NETWORK_ERROR', retryable: false, customerMessage: expect.stringContaining('原密码可能已失效'),
      } })
      const offline = fixture()
      offline.server.setRule(path => path === '/api/user/reset' ? 'never-sent' : undefined)
      await expect(offline.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR', retryable: true } })
      offline.server.setRule(() => undefined)
      await expect(offline.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'signed-in' } })
    })

    it('treats an unrecognised transport failure of the reset as possibly done', async () => {
      const f = fixture()
      await f.service.login({ identifier: 'lin@example.com', loginPassword: 'old-password-1', rememberLogin: true })
      f.server.setRule(path => path === '/api/user/reset' ? 'broken-stream' : undefined)
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: false, error: {
        code: 'NETWORK_ERROR', customerMessage: expect.stringContaining('原密码可能已失效'),
      } })
      expect(f.remembered.solov?.password).not.toBe('old-password-1')
    })

    it.each(['logout', 'login as somebody else'] as const)('does not undo a newer %s while the new password is being set', async (action) => {
      const f = fixture()
      const held = f.server.holdReply((path, body) => path === '/api/user/self' && body.password !== undefined)
      const reset = f.service.resetPassword(resetInput)
      await held.arrived
      const newer = action === 'logout'
        ? f.service.logout()
        : f.service.login({ identifier: 'chen@example.com', loginPassword: 'old-password-1' })
      await expect(newer).resolves.toMatchObject({ ok: true })
      held.release()
      const result = await reset
      expect(result).toMatchObject({ ok: true, data: { status: 'newPasswordApplyFailed', activeCredentialKind: 'unknown', authenticated: false } })
      expectNoSecrets(result)
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: action === 'logout'
        ? { authenticated: false }
        : { authenticated: true, account: { userId: 8 } } })
    })

    it('does not blame another account for the reset that is still open', async () => {
      const f = fixture()
      f.server.user(7).twoFactor = true
      f.server.user(8).twoFactor = true
      await f.service.resetPassword(resetInput)
      await f.service.login({ identifier: 'chen@example.com', loginPassword: 'old-password-1' })
      const left = await f.service.cancelTwoFactorLogin()
      expect(left).toMatchObject({ ok: true, data: { cancelled: true } })
      expect(left.ok && left.data.customerMessage).toBeUndefined()
    })

    it('goes through two-factor and then still sets the new password', async () => {
      const f = fixture()
      f.server.user(7).twoFactor = true
      const first = await f.service.resetPassword({ ...resetInput, rememberLogin: true })
      expect(first).toMatchObject({ ok: true, data: { status: 'needs-two-factor' } })
      await expect(f.service.submitTwoFactorCode({ twoFactorCode: '000000' })).resolves.toMatchObject({ ok: false, error: { code: 'TWO_FACTOR_INVALID_CODE' } })
      const second = await f.service.submitTwoFactorCode({ twoFactorCode: '123456' })
      expect(second).toMatchObject({ ok: true, data: { authenticated: true, pendingNewPasswordSetup: false } })
      expect(f.server.user(7).password).toBe('new-password-1')
      expect(f.remembered.solov?.password).toBe('new-password-1')
      expectNoSecrets(first, second)
    })

    it('reports a refused new password after two-factor while keeping the login', async () => {
      const f = fixture()
      f.server.user(7).twoFactor = true
      f.server.setRule(path => path === '/api/verify' ? fail('Additional verification required', { code: 'SECURITY_PROOF_REQUIRED' }) : undefined)
      await f.service.resetPassword(resetInput)
      await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('已登录') } })
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { authenticated: true, pendingNewPasswordSetup: true } })
      await expect(f.adapter.service.copyResetTemporaryPassword()).resolves.toMatchObject({ ok: true })
    })

    it('drops the temporary password on sign-out and when another account signs in', async () => {
      const refuse: Rule = (path, body) => path === '/api/user/self' && body.password !== undefined ? fail('no') : undefined
      const left = fixture()
      left.server.setRule(refuse)
      await left.service.resetPassword(resetInput)
      await left.service.logout()
      await expect(left.adapter.service.copyResetTemporaryPassword()).resolves.toMatchObject({ ok: false })

      const other = fixture()
      other.server.setRule(refuse)
      await other.service.resetPassword(resetInput)
      await other.service.login({ identifier: 'chen@example.com', loginPassword: 'old-password-1' })
      await expect(other.service.getSession()).resolves.toMatchObject({ ok: true, data: { pendingNewPasswordSetup: false } })
      await expect(other.adapter.service.copyResetTemporaryPassword()).resolves.toMatchObject({ ok: false })
    })

    it('works while signed in, but not for an address that is not this account\'s', async () => {
      const f = await signedIn()
      // 没读过资料也要先弄清当前账号的邮箱。
      await expect(f.service.resetPassword({ ...resetInput, email: 'chen@example.com', resetInput: resetToken })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
      expect(f.server.count('POST /api/user/reset')).toBe(0)
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'signed-in' } })
      expect(f.server.user(7).password).toBe('new-password-1')
    })

    it('stops before using the link when the signed-in address cannot be checked, but not when that login is over', async () => {
      const f = await signedIn()
      f.server.setRule(path => path === '/api/user/self' ? 'never-sent' : undefined)
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } })
      expect(f.server.count('POST /api/user/reset')).toBe(0)
      const over = await signedIn()
      let ended = false
      over.server.setRule(path => {
        if (path === '/api/user/reset') ended = true
        return !ended && (path === '/api/user/self' || path === '/api/user/auth/refresh') ? fail('AUTH_SESSION_REVOKED', { code: 'AUTH_SESSION_REVOKED' }, 401) : undefined
      })
      await expect(over.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'signed-in' } })
    })

    it('keeps waiting for the code when the old login ends meanwhile, without calling it expired', async () => {
      const f = await signedIn()
      await f.service.getProfile()
      f.server.user(7).twoFactor = true
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'needs-two-factor' } })
      f.server.setRule(path => path === '/api/user/self' || path === '/api/user/auth/refresh' ? fail('AUTH_SESSION_REVOKED', { code: 'AUTH_SESSION_REVOKED' }, 401) : undefined)
      await f.service.getProfile()
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { authenticated: false, expiredNotice: null, pendingTwoFactor: expect.objectContaining({ expiresAt: expect.any(String) }) } })
      f.server.setRule(() => undefined)
      await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({ ok: true, data: { authenticated: true } })
      expect(f.server.user(7).password).toBe('new-password-1')
    })

    it('says the original password is gone however the two-factor step ends', async () => {
      const ended = { customerMessage: expect.stringContaining('原密码已失效') }
      const waiting = async () => {
        const f = fixture()
        f.server.user(7).twoFactor = true
        await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'needs-two-factor' } })
        return f
      }
      const left = await waiting()
      await expect(left.adapter.service.cancelTwoFactorLogin()).resolves.toMatchObject({ ok: true, data: ended })
      await expect(left.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({ ok: false, error: { code: 'TWO_FACTOR_EXPIRED', ...ended } })
      // 同一个链接再提交一次接着用那串临时密码，不再去换。
      await expect(left.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: true, data: { status: 'needs-two-factor' } })
      await expect(left.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({ ok: true })
      expect(left.server.count('POST /api/user/reset')).toBe(1)

      const unsaved = await waiting()
      unsaved.failVaultWrites(true)
      await expect(unsaved.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({ ok: false, error: ended })

      const typo = await waiting()
      const wrong = await typo.service.submitTwoFactorCode({ twoFactorCode: '000000' })
      expect(wrong).toMatchObject({ ok: false, error: { code: 'TWO_FACTOR_INVALID_CODE' } })
      expect(JSON.stringify(wrong)).not.toContain('原密码')
    })

    it('answers a second click on the code step without calling the first one expired', async () => {
      const f = fixture()
      f.server.user(7).twoFactor = true
      await f.service.resetPassword(resetInput)
      const [first, second] = await Promise.all([f.service.submitTwoFactorCode({ twoFactorCode: '123456' }), f.service.submitTwoFactorCode({ twoFactorCode: '123456' })])
      expect(first).toMatchObject({ ok: true, data: { authenticated: true } })
      expect(second).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    })

    it('does not ask for a used code again once only the new password was refused', async () => {
      const f = fixture()
      f.server.user(7).twoFactor = true
      f.server.setRule((path, body) => {
        if (path === '/api/user/self' && body.password !== undefined) return 'lose-reply'
        return path === '/api/user/login' && body.password === 'new-password-1' ? 'never-sent' : undefined
      })
      await f.service.resetPassword(resetInput)
      await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({ ok: false, error: { code: 'PASSWORD_CHANGE_UNCONFIRMED' } })
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { pendingTwoFactor: null } })
    })

    it('never points back to the original password once the link has been used', async () => {
      const f = fixture()
      f.server.setRule((path, body) => path === '/api/user/self' && body.password !== undefined ? fail('no') : undefined)
      await f.service.resetPassword(resetInput)
      f.server.setRule((path, body) => path === '/api/user/self' && body.password !== undefined ? 'lose-reply' : undefined)
      const unknown = await f.service.changePassword({ useResetTemporaryCredential: true, newPassword: 'new-password-1' })
      expect(unknown).toMatchObject({ ok: false, error: { code: 'PASSWORD_CHANGE_UNCONFIRMED' } })
      expect(JSON.stringify(unknown)).not.toContain('原密码')

      const switched = fixture()
      switched.server.setRule(path => path === '/api/user/reset' ? 'network-changed' : undefined)
      await expect(switched.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: false, error: { retryable: false, customerMessage: expect.stringContaining('原密码可能已失效') } })
    })

    it('still counts the new password as missing after signing in with the temporary one', async () => {
      const f = fixture()
      f.server.setRule(path => path === '/api/user/login' ? 'never-sent' : undefined)
      await f.service.resetPassword(resetInput)
      f.server.setRule(() => undefined)
      await expect(f.service.login({ identifier: 'lin@example.com', loginPassword: 'Temp-Password-9' })).resolves.toMatchObject({ ok: true })
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { pendingNewPasswordSetup: true } })
      await expect(f.service.changePassword({ useResetTemporaryCredential: true, newPassword: 'new-password-1' })).resolves.toMatchObject({ ok: true })
    })

    it('forgets the old password remembered under the user name once it knows whose it is', async () => {
      const f = fixture()
      f.remembered.solov = { identifier: 'lin', password: 'old-password-1' }
      await f.service.resetPassword(resetInput)
      expect(f.remembered.solov).toBeUndefined()
      const other = fixture()
      other.remembered.solov = { identifier: 'chen', password: 'old-password-1' }
      await other.service.resetPassword(resetInput)
      expect(other.remembered.solov?.identifier).toBe('chen')
    })

    it('does not offer an old temporary password after a second reset got no answer', async () => {
      const f = fixture()
      f.server.setRule((path, body) => path === '/api/user/self' && body.password !== undefined ? fail('no') : undefined)
      await f.service.resetPassword(resetInput)
      f.server.setRule(path => path === '/api/user/reset' ? 'lose-reply' : undefined)
      await f.service.resetPassword({ ...resetInput, resetInput: 'f'.repeat(32) })
      await expect(f.adapter.service.copyResetTemporaryPassword()).resolves.toMatchObject({ ok: false })
    })

    it('runs one credential operation at a time', async () => {
      const f = fixture()
      const [first, second] = await Promise.all([f.service.resetPassword(resetInput), f.service.resetPassword(resetInput)])
      expect(first).toMatchObject({ ok: true, data: { status: 'signed-in' } })
      expect(second).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    })
  })

  describe('going back from the two-factor step', () => {
    it('forgets the waiting login and its password, signed out or not', async () => {
      const f = fixture()
      f.server.user(8).twoFactor = true
      const input = { identifier: 'chen@example.com', loginPassword: 'old-password-1', rememberLogin: true }
      const cancelled = { ok: true, data: { pendingTwoFactor: null } }
      await expect(f.service.login(input)).resolves.toMatchObject({ ok: true, data: { status: 'two-factor-required' } })
      // 没登录时，界面用现有的退出就能取消。
      await expect(f.service.logout()).resolves.toMatchObject({ ok: true, data: { loggedOut: true } })
      await expect(f.service.getSession()).resolves.toMatchObject({ ...cancelled, data: { ...cancelled.data, authenticated: false } })
      await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({ ok: false, error: { code: 'TWO_FACTOR_EXPIRED' } })
      await expect(f.service.logout()).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
      expect(f.remembered.solov).toBeUndefined()
    })

    it('leaves the signed-in account alone when adding another one is given up', async () => {
      const f = await signedIn()
      f.server.user(8).twoFactor = true
      await expect(f.service.login({ identifier: 'chen@example.com', loginPassword: 'old-password-1' })).resolves.toMatchObject({ ok: true, data: { status: 'two-factor-required' } })
      f.events.length = 0
      await expect(f.adapter.service.cancelTwoFactorLogin()).resolves.toEqual({ ok: true, data: { cancelled: true } })
      expect(f.events.map(event => event.type)).toEqual(['session-changed'])
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { authenticated: true, lease: { userId: 7 }, pendingTwoFactor: null } })
      await expect(f.service.submitTwoFactorCode({ twoFactorCode: '123456' })).resolves.toMatchObject({ ok: false, error: { code: 'TWO_FACTOR_EXPIRED' } })
      await expect(f.adapter.service.cancelTwoFactorLogin()).resolves.toEqual({ ok: true, data: { cancelled: true } })
      expect(f.events).toHaveLength(1)
    })
  })

  describe('signing in again', () => {
    it('never adopts another account, with or without two-factor, even when the vault cannot be written', async () => {
      const f = await signedIn()
      for (const twoFactor of [false, true]) {
        f.server.user(8).twoFactor = twoFactor
        f.failVaultWrites(true)
        const first = await f.service.reauthenticate({ identifier: 'chen@example.com', loginPassword: 'old-password-1' })
        const result = twoFactor ? await f.service.submitTwoFactorCode({ twoFactorCode: '123456' }) : first
        expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
        f.failVaultWrites(false)
        await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { authenticated: true, lease: { userId: 7 }, pendingTwoFactor: null } })
        // 不采用的那次登录在服务端也退掉，不占登录名额。
        expect(f.server.count('POST /api/user/auth/logout')).toBe(twoFactor ? 2 : 1)
      }
      await expect(f.service.listSavedAccounts()).resolves.toMatchObject({ ok: true, data: [{ userId: 7 }] })
      await expect(f.service.reauthenticate({ loginPassword: 'old-password-1' })).resolves.toMatchObject({ ok: true, data: { status: 'authenticated' } })
    })
  })

  describe('changing the password', () => {
    it('keeps this device signed in and moves the remembered password along', async () => {
      const f = await signedIn()
      const result = await f.service.changePassword({ currentPassword: 'old-password-1', newPassword: 'new-password-1' })
      expect(result).toMatchObject({ ok: true, data: { changed: true, requiresRelogin: false } })
      expect(f.remembered.solov?.password).toBe('new-password-1')
      expectNoSecrets(result)
    })

    it('leaves everything alone when the current password is wrong or the new one is unusable', async () => {
      const f = await signedIn()
      await expect(f.service.changePassword({ currentPassword: 'nope-nope', newPassword: 'new-password-1' })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_CREDENTIALS' } })
      for (const newPassword of ['old-password-1', 'short', 'x'.repeat(21)]) {
        await expect(f.service.changePassword({ currentPassword: 'old-password-1', newPassword })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
      }
      expect(f.server.user(7).password).toBe('old-password-1')
      expect(f.remembered.solov?.password).toBe('old-password-1')
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { authenticated: true } })
    })

    it('does not claim either way when no answer came, and stops remembering a password that may be wrong', async () => {
      const f = await signedIn()
      f.server.setRule((path, body) => path === '/api/user/self' && body.password !== undefined ? 'lose-reply' : undefined)
      await expect(f.service.changePassword({ currentPassword: 'old-password-1', newPassword: 'new-password-1' })).resolves.toMatchObject({ ok: false, error: { code: 'PASSWORD_CHANGE_UNCONFIRMED' } })
      expect(f.remembered.solov).toBeUndefined()
    })

    it('signs a legacy account out after a change, and tells a refusal from silence', async () => {
      const f = fixture()
      await f.realm.login({ username: 'old@example.com', password: 'legacy-old-1', siteId: 'solov-api' })
      f.remembered['solov-api'] = { identifier: 'old@example.com', password: 'legacy-old-1' }
      const input = { currentPassword: 'legacy-old-1', newPassword: 'legacy-new-1' }
      f.legacyChange.mockRejectedValueOnce(new RealmAccountError('NETWORK'))
      await expect(f.service.changePassword(input)).resolves.toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', customerMessage: expect.stringContaining('核对当前密码') } })
      expect(f.remembered['solov-api']?.password).toBe('legacy-old-1')
      f.legacyChange.mockResolvedValueOnce({ changed: true })
      f.events.length = 0
      await expect(f.service.changePassword(input)).resolves.toMatchObject({ ok: true, data: { requiresRelogin: true } })
      expect(f.remembered['solov-api']?.password).toBe('legacy-new-1')
      expect(f.events[0]).toMatchObject({ type: 'session-expired', notice: { reason: 'passwordChanged' } })

      await f.realm.login({ username: 'old@example.com', password: 'legacy-new-1', siteId: 'solov-api' })
      f.legacyChange.mockRejectedValueOnce(new RealmAccountError('TIMEOUT'))
      await expect(f.service.changePassword(input)).resolves.toMatchObject({ ok: false, error: { code: 'PASSWORD_CHANGE_UNCONFIRMED' } })
      expect(f.remembered['solov-api']).toBeUndefined()
      await expect(f.service.listLoginDevices()).resolves.toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } })
      await expect(f.service.resetPassword(resetInput)).resolves.toMatchObject({ ok: false, error: { code: 'PASSWORD_RESET_UNSUPPORTED' } })
      await expect(f.service.register(registerInput)).resolves.toMatchObject({ ok: false, error: { code: 'REGISTRATION_DISABLED' } })
    })

    it('needs a signed-in account', async () => {
      const f = fixture()
      for (const call of [
        f.service.changePassword({ currentPassword: 'old-password-1', newPassword: 'new-password-1' }),
        f.service.getProfile(),
        f.service.updateDisplayName({ displayName: 'x' }),
        f.service.listLoginDevices(),
        f.service.revokeOtherLoginDevices(),
      ]) await expect(call).resolves.toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    })
  })

  describe('profile, devices and saved accounts', () => {
    it('shows and changes the display name', async () => {
      const f = await signedIn()
      await expect(f.service.getProfile()).resolves.toMatchObject({ ok: true, data: { userId: 7, displayName: '林', email: 'lin@example.com' } })
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { account: { displayName: '林' } } })
      f.events.length = 0
      await expect(f.service.updateDisplayName({ displayName: ' 小林 ' })).resolves.toMatchObject({ ok: true, data: { displayName: '小林', email: 'lin@example.com' } })
      expect(f.events.map(event => event.type)).toEqual(['session-changed', 'profile-changed', 'saved-accounts-changed'])
      await expect(f.service.updateDisplayName({ displayName: 'x'.repeat(21) })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
      expect(f.server.user(7)).toMatchObject({ displayName: '小林', username: 'lin' })
    })

    it('still reports a saved name when only the reload failed, and a failure when the save did', async () => {
      const f = await signedIn()
      f.server.setRule((path, body) => path === '/api/user/self' && body.display_name === undefined ? 'never-sent' : undefined)
      await expect(f.service.updateDisplayName({ displayName: '小林' })).resolves.toMatchObject({ ok: true, data: { displayName: '小林' } })
      f.server.setRule(path => path === '/api/user/self' ? 'never-sent' : undefined)
      await expect(f.service.updateDisplayName({ displayName: '大林' })).resolves.toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR' } })
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { account: { displayName: '小林' } } })
    })

    it('lists devices, signs others out, and treats signing out this one as leaving', async () => {
      const f = await signedIn()
      f.server.openSession(f.server.user(7))
      const listed = await f.service.listLoginDevices()
      if (!listed.ok) throw new Error('expected devices')
      expect(listed.data.map(device => device.current)).toEqual([true, false])
      await expect(f.service.revokeLoginDevice({ deviceSessionId: listed.data[1].deviceSessionId })).resolves.toMatchObject({ ok: true, data: { current: false } })
      await expect(f.service.revokeLoginDevice({ deviceSessionId: listed.data[1].deviceSessionId })).resolves.toMatchObject({ ok: false, error: { code: 'LOGIN_DEVICE_NOT_FOUND' } })
      await expect(f.service.revokeLoginDevice({ deviceSessionId: '../../../self' })).resolves.toMatchObject({ ok: false, error: { code: 'LOGIN_DEVICE_NOT_FOUND' } })
      f.server.openSession(f.server.user(7))
      await expect(f.service.revokeOtherLoginDevices()).resolves.toEqual({ ok: true, data: { revokedCount: 1 } })
      f.events.length = 0
      await expect(f.service.revokeLoginDevice({ deviceSessionId: listed.data[0].deviceSessionId })).resolves.toMatchObject({ ok: true, data: { current: true } })
      expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed'])
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { authenticated: false, expiredNotice: null } })
    })

    it('switches between saved accounts and keeps the current one when the target expired', async () => {
      const f = await signedIn()
      await f.service.login({ identifier: 'chen@example.com', loginPassword: 'old-password-1' })
      const lin = savedAccountId(origin, 7)
      const chen = savedAccountId(origin, 8)
      await expect(f.service.listSavedAccounts()).resolves.toMatchObject({ ok: true, data: expect.arrayContaining([
        expect.objectContaining({ savedAccountId: lin, isCurrent: false, sessionExpired: false }),
        expect.objectContaining({ savedAccountId: chen, isCurrent: true }),
      ]) })
      await expect(f.service.removeSavedAccount({ savedAccountId: chen })).resolves.toMatchObject({ ok: false, error: { code: 'ACTIVE_ACCOUNT_CANNOT_REMOVE' } })
      f.events.length = 0
      await expect(f.service.switchSavedAccount({ savedAccountId: lin })).resolves.toMatchObject({ ok: true, data: { lease: { userId: 7 } } })
      expect(f.events.map(event => event.type)).toEqual(['account-scope-reset', 'session-changed', 'saved-accounts-changed'])

      f.server.sessions.clear()
      await expect(f.service.switchSavedAccount({ savedAccountId: chen })).resolves.toMatchObject({ ok: false, error: { code: 'SAVED_ACCOUNT_EXPIRED' } })
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { authenticated: true, lease: { userId: 7 } } })
      await expect(f.service.listSavedAccounts()).resolves.toMatchObject({ ok: true, data: expect.arrayContaining([
        expect.objectContaining({ savedAccountId: chen, sessionExpired: true }),
      ]) })
      await expect(f.service.removeSavedAccount({ savedAccountId: chen })).resolves.toEqual({ ok: true, data: { removed: true } })
      for (const savedId of [chen, 'saved-1', 'f'.repeat(64)]) {
        await expect(f.service.switchSavedAccount({ savedAccountId: savedId })).resolves.toMatchObject({ ok: false, error: { code: 'SAVED_ACCOUNT_NOT_FOUND' } })
      }
    })

    it('can switch again after coming back online', async () => {
      const f = await signedIn()
      await f.service.login({ identifier: 'chen@example.com', loginPassword: 'old-password-1' })
      const lin = savedAccountId(origin, 7)
      f.server.setRule(() => 'never-sent')
      await expect(f.service.switchSavedAccount({ savedAccountId: lin })).resolves.toMatchObject({ ok: false, error: { code: 'NETWORK_ERROR', retryable: true } })
      await expect(f.service.getSession()).resolves.toMatchObject({ ok: true, data: { lease: { userId: 8 } } })
      f.server.setRule(() => undefined)
      await expect(f.service.switchSavedAccount({ savedAccountId: lin })).resolves.toMatchObject({ ok: true, data: { lease: { userId: 7 } } })
    })

    it('discards a profile that arrives after the account changed', async () => {
      const f = await signedIn()
      const pending = f.service.getProfile()
      await f.service.logout()
      await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    })
  })
})
