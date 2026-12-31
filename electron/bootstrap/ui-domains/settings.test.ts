import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { AppSettingsStore, type AppSettings, type AppSettingsUpdate } from '../../app-settings'
import type { CodexRemoteService, RemoteAutoStartNotice } from '../../codex-remote-service'
import type { PlatformPreferences, PlatformSystemState } from '../../platform/contract'
import { settingsDomain, uiSettingKeys } from '../../ui-bridge/domains/settings'
import { createSettingsRuntime } from './settings'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ dialog: { showOpenDialog: vi.fn() } }))

type SystemService = UiDomainEnvironment['systemService']

function createFixture(options: {
  stored?: Partial<AppSettings>; site?: 'xm' | 'api'; withoutPlatform?: boolean; service?: Partial<SystemService>
  chosen?: string | null; startupFails?: boolean
  platform?: NodeJS.Platform
  largeTextByDefault?: boolean
  codexRemote?: Pick<CodexRemoteService, 'watchAutoStartNotice'>
} = {}) {
  let stored = {
    version: 2, workspace: '/home/lin', theme: 'light', checkUpdatesOnStartup: true, runDiagnosticsOnStartup: false,
    activeRelayEndpointIds: { solov: 'auto', 'solov-api': 'auto' }, ...options.stored,
  } as AppSettings
  let preferences: PlatformPreferences = { version: 1, themePreference: 'system', highContrast: false }
  let startup: PlatformSystemState['startup'] = { supported: true, requested: false, enabled: false, approvalRequired: false, note: '' }
  const platformListeners = new Set<() => void>()
  const getState = (): PlatformSystemState => ({ preferences, appearance: { theme: 'dark', highContrast: false, systemHighContrast: false }, startup })
  function changed(): Promise<PlatformSystemState> {
    for (const listener of platformListeners) listener()
    return Promise.resolve(getState())
  }
  const platform = {
    getState,
    subscribe(listener: () => void) {
      platformListeners.add(listener)
      return () => platformListeners.delete(listener)
    },
    setThemePreference: vi.fn((themePreference: PlatformPreferences['themePreference']) => { preferences = { ...preferences, themePreference }; return changed() }),
    setHighContrast: vi.fn((highContrast: boolean) => { preferences = { ...preferences, highContrast }; return changed() }),
    setStartup: vi.fn((requested: boolean) => {
      if (options.startupFails) return Promise.reject(new Error('C:\\Users\\lin blocked'))
      startup = { ...startup, requested, enabled: requested }
      return changed()
    }),
    setNotificationPreference: vi.fn((kind: string, enabled: boolean) => {
      preferences = { ...preferences, notifications: { ...preferences.notifications, [kind]: enabled } as PlatformPreferences['notifications'] }
      return changed()
    }),
    setPrivacyPreference: vi.fn((_kind: 'anonymousUsage', anonymousUsage: boolean) => { preferences = { ...preferences, privacy: { anonymousUsage } }; return changed() }),
  }
  const updateStoredConfig = vi.fn(async ({ relayEndpointIds, ...update }: AppSettingsUpdate) => {
    stored = { ...stored, ...update, relayEndpointIds: { ...stored.relayEndpointIds, ...relayEndpointIds } } as AppSettings
    return stored
  })
  const webContents = {}
  const hostOptions = {
    getWindowCapabilities: () => ({ tray: true, notifications: true, largeTextByDefault: options.largeTextByDefault }),
    codexRemote: options.codexRemote,
    packageSite: options.site ?? 'xm',
    extensionService: { setRepositoryContext: vi.fn() },
    providerExtensionService: { setRepositoryRoot: vi.fn() },
    setWindowTheme: vi.fn(),
    onSettingsChanged: vi.fn(),
    backupStore: { create: vi.fn() },
  }
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const environment = {
    platform: options.platform ?? 'linux',
    hostOptions,
    runtimeLog,
    mainWindow: () => ({ isDestroyed: () => false, webContents }),
    accountClient: { getSessionState: () => ({ authenticated: false, account: null }) },
    systemService: {
      readStoredConfig: () => stored,
      updateStoredConfig,
      setClaudeWriteBoundary: vi.fn(async (enabled: boolean, backup?: () => void) => {
        backup?.()
        stored = { ...stored, claudeWritesInsideProject: enabled }
        return { enabled, applied: 'written' }
      }),
      setClaudeCommitAttribution: vi.fn(async (hidden: boolean, backup?: () => void) => {
        backup?.()
        stored = { ...stored, claudeHidesCommitAttribution: hidden }
        return { enabled: hidden, applied: 'written' }
      }),
      saveStandingInstructions: vi.fn(async (text: string) => {
        stored = { ...stored, standingInstructions: text }
        return { text, tools: [{ provider: 'claude', outcome: 'written' }] }
      }),
      ...options.service,
    },
  } as unknown as UiDomainEnvironment
  const runtime = createSettingsRuntime(environment, {
    platformService: () => (options.withoutPlatform ? null : platform as never),
    homeDirectory: '/home/lin',
    chooseDirectory: async () => options.chosen ?? null,
  })
  const events = vi.fn()
  runtime.service.subscribe(events)
  return { ...runtime, events, platform, platformListeners, hostOptions, updateStoredConfig, runtimeLog, environment, webContents }
}

