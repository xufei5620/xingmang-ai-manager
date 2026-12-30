import { Notification, type NotificationConstructorOptions } from 'electron'
import { describeUpdateDiskShortfall } from './disk-space-copy'
import type { PlatformNotificationKind } from './platform/contract'
import { captureNotificationAccount, deliverNotificationClick } from './platform/renderer-delivery-bridge'
import { uiPageNames } from './ui-page-names'
import type { UpdateSnapshot } from './updater'

export interface DesktopNotificationCapability {
  supported: boolean
  /** API availability only; the OS can independently mute notifications. */
  reason?: 'unsupported' | 'unavailable'
}

export interface DesktopNotificationHandle {
  on(event: 'click' | 'close' | 'failed', listener: (...args: unknown[]) => void): unknown
  removeAllListeners(): unknown
  show(): void
  close(): void
}

export interface DesktopNotificationRuntime {
  isSupported(): boolean
  create(options: NotificationConstructorOptions): DesktopNotificationHandle
}

const nativeRuntime: DesktopNotificationRuntime = {
  isSupported: () => Notification.isSupported(),
  create: (options) => new Notification(options),
}

export function getDesktopNotificationCapability(
  runtime: Pick<DesktopNotificationRuntime, 'isSupported'> = nativeRuntime,
): DesktopNotificationCapability {
  try { return runtime.isSupported() ? { supported: true } : { supported: false, reason: 'unsupported' } }
  catch { return { supported: false, reason: 'unavailable' } }
}

export interface DesktopNotificationControllerOptions {
  readEnabled(): boolean
  readUpdatesEnabled?(): boolean
  focusMainWindow(): unknown | Promise<unknown>
  onOpenUpdates?(): unknown | Promise<unknown>
  onError(error: unknown): void
  /** 功能自己发的通知到了上限、开始被挡住时叫一次。 */
  onCustomerLimited?(): void
  iconPath?: string
  /** 「自动更新」这时是否真的在起作用。不传＝关着，通知照旧说「可在「设置 › 版本更新」重启并安装」。 */
  readAutoUpdate?(): boolean
}

export type DesktopNotificationResult = 'ignored' | 'unsupported' | 'duplicate' | 'limited' | 'requested' | 'failed'

/** 功能自己发的通知，十分钟里最多弹这么多条，多出来的回 limited，免得哪块出错时刷屏。 */
const customerNoticeLimit = 10
const customerNoticeWindowMs = 10 * 60 * 1000

/** 标题和正文由主进程的功能自己写（自动任务做完、邮件汇报这类），不许把界面传来的字原样放进来。 */
export interface CustomerNotification {
  /** 同一个编号这次打开软件只提醒一次。 */
  key: string
  /** 说的是同一件事（同一个对话、同一个群聊）的写一样的：后来的替掉还摆着的那条，次数上限里只算一次。不写就各算各的。 */
  topic?: string
  title: string
  body: string
  /** 归设置里哪一类通知管，客户关了那一类就不弹。不写的只看总开关。这里不核对，由各领域的 `notifyCustomer` 核对。 */
  kind?: PlatformNotificationKind
  /** 点开时先叫回主窗口，再做这一步。 */
  onClick?(): unknown | Promise<unknown>
}

export interface DesktopNotificationController {
  getCapability(): DesktopNotificationCapability
  handleUpdate(snapshot: UpdateSnapshot): DesktopNotificationResult
  /** Reapplies the saved preference against the last observed update state. */
  refresh(): DesktopNotificationResult
  /**
   * 马上要自动装新版本时的那句预告（auto-update-install.ts 的 buildAutoInstallNotice）。
   * 不看通知开关：装的时候软件会自己关掉、Windows 还会弹授权窗口，这句话是在解释软件
   * 自己接下来要做的事，不说一声用户会以为闪退、被病毒弹窗。系统不支持通知时照样静默。
   */
  announce(notice: { title: string; body: string }): DesktopNotificationResult
  /** 功能自己写字的通知，守客户的通知开关；系统的勿扰由系统自己拦。 */
  notifyCustomer(notice: CustomerNotification): DesktopNotificationResult
  dispose(): void
}

/**
 * 账号不在管理员组的 Windows 电脑上，下好的新版本不自动装（auto-update-install.ts），下好时说这一句。
 * 渲染层 registry/business.ts 的 standardAccountUpdateNotice 是同一句，两边字面量要一致。
 */
