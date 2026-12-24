import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OrcaAdapterLease } from './orca'
import { createLocalOrcaToolInventory, type LocalOrcaInventoryHost } from './orca-tool-inventory'

const order = ['dsh', 'codex', 'claude', 'claude-agent-teams', 'grok', 'gemini', 'antigravity', 'kiro'] as const
type Id = typeof order[number]
type Host = LocalOrcaInventoryHost<Id>
type ChatProbe = NonNullable<Host['readLocalChatAvailability']>

function fixture(withChatProbe = true) {
  let lease: OrcaAdapterLease | null = { siteId: 'xm', userId: 2, sessionRevision: 1 }
  const settings = {
    disabledTuiAgents: ['grok'] as Id[],
    agentCmdOverrides: { codex: '/opt/custom/codex --private', claude: '', grok: 'hidden', gemini: 'retired' },
    agentDefaultEnv: { codex: { token: 'private-value' } },
  }
  const getSettings = vi.fn(() => settings)
  const refreshAgentsOnHost = vi.fn<Host['refreshAgentsOnHost']>(async (_host, options, _initiated, background) => ({
    agents: background ? ['dsh', 'codex', 'grok', 'unknown', 'gemini']
      : options.onlyTuiAgent && options.onlyTuiAgent !== 'claude' ? [] : ['claude'],
    shellHydrationOk: true, addedPathSegments: ['/private/path'],
  }))
  const readLocalChatAvailability = vi.fn<ChatProbe>(async () => [
    { agent: 'dsh', state: 'refused', reason: 'agent' },
    { agent: 'claude-agent-teams', state: 'refused', reason: 'windows' },
    { agent: 'codex', state: 'available', chatProgram: 'installable' },
    { agent: 'claude', state: 'available', chatProgram: 'available' },
    { agent: 'grok', state: 'available', chatProgram: 'available' },
    { agent: 'kiro', state: 'unknown', chatProgram: 'unknown' },
    { agent: 'antigravity', state: 'refused', reason: 'too-old', chatProgram: 'available' },
    { agent: 'unknown', state: 'available' },
  ])
  const host: Host = {
    TUI_AGENT_AUTO_PICK_ORDER: order,
    TUI_AGENT_DISPLAY_NAMES: {
      claude: 'Claude', 'claude-agent-teams': 'Claude Agent Teams', codex: 'Codex', dsh: 'DeepSeek Harness',
      gemini: 'Gemini', grok: 'Grok', antigravity: 'Antigravity', kiro: 'Kiro',
    },
    KNOWN_TUI_AGENT_DETECTION_COMMANDS: [
      ...order.map(id => ({ id, unsupportedRuntimes: id === 'claude-agent-teams' || id === 'kiro' ? [process.platform] : [] })),
      { id: 'kiro', unsupportedRuntimes: ['wsl'] },
    ],
    STRUCTURED_AGENT_RUNTIME_METADATA: order.filter(id => id !== 'claude-agent-teams').map(agent => ({ definition: { agent } })),
    getSettings, refreshAgentsOnHost, ...(withChatProbe ? { readLocalChatAvailability } : {}),
  }
  const state = { installation: 'not-detected', configuration: 'missing', officialCredentials: 'unknown' } as const
  const config = { exists: false, hasApiKey: false, matchesRelay: false, actualBaseUrl: '' }
  const readCachedKeys = vi.fn(async () => [])
  const inspectLocalCli = vi.fn(async (_id: string) => false)
  const inspectHarness = vi.fn(async () => ({ ...state, configuration: 'custom' as const }))
  const inspectDesktops = vi.fn(async () => ({ claudeDesktop: state, codexDesktop: state, workbuddy: state }))
  const inspectAntigravity = vi.fn(async () => ({ cli: state, desktop: state }))
  const getConfig = vi.fn(() => ({ providers: { codex: config, claude: config, grok: config } }))
  const inventory = createLocalOrcaToolInventory(host, {
    currentLease: () => lease,
    readCachedKeys, getConfig, inspectLocalCli, inspectDesktops, inspectAntigravity, inspectHarness,
  })
  return {
    ...inventory, getSettings, settings, refreshAgentsOnHost, readLocalChatAvailability,
    readCachedKeys, getConfig, inspectLocalCli, inspectDesktops, inspectAntigravity, inspectHarness,
    change(value: OrcaAdapterLease | null) { lease = value },
  }
}

