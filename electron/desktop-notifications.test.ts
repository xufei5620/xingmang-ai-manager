import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDesktopNotificationController,
  getDesktopNotificationCapability,
  standardAccountUpdateNotice,
  updateDesktopNotification,
  type DesktopNotificationControllerOptions,
  type DesktopNotificationRuntime,
} from './desktop-notifications'
import type { UpdateSnapshot } from './updater'
import { attachRendererDelivery, detachRendererDelivery, setNotificationAccount } from './platform/renderer-delivery-bridge'
import { setPageNamesUi } from './ui-page-names'

vi.mock('electron', () => ({ Notification: vi.fn() }))

beforeEach(() => { setNotificationAccount('xm:1', () => true) })
afterEach(() => { setNotificationAccount(null) })

function update(overrides: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return { phase: 'available', currentVersion: '0.1.31', availableVersion: '0.2.0', releaseName: null, releaseNotesText: null, checkedAt: null, progress: null, error: null, development: false, ...overrides }
}

function fixture(overrides: Partial<DesktopNotificationControllerOptions> = {}, runtimeOverrides: Partial<DesktopNotificationRuntime> = {}) {
  const notifications: Array<EventEmitter & { show: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = []
  const options: DesktopNotificationControllerOptions = { readEnabled: () => true, focusMainWindow: vi.fn(), onOpenUpdates: vi.fn(), onError: vi.fn(), ...overrides }
  const runtime: DesktopNotificationRuntime = {
    isSupported: vi.fn(() => true),
    create: vi.fn(() => { const notification = Object.assign(new EventEmitter(), { show: vi.fn(), close: vi.fn() }); notifications.push(notification); return notification }),
    ...runtimeOverrides,
  }
  return { notifications, options, runtime, controller: createDesktopNotificationController(options, runtime) }
}

describe('desktop notification capability', () => {
  it('reports platform API support without claiming delivery permission', () => {
    expect(getDesktopNotificationCapability({ isSupported: () => true })).toEqual({ supported: true })
    expect(getDesktopNotificationCapability({ isSupported: () => false })).toEqual({ supported: false, reason: 'unsupported' })
    expect(getDesktopNotificationCapability({ isSupported: () => { throw new Error('native unavailable') } })).toEqual({ supported: false, reason: 'unavailable' })
  })
})

describe('desktop update notification content', () => {
  it.each(['checking', 'downloading', 'idle', 'cancelled', 'not-available', 'disabled', 'error'] as const)('does not announce non-actionable %s updates', (phase) => {
    expect(updateDesktopNotification(update({ phase }))).toBeNull()
  })

  it('does not expose release notes or announce failed, missing or current versions', () => {
    expect(updateDesktopNotification(update({ error: { code: 'INSTALL_FAILED', message: 'failure' } }))).toBeNull()
    expect(updateDesktopNotification(update({ availableVersion: null }))).toBeNull()
    expect(updateDesktopNotification(update({ availableVersion: '0.1.31' }))).toBeNull()
    expect(updateDesktopNotification(update({ availableVersion: 'version\nsecret' }))).toBeNull()
    const notification = updateDesktopNotification(update({ releaseNotesText: 'private detail not for toast', releaseName: 'another field' }))!
    expect(notification.title).toBe('星芒AI有可用更新')
    expect(notification.body).toBe('版本 0.2.0 已可下载。')
  })

  it('asks Linux users to click install because nothing installs on its own there', () => {
    const linux = { installMethod: 'system-installer' as const }
    expect(updateDesktopNotification(update({ ...linux, phase: 'downloaded' }), true)?.body).toBe('新版 0.2.0 已下载，请前往「设置 › 版本更新」点击「安装新版本」。')
    expect(updateDesktopNotification(update({ ...linux, phase: 'downloaded' }), false)?.body).toBe('新版 0.2.0 已下载，请前往「设置 › 版本更新」点击「安装新版本」。')
    expect(updateDesktopNotification(update(linux), true)?.body).toBe('新版 0.2.0 正在后台下载，下载完成后请前往「设置 › 版本更新」点击「安装新版本」。')
    expect(updateDesktopNotification(update(linux), false)?.body).toBe('版本 0.2.0 已可下载。')
    expect(updateDesktopNotification(update({ phase: 'downloaded' }), true, 'win32')?.body).toBe('新版 0.2.0 已下载，可立即安装，也可在关闭软件或下次启动时安装。')
  })

  // 下好以后 3 秒就跳框问要不要装（update-install-prompt.ts），通知不能再说「不打断你现在用」；
  // 能闲时装的 Mac 多说一句，跟跳框里那句一个意思（0.2.22 发版前回归检查第 6 条）。
  it('mentions the idle install on a Mac that can install without a prompt', () => {
    expect(updateDesktopNotification(update({ phase: 'downloaded', idleInstall: true }), true, 'darwin')?.body)
      .toBe('新版 0.2.0 已下载，可立即安装，也可在退出星芒或下次启动时安装。电脑空闲时星芒也会自动安装。')
    expect(updateDesktopNotification(update({ phase: 'downloaded', idleInstall: true }), false, 'darwin')?.body).toBe('版本 0.2.0 已下载，可在「设置 › 版本更新」重启并安装。')
    expect(updateDesktopNotification(update({ idleInstall: true }), true, 'darwin')?.body).not.toContain('自己装好')
  })
})

describe('notifications a feature writes itself', () => {
  it.each(['task', 'mail'])('closes %s reminders on sign-out and rechecks a queued click without disturbing installs or updates', async (source) => {
    const calls: string[] = []
    const open = vi.fn()
    const mismatch = vi.fn()
    const sendNow = (_key: string, send: () => void) => send()
    attachRendererDelivery(sendNow, open, mismatch)
    const { controller, notifications } = fixture({ focusMainWindow: () => { calls.push('focus') } })
    try {
      setNotificationAccount('xm:1', () => true)
      const notice = {
        ...(source === 'task' ? { key: 'task:1', kind: 'task' as const, title: '任务完成' } : { key: 'mail:1', title: '邮件提醒' }),
        body: '提醒', onClick: () => { calls.push(source) },
      }
      expect(controller.notifyCustomer(notice)).toBe('requested')
      expect(controller.notifyCustomer({ key: 'install:1', kind: 'install', title: '安装完成', body: '已安装' })).toBe('requested')
      expect(controller.handleUpdate(update())).toBe('requested')
      notifications[0].emit('click')
      setNotificationAccount(null)
      expect(notifications[0].close).toHaveBeenCalledOnce()
      expect(notifications[1].close).not.toHaveBeenCalled()
      expect(notifications[2].close).not.toHaveBeenCalled()
      expect(controller.notifyCustomer(notice)).toBe('ignored')
      setNotificationAccount('xm:2', () => true)
      expect(controller.notifyCustomer(notice)).toBe('requested')
      await vi.waitFor(() => expect(mismatch).toHaveBeenCalledExactlyOnceWith())
      expect(calls).toEqual(['focus'])
      expect(open).not.toHaveBeenCalled()
    } finally {
      detachRendererDelivery(sendNow)
      controller.dispose()
      setNotificationAccount(null)
    }
  })

  it('shows each key once and goes to the feature after bringing the window back', async () => {
    const calls: string[] = []
    const { controller, notifications, runtime } = fixture({ focusMainWindow: () => { calls.push('focus') } })
    const notice = { key: 'automation:1', title: '自动任务已完成', body: '每日整理', onClick: () => { calls.push('open') } }
    expect(controller.notifyCustomer(notice)).toBe('requested')
    expect(controller.notifyCustomer(notice)).toBe('duplicate')
    expect(runtime.create).toHaveBeenCalledTimes(1)
    notifications[0].emit('click')
    await vi.waitFor(() => expect(calls).toEqual(['focus', 'open']))
  })

  it('stays silent when the customer turned notifications off and lets a failed one be sent again', () => {
    expect(fixture({ readEnabled: () => false }).controller.notifyCustomer({ key: 'a', title: '甲', body: '乙' })).toBe('ignored')
    const { controller, notifications, options } = fixture()
    controller.notifyCustomer({ key: 'a', title: '甲', body: '乙' })
    notifications[0].emit('failed', {}, 'denied')
    expect(options.onError).toHaveBeenCalledOnce()
    expect(controller.notifyCustomer({ key: 'a', title: '甲', body: '乙' })).toBe('requested')
  })

  it('does not count a key whose notification could not even be created', () => {
    let broken = true
    const create = vi.fn(() => {
      if (broken) throw new Error('native unavailable')
      return Object.assign(new EventEmitter(), { show: vi.fn(), close: vi.fn() })
    })
    const { controller } = fixture({}, { create })
    expect(controller.notifyCustomer({ key: 'a', title: '甲', body: '乙' })).toBe('failed')
    broken = false
    expect(controller.notifyCustomer({ key: 'a', title: '甲', body: '乙' })).toBe('requested')
  })

  it('does not let failed notifications use up the allowance', () => {
    const { controller, notifications } = fixture()
    for (let index = 0; index < 12; index += 1) {
      controller.notifyCustomer({ key: `k${index}`, title: '甲', body: '乙' })
      notifications[index].emit('failed', {}, 'denied')
    }
    expect(controller.notifyCustomer({ key: 'ok', title: '甲', body: '乙' })).toBe('requested')
  })

  it('caps a burst and never makes an update notification appear again', () => {
    vi.useFakeTimers()
    try {
      const onCustomerLimited = vi.fn()
      const { controller, notifications } = fixture({ onCustomerLimited })
      expect(controller.handleUpdate(update({ phase: 'downloaded' }))).toBe('requested')
      const results = Array.from({ length: 200 }, (_, index) => controller.notifyCustomer({ key: `k${index}`, title: '甲', body: '乙' }))
      expect(results.filter((result) => result === 'requested')).toHaveLength(10)
      expect(results.at(-1)).toBe('limited')
      expect(onCustomerLimited).toHaveBeenCalledOnce()
      // 电脑时间往回调不影响。
      vi.setSystemTime(Date.now() - 24 * 60 * 60 * 1000)
      expect(notifications[0].close).not.toHaveBeenCalled()
      expect(controller.handleUpdate(update({ phase: 'downloaded' }))).toBe('duplicate')
      vi.advanceTimersByTime(10 * 60 * 1000)
      expect(controller.notifyCustomer({ key: 'k199', title: '甲', body: '乙' })).toBe('requested')
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts one conversation once however often it asks, and keeps only its latest on screen', () => {
    const { controller, notifications } = fixture()
    const ask = (index: number) => controller.notifyCustomer({ key: `ask${index}`, topic: 'chat:c1', title: 'Codex 待确认', body: '请返回星芒' })
    for (let index = 0; index < 30; index += 1) expect(ask(index)).toBe('requested')
    expect(notifications.filter(({ close }) => close.mock.calls.length === 0)).toHaveLength(1)
    // A mail reminder and a finished task still come through.
    for (let index = 0; index < 9; index += 1) expect(controller.notifyCustomer({ key: `mail:${index}`, title: '邮件提醒', body: '乙' })).toBe('requested')
    expect(controller.notifyCustomer({ key: 'mail:9', title: '邮件提醒', body: '乙' })).toBe('limited')
    expect(ask(30)).toBe('requested')
  })
})

describe('desktop notification lifecycle', () => {
  it('defaults to announcing an app update when preferences cannot be read, respecting the master switch', () => {
    let enabled = false
    const f = fixture({ readEnabled: () => enabled, readUpdatesEnabled: () => { throw new Error('unreadable') } })
    expect(f.controller.handleUpdate(update())).toBe('ignored')
    expect(f.notifications).toHaveLength(0)
    enabled = true
    expect(f.controller.refresh()).toBe('requested')
    expect(f.notifications).toHaveLength(1)
  })

  it('mutes ordinary updates independently of other tasks and the imminent install announcement', () => {
    let enabled = false
    const { controller, notifications } = fixture({ readUpdatesEnabled: () => enabled })
    const task = { key: 't1', title: '任务', body: '已完成' }
    expect(controller.notifyCustomer(task)).toBe('requested')
    expect(controller.handleUpdate(update())).toBe('ignored')
    expect(controller.announce({ title: '即将安装', body: '星芒即将关闭' })).toBe('requested')
    enabled = true
    expect(controller.refresh()).toBe('requested')
    enabled = false
    expect(controller.handleUpdate(update({ phase: 'downloaded' }))).toBe('ignored')
    expect(notifications[2].close).toHaveBeenCalledOnce()
    expect(notifications[0].close).not.toHaveBeenCalled()
  })

  it('does not create system notifications before the preference is enabled', () => {
    const { controller, runtime } = fixture({ readEnabled: () => false })
    expect(controller.handleUpdate(update())).toBe('ignored')
    expect(runtime.create).not.toHaveBeenCalled()
  })

  it('reuses the last observed update when notifications are enabled later', () => {
    let enabled = false
    const { controller, notifications } = fixture({ readEnabled: () => enabled })
    controller.handleUpdate(update())
    enabled = true
    expect(controller.refresh()).toBe('requested')
    expect(notifications[0].show).toHaveBeenCalledOnce()
  })

  it('deduplicates repeated update events and preserves notification intent across intermediate progress', () => {
    const { controller, runtime } = fixture()
    expect(controller.handleUpdate(update())).toBe('requested')
    expect(controller.handleUpdate(update())).toBe('duplicate')
    expect(controller.handleUpdate(update({ phase: 'downloading', progress: { percent: 20, transferred: 20, total: 100, bytesPerSecond: 5 } }))).toBe('ignored')
    expect(controller.handleUpdate(update())).toBe('duplicate')
    expect(runtime.create).toHaveBeenCalledOnce()
  })

  it('replaces an available notice with downloaded and rejects a stale available event', () => {
    const { controller, notifications, runtime } = fixture()
    controller.handleUpdate(update())
    expect(controller.handleUpdate(update({ phase: 'downloaded' }))).toBe('requested')
    expect(notifications[0].close).toHaveBeenCalledOnce()
    expect(vi.mocked(runtime.create).mock.calls[1][0].title).toBe('星芒AI更新已下载')
    expect(controller.handleUpdate(update())).toBe('duplicate')
    expect(controller.handleUpdate(update({ phase: 'downloaded' }))).toBe('duplicate')
    expect(runtime.create).toHaveBeenCalledTimes(2)
  })

  it('allows a new version and records only a bounded number of active native notices', () => {
    const { controller, notifications } = fixture()
    for (let index = 0; index < 6; index++) expect(controller.handleUpdate(update({ availableVersion: `0.2.${index}` }))).toBe('requested')
    expect(notifications[0].close).toHaveBeenCalledOnce()
    expect(notifications[1].close).toHaveBeenCalledOnce()
    expect(notifications[5].close).not.toHaveBeenCalled()
  })

  it('focuses the main window before navigating to updates when clicked', async () => {
    const actions: string[] = []
    const { controller, notifications } = fixture({ focusMainWindow: async () => { actions.push('focus') }, onOpenUpdates: () => { actions.push('updates') } })
    controller.handleUpdate(update())
    notifications[0].emit('click')
    await vi.waitFor(() => expect(actions).toEqual(['focus', 'updates']))
  })

  it('reports a native unsupported platform without changing update or application notification state', () => {
    const { controller, runtime } = fixture({}, { isSupported: () => false })
    const state = update()
    expect(controller.handleUpdate(state)).toBe('unsupported')
    expect(runtime.create).not.toHaveBeenCalled()
    expect(state).toEqual(update())
  })

  it('does not consume a deduplication key when native creation fails', () => {
    const failure = new Error('native failed')
    const { controller, runtime, options } = fixture()
    vi.mocked(runtime.create).mockImplementationOnce(() => { throw failure })
    expect(controller.handleUpdate(update())).toBe('failed')
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(controller.handleUpdate(update())).toBe('requested')
  })

  it('allows retry after an asynchronous display failure without replaying an older available notice', () => {
    const { controller, notifications, options } = fixture()
    controller.handleUpdate(update())
    controller.handleUpdate(update({ phase: 'downloaded' }))
    notifications[1].emit('failed', {}, 'Notifications disabled by system')
    expect(options.onError).toHaveBeenCalledOnce()
    expect(controller.handleUpdate(update())).toBe('duplicate')
    expect(controller.handleUpdate(update({ phase: 'downloaded' }))).toBe('requested')
  })

  it('turning off notifications closes native objects without replaying them when re-enabled', () => {
    let enabled = true
    const { controller, notifications, runtime } = fixture({ readEnabled: () => enabled })
    controller.handleUpdate(update())
    enabled = false
    expect(controller.refresh()).toBe('ignored')
    expect(notifications[0].close).toHaveBeenCalledOnce()
    expect(notifications[0].eventNames()).toEqual([])
    enabled = true
    expect(controller.refresh()).toBe('duplicate')
    expect(runtime.create).toHaveBeenCalledOnce()
  })

  it('disposes native listeners and cancels an already queued click callback', async () => {
    const { controller, notifications, options } = fixture()
    controller.handleUpdate(update())
    notifications[0].emit('click')
    controller.dispose()
    controller.dispose()
    await Promise.resolve()
    expect(options.focusMainWindow).not.toHaveBeenCalled()
    expect(notifications[0].close).toHaveBeenCalledOnce()
    expect(notifications[0].eventNames()).toEqual([])
    expect(controller.handleUpdate(update({ availableVersion: '0.3.0' }))).toBe('ignored')
  })
})

describe('auto-update wording', () => {
  it.each(['available', 'downloaded'] as const)('says to quit the app for an automatic %s update on a Mac', (phase) => {
    const notice = updateDesktopNotification(update({ phase }), true, 'darwin')!
    expect(notice.body).toContain('退出星芒')
    expect(notice.body).not.toContain('关闭软件')
  })

  it('uses the active interface button for a manual update on a Mac', () => {
    try {
      const downloaded = update({ phase: 'downloaded' })
      setPageNamesUi('classic')
      expect(updateDesktopNotification(downloaded, false, 'darwin')?.body).toBe('版本 0.2.0 已下载，可在「设置 › 版本更新」重启并安装。')
      setPageNamesUi('1.0')
      expect(updateDesktopNotification(downloaded, false, 'darwin')?.body).toBe('版本 0.2.0 已下载，可在「设置 › 版本更新」重启更新。')
    } finally {
      setPageNamesUi('classic')
    }
  })

  it('tells the user the update installs itself when auto-update is on', () => {
    const available = updateDesktopNotification(update(), true, 'win32')!
    expect(available.body).toBe('新版 0.2.0 正在后台下载，下载完成后将在关闭软件时自动安装。')
    const downloaded = updateDesktopNotification(update({ phase: 'downloaded' }), true, 'win32')!
    expect(downloaded.body).toContain('可立即安装')
    expect(downloaded.body).not.toContain('重启并安装')
  })

  it('says how much disk space is missing once per version and retracts the stale downloading note', () => {
    const MB = 1024 ** 2
    const shortfall = { neededBytes: 600 * MB, freeBytes: 380 * MB }
    const disk = updateDesktopNotification(update({ diskShortfall: shortfall }), true)!
    expect(disk).toMatchObject({ key: '0.2.0:disk', stage: 'disk', title: '星芒AI更新暂不下载' })
    expect(disk.body).toBe('新版本暂不下载：磁盘仅剩 380 MB，安装更新约需 600 MB，还需清理出 220 MB。空间充足后将自动下载，无需再次操作。')
    expect(updateDesktopNotification(update({ diskShortfall: shortfall }), false)!.body).toContain('现在下载很可能失败')

    const { controller, notifications } = fixture({ readAutoUpdate: () => true })
    expect(controller.handleUpdate(update())).toBe('requested')
    expect(controller.handleUpdate(update({ diskShortfall: shortfall }))).toBe('requested')
    expect(notifications[0].close).toHaveBeenCalledOnce()
    // 3 小时后的下一轮：先回到「有新版本」，再量盘还是不够，两句都不再弹。
    expect(controller.handleUpdate(update())).toBe('duplicate')
    expect(controller.handleUpdate(update({ diskShortfall: shortfall }))).toBe('duplicate')
  })

  it('keeps the old wording when auto-update is off or cannot be read', () => {
    expect(updateDesktopNotification(update({ phase: 'downloaded' }))!.body).toBe('版本 0.2.0 已下载，可在「设置 › 版本更新」重启并安装。')
    const { controller, runtime } = fixture({ readAutoUpdate: () => { throw new Error('settings unreadable') } })
    controller.handleUpdate(update())
    expect(runtime.create).toHaveBeenCalledWith(expect.objectContaining({ body: '版本 0.2.0 已可下载。' }))
  })

  it('reads the auto-update switch through the controller', () => {
    const { controller, runtime } = fixture({ readAutoUpdate: () => true })
    controller.handleUpdate(update({ phase: 'downloaded' }))
    expect(runtime.create).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('可立即安装') }))
  })
})

