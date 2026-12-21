import { describe, expect, it, vi } from 'vitest'
import { installAccountGateMessages } from '../../../../electron/install-account-gate-copy'
import type { SetupTool } from '../../setup'
import type { PanelApi } from '../../contract'
import { createPreviewApi } from '../../preview/fixtures'
import { createCliController, type CliController } from '../cli/controller'
import { client, fixture } from '../connect/fixtures.test-support'
import { createDesktopController, type DesktopController } from '../desktop/controller'
import { createSetupBatch } from './batch'
import { bundleSummary, setupMembers } from './model'

const missing = { installed: false, canInstall: true }
const connect = { installed: true, canConnect: true }
const pair = ['claude', 'claudeDesktop'] as const

function pending() {
  let finish!: () => void
  const promise = new Promise<void>((resolve) => { finish = resolve })
  return { promise, finish }
}

function mount() {
  const listeners = new Set<() => void>()
  const commands: ReturnType<CliController['snapshot']> = {
    claude: missing, codex: missing, grok: missing, antigravity: missing,
  }
  const apps: ReturnType<DesktopController['snapshot']> = {
    claudeDesktop: { device: missing }, codexDesktop: { device: missing }, antigravity: { device: missing },
  }
  const cli: CliController = {
    snapshot: () => commands,
    start: vi.fn(() => () => {}),
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    run: vi.fn(async () => {}), cancel: vi.fn(), refresh: vi.fn(async () => {}),
  }
  const desktop: DesktopController = {
    snapshot: () => apps, ids: ['claudeDesktop', 'codexDesktop', 'antigravity'],
    start: vi.fn(() => () => {}), subscribe: () => () => {},
    run: vi.fn(async () => {}), cancel: vi.fn(), refresh: vi.fn(async () => {}),
  }
  const onConnected = vi.fn(async () => {})
  const batch = createSetupBatch(cli, desktop)
  const stop = batch.start()
  return { batch, stop, onConnected, cli, desktop, commands, apps, listeners }
}

