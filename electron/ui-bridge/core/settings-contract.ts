// 不要改这里。这一份抄自 xingmang/core/settings-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

export type UiThemeChoice = 'system' | 'light' | 'dark'
export type UiInterfaceScale = '90' | '100' | '110' | '125'
export type UiCloseBehavior = 'ask' | 'background' | 'quit'
export type UiRouteChoice = 'auto' | 'route-1' | 'route-2'
export type UiDownloadSource = 'auto' | 'domestic' | 'official'

/** 这台电脑上的偏好，跟登录哪个账号无关。 */
export interface UiSettings {
  readonly theme: UiThemeChoice
  readonly highContrast: boolean
  readonly scale: UiInterfaceScale
  readonly largeText: boolean
  readonly reduceMotion: boolean
  readonly hardwareAcceleration: boolean

  readonly launchAtLogin: boolean
  readonly closeBehavior: UiCloseBehavior
  readonly checkEnvironmentOnStart: boolean
  readonly desktopNotifications: boolean
  /** 任务完成，或者停下来等客户。 */
  readonly notifyTaskAttention: boolean
  readonly notifyTaskInterrupted: boolean
  readonly notifyLowBalance: boolean
  readonly notifyHighSpend: boolean
  readonly notifyInstallResults: boolean
  readonly notifyAnnouncements: boolean

  readonly route: UiRouteChoice
  readonly remindRestart: boolean
  readonly downloadSource: UiDownloadSource

  readonly claudeWritesInsideProject: boolean
  readonly omitAiSignature: boolean
  readonly autoUpdateTools: boolean

  readonly sendErrorReports: boolean
  readonly shareUsageStatistics: boolean

  readonly checkUpdatesOnStart: boolean
  readonly downloadUpdatesAutomatically: boolean
}

export type UiSettingKey = keyof UiSettings

export interface UiSettingsSnapshot {
  readonly settings: UiSettings
  /** 只读。偏好由开关显示，实际状态由主程序重新核对。旧版没核对时不能说已经应用。 */
  readonly claudeWriteBoundary?: 'enabled' | 'disabled' | 'personal-enabled' | 'personal-disabled' | 'later' | 'unknown'
  /** 旧版允许分别设置各类提醒。组内只有部分开启时，不能当作整组关闭。 */
  readonly partialNotifications?: ReadonlyArray<Extract<UiSettingKey, `notify${string}`>>
  /** 仅 false 表示需要首次说明问题自查上报。旧版没有这一项，不显示。 */
  readonly problemReportingNoticeShown?: boolean
  /** 这台电脑上改不了的几项，不显示。 */
  readonly unavailable: ReadonlyArray<UiSettingKey>
  /** 改了要重开软件才生效、现在还没生效的几项。 */
  readonly pendingRestart: ReadonlyArray<UiSettingKey>
  /** 开机启动已经登记、系统还没放行这类要客户自己处理的，一句话。 */
  readonly launchAtLoginNote: string | null
  /** 只有名字，不是完整位置。没选过是 null。 */
  readonly workFolderName: string | null
  readonly instructions: string
}

export type UiSettingsErrorCode = 'SAVE_FAILED' | 'FOLDER_NOT_ALLOWED' | 'PARTLY_APPLIED'

export interface UiSettingsChangedEvent {
  readonly type: 'settings-changed'
  readonly snapshot: UiSettingsSnapshot
}

/** 告知记录只能单独写，不能夹在普通设置里一起改。 */
export type UiUpdateSettingsInput =
  | (Partial<UiSettings> & { readonly resetTextSize?: true; readonly problemReportingNoticeShown?: never })
  | ({ readonly problemReportingNoticeShown: true; readonly resetTextSize?: never } & Partial<Record<UiSettingKey, never>>)

export type UiChooseWorkFolderResult =
  | { readonly status: 'cancelled' }
  | { readonly status: 'chosen'; readonly snapshot: UiSettingsSnapshot }

export interface SettingsDomainService {
  getSettings(): Promise<UiResult<UiSettingsSnapshot, UiSettingsErrorCode>>
  /** 只改带上的几项。有一项没存成就回失败，界面照回来的事件显示真正存下的。 */
  updateSettings(input: UiUpdateSettingsInput): Promise<UiResult<UiSettingsSnapshot, UiSettingsErrorCode>>
  /** 自定义指令，最多 2000 字，空的是清掉。`PARTLY_APPLIED` 是存下了，但有工具没写进去。 */
  saveInstructions(input: { readonly text: string }): Promise<UiResult<UiSettingsSnapshot, UiSettingsErrorCode>>
  /** 弹系统的选文件夹窗口。 */
  chooseWorkFolder(): Promise<UiResult<UiChooseWorkFolderResult, UiSettingsErrorCode>>
  subscribe(listener: (event: UiSettingsChangedEvent) => void): UiUnsubscribe
}
