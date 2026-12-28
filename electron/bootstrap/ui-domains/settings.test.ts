import { describe, expect, it, vi } from 'vitest'
import type { AppSettings, AppSettingsUpdate } from '../../app-settings'
import type { PlatformPreferences, PlatformSystemState } from '../../platform/contract'
import { settingsDomain, uiSettingKeys } from '../../ui-bridge/domains/settings'
import { createSettingsRuntime } from './settings'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ dialog: { showOpenDialog: vi.fn() } }))

type SystemService = UiDomainEnvironment['systemService']

function createFixture(options: { stored?: Partial<AppSettings>; site?: 'xm' | 'api'; withoutPlatform?: boolean; service?: Partial<SystemService>; chosen?: string | null; startupFails?: boolean } = {}) {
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
    packageSite: options.site ?? 'xm',
    extensionService: { setRepositoryContext: vi.fn() },
    providerExtensionService: { setRepositoryRoot: vi.fn() },
    setWindowTheme: vi.fn(),
    onSettingsChanged: vi.fn(),
    backupStore: { create: vi.fn() },
  }
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const environment = {
    platform: 'linux',
    hostOptions,
    runtimeLog,
    mainWindow: () => ({ isDestroyed: () => false, webContents }),
    accountClient: { getSessionState: () => ({ authenticated: false, account: null }) },
    systemService: {
      readStoredConfig: () => stored,
      updateStoredConfig,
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
