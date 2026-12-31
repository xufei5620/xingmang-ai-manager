import path from 'node:path'
import { dialog } from 'electron'
import type { AppSettings, AppSettingsUpdate } from '../../app-settings'
import { readCurrentBackupAccountContext } from '../../backup-account-context'
import { accountSiteFor } from '../../package-site'
import type { PlatformNotificationKind, PlatformNotificationPreferences, PlatformSystemState } from '../../platform/contract'
import type { PlatformSystemService } from '../../platform/system-service'
import { platformSystemService } from '../../platform/system-service-bridge'
import type { UiResult } from '../../ui-bridge/core/common'
import type {
  SettingsDomainService,
  UiSettingKey,
  UiSettings,
  UiSettingsChangedEvent,
  UiSettingsErrorCode,
  UiSettingsSnapshot,
  UiUpdateSettingsInput,
} from '../../ui-bridge/core/settings-contract'
import { resolveRememberedWorkspace, shouldRememberWorkspace } from '../../workspace-guard'
import { createSettingsMessages } from './settings-messages'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

type NotificationSetting = Extract<UiSettingKey, `notify${string}`>

/** 只有点了这一行才一起改。组内状态不同的另在快照里标明。 */
const notificationKinds: Readonly<Record<NotificationSetting, readonly PlatformNotificationKind[]>> = {
  notifyTaskAttention: ['task', 'cliTurn'],
  notifyTaskInterrupted: ['cliTrouble'],
  notifyLowBalance: ['balance'],
  notifyHighSpend: ['spend'],
  notifyInstallResults: ['install', 'cliUpdate'],
  notifyAnnouncements: ['announcement'],
}
const notificationSettings = Object.keys(notificationKinds) as readonly NotificationSetting[]
/** 存在系统设置那一份里的。 */
const platformSettings: ReadonlySet<UiSettingKey> = new Set<UiSettingKey>(['theme', 'highContrast', 'launchAtLogin', 'shareUsageStatistics', ...notificationSettings])

/** 没存上时说是哪一项用的，跟设置页上写的名字一样，先后也照页面。 */
const settingNames: Readonly<Record<UiSettingKey, string>> = {
  launchAtLogin: '开机自动启动',
  closeBehavior: '关闭窗口时',
  checkEnvironmentOnStart: '启动时检查运行环境',
  desktopNotifications: '桌面通知',
  notifyTaskAttention: '任务完成或需要确认',
  notifyTaskInterrupted: '任务中断',
  notifyLowBalance: '余额不足',
  notifyHighSpend: '花费突然变多',
  notifyInstallResults: '安装与更新结果',
  notifyAnnouncements: '公告与活动',
  theme: '主题',
  scale: '界面大小',
  largeText: '大字模式',
  reduceMotion: '减少动画',
  highContrast: '增强对比度',
  hardwareAcceleration: '硬件加速',
  route: '线路',
  remindRestart: '切换线路后提醒重启工具',
  downloadSource: '下载源',
  claudeWritesInsideProject: '只在项目文件夹内写入',
  omitAiSignature: '提交代码时不添加 AI 署名',
  autoUpdateTools: '命令行工具始终安装最新版本',
  sendErrorReports: '自动发送错误报告',
  shareUsageStatistics: '匿名使用统计',
  checkUpdatesOnStart: '启动时检查新版本',
  downloadUpdatesAutomatically: '自动下载更新',
}
const settingKeys = Object.keys(settingNames) as readonly UiSettingKey[]
const maximumNamed = 2

function nameSettings(keys: ReadonlyArray<UiSettingKey>): string {
  const named = (shown: ReadonlyArray<UiSettingKey>) => shown.map((key) => `“${settingNames[key]}”`).join('')
  return keys.length > maximumNamed ? `${named(keys.slice(0, maximumNamed))}等 ${keys.length} 项` : named(keys)
}

const routeByEndpoint = { auto: 'auto', primary: 'route-1', direct: 'route-2' } as const
const endpointByRoute = { auto: 'auto', 'route-1': 'primary', 'route-2': 'direct' } as const
const sourceByPolicy = { auto: 'auto', 'mirror-first': 'domestic', 'official-first': 'official' } as const
const policyBySource = { auto: 'auto', domestic: 'mirror-first', official: 'official-first' } as const

