import { describe, expect, it, vi } from 'vitest'
import type { AntigravityProgress, AntigravityStatus, InstallProgress, NodeRuntimeInstallProgress } from '../../../../electron/ipc-contract'
import { installAccountGateMessages } from '../../../../electron/install-account-gate-copy'
import { platformCapabilitiesFor } from '../../../../electron/platform-capabilities'
import { relayProviderBaseUrls } from '../../../../electron/relay-sites'
import type { PanelApi } from '../../contract'
import { createPreviewApi } from '../../preview/fixtures'
import { account, fixture } from '../connect/fixtures.test-support'
import { createCliController } from './controller'

const windows = platformCapabilitiesFor('win32', 'x64')
const runtime = {
  installed: true, action: 'installed', version: '24', architecture: 'x64', method: 'msi', source: 'official',
  pathRefreshRequired: true, systemRestartRequired: false,
} as const

function events<T>() {
  const listeners = new Set<(event: T) => void>()
  return {
    listeners,
    subscribe(fn: (event: T) => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
    emit(event: T) { listeners.forEach((fn) => fn(event)) },
  }
}

function deferred<T>() {
  let resolve!: (result: T) => void
  let reject!: (cause: Error) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

function setup(capabilities = windows) {
  const data = fixture()
  const { session, system } = data
  const cli = events<InstallProgress>()
  const node = events<NodeRuntimeInstallProgress>()
  const agy = events<AntigravityProgress>()
  const anti: AntigravityStatus = { supported: true, cliInstalled: false, desktopInstalled: true, configured: false }
  const api: PanelApi = {
    ...createPreviewApi(), ...data.api,
    onInstallProgress: cli.subscribe,
    onNodeRuntimeInstallProgress: node.subscribe,
    onAntigravityInstallProgress: agy.subscribe,
    inspectAntigravity: vi.fn(async () => ({ ...anti })),
    switchAntigravitySource: vi.fn(async () => {
      anti.configured = true
      return { status: { ...anti }, message: '已配置' }
    }),
    installNodeRuntime: vi.fn(async () => {
      system.runtime.node.installed = system.runtime.npm.installed = true
      return runtime
    }),
    installCli: vi.fn<PanelApi['installCli']>(async (provider) => {
      system.clis[provider].installed = true
      system.clis[provider].version = '1.2.3'
    }),
    cancelCliInstall: vi.fn(async () => ({ cancelled: true, reason: null })),
    installAntigravity: vi.fn(async () => {
      anti.cliInstalled = true
      anti.configured = !anti.official
      return { status: { ...anti } }
    }),
  }
  const onInstalled = vi.fn()
  const controls = createCliController({ api, session, capabilities, onInstalled })
  async function mount() {
    const stop = controls.start()
    await vi.waitFor(() => expect(Object.values(controls.snapshot()).some((row) => row.pending)).toBe(false), { interval: 1 })
    return stop
  }
  return { ...data, ...controls, api, mount, onInstalled, cli, node, agy, anti }
}

describe('CLI onboarding inventory', () => {
  it.each(['getConfig', 'getSettings'] as const)('keeps each installation result when %s fails and only installs missing binaries', async (query) => {
    const panel = setup()
    const { api, system } = panel
    system.clis.codex.installed = system.desktopApps.codex.installed = true
    system.clis.codex.version = 'v1.2.3'
    system.clis.claude.detectionFailed = true
    vi.mocked(api[query]).mockRejectedValueOnce(new Error('fixture-secret'))
    const stop = await panel.mount()
    expect(panel.snapshot().codex).toMatchObject({
      installed: true, version: 'v1.2.3', canInstall: false, canConnect: false, codexDesktopStatus: 'blocked',
      preserveConfig: true, configUnknown: true, detail: expect.stringContaining('已安装，暂时无法确认配置'),
    })
    expect(panel.snapshot().claude?.installed).toBeUndefined()
    expect(panel.snapshot().claude?.error).toBeTruthy()
    expect(panel.snapshot().grok).toMatchObject({ installed: false, canInstall: true, preserveConfig: true })
    expect(JSON.stringify(panel.snapshot())).not.toContain('fixture-secret')
    await panel.run('codex', 'connect')
    await panel.run('codex', 'install')
    await panel.run('claude', 'install')
    await panel.run('grok', 'install')
    expect(api.installCli).toHaveBeenCalledExactlyOnceWith('grok')
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    await panel.refresh('codex')
    expect(panel.snapshot().codex).toMatchObject({ installed: true, canConnect: true })
    stop()
  })

  it('isolates missing provider details and rechecks configuration before connecting', async () => {
    const panel = setup()
    const { api, system, config } = panel
    system.clis.claude.installed = system.clis.grok.installed = true
    Reflect.deleteProperty(config.providers, 'claude')
    const stop = await panel.mount()
    expect(panel.snapshot().claude).toMatchObject({ installed: true, canConnect: false, configUnknown: true })
    expect(panel.snapshot().grok).toMatchObject({ installed: true, canConnect: true })
    vi.mocked(api.getConfig).mockRejectedValueOnce(new Error('fixture-secret'))
    await panel.run('grok', 'connect')
    expect(panel.snapshot().grok).toMatchObject({ installed: true, canConnect: false, configUnknown: true })
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    stop()
  })

  it('ignores a late configuration failure after a successful refresh', async () => {
    const panel = setup()
    const late = deferred<typeof panel.config>()
    panel.system.clis.codex.installed = panel.system.clis.claude.installed = true
    vi.mocked(panel.api.getConfig).mockReturnValueOnce(late.promise)
    const stop = panel.start()
    await panel.refresh('codex')
    late.reject(new Error('fixture-secret'))
    await vi.waitFor(() => expect(panel.snapshot().claude?.pending).toBe(false), { interval: 1 })
    expect(panel.snapshot().claude).toMatchObject({ installed: true, canConnect: false })
    expect(panel.snapshot().codex).toMatchObject({ installed: true, canConnect: true })
    stop()
  })

  it('keeps unrelated installations when a route check encounters an incomplete provider record', async () => {
    const panel = setup()
    const { config, system, api } = panel
    system.clis.codex.installed = system.clis.claude.installed = system.clis.grok.installed = true
    panel.owned('codex', { actualBaseUrl: relayProviderBaseUrls('solov', 'primary').codex })
    Reflect.deleteProperty(config.providers, 'claude')
    Reflect.deleteProperty(config.providers.grok, 'exists')
    const stop = await panel.mount()
    for (const id of ['codex', 'claude', 'grok'] as const) {
      expect(panel.snapshot()[id]).toMatchObject({ installed: true, canInstall: false })
    }
    await panel.run('grok', 'connect')
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    stop()
  })

  it('uses a single read-only scan, separate from the desktop SKUs, and ignores late reads', async () => {
    const panel = setup()
    const { api, system } = panel
    system.desktopApps.codex.installed = true
    const late = deferred<typeof system>()
    vi.mocked(api.scanSystem).mockReturnValueOnce(late.promise)
    const stop = panel.start()
    await panel.run('codex', 'install')
    expect(api.scanSystem).toHaveBeenCalledExactlyOnceWith()
    expect(api.getSettings).toHaveBeenCalledTimes(1)
    expect(api.getConfig).toHaveBeenCalledTimes(1)
    await panel.refresh('codex')
    expect(panel.snapshot().codex).toMatchObject({ installed: false, canInstall: true, needsNode: true })
    expect(panel.snapshot().antigravity).toMatchObject({ installed: false, canInstall: true })
    system.clis.codex.installed = true
    late.resolve(system)
    await vi.waitFor(() => expect(panel.snapshot().grok?.pending).toBe(false), { interval: 1 })
    expect(panel.snapshot().codex?.installed).toBe(false)
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(api.installCli).not.toHaveBeenCalled()
    expect(api.installNodeRuntime).not.toHaveBeenCalled()
    expect(api.installAntigravity).not.toHaveBeenCalled()
    stop()
  })

  it('blocks ambiguous probes, external installs and unavailable runtimes', async () => {
    const panel = setup({ ...windows, nodeRuntimeInstall: 'external', cliInstall: { ...windows.cliInstall, grok: 'external' } })
    const stop = await panel.mount()
    expect(panel.snapshot().claude).toMatchObject({ canInstall: false, detail: expect.stringContaining('Node.js') })
    expect(panel.snapshot().grok?.canInstall).toBe(false)
    panel.system.cachedAt = 'old'
    await panel.refresh()
    expect(panel.snapshot().codex?.installed).toBeUndefined()
    delete panel.system.cachedAt
    panel.system.clis.claude.detectionError = 'fixture-secret'
    panel.system.clis.grok.unrecognizedInstall = true
    panel.system.clis.codex.detectionFailed = true
    await panel.refresh()
    for (const id of ['claude', 'grok', 'codex'] as const) {
      expect(panel.snapshot()[id]?.error).toBeTruthy()
      await panel.run(id, 'install')
      await panel.run(id, 'connect')
    }
    expect(JSON.stringify(panel.snapshot())).not.toContain('fixture-secret')
    expect(panel.api.installCli).not.toHaveBeenCalled()
    expect(panel.api.configureManagedCliKeys).not.toHaveBeenCalled()
    stop()
  })

  it('reports separate desktop readiness only for a confirmed Codex desktop installation', async () => {
    const panel = setup()
    const { config, system } = panel
    system.desktopApps.codex.installed = true
    const stop = await panel.mount()
    expect(panel.snapshot().codex).toMatchObject({ installed: false, codexDesktopStatus: 'connect' })
    expect(panel.snapshot().claude?.codexDesktopStatus).toBeUndefined()
    panel.owned('codex')
    await panel.refresh('codex')
    expect(panel.snapshot().codex).toMatchObject({ installed: false, codexDesktopStatus: 'ready' })
    system.clis.codex.detectionFailed = true
    config.providers.codex.codexAuthMode = 'chatgpt'
    await panel.refresh('codex')
    expect(panel.snapshot().codex).toMatchObject({ error: expect.any(String), codexDesktopStatus: 'preserved' })
    config.ownershipPending = true
    await panel.refresh('codex')
    expect(panel.snapshot().codex?.codexDesktopStatus).toBe('blocked')
    system.desktopApps.codex.detectionFailed = true
    await panel.refresh('codex')
    expect(panel.snapshot().codex?.codexDesktopStatus).toBeUndefined()
    system.desktopApps.codex.detectionFailed = false
    system.cachedAt = 'old'
    await panel.refresh('codex')
    expect(panel.snapshot().codex?.codexDesktopStatus).toBeUndefined()
    delete system.cachedAt
    system.desktopApps.codex.installed = false
    system.clis.codex.detectionFailed = false
    system.clis.codex.installed = true
    await panel.refresh('codex')
    expect(panel.snapshot().codex?.codexDesktopStatus).toBeUndefined()
    stop()
  })

  it('preserves existing official, third party, uncertain and already healthy settings', async () => {
    const panel = setup()
    const { config, system, api } = panel
    for (const id of ['claude', 'codex', 'grok'] as const) system.clis[id].installed = true
    config.providers.claude.officialLoginPresent = true
    panel.owned('codex', { configurationOwnership: 'manual', configurationAccountMatched: true })
    config.providers.grok.grokLoginMode = 'oidc'
    const stop = await panel.mount()
    for (const id of ['claude', 'grok', 'codex'] as const) {
      expect(panel.snapshot()[id]).toMatchObject({ canConnect: false, canInstall: false, configured: false, preserveConfig: true })
      await panel.run(id, 'connect')
      await panel.run(id, 'install')
    }
    panel.owned('codex')
    config.ownershipPending = true
    await panel.refresh('codex')
    expect(panel.snapshot().codex?.canConnect).toBe(false)
    config.ownershipPending = false
    await panel.refresh('codex')
    expect(panel.snapshot().codex).toMatchObject({ configured: true, canConnect: false })
    await panel.run('codex', 'connect')
    expect(api.installCli).not.toHaveBeenCalled()
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    stop()
  })
})

describe('CLI onboarding actions', () => {
  it('requests a new confirmation before adding Node to a previously CLI-only install', async () => {
    const panel = setup()
    const { api, system } = panel
    system.runtime.node.installed = system.runtime.npm.installed = true
    const stop = await panel.mount()
    expect(panel.snapshot().codex?.needsNode).toBe(false)
    system.runtime.npm.installed = false
    await panel.run('codex', 'install')
    expect(panel.snapshot().codex).toMatchObject({
      needsNode: true, canInstall: true, notice: { text: expect.stringContaining('Node.js') },
    })
    expect(api.installNodeRuntime).not.toHaveBeenCalled()
    expect(api.installCli).not.toHaveBeenCalled()
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    await panel.run('codex', 'install')
    expect(api.installNodeRuntime).toHaveBeenCalledExactlyOnceWith()
    expect(api.installCli).toHaveBeenCalledExactlyOnceWith('codex')
    stop()
  })

  it('prepares only the missing managed runtime and connects the selected CLI once after a fresh scan', async () => {
    const panel = setup()
    const { api, system, onInstalled } = panel
    system.clis.claude.installed = system.desktopApps.codex.installed = true
    const stop = await panel.mount()
    await Promise.all([panel.run('codex', 'install'), panel.run('codex', 'install')])
    expect(api.installNodeRuntime).toHaveBeenCalledExactlyOnceWith()
    expect(api.installCli).toHaveBeenCalledExactlyOnceWith('codex')
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ providers: ['codex'], preferredModels: {} })
    expect(api.syncManagedCliKeys).not.toHaveBeenCalled()
    expect(api.scanExternalClients).not.toHaveBeenCalled()
    expect(onInstalled).toHaveBeenCalledExactlyOnceWith('codex')
    expect(panel.snapshot().codex).toMatchObject({ installed: true, version: '1.2.3', configured: true })
    await panel.run('claude', 'connect')
    expect(api.configureManagedCliKeys).toHaveBeenLastCalledWith({ providers: ['claude'], preferredModels: {} })
    expect(api.installCli).toHaveBeenCalledTimes(1)
    expect(panel.cli.listeners.size + panel.node.listeners.size).toBe(0)
    stop()
    expect(panel.listeners.size).toBe(0)
  })

  it('shares an in-flight Node installer, does not offer cancellation and honors a required reboot', async () => {
    const panel = setup()
    const { api, node } = panel
    const flight = deferred<Awaited<ReturnType<PanelApi['installNodeRuntime']>>>()
    vi.mocked(api.installNodeRuntime).mockReturnValue(flight.promise)
    const stop = await panel.mount()
    const jobs = [panel.run('codex', 'install'), panel.run('claude', 'install')]
    await vi.waitFor(() => expect(node.listeners.size).toBe(2), { interval: 1 })
    node.emit({ phase: 'downloading', source: null, percent: 55, message: 'secret' })
    expect(panel.snapshot().claude?.progress?.percent).toBe(55)
    panel.cancel('claude')
    expect(api.cancelCliInstall).not.toHaveBeenCalled()
    flight.resolve({ ...runtime, systemRestartRequired: true })
    await Promise.all(jobs)
    expect(api.installNodeRuntime).toHaveBeenCalledExactlyOnceWith()
    expect(api.installCli).not.toHaveBeenCalled()
    expect(panel.snapshot().codex?.notice?.text).toContain('重启')
    expect(node.listeners.size).toBe(0)
    stop()
  })

  it('does not install over a new external installation or configure a stale result after install', async () => {
    const panel = setup()
    const { api, system } = panel
    const stop = await panel.mount()
    system.clis.claude.installed = true
    await panel.run('claude', 'install')
    expect(api.installNodeRuntime).not.toHaveBeenCalled()
    expect(api.installCli).not.toHaveBeenCalled()
    vi.mocked(api.installCli).mockImplementation(async () => {
      system.desktopApps.codex.installed = true
      system.cachedAt = 'old'
    })
    await panel.run('codex', 'install')
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(panel.onInstalled).not.toHaveBeenCalled()
    expect(panel.snapshot().codex?.error).toBeTruthy()
    stop()
  })

  it('rechecks the CLI after Node setup in case a separate installer finished', async () => {
    const panel = setup()
    const stop = await panel.mount()
    vi.mocked(panel.api.installNodeRuntime).mockImplementationOnce(async () => {
      panel.system.clis.codex.installed = true
      return runtime
    })
    await panel.run('codex', 'install')
    expect(panel.api.installCli).not.toHaveBeenCalled()
    expect(panel.api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(panel.snapshot().codex).toMatchObject({ installed: true, canConnect: true })
    stop()
  })

  it('does not trigger a second runtime installation through the CLI installer if Node is still missing', async () => {
    const panel = setup()
    const stop = await panel.mount()
    vi.mocked(panel.api.installNodeRuntime).mockResolvedValueOnce(runtime)
    await panel.run('codex', 'install')
    expect(panel.api.installNodeRuntime).toHaveBeenCalledExactlyOnceWith()
    expect(panel.api.installCli).not.toHaveBeenCalled()
    expect(panel.snapshot().codex?.notice?.text).toContain('Node.js')
    stop()
  })

  it('keeps cancellation sealed after Claude has completed and Windows is preparing Git', async () => {
    const panel = setup()
    panel.system.runtime.node.installed = panel.system.runtime.npm.installed = true
    const stop = await panel.mount()
    const flight = deferred<void>()
    vi.mocked(panel.api.installCli).mockReturnValueOnce(flight.promise)
    const job = panel.run('claude', 'install')
    await vi.waitFor(() => expect(panel.cli.listeners.size).toBe(1), { interval: 1 })
    panel.cli.emit({ provider: 'claude', state: 'success', message: 'secret' })
    panel.cli.emit({ provider: 'claude', state: 'output', message: 'secret' })
    expect(panel.snapshot().claude?.progress?.label).toContain('Git')
    panel.cancel('claude')
    expect(panel.api.cancelCliInstall).not.toHaveBeenCalled()
    panel.system.clis.claude.installed = true
    flight.resolve()
    await job
    expect(panel.snapshot().claude?.configured).toBe(true)
    stop()
  })

  it('does not turn a program-only install into permission to write after another app removes its settings', async () => {
    const panel = setup()
    panel.config.providers.grok.grokLoginMode = 'oidc'
    const stop = await panel.mount()
    expect(panel.snapshot().grok).toMatchObject({ canInstall: true, preserveConfig: true })
    delete panel.config.providers.grok.grokLoginMode
    await panel.run('grok', 'install')
    expect(panel.api.installCli).toHaveBeenCalledExactlyOnceWith('grok')
    expect(panel.api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(panel.snapshot().grok).toMatchObject({ installed: true, canConnect: true })
    stop()
  })

  it('invalidates an obsolete account even if the host missed the notification', async () => {
    const panel = setup()
    const stop = await panel.mount()
    panel.user.current = account('solov-api')
    await panel.run('codex', 'install')
    expect(panel.api.installNodeRuntime).not.toHaveBeenCalled()
    expect(panel.api.installCli).not.toHaveBeenCalled()
    expect(panel.snapshot().codex?.error).toContain('账号已变化')
    stop()
  })

  it('allows cancellation to be retried and reports the installer error if cancellation is denied', async () => {
    const panel = setup()
    const flight = deferred<void>()
    const { api } = panel
    vi.mocked(api.installCli).mockReturnValue(flight.promise)
    vi.mocked(api.cancelCliInstall).mockResolvedValue({ cancelled: false, reason: '此步骤无法取消。' })
    const stop = await panel.mount()
    const job = panel.run('grok', 'install')
    await vi.waitFor(() => expect(panel.cli.listeners.size).toBe(1), { interval: 1 })
    panel.cancel('grok')
    await vi.waitFor(() => expect(panel.snapshot().grok?.cancelling).toBe(false), { interval: 1 })
    panel.cancel('grok')
    flight.reject(new Error(installAccountGateMessages.recharge))
    await job
    expect(api.cancelCliInstall).toHaveBeenCalledTimes(2)
    expect(panel.snapshot().grok?.notice?.recharge).toBe(true)
    stop()
  })

  it('filters CLI events, waits for cancellation and never connects an install cancelled while finishing', async () => {
    const panel = setup()
    const { api, system, cli } = panel
    const flight = deferred<void>()
    const cancellation = deferred<{ cancelled: boolean; reason: null }>()
    vi.mocked(api.installCli).mockReturnValue(flight.promise)
    vi.mocked(api.cancelCliInstall).mockReturnValue(cancellation.promise)
    const stop = await panel.mount()
    const job = panel.run('grok', 'install')
    await vi.waitFor(() => expect(cli.listeners.size).toBe(1), { interval: 1 })
    expect(api.installNodeRuntime).not.toHaveBeenCalled()
    cli.emit({ provider: 'grok', state: 'output', message: 'secret', stage: 'download', percent: 30.8 })
    cli.emit({ provider: 'grok', state: 'output', message: 'secret', stage: 'raw-output' })
    cli.emit({ provider: 'claude', state: 'output', message: 'secret', percent: 90 })
    expect(panel.snapshot().grok?.progress).toMatchObject({ percent: 31, cancellable: true })
    expect(JSON.stringify(panel.snapshot())).not.toContain('secret')
    panel.cancel('grok')
    panel.cancel('grok')
    expect(api.cancelCliInstall).toHaveBeenCalledExactlyOnceWith('grok')
    system.clis.grok.installed = true
    flight.resolve()
    await vi.waitFor(() => expect(cli.listeners.size).toBe(0), { interval: 1 })
    cancellation.resolve({ cancelled: true, reason: null })
    await job
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(panel.snapshot().grok?.notice?.text).toContain('取消')
    stop()
  })

  it('sanitizes failures and preserves the host recharge action', async () => {
    const panel = setup()
    const { api } = panel
    const stop = await panel.mount()
    vi.mocked(api.installCli).mockRejectedValueOnce(new Error('无法访问 C:\\Users\\fixture-secret\\config'))
      .mockRejectedValueOnce(new Error(installAccountGateMessages.recharge))
    await panel.run('grok', 'install')
    expect(panel.snapshot().grok?.notice?.error).toBe(true)
    expect(JSON.stringify(panel.snapshot())).not.toContain('fixture-secret')
    await panel.run('grok', 'install')
    expect(panel.snapshot().grok?.notice?.recharge).toBe(true)
    stop()
  })

  it.each(['logout', 'switch', 'unmount'])('stops the chain on %s during runtime installation', async (reason) => {
    const panel = setup()
    const { api } = panel
    const flight = deferred<typeof runtime>()
    vi.mocked(api.installNodeRuntime).mockReturnValue(flight.promise)
    const stop = await panel.mount()
    const job = panel.run('codex', 'install')
    await vi.waitFor(() => expect(panel.node.listeners.size).toBe(1), { interval: 1 })
    if (reason === 'unmount') stop()
    else if (reason === 'switch') panel.change(account('solov-api'))
    else {
      panel.change({ authenticated: false, account: null })
      panel.change(panel.session)
    }
    expect(panel.node.listeners.size).toBe(0)
    flight.resolve(runtime)
    await job
    expect(api.installCli).not.toHaveBeenCalled()
    expect(api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(panel.onInstalled).not.toHaveBeenCalled()
    stop()
  })

  it('configures only a detected local Antigravity CLI after an explicit click, then rescans', async () => {
    const panel = setup()
    Object.assign(panel.anti, { cliInstalled: true, localCli: { found: true, login: 'unknown', canConfigure: true } })
    const stop = await panel.mount()
    expect(panel.api.switchAntigravitySource).not.toHaveBeenCalled()
    await Promise.all([panel.run('antigravity', 'connect'), panel.run('antigravity', 'connect')])
    expect(panel.api.switchAntigravitySource).toHaveBeenCalledExactlyOnceWith('account')
    expect(panel.api.inspectAntigravity).toHaveBeenCalledTimes(3)
    expect(panel.api.installAntigravity).not.toHaveBeenCalled()
    expect(panel.api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(panel.snapshot().antigravity).toMatchObject({ installed: true, configured: true, canConnect: false })
    expect(panel.onInstalled).toHaveBeenCalledExactlyOnceWith('antigravity')
    stop()
  })

  it('rejects a stale local setup offer and does not trust a successful reply without a fresh result', async () => {
    const panel = setup()
    const localCli = { found: true, login: 'unknown', canConfigure: true }
    Object.assign(panel.anti, { cliInstalled: true, localCli })
    const stop = await panel.mount()
    localCli.canConfigure = false
    await panel.run('antigravity', 'connect')
    expect(panel.api.switchAntigravitySource).not.toHaveBeenCalled()
    localCli.canConfigure = true
    await panel.refresh('antigravity')
    vi.mocked(panel.api.switchAntigravitySource).mockResolvedValueOnce({ status: { ...panel.anti, configured: true }, message: '已配置' })
    await panel.run('antigravity', 'connect')
    expect(panel.snapshot().antigravity?.configured).toBe(false)
    expect(panel.snapshot().antigravity?.notice?.error).toBe(true)
    expect(panel.onInstalled).not.toHaveBeenCalled()
    stop()
  })

  it('does not configure an existing Antigravity profile as a side effect of finishing an install', async () => {
    const panel = setup()
    const defer = vi.fn()
    vi.mocked(panel.api.installAntigravity).mockImplementationOnce(async () => {
      Object.assign(panel.anti, { cliInstalled: true, localCli: { found: true, login: 'unknown', canConfigure: true } })
      return { status: panel.anti }
    })
    const stop = await panel.mount()
    await panel.run('antigravity', 'install', defer)
    expect(defer).not.toHaveBeenCalled()
    expect(panel.api.switchAntigravitySource).not.toHaveBeenCalled()
    expect(panel.snapshot().antigravity?.canConnect).toBe(true)
    stop()
  })

  it('discards an Antigravity configuration reply after a different account takes over', async () => {
    const panel = setup()
    Object.assign(panel.anti, { cliInstalled: true, localCli: { found: true, login: 'unknown', canConfigure: true } })
    const flight = deferred<Awaited<ReturnType<PanelApi['switchAntigravitySource']>>>()
    vi.mocked(panel.api.switchAntigravitySource).mockReturnValueOnce(flight.promise)
    const stop = await panel.mount()
    const job = panel.run('antigravity', 'connect')
    await vi.waitFor(() => expect(panel.api.switchAntigravitySource).toHaveBeenCalledOnce(), { interval: 1, timeout: 200 })
    panel.change(account('solov-api'))
    flight.resolve({ status: { ...panel.anti, configured: true }, message: '已配置' })
    await job
    expect(panel.snapshot().antigravity?.error).toContain('账号已变化')
    expect(panel.onInstalled).not.toHaveBeenCalled()
    stop()
  })

  it('installs only Antigravity CLI, preserves Google login and never reinstalls for configuration', async () => {
    const panel = setup()
    panel.anti.official = true
    const stop = await panel.mount()
    await panel.run('antigravity', 'install')
    expect(panel.api.installAntigravity).toHaveBeenCalledExactlyOnceWith('cli')
    expect(panel.snapshot().antigravity).toMatchObject({
      installed: true, configured: false, canConnect: false, preserveConfig: true, detail: expect.stringContaining('Google'),
    })
    await panel.run('antigravity', 'connect')
    await panel.run('antigravity', 'install')
    expect(panel.api.installAntigravity).toHaveBeenCalledTimes(1)
    expect(panel.api.switchAntigravitySource).not.toHaveBeenCalled()
    expect(panel.api.installNodeRuntime).not.toHaveBeenCalled()
    expect(panel.api.configureManagedCliKeys).not.toHaveBeenCalled()
    expect(panel.onInstalled).toHaveBeenCalledExactlyOnceWith('antigravity')
    stop()
  })

  it('does not install with an unexpected source after the Google account preference changes', async () => {
    const panel = setup()
    panel.anti.official = true
    const stop = await panel.mount()
    delete panel.anti.official
    await panel.run('antigravity', 'install')
    expect(panel.api.installAntigravity).not.toHaveBeenCalled()
    expect(panel.snapshot().antigravity?.notice?.text).toContain('重新确认')
    stop()
  })

  it('filters Antigravity desktop progress and never offers unsupported platforms an installer', async () => {
    const linux = setup(platformCapabilitiesFor('linux', 'x64'))
    const close = await linux.mount()
    await linux.run('antigravity', 'install')
    expect(linux.api.inspectAntigravity).not.toHaveBeenCalled()
    expect(linux.api.installAntigravity).not.toHaveBeenCalled()
    close()
    const panel = setup()
    const flight = deferred<{ status: AntigravityStatus; configureError: string }>()
    vi.mocked(panel.api.installAntigravity).mockReturnValueOnce(flight.promise)
    const stop = await panel.mount()
    const job = panel.run('antigravity', 'install')
    await vi.waitFor(() => expect(panel.agy.listeners.size).toBe(1), { interval: 1 })
    panel.agy.emit({ target: 'cli', phase: 'downloading', percent: 50 })
    panel.agy.emit({ target: 'desktop', phase: 'installing', percent: 90 })
    expect(panel.snapshot().antigravity?.progress?.percent).toBe(50)
    panel.anti.cliInstalled = true
    flight.resolve({ status: panel.anti, configureError: 'private-data' })
    await job
    expect(panel.agy.listeners.size).toBe(0)
    expect(panel.snapshot().antigravity?.notice?.error).toBe(true)
    expect(JSON.stringify(panel.snapshot())).not.toContain('private-data')
    expect(panel.snapshot().antigravity?.canConnect).toBe(false)
    stop()
  })
})
