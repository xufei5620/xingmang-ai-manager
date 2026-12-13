import { describe, expect, it } from 'vitest'
import type { ProviderConfigSummary, ProviderId } from '../../../../electron/ipc-contract'
import { relayProviderBaseUrls } from '../../../../electron/relay-sites'
import { accountSwitchTarget, brokenConfigRepairTarget, canSwitchToManagedInstall, canUninstallTool, ccSwitchLeftoverFor, brokenConfigOf, codexNeedsRepair, readyOnceRepaired, foreignKeyKind, switchAccountLabel, codexDesktopUpdateKind, codexDesktopVersionAdvice, configDirectoryMenuItem, connectionReady, externalInstallHint, greeting, isExternallyManagedInstall, isUnrecognizedInstall, officialAccountSubtitle, presentTools, providerFor, recommendedVersionVerb, revertVersion, rollbackVersion, sourceFor, spacedName, subscriptionWarning, toolAvailability, toolInstallDirectory, toolUpdateOffer, updateCheckFailure, updateButtonHint, updatesOutsideApp, versionSubtitle, type ToolboxSnapshot, type ToolPresentation } from './model'
import {
  writeManualSourceMarker,
  type SourceMarkerStorage,
} from './source-marker'

function memoryStorage(): SourceMarkerStorage {
  const values = new Map<string, string>()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
  }
}

const relayConfig = (): ProviderConfigSummary => ({
  exists: true,
  hasApiKey: true,
  matchesRelay: true,
  baseUrl: 'https://xm.solov.cc/v1',
  actualBaseUrl: 'https://xm.solov.cc/v1',
  model: 'fixture-model',
  apiKeyPreview: 'sk-***',
  dataDirectory: 'C:\\fixture',
  dataDirectoryExists: true,
  files: [],
  updatedAt: null,
})

