import { validateStandingInstructions } from '../../standing-instructions'
import type { SettingsDomainService, UiSettingKey, UiSettings, UiUpdateSettingsInput } from '../core/settings-contract'
import { fail, requireBoolean, requireEnumValue, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

type SettingReaders = { readonly [TKey in UiSettingKey]: (value: unknown) => UiSettings[TKey] }

function readOneOf<T extends string>(...allowed: readonly T[]): (value: unknown) => T {
  const known = new Set(allowed)
  return (value) => requireEnumValue(value, known, '设置')
}

function readSwitch(value: unknown): boolean {
  return requireBoolean(value, '设置')
}

const settingReaders: SettingReaders = {
  theme: readOneOf('system', 'light', 'dark'),
  highContrast: readSwitch,
  scale: readOneOf('90', '100', '110', '125'),
  largeText: readSwitch,
  reduceMotion: readSwitch,
  hardwareAcceleration: readSwitch,
  launchAtLogin: readSwitch,
  closeBehavior: readOneOf('ask', 'background', 'quit'),
  checkEnvironmentOnStart: readSwitch,
  desktopNotifications: readSwitch,
  notifyTaskAttention: readSwitch,
  notifyTaskInterrupted: readSwitch,
  notifyLowBalance: readSwitch,
  notifyHighSpend: readSwitch,
  notifyInstallResults: readSwitch,
  notifyAnnouncements: readSwitch,
  route: readOneOf('auto', 'route-1', 'route-2'),
  remindRestart: readSwitch,
  downloadSource: readOneOf('auto', 'domestic', 'official'),
  claudeWritesInsideProject: readSwitch,
  omitAiSignature: readSwitch,
  autoUpdateTools: readSwitch,
  sendErrorReports: readSwitch,
  shareUsageStatistics: readSwitch,
  checkUpdatesOnStart: readSwitch,
  downloadUpdatesAutomatically: readSwitch,
}

export const uiSettingKeys = Object.keys(settingReaders) as readonly UiSettingKey[]

function parseSettingsUpdate(value: unknown): UiUpdateSettingsInput {
  const input = requirePlainObject(value, [...uiSettingKeys, 'problemReportingNoticeShown', 'resetTextSize'], '设置')
  if (Object.hasOwn(input, 'problemReportingNoticeShown')) {
    if (input.problemReportingNoticeShown !== true || Object.keys(input).length !== 1) fail('问题上报告知记录格式错误')
    return { problemReportingNoticeShown: true }
  }
  const given = uiSettingKeys.filter((key) => input[key] !== undefined)
  const changes = Object.fromEntries(given.map((key) => [key, settingReaders[key](input[key])]))
  if (Object.hasOwn(input, 'resetTextSize')) {
    if (input.resetTextSize !== true || Object.hasOwn(input, 'scale') || Object.hasOwn(input, 'largeText')) fail('恢复默认字号的设置不正确')
    return { ...changes, resetTextSize: true }
  }
  if (given.length === 0) fail('没有要改的设置')
  return changes
}

// 都是这台电脑上的偏好，登录页上也要按它显示；不碰账号的东西。
export const settingsDomain = defineUiDomain<SettingsDomainService>()({
  id: 'settings',
  events: 'device',
  methods: {
    getSettings: { log: 'quiet-success', login: 'optional', input: 'none' },
    updateSettings: { log: 'normal', login: 'optional', input: parseSettingsUpdate },
    saveInstructions: {
      // 客户自己写的话，可能带着公司、项目的名字。
      log: 'secret',
      login: 'optional',
      input: (value) => ({ text: validateStandingInstructions(requirePlainObject(value, ['text'], '自定义指令').text) }),
    },
    chooseWorkFolder: { log: 'normal', login: 'optional', input: 'none' },
  },
})