describe('Windows account outside the administrators group', () => {
  // yoyo 2026-10-06 批的原话（句末补了句号），v4 批09 按钮改叫「重启并安装」；渲染层 registry/business.ts 那一份也钉着同一句。
  const approved = '当前系统账号不是管理员，安装更新时需要输入管理员密码。请由管理员账号点击「重启并安装」，或联系客服。'

  it('says an administrator has to install the downloaded version instead of promising it installs itself', () => {
    expect(standardAccountUpdateNotice).toBe(approved)
    for (const autoUpdate of [true, false]) {
      const downloaded = updateDesktopNotification(update({ phase: 'downloaded', installNeedsAdminPassword: true }), autoUpdate)!
      expect(downloaded).toMatchObject({ stage: 'downloaded', title: '星芒AI更新已下载', body: approved })
      expect(downloaded.body).not.toContain('自动装上')
    }
    // 管理员账号照旧。
    expect(updateDesktopNotification(update({ phase: 'downloaded', installNeedsAdminPassword: false }), true)!.body).toContain('可立即安装')
  })

  it('does not promise an install while the update is still downloading', () => {
    // 他 2026-10-06 回「改」批的原话。
    expect(updateDesktopNotification(update({ installNeedsAdminPassword: true }), true)!.body).toBe('新版 0.2.0 正在后台下载；本机安装更新需要输入管理员密码，下载完成后不会自动安装。')
    expect(updateDesktopNotification(update({ installNeedsAdminPassword: true }), false)!.body).toBe('版本 0.2.0 已可下载。')
    expect(updateDesktopNotification(update(), true, 'win32')!.body).toBe('新版 0.2.0 正在后台下载，下载完成后将在关闭软件时自动安装。')
  })

  it('replaces a downloaded notice shown before the account was known, once', () => {
    const { controller, notifications, runtime } = fixture({ readAutoUpdate: () => true })
    expect(controller.handleUpdate(update({ phase: 'downloaded' }))).toBe('requested')
    expect(controller.handleUpdate(update({ phase: 'downloaded', installNeedsAdminPassword: true }))).toBe('requested')
    expect(notifications[0].close).toHaveBeenCalledOnce()
    expect(vi.mocked(runtime.create).mock.calls[1][0].body).toBe(approved)
    expect(controller.handleUpdate(update({ phase: 'downloaded', installNeedsAdminPassword: true }))).toBe('duplicate')
    expect(controller.handleUpdate(update({ installNeedsAdminPassword: true }))).toBe('duplicate')
    expect(runtime.create).toHaveBeenCalledTimes(2)
  })
})

describe('install announcement', () => {
  it('shows the pre-install notice even when update notifications are turned off', () => {
    const { controller, notifications } = fixture({ readEnabled: () => false })
    expect(controller.announce({ title: '正在安装星芒AI新版本', body: '正在安装新版 0.2.12' })).toBe('requested')
    expect(notifications[0].show).toHaveBeenCalledOnce()
  })

  it('stays quiet where the system has no notifications, and after dispose', () => {
    const unsupported = fixture({}, { isSupported: () => false })
    expect(unsupported.controller.announce({ title: 't', body: 'b' })).toBe('unsupported')
    const disposed = fixture()
    disposed.controller.dispose()
    expect(disposed.controller.announce({ title: 't', body: 'b' })).toBe('ignored')
  })

  it('reports a notification that fails to show instead of throwing', () => {
    const { controller, options } = fixture({}, { create: () => { throw new Error('native failed') } })
    expect(controller.announce({ title: 't', body: 'b' })).toBe('failed')
    expect(options.onError).toHaveBeenCalled()
  })
})