describe('renderer tool source', () => {
  it.each(['claude', 'codex', 'grok'] as const)('keeps a %s native configuration conflict separate from login, repair and a foreign key', (provider) => {
    const config = { ...relayConfig(), configurationConflict: '请核对现有设置', codexAuthMode: 'chatgpt' as const, configurationOwnership: 'account' as const }
    expect(sourceFor(config, provider, null)).toBe('unknown')
    expect(connectionReady(config, provider, null)).toBe(false)
    expect(readyOnceRepaired({ ...config, codexProviderShadowed: true }, provider, null)).toBe(false)
    expect(foreignKeyKind(config, 'unknown')).toBeNull()
    expect(accountSwitchTarget({ source: 'unknown', configurationConflict: config.configurationConflict, status: { installed: true } as ToolPresentation['status'] })).toBeNull()
  })

  it('distinguishes a selected custom provider and a standalone Claude key from an official login', () => {
    const blank = { ...relayConfig(), actualBaseUrl: '', hasApiKey: false, matchesRelay: false }
    const codex = { ...blank, codexCustomProvider: true, codexAuthMode: 'chatgpt' as const }
    const claude = { ...blank, claudeCustomCredential: true }
    expect(sourceFor(codex, 'codex')).toBe('unknown')
    expect(sourceFor(claude, 'claude')).toBe('unknown')
    expect(connectionReady(codex, 'codex')).toBe(false)
    expect(connectionReady(claude, 'claude')).toBe(false)
  })

  it('recognises a Claude login without a separate settings file but never overrides custom sources', () => {
    const login = { ...relayConfig(), exists: false, actualBaseUrl: '', hasApiKey: false, matchesRelay: false, officialLoginPresent: true }
    expect(sourceFor(login, 'claude')).toBe('official')
    expect(sourceFor({ ...login, actualBaseUrl: 'https://fixture.invalid' }, 'claude')).toBe('unknown')
    expect(sourceFor({ ...login, claudeCustomCredential: true }, 'claude')).toBe('unknown')
    expect(sourceFor({ ...login, officialLoginPresent: false }, 'claude')).toBe('missing')
  })

  it('only advertises uninstall when native status confirms it is available', () => {
    expect(canUninstallTool({ uninstall: { available: true, reason: null, manualCommand: null } })).toBe(true)
    expect(canUninstallTool({ uninstall: { available: false, reason: '外部安装', manualCommand: 'manual' } })).toBe(false)
    expect(canUninstallTool({ uninstall: undefined }, true)).toBe(true)
    expect(canUninstallTool(undefined)).toBe(false)
  })

  it('treats Grok as on its own account only when a Grok login exists', () => {
    const storage = memoryStorage()
    const blank = { ...relayConfig(), hasApiKey: false, matchesRelay: false, actualBaseUrl: '', exists: true }
    expect(sourceFor(blank, 'grok', storage)).toBe('missing')
    expect(sourceFor({ ...blank, grokLoginMode: 'oidc' }, 'grok', storage)).toBe('official')
  })

  // Codex 的「DeepSeek 开放平台」来源（客户自己的 DeepSeek 密钥）：地址不是当前账号的站，但不是「别家的密钥」。
  it('reads the DeepSeek platform as its own ready source for Codex only, never as a foreign key', () => {
    const storage = memoryStorage()
    const deepSeek = { ...relayConfig(), matchesRelay: false, actualBaseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', codexDeepSeek: true, configurationOwnership: 'manual' as const }
    expect(sourceFor(deepSeek, 'codex', storage)).toBe('deepseek')
    expect(connectionReady(deepSeek, 'codex', storage)).toBe(true)
    expect(connectionReady({ ...deepSeek, model: ' ' }, 'codex', storage)).toBe(false)
    expect(foreignKeyKind(deepSeek, 'deepseek')).toBeNull()
    expect(ccSwitchLeftoverFor({ ...deepSeek, ccSwitchLeftover: 'provider' }, 'codex', 'deepseek', storage)).toBeNull()
    // 没有密钥的、别的工具带着这个标记的（不会有），都不算。
    expect(sourceFor({ ...deepSeek, hasApiKey: false }, 'codex', storage)).not.toBe('deepseek')
    expect(sourceFor(deepSeek, 'claude', storage)).toBe('unknown')
    // 登录方式换成了 ChatGPT，地址还在另一家，不能把它当成已接通的官方账号。
    const mixed = { ...deepSeek, codexAuthMode: 'chatgpt' as const }
    expect(sourceFor(mixed, 'codex', storage)).toBe('unknown')
    expect(connectionReady(mixed, 'codex', storage)).toBe(false)
  })

  it('never treats an unreadable file as a working connection', () => {
    const config = { ...relayConfig(), configurationOwnership: 'account' as const }
    expect(connectionReady({ ...config, configBroken: true }, 'claude')).toBe(false)
    expect(connectionReady({ ...config, codexAuthBroken: true }, 'codex')).toBe(false)
    expect(connectionReady({ ...config, codexAuthMode: 'chatgpt', actualBaseUrl: 'https://other.invalid', matchesRelay: false }, 'codex')).toBe(false)
  })

  it('keeps the account source but not readiness when Codex ignores the relay table', () => {
    const storage = memoryStorage()
    const shadowed = { ...relayConfig(), configurationOwnership: 'account' as const, codexProviderShadowed: true }
    expect(sourceFor(shadowed, 'codex', storage)).toBe('account')
    expect(connectionReady(shadowed, 'codex', storage)).toBe(false)
    expect(codexNeedsRepair(shadowed, 'codex')).toBe(true)
    expect(readyOnceRepaired(shadowed, 'codex', storage)).toBe(true)
    expect(accountSwitchTarget({ source: 'account', status: { installed: true } as ToolPresentation['status'] })).toBe('official')
    expect(codexNeedsRepair(shadowed, 'claude')).toBe(false)
    expect(readyOnceRepaired({ ...shadowed, model: '' }, 'codex', storage)).toBe(false)
    expect(readyOnceRepaired({ ...shadowed, codexProviderShadowed: false }, 'codex', storage)).toBe(false)
  })

  // 2026-10-02 客户的「无法加载组织设置」：Codex 自己读不了 config.toml。修的时候不换账号来源。
  it('flags a Codex config Codex cannot read and repairs it on the account it already uses', () => {
    const broken = { ...relayConfig(), configurationOwnership: 'account' as const, configBroken: true }
    expect(brokenConfigOf(broken, 'codex')).toBe('codexConfig')
    expect(brokenConfigOf({ ...broken, codexAuthBroken: true }, 'codex')).toBe('codexConfig')
    expect(brokenConfigOf(relayConfig(), 'codex')).toBeNull()
    expect(brokenConfigRepairTarget('codexConfig', { codexAuthMode: 'chatgpt', actualBaseUrl: '' })).toBe('official')
    expect(brokenConfigRepairTarget('codexConfig', { codexAuthMode: 'apikey', actualBaseUrl: '' })).toBe('account')
    expect(brokenConfigRepairTarget('codexConfig', { codexAuthMode: null, actualBaseUrl: '' })).toBe('account')
    expect(brokenConfigRepairTarget('codexConfig', { actualBaseUrl: '' })).toBe('account')
  })

  // 已知44：Codex 读不了 auth.json 时当成没登录；Claude Code 读不了 settings.json 时星芒会把它认成官方账号。
  // 已下线的 Gemini CLI（yoyo 2026-10-14）首页不再显示，它的配置坏了也不再出这一行。
  it('flags the other files the tools cannot read and keeps an official login official', () => {
    expect(brokenConfigOf({ codexAuthBroken: true }, 'codex')).toBe('codexAuth')
    expect(brokenConfigOf({ configBroken: true }, 'claude')).toBe('claudeSettings')
    expect(brokenConfigOf({ configBroken: true }, 'gemini')).toBeNull()
    expect(brokenConfigOf({ configBroken: true }, 'grok')).toBeNull()
    expect(brokenConfigOf({ codexAuthBroken: true }, 'claude')).toBeNull()
    expect(brokenConfigOf({ configBroken: false, codexAuthBroken: false }, 'codex')).toBeNull()

    const relay = relayConfig()
    expect(brokenConfigRepairTarget('codexAuth', relay)).toBe('account')
    expect(brokenConfigRepairTarget('codexAuth', { ...relay, codexAuthMode: 'chatgpt' })).toBe('official')
    expect(brokenConfigRepairTarget('codexAuth', { ...relay, actualBaseUrl: '' })).toBe('official')
    expect(brokenConfigRepairTarget('claudeSettings', { ...relay, actualBaseUrl: '' })).toBe('account')
  })

  it('distinguishes marked manual relay keys and keeps them launch-ready', () => {
    const storage = memoryStorage()
    const config = relayConfig()
    expect(sourceFor(config, 'codex', storage)).toBe('unknown')

    writeManualSourceMarker(storage, config.baseUrl, 'codex', true)
    expect(sourceFor(config, 'codex', storage)).toBe('manual')
    expect(connectionReady(config, 'codex', storage)).toBe(true)
    expect(providerFor('codexDesktop')).toBe('codex')
  })

  describe('known routes for the same relay site', () => {
    const primaryBaseUrl = relayProviderBaseUrls('solov', 'primary').codex
    const directBaseUrl = relayProviderBaseUrls('solov', 'direct').codex
    const routes = [
      { baseUrl: 'https://xm.solov.cc/v1', actualBaseUrl: 'https://38.147.105.28:8443/v1' },
      { baseUrl: 'https://38.147.105.28:8443/v1', actualBaseUrl: 'https://xm.solov.cc/v1' },
      { baseUrl: primaryBaseUrl, actualBaseUrl: directBaseUrl },
      { baseUrl: directBaseUrl, actualBaseUrl: primaryBaseUrl },
    ]

    it.each(routes)('recognizes the current account through $actualBaseUrl', (route) => {
      const config = { ...relayConfig(), ...route, configurationOwnership: 'changed' as const, configurationAccountMatched: true }
      expect(sourceFor(config, 'codex', null)).toBe('account')
      expect(connectionReady(config, 'codex', null)).toBe(true)
      expect(sourceFor({ ...config, configurationAccountMatched: false }, 'codex', null)).toBe('changed')
    })

    it.each(routes)('preserves manual ownership through $actualBaseUrl', (route) => {
      const storage = memoryStorage()
      const config = { ...relayConfig(), ...route, configurationOwnership: 'changed' as const, configurationAccountMatched: true }
      expect(sourceFor({ ...config, configurationOwnership: 'manual' }, 'codex', null)).toBe('manual')
      writeManualSourceMarker(storage, config.baseUrl, 'codex', true)
      expect(sourceFor(config, 'codex', storage)).toBe('manual')
      expect(connectionReady(config, 'codex', storage)).toBe(true)
    })

    it.each(routes)('keeps stale ChatGPT tokens over $actualBaseUrl in the repair state', (route) => {
      const storage = memoryStorage()
      const config = {
        ...relayConfig(), ...route, hasApiKey: false, matchesRelay: false,
        codexAuthMode: 'chatgpt' as const, configurationOwnership: 'account' as const,
      }
      writeManualSourceMarker(storage, config.baseUrl, 'codex', true)
      expect(sourceFor(config, 'codex', storage)).toBe('changed')
      expect(connectionReady(config, 'codex', storage)).toBe(false)
      expect(sourceFor({ ...config, actualBaseUrl: '' }, 'codex', storage)).toBe('official')
    })

    it.each([
      'https://api.solov.cc/v1',
      'https://other.example/v1',
      'https://xm-direct.solov.cc.evil.example/v1',
    ])('does not turn a different site into the current account: %s', (actualBaseUrl) => {
      const config = {
        ...relayConfig(), actualBaseUrl, matchesRelay: false,
        configurationOwnership: 'account' as const, configurationAccountMatched: true,
      }
      const storage = memoryStorage()
      writeManualSourceMarker(storage, config.baseUrl, 'codex', true)
      expect(sourceFor(config, 'codex', storage)).toBe('unknown')
      expect(connectionReady(config, 'codex', storage)).toBe(false)
    })
  })

  describe('a configuration CC Switch left behind', () => {
    it('only counts while the source is unconfirmed or edited', () => {
      const storage = memoryStorage()
      const config: ProviderConfigSummary = { ...relayConfig(), matchesRelay: false, actualBaseUrl: 'https://elsewhere.example', ccSwitchLeftover: 'provider' }
      expect(ccSwitchLeftoverFor(config, 'claude', 'unknown', storage)).toBe('provider')
      expect(ccSwitchLeftoverFor({ ...config, ccSwitchLeftover: 'proxy' }, 'claude', 'changed', storage)).toBe('proxy')
      for (const source of ['account', 'manual', 'official', 'missing'] as const) expect(ccSwitchLeftoverFor(config, 'claude', source, storage)).toBeNull()
      expect(ccSwitchLeftoverFor({ ...config, ccSwitchLeftover: undefined }, 'claude', 'unknown', storage)).toBeNull()
      expect(ccSwitchLeftoverFor(undefined, 'claude', 'unknown', storage)).toBeNull()
    })

    it('stops nagging once the user keeps the configuration as it is', () => {
      const storage = memoryStorage()
      const config: ProviderConfigSummary = { ...relayConfig(), matchesRelay: false, actualBaseUrl: 'https://elsewhere.example', ccSwitchLeftover: 'provider' }
      writeManualSourceMarker(storage, config.baseUrl, 'claude', true)
      expect(ccSwitchLeftoverFor(config, 'claude', 'unknown', storage)).toBeNull()
      // 标记是按工具记的，别的工具照旧提醒。
      expect(ccSwitchLeftoverFor(config, 'grok', 'unknown', storage)).toBe('provider')
    })
  })

  describe('a configuration this app wrote and someone else edited', () => {
    it('calls it changed instead of a third-party configuration', () => {
      const storage = memoryStorage()
      const config: ProviderConfigSummary = { ...relayConfig(), configurationOwnership: 'changed' }
      expect(sourceFor(config, 'codex', storage)).toBe('changed')
      // 连接判断照旧:配置还指着当前账号的服务,只是那把 Key 未必还对。
      expect(connectionReady(config, 'codex', storage)).toBe(true)
    })

    it('stays quiet once the user keeps the current configuration', () => {
      const storage = memoryStorage()
      const config: ProviderConfigSummary = { ...relayConfig(), configurationOwnership: 'changed' }
      writeManualSourceMarker(storage, config.baseUrl, 'codex', true)
      expect(sourceFor(config, 'codex', storage)).toBe('manual')
    })

    it('stays quiet when the edited key is one this account already has', () => {
      const storage = memoryStorage()
      expect(sourceFor({ ...relayConfig(), configurationOwnership: 'changed', configurationAccountMatched: true }, 'codex', storage)).toBe('account')
    })

    it('never overrides an official sign-in', () => {
      const storage = memoryStorage()
      expect(sourceFor({ ...relayConfig(), configurationOwnership: 'changed', codexAuthMode: 'chatgpt', actualBaseUrl: '' }, 'codex', storage)).toBe('official')
    })

    it('calls a ChatGPT sign-in over a config that still points at the account service changed, not official', () => {
      // Codex sends the ChatGPT token to whatever config.toml points at: this
      // half-switched state fails every request with 401 while looking official.
      const storage = memoryStorage()
      const halfSwitched = { ...relayConfig(), hasApiKey: false, matchesRelay: false, codexAuthMode: 'chatgpt' as const }
      expect(sourceFor(halfSwitched, 'codex', storage)).toBe('changed')
      expect(sourceFor({ ...halfSwitched, actualBaseUrl: 'https://xm.solov.cc/v1/' }, 'codex', storage)).toBe('changed')
      expect(connectionReady(halfSwitched, 'codex', storage)).toBe(false)
      expect(sourceFor({ ...halfSwitched, actualBaseUrl: '' }, 'codex', storage)).toBe('official')
    })

    it('falls back to the third-party reading once the configuration points elsewhere', () => {
      const storage = memoryStorage()
      expect(sourceFor({
        ...relayConfig(), configurationOwnership: 'changed',
        matchesRelay: false, actualBaseUrl: 'https://other.example/v1',
      }, 'codex', storage)).toBe('unknown')
    })
  })

  it('does not let a marker override official, third-party, or missing state', () => {
    const storage = memoryStorage()
    const config = relayConfig()
    writeManualSourceMarker(storage, config.baseUrl, 'codex', true)

    expect(
      sourceFor({ ...config, codexAuthMode: 'chatgpt', actualBaseUrl: '' }, 'codex', storage),
    ).toBe('official')
    expect(
      sourceFor(
        {
          ...config,
          matchesRelay: false,
          actualBaseUrl: 'https://other.example/v1',
        },
        'codex',
        storage,
      ),
    ).toBe('unknown')
    expect(
      sourceFor(
        {
          ...config,
          exists: false,
          hasApiKey: false,
          matchesRelay: false,
          actualBaseUrl: '',
          model: '',
        },
        'codex',
        storage,
      ),
    ).toBe('missing')
  })

  it('uses durable ownership and conservatively preserves unmarked keys when browser storage fails', () => {
    const broken: SourceMarkerStorage = { getItem: () => { throw new Error('unavailable') }, setItem() {}, removeItem() {} }
    expect(sourceFor(relayConfig(), 'codex', broken)).toBe('unknown')
    expect(sourceFor({ ...relayConfig(), configurationOwnership: 'manual' }, 'codex', null)).toBe('manual')
    expect(sourceFor({ ...relayConfig(), configurationOwnership: 'account' }, 'codex', broken)).toBe('account')
    expect(connectionReady(relayConfig(), 'codex', broken)).toBe(true)
  })

  it.each(['claude', 'codex', 'grok'] as ProviderId[])('recognizes a read-only account match for %s without changing its persisted ownership', (provider) => {
    const config = { ...relayConfig(), configurationOwnership: 'unknown' as const, configurationAccountMatched: true }
    expect(sourceFor(config, provider, null)).toBe('account')
    expect(connectionReady(config, provider, null)).toBe(true)
    expect(config.configurationOwnership).toBe('unknown')
    expect(sourceFor({ ...config, configurationAccountMatched: false }, provider, null)).toBe('unknown')
    expect(sourceFor({ ...config, matchesRelay: false }, provider, null)).toBe('unknown')
    expect(sourceFor({ ...config, hasApiKey: false }, provider, null)).not.toBe('account')
    expect(connectionReady({ ...config, model: '' }, provider, null)).toBe(false)
  })

  it('keeps official and manual choices above account matching, including an unknown key with a local manual marker', () => {
    const storage = memoryStorage()
    const matched = { ...relayConfig(), configurationOwnership: 'unknown' as const, configurationAccountMatched: true }
    writeManualSourceMarker(storage, matched.baseUrl, 'codex', true)
    expect(sourceFor(matched, 'codex', storage)).toBe('manual')
    expect(sourceFor({ ...matched, configurationOwnership: 'manual' }, 'codex', null)).toBe('manual')
    expect(sourceFor({ ...matched, configurationOwnership: 'account' }, 'codex', storage)).toBe('account')
    expect(sourceFor({ ...matched, codexAuthMode: 'chatgpt', actualBaseUrl: '' }, 'codex', storage)).toBe('official')
    const broken: SourceMarkerStorage = { getItem() { throw new Error('unavailable') }, setItem() {}, removeItem() {} }
    expect(sourceFor(matched, 'codex', broken)).toBe('account')
  })

  // 主进程的配置里仍按 ProviderId 全集带着已下线的 Gemini CLI，首页那几行只出还在用的工具。
  it('presents matched provider configurations as ready tool rows, leaves out the retired Gemini CLI and writes no source markers', () => {
    const providers = Object.fromEntries((['claude', 'codex', 'grok', 'gemini'] as const).map((provider) => [provider,
      { ...relayConfig(), configurationOwnership: 'unknown', configurationAccountMatched: true },
    ]))
    const status = { installed: true, version: '1.0.0', path: '/fixture' }
    const snapshot = { config: { providers }, platform: { codexDesktop: { launch: true } },
      system: { clis: { claude: status, codex: status, grok: status, gemini: status }, desktopApps: { codex: { ...status, appVersion: '1.0.0' } } },
    } as ToolboxSnapshot
    const before = structuredClone(snapshot)
    const storage: SourceMarkerStorage = { getItem: () => null, setItem() { throw new Error('must not write') }, removeItem() { throw new Error('must not write') } }
    const rows = presentTools(snapshot, storage)
    expect(rows.map((row) => row.id).sort()).toEqual(['claude', 'codex', 'codexDesktop', 'grok'])
    expect(rows.every((row) => row.source === 'account' && row.configured)).toBe(true)
    expect(snapshot).toEqual(before)
  })

  it('says a failed detection in Chinese on the home tool row and keeps the English reason off screen', () => {
    // status.detectionError is whatever describeProbeFailure got from the probe.
    // The English original goes to the runtime log (ipc.ts), not the row subtitle.
    const providers = Object.fromEntries((['claude', 'codex', 'grok', 'gemini'] as const).map((provider) => [provider, relayConfig()]))
    const status = { installed: true, version: '1.0.0', path: '/fixture' }
    const failed = { ...status, detectionFailed: true, detectionError: "EPERM: operation not permitted, scandir 'C:\\Users\\yoyo\\AppData\\Roaming\\npm'" }
    const rows = presentTools({ config: { providers }, platform: { codexDesktop: { launch: true } },
      system: { clis: { claude: failed, codex: { ...status, detectionFailed: true, detectionError: null }, grok: status, gemini: status },
        desktopApps: { codex: { ...status, appVersion: '1.0.0', detectionFailed: true, detectionError: '读取 C:\\Users\\yoyo\\AppData 失败' } } },
    } as unknown as ToolboxSnapshot, memoryStorage())
    const claude = rows.find((row) => row.id === 'claude')
    expect(claude?.error).toBe('无权读取该工具的文件，通常是被安全软件拦截。请点击「重新检测」；如仍失败，请在「反馈与客服」页导出报告并发送给客服。')
    expect(claude?.error).not.toContain('EPERM')
    // 主进程本来就说中文的照旧显示，只把路径脱敏（R-S7b）。
    expect(rows.find((row) => row.id === 'codexDesktop')?.error).toBe('读取 本机路径 失败')
    // 探测失败但主进程没给原因时,原来的中文兜底文案不变。
    expect(rows.find((row) => row.id === 'codex')?.error).toBe('工具检测未完成')
    expect(rows.find((row) => row.id === 'grok')?.error).toBeNull()
  })

  it('offers a desktop update only when the domestic line has a newer package than the official feed alone claims', () => {
    const providers = Object.fromEntries((['claude', 'codex', 'grok', 'gemini'] as const).map((provider) => [provider, relayConfig()]))
    const cli = { installed: true, version: '1.0.0', path: '/fixture', updateAvailable: true, latestVersion: '1.1.0' }
    const desktopRow = (desktop: Record<string, unknown>) => {
      const snapshot = { config: { providers }, platform: { codexDesktop: { launch: true } },
        system: {
          clis: { claude: cli, codex: cli, grok: cli, gemini: cli },
          desktopApps: { codex: { ...cli, appVersion: '1.0.0', ...desktop } },
        },
      } as unknown as ToolboxSnapshot
      return presentTools(snapshot, memoryStorage())
    }

    // 官方清单领先商店和国内下载线路: 更新按钮装不到任何包, 所以不出现。
    const storeCurrent = desktopRow({ updateState: 'available', mirrorUpdateAvailable: false, latestVersion: '1.1.0' })
    expect(storeCurrent.find((row) => row.id === 'codexDesktop')?.updateAvailable).toBe(false)
    // CLI 走 npm, 不受这条线路影响, 仍按原字段显示。
    expect(storeCurrent.find((row) => row.id === 'codex')?.updateAvailable).toBe(true)

    expect(desktopRow({ updateState: 'available', mirrorUpdateAvailable: true, latestVersion: '1.1.0' })
      .find((row) => row.id === 'codexDesktop')?.updateAvailable).toBe(true)
    expect(desktopRow({ updateState: 'latest', mirrorUpdateAvailable: false, latestVersion: '1.0.0', updateAvailable: false })
      .find((row) => row.id === 'codexDesktop')?.updateAvailable).toBe(false)
    // 探测没有结论时不催更新, 免得按钮同样装不上。
    expect(desktopRow({ updateState: 'available', mirrorUpdateAvailable: null, latestVersion: '1.1.0' })
      .find((row) => row.id === 'codexDesktop')?.updateAvailable).toBe(false)
    expect(desktopRow({ updateState: undefined, mirrorUpdateAvailable: true, latestVersion: '1.1.0' })
      .find((row) => row.id === 'codexDesktop')?.updateAvailable).toBe(false)
  })

  it('names the three desktop update states the official feed alone cannot distinguish', () => {
    expect(codexDesktopUpdateKind({ updateState: 'latest', mirrorUpdateAvailable: false })).toBe('latest')
    expect(codexDesktopUpdateKind({ updateState: 'available', mirrorUpdateAvailable: true })).toBe('installable')
    expect(codexDesktopUpdateKind({ updateState: 'available', mirrorUpdateAvailable: false })).toBe('store-current')
    expect(codexDesktopUpdateKind({ updateState: 'available', mirrorUpdateAvailable: null })).toBe('unknown')
    expect(codexDesktopUpdateKind({ updateState: 'unknown', mirrorUpdateAvailable: true })).toBe('unknown')
    expect(codexDesktopUpdateKind({ mirrorUpdateAvailable: true })).toBe('unknown')
  })

  it('carries each CLI version advice through and never gives the desktop app a CLI advice', () => {
    const providers = Object.fromEntries((['claude', 'codex', 'grok', 'gemini'] as const).map((provider) => [provider, relayConfig()]))
    const status = { installed: true, version: '2.1.276', path: '/fixture' }
    const advice = { recommendedVersion: '2.1.277', blockedReason: '每次请求都 400', onRecommended: false, pinned: true, rollbackAvailable: true }
    const snapshot = { config: { providers }, platform: { codexDesktop: { launch: true } },
      system: {
        clis: { claude: { ...status, versionAdvice: advice }, codex: status, grok: status, gemini: status },
        desktopApps: { codex: { ...status, appVersion: '1.0.0', versionAdvice: advice } },
      },
    } as unknown as ToolboxSnapshot
    const rows = presentTools(snapshot, memoryStorage())
    expect(rows.find((row) => row.id === 'claude')?.versionAdvice).toEqual(advice)
    expect(rows.find((row) => row.id === 'codex')?.versionAdvice).toBeNull()
    expect(rows.find((row) => row.id === 'codexDesktop')?.versionAdvice).toBeNull()
  })

  it('marks the desktop version that is known not to start, without a version to switch to', () => {
    const providers = Object.fromEntries((['claude', 'codex', 'grok', 'gemini'] as const).map((provider) => [provider, relayConfig()]))
    const cli = { installed: true, version: '0.156.1', path: '/fixture' }
    const snapshot = { config: { providers }, platform: { codexDesktop: { launch: true } },
      system: {
        clis: { claude: cli, codex: cli, grok: cli, gemini: cli },
        desktopApps: { codex: { installed: true, version: '26.924.2738.0', appVersion: '26.924.2738', path: '/fixture' } },
      },
    } as unknown as ToolboxSnapshot
    const desktop = presentTools(snapshot, memoryStorage()).find((row) => row.id === 'codexDesktop')
    expect(desktop?.versionAdvice?.blockedReason).toContain('该版本（26.924.2738.0）在部分电脑上无法打开')
    expect(desktop?.versionAdvice?.recommendedVersion).toBeNull()
    expect(desktop && rollbackVersion(desktop)).toBeNull()
    expect(desktop && versionSubtitle(desktop)).toBe('26.924.2738')

    expect(codexDesktopVersionAdvice({ installed: true, version: '26.925.100.0', appVersion: null })).toBeNull()
    expect(codexDesktopVersionAdvice({ installed: false, version: '26.924.2738.0', appVersion: null })).toBeNull()
  })
})

describe('renderer CLI version advice', () => {
  const row = (versionAdvice: ToolPresentation['versionAdvice'], currentVersion: string | null = '2.1.276') => ({
    currentVersion,
    versionAdvice,
    status: { installed: currentVersion !== null, version: currentVersion, path: null, installDirectory: null },
  })

  it('shows only the version when no list applies or the version is already recommended', () => {
    expect(versionSubtitle(row(null))).toBe('2.1.276')
    expect(versionSubtitle(row({ recommendedVersion: '2.1.276', blockedReason: null, onRecommended: true, pinned: true, rollbackAvailable: false }))).toBe('2.1.276')
  })

  it('names the recommended version when the installed one merely differs', () => {
    expect(versionSubtitle(row({ recommendedVersion: '2.1.277', blockedReason: null, onRecommended: false, pinned: true, rollbackAvailable: true })))
      .toBe('2.1.276（推荐 2.1.277）')
  })

  it('says what the recommended version fixes next to its number and on the update button', () => {
    const advice = { recommendedVersion: '2.1.277', blockedReason: null, onRecommended: false, pinned: true, rollbackAvailable: true, recommendedIsNewer: true, recommendedNote: '修好了一个会让每次提问都失败的问题' }
    expect(versionSubtitle(row(advice))).toBe('2.1.276（推荐 2.1.277：修好了一个会让每次提问都失败的问题）')
    expect(updateButtonHint(row(advice))).toBe('更新到 2.1.277：修好了一个会让每次提问都失败的问题')
    expect(updateButtonHint(row({ ...advice, recommendedNote: undefined }))).toBeUndefined()
    expect(updateButtonHint(row(null))).toBeUndefined()
  })

  it('stops recommending once the user chose to follow the latest release', () => {
    expect(versionSubtitle(row({ recommendedVersion: '2.1.277', blockedReason: null, onRecommended: false, pinned: false, rollbackAvailable: false })))
      .toBe('2.1.276')
  })

  it('says the installed version has a known problem when the list blocks it', () => {
    expect(versionSubtitle(row({ recommendedVersion: '2.1.277', blockedReason: '每次请求都 400', onRecommended: false, pinned: false, rollbackAvailable: true })))
      .toBe('2.1.276（已知问题，建议回到 2.1.277）')
  })

  it('points forward when the recommended version is the newer one', () => {
    // Codex 0.155.0 is the case this exists for: the fix shipped as the next
    // patch release, so telling the customer to go "back" points them the
    // wrong way while the button installs the newer build.
    const advice = { recommendedVersion: '0.155.1', blockedReason: '这个版本每次都向中转索要推理摘要', onRecommended: false, pinned: true, rollbackAvailable: true, recommendedIsNewer: true }
    expect(versionSubtitle(row(advice, '0.155.0'))).toBe('0.155.0（已知问题，建议更新到 0.155.1）')
    expect(recommendedVersionVerb(row(advice, '0.155.0'))).toBe('更新到')
    expect(recommendedVersionVerb(row({ ...advice, recommendedIsNewer: undefined }, '0.155.0'))).toBe('回到')
    expect(recommendedVersionVerb(row(null))).toBe('回到')
  })

  it('offers a rollback target only for an installed tool the list can move', () => {
    const advice = { recommendedVersion: '2.1.277', blockedReason: null, onRecommended: false, pinned: true, rollbackAvailable: true }
    expect(rollbackVersion(row(advice) as ToolPresentation)).toBe('2.1.277')
    expect(rollbackVersion(row(advice, null) as ToolPresentation)).toBeNull()
    expect(rollbackVersion(row(null) as ToolPresentation)).toBeNull()
    expect(rollbackVersion(row({ ...advice, rollbackAvailable: false }) as ToolPresentation)).toBeNull()
  })

  it('offers the pre-update version only for an installed tool this app manages', () => {
    const installed = { installed: true, version: '2.1.282', path: '/fixture/claude', installDirectory: '/fixture' } as ToolPresentation['status']
    expect(revertVersion({ status: installed, revertVersion: '2.1.277' })).toBe('2.1.277')
    expect(revertVersion({ status: installed, revertVersion: null })).toBeNull()
    expect(revertVersion({ status: installed })).toBeNull()
    expect(revertVersion({ status: { ...installed, installed: false }, revertVersion: '2.1.277' })).toBeNull()
    expect(revertVersion({ status: { ...installed, installSource: 'native' }, revertVersion: '2.1.277' })).toBeNull()
  })
})

describe('renderer update offer for the start guide', () => {
  const pinnedOld = { recommendedVersion: '2.1.277', blockedReason: null, onRecommended: false, pinned: true, rollbackAvailable: true, recommendedIsNewer: true }
  const row = (overrides: Partial<Pick<ToolPresentation, 'id' | 'status' | 'updateAvailable' | 'latestVersion' | 'versionAdvice' | 'error'>> = {}): Pick<ToolPresentation, 'id' | 'status' | 'updateAvailable' | 'latestVersion' | 'versionAdvice' | 'error'> => ({
    id: 'claude',
    status: { installed: true, version: '2.1.42', path: null, installDirectory: null, installSource: 'npm' },
    updateAvailable: true,
    latestVersion: '2.1.280',
    versionAdvice: pinnedOld,
    error: null,
    ...overrides,
  })

  it('moves an old pinned install to the recommended version, not whatever is newest', () => {
    expect(toolUpdateOffer(row())).toEqual({ version: '2.1.277', target: '2.1.277', newer: true, knownIssue: false, manualHint: null })
    // The update check may have failed; the list alone still knows the install is behind.
    expect(toolUpdateOffer(row({ updateAvailable: false }))).toMatchObject({ version: '2.1.277', newer: true })
  })

  it('says nothing when the install is on or ahead of the recommended version', () => {
    expect(toolUpdateOffer(row({ versionAdvice: { ...pinnedOld, onRecommended: true, rollbackAvailable: false, recommendedIsNewer: undefined }, updateAvailable: false }))).toBeNull()
    // Ahead of a pinned recommendation the home page's update button would install the older
    // recommended build again, so the guide must not call this install "old".
    expect(toolUpdateOffer(row({ versionAdvice: { ...pinnedOld, recommendedIsNewer: undefined } }))).toBeNull()
  })

  it('follows the update check for tools without a list and for users who follow the latest release', () => {
    expect(toolUpdateOffer(row({ id: 'grok', versionAdvice: { recommendedVersion: null, blockedReason: null, onRecommended: false, pinned: false, rollbackAvailable: false } })))
      .toEqual({ version: null, target: '2.1.280', newer: true, knownIssue: false, manualHint: null })
    expect(toolUpdateOffer(row({ versionAdvice: { ...pinnedOld, pinned: false, rollbackAvailable: false } }))).toMatchObject({ version: null, target: '2.1.280' })
    expect(toolUpdateOffer(row({ versionAdvice: { ...pinnedOld, pinned: false, rollbackAvailable: false }, updateAvailable: false }))).toBeNull()
  })

  it('offers the desktop app only a bucket build it can install and names no version for it', () => {
    expect(toolUpdateOffer(row({ id: 'codexDesktop', versionAdvice: null }))).toEqual({ version: null, target: null, newer: true, knownIssue: false, manualHint: null })
    expect(toolUpdateOffer(row({ id: 'codexDesktop', versionAdvice: null, updateAvailable: false }))).toBeNull()
  })

  it('names the version on a Mac, where the desktop app updates to exactly the bucket build', () => {
    expect(toolUpdateOffer({ ...row({ id: 'codexDesktop', versionAdvice: null, latestVersion: '26.1003.2' }), updateTargetExact: true }))
      .toEqual({ version: null, target: '26.1003.2', newer: true, knownIssue: false, manualHint: null })
  })

  it('flags a known-problem version even when the recommended one is older', () => {
    const blocked = { ...pinnedOld, blockedReason: '每次请求都 400', pinned: false, recommendedIsNewer: undefined }
    expect(toolUpdateOffer(row({ versionAdvice: blocked }))).toEqual({ version: '2.1.277', target: '2.1.277', newer: false, knownIssue: true, manualHint: null })
  })

  it('points an install made some other way at its own updater', () => {
    expect(toolUpdateOffer(row({ status: { installed: true, version: '2.1.42', path: null, installDirectory: null, installSource: 'native' } })))
      .toMatchObject({ manualHint: '该版本由官方安装器管理，请用它自己的方式更新' })
    expect(toolUpdateOffer(row({ status: { installed: true, version: '2.1.42', path: null, installDirectory: null, installSource: 'path', uninstall: { available: true, reason: null, manualCommand: null } } })))
      .toMatchObject({ manualHint: '此版本并非由星芒安装，如需更新请使用原安装方式' })
  })

  it('offers the official-installer Claude Code the same update button, since the app can switch it over', () => {
    const native = { installed: true, version: '2.1.276', path: null, installDirectory: null, installSource: 'native' as const, uninstall: { available: true, reason: null, manualCommand: null } }
    const blocked = { ...pinnedOld, blockedReason: '该版本每次提问均会失败，请更换为推荐版本' }
    expect(toolUpdateOffer(row({ status: native, versionAdvice: blocked })))
      .toEqual({ version: '2.1.277', target: '2.1.277', newer: true, knownIssue: true, manualHint: null })
  })

  it('stays quiet for a missing tool or a failed detection', () => {
    expect(toolUpdateOffer(row({ status: { installed: false, version: null, path: null, installDirectory: null } }))).toBeNull()
    expect(toolUpdateOffer(row({ error: '工具检测未完成' }))).toBeNull()
  })
})

describe('renderer tool availability', () => {
  it('names the probe failure reason instead of collapsing it into "not installed"', () => {
    const availability = toolAvailability({ installed: false, detectionFailed: true, detectionError: 'npm 查询超时' })
    expect(availability.state).toBe('detectionFailed')
    expect(availability.label).toBe('检测失败')
    expect(availability.tone).toBe('bad')
    expect(availability.reason).toBe('npm 查询超时')
    // 没探到不是「未找到版本」,那是一个这次并没有得出的结论。
    expect(availability.versionFallback).toBe('版本未获取')
  })

  it('puts an English probe failure into plain words on the install page as well', () => {
    expect(toolAvailability({ installed: false, detectionFailed: true, detectionError: "EBUSY: resource busy or locked, open 'C:\\Users\\yoyo\\.codex\\config.toml'" }).reason)
      .toBe('该工具的文件正被其他程序占用。请关闭正在使用它的窗口后点击「重新检测」。')
  })

  it('still says the probe failed when the main process sent no reason', () => {
    const availability = toolAvailability({ installed: false, detectionFailed: true, detectionError: null })
    expect(availability.state).toBe('detectionFailed')
    expect(availability.reason).toBe('检测未完成，无法确认是否已安装')
  })

  it('keeps a failed probe distinct from "not installed" even when the probe claims installed:false', () => {
    expect(toolAvailability({ installed: true, detectionFailed: false, detectionError: null }))
      .toMatchObject({ state: 'installed', label: '已安装', tone: 'ok', reason: null, versionFallback: '未找到版本' })
    expect(toolAvailability({ installed: false, detectionFailed: false, detectionError: null }))
      .toMatchObject({ state: 'missing', label: '未安装', tone: 'neutral', reason: null, versionFallback: '未找到版本' })
  })

  it('reports an unread partition as unknown rather than as a conclusion', () => {
    expect(toolAvailability(undefined, true))
      .toMatchObject({ state: 'unknown', label: '状态未获取', tone: 'warn', reason: null, versionFallback: '版本未获取' })
  })

  it('redacts a home directory out of the probe reason before it reaches the row', () => {
    const availability = toolAvailability({
      installed: false, detectionFailed: true,
      detectionError: 'C:\\Users\\peaker\\AppData\\npm 目录不可读',
    })
    expect(availability.reason).not.toContain('peaker')
  })
})

describe('renderer install source labelling', () => {
  it('names the official native installer in the status label', () => {
    expect(toolAvailability({ installed: true, installSource: 'native' }).label)
      .toBe('已安装（官方安装器）')
  })

  it('names an other-source install so the user knows npm did not put it there', () => {
    expect(toolAvailability({ installed: true, installSource: 'path' }).label)
      .toBe('已安装（其他来源）')
  })

  it('keeps a plain "已安装" for an npm install and when the source is unknown', () => {
    expect(toolAvailability({ installed: true, installSource: 'npm' }).label).toBe('已安装')
    expect(toolAvailability({ installed: true }).label).toBe('已安装')
  })

  it('treats non-npm sources as externally managed and npm/unknown/missing as not', () => {
    expect(isExternallyManagedInstall({ installed: true, installSource: 'native' })).toBe(true)
    expect(isExternallyManagedInstall({ installed: true, installSource: 'path' })).toBe(true)
    expect(isExternallyManagedInstall({ installed: true, installSource: 'npm' })).toBe(false)
    expect(isExternallyManagedInstall({ installed: true })).toBe(false)
    expect(isExternallyManagedInstall({ installed: false, installSource: 'native' })).toBe(false)
  })

  it('lets only the official-installer Claude Code the app can uninstall switch to the app', () => {
    const uninstall = { available: true, reason: null, manualCommand: null }
    expect(canSwitchToManagedInstall('claude', { installed: true, installSource: 'native', uninstall })).toBe(true)
    // Codex 官方那份星芒卸不掉；别的方式装的、npm 装的、没装的都不在此列。
    expect(canSwitchToManagedInstall('claude', { installed: true, installSource: 'native', uninstall: { ...uninstall, available: false } })).toBe(false)
    expect(canSwitchToManagedInstall('claude', { installed: true, installSource: 'native' })).toBe(false)
    expect(canSwitchToManagedInstall('codex', { installed: true, installSource: 'native', uninstall })).toBe(false)
    expect(canSwitchToManagedInstall('claude', { installed: true, installSource: 'path', uninstall })).toBe(false)
    expect(canSwitchToManagedInstall('claude', { installed: true, installSource: 'npm', uninstall })).toBe(false)
    expect(canSwitchToManagedInstall('claude', { installed: false, installSource: 'native', uninstall })).toBe(false)
  })

  it('updates outside the app only an external install that cannot switch over', () => {
    const uninstall = { available: true, reason: null, manualCommand: null }
    expect(updatesOutsideApp('claude', { installed: true, installSource: 'native', uninstall })).toBe(false)
    expect(updatesOutsideApp('codex', { installed: true, installSource: 'native', uninstall })).toBe(true)
    expect(updatesOutsideApp('claude', { installed: true, installSource: 'path', uninstall })).toBe(true)
    expect(updatesOutsideApp('claude', { installed: true, installSource: 'npm', uninstall })).toBe(false)
  })

  it('offers the app install only for an installed copy the main process could not recognise', () => {
    expect(isUnrecognizedInstall({ installed: true, unrecognizedInstall: true })).toBe(true)
    // 认得出、不适用、没装的都不算；没装的那份即使带着旧标记也不算。
    expect(isUnrecognizedInstall({ installed: true })).toBe(false)
    expect(isUnrecognizedInstall({ installed: true, unrecognizedInstall: false })).toBe(false)
    expect(isUnrecognizedInstall({ installed: false, unrecognizedInstall: true })).toBe(false)
    expect(isUnrecognizedInstall(null)).toBe(false)
    expect(isUnrecognizedInstall(undefined)).toBe(false)
  })

  it('gives a source-specific passive hint instead of an npm update', () => {
    expect(externalInstallHint('native')).toBe('该版本由官方安装器管理，请用它自己的方式更新')
    expect(externalInstallHint('path')).toBe('此版本并非由星芒安装，如需更新请使用原安装方式')
    expect(externalInstallHint('npm')).toBeNull()
    expect(externalInstallHint(undefined)).toBeNull()
  })
})

describe('renderer copyable install directory', () => {
  function snapshotWith(claude: Record<string, unknown>): ToolboxSnapshot {
    const other = { installed: false, version: null, path: null, installDirectory: null }
    return {
      config: {},
      platform: {},
      system: {
        clis: { claude, codex: other, gemini: other, grok: other },
        desktopApps: { codex: { ...other, appVersion: null, installDirectory: '/Applications/ChatGPT.app' } },
      },
    } as unknown as ToolboxSnapshot
  }

  it('prefers the directory the probe actually found', () => {
    expect(toolInstallDirectory(snapshotWith({
      installed: true,
      installDirectory: '/usr/local/lib/node_modules/@anthropic-ai/claude-code',
      installTarget: '/Users/alex/Library/Application Support/XingMangAI/Cli/npm/lib/node_modules/@anthropic-ai/claude-code',
    }), 'claude')).toBe('/usr/local/lib/node_modules/@anthropic-ai/claude-code')
  })

  it('falls back to where a first install would land, which is the whole point on a fresh machine', () => {
    const target = '/Users/alex/Library/Application Support/XingMangAI/Cli/npm/lib/node_modules/@anthropic-ai/claude-code'
    expect(toolInstallDirectory(snapshotWith({ installed: false, installDirectory: null, installTarget: target }), 'claude'))
      .toBe(target)
  })

  it('returns null when neither is known, and when there is no snapshot or no tool', () => {
    expect(toolInstallDirectory(snapshotWith({ installed: false, installDirectory: null }), 'claude')).toBeNull()
    expect(toolInstallDirectory(snapshotWith({ installed: false, installDirectory: null, installTarget: null }), 'claude')).toBeNull()
    expect(toolInstallDirectory(null, 'claude')).toBeNull()
    expect(toolInstallDirectory(snapshotWith({ installed: true, installDirectory: '/x' }), undefined)).toBeNull()
  })

  it('reads the desktop app from its own partition, not from the CLI table', () => {
    expect(toolInstallDirectory(snapshotWith({ installed: true, installDirectory: '/x' }), 'codexDesktop'))
      .toBe('/Applications/ChatGPT.app')
  })
})

describe('renderer CLI update check failure', () => {
  it('surfaces the two reasons buildCliStatus writes when it cannot compare versions', () => {
    expect(updateCheckFailure({ updateCheck: 'failed', updateError: '已安装 CLI 的版本号无法解析，不能判断是否有更新' }))
      .toBe('已安装 CLI 的版本号无法解析，不能判断是否有更新')
    expect(updateCheckFailure({ updateCheck: 'failed', updateError: '已安装版本高于 npm latest，可能来自其他分发通道，无法可靠比较' }))
      .toBe('已安装版本高于 npm latest，可能来自其他分发通道，无法可靠比较')
  })

  it('says the check did not finish when it failed without a reason', () => {
    expect(updateCheckFailure({ updateCheck: 'failed', updateError: null }))
      .toBe('本次更新检查未完成，无法判断是否有新版本')
  })

  it('stays silent when the check succeeded, was skipped, or never ran', () => {
    expect(updateCheckFailure({ updateCheck: 'checked', updateError: null })).toBeNull()
    expect(updateCheckFailure({ updateCheck: 'skipped', updateError: null })).toBeNull()
    expect(updateCheckFailure({})).toBeNull()
    expect(updateCheckFailure(undefined)).toBeNull()
  })

  it('keeps a stale error from a previous run off the row once the check succeeded', () => {
    expect(updateCheckFailure({ updateCheck: 'checked', updateError: 'npm latest 查询超时' })).toBeNull()
  })
})

describe('renderer config directory menu entry', () => {
  it('offers to open the folder once the tool has written one', () => {
    expect(configDirectoryMenuItem({ configDirectoryReady: true })).toEqual({ label: '打开配置文件夹', disabled: false })
  })

  it('greys the entry out instead of hiding it when nothing has been written yet', () => {
    // 藏起来的代价更大:用户要找的就是这一项,看不到会以为这个工具没有配置文件。
    expect(configDirectoryMenuItem({ configDirectoryReady: false })).toEqual({ label: '打开配置文件夹（尚未生成）', disabled: true })
  })

  it('does not claim the folder is missing when the config block simply was not read', () => {
    expect(configDirectoryMenuItem({ configDirectoryReady: true }, true))
      .toEqual({ label: '打开配置文件夹（配置暂未获取）', disabled: true })
    expect(configDirectoryMenuItem({ configDirectoryReady: false }, true).label).not.toContain('尚未生成')
  })

  it('reads the folder state the main process reported, per tool', () => {
    const providers = Object.fromEntries((['claude', 'codex', 'grok', 'gemini'] as const).map((provider) => [provider,
      { ...relayConfig(), ...(provider === 'grok' ? { dataDirectoryExists: false } : {}) },
    ]))
    const status = { installed: true, version: '1.0.0', path: '/fixture' }
    const rows = presentTools({ config: { providers }, platform: { codexDesktop: { launch: true } },
      system: { clis: { claude: status, codex: status, grok: status, gemini: status },
        desktopApps: { codex: { ...status, appVersion: '1.0.0' } } },
    } as unknown as ToolboxSnapshot, memoryStorage())
    expect(rows.find((row) => row.id === 'grok')?.configDirectoryReady).toBe(false)
    expect(rows.find((row) => row.id === 'claude')?.configDirectoryReady).toBe(true)
    // Codex 桌面端与 Codex CLI 共用一份配置,两行读的是同一个目录状态。
    expect(rows.filter((row) => row.id === 'codex' || row.id === 'codexDesktop')
      .every((row) => row.configDirectoryReady)).toBe(true)
  })

  it('treats an unreadable config partition as "not written yet"', () => {
    const blank = { ...relayConfig(), exists: false, dataDirectory: '', dataDirectoryExists: false }
    const providers = Object.fromEntries((['claude', 'codex', 'grok', 'gemini'] as const).map((provider) => [provider, blank]))
    const status = { installed: true, version: '1.0.0', path: '/fixture' }
    const rows = presentTools({ config: { providers }, platform: { codexDesktop: { launch: false } },
      system: { clis: { claude: status, codex: status, grok: status, gemini: status }, desktopApps: { codex: status } },
    } as unknown as ToolboxSnapshot, memoryStorage())
    expect(rows.every((row) => !row.configDirectoryReady)).toBe(true)
  })
})

describe('renderer one-click account switch entry', () => {
  const installed = { installed: true } as ToolPresentation['status']
  it('offers the current account to any tool on its official account', () => {
    expect(accountSwitchTarget({ source: 'official', status: installed })).toBe('account')
  })

  // 还在用的几家都能一键登官方账号；唯一不能的 Gemini CLI 已下线（yoyo 2026-10-14），首页不再有它那一行。
  it('offers the official account back to a tool on the current account, a manual key or a changed config', () => {
    for (const source of ['account', 'manual', 'changed'] as const) {
      expect(accountSwitchTarget({ source, status: installed })).toBe('official')
    }
  })

  it('offers the current account for a key it cannot confirm, but nothing for missing or uninstalled tools', () => {
    // 别家的 Key、同一个站上别的账号的 Key：一键改用当前账号（方案盘查 2026-09-25）。
    expect(accountSwitchTarget({ source: 'unknown', status: installed })).toBe('account')
    // DeepSeek 开放平台一键改回当前账号；切 ChatGPT 账号要先在 Codex 里登录，走配置框。
    expect(accountSwitchTarget({ source: 'deepseek', status: installed })).toBe('account')
    expect(accountSwitchTarget({ source: 'missing', status: installed })).toBeNull()
    expect(accountSwitchTarget({ source: 'official', status: { installed: false } as ToolPresentation['status'] })).toBeNull()
    expect(accountSwitchTarget({ source: 'unknown', status: { installed: false } as ToolPresentation['status'] })).toBeNull()
  })
})

describe('foreign key kinds', () => {
  it('tells another site apart from another account on the current site, and never blames a changed config', () => {
    expect(foreignKeyKind({ matchesRelay: false }, 'unknown')).toBe('otherSite')
    expect(foreignKeyKind({ matchesRelay: true }, 'unknown')).toBe('otherAccount')
    for (const source of ['account', 'manual', 'official', 'changed', 'missing'] as const) {
      expect(foreignKeyKind({ matchesRelay: false }, source)).toBeNull()
      expect(foreignKeyKind({ matchesRelay: true }, source)).toBeNull()
    }
  })

  it('names the account on the switch button and shortens long names', () => {
    expect(switchAccountLabel('peaker')).toBe('改用 peaker')
    expect(switchAccountLabel('  peaker  ')).toBe('改用 peaker')
    expect(switchAccountLabel(null)).toBe('改用当前账号')
    expect(switchAccountLabel('')).toBe('改用当前账号')
    expect(switchAccountLabel('a-very-long-account@example.com')).toBe('改用 a-very-long-acc…')
    expect(switchAccountLabel('星芒用户名字特别特别特别长的账号名字')).toBe('改用 星芒用户名字特别特别特别长的账…')
  })
})

describe('renderer subscription warning', () => {
  // 不是今年的到期日会带上年份（D52）；这里只看措辞，用今年的日期。
  const endsAt = new Date(new Date().getFullYear(), 9, 3, 12).toISOString()
  const base = { name: null, remainingUsd: 3, endsAt, expiringSoon: false, lowRemaining: false, subscriptionOnly: false }

  it('stays quiet while the wallet can take over or nothing is running out', () => {
    expect(subscriptionWarning({ ...base, expiringSoon: true }, 12)).toBeNull()
    expect(subscriptionWarning(base, 0)).toBeNull()
  })

  it('names the end date or the remaining amount once the wallet is low', () => {
    expect(subscriptionWarning({ ...base, expiringSoon: true }, 1)).toBe('订阅 10月3日到期，到期后将从余额扣费。')
    expect(subscriptionWarning({ ...base, lowRemaining: true }, 1)).toBe('订阅仅剩 $3.00，用尽后将从余额扣费。')
  })

  it('warns regardless of the wallet when only the subscription is spent', () => {
    expect(subscriptionWarning({ ...base, expiringSoon: true, subscriptionOnly: true }, 100)).toBe('订阅 10月3日到期，到期后工具将无法使用，续费后可继续使用。')
  })

  it('does not call a quota that comes back on its own nearly used up, only one about to end (F2)', () => {
    const resets = { ...base, lowRemaining: true, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }
    expect(subscriptionWarning(resets, 1)).toBeNull()
    expect(subscriptionWarning({ ...resets, subscriptionOnly: true }, 100)).toBeNull()
    expect(subscriptionWarning({ ...resets, expiringSoon: true }, 1)).toBe('订阅 10月3日到期，到期后将从余额扣费。')
    expect(subscriptionWarning({ ...resets, resetsAt: null }, 1)).toBe('订阅仅剩 $3.00，用尽后将从余额扣费。')
  })
})

describe('renderer official account subtitle', () => {
  const now = new Date(2026, 9, 6, 12, 0, 0).getTime()

  it('names the plan and how soon it renews, with the full date for the hover', () => {
    const renewsAt = new Date(2026, 9, 10, 12, 0, 0).toISOString()
    expect(officialAccountSubtitle({ officialAccountPlan: 'Plus', officialAccountRenewsAt: renewsAt }, now))
      .toEqual({ text: '官方账号 · Plus · 4天后续期', renewal: '2026年10月10日续期' })
  })

  it('counts hours and minutes when the renewal is less than a day away', () => {
    expect(officialAccountSubtitle({ officialAccountPlan: 'Pro', officialAccountRenewsAt: new Date(now + 5 * 3_600_000).toISOString() }, now).text)
      .toBe('官方账号 · Pro · 5小时后续期')
    expect(officialAccountSubtitle({ officialAccountPlan: 'Pro', officialAccountRenewsAt: new Date(now + 20 * 60_000).toISOString() }, now).text)
      .toBe('官方账号 · Pro · 20分钟后续期')
  })

  it('shows the plan alone when no renewal date was read', () => {
    expect(officialAccountSubtitle({ officialAccountPlan: 'Plus', officialAccountRenewsAt: null }, now))
      .toEqual({ text: '官方账号 · Plus' })
  })

  it('leaves out a renewal date that has already passed or cannot be read', () => {
    expect(officialAccountSubtitle({ officialAccountPlan: 'Plus', officialAccountRenewsAt: new Date(now - 86_400_000).toISOString() }, now))
      .toEqual({ text: '官方账号 · Plus' })
    expect(officialAccountSubtitle({ officialAccountPlan: null, officialAccountRenewsAt: 'not a date' }, now))
      .toEqual({ text: '官方账号' })
  })

  it('keeps the plain wording when nothing about the plan is known', () => {
    expect(officialAccountSubtitle({}, now)).toEqual({ text: '官方账号' })
  })
})

describe('renderer spaced tool names', () => {
  // 「已装好」「更多操作」这类中文直接跟在名字后面：英文名后面留一个空格，中文名后面不留。
  it('adds a space after a Latin name and none after a Chinese one', () => {
    expect(`${spacedName('Claude Code')}已卸载`).toBe('Claude Code 已卸载')
    expect(`${spacedName('WorkBuddy')}更多操作`).toBe('WorkBuddy 更多操作')
    expect(`${spacedName('Codex 桌面端')}更多操作`).toBe('Codex 桌面端更多操作')
    expect(`${spacedName('2 个工具')}写入密钥`).toBe('2 个工具写入密钥')
  })
})

describe('greeting', () => {
  it('says good evening rather than good morning before 5 a.m.', () => {
    // D60：凌晨 2 点还说「早上好」。
    expect(greeting(0)).toBe('晚上好')
    expect(greeting(4)).toBe('晚上好')
    expect(greeting(5)).toBe('早上好')
    expect(greeting(10)).toBe('早上好')
    expect(greeting(11)).toBe('中午好')
    expect(greeting(14)).toBe('下午好')
    expect(greeting(18)).toBe('晚上好')
    expect(greeting(23)).toBe('晚上好')
  })
})
