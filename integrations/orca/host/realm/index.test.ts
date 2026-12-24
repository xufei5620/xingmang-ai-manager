import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accountRestoreRetryDelaysMs } from '../../../../electron/account-restore-retry'
import { RuntimeLogStore } from '../../../../electron/runtime-log'
import { createOrcaRealm, type OrcaRealm, type OrcaRealmOptions } from './index'

// Keep the real account vault and protocol clients. Replace the OS keyring with
// opaque in-memory handles, and replace all credential file I/O with a map.
const storage = vi.hoisted(() => ({
  files: new Map<string, string>(),
  sealed: new Map<string, string>(),
}))
const network = vi.hoisted(() => ({
  fetch: vi.fn<typeof fetch>(),
  partition: vi.fn<(name: string) => void>(),
  resolve: vi.fn(async () => 'DIRECT'),
  reload: vi.fn(async () => undefined),
  proxy: vi.fn(async () => undefined),
}))
vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString(value: string) {
      const handle = `vault-fixture-${storage.sealed.size}`
      storage.sealed.set(handle, value)
      return Buffer.from(handle)
    },
    decryptString(value: Buffer) {
      const record = storage.sealed.get(value.toString())
      if (!record) throw new Error('Invalid fixture handle')
      return record
    },
  },
  get BrowserWindow() { throw new Error('No real window in account tests') },
  net: { isOnline: () => true, request: () => { throw new Error('Unexpected network transport') } },
  session: {
    get defaultSession() { throw new Error('Account traffic must never touch the workbench session') },
    fromPartition(name: string) {
      network.partition(name)
      return { fetch: network.fetch, resolveProxy: network.resolve, forceReloadProxyConfig: network.reload, setProxy: network.proxy }
    },
  },
}))
vi.mock('../../../../electron/manual-redirect-fetch', () => ({
  createManualRedirectFetch: (fetchImpl: typeof fetch) => fetchImpl,
}))
vi.mock('../../../../electron/runtime-log', () => ({
  RuntimeLogStore: class {
    log = vi.fn()
    exception = vi.fn()
  },
}))
vi.mock('../../../../electron/app-settings', () => ({
  AppSettingsStore: class {
    read() { return { relayEndpointIds: { solov: 'direct', 'solov-api': 'primary' } } }
  },
}))
vi.mock('../../../../electron/relay-route-controller', async (original) => ({
  ...await original<typeof import('../../../../electron/relay-route-controller')>(),
  createRelayRouteConclusionStore: () => ({
    readConclusions: () => ({ lines: {}, changes: {} }),
    writeConclusions: vi.fn(async () => undefined),
  }),
}))
vi.mock('../../../../electron/safe-local-data', () => ({
  ensureSafeDataDirectory: vi.fn(),
  readSafeUtf8File: async (file: string) => storage.files.get(file) ?? null,
  writeAtomicSafeUtf8File: async (file: string, payload: string) => { storage.files.set(file, payload) },
}))

const active: OrcaRealm[] = []
const session = vi.fn<OrcaRealmOptions['onSessionChanged']>()
const dataDir = path.resolve('orca-realm-mock')
const user = { id: 7, username: 'fixture', group: 'default', role: 1, quota: 1_000_000, used_quota: 100 }
const credentials = { username: 'fixture', password: 'fixture-password' }

async function start(options: Partial<OrcaRealmOptions> = {}) {
  const runtimeLog = new RuntimeLogStore({ directory: dataDir, appName: 'fixture', appVersion: '0', packaged: false })
  const realm = await createOrcaRealm({ dataDir, runtimeLog, onSessionChanged: session, ...options })
  active.push(realm)
  return realm
}

function reply(data: unknown, cookie = false) {
  return Response.json({ success: true, message: '', data }, cookie
    ? { headers: { 'set-cookie': 'refresh_token=fixture-cookie; Path=/; HttpOnly' } } : undefined)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', () => { throw new Error('No global fetch in account tests') })
  storage.files.clear()
  storage.sealed.clear()
  network.fetch.mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.origin !== 'https://xm-direct.solov.cc') throw new Error('Unexpected account origin')
    switch (url.pathname) {
      case '/api/user/login':
      case '/api/user/login/2fa': return reply({ access_token: 'fixture-access', access_expires_at: null, user }, true)
      case '/api/user/auth/refresh': return reply({ access_token: 'fixture-access-2' }, true)
      case '/api/user/auth/logout': return reply(null)
      case '/api/user/self': return reply(user)
      case '/api/user-agreement':
      case '/api/privacy-policy': return reply('Public policy fixture')
      case '/api/status': return reply({ quota_per_unit: 250_000, quota_display_type: 'USD', usd_exchange_rate: 1 })
      case '/api/log/self': return reply({ page: 1, page_size: 20, total: 1,
        items: [{ id: 1, created_at: 1_700_000_100, type: 2, model_name: 'fixture', quota: 100, request_id: 'req-1' }] })
      case '/api/user/amount': return Response.json({ message: 'success', data: '8.80', url: '' })
      case '/api/user/pay': return Response.json({ message: 'success', url: 'https://pay.example.test/submit',
        data: { out_trade_no: 'trade-7', type: 'alipay', sign: 'fixture-signature' } })
      default: throw new Error('Unexpected request in account fixture')
    }
  })
})