type PlatformBackedService = Pick<
  PlatformSystemService,
  'getState' | 'subscribe' | 'setThemePreference' | 'setHighContrast' | 'setStartup' | 'setNotificationPreference' | 'setPrivacyPreference'
>

export interface SettingsRuntimeParts {
  readonly platformService: () => PlatformBackedService | null
  readonly homeDirectory: string
  readonly chooseDirectory: () => Promise<string | null>
}

class SettingsError extends Error {
  constructor(readonly code: UiSettingsErrorCode, message: string) {
    super(message)
  }
}

function readNotification(preferences: PlatformNotificationPreferences | undefined, setting: NotificationSetting): boolean {
  return notificationKinds[setting].every((kind) => preferences?.[kind] !== false)
}

/** 存着的两份设置合成界面要的一份。`platform` 是 null 时，系统那几项给默认值、列进改不了的。 */
export function buildUiSettings(stored: AppSettings, platform: PlatformSystemState | null, site: 'solov' | 'solov-api'): UiSettings {
  const notifications = platform?.preferences.notifications
  return {
    theme: platform?.preferences.themePreference ?? 'system',
    highContrast: platform?.preferences.highContrast ?? false,
    scale: stored.uiScale ?? '100',
    largeText: stored.largeText === true,
    reduceMotion: stored.reducedMotion === true,
    hardwareAcceleration: stored.hardwareAcceleration !== false,
    launchAtLogin: platform?.startup.requested ?? false,
    closeBehavior: stored.closeBehavior === 'tray' ? 'background' : stored.closeBehavior ?? 'ask',
    checkEnvironmentOnStart: stored.runDiagnosticsOnStartup,
    desktopNotifications: stored.desktopNotifications !== false,
    notifyTaskAttention: readNotification(notifications, 'notifyTaskAttention'),
    notifyTaskInterrupted: readNotification(notifications, 'notifyTaskInterrupted'),
    notifyLowBalance: readNotification(notifications, 'notifyLowBalance'),
    notifyHighSpend: readNotification(notifications, 'notifyHighSpend'),
    notifyInstallResults: readNotification(notifications, 'notifyInstallResults'),
    notifyAnnouncements: readNotification(notifications, 'notifyAnnouncements'),
    route: routeByEndpoint[stored.relayEndpointIds?.[site] ?? 'auto'],
    remindRestart: stored.toolRouteRestartHints !== false,
    downloadSource: sourceByPolicy[stored.mirrorPolicy ?? 'auto'],
    claudeWritesInsideProject: stored.claudeWritesInsideProject === true,
    omitAiSignature: stored.claudeHidesCommitAttribution === true,
    autoUpdateTools: stored.alwaysInstallLatestCli === true,
    sendErrorReports: stored.crashReporting !== false,
    shareUsageStatistics: platform !== null && platform.preferences.privacy?.anonymousUsage !== false,
    checkUpdatesOnStart: stored.checkUpdatesOnStartup,
    downloadUpdatesAutomatically: stored.autoUpdate !== false,
  }
}

/** 界面要改的那几项里，存在软件自己设置文件里的一部分。一项都没有回 null。 */
export function buildStoredUpdate(input: UiUpdateSettingsInput, site: 'solov' | 'solov-api', largeTextByDefault = false): AppSettingsUpdate | null {
  const update: AppSettingsUpdate = {
    version: 2,
    ...(input.scale !== undefined ? { uiScale: input.scale } : {}),
    ...(input.largeText !== undefined ? { largeText: input.largeText } : {}),
    ...(input.resetTextSize ? { uiScale: 'auto' as const, largeText: largeTextByDefault, followSystemTextSize: true as const } : {}),
    ...(input.reduceMotion !== undefined ? { reducedMotion: input.reduceMotion } : {}),
    ...(input.hardwareAcceleration !== undefined ? { hardwareAcceleration: input.hardwareAcceleration } : {}),
    ...(input.closeBehavior !== undefined ? { closeBehavior: input.closeBehavior === 'background' ? 'tray' as const : input.closeBehavior } : {}),
    ...(input.checkEnvironmentOnStart !== undefined ? { runDiagnosticsOnStartup: input.checkEnvironmentOnStart } : {}),
    ...(input.desktopNotifications !== undefined ? { desktopNotifications: input.desktopNotifications } : {}),
    ...(input.route !== undefined ? { relayEndpointIds: { [site]: endpointByRoute[input.route] } } : {}),
    ...(input.remindRestart !== undefined ? { toolRouteRestartHints: input.remindRestart } : {}),
    ...(input.downloadSource !== undefined ? { mirrorPolicy: policyBySource[input.downloadSource] } : {}),
    ...(input.autoUpdateTools !== undefined ? { alwaysInstallLatestCli: input.autoUpdateTools } : {}),
    ...(input.sendErrorReports !== undefined ? { crashReporting: input.sendErrorReports } : {}),
    ...(input.checkUpdatesOnStart !== undefined ? { checkUpdatesOnStartup: input.checkUpdatesOnStart } : {}),
    ...(input.downloadUpdatesAutomatically !== undefined ? { autoUpdate: input.downloadUpdatesAutomatically } : {}),
  }
  return Object.keys(update).length > 1 ? update : null
}