export const standardAccountUpdateNotice = '当前系统账号不是管理员，安装更新时需要输入管理员密码。请由管理员账号点击「重启并安装」，或联系客服。'
/**
 * Mac 上装的时候不弹窗口、下好的版本会趁电脑闲着自己装（update-install-prompt.ts）：「下好了」那条通知
 * 多说这一句。渲染层 registry/business.ts 的 idleInstallBubbleTail 是同一句，两边字面量要一致。
 */
export const idleInstallNoticeTail = '电脑空闲时星芒也会自动安装。'

export function updateDesktopNotification(
  snapshot: UpdateSnapshot,
  autoUpdate = false,
  platform: NodeJS.Platform = process.platform,
): { key: string; version: string; stage: 'available' | 'downloaded' | 'disk'; title: string; body: string } | null {
  if ((snapshot.phase !== 'available' && snapshot.phase !== 'downloaded') || snapshot.error) return null
  const version = snapshot.availableVersion?.trim()
  if (!version || version === snapshot.currentVersion || !/^[a-z0-9][a-z0-9.+_-]{0,79}$/i.test(version)) return null
  // 每个版本只说一次：之后每 3 小时量一次盘，还是不够也不再弹，免得成了骚扰。
  if (snapshot.phase === 'available' && snapshot.diskShortfall) {
    return {
      key: `${version}:disk`,
      version,
      stage: 'disk',
      title: '星芒AI更新暂不下载',
      body: describeUpdateDiskShortfall(snapshot.diskShortfall, autoUpdate),
    }
  }
  const title = snapshot.phase === 'downloaded' ? '星芒AI更新已下载' : '星芒AI有可用更新'
  // 交给系统安装器的版本（Linux）不会自己装，每次都要他点一下，再在系统窗口里输开机密码。
  if (snapshot.installMethod === 'system-installer') {
    return {
      key: `${version}:${snapshot.phase}`,
      version,
      stage: snapshot.phase,
      title,
      body: snapshot.phase === 'downloaded'
        ? `新版 ${version} 已下载，请前往「设置 › 版本更新」点击「${uiPageNames().openInstaller}」。`
        : autoUpdate
          ? `新版 ${version} 正在后台下载，下载完成后请前往「设置 › 版本更新」点击「${uiPageNames().openInstaller}」。`
          : `版本 ${version} 已可下载。`,
    }
  }
  // 账号是不是管理员是另问的，问出来之前那条「下好了」可能已经弹了：换一个键，好让说对了的
  // 这条照样弹出来、替掉那条。
  if (snapshot.phase === 'downloaded' && snapshot.installNeedsAdminPassword) {
    return {
      key: `${version}:downloaded:admin-password`,
      version,
      stage: 'downloaded',
      title,
      body: standardAccountUpdateNotice.replace('重启并安装', uiPageNames().restartToUpdate),
    }
  }
  // Mac 上关闭窗口后星芒还在运行，要退出应用才会触发退出时安装。
  const quitAction = platform === 'darwin' ? '退出星芒' : '关闭软件'
  return {
    key: `${version}:${snapshot.phase}`,
    version,
    stage: snapshot.phase,
    title,
    // 自动更新开着时后台已经在下、关掉软件就会装，再说「已可下载」「可在「设置 › 版本更新」
    // 重启并安装」就是在让用户去点一个用不着点的按钮。
    body: autoUpdate
      ? snapshot.phase === 'downloaded'
        ? `新版 ${version} 已下载，可立即安装，也可在${quitAction}或下次启动时安装。${snapshot.idleInstall ? idleInstallNoticeTail : ''}`
        : snapshot.installNeedsAdminPassword
          ? `新版 ${version} 正在后台下载；本机安装更新需要输入管理员密码，下载完成后不会自动安装。`
          : `新版 ${version} 正在后台下载，下载完成后将在${quitAction}时自动安装。`
      : snapshot.phase === 'downloaded' ? `版本 ${version} 已下载，可在「设置 › 版本更新」${uiPageNames().restartToUpdate}。` : `版本 ${version} 已可下载。`,
  }
}