afterEach(() => {
  for (const realm of active.splice(0)) realm.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Orca account host', () => {
  it('uses only in-memory partitions and never sends a password to the other package', async () => {
    const xm = await start()
    const history = await start({ packageSite: 'api' })
    expect(xm.realmAccounts.getSiteId()).toBe('solov')
    expect(history.realmAccounts.getSiteId()).toBe('solov-api')
    await expect(xm.realmAccounts.login({ ...credentials, siteId: 'solov-api' })).rejects.toMatchObject({ code: 'OTHER_PACKAGE' })
    await expect(history.realmAccounts.login({ ...credentials, siteId: 'solov' })).rejects.toMatchObject({ code: 'OTHER_PACKAGE' })
    await xm.routes.resolveProxy('https://example.test')
    await history.routes.reloadProxyConfig()
    expect(network.resolve).toHaveBeenCalledOnce()
    expect(network.reload).toHaveBeenCalledOnce()
    const names = network.partition.mock.calls.map(([name]) => name)
    expect(names.length).toBeGreaterThanOrEqual(2)
    expect(names.every((name) => name.length > 0 && !name.startsWith('persist:'))).toBe(true)
    expect(new Set(names).size).toBe(names.length)
    expect(network.fetch).not.toHaveBeenCalled()
  })

  it('keeps the challenge, cookies and access token out of events and uses the account billing APIs', async () => {
    const host = await start()
    await expect(host.restore()).resolves.toBe(false)
    network.fetch.mockResolvedValueOnce(reply({ require_2fa: true, flow_token: 'fixture-flow' }))
    await expect(host.realmAccounts.login(credentials)).rejects.toThrow('双重验证')
    expect(host.accountService.getSessionState().authenticated).toBe(false)
    await host.realmAccounts.completeTwoFactorLogin('123456')
    expect(JSON.parse(String(network.fetch.mock.calls[1][1]?.body))).toEqual({ code: '123456', flow_token: 'fixture-flow' })
    await expect(host.accountWork.run(() => host.accountService.getBalance())).resolves.toMatchObject({ displayAmount: 4 })
    await expect(host.accountService.getUsage({ recordsOnly: true })).resolves.toMatchObject({ records: [{ requestId: 'req-1' }] })
    await expect(host.accountService.quoteTopupAmount({ amount: 10 })).resolves.toMatchObject({ payableAmount: 8.8 })
    await expect(host.accountService.createTopupPayment({ amount: 10, paymentMethod: 'alipay' }))
      .resolves.toMatchObject({ tradeNo: 'trade-7', method: 'POST' })
    expect(session).toHaveBeenCalledWith(expect.objectContaining({ authenticated: true, siteId: 'solov', realmId: 'xm-account' }))
    expect(JSON.stringify(session.mock.calls)).not.toMatch(/fixture-(?:access|password|flow|cookie|signature)/)
    expect(host.credentialPersistence).toBe('durable')
    expect([...storage.files.keys()]).toEqual([path.join(dataDir, 'realm-accounts-v2.dat')])
    const [opaque] = storage.files.values()
    const payload = storage.sealed.get(Buffer.from(opaque, 'base64').toString())
    expect(payload).toContain('refresh_token=fixture-cookie')
    expect(payload).not.toMatch(/fixture-(?:access|password|flow|signature)/)
  })

  it('authenticates a history account only via its own endpoint', async () => {
    const history = await start({ packageSite: 'api' })
    const profile = { id: 7, username: 'history', email: 'history@example.test', balance: 1, status: 'active' }
    network.fetch.mockResolvedValueOnce(Response.json({ code: 0, message: 'success', data: {
      access_token: 'fixture-history', refresh_token: 'fixture-refresh', token_type: 'Bearer', user: profile,
    } })).mockResolvedValueOnce(Response.json({ code: 0, message: 'success', data: profile }))
    await history.realmAccounts.login({ username: 'history@example.test', password: 'fixture-password' })
    expect(network.fetch.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.solov.cc/api/v1/auth/login',
      'https://api.solov.cc/api/v1/user/profile',
    ])
    expect(session).toHaveBeenCalledWith(expect.objectContaining({ siteId: 'solov-api', realmId: 'api-account', authenticated: true }))
    expect(JSON.stringify(session.mock.calls)).not.toMatch(/fixture-(?:history|password|refresh)/)
  })

  it('allows only unauthenticated legal documents from the other site in the history package', async () => {
    const history = await start({ packageSite: 'api' })
    const legal = history.realmAccounts.getPublicClient('solov')
    for (const kind of ['user-agreement', 'privacy-policy'] as const) {
      await expect(legal.getLegalDocument(kind)).resolves.toMatchObject({ kind, markdown: 'Public policy fixture' })
    }
    await expect(Promise.resolve().then(() => legal.login(credentials))).rejects.toMatchObject({ code: 'OTHER_PACKAGE' })
    await expect(Promise.resolve().then(() => legal.sendEmailVerification('fixture@example.test'))).rejects.toMatchObject({ code: 'OTHER_PACKAGE' })
    await expect(Promise.resolve().then(() => legal.getStatus())).rejects.toMatchObject({ code: 'OTHER_PACKAGE' })
    expect(network.fetch).toHaveBeenCalledTimes(2)
    for (const [, init] of network.fetch.mock.calls) {
      expect(init?.method).toBe('GET')
      expect(init?.credentials).toBe('omit')
      const headers = new Headers(init?.headers)
      for (const name of ['authorization', 'cookie', 'new-api-user']) expect(headers.has(name)).toBe(false)
    }
    expect(history.realmAccounts.getSiteId()).toBe('solov-api')
    expect(session).not.toHaveBeenCalled()
  })

  it('restores only the matching realm once, including when callers await startup concurrently', async () => {
    const first = await start()
    await first.realmAccounts.login(credentials)
    first.dispose()
    network.fetch.mockClear()
    const history = await start({ packageSite: 'api' })
    await expect(history.restore()).resolves.toBe(false)
    expect(await history.realmAccounts.listSavedAccounts()).toEqual([])
    expect(network.fetch).not.toHaveBeenCalled()
    const next = await start()
    await expect(Promise.all([next.restore(), next.restore(), next.accountSessionReady])).resolves.toEqual([true, true, undefined])
    expect(network.fetch.mock.calls.filter(([url]) => String(url).endsWith('/auth/refresh'))).toHaveLength(1)
    expect(next.accountService.getSessionState().account?.userId).toBe(7)
  })

  it('preserves the saved login during maintenance, retries it and cancels further retries on dispose', async () => {
    const first = await start()
    await first.realmAccounts.login(credentials)
    first.dispose()
    vi.useFakeTimers()
    const maintenance = () => Response.json({ success: false, message: '系统维护中' }, { status: 503 })
    network.fetch.mockResolvedValueOnce(maintenance())
    const waiting = await start()
    await expect(waiting.restore()).resolves.toBe(false)
    expect(waiting.realmAccounts.stalledAccount()).toEqual({ siteId: 'solov', userId: 7 })
    await vi.advanceTimersByTimeAsync(accountRestoreRetryDelaysMs[0])
    expect(waiting.accountService.getSessionState().account?.userId).toBe(7)
    expect(waiting.realmAccounts.stalledAccount()).toBeNull()
    waiting.dispose()

    network.fetch.mockResolvedValueOnce(maintenance())
    const closed = await start()
    await expect(closed.restore()).resolves.toBe(false)
    expect(closed.realmAccounts.stalledAccount()).not.toBeNull()
    closed.dispose()
    network.fetch.mockClear()
    await vi.advanceTimersByTimeAsync(accountRestoreRetryDelaysMs[0])
    await expect(closed.routes.sessionFetch('https://example.test')).rejects.toThrow()
    expect(network.fetch).not.toHaveBeenCalled()
  })

  it('invalidates queued and in-flight work before a sign-out and detaches the old payment owner', async () => {
    const beforeChange = vi.fn(async () => undefined)
    const host = await start({ onBeforeAccountChange: beforeChange })
    await host.realmAccounts.login(credentials)
    const suspend = vi.spyOn(host.paymentWindow, 'suspend')
    const resume = vi.spyOn(host.paymentWindow, 'resume')
    const queued = host.accountWork.queue()
    let release!: () => void
    const running = host.accountWork.run(() => new Promise<void>((resolve) => { release = resolve }))
    const stale = expect(running).rejects.toThrow('账号刚刚切换')
    const aborted = new Promise<void>((resolve) => queued.signal.addEventListener('abort', () => resolve(), { once: true }))
    const signOut = host.realmAccounts.logout()
    await aborted
    expect(suspend).toHaveBeenCalledWith('solov:7')
    expect(beforeChange).toHaveBeenCalledTimes(2)
    expect(resume).not.toHaveBeenCalled()
    release()
    await Promise.all([stale, signOut])
    expect(resume).toHaveBeenCalledWith(null)
    expect(host.accountService.getSessionState().authenticated).toBe(false)
    host.dispose()
    expect(() => host.accountWork.queue()).toThrow()
  })
})
