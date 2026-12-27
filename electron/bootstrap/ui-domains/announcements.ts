import { createHash } from 'node:crypto'
import path from 'node:path'
import { createAnnouncementCenter, type AnnouncementCenter } from '../../announcement-center'
import { createAnnouncementRecordStore, type AnnouncementRecordStore } from '../../announcement-record-store'
import type { AnnouncementReminder } from '../../announcement-reminders'
import { localDayKey } from '../../announcement-promos'
import { buildAnnouncementMessages, unwrapMessages } from '../../message-center/source-messages'
import type { HostNotificationRequest } from '../../platform/host-notification-bridge'
import type { UiResult } from '../../ui-bridge/core/common'
import type {
  AnnouncementErrorCode,
  AnnouncementsDomainEvent,
  AnnouncementsDomainService,
} from '../../ui-bridge/core/announcements-contract'
import type { UiAccountTicket, UiDomainEnvironment, UiDomainRuntime } from './types'

/** 公告不急，十分钟读一次。 */
const pollIntervalMs = 10 * 60 * 1000

/** 通知编号只收短的英文数字，公告编号由站点定，所以换成摘要；公告内容不进编号。 */
export function buildAnnouncementNotification({ kind, ids }: AnnouncementReminder, now: number): HostNotificationRequest {
  const key = `notice-${createHash('sha256').update([...ids].sort().join('\n')).digest('hex').slice(0, 24)}`
  if (kind === 'promo') return { activity: 'announcement', eventKey: `promo:${key}` }
  if (kind === 'promo-daily') return { activity: 'announcement', eventKey: `promo-daily:${key}:${localDayKey(now)}` }
  return { activity: 'announcement', eventKey: key }
}

function failed(code: AnnouncementErrorCode, customerMessage: string, retryable: boolean) {
  return { ok: false as const, error: { code, customerMessage, retryable } }
}