async function chooseDirectoryWith(window: Electron.BrowserWindow | null): Promise<string | null> {
  const options: Electron.OpenDialogOptions = { title: '选择工作文件夹', properties: ['openDirectory', 'createDirectory'] }
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
  return result.canceled ? null : result.filePaths[0] ?? null
}

export function createSettingsRuntime(
  environment: UiDomainEnvironment,
  parts: SettingsRuntimeParts = {
    platformService: platformSystemService,
    homeDirectory: environment.hostOptions.homeDirectory?.() ?? environment.hostOptions.providerRoots?.userHome ?? '',
    chooseDirectory: () => chooseDirectoryWith(environment.mainWindow()),
  },
): UiDomainRuntime<SettingsDomainService> {
  const { systemService, hostOptions, runtimeLog } = environment
  const site = accountSiteFor(hostOptions.packageSite)
  const hardwareAccelerationAtStart = systemService.readStoredConfig().hardwareAcceleration !== false
  const listeners = new Set<(event: UiSettingsChangedEvent) => void>()
  let unsubscribePlatform: (() => void) | null = null

  // 恢复默认会先后写两份设置。后点的主题不能抢在第一份写完之前改第二份。
  let pendingUpdates = Promise.resolve()
  function inOrder<T>(operation: () => Promise<T>): Promise<T> {
    const result = pendingUpdates.then(operation)
    pendingUpdates = result.then(() => undefined, () => undefined)
    return result
  }

  // 系统设置那一份等主窗口建出来才有，所以第一次用到时再订阅。
  function readPlatform(): PlatformBackedService | null {
    const service = parts.platformService()
    if (service && !unsubscribePlatform) unsubscribePlatform = service.subscribe(emit)
    return service
  }

  function readPlatformState(): PlatformSystemState | null {
    try {
      return readPlatform()?.getState() ?? null
    } catch {
      // 系统偏好读坏时，软件自己保存的设置仍能读写。
      return null
    }
  }

  function buildSnapshot(): UiSettingsSnapshot {
    const stored = systemService.readStoredConfig()
    const platform = readPlatformState()
    const settings = buildUiSettings(stored, platform, site)
    const partialNotifications = notificationSettings.filter((key) =>
      !settings[key] && notificationKinds[key].some((kind) => platform?.preferences.notifications?.[kind] !== false))
    const unavailable: UiSettingKey[] = []
    if (stored.settingsUnavailable) unavailable.push('sendErrorReports')
    if (!platform?.startup.supported) unavailable.push('launchAtLogin')
    if (!platform) unavailable.push('theme', 'highContrast', 'shareUsageStatistics', ...notificationSettings)
    if (!systemService.setClaudeCommitAttribution) unavailable.push('omitAiSignature')
    if (!systemService.setClaudeWriteBoundary) unavailable.push('claudeWritesInsideProject')
    const pendingRestart: UiSettingKey[] = []
    if (settings.hardwareAcceleration !== hardwareAccelerationAtStart) pendingRestart.push('hardwareAcceleration')
    if ((stored.relayEndpointIds?.[site] ?? 'auto') !== (stored.activeRelayEndpointIds?.[site] ?? 'auto')) pendingRestart.push('route')
    const workspace = resolveRememberedWorkspace(stored.workspace, {
      platform: environment.platform, home: parts.homeDirectory, defaultWorkspace: parts.homeDirectory,
    })
    return {
      settings,
      claudeWriteBoundary: systemService.inspectClaudeWriteBoundary?.() ?? 'unknown',
      partialNotifications,
      problemReportingNoticeShown: !stored.settingsUnavailable && stored.problemReportingNoticeShown === true,
      unavailable,
      pendingRestart,
      launchAtLoginNote: platform && platform.startup.requested && !platform.startup.enabled ? platform.startup.note : null,
      workFolderName: workspace ? pathFor(environment.platform).basename(workspace) : null,
      instructions: stored.standingInstructions ?? '',
    }
  }

  const messages = createSettingsMessages({
    remoteNotice: hostOptions.codexRemote?.pausedNotice,
    readStored: () => systemService.readStoredConfig(),
    updateStored: (update) => systemService.updateStoredConfig(update),
    readUsageSharing() {
      const state = readPlatformState()
      return state ? state.preferences.privacy?.anonymousUsage !== false : null
    },
  })
  const stopRemoteNotices = hostOptions.codexRemote?.watchAutoStartNotice((notice) => {
    messages.setRemoteNotice(notice, environment.platform)
  })

  function emit(): void {
    messages.refresh()
    if (listeners.size === 0) return
    const event: UiSettingsChangedEvent = { type: 'settings-changed', snapshot: buildSnapshot() }
    for (const listener of listeners) listener(event)
  }

  /** 跟经典界面的 settings:save 做一样的连带动作（ipc/handlers/settings.ts）。 */
  async function save(update: AppSettingsUpdate): Promise<void> {
    const next = await systemService.updateStoredConfig(update)
    hostOptions.extensionService.setRepositoryContext(next.workspace)
    hostOptions.providerExtensionService.setRepositoryRoot(next.workspace)
    const window = environment.mainWindow()
    if (window && !window.isDestroyed()) {
      hostOptions.setWindowTheme(window.webContents, readPlatformState()?.appearance.theme ?? next.theme)
    }
    hostOptions.onSettingsChanged?.(update)
  }

  /** 真要改 Claude Code 的配置才备份；备份不成就不改。 */
  async function changeClaudeSetting(key: 'omitAiSignature' | 'claudeWritesInsideProject', enabled: boolean): Promise<void> {
    const apply = key === 'omitAiSignature' ? systemService.setClaudeCommitAttribution : systemService.setClaudeWriteBoundary
    if (!apply) throw new SettingsError('SAVE_FAILED', `${nameSettings([key])}暂不可用`)
    const context = await readCurrentBackupAccountContext(hostOptions, environment.accountClient)
    await apply(enabled, () => {
      try {
        hostOptions.backupStore.create('claude', 'pre-save', undefined, context)
      } catch {
        throw new SettingsError('SAVE_FAILED', '备份 Claude Code 配置失败，设置未修改')
      }
    })
  }

  async function changePlatform(input: UiUpdateSettingsInput): Promise<void> {
    const service = readPlatform()
    const notifications = notificationSettings.flatMap((setting) => {
      const enabled = input[setting]
      return enabled === undefined ? [] : notificationKinds[setting].map((kind) => ({ kind, enabled }))
    })
    const wanted = input.theme !== undefined || input.highContrast !== undefined || input.launchAtLogin !== undefined
      || input.shareUsageStatistics !== undefined || notifications.length > 0
    if (!wanted) return
    if (!service) throw new SettingsError('SAVE_FAILED', `${nameSettings(settingKeys.filter((key) => input[key] !== undefined && platformSettings.has(key)))}暂不可用`)
    if (input.theme !== undefined) await service.setThemePreference(input.theme)
    if (input.highContrast !== undefined) await service.setHighContrast(input.highContrast)
    if (input.shareUsageStatistics !== undefined) await service.setPrivacyPreference('anonymousUsage', input.shareUsageStatistics)
    for (const { kind, enabled } of notifications) await service.setNotificationPreference(kind, enabled)
    if (input.launchAtLogin !== undefined) await service.setStartup(input.launchAtLogin)
  }

  /** 一次改好几项时，前几项可能已经存下了，只说没存上的那几项。 */
  function describeUnsaved(input: UiUpdateSettingsInput): string {
    const { settings, partialNotifications } = buildSnapshot()
    const missed = settingKeys.filter((key) => input[key] !== undefined
      && (settings[key] !== input[key] || partialNotifications?.some((partial) => partial === key)))
    return missed.length > 0 ? `${nameSettings(missed)}没有保存成功，请重试` : '设置保存失败，请重试'
  }

  async function settle<T>(operation: () => Promise<T>, describeFailure: () => string): Promise<UiResult<T, UiSettingsErrorCode>> {
    try {
      return { ok: true, data: await operation() }
    } catch (error) {
      if (error instanceof SettingsError) return { ok: false, error: { code: error.code, customerMessage: error.message, retryable: error.code === 'SAVE_FAILED' } }
      runtimeLog.exception('config', 'ui.settings.failed', error)
      return { ok: false, error: { code: 'SAVE_FAILED', customerMessage: describeFailure(), retryable: true } }
    } finally {
      // 失败时前几项可能已经存下了，也要让界面照真正存下的显示。
      emit()
    }
  }

  return {
    service: {
      getSettings: async () => ({ ok: true, data: buildSnapshot() }),
      updateSettings: (input) => inOrder(() => settle(async () => {
        if (input.problemReportingNoticeShown === true) {
          // 和旧告知一样，只记这台电脑说过了，不触发改主题、检查更新等设置联动。
          await systemService.updateStoredConfig({ version: 2, problemReportingNoticeShown: true })
          const snapshot = buildSnapshot()
          if (!snapshot.problemReportingNoticeShown) throw new SettingsError('SAVE_FAILED', '告知记录保存失败，请重试')
          return snapshot
        }
        const update = buildStoredUpdate(input, site, input.resetTextSize && hostOptions.getWindowCapabilities?.().largeTextByDefault)
        if (update) await save(update)
        await changePlatform(input)
        if (input.claudeWritesInsideProject !== undefined) await changeClaudeSetting('claudeWritesInsideProject', input.claudeWritesInsideProject)
        if (input.omitAiSignature !== undefined) await changeClaudeSetting('omitAiSignature', input.omitAiSignature)
        const snapshot = buildSnapshot()
        for (const key of ['sendErrorReports', 'shareUsageStatistics'] as const) {
          if (input[key] !== undefined && (snapshot.unavailable.includes(key) || snapshot.settings[key] !== input[key])) {
            throw new SettingsError('SAVE_FAILED', `${nameSettings([key])}未能确认保存，请重新检查`)
          }
        }
        return snapshot
      }, () => describeUnsaved(input))),
      saveInstructions: ({ text }) => settle(async () => {
        if (!systemService.saveStandingInstructions) throw new SettingsError('SAVE_FAILED', '自定义指令暂不可用')
        const { tools } = await systemService.saveStandingInstructions(text)
        const missed = tools.filter(({ outcome }) => outcome === 'skipped' || outcome === 'failed')
        if (missed.length > 0) {
          const detail = `未能写入 ${missed.map(({ provider }) => toolNames[provider]).join('、')}。请确认工具的配置文件可以修改，`
          // 只有至少一家成功时，配置服务才会记下新指令。
          if (missed.length === tools.length) throw new SettingsError('SAVE_FAILED', `${detail}再试一次。`)
          throw new SettingsError('PARTLY_APPLIED', `已保存，但${detail}再点「重试写入」。`)
        }
        return buildSnapshot()
      }, () => '自定义指令保存失败，请重试'),
      chooseWorkFolder: () => settle(async () => {
        const chosen = await parts.chooseDirectory()
        if (!chosen) return { status: 'cancelled' as const }
        if (!shouldRememberWorkspace(chosen, { platform: environment.platform, home: parts.homeDirectory })
          || !resolveRememberedWorkspace(chosen, { platform: environment.platform, home: parts.homeDirectory, defaultWorkspace: parts.homeDirectory })) {
          throw new SettingsError('FOLDER_NOT_ALLOWED', '该位置包含其他文件，请选择或新建一个单独的文件夹')
        }
        await save({ version: 2, workspace: chosen, workspaceChosenAt: Date.now() })
        return { status: 'chosen' as const, snapshot: buildSnapshot() }
      }, () => '工作文件夹保存失败，请重试'),
      subscribe(listener) {
        listeners.add(listener)
        readPlatform()
        return () => listeners.delete(listener)
      },
    },
    messages,
    toolNoticed: () => messages.refresh(),
    accountChanged: ({ userChanged, previous }) => { if (userChanged) messages.forget(previous !== null) },
    dispose() {
      stopRemoteNotices?.()
      unsubscribePlatform?.()
      unsubscribePlatform = null
      messages.dispose()
      listeners.clear()
    },
  }
}

const toolNames: Readonly<Record<'claude' | 'codex' | 'grok', string>> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok' }

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}
