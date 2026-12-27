import { describe, expect, it } from 'vitest'
import type { AgentToolId } from '../ui-bridge/core/agents-contract'
import { buildAgentsSnapshot, cliUpdateTarget, describeLocation, type AgentToolFacts } from './tool-facts'

const home = 'C:\\Users\\zhang'

function cli(overrides: object = {}) {
  return {
    installed: true, version: '1.0.0', path: null, installDirectory: `${home}\\AppData\\Roaming\\npm`, latestVersion: '1.0.0', updateAvailable: false,
    installSource: 'npm', uninstall: { available: true, reason: null, manualCommand: null }, ...overrides,
  }
}

function provider(overrides: object = {}) {
  return { hasApiKey: true, matchesRelay: true, configurationOwnership: 'account', model: 'model-a', codexAuthMode: 'apikey', ...overrides }
}

function facts(overrides: { clis?: object; codexDesktop?: object; providers?: object; rest?: object } = {}): AgentToolFacts {
  return {
    system: {
      clis: { codex: cli(), claude: cli(), grok: cli({ installed: false }), gemini: cli({ installed: false }), ...overrides.clis },
      desktopApps: { codex: { installed: false, ...overrides.codexDesktop } },
    },
    externals: [], antigravity: { supported: true, cliInstalled: false, desktopInstalled: true, configured: true },
    harness: { installedVersion: '0.8.2', nodeVersion: '24.22.3', ready: true },
    config: { workspace: '', providers: { codex: provider(), claude: provider(), grok: provider(), gemini: provider(), ...overrides.providers } },
    officialProviders: [],
    ...overrides.rest,
  } as unknown as AgentToolFacts
}

function tool(id: AgentToolId, given: AgentToolFacts, platform: NodeJS.Platform = 'win32') {
  const snapshot = buildAgentsSnapshot(given, { operations: new Map(), needsRestart: new Set(), homeDirectory: home, platform, accountLabel: '当前账号' })
  return snapshot.tools.find((entry) => entry.id === id)
}

