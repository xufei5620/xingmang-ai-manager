import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activeProviderIds, type ActiveProviderId, type ProviderId } from './catalog'
import type { NativeConfigSummary } from './config-files'
import { inheritedKeyExpiredMessage } from './account-key-quota'
import { createAccountToolSetup, networkRetryDelaysMs, templateRetryIntervalMs, templateRetryLimit, type AccountToolSetupPorts } from './account-tool-setup-service'
import type { AppConfigSummary, SystemSnapshot } from './system-service'

const offline = 'net::ERR_INTERNET_DISCONNECTED'

function summary(ownership: NativeConfigSummary['configurationOwnership']): NativeConfigSummary {
  const configured = ownership !== 'missing'
  return {
    baseUrl: 'https://xm.solov.cc', actualBaseUrl: configured ? 'https://xm.solov.cc' : '', matchesRelay: configured,
    hasApiKey: configured, exists: configured, model: configured ? 'm' : '', files: [], configurationOwnership: ownership,
  } as unknown as NativeConfigSummary
}

/** 配置里还是星芒自动签的旧那把，账号里已经换成新的。 */
function replaced(): NativeConfigSummary {
  return { ...summary('account'), configurationKeyReplaced: true }
}

function fixture() {
  const configs = Object.fromEntries(activeProviderIds.map((id) => [id, summary('missing')])) as Record<ActiveProviderId, NativeConfigSummary>
  const installed = new Set<ProviderId>(['claude', 'codex'])
  const state = { scope: 'a' as string | null, person: undefined as string | null | undefined, synced: { failed: [] } as Awaited<ReturnType<AccountToolSetupPorts['syncKeys']>> }
  const official: ProviderId[] = []
  const written: string[] = []
  const configure = vi.fn<AccountToolSetupPorts['configure']>(async ({ provider }, assertCurrent) => {
    assertCurrent()
    configs[provider] = summary('account')
    written.push(`${state.scope}:${provider}`)
    return { configured: [provider], failed: [] }
  })
  const ports: AccountToolSetupPorts = {
    account: () => state.scope ? { scope: state.scope } : null,
    // 没单独设的，按标识的头一个字当是谁。
    person: () => state.person !== undefined ? state.person : state.scope?.[0] ?? null,
    readConfig: vi.fn(async () => ({ workspace: '', providers: { ...configs } }) as unknown as AppConfigSummary),
    syncKeys: vi.fn(async () => state.synced),
    configure,
    fillTemplates: vi.fn(async () => ({ filled: [] })),
  }
  const scanSystem = vi.fn(async () => ({
    clis: Object.fromEntries(activeProviderIds.map((id) => [id, { installed: installed.has(id) }])),
  }) as unknown as SystemSnapshot)
  const setup = createAccountToolSetup({ scanSystem, officialProviders: () => official })
  return { official, configs, installed, state, written, configure, ports, setup }
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

describe('account tool setup service', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it.each(['codex', 'claude'] as const)('rechecks a repaired %s source without writing or replacing the customer choice', async (id) => {
    const f = fixture()
    f.configs[id] = { ...summary('manual'), model: '' }
    f.configs[id === 'claude' ? 'codex' : 'claude'] = summary('manual')
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(await f.setup.whenReady(id)).toMatchObject({ status: 'needs-attention', action: 'switch-source' })
    const before = vi.mocked(f.ports.readConfig).mock.calls.length
    f.configs[id] = { ...summary('manual'), model: 'my-choice' }
    expect(await f.setup.whenReady(id)).toEqual({ status: 'ready' })
    expect(f.ports.readConfig).toHaveBeenCalledTimes(before + 1)
    expect(f.configure).not.toHaveBeenCalled()
    expect(f.configs[id].model).toBe('my-choice')
    f.configs[id] = { ...summary('manual'), configReadFailed: true }
    expect(await f.setup.whenReady(id)).toMatchObject({ status: 'needs-attention', blockLaunch: true })
    f.setup.dispose()
  })

  it('keeps an expired key blocked even when the old configuration still looks usable', async () => {
    const f = fixture()
    f.configs.codex = summary('account')
    f.configure.mockImplementation(async ({ provider }) => ({ configured: [], failed: [{ provider, message: inheritedKeyExpiredMessage }] }))
    f.state.scope = null
    f.setup.bind(f.ports)
    f.setup.start()
    f.state.scope = 'a'
    f.setup.accountChanged()
    await settle()
    expect(await f.setup.whenReady('codex')).toMatchObject({ status: 'needs-attention', action: 'confirm-key' })
    f.setup.dispose()
  })

  it('leaves an unreadable Grok alone while configuring the other installed tools and can retry it', async () => {
    const f = fixture()
    f.installed.add('grok')
    f.configs.grok = { ...summary('missing'), configReadFailed: true, configurationOwnership: 'unknown' }
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(f.written.sort()).toEqual(['a:claude', 'a:codex'])
    expect(await f.setup.whenReady('grok')).toMatchObject({ status: 'needs-attention', reason: expect.stringContaining('读取'), action: 'retry' })
    f.configs.grok = summary('missing')
    await f.setup.retry('grok')
    expect(f.written).toEqual(['a:claude', 'a:codex', 'a:grok'])
    f.official.push('grok')
    f.configs.grok = { ...summary('account'), configReadFailed: true }
    expect(await f.setup.whenReady('grok')).toMatchObject({ status: 'needs-attention', action: 'retry' })
    f.setup.dispose()
  })

  it.each([true, false])('does not mark a damaged Grok ready or try to replace it on login (official %s)', async (official) => {
    const f = fixture()
    f.installed.add('grok')
    if (official) f.official.push('grok')
    f.configs.grok = { ...summary('missing'), exists: true, configBroken: true, grokLoginMode: official ? 'oidc' : null }
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(f.written).not.toContain('a:grok')
    expect(await f.setup.whenReady('grok')).toMatchObject({ status: 'needs-attention', reason: expect.stringMatching(/配置.*账号来源/), action: 'switch-source' })
    f.configs.grok = summary('account')
    expect(await f.setup.whenReady('grok')).toEqual({ status: 'ready' })
    f.setup.dispose()
  })

  it('stays silent until the new interface starts it', async () => {
    const f = fixture()
    f.setup.bind(f.ports)
    f.setup.toolInstalled('claude')
    await settle()
    expect(f.ports.syncKeys).not.toHaveBeenCalled()
    f.setup.start()
    await settle()
    expect(f.written).toEqual(['a:codex', 'a:claude'].sort((l, r) => activeProviderIds.indexOf(l.slice(2) as ActiveProviderId) - activeProviderIds.indexOf(r.slice(2) as ActiveProviderId)))
    expect(f.setup.states()).toMatchObject({ claude: { kind: 'ready' }, codex: { kind: 'ready' }, grok: { kind: 'not-installed' } })
  })

  it('rewrites nothing that is already connected when the app starts, and still fills in the settings', async () => {
    const f = fixture()
    f.installed.add('grok')
    for (const id of activeProviderIds) f.configs[id] = summary('account')
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(f.ports.syncKeys).toHaveBeenCalledTimes(1)
    expect(f.configure).not.toHaveBeenCalled()
    expect(f.ports.fillTemplates).toHaveBeenCalledTimes(1)
  })

  it('connects only what is missing when the app starts, also when signing back in had to wait for the network', async () => {
    const f = fixture()
    f.configs.claude = summary('account')
    f.state.scope = null
    f.state.person = 'a'
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(f.ports.syncKeys).not.toHaveBeenCalled()
    f.state.scope = 'a1'
    f.setup.accountChanged()
    await settle()
    expect(f.written).toEqual(['a1:codex'])
  })

  it('leaves connected tools alone when the same person merely got a new session, such as after a wrong password', async () => {
    const f = fixture()
    for (const id of activeProviderIds) f.configs[id] = summary('account')
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    const person = vi.spyOn(f.ports, 'person').mockReturnValue(undefined)
    f.state.scope = null
    f.setup.accountChanged()
    person.mockRestore()
    f.state.scope = 'a2'
    f.setup.accountChanged()
    await settle()
    expect(f.configure).not.toHaveBeenCalled()
  })

  it('writes the connected tools again after a real sign-in, for someone else or after signing out', async () => {
    const f = fixture()
    f.configs.claude = summary('account')
    f.configs.codex = summary('account')
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    f.state.scope = 'b1'
    f.setup.accountChanged()
    await settle()
    expect([...f.written].sort()).toEqual(['b1:claude', 'b1:codex'])
    f.written.length = 0
    f.state.scope = null
    f.setup.accountChanged()
    f.state.scope = 'b2'
    f.setup.accountChanged()
    await settle()
    expect([...f.written].sort()).toEqual(['b2:claude', 'b2:codex'])
  })

  it('notices a sign-out that was first reported while the switch was still running', async () => {
    const f = fixture()
    f.configs.claude = summary('account')
    f.configs.codex = summary('account')
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    const person = vi.spyOn(f.ports, 'person').mockReturnValue(undefined)
    f.state.scope = null
    f.setup.accountChanged()
    person.mockRestore()
    f.setup.accountChanged()
    f.state.scope = 'a2'
    f.setup.accountChanged()
    await settle()
    expect([...f.written].sort()).toEqual(['a2:claude', 'a2:codex'])
  })

  it('finishes a sign-in round that a new session cut short', async () => {
    const f = fixture()
    f.configs.claude = summary('account')
    f.configs.codex = summary('account')
    f.state.scope = null
    f.setup.bind(f.ports)
    f.setup.start()
    f.state.scope = 'a1'
    f.setup.accountChanged()
    f.state.scope = 'a2'
    f.setup.accountChanged()
    await settle()
    expect([...f.written].sort()).toEqual(['a2:claude', 'a2:codex'])
    f.written.length = 0
    f.state.scope = 'a3'
    f.setup.accountChanged()
    await settle()
    expect(f.written).toEqual([])
  })

  it('keeps a customer configuration and still reports it usable', async () => {
    const f = fixture()
    f.configs.claude = summary('manual')
    f.configs.codex = summary('unknown')
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    await f.setup.retry('claude')
    expect(f.configure).not.toHaveBeenCalled()
    expect(await f.setup.whenReady('claude')).toEqual({ status: 'ready' })
    expect(await f.setup.whenReady('codex')).toEqual({ status: 'ready' })
  })

  it('writes nothing more for the previous account once it changed', async () => {
    const f = fixture()
    let release = (): void => undefined
    f.configure.mockImplementationOnce(async ({ provider }, assertCurrent) => {
      await new Promise<void>((resolve) => { release = resolve })
      assertCurrent()
      f.written.push(`late:${provider}`)
      return { configured: [provider], failed: [] }
    })
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    f.state.scope = 'b'
    f.setup.accountChanged()
    release()
    await settle()
    expect(f.written).toHaveLength(2)
    expect(f.written.every((entry) => entry.startsWith('b:'))).toBe(true)
  })

  it('stops after sign-out and after the customer cancels', async () => {
    const f = fixture()
    let release = (): void => undefined
    vi.mocked(f.ports.syncKeys).mockImplementation(async () => {
      await new Promise<void>((resolve) => { release = resolve })
      return { failed: [] }
    })
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    f.setup.cancel()
    release()
    await settle()
    expect(f.configure).not.toHaveBeenCalled()
    expect(f.setup.states().claude).toMatchObject({ kind: 'needs-attention', action: 'retry' })
    void f.setup.retry()
    await settle()
    f.state.scope = null
    f.setup.accountChanged()
    release()
    await settle()
    expect(f.configure).not.toHaveBeenCalled()
    expect(await f.setup.whenReady('claude')).toMatchObject({ status: 'needs-attention' })
  })

  it('finishes the round when an account change did not go through', async () => {
    const f = fixture()
    vi.mocked(f.ports.syncKeys).mockImplementationOnce(async () => {
      f.state.scope = null
      return { failed: [] }
    })
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(f.configure).not.toHaveBeenCalled()
    f.state.scope = 'a'
    await vi.advanceTimersByTimeAsync(3_000)
    expect(f.written).toHaveLength(2)
  })

  it('writes only the tool that was just installed and tells when it is ready', async () => {
    const f = fixture()
    f.installed.clear()
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    f.installed.add('grok')
    f.setup.toolInstalled('grok')
    expect(await f.setup.whenReady('grok')).toEqual({ status: 'ready' })
    expect(f.written).toEqual(['a:grok'])
  })

  it('leaves a reason, then writes by itself once the network is back', async () => {
    const f = fixture()
    f.configure.mockImplementation(async ({ provider }) => ({ configured: [], failed: [{ provider, message: offline }] }))
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(f.setup.states().claude).toMatchObject({ kind: 'needs-attention', action: 'retry', reason: expect.stringContaining('网络') })
    f.configure.mockClear()
    f.setup.networkRecovered()
    f.setup.networkRecovered()
    await settle()
    expect(f.configure).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(networkRetryDelaysMs[1])
    expect(f.configure).toHaveBeenCalledTimes(4)
  })

  it('stops retrying the network on its own after a fixed number of rounds', async () => {
    const f = fixture()
    vi.mocked(f.ports.syncKeys).mockRejectedValue(new Error(offline))
    f.configure.mockImplementation(async ({ provider }) => ({ configured: [], failed: [{ provider, message: offline }] }))
    f.setup.bind(f.ports)
    f.setup.start()
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
    expect(f.ports.syncKeys).toHaveBeenCalledTimes(1 + networkRetryDelaysMs.length)
  })

  it('does not wait for the network when something else failed', async () => {
    const f = fixture()
    f.configure.mockImplementation(async ({ provider }) => ({ configured: [], failed: [{ provider, message: '写入失败' }] }))
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    f.configure.mockClear()
    f.setup.networkRecovered()
    await settle()
    expect(f.configure).not.toHaveBeenCalled()
  })

  it('switches a connected tool after a subscription change or a revoked key', async () => {
    const f = fixture()
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    f.configure.mockClear()
    f.configs.codex = replaced()
    f.setup.subscriptionChanged()
    await settle()
    expect(f.configure.mock.calls.map(([request]) => request.provider)).toEqual(['codex'])
    f.configs.claude = replaced()
    f.setup.keyRevoked('claude')
    await settle()
    expect(f.configure.mock.calls.map(([request]) => request.provider)).toEqual(['codex', 'claude'])
  })

  it('moves a connected tool to the subscription key, and touches neither a customer key nor an official account', async () => {
    const f = fixture()
    f.installed.add('grok')
    f.configs.claude = summary('account')
    f.configs.codex = summary('manual')
    f.configs.grok = summary('account')
    f.official.push('grok')
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(f.written).toEqual([])
    f.configs.claude = replaced()
    f.configs.codex = { ...replaced(), configurationOwnership: 'manual' }
    f.configs.grok = replaced()
    f.setup.subscriptionChanged()
    await settle()
    expect(f.written).toEqual(['a:claude'])
  })

  it('keeps the account key the customer picked when the subscription changes or the automatic key is revoked', async () => {
    const f = fixture()
    f.configs.claude = summary('account')
    f.configs.codex = summary('account')
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    // 自动那把换了分组，配置里却是客户在密钥页挑的另一把：不在被换掉的名单里。
    f.setup.subscriptionChanged()
    f.setup.keyRevoked('codex')
    await settle()
    expect(f.written).toEqual([])
    expect(f.setup.states()).toMatchObject({ claude: { kind: 'ready' }, codex: { kind: 'ready' } })
  })

  it('writes on the next try what failed the first time or was installed later, and nothing that is connected', async () => {
    const f = fixture()
    f.configs.codex = summary('account')
    f.configure.mockResolvedValueOnce({ configured: [], failed: [{ provider: 'claude', message: 'EBUSY: resource busy or locked' }] })
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(await f.setup.whenReady('claude')).toMatchObject({ status: 'needs-attention', action: 'retry' })
    await f.setup.retry('claude')
    expect(await f.setup.whenReady('claude')).toEqual({ status: 'ready' })
    f.installed.add('grok')
    expect(await f.setup.whenReady('grok')).toMatchObject({ status: 'needs-attention', action: 'retry' })
    await f.setup.retry('grok')
    expect(await f.setup.whenReady('grok')).toEqual({ status: 'ready' })
    await f.setup.retry('codex')
    expect(f.written).toEqual(['a:claude', 'a:grok'])
  })

  it('replaces an expired key only after the customer confirms', async () => {
    const f = fixture()
    f.configs.claude = summary('account')
    f.configure.mockImplementation(async ({ provider, confirmExpiredReplacement }) => confirmExpiredReplacement
      ? { configured: [provider], failed: [] } : { configured: [], failed: [{ provider, message: inheritedKeyExpiredMessage }] })
    f.state.scope = null
    f.setup.bind(f.ports)
    f.setup.start()
    f.state.scope = 'a'
    f.setup.accountChanged()
    await settle()
    await expect(f.setup.confirmReplacement('grok')).rejects.toThrow('没有待确认')
    expect(f.setup.states().claude).toMatchObject({ action: 'confirm-key' })
    vi.mocked(f.ports.syncKeys).mockClear()
    await f.setup.confirmReplacement('claude')
    expect(f.ports.syncKeys).not.toHaveBeenCalled()
    expect(f.setup.states().claude).toEqual({ kind: 'ready' })
  })

  it('writes nothing while the account is still uncertain', async () => {
    const f = fixture()
    vi.mocked(f.ports.readConfig).mockImplementation(async () => ({ workspace: '', providers: f.configs, ownershipPending: true }) as unknown as AppConfigSummary)
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(f.configure).not.toHaveBeenCalled()
  })

  it('retries missing recommended settings a limited number of times', async () => {
    const f = fixture()
    vi.mocked(f.ports.fillTemplates).mockResolvedValue({ filled: [], pending: ['codex'] })
    f.setup.bind(f.ports)
    f.setup.start()
    await settle()
    expect(f.ports.fillTemplates).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(templateRetryIntervalMs * (templateRetryLimit + 3))
    expect(vi.mocked(f.ports.fillTemplates).mock.calls.filter(([retry]) => retry)).toHaveLength(templateRetryLimit)
  })

  it('stops for good once the channel is taken away', async () => {
    const f = fixture()
    f.setup.bind(f.ports)
    f.setup.start()
    f.setup.bind(null)
    await settle()
    expect(f.written).toEqual([])
    f.setup.toolInstalled('claude')
    await settle()
    expect(f.written).toEqual([])
  })
})
