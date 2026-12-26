import { describe, expect, it, vi } from 'vitest'
import type { OrcaAdapterLease } from './orca'
import { inspectLocalOrcaTools, type LocalOrcaInspection } from './orca-tool-inspection'

function fixture() {
  let lease: OrcaAdapterLease | null = { siteId: 'xm', userId: 8, sessionRevision: 10 }
  const local = { exists: true, hasApiKey: false, actualBaseUrl: '', matchesRelay: false }
  const codex = { ...local, codexAuthMode: 'chatgpt' as const, accountEmail: 'hidden@example.test' }
  const getConfig = vi.fn(() => ({ providers: {
    codex, claude: { ...local, hasApiKey: true, matchesRelay: true, configurationAccountMatched: true },
    grok: { ...local, configurationOwnership: 'manual' as const },
  } }))
  const inspectOfficialLogin = vi.fn((id: string) => id === 'codex' ? true : id === 'grok' ? null : false)
  const installed = { installation: 'installed', configuration: 'custom', officialCredentials: 'unknown' } as const
  const readCachedKeys = vi.fn(async () => [])
  const desktop = vi.fn(async () => ({ claudeDesktop: installed, codexDesktop: installed, workbuddy: installed }))
  const deps: LocalOrcaInspection = {
    currentLease: () => lease,
    catalog: ['claude', 'codex', 'grok', 'dsh', 'antigravity', 'other', 'gemini'].map(id => ({
      id, label: id, command: 'private command', env: { key: 'secret' },
    })),
    localAvailability: new Map([
      ['codex', { chat: 'not-installed', terminal: 'available' }],
      ['claude', { chat: 'available', terminal: 'not-installed' }],
      ['grok', { chat: 'available', terminal: 'disabled' }],
      ['antigravity', { chat: 'available', terminal: 'available' }],
    ]),
    readCachedKeys, getConfig, inspectOfficialLogin, inspectLocalCli: async id => id === 'codex',
    inspectDesktops: desktop,
    inspectAntigravity: async () => ({ cli: { ...installed, installation: 'not-detected' }, desktop: installed }),
    inspectHarness: async () => installed,
  }
  return { deps, getConfig, inspectOfficialLogin, readCachedKeys, desktop, change(next: OrcaAdapterLease | null) { lease = next } }
}