export function createAnnouncementsRuntime(
  environment: UiDomainEnvironment,
  store: AnnouncementRecordStore = createAnnouncementRecordStore(path.join(environment.userDataDirectory, 'announcement-records')),
): UiDomainRuntime<AnnouncementsDomainService> | null {
  const { announcementImages, announcementReads, startupQuiet } = environment.hostOptions
  // 没有账号服务就没有公告可读，跟没接通一样。
  if (!environment.hostOptions.accountService) return null
  const accountService = environment.hostOptions.accountService
  const listeners = new Set<(event: AnnouncementsDomainEvent) => void>()
  let active: { readonly account: UiAccountTicket; readonly center: AnnouncementCenter } | null = null
  let started = false
  let disposed = false
  let timer: NodeJS.Timeout | null = null

  function logFailure(step: string, error: unknown): void {
    environment.runtimeLog.exception('main', 'announcements.failed', error, { step })
  }

  function createCenter(account: UiAccountTicket): AnnouncementCenter {
    const { siteId, userId } = account.lease
    return createAnnouncementCenter({
      owner: { siteId, userId },
      store,
      readNotice: async (mode) => await accountService.getNotice?.(mode) ?? null,
      // 经典界面那份已读记录只认星芒账号；历史账号的已读由站点记着。
      ...(siteId === 'xm' && announcementReads
        ? { syncClassicReads: (ids: readonly string[]) => announcementReads.sync(`xm-account:${userId}`, [...ids]) }
        : {}),
      markServerRead: async (noticeId, entryId) => { await accountService.markNoticeRead?.(noticeId, entryId) },
      ...(announcementImages
        ? { readImage: (url: string) => announcementImages.read(siteId === 'xm' ? 'solov' : 'solov-api', url) }
        : {}),
      notify: (reminder) => environment.notify(buildAnnouncementNotification(reminder, Date.now())) === 'requested',
      isForeground: () => {
        const window = environment.mainWindow()
        return Boolean(window && !window.isDestroyed() && window.isVisible() && window.isFocused())
      },
      isCurrent: account.isCurrent,
      onChanged(snapshot) {
        if (!account.isCurrent()) return
        const { sessionRevision } = account.lease
        for (const listener of listeners) listener({ type: 'changed', sessionRevision, snapshot })
      },
      onError: logFailure,
    })
  }

  /** 当前账号那一份；没登录、正在换账号给 null。同一个人续期时接着用，不重新读。 */
  function currentCenter(): AnnouncementCenter | null {
    if (active?.account.isCurrent()) return active.center
    const account = environment.captureAccount()
    active = account ? { account, center: createCenter(account) } : null
    return active?.center ?? null
  }

  async function poll(): Promise<void> {
    if (!started || disposed) return
    const center = currentCenter()
    if (!center) return
    // 读不到就等下一轮，不打扰客户；一直读不到，日志里已经有账号服务自己记的那句。
    // 每轮都真的读：用留着的那份，公告改了、撤了都看不到。
    await center.refresh().catch(() => undefined)
  }

  function schedule(): void {
    timer = setInterval(() => { void poll() }, pollIntervalMs)
    timer.unref?.()
  }

  void Promise.all([environment.accountSessionReady, startupQuiet?.whenOver()]).then(() => {
    if (disposed) return
    started = true
    schedule()
    return poll()
  }).catch((error: unknown) => logFailure('start', error))

  async function withCenter<T>(
    run: (center: AnnouncementCenter) => Promise<UiResult<T, AnnouncementErrorCode>>,
  ): Promise<UiResult<T, AnnouncementErrorCode>> {
    const center = currentCenter()
    return center ? run(center) : failed('READ_FAILED', '暂时读不到公告，请稍后再试。', true)
  }

  const service: AnnouncementsDomainService = {
    getSnapshot: () => withCenter(async (center) => {
      // 界面比开机那次先到：这里就开始读，读到了走事件。
      if (!center.snapshot().loaded) void center.refresh().catch(() => undefined)
      return { ok: true as const, data: center.snapshot() }
    }),
    refresh: () => withCenter(async (center) => {
      try {
        await center.refresh()
      } catch {
        return failed('READ_FAILED', '公告没有读到，请检查网络后重新读取。', true)
      }
      return { ok: true as const, data: center.snapshot() }
    }),
    open: ({ id }) => withCenter(async (center) => {
      const detail = await center.open(id)
      return detail ? { ok: true as const, data: detail } : failed('NOT_FOUND', '这条公告已经撤下了。', false)
    }),
    markAllRead: () => withCenter(async (center) => {
      try {
        await center.markAllRead()
      } catch (error) {
        logFailure('mark-all-read', error)
        return failed('WRITE_FAILED', '没有保存成功，请稍后再试。', true)
      }
      return { ok: true as const, data: center.snapshot() }
    }),
    setPromoReminder: ({ id, choice }) => withCenter(async (center) => {
      try {
        if (!await center.setPromoReminder(id, choice)) return failed('NOT_FOUND', '这个活动已经结束了。', false)
      } catch (error) {
        logFailure('promo-reminder', error)
        return failed('WRITE_FAILED', '没有保存成功，请稍后再试。', true)
      }
      return { ok: true as const, data: center.snapshot() }
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }

  return {
    service,
    messages: {
      // 开机那次还没读到时先是空的，读到了会报。
      read: async () => buildAnnouncementMessages(unwrapMessages(await service.getSnapshot())),
      subscribe: (listener) => service.subscribe(({ snapshot }) => listener(buildAnnouncementMessages(snapshot))),
      markRead: async (ids) => { await currentCenter()?.markRead(ids) },
    },
    transitionSettled: () => { void poll() },
    online: () => { void poll() },
    resumed: () => { void poll() },
    dispose() {
      disposed = true
      if (timer) clearInterval(timer)
      active = null
      listeners.clear()
    },
  }
}