describe('Setup batch', () => {
  it.each(['claude', 'codex'] as const)('installs both %s programs before connecting and counts each configuration once', async (primary) => {
    const { session, system, clients, api: host } = fixture()
    system.runtime.node.installed = system.runtime.npm.installed = true
    clients.push(client('claudeDesktop', { installed: false }))
    const api: PanelApi = {
      ...createPreviewApi(), ...host,
      installCli: vi.fn<PanelApi['installCli']>(async (id) => { system.clis[id].installed = true }),
      installExternalClient: vi.fn(async () => {
        clients[0].installed = true
        return clients[0]
      }),
      getCodexDesktopStatus: async () => ({ ...system.desktopApps.codex }),
      installCodexDesktop: vi.fn(async () => {
        system.desktopApps.codex.installed = true
        return { action: 'installed' as const, installedVersion: '1', previousVersion: null }
      }),
    }
    const capabilities = await api.getPlatformCapabilities()
    const cli = createCliController({ api, session, capabilities })
    const desktop = createDesktopController({ api, session, capabilities })
    const batch = createSetupBatch(cli, desktop)
    const stops = [cli.start(), desktop.start(), batch.start()]
    await vi.waitFor(() => expect([...Object.values(cli.snapshot()), ...Object.values(desktop.snapshot())]
      .some((row) => row.pending)).toBe(false), { interval: 1 })
    const app = primary === 'claude' ? 'claudeDesktop' : 'codexDesktop'
    const install = primary === 'claude' ? api.installExternalClient : api.installCodexDesktop
    const onConnected = vi.fn(async () => {})
    const progress: unknown[] = []
    batch.subscribe(() => {
      const step = batch.group(primary)
      if (step && step.phase !== 'waiting') progress.push(step)
    })
    const job = batch.run(primary, [primary, app], onConnected)
    const total = primary === 'claude' ? 4 : 3
    expect(batch.group(primary)).toEqual({ tool: primary, phase: 'waiting', index: 0, total })
    await job
    expect(api.installCli).toHaveBeenCalledBefore(vi.mocked(install))
    expect(install).toHaveBeenCalledBefore(vi.mocked(api.configureManagedCliKeys))
    expect(api.configureManagedCliKeys).toHaveBeenCalledExactlyOnceWith({ providers: [primary], preferredModels: {} })
    if (primary === 'claude') {
      expect(onConnected).toHaveBeenCalledExactlyOnceWith(app)
      expect(api.configureManagedCliKeys).toHaveBeenCalledBefore(onConnected)
    } else {
      expect(onConnected).not.toHaveBeenCalled()
      expect(cli.snapshot().codex?.codexDesktopStatus).toBe('ready')
    }
    expect(progress).toEqual([
      { tool: primary, phase: 'install', index: 0, total },
      { tool: app, phase: 'install', index: 1, total },
      { tool: primary, phase: 'connect', index: 2, total },
      ...(primary === 'claude' ? [{ tool: app, phase: 'connect', index: 3, total }] : []),
    ])
    expect(batch.group(primary)).toBeUndefined()
    expect(batch.snapshot()).toEqual({})
    stops.reverse().forEach((stop) => stop())
  })

  it('installs the missing desktop before either connection when the CLI is already installed', async () => {
    const { batch, stop, commands, apps, cli, desktop, onConnected } = mount()
    commands.claude = connect
    const order: string[] = []
    vi.mocked(cli.run).mockImplementation(async (id, action) => { order.push(id + '/' + action) })
    vi.mocked(desktop.run).mockImplementation(async (id, action, callback) => {
      order.push(id + '/' + action)
      apps.claudeDesktop = { device: connect }
      await callback(id)
    })
    onConnected.mockImplementation(async () => { order.push('configured') })
    const job = batch.run('claude', pair, onConnected)
    expect(batch.group('claude')).toEqual({ tool: 'claudeDesktop', phase: 'waiting', index: 0, total: 3 })
    await job
    expect(order).toEqual(['claudeDesktop/install', 'claude/connect', 'claudeDesktop/connect', 'configured'])
    expect(batch.group('claude')).toBeUndefined()
    stop()
  })

  it('removes only the cancelled group and lets the following brand start after its installer settles', async () => {
    const { batch, stop, commands, cli, desktop, onConnected } = mount()
    const flight = pending()
    vi.mocked(cli.run).mockImplementationOnce(async (_id, _action, ready) => {
      commands.claude = { ...missing, progress: { label: '正在安装', cancellable: true } }
      await flight.promise
      commands.claude = connect
      ready?.()
    })
    const job = batch.run('claude', pair, onConnected)
    const queued = batch.run('codex', ['codex', 'codexDesktop'], onConnected)
    const other = batch.run('grok', ['grok'], onConnected)
    await Promise.resolve()
    batch.cancelGroup('codex')
    expect(batch.group('codex')).toBeUndefined()
    expect(cli.cancel).not.toHaveBeenCalled()
    batch.cancelGroup('claude')
    expect(cli.cancel).toHaveBeenCalledExactlyOnceWith('claude')
    expect(desktop.cancel).not.toHaveBeenCalled()
    expect(batch.snapshot()).toEqual({ claude: 'running', grok: 'waiting' })
    expect(batch.group('claude')).toEqual({ tool: 'claude', phase: 'install', index: 0, total: 1 })
    flight.finish()
    await Promise.all([job, queued, other])
    expect(cli.run).toHaveBeenCalledTimes(2)
    expect(cli.run).toHaveBeenLastCalledWith('grok', 'install', expect.any(Function))
    expect(desktop.run).not.toHaveBeenCalled()
    expect(batch.snapshot()).toEqual({})
    expect(batch.group('claude')).toBeUndefined()
    stop()
  })

  it('cancels the active desktop and both deferred connections in a single request', async () => {
    const { batch, stop, commands, apps, cli, desktop, onConnected } = mount()
    const flight = pending()
    vi.mocked(cli.run).mockImplementationOnce(async (_id, _action, ready) => {
      commands.claude = connect
      ready?.()
    })
    vi.mocked(desktop.run).mockImplementationOnce(async (id, _action, callback) => {
      apps.claudeDesktop = { device: missing, progress: { label: '正在安装', cancel: vi.fn() } }
      await flight.promise
      apps.claudeDesktop = { device: connect }
      await callback(id)
    })
    const job = batch.run('claude', pair, onConnected)
    await vi.waitFor(() => expect(batch.group('claude')).toEqual({
      tool: 'claudeDesktop', phase: 'install', index: 1, total: 4,
    }), { interval: 1 })
    expect(batch.snapshot()).toEqual({ claude: 'waiting', claudeDesktop: 'running' })
    batch.cancelGroup('claude')
    expect(desktop.cancel).toHaveBeenCalledExactlyOnceWith('claudeDesktop')
    expect(cli.cancel).not.toHaveBeenCalled()
    flight.finish()
    await job
    expect(cli.run).toHaveBeenCalledTimes(1)
    expect(desktop.run).toHaveBeenCalledTimes(1)
    expect(onConnected).not.toHaveBeenCalled()
    expect(batch.group('claude')).toBeUndefined()
    stop()
  })

  it('does not retry a shared Codex write through the other program after a failed connection', async () => {
    const { batch, stop, commands, apps, cli, desktop, onConnected } = mount()
    commands.codex = { ...connect, codexDesktopStatus: 'connect' }
    apps.codexDesktop = { device: connect }
    vi.mocked(cli.run).mockImplementationOnce(async () => {
      commands.codex = { ...connect, codexDesktopStatus: 'connect', notice: { text: '配置未完成', error: true } }
    })
    const job = batch.run('codex', ['codex', 'codexDesktop'], onConnected)
    expect(batch.group('codex')?.total).toBe(1)
    await job
    expect(cli.run).toHaveBeenCalledExactlyOnceWith('codex', 'connect')
    expect(desktop.run).not.toHaveBeenCalled()
    expect(commands.codex.notice?.error).toBe(true)
    expect(batch.group('codex')).toBeUndefined()
    stop()
  })

  it.each(['ready', 'preserved'] as const)('refreshes the %s shared Codex status after adding the desktop without writing', async (status) => {
    const { batch, stop, commands, apps, cli, desktop, onConnected } = mount()
    commands.codex = { installed: true, configured: status === 'ready', preserveConfig: status === 'preserved' }
    vi.mocked(desktop.run).mockImplementationOnce(async (id, _action, callback) => {
      apps.codexDesktop = { device: connect }
      await callback(id)
    })
    vi.mocked(cli.refresh).mockImplementation(async () => {
      commands.codex = { ...commands.codex, codexDesktopStatus: status }
    })
    const job = batch.run('codex', ['codex', 'codexDesktop'], onConnected)
    expect(batch.group('codex')).toEqual({ tool: 'codexDesktop', phase: 'waiting', index: 0, total: 1 })
    await job
    expect(cli.refresh).toHaveBeenCalledExactlyOnceWith('codex')
    expect(cli.run).not.toHaveBeenCalled()
    expect(commands.codex.codexDesktopStatus).toBe(status)
    expect(desktop.run).toHaveBeenCalledTimes(1)
    expect(onConnected).not.toHaveBeenCalled()
    stop()
  })

  it('retains a program-only Codex preflight for both tools even if the original settings disappear', async () => {
    const { batch, stop, commands, apps, cli, desktop, onConnected } = mount()
    // A successful installer can still refuse to hand off a connection when its own preflight saw other settings.
    vi.mocked(cli.run).mockImplementationOnce(async () => { commands.codex = connect })
    vi.mocked(desktop.run).mockImplementation(async (id, _action, callback) => {
      apps.codexDesktop = { device: connect }
      await callback(id)
    })
    await batch.run('codex', ['codex', 'codexDesktop'], onConnected)
    expect(cli.run).toHaveBeenCalledTimes(1)
    expect(desktop.run).toHaveBeenCalledExactlyOnceWith('codexDesktop', 'install', expect.any(Function))
    expect(onConnected).not.toHaveBeenCalled()
    stop()
  })

  it('rechecks pending connections and keeps newly detected customer settings', async () => {
    const { batch, stop, commands, apps, cli, desktop, onConnected } = mount()
    commands.claude = connect
    vi.mocked(desktop.run).mockImplementationOnce(async (id, _action, callback) => {
      apps.claudeDesktop = { device: connect }
      await callback(id)
    })
    vi.mocked(cli.refresh).mockImplementation(async () => { commands.claude = { ...connect, preserveConfig: true } })
    vi.mocked(desktop.refresh).mockImplementation(async () => {
      apps.claudeDesktop = { device: { ...connect, preserveConfig: true } }
    })
    await batch.run('claude', pair, onConnected)
    expect(cli.run).not.toHaveBeenCalled()
    expect(desktop.run).toHaveBeenCalledTimes(1)
    expect(onConnected).not.toHaveBeenCalled()
    expect(batch.group('claude')).toBeUndefined()
    stop()
  })

  it('serializes a deduplicated pair in CLI-first order and updates independent subscribers', async () => {
    const { batch, stop, cli, desktop, onConnected } = mount()
    const flight = pending()
    vi.mocked(cli.run).mockReturnValue(flight.promise)
    const first = batch.snapshot()
    const update = vi.fn()
    const unsubscribe = batch.subscribe(update)
    const job = batch.run('claude', ['claudeDesktop', 'codexDesktop', 'grok', 'claude', 'claude'], onConnected)
    await batch.run('claude', pair, onConnected)
    expect(cli.run).toHaveBeenCalledExactlyOnceWith('claude', 'install', expect.any(Function))
    expect(desktop.run).not.toHaveBeenCalled()
    expect(batch.snapshot()).toEqual({ claude: 'running', claudeDesktop: 'waiting' })
    expect(first).toEqual({})
    unsubscribe()
    update.mockClear()
    flight.finish()
    await job
    expect(desktop.refresh).toHaveBeenCalledExactlyOnceWith('claudeDesktop', false)
    expect(desktop.run).toHaveBeenCalledExactlyOnceWith('claudeDesktop', 'install', expect.any(Function))
    expect(batch.snapshot()).toEqual({})
    expect(update).not.toHaveBeenCalled()
    expect(cli.start).not.toHaveBeenCalled()
    expect(desktop.start).not.toHaveBeenCalled()
    stop()
  })

  it('only runs the selected member and never infers a companion for Grok', async () => {
    const { batch, stop, cli, desktop, onConnected, apps } = mount()
    apps.codexDesktop = { device: connect }
    vi.mocked(desktop.run).mockImplementation(async (id, _action, callback) => callback(id))
    await batch.run('codex', ['codexDesktop', 'claude', 'antigravityDesktop'], onConnected)
    expect(onConnected).toHaveBeenCalledExactlyOnceWith('codexDesktop')
    expect(desktop.run).toHaveBeenCalledExactlyOnceWith('codexDesktop', 'connect', expect.any(Function))
    expect(cli.run).not.toHaveBeenCalled()
    await batch.run('grok', ['claudeDesktop', 'codexDesktop', 'antigravityDesktop', 'grok'], onConnected)
    expect(cli.run).toHaveBeenCalledExactlyOnceWith('grok', 'install', expect.any(Function))
    expect(desktop.run).toHaveBeenCalledTimes(1)
    stop()
  })

  it.each([true, false])('configures the selected local Antigravity CLI once without reinstalling it (desktop installed: %s)', async (desktopInstalled) => {
    const { session, api: host } = fixture()
    const status = {
      supported: true, cliInstalled: true, desktopInstalled, configured: false,
      localCli: { found: true, login: 'unknown' as const, canConfigure: true },
    }
    const api: PanelApi = {
      ...createPreviewApi(), ...host,
      inspectAntigravity: vi.fn(async () => ({ ...status })),
      installAntigravity: vi.fn<PanelApi['installAntigravity']>(async (target) => {
        if (target !== 'desktop') throw new Error('unexpected CLI install')
        status.desktopInstalled = true
        return { status: { ...status } }
      }),
      switchAntigravitySource: vi.fn(async () => {
        status.configured = true
        status.localCli.canConfigure = false
        return { status: { ...status }, message: '已配置' }
      }),
    }
    const capabilities = await api.getPlatformCapabilities()
    const cli = createCliController({ api, session, capabilities })
    const desktop = createDesktopController({ api, session, capabilities })
    const batch = createSetupBatch(cli, desktop)
    const stops = [cli.start(), desktop.start(), batch.start()]
    try {
      const summary = () => bundleSummary(setupMembers('antigravity', cli.snapshot(), desktop.snapshot(), desktop.ids))
      await vi.waitFor(() => expect(summary().pending).toBe(false), { interval: 1 })
      const choices = summary().choices
      expect(choices).toEqual(desktopInstalled ? ['antigravity'] : ['antigravity', 'antigravityDesktop'])
      const onConnected = vi.fn(async () => {})
      await batch.run('antigravity', choices, onConnected)
      expect(api.switchAntigravitySource).toHaveBeenCalledExactlyOnceWith('account')
      if (desktopInstalled) expect(api.installAntigravity).not.toHaveBeenCalled()
      else {
        expect(api.installAntigravity).toHaveBeenCalledExactlyOnceWith('desktop')
        expect(api.installAntigravity).toHaveBeenCalledBefore(vi.mocked(api.switchAntigravitySource))
      }
      expect(cli.snapshot().antigravity).toMatchObject({ installed: true, configured: true, canInstall: false })
      expect(batch.group('antigravity')).toBeUndefined()
    } finally { stops.reverse().forEach((stop) => stop()) }
  })

  it('does not infer permission to configure Antigravity from an installation or from a desktop-only selection', async () => {
    const { batch, stop, commands, cli, desktop, onConnected } = mount()
    vi.mocked(cli.run).mockImplementationOnce(async () => { commands.antigravity = connect })
    await batch.run('antigravity', ['antigravity'], onConnected)
    await batch.run('antigravity', ['antigravityDesktop'], onConnected)
    expect(cli.run).toHaveBeenCalledExactlyOnceWith('antigravity', 'install')
    expect(desktop.run).toHaveBeenCalledExactlyOnceWith('antigravity', 'install', expect.any(Function))
    stop()
  })

  it('rechecks the selected Antigravity CLI after desktop installation and preserves a new account', async () => {
    const { batch, stop, commands, cli, desktop, onConnected } = mount()
    commands.antigravity = connect
    vi.mocked(cli.refresh).mockImplementationOnce(async () => {
      commands.antigravity = { ...connect, preserveConfig: true }
    })
    await batch.run('antigravity', ['antigravity', 'antigravityDesktop'], onConnected)
    expect(desktop.run).toHaveBeenCalledExactlyOnceWith('antigravity', 'install', expect.any(Function))
    expect(cli.refresh).toHaveBeenCalledExactlyOnceWith('antigravity')
    expect(cli.run).not.toHaveBeenCalled()
    stop()
  })

  it('maps the separate Antigravity SKUs and routes cancellation to the running installer only', async () => {
    const { batch, stop, cli, desktop, onConnected } = mount()
    const first = pending()
    const second = pending()
    vi.mocked(cli.run).mockReturnValueOnce(first.promise)
    vi.mocked(desktop.run).mockReturnValueOnce(second.promise)
    const job = batch.run('antigravity', ['antigravityDesktop', 'antigravity'], onConnected)
    await Promise.resolve()
    batch.cancel('antigravity')
    expect(cli.cancel).toHaveBeenCalledExactlyOnceWith('antigravity')
    expect(desktop.cancel).not.toHaveBeenCalled()
    first.finish()
    await vi.waitFor(() => expect(batch.snapshot().antigravityDesktop).toBe('running'), { interval: 1 })
    batch.cancel('antigravityDesktop')
    expect(desktop.run).toHaveBeenCalledExactlyOnceWith('antigravity', 'install', expect.any(Function))
    expect(desktop.cancel).toHaveBeenCalledExactlyOnceWith('antigravity')
    second.finish()
    await job
    stop()
  })

  it('skips ineligible, busy, preserved and already configured members', async () => {
    const { batch, stop, cli, desktop, onConnected, commands, apps } = mount()
    for (const reason of [{ configured: true }, { preserveConfig: true }, { pending: true },
      { error: '检查失败' }, { progress: { label: '正在安装' } }]) {
      commands.claude = { ...connect, ...reason }
      await batch.run('claude', ['claude'], onConnected)
    }
    commands.codex = { ...connect, preserveConfig: true, codexDesktopStatus: 'preserved' }
    apps.codexDesktop = { device: connect }
    await batch.run('codex', ['codex', 'codexDesktop'], onConnected)
    await batch.run('grok', [], onConnected)
    expect(cli.run).not.toHaveBeenCalled()
    expect(desktop.run).not.toHaveBeenCalled()
    stop()
  })

  it('does not repeat a Codex connection if the CLI just prepared the shared configuration', async () => {
    const { batch, stop, cli, desktop, onConnected, commands, apps } = mount()
    commands.codex = { ...connect, codexDesktopStatus: 'connect' }
    apps.codexDesktop = { device: connect }
    vi.mocked(cli.run).mockImplementation(async () => {
      commands.codex = { installed: true, configured: true, codexDesktopStatus: 'ready' }
    })
    await batch.run('codex', ['codexDesktop', 'codex'], onConnected)
    expect(cli.run).toHaveBeenCalledExactlyOnceWith('codex', 'connect')
    expect(desktop.run).not.toHaveBeenCalled()
    stop()
  })

  it.each(['install', 'connect'] as const)('never switches away from a queued %s when the new probe differs', async (action) => {
    const { batch, stop, desktop, onConnected, apps } = mount()
    apps.claudeDesktop = { device: action === 'install' ? missing : connect }
    vi.mocked(desktop.refresh).mockImplementation(async () => {
      apps.claudeDesktop = { device: action === 'install' ? connect : missing }
    })
    await batch.run('claude', pair, onConnected)
    expect(desktop.refresh).toHaveBeenCalledTimes(1)
    expect(desktop.run).not.toHaveBeenCalled()
    expect(batch.snapshot()).toEqual({})
    stop()
  })

  it('keeps the waiting item cancellable during its new probe without interrupting another tool', async () => {
    const { batch, stop, cli, desktop, onConnected } = mount()
    const probe = pending()
    vi.mocked(desktop.refresh).mockReturnValueOnce(probe.promise)
    const job = batch.run('claude', pair, onConnected)
    await vi.waitFor(() => expect(desktop.refresh).toHaveBeenCalled(), { interval: 1 })
    expect(batch.snapshot()).toEqual({ claudeDesktop: 'waiting' })
    batch.cancel('claudeDesktop')
    expect(batch.snapshot()).toEqual({})
    probe.finish()
    await job
    expect(desktop.run).not.toHaveBeenCalled()
    expect(desktop.cancel).not.toHaveBeenCalled()
    expect(cli.cancel).not.toHaveBeenCalled()
    stop()
  })

  it('separates queued requests across brands, including cancellation and reselection', async () => {
    const { batch, stop, cli, desktop, onConnected } = mount()
    const flight = pending()
    vi.mocked(cli.run).mockReturnValueOnce(flight.promise)
    const first = batch.run('claude', pair, onConnected)
    const old = batch.run('codex', ['codex'], onConnected)
    batch.cancel('codex')
    batch.cancel('claudeDesktop')
    const next = batch.run('codex', ['codex'], onConnected)
    await Promise.resolve()
    expect(batch.snapshot()).toEqual({ claude: 'running', codex: 'waiting' })
    expect(cli.run).toHaveBeenCalledTimes(1)
    flight.finish()
    await Promise.all([first, old, next])
    expect(cli.run).toHaveBeenCalledTimes(2)
    expect(cli.run).toHaveBeenLastCalledWith('codex', 'install', expect.any(Function))
    expect(desktop.run).not.toHaveBeenCalled()
    stop()
  })

  it('does not add a previously unannounced runtime or lose a program-only restriction while waiting', async () => {
    const { batch, stop, cli, commands, onConnected } = mount()
    commands.codex = { ...missing, preserveConfig: true }
    vi.mocked(cli.refresh).mockImplementation(async (id) => {
      if (id === 'codex') commands.codex = missing
      if (id === 'claude') commands.claude = { ...missing, needsNode: true }
    })
    await Promise.all([batch.run('grok', ['grok'], onConnected), batch.run('claude', ['claude'], onConnected),
      batch.run('codex', ['codex'], onConnected)])
    expect(cli.run).toHaveBeenCalledExactlyOnceWith('grok', 'install', expect.any(Function))
    stop()
  })

  it.each(['account', 'login', 'recharge', 'rejection'])('stops pending work on %s without pretending it succeeded', async (reason) => {
    const { batch, stop, cli, commands, desktop, onConnected } = mount()
    vi.mocked(cli.run).mockImplementationOnce(async () => {
      if (reason === 'rejection') throw new Error('unexpected host failure')
      if (reason === 'account') commands.claude = { error: '账号已变化，操作已停止。' }
      else commands.claude = { ...missing, notice: {
        error: true, text: reason === 'login' ? installAccountGateMessages.login : installAccountGateMessages.recharge,
        recharge: reason === 'recharge',
      } }
    })
    await Promise.all([batch.run('claude', pair, onConnected), batch.run('grok', ['grok'], onConnected)])
    expect(desktop.run).not.toHaveBeenCalled()
    expect(cli.run).toHaveBeenCalledTimes(1)
    expect(onConnected).not.toHaveBeenCalled()
    expect(batch.snapshot()).toEqual({})
    stop()
  })

  it('leaves a download failure visible while trying the separately selected desktop application', async () => {
    const { batch, stop, cli, commands, desktop, onConnected } = mount()
    vi.mocked(cli.run).mockImplementation(async () => {
      commands.claude = { ...missing, notice: { error: true, text: '下载失败' } }
    })
    await batch.run('claude', pair, onConnected)
    expect(commands.claude?.notice?.error).toBe(true)
    expect(desktop.run).toHaveBeenCalledTimes(1)
    expect(onConnected).not.toHaveBeenCalled()
    stop()
  })

  it('invalidates queued steps and delayed desktop callbacks immediately when the account expires', async () => {
    const { batch, stop, cli, desktop, onConnected, commands, listeners } = mount()
    const flight = pending()
    vi.mocked(desktop.run).mockImplementation(async (id, _action, connect) => {
      await flight.promise
      await connect(id)
    })
    const first = batch.run('claude', ['claudeDesktop'], onConnected)
    const next = batch.run('grok', ['grok'], onConnected)
    await Promise.resolve()
    expect(batch.snapshot()).toEqual({ claudeDesktop: 'running', grok: 'waiting' })
    commands.claude = { error: '账号已变化，操作已停止。' }
    listeners.forEach((listener) => listener())
    expect(batch.snapshot()).toEqual({})
    flight.finish()
    await Promise.all([first, next])
    expect(onConnected).not.toHaveBeenCalled()
    expect(cli.run).not.toHaveBeenCalled()
    stop()
    expect(listeners.size).toBe(0)
  })

  it('honors an explicit retry after recharge and does not let the prior warning block it', async () => {
    const { batch, stop, cli, desktop, onConnected, commands } = mount()
    commands.claude = { ...missing, notice: { text: installAccountGateMessages.recharge, recharge: true, error: true } }
    vi.mocked(cli.run).mockImplementation(async () => { commands.claude = { installed: true, configured: true } })
    await batch.run('claude', pair, onConnected)
    expect(cli.run).toHaveBeenCalledTimes(1)
    expect(desktop.run).toHaveBeenCalledTimes(1)
    stop()
  })

  it('drops the remainder of an unmounted batch even after restarting the same instance', async () => {
    const { batch, stop, cli, desktop, onConnected } = mount()
    const flight = pending()
    vi.mocked(cli.run).mockReturnValueOnce(flight.promise)
    const choices: SetupTool[] = [...pair]
    const first = batch.run('claude', choices, onConnected)
    await Promise.resolve()
    stop()
    expect(batch.snapshot()).toEqual({})
    const close = batch.start()
    await batch.run('claude', ['claudeDesktop'], onConnected)
    flight.finish()
    await first
    expect(desktop.run).toHaveBeenCalledTimes(1)
    close()
  })
})