export function createDesktopNotificationController(
  options: DesktopNotificationControllerOptions,
  runtime: DesktopNotificationRuntime = nativeRuntime,
): DesktopNotificationController {
  let disposed = false
  let latest: UpdateSnapshot | null = null
  const seen = new Set<string>()
  const active = new Map<string, { notification: DesktopNotificationHandle; addedKeys: string[] }>()

  const report = (error: unknown) => {
    try { options.onError(error) } catch { /* Native event handlers must never create unhandled rejections. */ }
  }
  const close = (key: string) => {
    const record = active.get(key)
    if (!record) return
    active.delete(key)
    record.notification.removeAllListeners()
    try { record.notification.close() } catch (error) { report(error) }
  }
  // 功能自己发的单独记：发得再多，也不能把更新那几条挤掉、或者让它们再弹一次。
  const customerSeen = new Set<string>()
  const customerTimes: { readonly at: number; readonly topic: string }[] = []
  let customerLimited = false
  /** 按说的是哪件事记，不按编号。 */
  const customerActive = new Map<string, { notification: DesktopNotificationHandle; forget?: () => void }>()
  const closeCustomer = (topic: string) => {
    const active = customerActive.get(topic)
    if (!active) return
    const { notification, forget } = active
    forget?.()
    customerActive.delete(topic)
    notification.removeAllListeners()
    try { notification.close() } catch (error) { report(error) }
  }
  const closeAll = () => {
    for (const key of active.keys()) close(key)
    for (const topic of customerActive.keys()) closeCustomer(topic)
  }
  const readAutoUpdate = (): boolean => {
    try { return options.readAutoUpdate?.() === true } catch { return false }
  }
  const readUpdatesEnabled = (): boolean => {
    try { return options.readUpdatesEnabled?.() !== false } catch (error) {
      report(error)
      return true
    }
  }
  const remember = (key: string): boolean => {
    if (seen.has(key)) return false
    seen.add(key)
    while (seen.size > 64) seen.delete(seen.values().next().value!)
    return true
  }
  const handleUpdate = (snapshot: UpdateSnapshot): DesktopNotificationResult => {
    if (disposed) return 'ignored'
    latest = { ...snapshot, error: snapshot.error ? { ...snapshot.error } : null, progress: snapshot.progress ? { ...snapshot.progress } : null }
    try {
      if (!options.readEnabled()) { closeAll(); return 'ignored' }
      const update = updateDesktopNotification(snapshot, readAutoUpdate())
      if (!update) return 'ignored'
      if (!readUpdatesEnabled()) {
        for (const key of active.keys()) close(key)
        return 'ignored'
      }
      if (!getDesktopNotificationCapability(runtime).supported) return 'unsupported'
      if (seen.has(update.key)) return 'duplicate'
      // 前一条「正在后台下载」在量完盘之前就弹了，这时它已经不对，收掉。
      if (update.stage === 'downloaded' || update.stage === 'disk') close(`${update.version}:available`)
      // 说「关掉软件就自动装上」的那条，在问出账号不是管理员之后也不对了。
      if (update.key !== `${update.version}:downloaded` && update.stage === 'downloaded') close(`${update.version}:downloaded`)
      while (active.size >= 4) close(active.keys().next().value!)
      const notification = runtime.create({ title: update.title, body: update.body, silent: true, urgency: 'normal', ...(options.iconPath ? { icon: options.iconPath } : {}) })
      // 空间不够那条之后，每 3 小时重新检查都会先回到「有新版本」再量盘，别让那句
      //「正在后台下载」跟着再弹一次。
      const addedKeys = [update.key, ...(update.stage !== 'available' ? [`${update.version}:available`] : [])].filter(remember)
      active.set(update.key, { notification, addedKeys })
      notification.on('click', () => {
        if (disposed) return
        void Promise.resolve().then(async () => { if (disposed) return; await options.focusMainWindow(); if (!disposed) await options.onOpenUpdates?.() }).catch(report)
      })
      notification.on('close', () => {
        if (active.get(update.key)?.notification !== notification) return
        active.delete(update.key)
        notification.removeAllListeners()
      })
      const failed = (error: unknown) => {
        if (active.get(update.key)?.notification !== notification) return
        active.delete(update.key)
        notification.removeAllListeners()
        for (const key of addedKeys) seen.delete(key)
        report(error)
      }
      notification.on('failed', (_event, message) => failed(new Error(typeof message === 'string' ? message.slice(0, 500) : '系统通知显示失败')))
      try { notification.show() } catch (error) { failed(error); return 'failed' }
      return active.has(update.key) || seen.has(update.key) ? 'requested' : 'failed'
    } catch (error) { report(error); return 'failed' }
  }
  return {
    getCapability: () => getDesktopNotificationCapability(runtime),
    handleUpdate,
    refresh: () => {
      if (disposed) return 'ignored'
      if (latest) return handleUpdate(latest)
      try { if (!options.readEnabled()) closeAll() } catch (error) { report(error); return 'failed' }
      return 'ignored'
    },
    announce(notice) {
      if (disposed) return 'ignored'
      try {
        if (!getDesktopNotificationCapability(runtime).supported) return 'unsupported'
        const notification = runtime.create({ title: notice.title.slice(0, 80), body: notice.body.slice(0, 240), silent: true, urgency: 'normal', ...(options.iconPath ? { icon: options.iconPath } : {}) })
        notification.on('failed', (_event, message) => {
          notification.removeAllListeners()
          report(new Error(typeof message === 'string' ? message.slice(0, 500) : '系统通知显示失败'))
        })
        notification.show()
        return 'requested'
      } catch (error) { report(error); return 'failed' }
    },
    notifyCustomer(notice) {
      if (disposed) return 'ignored'
      try {
        if (!options.readEnabled()) return 'ignored'
        if (!getDesktopNotificationCapability(runtime).supported) return 'unsupported'
        const global = notice.kind === 'install' || notice.kind === 'cliUpdate'
        const account = global ? undefined : captureNotificationAccount()
        if (account === null) return 'ignored'
        const scope = account ? `${account.generation}:` : 'global:'
        const key = scope + notice.key
        const topic = scope + (notice.topic ?? notice.key)
        if (customerSeen.has(key)) return 'duplicate'
        // 用只增不减的计时：客户把电脑时间往回调，也不会一直说到上限了。
        const now = performance.now()
        while (customerTimes.length > 0 && now - customerTimes[0].at >= customerNoticeWindowMs) customerTimes.shift()
        // 一个对话要客户点十次头，不能把邮件提醒、自动任务的结果也挤掉。
        const counted = customerTimes.some((spent) => spent.topic === topic)
        if (!counted && customerTimes.length >= customerNoticeLimit) {
          if (!customerLimited) options.onCustomerLimited?.()
          customerLimited = true
          return 'limited'
        }
        customerLimited = false
        closeCustomer(topic)
        while (customerActive.size >= 4) closeCustomer(customerActive.keys().next().value!)
        const notification = runtime.create({ title: notice.title.slice(0, 80), body: notice.body.slice(0, 240), silent: true, urgency: 'normal', ...(options.iconPath ? { icon: options.iconPath } : {}) })
        const forget = account?.onLeave(() => closeCustomer(topic))
        customerActive.set(topic, { notification, forget })
        customerSeen.add(key)
        while (customerSeen.size > 256) customerSeen.delete(customerSeen.values().next().value!)
        const spent = { at: now, topic }
        if (!counted) customerTimes.push(spent)
        const release = (): boolean => {
          if (customerActive.get(topic)?.notification !== notification) return false
          forget?.()
          customerActive.delete(topic)
          notification.removeAllListeners()
          return true
        }
        const failed = (error: unknown) => {
          if (!release()) return
          customerSeen.delete(key)
          // 没弹出来的不占次数，不然连着失败几条，正常的那条也弹不出来。
          const index = customerTimes.indexOf(spent)
          if (index >= 0) customerTimes.splice(index, 1)
          report(error)
        }
        notification.on('click', () => {
          if (disposed) return
          const allowed = !account || account.isCurrent()
          void Promise.resolve().then(async () => {
            if (disposed) return
            await options.focusMainWindow()
            if (disposed) return
            if (!account) return notice.onClick?.()
            deliverNotificationClick(() => {
              if (disposed) return
              try { void Promise.resolve(notice.onClick?.()).catch(report) } catch (error) { report(error) }
            }, () => allowed && account.isCurrent())
          }).catch(report)
        })
        notification.on('close', () => { release() })
        notification.on('failed', (_event, message) => failed(new Error(typeof message === 'string' ? message.slice(0, 500) : '系统通知显示失败')))
        try { notification.show() } catch (error) { failed(error); return 'failed' }
        return customerSeen.has(key) ? 'requested' : 'failed'
      } catch (error) { report(error); return 'failed' }
    },
    dispose() {
      if (disposed) return
      disposed = true
      latest = null
      closeAll()
      seen.clear()
      customerSeen.clear()
    },
  }
}