describe('agent tool facts', () => {
  it('keeps "not checked yet", "could not tell", and "not installed" apart', () => {
    expect(tool('codex', { officialProviders: [] })?.status).toEqual({ kind: 'checking' })
    expect(tool('codex', facts({ rest: { system: null } }))?.status).toEqual({ kind: 'unknown' })
    expect(tool('codex', facts({ clis: { codex: cli({ installed: false, detectionFailed: true }) } }))?.status).toEqual({ kind: 'unknown' })
    expect(tool('grok', facts())?.status).toEqual({ kind: 'not-installed' })
    expect(tool('codex', facts({ clis: { codex: cli({ unrecognizedInstall: true }) } }))?.status).toEqual({ kind: 'not-installed' })
    // 运行环境没了的 DeepSeek 用不了，再装一次。
    expect(tool('deepseek', facts({ rest: { harness: { installedVersion: '0.8.2', nodeVersion: null, ready: false } } }))?.status).toEqual({ kind: 'not-installed' })
  })

  it('claims the signed-in account only for a config proven to belong to it', () => {
    expect(tool('claude', facts())?.source).toBe('account')
    for (const own of [{ configurationOwnership: 'unknown' }, { configurationOwnership: 'manual', matchesRelay: false }, { configurationOwnership: 'changed' }, { matchesRelay: false }, { hasApiKey: false }]) {
      const view = tool('claude', facts({ providers: { claude: provider(own) } }))
      expect(view?.source, JSON.stringify(own)).toBeNull()
      expect(view?.modelId).toBeNull()
    }
    expect(tool('claude', facts({ providers: { claude: provider({ configurationOwnership: 'manual' }) } }))).toMatchObject({ source: 'customer-own-credential', modelId: null })
    // 客户填的正好是账号里那一把，也算他自己填的：自动写密钥照样不动它，得能点“账号”切回去。
    expect(tool('claude', facts({ providers: { claude: provider({ configurationOwnership: 'manual', configurationAccountMatched: true }) } }))?.source).toBe('customer-own-credential')
    expect(tool('claude', facts({ providers: { claude: provider({ configurationOwnership: 'unknown', configurationAccountMatched: true }) } }))?.source).toBe('account')
    expect(tool('claude', facts({ rest: { officialProviders: ['claude'] } }))?.source).toBe('official')
    expect(tool('codex', facts({ providers: { codex: provider({ codexAuthMode: 'chatgpt' }) } }))?.source).toBe('official')
  })

  it('lets the customer choose the same source again only when Grok needs a rebuild', () => {
    const grok = (configBroken: boolean, officialProviders: string[]) => tool('grok', facts({
      clis: { grok: cli() }, providers: { grok: provider({ configBroken }) }, rest: { officialProviders },
    }))
    expect(grok(true, ['grok'])?.source).toBeNull()
    expect(grok(true, [])?.source).toBeNull()
    expect(grok(false, ['grok'])?.source).toBe('official')
    expect(grok(false, [])?.source).toBe('account')
    expect(tool('claude', facts({ providers: { claude: provider({ configBroken: true }) }, rest: { officialProviders: ['claude'] } }))?.source).toBe('official')
  })

  it('offers no update or reinstall for a copy the customer installed another way', () => {
    const outside = cli({ installSource: 'path', updateAvailable: true, latestVersion: '2.0.0' })
    const view = tool('codex', facts({ clis: { codex: outside } }))
    expect(view?.status).toMatchObject({ kind: 'installed', updateVersion: null })
    expect(view?.canReinstall).toBe(false)
    // 官方安装器装的 Claude Code 能先卸再装回来，只有卸得掉时才给更新。
    const native = cli({ installSource: 'native', updateAvailable: true, latestVersion: '2.0.0' })
    expect(tool('claude', facts({ clis: { claude: native } }))?.status).toMatchObject({ updateVersion: '2.0.0' })
    const stuck = { ...native, uninstall: { available: false, reason: null, manualCommand: null } }
    expect(tool('claude', facts({ clis: { claude: stuck } }))?.status).toMatchObject({ updateVersion: null })
  })

  it('follows the verified version list before the newest version', () => {
    const advice = { recommendedVersion: '1.5.0', blockedReason: null, onRecommended: false, pinned: true, rollbackAvailable: true, recommendedIsNewer: true }
    const status = cli({ updateAvailable: true, latestVersion: '2.0.0', versionAdvice: advice }) as never
    expect(cliUpdateTarget('codex', status)).toEqual({ version: '1.5.0', label: '1.5.0' })
    const ahead = cli({ updateAvailable: true, latestVersion: '2.0.0', versionAdvice: { ...advice, recommendedIsNewer: false } }) as never
    expect(cliUpdateTarget('codex', ahead)).toBeNull()
  })

  it('never shows the user name in a location, and hides store folders', () => {
    expect(describeLocation(`${home}\\AppData\\Roaming\\npm`, home, 'win32')).toBe('用户文件夹\\AppData\\Roaming\\npm')
    expect(describeLocation('/Users/zhang/.xingmang/tools', '/Users/zhang', 'darwin')).toBe('用户文件夹/.xingmang/tools')
    expect(describeLocation('D:\\AI', home, 'win32')).toBe('D:\\AI')
    expect(describeLocation('C:\\Program Files\\WindowsApps\\OpenAI.Codex_1', home, 'win32')).toBeNull()
    expect(JSON.stringify(tool('codex', facts()))).not.toContain('zhang')
  })

  it('lists only the tools this computer can run', () => {
    expect(tool('antigravity', facts({ rest: { antigravity: { supported: false } } }))).toBeUndefined()
    expect(tool('workbuddy', facts(), 'linux')).toBeUndefined()
    expect(tool('codex', facts(), 'linux')).toBeDefined()
  })
})
