import { describe, expect, it } from 'vitest'
import {
  canOpenNotificationSettings,
  closeToTrayLabel,
  closeToTrayNote,
  createCloseBehaviorRefresher,
  launchAtLoginFallbackNote,
  notificationSettingsUnavailableText,
  openNotificationSettingsLabel,
  settingsAutoSavedFlashMs,
  settingsSearchEmptyHint,
  syncSettingsTheme,
  testNotificationHandedOffText,
} from './SettingsPage'

// 决定单 D30：Mac 上没有「托盘」，同一个图标在屏幕顶部的菜单栏里；Windows、Linux 照旧。
describe('settings close and startup wording', () => {
  it('suggests the local name for the close action when a settings search has no results', () => {
    expect(settingsSearchEmptyHint(true)).toBe('请尝试其他关键词，如「菜单栏」「镜像」「快捷键」。')
    expect(settingsSearchEmptyHint(false)).toBe('请尝试其他关键词，如「托盘」「镜像」「快捷键」。')
  })

  it('names hiding the window after the menu bar on macOS', () => {
    expect(closeToTrayLabel(true)).toBe('收到菜单栏')
    expect(closeToTrayNote(true, false)).toBe('收到菜单栏后，正在进行的安装会继续在后台运行')
    expect(closeToTrayNote(true, true)).toBe('收到菜单栏后，正在进行的安装会继续在后台运行')
    expect(launchAtLoginFallbackNote(true)).toBe('开机后在菜单栏中待命，不弹出窗口；开机后数分钟内不进行检测和更新，以免占用系统资源。需要时请点击屏幕顶部的星芒图标。')
  })

  it('keeps the tray wording on Windows and Linux', () => {
    expect(closeToTrayLabel(false)).toBe('缩到托盘')
    expect(closeToTrayNote(false, false)).toBe('缩到托盘后，正在进行的安装会继续在后台运行')
    expect(closeToTrayNote(false, true)).toBe('缩到托盘后，加速和正在进行的安装会继续在后台运行')
    expect(launchAtLoginFallbackNote(false)).toBe('开机后在托盘中待命，不弹出窗口')
  })
})

// 决定单 D68：系统里把星芒的通知关了，测试通知照样「发得出去」，界面不能再说「已发送」。
describe('settings test notification wording', () => {
  it('says the notification was handed to the system and where to look when it does not show', () => {
    expect(testNotificationHandedOffText).toBe('测试通知已提交给系统。如未收到，请在系统通知设置中确认星芒的通知已开启。')
    expect(testNotificationHandedOffText).not.toContain('已发送')
    expect(openNotificationSettingsLabel).toBe('打开系统通知设置')
    expect(notificationSettingsUnavailableText).toBe('无法打开系统通知设置，请在系统设置中找到「通知」。')
  })

  it('offers to open the system notification settings only on Windows and macOS', () => {
    expect(canOpenNotificationSettings('windows')).toBe(true)
    expect(canOpenNotificationSettings('macos')).toBe(true)
    expect(canOpenNotificationSettings('linux')).toBe(false)
    expect(canOpenNotificationSettings('')).toBe(false)
  })
})

describe('settings closeBehavior focus refresh guard', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => { resolve = done })
    return { promise, resolve }
  }

  it('drops a slow focus read that resolves after a newer focus read', async () => {
    const applied: Array<'tray' | 'quit' | undefined> = []
    const slow = deferred<{ closeBehavior?: 'tray' | 'quit' }>()
    const fast = deferred<{ closeBehavior?: 'tray' | 'quit' }>()
    let call = 0
    const refresher = createCloseBehaviorRefresher({
      isWriting: () => false,
      getSettings: () => (++call === 1 ? slow.promise : fast.promise),
      applyCloseBehavior: (value) => { applied.push(value) },
    })

    const first = refresher.refresh()
    const second = refresher.refresh()
    fast.resolve({ closeBehavior: 'tray' })
    await second
    slow.resolve({ closeBehavior: undefined })
    await first

    expect(applied).toEqual(['tray'])
  })

  it('invalidates an in-flight focus read when the user saves a new setting even after pending writes return to zero', async () => {
    let closeBehavior: 'tray' | 'quit' | undefined = undefined
    let pendingWrites = 0
    const staleRead = deferred<{ closeBehavior?: 'tray' | 'quit' }>()
    const refresher = createCloseBehaviorRefresher({
      isWriting: () => pendingWrites > 0,
      getSettings: () => staleRead.promise,
      applyCloseBehavior: (value) => { closeBehavior = value },
    })

    const refreshing = refresher.refresh()
    // User flips closeBehavior to 'quit'; the save finishes quickly so pendingWrites is 0 again before staleRead lands.
    refresher.invalidate()
    pendingWrites += 1
    closeBehavior = 'quit'
    pendingWrites -= 1

    staleRead.resolve({ closeBehavior: 'tray' })
    await refreshing
    expect(closeBehavior).toBe('quit')
  })

  it('skips refreshing while hidden or while a settings write is in flight', async () => {
    let reads = 0
    let visible = false
    let writing = false
    const applied: Array<'tray' | 'quit' | undefined> = []
    const refresher = createCloseBehaviorRefresher({
      isVisible: () => visible,
      isWriting: () => writing,
      getSettings: async () => {
        reads += 1
        return { closeBehavior: 'tray' }
      },
      applyCloseBehavior: (value) => { applied.push(value) },
    })

    await refresher.refresh()
    visible = true
    writing = true
    await refresher.refresh()
    expect(reads).toBe(0)
    expect(applied).toEqual([])

    writing = false
    await refresher.refresh()
    expect(reads).toBe(1)
    expect(applied).toEqual(['tray'])
  })
})

describe('syncSettingsTheme', () => {
  it('updates cached settings.theme when topbar switches theme in fallback mode and preserves reference when unchanged', () => {
    const initial = { settings: { theme: 'light' as 'light' | 'dark', uiScale: '100' }, capabilities: {} }
    expect(syncSettingsTheme(null, 'dark')).toBeNull()
    expect(syncSettingsTheme(initial, undefined)).toBe(initial)
    expect(syncSettingsTheme(initial, 'light')).toBe(initial)
    const updated = syncSettingsTheme(initial, 'dark')
    expect(updated).not.toBe(initial)
    expect(updated?.settings.theme).toBe('dark')
    expect(updated?.settings.uiScale).toBe('100')
  })
})

describe('auto-saved contract', () => {
  it('keeps the auto-saved pill visible for 1.8 seconds', () => {
    expect(settingsAutoSavedFlashMs).toBe(1800)
  })
})