describe('local workbench inspection', () => {
  it('requires independent evidence for a merged terminal hit and preserves uncertain searches', async () => {
    const { deps } = fixture()
    const inspectLocalCli = vi.fn(async () => false)
    const complete = await inspectLocalOrcaTools({ ...deps, inspectLocalCli })
    expect(complete.cli.codex.installation).toBe('not-detected')
    expect(complete.catalog.find(row => row.id === 'codex')?.terminal).toBe('available')
    const partial = await inspectLocalOrcaTools({ ...deps, inspectLocalCli, terminalDetectionFailed: true })
    expect(partial.cli.codex.installation).toBe('failed')
    const unreadable = await inspectLocalOrcaTools({ ...deps, inspectLocalCli: async () => { throw new Error('denied') } })
    expect(unreadable.cli.codex.installation).toBe('failed')
    expect((await inspectLocalOrcaTools({ ...deps, inspectLocalCli: undefined })).cli.codex.installation).toBe('unknown')
  })

  it('keeps the managed installation even if the login shell has not picked up its command', async () => {
    const { deps } = fixture()
    const inspectLocalCli = vi.fn(async () => true)
    const result = await inspectLocalOrcaTools({ ...deps, inspectLocalCli })
    expect(inspectLocalCli.mock.calls).toHaveLength(2)
    expect(inspectLocalCli).toHaveBeenCalledWith('claude')
    expect(inspectLocalCli).toHaveBeenCalledWith('codex')
    expect(result.cli.claude.installation).toBe('installed')
    expect(result.cli.codex.installation).toBe('installed')
    expect(result.cli.grok.installation).toBe('unknown')
    expect(result.catalog.find(entry => entry.id === 'claude')?.terminal).toBe('not-installed')
  })

  it('withholds install permission on an unreadable system location or incomplete shell search', async () => {
    const { deps } = fixture()
    const result = await inspectLocalOrcaTools({
      ...deps, inspectLocalCli: async () => { throw new Error('sensitive location') },
    })
    expect(result.cli.claude.installation).toBe('failed')
    expect(JSON.stringify(result)).not.toContain('sensitive location')
    const fallback = await inspectLocalOrcaTools({
      ...deps, localAvailability: new Map([['codex', { terminal: 'unknown', chat: 'available' }]]),
      terminalDetectionFailed: true, inspectLocalCli: async () => false,
    })
    expect(fallback.cli.codex.installation).toBe('failed')
    expect(fallback.cli.grok.installation).toBe('unknown')
  })

  it('discards a managed detection which completed after logout', async () => {
    const { deps, change } = fixture()
    await expect(inspectLocalOrcaTools({
      ...deps, inspectLocalCli: async () => { change(null); return true },
    })).rejects.toThrow('登录状态已变化')
  })

  it('keeps unsupported terminals even when the display catalog omits both surfaces, and rejects orphan facts', async () => {
    const { deps } = fixture()
    const result = await inspectLocalOrcaTools({
      ...deps,
      catalog: deps.catalog.filter(tool => tool.id !== 'grok'),
      localAvailability: new Map([
        ['claude', { terminal: 'unsupported', chat: 'unsupported' }],
        ['codex', { terminal: 'unsupported', chat: 'available' }],
        ['grok', { terminal: 'available', chat: 'available' }],
        ['antigravity', { terminal: 'unsupported', chat: 'unsupported' }],
      ]),
    })
    expect(result.catalog.map(tool => tool.id)).toEqual(['codex', 'dsh', 'other'])
    expect(result.cli.claude.installation).toBe('unsupported')
    expect(result.cli.codex.installation).toBe('unsupported')
    expect(result.cli.grok.installation).toBe('unknown')
    expect(result.cli.antigravity.installation).toBe('unsupported')
    expect(result.desktops.antigravity.installation).toBe('installed')
  })

  it('recognises the terminal found by the host separately from its connection and the native chat', async () => {
    const f = fixture()
    const result = await inspectLocalOrcaTools(f.deps)
    expect(result.cli.codex).toEqual({ installation: 'installed', configuration: 'official', officialCredentials: 'present' })
    expect(result.cli.claude).toEqual({ installation: 'not-detected', configuration: 'xingmang', officialCredentials: 'absent' })
    expect(result.cli.grok).toEqual({ installation: 'unknown', configuration: 'custom', officialCredentials: 'unknown' })
    expect(result.cli.antigravity.installation).toBe('installed')
    expect(result.cli.dsh.configuration).toBe('custom')
    expect(result.desktops.antigravity.installation).toBe('installed')
    expect(result.catalog.map(row => row.id)).not.toContain('gemini')
    expect(result.catalog.at(-1)).toMatchObject({ id: 'other', kind: 'more', accountSource: 'tool' })
    expect(Object.keys(result.cli)).not.toContain('other')
    expect(JSON.stringify(result)).not.toMatch(/hidden@|secret|private command|actualBaseUrl/)
    expect(f.getConfig).toHaveBeenCalledExactlyOnceWith(false, [])
    expect(f.inspectOfficialLogin.mock.calls.map(([id]) => id).sort()).toEqual(['claude', 'codex', 'grok'])
    expect(f.desktop).toHaveBeenCalledWith(expect.objectContaining({ owner: '["solov",8]' }))
  })

  it('keeps login evidence independent when the config cannot be read and never reports unreadable credentials as absent', async () => {
    const f = fixture()
    f.getConfig.mockImplementation(() => { throw new Error('private file') })
    const result = await inspectLocalOrcaTools(f.deps)
    expect(result.cli.codex).toEqual({ installation: 'installed', configuration: 'unknown', officialCredentials: 'present' })
    expect(JSON.stringify(result)).not.toContain('private file')
    const broken = fixture()
    const configs = broken.getConfig()
    Object.assign(configs.providers.codex, { codexAuthBroken: true })
    broken.getConfig.mockReturnValue(configs)
    broken.inspectOfficialLogin.mockReturnValue(false)
    expect((await inspectLocalOrcaTools(broken.deps)).cli.codex.officialCredentials).toBe('unknown')
  })

  it('uses the exact same Codex evidence for both surfaces and scopes owner by site', async () => {
    const f = fixture()
    f.change({ siteId: 'api', userId: 8, sessionRevision: 1 })
    const check = vi.fn(async (options: Parameters<LocalOrcaInspection['inspectDesktops']>[0]) => {
      expect(options.owner).toBe('["solov-api",8]')
      expect(options.readCodexConfiguration().codexAuthMode).toBe('chatgpt')
      expect(options.inspectCodexOfficialCredentials()).toBe(true)
      return f.desktop()
    })
    await inspectLocalOrcaTools({ ...f.deps, inspectDesktops: check })
    expect(check).toHaveBeenCalledOnce()
    expect(f.getConfig).toHaveBeenCalledOnce()
  })

  it('halts before reading files for signed-out or changed sessions, including returning to the same user', async () => {
    const f = fixture()
    f.change(null)
    await expect(inspectLocalOrcaTools(f.deps)).rejects.toThrow()
    expect(f.readCachedKeys).not.toHaveBeenCalled()
    const stale = fixture()
    stale.readCachedKeys.mockImplementation(async () => {
      stale.change({ siteId: 'xm', userId: 8, sessionRevision: 12 })
      return []
    })
    await expect(inspectLocalOrcaTools(stale.deps)).rejects.toThrow()
    expect(stale.getConfig).not.toHaveBeenCalled()
    expect(stale.desktop).not.toHaveBeenCalled()
  })

  it('discards late account results and isolates a failed optional probe from other tools', async () => {
    const f = fixture()
    const result = await inspectLocalOrcaTools({ ...f.deps, inspectHarness: async () => { throw new Error('secret') } })
    expect(result.cli.dsh.installation).toBe('failed')
    expect(result.cli.codex.installation).toBe('installed')
    const late = fixture()
    await expect(inspectLocalOrcaTools({ ...late.deps, inspectHarness: async () => {
      late.change({ siteId: 'api', userId: 8, sessionRevision: 10 })
      throw new Error('secret')
    } })).rejects.toThrow()
  })
})
