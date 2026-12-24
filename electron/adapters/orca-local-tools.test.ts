import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { SystemService } from '../system-service'
import type { LocalWorkbenchDesktopOptions } from '../workbench-desktop-inspection'
import type { OrcaAdapterLease } from './orca'
import type { LocalOrcaInventoryHost } from './orca-tool-inventory'
import { createOrcaLocalTools, type OrcaLocalToolsOptions } from './orca-local-tools'

const desktop = vi.hoisted(() => vi.fn())
vi.mock('../workbench-desktop-inspection', () => ({
  createLocalWorkbenchDesktopProbes: (options: LocalWorkbenchDesktopOptions) => options,
  inspectWorkbenchDesktops: desktop,
}))

function fixture() {
  const ids = ['codex', 'claude', 'grok', 'antigravity'] as const
  type Id = typeof ids[number]
  const host: LocalOrcaInventoryHost<Id> = {
    TUI_AGENT_AUTO_PICK_ORDER: ids,
    TUI_AGENT_DISPLAY_NAMES: { claude: 'Claude', codex: 'Codex', grok: 'Grok Build', antigravity: 'Antigravity' },
    KNOWN_TUI_AGENT_DETECTION_COMMANDS: ids.map(id => ({ id })),
    STRUCTURED_AGENT_RUNTIME_METADATA: ids.map(agent => ({ definition: { agent } })),
    getSettings: () => ({ disabledTuiAgents: [], agentCmdOverrides: {} }),
    refreshAgentsOnHost: async () => ({ agents: [], shellHydrationOk: true }),
  }
  const lease: OrcaAdapterLease = { siteId: 'xm', userId: 8, sessionRevision: 6 }
  let current: OrcaAdapterLease | null = lease
  const site = { id: 'solov', providerBaseUrls: { codex: 'https://test.invalid/openai', claude: 'https://test.invalid' } }
  const keys = [{ id: 2, provider: 'codex' as const, group: 'group', name: 'codex', key: 'private-key' }]
  const read = vi.fn(async (_userId: number) => keys)
  const getSiteId = vi.fn((): 'solov' | 'solov-api' => 'solov')
  const config = { exists: false, hasApiKey: false, matchesRelay: false, actualBaseUrl: '' }
  const getConfig = vi.fn(() => ({ providers: {
    claude: config, codex: { ...config, exists: true, codexAuthMode: 'chatgpt' as const, officialAccountEmail: 'private-email' },
    grok: config,
  } }))
  const absent = { installation: 'not-detected', configuration: 'missing', officialCredentials: 'unknown' } as const
  desktop.mockReset().mockResolvedValue({ codexDesktop: absent, claudeDesktop: absent, workbuddy: absent })
  const installed = vi.fn(async (id: string) => id === 'codex')
  const assertCanInstall = vi.fn(async () => {})
  const calls: string[] = []
  const opts: OrcaLocalToolsOptions = {
    currentLease: () => current,
    activeRelaySite: () => site,
    managedCliKeys: () => ({ getSiteId, read }),
    desktop: { platform: 'win32', architecture: 'x64', userHome: 'home', managerDataDirectory: 'data', env: {} },
    inspectHarness: async () => absent,
    service: {
      getConfig, inspectOfficialLogin: id => id === 'codex',
      workbenchInstall: {
        installed,
        async cli(id, _target, check, terminal) {
          await check()
          if (await terminal?.()) return
          calls.push(id)
        },
        async codexDesktop(_target, check) {
          await check()
          calls.push('desktop')
        },
        async claudeDesktop() { throw new Error('unexpected') },
      },
      antigravity: {
        inspectForWorkbench: async () => ({ cli: absent, desktop: absent }),
        installForWorkbench: async () => { throw new Error('unexpected') },
      },
    },
    installAccountCheck: { assertCanInstall },
    remoteFeatures: { assertOn: async () => {}, isOff: () => false },
  }
  const tools = createOrcaLocalTools(host, opts)
  return {
    tools, host, keys, site, read, getSiteId, getConfig, installed, assertCanInstall, calls, lease,
    change: (next: OrcaAdapterLease | null) => { current = next },
    target: { isDestroyed: () => false, send: vi.fn() },
  }
}

describe('native tool services for the active workbench account', () => {
  it('uses the existing CLI and shares the same Codex login evidence without returning private configuration', async () => {
    expectTypeOf<SystemService>().toMatchTypeOf<OrcaLocalToolsOptions['service']>()
    const f = fixture()
    const result = await f.tools.inspect()
    expect(f.read).toHaveBeenCalledExactlyOnceWith(8)
    expect(f.getConfig).toHaveBeenCalledExactlyOnceWith(false, f.keys)
    expect(result.cli.codex).toEqual({ installation: 'installed', configuration: 'official', officialCredentials: 'present' })
    expect(JSON.stringify(result)).not.toContain('private-')
    expect(f.assertCanInstall).not.toHaveBeenCalled()
    const probe: LocalWorkbenchDesktopOptions = desktop.mock.calls[0][0]
    expect(probe.owner).toBe('["solov",8]')
    expect(probe.inspectCodexOfficialCredentials()).toBe(true)
    expect((await probe.readCodexConfiguration()).codexAuthMode).toBe('chatgpt')
    await f.tools.install('codex', 'recommended', f.target)
    expect(f.calls).toEqual(['desktop'])
    expect(Object.keys(f.tools).sort()).toEqual(['inspect', 'install', 'refresh'])
  })

  it('uses the historical site after a switch and never reads keys belonging to the other site', async () => {
    const f = fixture()
    f.change({ ...f.lease, siteId: 'api', sessionRevision: 7 })
    await expect(f.tools.refresh()).rejects.toThrow('登录状态已变化')
    expect(f.read).not.toHaveBeenCalled()
    f.site.id = 'solov-api'
    await expect(f.tools.install('codex', 'recommended', f.target)).rejects.toThrow('登录状态已变化')
    expect(f.read).not.toHaveBeenCalled()
    f.getSiteId.mockReturnValue('solov-api')
    await f.tools.refresh()
    expect(f.read).toHaveBeenCalledExactlyOnceWith(8)
    expect(desktop.mock.calls[0][0].owner).toBe('["solov-api",8]')
    expect(f.calls).toEqual([])
  })

  it('rejects an account change during cached key lookup before reading or writing tool configuration', async () => {
    const f = fixture()
    f.read.mockImplementationOnce(async () => {
      f.change({ ...f.lease, sessionRevision: 10 })
      return f.keys
    })
    await expect(f.tools.install('codex', 'recommended', f.target)).rejects.toThrow('登录状态已变化')
    expect(f.getConfig).not.toHaveBeenCalled()
    expect(f.calls).toEqual([])
  })

  it('leaves a terminal discovered just before installation alone and still permits a verified missing CLI', async () => {
    const f = fixture()
    f.installed.mockResolvedValue(false)
    f.host.refreshAgentsOnHost = async (_host, selection) => ({
      agents: selection.onlyTuiAgent === 'codex' ? ['codex'] : [], shellHydrationOk: true,
    })
    await f.tools.install('codex', 'cli', f.target)
    expect(f.calls).toEqual([])
    await f.tools.install('claude', 'cli', f.target)
    expect(f.calls).toEqual(['claude'])
  })
})
