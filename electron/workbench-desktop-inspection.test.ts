import { describe, expect, it, vi } from 'vitest'
import type { ExternalClientConnectionStatus } from './external-client-contract'
import * as clients from './external-client-runtime'
import { createLocalWorkbenchDesktopProbes, inspectWorkbenchDesktops, type WorkbenchDesktopInspectionDependencies } from './workbench-desktop-inspection'

function connection(configurationSource: ExternalClientConnectionStatus['configurationSource']): ExternalClientConnectionStatus {
  return { configured: configurationSource === 'xingmang', configurationSource, configurationError: null, model: 'private-model' }
}

function probes(overrides: Partial<WorkbenchDesktopInspectionDependencies> = {}): WorkbenchDesktopInspectionDependencies {
  return {
    platform: 'win32',
    architecture: 'x64',
    inspectExternalInstallation: async (tool) => ({
      tool, installed: true, detectionError: null, path: '/private/client', workBuddyEditions: ['domestic', 'overseas'],
    }),
    inspectClaudeConnection: async () => ({ ...connection('missing'), officialAccount: true }),
    inspectWorkBuddyConnection: () => connection('xingmang'),
    inspectCodexInstallation: async () => ({ installed: true, version: 'private-version' }),
    readCodexConfiguration: () => ({
      exists: true, hasApiKey: true, actualBaseUrl: 'https://relay.invalid', matchesRelay: true, configurationOwnership: 'account',
    }),
    inspectCodexOfficialCredentials: () => null,
    ...overrides,
  }
}

const unknown = { configuration: 'unknown', officialCredentials: 'unknown' }

