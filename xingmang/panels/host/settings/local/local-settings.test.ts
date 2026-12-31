import { describe, expect, it, vi } from 'vitest'
import type { UiSettings } from '../../../../core/settings-contract'
import { availableSettingsPages, readySettingsPages, type HostSettingsPage } from '../define'
import * as shippedSettings from '../registry'
import { describeLastActive, describeLoginDevice } from './device-name'
import { pickResettable } from './DeviceSettings'
import { findPasswordField } from './ProfileSettings'
import { describeDownload, toUpdateState } from './UpdateSettings'
import { applyDisplayPreferences } from './use-display-preferences'
import { applyPendingChanges } from './use-settings'

const settings: UiSettings = {
  theme: 'system', highContrast: false, scale: '100', largeText: false, reduceMotion: false, hardwareAcceleration: true,
  launchAtLogin: false, closeBehavior: 'ask', checkEnvironmentOnStart: true, desktopNotifications: true,
  notifyTaskAttention: true, notifyTaskInterrupted: true, notifyLowBalance: true, notifyHighSpend: true, notifyInstallResults: true, notifyAnnouncements: true,
  route: 'auto', remindRestart: true, downloadSource: 'auto', claudeWritesInsideProject: false, omitAiSignature: false, autoUpdateTools: false,
  sendErrorReports: true, shareUsageStatistics: true, checkUpdatesOnStart: true, downloadUpdatesAutomatically: true,
}

describe('login devices', () => {
  it('names a device by its system and browser, and never guesses', () => {
    expect(describeLoginDevice('Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0')).toBe('Windows 电脑 · Edge')
    expect(describeLoginDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) xingmang-ai-manager/1.0.0 Chrome/140.0')).toBe('Mac')
    expect(describeLoginDevice('')).toBe('其他设备')
    expect(describeLoginDevice('curl/8.0')).toBe('其他设备')
  })

  it('writes the year only when it is not this year and leaves out an unreadable time', () => {
    const now = new Date(2026, 11, 26, 12)
    expect(describeLastActive(new Date(2026, 11, 26, 8).toISOString(), now)).toBe('最近使用：今天')
    expect(describeLastActive(new Date(2026, 11, 18, 8).toISOString(), now)).toBe('最近使用：12 月 18 日')
    expect(describeLastActive(new Date(2025, 0, 3, 8).toISOString(), now)).toBe('最近使用：2025 年 1 月 3 日')
    expect(describeLastActive('soon', now)).toBe('')
  })
})

describe('device settings', () => {
  it('keeps the latest of several changes that are still being saved', () => {
    expect(applyPendingChanges(settings, [{ id: 1, input: { route: 'route-1' } }, { id: 2, input: { route: 'route-2', largeText: true } }])).toMatchObject({ route: 'route-2', largeText: true, scale: '100' })
  })

  it('resets the appearance without the settings this computer cannot change', () => {
    expect(pickResettable(['theme', 'highContrast'])).toEqual({ resetTextSize: true, reduceMotion: false })
    expect(pickResettable([])).toEqual({ resetTextSize: true, theme: 'system', reduceMotion: false, highContrast: false })
  })

  it('marks the window only for the display settings that are on', () => {
    const root = { setAttribute: vi.fn(), removeAttribute: vi.fn() }
    applyDisplayPreferences(root, { ...settings, largeText: true })
    expect(root.setAttribute.mock.calls).toEqual([['data-large-text', 'true']])
    expect(root.removeAttribute.mock.calls).toEqual([['data-reduced-motion'], ['data-high-contrast']])
  })
})

describe('updates', () => {
  it('says how much is downloaded, and nothing made up before the size is known', () => {
    const downloading = { status: 'downloading', version: '1.0.1', percent: 24.6, transferredBytes: 25 * 1024 * 1024, totalBytes: 100 * 1024 * 1024, bytesPerSecond: null } as const
    expect(describeDownload(downloading)).toBe('25.0 MB / 100 MB')
    expect(describeDownload({ ...downloading, totalBytes: 0 })).toBe('正在准备下载')
    expect(toUpdateState(downloading)).toMatchObject({ percent: 25 })
    expect(toUpdateState({ status: 'current' })).toEqual({ status: 'current' })
  })
})

describe('password problems', () => {
  it('marks the field the customer has to correct', () => {
    expect(findPasswordField('INVALID_CREDENTIALS', 'change')).toBe('current')
    expect(findPasswordField('EMAIL_CODE_INVALID', 'reset')).toBe('link')
    expect(findPasswordField('NETWORK_ERROR', 'change')).toBeUndefined()
  })
})

describe('settings pages', () => {
  const pages = Object.values<HostSettingsPage>(shippedSettings)

  it('offers privacy before login with only local settings available', () => {
    const local = availableSettingsPages(readySettingsPages(pages, ['settings']), false)
    expect(local.map(({ section }) => section).sort()).toEqual(['appearance', 'general', 'network', 'privacy', 'shortcuts'])
    expect(availableSettingsPages(readySettingsPages(pages, ['deviceData', 'storage']), false)).toEqual([])
  })

  it('offers a page only when every domain it needs is connected', () => {
    // 订单只用最早那份账单接口，不等别的领域，一直都在。
    expect(readySettingsPages(pages, []).map(({ section }) => section)).toEqual(['orders'])
    expect(readySettingsPages(pages, ['settings']).map(({ section }) => section).sort()).toEqual(['appearance', 'conversation', 'general', 'network', 'orders', 'privacy', 'shortcuts'])
    expect(readySettingsPages(pages, ['updates', 'settings']).map(({ section }) => section)).toContain('updates')
    expect(readySettingsPages(pages, ['avatars']).map(({ section }) => section)).toEqual(['profile', 'orders'])
  })
})
