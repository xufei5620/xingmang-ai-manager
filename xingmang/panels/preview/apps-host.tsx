import { createRoot } from 'react-dom/client'
// 跟正式入口一样放在最前面：各页面的样式要盖得住它。
import '../styles/index.css'
import { APP_CENTER_DISPLAY_NAMES, type AppCenterAppDescriptor } from '../../core/app-center-contract'
import type { MessageCenterEvent, MessageCenterItem, MessageCenterSnapshot } from '../../core/messages-contract'
import type { AddedWork, RecentWork, WorksDomainEvent } from '../../core/works-contract'
import { createFakeBridge, createFakeSession } from '../host/fake-bridge'
import { HostApp } from '../host/HostApp'
import type { XingmangUiBridgeApi } from '../host/bridge'

// 用真的 HostApp、应用中心和作品页，主程序那一边是假的：叫过哪些事都记在 `calls` 里。
declare global {
  interface Window {
    appsHost: {
      calls: Array<readonly [name: string, input?: unknown]>
      /** 下一次“导入网页”的结果：null 是客户没选。 */
      chosen: string | null
      setWaiting(bots: number): void
      failView(message: string): void
      switchAccount(): void
    }
  }
}

function ok<TData>(data: TData) {
  return { ok: true as const, data }
}

const calls: Window['appsHost']['calls'] = []
let added: readonly AddedWork[] = [{ id: 'image-1', title: '新品海报', kind: 'image', inSidebar: false }]
let recent: readonly RecentWork[] = [{ id: 'video-1', title: '开店短片', kind: 'video' }]
let opened: string | null = null
let waiting = 0
const workListeners = new Set<(event: WorksDomainEvent) => void>()
const messageListeners = new Set<(event: MessageCenterEvent) => void>()

function emit(event: { type: 'changed' } | { type: 'view'; workId: string; state: 'open' } | { type: 'view'; workId: string; state: 'failed'; message: string }) {
  for (const listener of workListeners) listener({ ...event, sessionRevision: 1 })
}

function setAdded(next: readonly AddedWork[]) {
  added = next
  emit({ type: 'changed' })
}

const works = {
  getWorks: async () => ok({ added, recent: recent.filter(({ id }) => !added.some((work) => work.id === id)), recentUnavailable: false }),
  async addWork({ workId }: { workId: string }) {
    const work = recent.find(({ id }) => id === workId)
    if (!work) return { ok: false, error: { code: 'NOT_FOUND', customerMessage: '这个作品已经不在了，请重新读取', retryable: false } }
    setAdded([...added, { ...work, inSidebar: false }])
    return ok({ workId })
  },
  async importPage(input: { from: string }) {
    calls.push(['import', input.from])
    const title = window.appsHost.chosen
    if (title === null) return ok({ workId: null })
    const workId = `page-${added.length}`
    setAdded([...added, { id: workId, title, kind: 'web', inSidebar: false }])
    return ok({ workId })
  },
  async removeWork({ workId }: { workId: string }) {
    calls.push(['remove', workId])
    setAdded(added.filter(({ id }) => id !== workId))
    return ok({ removed: true })
  },
  async setInSidebar({ workId, inSidebar }: { workId: string; inSidebar: boolean }) {
    setAdded(added.map((work) => work.id === workId ? { ...work, inSidebar } : work))
    return ok({ inSidebar })
  },
  async openWork({ workId, visible }: { workId: string; visible: boolean }) {
    calls.push(['open', { workId, visible }])
    opened = workId
    setTimeout(() => emit({ type: 'view', workId, state: 'open' }), 0)
    return ok({ opening: true })
  },
  async placeWork({ visible }: { visible: boolean }) {
    calls.push(['place', visible])
    return ok({ placed: true })
  },
  async closeWork() {
    calls.push(['close', opened])
    opened = null
    return ok({ closed: true })
  },
  subscribe(listener: (event: WorksDomainEvent) => void) {
    workListeners.add(listener)
    return () => { workListeners.delete(listener) }
  },
}

const apps: readonly AppCenterAppDescriptor[] = [{
  appId: 'companion', displayName: APP_CENTER_DISPLAY_NAMES.companion, availability: { status: 'available', reason: null }, inMyApps: true, backgroundExecutionSurvivesLeave: true,
  draftOwnedByRenderer: true, clearDraftOnAccountSwitch: true, isolatedViewSurface: false, usesAutomationSchedule: false,
}]

const appCenter = {
  listApps: async () => ok(apps),
  setMyApps: async () => ok(apps),
  getAppResumeSnapshot: async () => ok({ appId: 'companion', pendingApprovals: [], recentAlerts: [] }),
  notifyViewVisibility: async () => ok({}),
  subscribe: () => () => undefined,
}

function messagesNow(): MessageCenterSnapshot {
  const items = Array.from({ length: waiting }, (_, index): MessageCenterItem => ({
    id: `bots:${index}`, source: 'bots', category: 'waiting', title: '每日资讯', detail: '待确认', at: '2026-12-27T00:00:00.000Z', unread: true, target: { kind: 'page', page: 'bots' },
  }))
  return { categories: ['waiting'], items, unreadCount: items.length }
}

const messages = {
  getSnapshot: async () => ok(messagesNow()),
  subscribe(listener: (event: MessageCenterEvent) => void) {
    messageListeners.add(listener)
    return () => { messageListeners.delete(listener) }
  },
}

const companion = { getOverview: () => new Promise(() => undefined), subscribe: () => () => undefined }

const fake = createFakeBridge()
window.appsHost = {
  calls,
  chosen: '记账小工具',
  setWaiting(bots) {
    waiting = bots
    for (const listener of messageListeners) listener({ type: 'changed', sessionRevision: 1, snapshot: messagesNow() })
  },
  failView: (message) => { if (opened) emit({ type: 'view', workId: opened, state: 'failed', message }) },
  switchAccount() {
    added = []
    recent = []
    fake.emit.account({ type: 'session-changed', sessionRevision: 2, session: createFakeSession({ userId: 8, revision: 2 }) })
  },
}

const bridge = {
  ...fake.bridge,
  domains: { list: async () => ok(['appCenter', 'works', 'messages', 'announcements', 'bots']), forSession: () => ({ appCenter, works, messages, bots: companion, announcements: { subscribe: () => () => undefined, getPopup: () => new Promise(() => undefined), getSnapshot: () => new Promise(() => undefined) } }) },
} as unknown as XingmangUiBridgeApi

createRoot(document.getElementById('root')!).render(<HostApp bridge={bridge} />)