describe('local Orca tool inventory', () => {
  afterEach(() => { vi.useRealTimers() })

  it('uses only host-native detection options and projects independent chat and terminal facts in launcher order', async () => {
    const f = fixture()
    f.inspectLocalCli.mockImplementation(async id => id === 'codex')
    const result = await f.inspect()
    expect(f.refreshAgentsOnHost).toHaveBeenCalledExactlyOnceWith({ kind: 'local' }, {
      disabledTuiAgents: ['grok', 'gemini'],
      agentCmdOverrides: { codex: '/opt/custom/codex --private' },
    }, false, { previousAgents: [] })
    expect(f.readLocalChatAvailability).toHaveBeenCalledExactlyOnceWith({ kind: 'local' }, {
      ids: ['dsh', 'codex', 'claude', 'antigravity', 'kiro'],
      agentCmdOverrides: { codex: '/opt/custom/codex --private' },
    })
    expect(result.catalog.map(({ id, terminal, chat }) => [id, terminal, chat])).toEqual([
      ['dsh', 'available', 'unsupported'],
      ['codex', 'unknown', 'not-installed'],
      ['claude', 'not-installed', 'available'],
      ['grok', 'disabled', 'disabled'],
      ['antigravity', 'not-installed', 'too-old'],
      ['kiro', 'not-installed', 'unknown'],
    ])
    expect(result.catalog[0]).toMatchObject({ label: 'DeepSeek Harness', kind: 'bindable' })
    expect(result.catalog.at(-1)).toMatchObject({ kind: 'more', accountSource: 'tool' })
    expect(result.cli.codex.installation).toBe('installed')
    expect(result.cli.claude.installation).toBe('not-detected')
    expect(result.cli.grok.installation).toBe('unknown')
    expect(result.cli.dsh).toMatchObject({ installation: 'not-detected', configuration: 'custom' })
    expect(f.inspectHarness).toHaveBeenCalledOnce()
    expect(JSON.stringify(result)).not.toMatch(/private|custom\/codex|hidden|retired|agentCmdOverrides/)
  })

  it('never promotes a background comparison hint or a partial PATH search to fresh installation evidence', async () => {
    const f = fixture()
    await f.inspect()
    f.inspectLocalCli.mockImplementation(async id => id === 'claude')
    f.refreshAgentsOnHost.mockResolvedValueOnce({ agents: ['claude'], shellHydrationOk: false })
    const result = await f.inspect()
    expect(f.refreshAgentsOnHost).toHaveBeenLastCalledWith({ kind: 'local' }, expect.anything(), false, {
      previousAgents: ['dsh', 'codex'],
    })
    expect(result.catalog.find(row => row.id === 'codex')?.terminal).toBe('unknown')
    expect(result.cli.codex.installation).toBe('failed')
    expect(result.cli.claude.installation).toBe('installed')
    expect(result.cli.antigravity.installation).toBe('failed')
    f.change({ siteId: 'xm', userId: 2, sessionRevision: 2 })
    await f.inspect()
    expect(f.refreshAgentsOnHost).toHaveBeenLastCalledWith({ kind: 'local' }, expect.anything(), false, {
      previousAgents: [],
    })
  })

  it('rechecks both surfaces on explicit refresh with current enabled IDs and fresh command settings', async () => {
    const f = fixture()
    await f.inspect()
    f.settings.disabledTuiAgents.push('dsh')
    f.settings.agentCmdOverrides.codex = 'changed'
    f.readLocalChatAvailability.mockResolvedValueOnce([{ agent: 'claude', state: 'refused', reason: 'too-old' }])
    const result = await f.refresh()
    expect(f.refreshAgentsOnHost).toHaveBeenLastCalledWith({ kind: 'local' }, {
      disabledTuiAgents: ['dsh', 'grok', 'gemini'], agentCmdOverrides: { codex: 'changed' },
    }, true)
    expect(f.readLocalChatAvailability).toHaveBeenLastCalledWith({ kind: 'local' }, {
      ids: ['codex', 'claude', 'antigravity', 'kiro'], agentCmdOverrides: { codex: 'changed' },
    })
    expect(result.catalog.find(row => row.id === 'claude')).toMatchObject({ terminal: 'available', chat: 'too-old' })
    expect(result.catalog.find(row => row.id === 'codex')?.chat).toBe('unknown')
    expect(result.catalog.find(row => row.id === 'dsh')?.chat).toBe('disabled')
  })

  it('forces fresh native PATH checks for every install without borrowing a prior scan or replayed chat', async () => {
    const f = fixture()
    await f.inspect()
    f.settings.agentCmdOverrides.codex = 'changed'
    f.inspectLocalCli.mockImplementation(async id => id === 'claude')
    const current = await f.inspectForInstall()
    expect(f.refreshAgentsOnHost).toHaveBeenLastCalledWith({ kind: 'local' }, {
      disabledTuiAgents: expect.arrayContaining(['grok', 'gemini']), agentCmdOverrides: { codex: 'changed' },
    }, true)
    expect(current.cli.codex.installation).toBe('unknown')
    expect(current.cli.claude.installation).toBe('installed')
    expect(Object.keys(current).sort()).toEqual(['cli', 'desktops'])
    f.inspectLocalCli.mockImplementation(async id => id === 'codex')
    f.refreshAgentsOnHost.mockResolvedValueOnce({ agents: ['codex'], shellHydrationOk: false })
    const partial = await f.inspectForInstall()
    expect(partial.cli.codex.installation).toBe('installed')
    expect(partial.cli.claude.installation).toBe('failed')
    expect(partial.cli.antigravity.installation).toBe('failed')
    expect(partial.cli.grok.installation).toBe('unknown')
    f.inspectLocalCli.mockResolvedValue(false)
    f.refreshAgentsOnHost.mockRejectedValueOnce(new Error('private-path'))
    expect((await f.inspectForInstall()).cli.codex.installation).toBe('failed')
    expect(f.refreshAgentsOnHost).toHaveBeenCalledTimes(4)
    expect(f.readLocalChatAvailability).toHaveBeenCalledOnce()
  })

  it('keeps failed detection separate from absence and makes no assumptions if settings cannot be read', async () => {
    const f = fixture()
    f.refreshAgentsOnHost.mockRejectedValueOnce(new Error('private reason'))
    const failed = await f.inspect()
    expect(failed.catalog.find(row => row.id === 'claude')).toMatchObject({ terminal: 'unknown', chat: 'available' })
    expect(failed.cli.codex.installation).toBe('failed')
    expect(JSON.stringify(failed)).not.toContain('private')
    f.getSettings.mockImplementation(() => { throw new Error('private settings') })
    expect((await f.inspectForInstall()).cli.codex.installation).toBe('failed')
    expect(f.refreshAgentsOnHost).toHaveBeenCalledOnce()
  })

  it('leaves chat unknown without a selective reader and never guesses from the CLI', async () => {
    const f = fixture(false)
    const result = await f.inspect()
    expect(result.catalog.find(row => row.id === 'dsh')).toMatchObject({ terminal: 'available', chat: 'unknown' })
    expect(result.catalog.find(row => row.id === 'grok')?.chat).toBe('disabled')
    expect(f.readLocalChatAvailability).not.toHaveBeenCalled()
  })

  it('bounds silent chat checks and ignores late answers', async () => {
    vi.useFakeTimers()
    const f = fixture()
    let late: ((rows: Awaited<ReturnType<ChatProbe>>) => void) | undefined
    f.readLocalChatAvailability.mockImplementationOnce(() => new Promise(resolve => { late = resolve }))
    const pending = f.inspect()
    await vi.advanceTimersByTimeAsync(10_000)
    const result = await pending
    late?.([{ agent: 'claude', state: 'available', chatProgram: 'available' }])
    expect(result.catalog.find(row => row.id === 'claude')).toMatchObject({ terminal: 'not-installed', chat: 'unknown' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a timed-out installation refresh from reporting absence or altering the next snapshot', async () => {
    vi.useFakeTimers()
    const f = fixture()
    let finish: ((result: Awaited<ReturnType<Host['refreshAgentsOnHost']>>) => void) | undefined
    f.refreshAgentsOnHost.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = f.inspectForInstall()
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await pending).cli.claude.installation).toBe('failed')
    f.inspectLocalCli.mockImplementation(async id => id === 'claude')
    const next = await f.inspectForInstall()
    finish?.({ agents: ['codex'], shellHydrationOk: true })
    expect(next.cli.claude.installation).toBe('installed')
    expect(next.cli.codex.installation).toBe('unknown')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('distinguishes a missing chat program from an unknown check or an explicit refusal', async () => {
    const f = fixture()
    f.readLocalChatAvailability.mockResolvedValueOnce([
      { agent: 'dsh', state: 'available', chatProgram: 'missing' },
      { agent: 'codex', state: 'unknown', chatProgram: 'available' },
      { agent: 'claude', state: 'refused', reason: 'windows', chatProgram: 'missing' },
      { agent: 'claude-agent-teams', state: 'available', chatProgram: 'available' },
      { agent: 'antigravity', state: 'refused' },
      { agent: 'kiro', state: 'refused', reason: 'future-reason', chatProgram: 'available' },
    ])
    const result = await f.inspect()
    expect(result.catalog.map(row => row.chat)).toEqual([
      'not-installed', 'unknown', 'unsupported', 'disabled', 'unknown', 'unknown',
    ])
    f.readLocalChatAvailability.mockImplementationOnce(() => { throw new Error('private') })
    f.inspectLocalCli.mockImplementation(async id => id === 'codex')
    const failed = await f.inspect()
    expect(failed.catalog.find(row => row.id === 'dsh')?.chat).toBe('unknown')
    expect(failed.cli.codex.installation).toBe('installed')
  })

  it('keeps a statically unsupported wrapper hidden even if disabled and no chat probe is available', async () => {
    const f = fixture(false)
    f.settings.disabledTuiAgents.push('claude-agent-teams')
    expect((await f.inspect()).catalog.some(row => row.id === 'claude-agent-teams')).toBe(false)
  })

  it('performs neither native command detection nor chat checks when no agent is enabled', async () => {
    const f = fixture()
    f.settings.disabledTuiAgents = [...order]
    const result = await f.refresh()
    expect(result.catalog.every(row => row.terminal === 'disabled' && row.chat === 'disabled')).toBe(true)
    expect(f.refreshAgentsOnHost).not.toHaveBeenCalled()
    expect(f.readLocalChatAvailability).not.toHaveBeenCalled()
    expect(f.inspectLocalCli).not.toHaveBeenCalled()
  })

  it('does not let a slow background check replace the comparison set saved by an explicit refresh', async () => {
    const f = fixture()
    let finish: ((result: Awaited<ReturnType<Host['refreshAgentsOnHost']>>) => void) | undefined
    f.refreshAgentsOnHost.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const slow = f.inspect()
    await f.refresh()
    finish?.({ agents: ['codex'], shellHydrationOk: true })
    await slow
    await f.inspect()
    expect(f.refreshAgentsOnHost).toHaveBeenLastCalledWith({ kind: 'local' }, expect.anything(), false, {
      previousAgents: ['claude'],
    })
  })

  it('does not confuse a stock CLI match with proof of the selected command, or reinstall under a broken override', async () => {
    const f = fixture()
    f.settings.agentCmdOverrides.codex = '/does/not/exist'
    f.inspectLocalCli.mockImplementation(async id => id === 'codex')
    const merged = await f.inspect()
    expect(merged.catalog.find(row => row.id === 'codex')?.terminal).toBe('unknown')
    expect(merged.cli.codex.installation).toBe('installed')
    f.inspectLocalCli.mockResolvedValue(false)
    expect((await f.inspect()).cli.codex.installation).toBe('unknown')
    const missing = await f.refresh()
    expect(missing.catalog.find(row => row.id === 'codex')?.terminal).toBe('unknown')
    expect(missing.cli.codex.installation).toBe('unknown')
    f.settings.agentCmdOverrides.codex = '  '
    expect((await f.refresh()).cli.codex.installation).toBe('not-detected')
  })

  it('refreshes only the selected CLI in the install queue without probing unrelated files, desktops or chat', async () => {
    const f = fixture()
    expect(await f.inspectTerminalForInstall('antigravity')).toBe('not-detected')
    expect(f.refreshAgentsOnHost).toHaveBeenCalledExactlyOnceWith({ kind: 'local' }, {
      onlyTuiAgent: 'antigravity', disabledTuiAgents: ['grok', 'gemini'], agentCmdOverrides: {},
    }, true)
    expect(await f.inspectTerminalForInstall('codex')).toBe('unknown')
    expect(f.refreshAgentsOnHost).toHaveBeenLastCalledWith({ kind: 'local' }, {
      onlyTuiAgent: 'codex', disabledTuiAgents: ['grok', 'gemini'], agentCmdOverrides: { codex: '/opt/custom/codex --private' },
    }, true)
    f.refreshAgentsOnHost.mockResolvedValueOnce({ agents: ['codex'], shellHydrationOk: false })
    expect(await f.inspectTerminalForInstall('codex')).toBe('failed')
    f.refreshAgentsOnHost.mockResolvedValueOnce({ agents: [], shellHydrationOk: false })
    expect(await f.inspectTerminalForInstall('antigravity')).toBe('failed')
    f.refreshAgentsOnHost.mockResolvedValueOnce({ agents: ['claude'], shellHydrationOk: true })
    expect(await f.inspectTerminalForInstall('antigravity')).toBe('failed')
    expect(await f.inspectTerminalForInstall('grok')).toBe('unknown')
    expect(f.refreshAgentsOnHost).toHaveBeenCalledTimes(5)
    expect(f.inspectLocalCli).not.toHaveBeenCalled()
    expect(f.readCachedKeys).not.toHaveBeenCalled()
    expect(f.getConfig).not.toHaveBeenCalled()
    expect(f.inspectDesktops).not.toHaveBeenCalled()
    expect(f.inspectAntigravity).not.toHaveBeenCalled()
    expect(f.inspectHarness).not.toHaveBeenCalled()
    expect(f.readLocalChatAvailability).not.toHaveBeenCalled()
  })

  it('requires a fresh independent file check before treating an Orca launcher as an installed CLI in the queue', async () => {
    const f = fixture()
    f.settings.agentCmdOverrides.codex = ''
    f.refreshAgentsOnHost.mockResolvedValue({ agents: ['codex'], shellHydrationOk: true })
    expect(await f.inspectTerminalForInstall('codex')).toBe('not-detected')
    f.inspectLocalCli.mockResolvedValueOnce(true)
    expect(await f.inspectTerminalForInstall('codex')).toBe('installed')
    f.inspectLocalCli.mockRejectedValueOnce(new Error('private file'))
    expect(await f.inspectTerminalForInstall('codex')).toBe('failed')
    f.refreshAgentsOnHost.mockResolvedValueOnce({ agents: ['codex'], shellHydrationOk: false })
    expect(await f.inspectTerminalForInstall('codex')).toBe('failed')
    expect(f.inspectLocalCli.mock.calls).toEqual([['codex'], ['codex'], ['codex'], ['codex']])
    expect(f.inspectDesktops).not.toHaveBeenCalled()
    expect(f.readLocalChatAvailability).not.toHaveBeenCalled()
  })

  it('discards a queue file check if the account or the selected command changed meanwhile', async () => {
    const f = fixture()
    f.inspectLocalCli.mockImplementationOnce(async () => {
      f.settings.agentCmdOverrides.claude = '/custom/claude'
      return false
    })
    await expect(f.inspectTerminalForInstall('claude')).rejects.toThrow('工具设置已变化')
    f.settings.agentCmdOverrides.claude = ''
    f.inspectLocalCli.mockImplementationOnce(async () => {
      f.change({ siteId: 'xm', userId: 2, sessionRevision: 2 })
      return true
    })
    await expect(f.inspectTerminalForInstall('claude')).rejects.toThrow('登录状态已变化')
  })

  it('validates the lease before detection and again before reading local account evidence', async () => {
    const f = fixture()
    f.change(null)
    await expect(f.inspect()).rejects.toThrow('登录状态已变化')
    expect(f.getSettings).not.toHaveBeenCalled()
    expect(f.refreshAgentsOnHost).not.toHaveBeenCalled()
    expect(f.readLocalChatAvailability).not.toHaveBeenCalled()
    f.change({ siteId: 'xm', userId: 2, sessionRevision: 1 })
    f.refreshAgentsOnHost.mockImplementationOnce(async () => {
      f.change({ siteId: 'xm', userId: 2, sessionRevision: 2 })
      return { agents: ['codex'], shellHydrationOk: true }
    })
    await expect(f.inspect()).rejects.toThrow('登录状态已变化')
    expect(f.readCachedKeys).not.toHaveBeenCalled()
  })

  it('rejects a refresh if the command overrides changed before projection', async () => {
    const f = fixture()
    f.refreshAgentsOnHost.mockImplementation(async () => {
      f.settings.agentCmdOverrides.codex = 'different'
      return { agents: [], shellHydrationOk: true }
    })
    await expect(f.inspectForInstall()).rejects.toThrow('工具设置已变化')
    expect(f.readCachedKeys).not.toHaveBeenCalled()
  })

  it('rejects changes to enabled agents while per-tool probes are still running', async () => {
    const f = fixture()
    f.readCachedKeys.mockImplementationOnce(async () => {
      f.settings.disabledTuiAgents.push('claude')
      return []
    })
    await expect(f.inspectForInstall()).rejects.toThrow('工具设置已变化')
  })
})