describe('inspectWorkbenchDesktops', () => {
  it('uses strict local probes to distinguish a damaged Claude app from a missing WorkBuddy app', async () => {
    const runtime = clients.createExternalClientRuntime({
      platform: 'darwin', architecture: 'arm64', userHome: '/Users/tester', getuid: () => 501,
      verifyPath: async (candidate) => {
        if (candidate === '/Applications/Claude.app') return candidate
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      },
    })
    const factory = vi.spyOn(clients, 'createExternalClientRuntime').mockReturnValueOnce(runtime)
    try {
      const local = createLocalWorkbenchDesktopProbes({
        ...probes(), platform: 'darwin', architecture: 'arm64', env: {}, userHome: '/Users/tester',
        managerDataDirectory: '/Users/tester/manager', owner: null,
        providerBaseUrls: { claude: 'https://relay.invalid', codex: 'https://relay.invalid/v1' },
      })
      const result = await inspectWorkbenchDesktops({ ...local, inspectCodexInstallation: probes().inspectCodexInstallation })
      expect(result.claudeDesktop).toStrictEqual({ installation: 'failed', ...unknown })
      expect(result.workbuddy).toStrictEqual({ installation: 'not-detected', ...unknown })
    } finally {
      factory.mockRestore()
    }
  })

  it('projects only local evidence and keeps the Claude account selector separate from credentials', async () => {
    const result = await inspectWorkbenchDesktops(probes({ platform: 'darwin', architecture: 'arm64' }))
    expect(result).toStrictEqual({
      claudeDesktop: { installation: 'installed', configuration: 'official', officialCredentials: 'unknown' },
      codexDesktop: { installation: 'installed', configuration: 'xingmang', officialCredentials: 'unknown' },
      workbuddy: { installation: 'installed', configuration: 'xingmang', officialCredentials: 'unknown' },
    })
  })

  it('never probes unsupported targets', async () => {
    const unexpected = vi.fn(() => { throw new Error('unexpected probe') })
    const unsupported = { installation: 'unsupported', ...unknown }
    for (const platform of ['linux', 'freebsd'] as const) {
      expect(await inspectWorkbenchDesktops(probes({
        platform, inspectExternalInstallation: unexpected, inspectCodexInstallation: unexpected,
      }))).toStrictEqual({ claudeDesktop: unsupported, workbuddy: unsupported, codexDesktop: unsupported })
    }
    expect(unexpected).not.toHaveBeenCalled()
  })

  it('distinguishes missing installations from inconclusive and failed inspections without reading leftover config', async () => {
    const unexpected = vi.fn(() => { throw new Error('unexpected config read') })
    const result = await inspectWorkbenchDesktops(probes({
      inspectExternalInstallation: async (tool) => ({
        tool, installed: false, path: null, detectionError: tool === 'workbuddy' ? '/private/error' : null,
      }),
      inspectCodexInstallation: async () => ({ installed: null, version: null }),
      inspectClaudeConnection: unexpected, inspectWorkBuddyConnection: unexpected,
      readCodexConfiguration: unexpected, inspectCodexOfficialCredentials: unexpected,
    }))
    expect(result).toStrictEqual({
      claudeDesktop: { installation: 'not-detected', ...unknown },
      workbuddy: { installation: 'failed', ...unknown },
      codexDesktop: { installation: 'failed', ...unknown },
    })
    expect(unexpected).not.toHaveBeenCalled()
  })

  it('keeps an empty probe error distinct from a confirmed absence', async () => {
    const result = await inspectWorkbenchDesktops(probes({
      inspectExternalInstallation: async (tool) => ({ tool, installed: false, path: null, detectionError: '' }),
    }))
    expect(result.claudeDesktop).toStrictEqual({ installation: 'failed', ...unknown })
  })

  it('contains failures per client and retains independently confirmed installation and credential evidence', async () => {
    const result = await inspectWorkbenchDesktops(probes({
      inspectExternalInstallation: async (tool) => {
        if (tool === 'workbuddy') throw new Error('/private/account')
        return { tool, installed: true, path: '/private/client', detectionError: null }
      },
      inspectClaudeConnection: async () => { throw new Error('/private/profile') },
      readCodexConfiguration: () => { throw new Error('private config') },
      inspectCodexOfficialCredentials: () => true,
    }))
    expect(result).toStrictEqual({
      claudeDesktop: { installation: 'installed', ...unknown },
      workbuddy: { installation: 'failed', ...unknown },
      codexDesktop: { installation: 'installed', configuration: 'unknown', officialCredentials: 'present' },
    })
  })

  it('requires every detected WorkBuddy edition to match and keeps other providers untouched', async () => {
    const readEdition = vi.fn<WorkbenchDesktopInspectionDependencies['inspectWorkBuddyConnection']>(
      (edition) => connection(edition === 'domestic' ? 'xingmang' : 'other'),
    )
    const result = await inspectWorkbenchDesktops(probes({
      inspectWorkBuddyConnection: readEdition,
      inspectClaudeConnection: async () => ({ ...connection('xingmang'), configured: false }),
    }))
    expect(readEdition.mock.calls).toEqual([['domestic'], ['overseas']])
    expect(result.workbuddy).toStrictEqual({ installation: 'installed', configuration: 'custom', officialCredentials: 'unknown' })
    expect(result.claudeDesktop.configuration).not.toBe('xingmang')
  })

  it('uses only the detected edition and does not assume a redirected or unreadable configuration is empty', async () => {
    const readEdition = vi.fn(() => null)
    const result = await inspectWorkbenchDesktops(probes({
      inspectExternalInstallation: async (tool) => ({
        tool, installed: true, path: '/private/path', detectionError: null, workBuddyEditions: ['overseas'],
      }),
      inspectWorkBuddyConnection: readEdition,
      inspectClaudeConnection: async () => connection('xingmang'),
    }))
    expect(readEdition.mock.calls).toEqual([['overseas']])
    expect(result.workbuddy.configuration).toBe('unknown')
    expect(result.claudeDesktop.configuration).toBe('xingmang')
  })

  it('does not reuse one edition when the other has incomplete or contradictory evidence', async () => {
    for (const other of [connection('missing'), connection('unknown'), { ...connection('other'), configured: true }]) {
      const result = await inspectWorkbenchDesktops(probes({
        inspectWorkBuddyConnection: (edition) => edition === 'domestic' ? connection('xingmang') : other,
        inspectClaudeConnection: async () => connection('missing'),
      }))
      expect(result.workbuddy.configuration).not.toBe('xingmang')
      expect(result.claudeDesktop.configuration).toBe('missing')
    }
  })

  it('accepts a verified Codex cache match but treats an unreadable auth file as inconclusive', async () => {
    const config = { exists: true, hasApiKey: true, matchesRelay: true, actualBaseUrl: 'https://relay.invalid', configurationAccountMatched: true }
    const verified = await inspectWorkbenchDesktops(probes({ readCodexConfiguration: async () => config }))
    expect(verified.codexDesktop.configuration).toBe('xingmang')
    const broken = await inspectWorkbenchDesktops(probes({
      readCodexConfiguration: () => ({ ...config, codexAuthBroken: true }),
      inspectCodexOfficialCredentials: () => false,
    }))
    expect(broken.codexDesktop).toStrictEqual({ installation: 'installed', ...unknown })
  })

  it('never infers account ownership or official credentials from a relay address, local key or mode alone', async () => {
    const config = { exists: true, hasApiKey: true, matchesRelay: true, actualBaseUrl: 'https://relay.invalid' }
    for (const variation of [
      {}, { configurationOwnership: 'manual' as const, configurationAccountMatched: true },
      { configurationOwnership: 'account' as const, codexProviderShadowed: true },
      { configurationOwnership: 'account' as const, configurationKeyReplaced: true },
      { configurationOwnership: 'account' as const, codexAuthMode: 'chatgpt' as const },
    ]) {
      const { codexDesktop } = await inspectWorkbenchDesktops(probes({
        readCodexConfiguration: () => ({ ...config, ...variation }),
        inspectCodexOfficialCredentials: () => { throw new Error('private credential store') },
      }))
      expect(codexDesktop).toStrictEqual({ installation: 'installed', configuration: 'custom', officialCredentials: 'unknown' })
    }
    const official = await inspectWorkbenchDesktops(probes({
      readCodexConfiguration: () => ({ exists: true, hasApiKey: false, matchesRelay: false, actualBaseUrl: '', codexAuthMode: 'chatgpt' }),
      inspectCodexOfficialCredentials: () => false,
    }))
    expect(official.codexDesktop).toStrictEqual({ installation: 'installed', configuration: 'official', officialCredentials: 'absent' })
  })
})