describe('settings domain', () => {
  it('keeps theme and contrast choices made immediately after a two-store reset', async () => {
    const f = createFixture({ stored: { uiScale: '125', reducedMotion: true } })
    const reset = f.service.updateSettings({ theme: 'system', resetTextSize: true, reduceMotion: false, highContrast: false })
    const dark = f.service.updateSettings({ theme: 'dark' })
    const contrast = f.service.updateSettings({ highContrast: true })
    const finished = await Promise.all([reset, dark, contrast])
    expect(finished.map((result) => result.ok)).toEqual([true, true, true])
    expect(f.platform.setThemePreference.mock.calls).toEqual([['system'], ['dark']])
    expect(f.platform.setHighContrast.mock.calls).toEqual([[false], [true]])
    const settings = expect.objectContaining({ theme: 'dark', highContrast: true, reduceMotion: false })
    await expect(f.service.getSettings()).resolves.toMatchObject({ data: { settings } })
    expect(f.events).toHaveBeenLastCalledWith({ type: 'settings-changed', snapshot: expect.objectContaining({ settings }) })
  })

  it('allows the next choice through even after an earlier write fails', async () => {
    const f = createFixture()
    f.updateStoredConfig.mockRejectedValueOnce(new Error('disk'))
    const failed = f.service.updateSettings({ resetTextSize: true, theme: 'system' })
    const next = f.service.updateSettings({ theme: 'light' })
    await expect(failed).resolves.toMatchObject({ ok: false, error: { code: 'SAVE_FAILED' } })
    await expect(next).resolves.toMatchObject({ ok: true, data: { settings: { theme: 'light' } } })
    expect(f.platform.setThemePreference).toHaveBeenCalledExactlyOnceWith('light')
  })

  it('never changes spending alerts when silencing low balance, or the reverse', async () => {
    const f = createFixture()
    await f.platform.setNotificationPreference('spend', true)
    f.platform.setNotificationPreference.mockClear()
    const quiet = await f.service.updateSettings({ notifyLowBalance: false })
    expect(f.platform.getState().preferences.notifications).toMatchObject({ balance: false, spend: true })
    expect(quiet).toMatchObject({ ok: true, data: { settings: { notifyLowBalance: false, notifyHighSpend: true }, partialNotifications: [] } })
    await f.service.updateSettings(settingsDomain.methods.updateSettings.input({ notifyHighSpend: false }))
    await f.service.updateSettings({ notifyLowBalance: true })
    expect(f.platform.getState().preferences.notifications).toMatchObject({ balance: true, spend: false })
    expect(f.platform.setNotificationPreference.mock.calls).toEqual([['balance', false], ['spend', false], ['balance', true]])
    expect(() => settingsDomain.methods.updateSettings.input({ notifyHighSpend: 'false' })).toThrow()
  })

  it.each([true, false])('resets the text size to the system default (%s) without touching acceleration', async (largeTextByDefault) => {
    const f = createFixture({ largeTextByDefault, stored: { hardwareAcceleration: false, uiScale: '125', largeText: !largeTextByDefault } })
    const input = { resetTextSize: true, reduceMotion: false } as const
    await expect(f.service.updateSettings(input)).resolves.toMatchObject({
      ok: true, data: { settings: { hardwareAcceleration: false, largeText: largeTextByDefault }, pendingRestart: [] },
    })
    const update = { version: 2, uiScale: 'auto', largeText: largeTextByDefault, followSystemTextSize: true, reducedMotion: false }
    expect(f.updateStoredConfig).toHaveBeenCalledExactlyOnceWith(update)
    expect(f.hostOptions.onSettingsChanged).toHaveBeenCalledExactlyOnceWith(update)
  })

  it('keeps mixed legacy notification preferences until their own row is changed', async () => {
    const f = createFixture()
    for (const kind of ['cliTurn', 'balance', 'cliUpdate', 'cliTrouble']) await f.platform.setNotificationPreference(kind, false)
    f.platform.setNotificationPreference.mockClear()
    const partialNotifications = ['notifyTaskAttention', 'notifyInstallResults']
    await expect(f.service.getSettings()).resolves.toMatchObject({ data: { partialNotifications, settings: { notifyLowBalance: false, notifyHighSpend: true } } })
    for (const input of [{ desktopNotifications: false }, { desktopNotifications: true }, { reduceMotion: true }]) {
      await expect(f.service.updateSettings(input)).resolves.toMatchObject({ ok: true, data: { partialNotifications } })
    }
    expect(f.platform.setNotificationPreference).not.toHaveBeenCalled()
    await expect(f.service.updateSettings({ notifyLowBalance: true })).resolves.toMatchObject({
      data: { settings: { notifyLowBalance: true }, partialNotifications: ['notifyTaskAttention', 'notifyInstallResults'] },
    })
    expect(f.platform.setNotificationPreference.mock.calls).toEqual([['balance', true]])
    await expect(f.service.updateSettings({ notifyTaskAttention: false })).resolves.toMatchObject({
      data: { settings: { notifyTaskAttention: false }, partialNotifications: ['notifyInstallResults'] },
    })
    expect(f.platform.getState().preferences.notifications).toMatchObject({ cliTurn: false, task: false, cliUpdate: false, cliTrouble: false })
  })

  it('reads the old project write boundary and uses the backed-up Claude toggle for both choices', async () => {
    const f = createFixture({ stored: { claudeWritesInsideProject: true } })
    await expect(f.service.getSettings()).resolves.toMatchObject({ data: { settings: { claudeWritesInsideProject: true } } })
    await expect(f.service.updateSettings({ claudeWritesInsideProject: false })).resolves.toMatchObject({
      ok: true, data: { settings: { claudeWritesInsideProject: false } },
    })
    expect(f.hostOptions.backupStore.create).toHaveBeenCalledExactlyOnceWith('claude', 'pre-save', undefined, null)
    expect(f.updateStoredConfig).not.toHaveBeenCalled()
    expect(f.environment.systemService.setClaudeCommitAttribution).not.toHaveBeenCalled()
    f.hostOptions.backupStore.create.mockImplementation(() => { throw new Error('disk') })
    await expect(f.service.updateSettings({ claudeWritesInsideProject: true })).resolves.toMatchObject({
      ok: false, error: { customerMessage: '备份 Claude Code 配置失败，设置未修改' },
    })
    await expect(f.service.getSettings()).resolves.toMatchObject({ data: { settings: { claudeWritesInsideProject: false } } })
    const unavailable = createFixture({ service: { setClaudeWriteBoundary: undefined } })
    await expect(unavailable.service.getSettings()).resolves.toMatchObject({ data: { unavailable: expect.arrayContaining(['claudeWritesInsideProject']) } })
    await expect(unavailable.service.updateSettings({ claudeWritesInsideProject: true })).resolves.toMatchObject({ ok: false })
  })

  it.each([
    ['written', 'enabled'],
    ['unchanged', 'enabled'],
    ['kept', 'personal-disabled'],
    ['later', 'later'],
  ] as const)('keeps the write preference separate from its status after %s and on the next visit', async (applied, status) => {
    let enabled = false
    const inspect = vi.fn(() => enabled ? status : 'disabled' as const)
    const f = createFixture({ service: {
      inspectClaudeWriteBoundary: inspect,
      setClaudeWriteBoundary: async (next) => {
        enabled = next
        await f.updateStoredConfig({ version: 2, claudeWritesInsideProject: next })
        return { enabled, applied }
      },
    } })
    const expected = { settings: { claudeWritesInsideProject: true }, claudeWriteBoundary: status }
    await expect(f.service.updateSettings({ claudeWritesInsideProject: true })).resolves.toMatchObject({ ok: true, data: expected })
    expect(f.events).toHaveBeenLastCalledWith(expect.objectContaining({ snapshot: expect.objectContaining({ claudeWriteBoundary: status }) }))
    await expect(f.service.getSettings()).resolves.toMatchObject({ ok: true, data: expected })
    inspect.mockReturnValue('later')
    await expect(f.service.getSettings()).resolves.toMatchObject({ data: { ...expected, claudeWriteBoundary: 'later' } })
  })

  it('accepts a text reset but rejects ambiguous or untrusted settings', () => {
    const parse = settingsDomain.methods.updateSettings.input
    expect(parse({ resetTextSize: true, theme: 'system' })).toEqual({ resetTextSize: true, theme: 'system' })
    expect(parse({ claudeWritesInsideProject: false })).toEqual({ claudeWritesInsideProject: false })
    for (const input of [
      { resetTextSize: false }, { resetTextSize: 1 }, { resetTextSize: true, scale: '100' },
      { resetTextSize: true, largeText: false }, { resetTextSize: true, problemReportingNoticeShown: true },
      { partialNotifications: [] }, { claudeWritesInsideProject: 1 }, { claudeWriteBoundary: 'enabled' },
    ]) expect(() => parse(input)).toThrow()
  })

  it.each([
    ['win32', '右下角图标'],
    ['darwin', '顶部菜单栏图标'],
  ] as const)('keeps one local remote notice in messages on %s until the tray turns it off', async (platform, icon) => {
    let tell!: (notice: RemoteAutoStartNotice | null) => void
    const stop = vi.fn()
    const f = createFixture({
      platform, stored: { crashReportingNoticeShown: true, usageStatsNoticeShown: true },
      codexRemote: { watchAutoStartNotice(listener) { tell = listener; return stop } },
    })
    const seen = vi.fn()
    f.messages!.subscribe(seen)
    await expect(f.messages!.read()).resolves.toEqual([])
    expect(tell).toBeTypeOf('function')
    tell({ kind: 'opened', at: 123456 })
    const item = {
      title: '手机遥控已打开', detail: `可以在${icon}里关掉`, key: 'remote:opened:123456',
      category: 'announcement', target: { kind: 'notice' }, read: false, at: new Date(123456).toISOString(),
    }
    expect(seen).toHaveBeenLastCalledWith([item])
    await f.messages!.markRead!([item.key])
    await expect(f.messages!.read()).resolves.toEqual([{ ...item, read: true }])
    expect(f.updateStoredConfig).not.toHaveBeenCalled()
    tell(null)
    expect(seen).toHaveBeenLastCalledWith([])
    tell({ kind: 'unsaved', at: 200000 })
    await expect(f.messages!.read()).resolves.toMatchObject([{ title: '手机遥控已关闭', detail: expect.stringContaining('可能自动连接'), read: false }])
    f.dispose!()
    expect(stop).toHaveBeenCalledOnce()
  })

  it('retains an early remote notice through initial sign-in but does not hand it to a different user', async () => {
    const f = createFixture({
      stored: { crashReportingNoticeShown: true, usageStatsNoticeShown: true },
      codexRemote: { watchAutoStartNotice(listener) { listener({ kind: 'opened', at: 123456 }); return vi.fn() } },
    })
    const account = { siteId: 'xm', userId: 1, sessionRevision: 1 } as const
    f.accountChanged!({ previous: null, lease: account, userChanged: true })
    await expect(f.messages!.read()).resolves.toMatchObject([{ title: '手机遥控已打开' }])
    f.accountChanged!({ previous: account, lease: { ...account, userId: 2, sessionRevision: 2 }, userChanged: true })
    await expect(f.messages!.read()).resolves.toEqual([])
    f.dispose!()
  })

  it('marks unreadable error reporting unavailable and never accepts a notice from an older backup', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-reporting-settings-'))
    try {
      const filePath = path.join(directory, 'settings.json')
      const store = new AppSettingsStore(filePath)
      const f = createFixture({ service: { readStoredConfig: () => store.read(), updateStoredConfig: (update) => store.update(update) } })
      await store.update({ version: 2, problemReportingNoticeShown: true })
      await store.update({ version: 2, crashReporting: false })
      fs.writeFileSync(filePath, '{')
      await expect(f.service.getSettings()).resolves.toMatchObject({
        ok: true, data: { settings: { sendErrorReports: false }, unavailable: expect.arrayContaining(['sendErrorReports']) },
      })
      await expect(f.service.updateSettings({ problemReportingNoticeShown: true })).resolves.toMatchObject({
        ok: false, error: { code: 'SAVE_FAILED' },
      })
      expect(fs.readFileSync(filePath, 'utf8')).toBe('{')
      await store.normalize()
      const recovered = await f.service.getSettings()
      expect(recovered).toMatchObject({
        ok: true, data: { settings: { sendErrorReports: false }, problemReportingNoticeShown: false },
      })
      if (recovered.ok) expect(recovered.data.unavailable).not.toContain('sendErrorReports')
      await expect(f.service.updateSettings({ sendErrorReports: true })).resolves.toMatchObject({
        ok: true, data: { settings: { sendErrorReports: true }, problemReportingNoticeShown: false },
      })
      await expect(f.service.updateSettings({ problemReportingNoticeShown: true })).resolves.toMatchObject({
        ok: true, data: { problemReportingNoticeShown: true },
      })
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('keeps local settings usable when platform preferences become unreadable', async () => {
    const f = createFixture()
    vi.spyOn(f.platform, 'getState').mockImplementation(() => { throw new Error('malformed preferences') })
    await expect(f.service.getSettings()).resolves.toMatchObject({
      ok: true, data: { unavailable: expect.arrayContaining(['shareUsageStatistics']), settings: { shareUsageStatistics: false } },
    })
    await expect(f.messages!.read()).resolves.toMatchObject([{ key: 'sending:errors' }])
    await expect(f.service.updateSettings({ sendErrorReports: false })).resolves.toMatchObject({
      ok: true, data: { settings: { sendErrorReports: false } },
    })
  })

  it.each(['sendErrorReports', 'shareUsageStatistics'] as const)('does not confirm %s if the saved value cannot be verified', async (key) => {
    const f = createFixture()
    f.updateStoredConfig.mockResolvedValue(f.environment.systemService.readStoredConfig())
    f.platform.setPrivacyPreference.mockResolvedValue(f.platform.getState())
    await expect(f.service.updateSettings({ [key]: false })).resolves.toMatchObject({ ok: false, error: { code: 'SAVE_FAILED' } })
  })

  it('tells the message centre when a tool has something to say or a switch changed', async () => {
    const f = createFixture()
    const seen = vi.fn()
    f.messages!.subscribe(seen)
    f.toolNoticed!()
    expect(seen).toHaveBeenLastCalledWith([expect.objectContaining({ key: 'sending:both', read: false })])
    await f.service.updateSettings({ sendErrorReports: false, shareUsageStatistics: false })
    expect(seen).toHaveBeenLastCalledWith([])
  })

  it('reads both stored files as one set of settings', async () => {
    const f = createFixture({ stored: { closeBehavior: 'tray', uiScale: '125', relayEndpointIds: { solov: 'direct', 'solov-api': 'primary' }, mirrorPolicy: 'official-first', workspace: '/home/lin/projects/site', standingInstructions: '用中文' } })
    await expect(f.service.getSettings()).resolves.toMatchObject({
      ok: true,
      data: {
        settings: { theme: 'system', scale: '125', closeBehavior: 'background', route: 'route-2', downloadSource: 'official', notifyTaskAttention: true, sendErrorReports: true, hardwareAcceleration: true },
        unavailable: [], pendingRestart: ['route'], launchAtLoginNote: null, workFolderName: 'site', instructions: '用中文',
      },
    })
    expect(JSON.stringify(await f.service.getSettings())).not.toContain('/home/lin')
  })

  it('records the problem reporting notice separately without changing either privacy switch', async () => {
    const f = createFixture({ stored: { crashReporting: false, crashReportingNoticeShown: true, usageStatsNoticeShown: true } })
    await f.platform.setPrivacyPreference('anonymousUsage', false)
    f.platform.setPrivacyPreference.mockClear()
    const before = await f.service.getSettings()
    if (!before.ok) throw new Error(before.error.customerMessage)
    expect(before.data.problemReportingNoticeShown).toBe(false)
    expect(before.data.settings).not.toHaveProperty('problemReportingNoticeShown')
    expect(before.data.settings).toMatchObject({ sendErrorReports: false, shareUsageStatistics: false })
    const shown = { ...before.data, problemReportingNoticeShown: true }
    await expect(f.service.updateSettings({ problemReportingNoticeShown: true })).resolves.toEqual({ ok: true, data: shown })
    expect(f.updateStoredConfig).toHaveBeenCalledExactlyOnceWith({ version: 2, problemReportingNoticeShown: true })
    expect(f.platform.setPrivacyPreference).not.toHaveBeenCalled()
    expect(f.hostOptions.onSettingsChanged).not.toHaveBeenCalled()
    expect(f.hostOptions.setWindowTheme).not.toHaveBeenCalled()
    expect(f.events).toHaveBeenLastCalledWith({ type: 'settings-changed', snapshot: shown })
    await expect(f.service.getSettings()).resolves.toEqual({ ok: true, data: shown })
  })

  it('does not record a problem reporting notice when saving all ordinary settings', async () => {
    const f = createFixture()
    const before = await f.service.getSettings()
    if (!before.ok) throw new Error(before.error.customerMessage)
    const update = settingsDomain.methods.updateSettings.input(before.data.settings)
    await expect(f.service.updateSettings(update)).resolves.toMatchObject({ ok: true, data: { problemReportingNoticeShown: false } })
    expect(f.updateStoredConfig.mock.calls[0][0]).not.toHaveProperty('problemReportingNoticeShown')
  })

  it('keeps the notice pending and allows retry after an unsuccessful write', async () => {
    const f = createFixture()
    f.updateStoredConfig.mockRejectedValueOnce(new Error('disk'))
    const update = { problemReportingNoticeShown: true } as const
    await expect(f.service.updateSettings(update)).resolves.toMatchObject({ ok: false, error: { code: 'SAVE_FAILED', retryable: true } })
    expect(f.events).toHaveBeenLastCalledWith({ type: 'settings-changed', snapshot: expect.objectContaining({ problemReportingNoticeShown: false }) })
    await expect(f.service.updateSettings(update)).resolves.toMatchObject({ ok: true, data: { problemReportingNoticeShown: true } })
  })

  it('requires the notice to be present in the stored snapshot before reporting success', async () => {
    const f = createFixture()
    f.updateStoredConfig.mockResolvedValueOnce(f.environment.systemService.readStoredConfig())
    await expect(f.service.updateSettings({ problemReportingNoticeShown: true })).resolves.toMatchObject({
      ok: false, error: { code: 'SAVE_FAILED', retryable: true },
    })
    await expect(f.service.getSettings()).resolves.toMatchObject({ ok: true, data: { problemReportingNoticeShown: false } })
  })

  it('changes the line of the account service this package belongs to only', async () => {
    const f = createFixture({ site: 'api', stored: { relayEndpointIds: { solov: 'direct', 'solov-api': 'auto' } } })
    await expect(f.service.updateSettings({ route: 'route-1' })).resolves.toMatchObject({ ok: true, data: { settings: { route: 'route-1' } } })
    expect(f.updateStoredConfig).toHaveBeenCalledExactlyOnceWith({ version: 2, relayEndpointIds: { 'solov-api': 'primary' } })
  })

  it('stores a change with the same follow-up work as the classic interface', async () => {
    const f = createFixture()
    await expect(f.service.updateSettings({ largeText: true, closeBehavior: 'background' })).resolves.toMatchObject({ ok: true })
    const update = { version: 2, largeText: true, closeBehavior: 'tray' }
    expect(f.updateStoredConfig).toHaveBeenCalledExactlyOnceWith(update)
    expect(f.hostOptions.onSettingsChanged).toHaveBeenCalledExactlyOnceWith(update)
    expect(f.hostOptions.setWindowTheme).toHaveBeenCalledExactlyOnceWith(f.webContents, 'dark')
    expect(f.hostOptions.extensionService.setRepositoryContext).toHaveBeenCalledExactlyOnceWith('/home/lin')
    expect(f.platform.setStartup).not.toHaveBeenCalled()
    expect(f.events).toHaveBeenLastCalledWith({ type: 'settings-changed', snapshot: expect.objectContaining({ settings: expect.objectContaining({ largeText: true }) }) })
  })

  it('sends one switch to every kind of system notification it covers', async () => {
    const f = createFixture()
    await expect(f.service.updateSettings({ notifyTaskAttention: false })).resolves.toMatchObject({ ok: true, data: { settings: { notifyTaskAttention: false, notifyTaskInterrupted: true } } })
    expect(f.platform.setNotificationPreference.mock.calls).toEqual([['task', false], ['cliTurn', false]])
    expect(f.updateStoredConfig).not.toHaveBeenCalled()
  })

  it('names the group if turning off the second notification fails', async () => {
    const f = createFixture()
    const save = f.platform.setNotificationPreference.getMockImplementation()!
    f.platform.setNotificationPreference.mockImplementation((kind, enabled) =>
      kind === 'cliTurn' ? Promise.reject(new Error('disk')) : save(kind, enabled))
    await expect(f.service.updateSettings({ notifyTaskAttention: false })).resolves.toMatchObject({
      ok: false, error: { customerMessage: '“任务完成或需要确认”没有保存成功，请重试' },
    })
    await expect(f.service.getSettings()).resolves.toMatchObject({ data: { partialNotifications: ['notifyTaskAttention'] } })
  })

  it('reports what was really saved when one part fails, without the raw reason', async () => {
    const f = createFixture({ startupFails: true })
    const result = await f.service.updateSettings({ launchAtLogin: true, theme: 'dark' })
    expect(result).toEqual({ ok: false, error: { code: 'SAVE_FAILED', customerMessage: '“开机自动启动”没有保存成功，请重试', retryable: true } })
    expect(f.events).toHaveBeenLastCalledWith(expect.objectContaining({ snapshot: expect.objectContaining({ settings: expect.objectContaining({ theme: 'dark', launchAtLogin: false }) }) }))
  })

  it('names every setting that was not saved, and only those', async () => {
    const f = createFixture()
    f.updateStoredConfig.mockRejectedValue(new Error('disk'))
    const messageOf = async (input: Parameters<typeof f.service.updateSettings>[0]) => {
      const result = await f.service.updateSettings(input)
      return result.ok ? null : result.error.customerMessage
    }
    await expect(messageOf({ route: 'route-2' })).resolves.toBe('“线路”没有保存成功，请重试')
    await expect(messageOf({ largeText: true, scale: '110' })).resolves.toBe('“界面大小”“大字模式”没有保存成功，请重试')
    // 本来就是这个值的不算没存上。
    await expect(messageOf({ largeText: true, scale: '100' })).resolves.toBe('“大字模式”没有保存成功，请重试')
    await expect(messageOf({ scale: '110', largeText: true, reduceMotion: true, hardwareAcceleration: false })).resolves.toBe('“界面大小”“大字模式”等 4 项没有保存成功，请重试')
  })

  it('lists what this computer cannot change', async () => {
    const f = createFixture({ withoutPlatform: true, service: { setClaudeCommitAttribution: undefined } })
    const result = await f.service.getSettings()
    expect(result).toMatchObject({ ok: true, data: { unavailable: expect.arrayContaining(['launchAtLogin', 'theme', 'highContrast', 'omitAiSignature', 'notifyAnnouncements']) } })
    await expect(f.service.updateSettings({ theme: 'dark' })).resolves.toMatchObject({ ok: false, error: { code: 'SAVE_FAILED', customerMessage: '“主题”暂不可用' } })
    await expect(f.service.updateSettings({ omitAiSignature: true })).resolves.toMatchObject({ ok: false, error: { customerMessage: '“提交代码时不添加 AI 署名”暂不可用' } })
  })

  it('marks display acceleration as waiting for a restart until it is changed back', async () => {
    const f = createFixture()
    await expect(f.service.updateSettings({ hardwareAcceleration: false })).resolves.toMatchObject({ data: { pendingRestart: ['hardwareAcceleration'] } })
    await expect(f.service.updateSettings({ hardwareAcceleration: true })).resolves.toMatchObject({ data: { pendingRestart: [] } })
  })

  it('backs up Claude Code before touching it and leaves it alone when that fails', async () => {
    const f = createFixture()
    await expect(f.service.updateSettings({ omitAiSignature: true })).resolves.toMatchObject({ ok: true, data: { settings: { omitAiSignature: true } } })
    expect(f.hostOptions.backupStore.create).toHaveBeenCalledExactlyOnceWith('claude', 'pre-save', undefined, null)
    f.hostOptions.backupStore.create.mockImplementation(() => { throw new Error('disk') })
    await expect(f.service.updateSettings({ omitAiSignature: false })).resolves.toMatchObject({ ok: false, error: { customerMessage: '备份 Claude Code 配置失败，设置未修改' } })
    await expect(f.service.getSettings()).resolves.toMatchObject({ data: { settings: { omitAiSignature: true } } })
  })

  it('says which tools did not get the instructions', async () => {
    const f = createFixture({ service: { saveStandingInstructions: async (text: string) => ({ text, tools: [{ provider: 'claude', outcome: 'written' }, { provider: 'codex', outcome: 'skipped', reason: 'x' }] }) } })
    await expect(f.service.saveInstructions({ text: '用中文' })).resolves.toEqual({ ok: false, error: { code: 'PARTLY_APPLIED', customerMessage: '已保存，但未能写入 Codex。请确认工具的配置文件可以修改，再点「重试写入」。', retryable: false } })
  })

  it('does not claim the instructions were saved when every tool refused them', async () => {
    const f = createFixture({ service: { saveStandingInstructions: async () => ({ text: '原文', tools: [{ provider: 'codex', outcome: 'skipped', reason: 'x' }] }) } })
    await expect(f.service.saveInstructions({ text: '用中文' })).resolves.toEqual({ ok: false, error: { code: 'SAVE_FAILED', customerMessage: '未能写入 Codex。请确认工具的配置文件可以修改，再试一次。', retryable: true } })
  })

  it.each(['/home/lin', '/home/lin/Desktop', '/home/lin/.codex', '/'])('does not take %s as the work folder', async (chosen) => {
    const f = createFixture({ chosen })
    await expect(f.service.chooseWorkFolder()).resolves.toMatchObject({ ok: false, error: { code: 'FOLDER_NOT_ALLOWED' } })
    expect(f.updateStoredConfig).not.toHaveBeenCalled()
  })

  it('remembers a normal work folder and does nothing when the choice is cancelled', async () => {
    const f = createFixture({ chosen: '/home/lin/projects/site' })
    await expect(f.service.chooseWorkFolder()).resolves.toMatchObject({ ok: true, data: { status: 'chosen', snapshot: { workFolderName: 'site' } } })
    expect(f.updateStoredConfig).toHaveBeenCalledExactlyOnceWith({ version: 2, workspace: '/home/lin/projects/site', workspaceChosenAt: expect.any(Number) })
    const cancelled = createFixture()
    await expect(cancelled.service.chooseWorkFolder()).resolves.toEqual({ ok: true, data: { status: 'cancelled' } })
    expect(cancelled.updateStoredConfig).not.toHaveBeenCalled()
  })

  it('leaves no listener behind', () => {
    const f = createFixture()
    expect(f.platformListeners.size).toBe(1)
    f.dispose?.()
    expect(f.platformListeners.size).toBe(0)
  })
})

describe('settings requests', () => {
  it('accepts only a standalone true for the problem reporting notice', () => {
    const parse = settingsDomain.methods.updateSettings.input
    const mark = { problemReportingNoticeShown: true } as const
    expect(parse(mark)).toEqual(mark)
    expect(uiSettingKeys).not.toContain('problemReportingNoticeShown')
    for (const value of [false, 1, 'true', {}, null, undefined]) {
      expect(() => parse({ problemReportingNoticeShown: value })).toThrow()
    }
    expect(() => parse({ ...mark, shareUsageStatistics: false })).toThrow()
    expect(() => parse({ ...mark, sendErrorReports: undefined })).toThrow()
    expect(() => parse({ ...mark, extra: 1 })).toThrow()
    fc.assert(fc.property(fc.jsonValue(), (value) => {
      if (value !== true) expect(() => parse({ problemReportingNoticeShown: value })).toThrow()
    }))
  })

  it('takes known fields with known values only', () => {
    const { updateSettings, saveInstructions } = settingsDomain.methods
    expect(updateSettings.input({ scale: '125', route: 'auto' })).toEqual({ scale: '125', route: 'auto' })
    expect(saveInstructions.input({ text: ' 用中文 ' })).toEqual({ text: '用中文' })
    for (const value of [undefined, null, [], {}, { scale: '200' }, { theme: 'auto' }, { largeText: 'true' }, { workspace: '/etc' }, { scale: '90', extra: 1 }]) {
      expect(() => updateSettings.input(value)).toThrow()
    }
    for (const key of uiSettingKeys) expect(() => updateSettings.input({ [key]: { nested: true } })).toThrow()
    for (const value of [undefined, {}, { text: 1 }, { text: '字'.repeat(2001) }, { text: 'a', extra: 1 }]) expect(() => saveInstructions.input(value)).toThrow()
  })
})
