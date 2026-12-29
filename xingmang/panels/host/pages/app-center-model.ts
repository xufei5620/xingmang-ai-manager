import type {
  AppCenterAppDescriptor, AppCenterAppId, AppCenterAppResumeSnapshot, AppCenterSetMyAppsInput,
} from '../../../core/app-center-contract'
import type { UiResult } from '../../../core/common'
import type { OpenFeatures } from '../../app/features'
import { sidebarApps } from '../../app/navigation'
import { appPresentations, sidebarIdOf } from '../../pages/app-center/app-presentation'
import type { AppAttention } from '../../pages/app-center/types'
import type { HostActionResult } from '../../pages/shared/host-action'

/** 还没开放的应用不画卡片，跟左侧栏一样：不让客户点了才知道用不了。 */
export function openApps(apps: readonly AppCenterAppDescriptor[], openFeatures: OpenFeatures): readonly AppCenterAppDescriptor[] {
  return apps.filter(({ appId }) => {
    const id = sidebarIdOf(appId)
    return id !== undefined && openFeatures.has(id)
  })
}

export function failedApps(apps: readonly AppCenterAppDescriptor[], failedFeatures: OpenFeatures | undefined): readonly AppCenterAppDescriptor[] {
  return failedFeatures ? openApps(apps, failedFeatures) : []
}

/** 主程序说没起来的应用不可用，卡片会变成点不动的。改成点得开，去看那句说明。 */
export function keepFailedOpen(apps: readonly AppCenterAppDescriptor[], failedFeatures: OpenFeatures | undefined): readonly AppCenterAppDescriptor[] {
  const failed = new Set(failedApps(apps, failedFeatures))
  return apps.map((app) => failed.has(app) ? { ...app, availability: { status: 'available', reason: null } } : app)
}

/** 邮件的待处理项是邮箱或汇报故障。先说清故障，没有故障才显示最新汇报里的待回复封数。 */
export function attentionOf({ appId, pendingApprovals, recentAlerts, mailPendingReplyCount = 0 }: Pick<
  AppCenterAppResumeSnapshot, 'appId' | 'pendingApprovals' | 'recentAlerts' | 'mailPendingReplyCount'
>): AppAttention | undefined {
  if (pendingApprovals.length > 0) {
    if (appId === 'mail') return { kind: 'error', message: pendingApprovals[0].summary || '邮件汇报遇到问题，请查看详情' }
    return { kind: 'waiting', count: pendingApprovals.length }
  }
  const alert = recentAlerts.find(({ severity, acknowledged }) => severity === 'error' && !acknowledged)
  if (alert) return { kind: 'error', message: alert.customerMessage }
  if (appId === 'mail' && mailPendingReplyCount > 0) return { kind: 'waiting', count: mailPendingReplyCount }
  return undefined
}

/** 客户选的几个在左侧栏里叫什么。先后只认左侧栏自己的，不跟着接口变。 */
export function sidebarIdsOf(apps: readonly Pick<AppCenterAppDescriptor, 'appId' | 'inMyApps'>[]): readonly string[] {
  const chosen = new Set<string | undefined>(apps.filter(({ inMyApps }) => inMyApps).map(({ appId }) => sidebarIdOf(appId)))
  return sidebarApps.filter(({ id }) => chosen.has(id)).map(({ id }) => id)
}

export function appIdOfPage(pageId: string): AppCenterAppId | undefined {
  if (pageId === 'home') return undefined
  return appPresentations.find(({ appId }) => sidebarIdOf(appId) === pageId)?.appId
}

type AppsResult = UiResult<readonly AppCenterAppDescriptor[], string>

export interface MyAppsSaver {
  /** 读到的、事件里来的最新一份。 */
  accept(apps: readonly AppCenterAppDescriptor[]): void
  set(appId: AppCenterAppId, inMyApps: boolean): Promise<HostActionResult>
}

/** 接口一次收一整份，所以连着点两个要排队：后一个照前一个存好的那份改，不会把前一个盖掉。 */
export function createMyAppsSaver(save: (input: AppCenterSetMyAppsInput) => Promise<AppsResult>, list: () => Promise<AppsResult>): MyAppsSaver {
  // null 是名单还没读到：这时存，会把客户原来放进来的全清掉。
  let latest: readonly AppCenterAppDescriptor[] | null = null
  let queue: Promise<unknown> = Promise.resolve()

  async function saveOne(appId: AppCenterAppId, inMyApps: boolean): Promise<HostActionResult> {
    if (!latest) {
      const read = await list()
      // 读的这一会儿页面可能已经收到更新的一份，不拿这份盖它。
      if (read.ok) latest ??= read.data
    }
    if (!latest) return { ok: false }
    const appIds = latest.flatMap((app) => (app.appId === appId ? inMyApps : app.inMyApps) ? [app.appId] : [])
    const result = await save({ appIds })
    // 页面自己写着是哪个应用、加还是移，比公用的那句清楚。
    if (!result.ok) return result.error.code === 'UNAVAILABLE' ? { ok: false } : { ok: false, message: result.error.customerMessage }
    latest = result.data
    return { ok: true }
  }

  return {
    accept(apps) { latest = apps },
    set(appId, inMyApps) {
      const saved = queue.then(() => saveOne(appId, inMyApps))
      queue = saved.catch(() => undefined)
      return saved
    },
  }
}
