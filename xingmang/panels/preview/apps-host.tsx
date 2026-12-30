import { createRoot } from 'react-dom/client'
// 跟正式入口一样放在最前面：各页面的样式要盖得住它。
import '../styles/index.css'
import { APP_CENTER_DISPLAY_NAMES, type AppCenterAppDescriptor } from '../../core/app-center-contract'
import type { AnnouncementsDomainEvent, AnnouncementsSnapshot, AnnouncementSummary } from '../../core/announcements-contract'
import type { MessageCenterEvent, MessageCenterItem, MessageCenterSnapshot, MessageTarget } from '../../core/messages-contract'
import type { StorageDomainEvent, StorageSnapshot } from '../../core/storage-contract'
import type { AddedWork, RecentWork, WorkHistoryItem, WorkHistoryQuery, WorksDomainEvent, WorksDomainService, WorksOverview, WorkShortcut } from '../../core/works-contract'
import type { TeamworkListItem } from '../../core/teamwork-contract'
import { createFakeBridge, createFakeCatalog, createFakeProvider, createFakeSession } from '../host/fake-bridge'
import { HostApp } from '../host/HostApp'
import type { XingmangUiBridgeApi } from '../host/bridge'

// 用真的 HostApp、应用中心和作品页，主程序那一边是假的：叫过哪些事都记在 `calls` 里。
declare global {
  interface Window {
    appsHost: {
      activity: unknown[]
      calls: Array<readonly [name: string, input?: unknown]>
      history?: boolean
      historyScans: number
      reportRecovery(count: number, createdByDefault?: boolean, sessionRevision?: number): void
      holdHistory?(): void
      releaseHistory?(): void
      /** 不传编号只报部分记录读不到，null 模拟连作品列表也没读到。 */
      showMetadataIssue(recoveryId?: string | null): void
      holdMetadataRecovery(): void
      finishMetadataRecovery?(result: 'failed' | 'success' | 'silent'): void
      /** 下一次“导入网页”的结果：null 是客户没选。 */
      chosen: string | null
      setWaiting(bots: number): void
      /** 模拟新建前还在读取可用的 AI。 */
      waitForTeamwork?(conversationId: string): Promise<boolean>
      openedTeamwork?: string
      /** 来了一条新公告；`popup` 是主程序要它自己弹出来。 */
      announce(title: string, popup?: boolean, change?: Partial<AnnouncementSummary>): void
      /** 站点把公告全撤下了。 */
      withdraw(): void
      /** 公告的配图还在下，正文先不给；换回 false 就到了。 */
      pictureHangs(hangs: boolean): void
      /** 点叉以后还没记成看过。 */
      readMarkHangs: boolean
      /** 点了一条桌面通知。 */
      clickNotice(target: MessageTarget): void
      failView(message: string): void
      /** 光标在作品里时按了星芒的快捷键，由主程序认出来告诉界面。 */
      pressInWork(shortcut: WorkShortcut): void
      switchAccount(): void
      signOut(): void
      expire(): void
      /** 在账号菜单里点另一个账号，断网没切成：主程序那边图片已经收掉了，还是同一个人，登录代次变了。 */
      switchFails: boolean
      /** 打开的网页里引用了网上的东西。 */
      wantsInternet: boolean
      captureHangs: boolean
      switchHangs: boolean
      refused: string | null
    }
  }
}

function ok<TData>(data: TData) {
  return { ok: true as const, data }
}

const calls: Window['appsHost']['calls'] = []
let added: readonly AddedWork[] = [{ id: 'image-1', title: '新品海报', kind: 'image', inSidebar: false }]
let recent: readonly RecentWork[] = [{ id: 'video-1', title: '开店短片', kind: 'video' }]
let metadata: Pick<WorksOverview, 'metadataUnavailable' | 'metadataRecoveryId'> | null = {}
let recoveryWait: Promise<'failed' | 'success' | 'silent'> = Promise.resolve('success')
let opened: string | null = null
let revision = 1
let waiting = 0
let requested: MessageTarget | null = null
const workListeners = new Set<(event: WorksDomainEvent) => void>()
const storageListeners = new Set<(event: StorageDomainEvent) => void>()
const messageListeners = new Set<(event: MessageCenterEvent) => void>()

function storageState(recoveredWorks = 0, createdByDefault = false, sessionRevision = revision): StorageSnapshot {
  return {
    sessionRevision, recoveredWorks, createdByDefault, state: 'ready', displayLocation: 'D 盘 · 星芒AI素材',
    missingWorks: 0, earlierFolder: null, progress: null, lastMove: null, waitingWorks: 0, needsReviewWorks: 0,
  }
}

const storage = {
  getState: async () => ok(storageState()),
  subscribe(listener: (event: StorageDomainEvent) => void) {
    storageListeners.add(listener)
    return () => { storageListeners.delete(listener) }
  },
}

function emit(event: { type: 'changed' } | { type: 'view'; workId: string; state: 'open'; wantsInternet?: true } | { type: 'view'; workId: string; state: 'failed'; message: string } | { type: 'shortcut'; workId: string; shortcut: WorkShortcut }) {
  for (const listener of workListeners) listener({ ...event, sessionRevision: revision })
}

function setAdded(next: readonly AddedWork[]) {
  added = next
  emit({ type: 'changed' })
}

let historyWait = Promise.resolve()
const oldConversations: WorkHistoryItem[] = Array.from({ length: 31 }, (_, index) => ({
  kind: 'conversation', id: 'old-' + index, title: '旅行计划' + (31 - index), preview: '日出', state: 'ready',
}))

const works = {
  async listHistory(input: WorkHistoryQuery) {
    const { section = 'conversation', offset, query } = input
    if (!input.section) window.appsHost.historyScans += 1
    const present = window.appsHost.history && revision === 1
    const examples: Record<typeof section, WorkHistoryItem[]> = {
      conversation: oldConversations,
      media: ['image', 'video'].map((kind) => ({
        id: 'old-' + kind, kind: kind === 'image' ? 'image' : 'video', state: 'ready',
        title: kind === 'image' ? '春日海报' : '去看海', preview: '上次留下的作品',
      })),
      canvas: [{ kind: 'canvas', id: 'board', title: '旧草图', preview: '已归档 · 1 个节点', state: 'ready' }],
      studio: [
        { kind: 'studio', id: 'clip', title: '落日', preview: '1 个镜头', state: 'ready' },
        { kind: 'studio', id: 'bad', title: '旧剪辑', preview: '', state: 'damaged' },
      ],
    }
    const counts = { conversation: 31, media: 2, canvas: 1, studio: 2 }
    const found = present ? examples[section].filter(({ title }) => title.includes(query)) : []
    // 只挂住这一笔，模拟稍后发出的读取先回来。
    const wait = historyWait
    historyWait = Promise.resolve()
    await wait
    return ok({ section, offset, limit: 24, items: found.slice(offset, offset + 24), total: found.length,
      counts: present ? counts : { conversation: 0, media: 0, canvas: 0, studio: 0 } })
  },
  async readHistory({ id }: { id: string }) {
    await historyWait
    return ok({ text: id === 'board' ? '已归档 · 白云' : id === 'clip' ? '镜头 1，夕阳' : '我\n想去看海\n\nAI\n早上出发' })
  },
  async saveHistory({ id }: { id: string }) {
    calls.push(['saveHistory', id])
    return ok({ saved: true })
  },
  async getWorks(): ReturnType<WorksDomainService['getWorks']> {
    if (!metadata) return { ok: false, error: { code: 'FAILED', customerMessage: '作品列表暂时读不到', retryable: true } }
    return ok({ added, recent: recent.filter(({ id }) => !added.some((work) => work.id === id)), recentUnavailable: false, ...metadata })
  },
  async recoverMetadata(input: { readonly recoveryId: string }): ReturnType<WorksDomainService['recoverMetadata']> {
    calls.push(['recoverMetadata', input])
    const reading = metadata
    const wait = recoveryWait
    recoveryWait = Promise.resolve('success')
    const outcome = await wait
    if (outcome === 'failed' || reading !== metadata || metadata?.metadataRecoveryId !== input.recoveryId) {
      return { ok: false, error: { code: 'FAILED', customerMessage: '没能保留原来的记录，请重新读取后再试', retryable: true } }
    }
    metadata = {}
    recent = [{ id: 'image-2', title: '山间日出', kind: 'image' }, ...recent]
    // 也能模拟通知还没到，界面要自己重新读取。
    if (outcome !== 'silent') emit({ type: 'changed' })
    return ok({ recovered: true } as const)
  },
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
    // 选到打不开的文件，主程序说为什么，不留卡片。
    if (window.appsHost.refused) return { ok: false as const, error: { code: 'NOT_A_PAGE', customerMessage: window.appsHost.refused, retryable: false } }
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
    setTimeout(() => emit({ type: 'view', workId, state: 'open', ...(window.appsHost.wantsInternet ? { wantsInternet: true } : {}) }), 0)
    return ok({ opening: true })
  },
  async placeWork({ visible }: { visible: boolean }) {
    calls.push(['place', visible])
    return ok({ placed: opened !== null })
  },
  async captureWork() {
    calls.push(['capture', opened])
    if (window.appsHost.captureHangs) return new Promise(() => undefined)
    const slot = document.querySelector('.works-slot')!.getBoundingClientRect()
    return ok({ picture: opened === null ? null : drawPicture(slot.width, slot.height) })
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
  async takeRequested() {
    const target = requested
    requested = null
    return ok({ target })
  },
  subscribe(listener: (event: MessageCenterEvent) => void) {
    messageListeners.add(listener)
    return () => { messageListeners.delete(listener) }
  },
}

const oldTeamwork: TeamworkListItem = {
  teamworkId: 'team-old', conversationId: 'old', title: '整理旅行照片', status: 'completed', coordinatorProviderId: 'codex', folderName: '照片', updatedAt: '2026-12-26T00:00:00.000Z',
}
const teamwork = {
  list: async () => ok([oldTeamwork]),
  readStartDraft: async () => ok(null),
  saveStartDraft: async () => ok(null),
  async create(input: { conversationId: string; text: string }) {
    calls.push(['teamwork', input.text])
    if (window.appsHost.waitForTeamwork && !await window.appsHost.waitForTeamwork(input.conversationId)) {
      return { ok: false, error: { customerMessage: '未能创建分工，请重试' } }
    }
    return ok({ teamworkId: 'team-new', conversationId: input.conversationId })
  },
  getByConversation({ conversationId }: { conversationId: string }) {
    window.appsHost.openedTeamwork = conversationId
    return new Promise(() => undefined)
  },
  subscribe: () => () => undefined,
}
const announcementListeners = new Set<(event: AnnouncementsDomainEvent) => void>()
let announced: AnnouncementsSnapshot | null = null
let picture: Promise<void> = Promise.resolve()
let pictureArrived: () => void = () => undefined

function publishAnnouncements(next: AnnouncementsSnapshot) {
  announced = next
  for (const listener of announcementListeners) listener({ type: 'changed', sessionRevision: revision, snapshot: next })
}

const announcements = {
  getSnapshot: () => new Promise(() => undefined),
  async open({ id }: { id: string }) {
    calls.push(['announcement', id])
    const announcement = announced?.items.find((item) => item.id === id)
    // 跟主程序一样：打开就记成看过。
    if (announced && !window.appsHost.readMarkHangs) publishAnnouncements({ ...announced, items: announced.items.map((item) => item.id === id ? { ...item, unread: false } : item), popupId: null })
    await picture
    return ok({ announcement, sections: [{ title: null, text: announcement?.preview || '活动到 1 月 3 日截止。' }], image: null })
  },
  subscribe(listener: (event: AnnouncementsDomainEvent) => void) {
    announcementListeners.add(listener)
    return () => { announcementListeners.delete(listener) }
  },
}
const taskRollback = { subscribe: () => () => undefined }

const companion = { getOverview: () => new Promise(() => undefined), subscribe: () => () => undefined }

/** 只为让设置、帮助这两处能打开，里面的内容一直在读。 */
const alwaysReading = new Proxy({}, { get: (_target, name) => name === 'subscribe' ? () => () => undefined : () => new Promise(() => undefined) })

/** 正式版里是主程序截下来的，这里现画一张。 */
function drawPicture(width: number, height: number): string {
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(width), height: Math.round(height) })
  const pen = canvas.getContext('2d')!
  pen.fillStyle = '#fff7e8'
  pen.fillRect(0, 0, canvas.width, canvas.height)
  pen.fillStyle = '#22375a'
  pen.font = '28px sans-serif'
  for (let row = 0; row < 12; row += 1) pen.fillText(`今天买菜 ${row * 3 + 12} 元`, 40, 60 + row * 54)
  return canvas.toDataURL('image/jpeg', 0.88)
}

function sessionOf(userId: number) {
  const session = createFakeSession({ userId, revision })
  return { ...session, capabilities: { ...session.capabilities, supportsSavedAccountSwitch: true } }
}

const fake = createFakeBridge({
  window: {
    reportReady: async (activity) => {
      window.appsHost.activity.push(activity)
      return ok({ recorded: true as const })
    },
  },
  chat: {
    async createConversation() {
      calls.push(['createConversation'])
      return { ok: false, error: { code: 'PROVIDER_UNAVAILABLE', customerMessage: '预览不能发送', retryable: false } }
    },
    async sendMessage() {
      calls.push(['sendMessage'])
      return { ok: false, error: { code: 'PROVIDER_UNAVAILABLE', customerMessage: '预览不能发送', retryable: false } }
    },
    listProviders: async () => ok(createFakeCatalog([
      createFakeProvider('codex', { permissionSupport: { supported: true, modes: ['ask', 'full-access'], defaultMode: 'ask' } }),
      createFakeProvider('dsh', { displayName: 'DeepSeek', permissionSupport: { supported: true, modes: ['ask', 'accept-edits', 'full-access'], defaultMode: 'ask' } }),
      createFakeProvider('claude', { permissionSupport: { supported: true, modes: ['ask', 'accept-edits', 'auto', 'full-access'], defaultMode: 'ask' } }),
    ])),
    listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200_000, drafts: [] }),
    saveDraft: async () => ok({ kept: true }),
  },
  account: {
    getSession: async () => ok(sessionOf(7)),
    listSavedAccounts: async () => ok([
      { savedAccountId: 's7', userId: 7, updatedAt: '2026-12-27T00:00:00.000Z', username: 'member-7', displayName: '客户甲', isCurrent: true, sessionExpired: false },
      { savedAccountId: 's8', userId: 8, updatedAt: '2026-12-27T00:00:00.000Z', username: 'member-8', displayName: '客户乙', isCurrent: false, sessionExpired: false },
    ]),
    async switchSavedAccount() {
      if (window.appsHost.switchHangs) return new Promise(() => undefined)
      opened = null
      revision += 1
      const session = sessionOf(window.appsHost.switchFails ? 7 : 8)
      fake.emit.account({ type: 'session-changed', sessionRevision: revision, session })
      return window.appsHost.switchFails ? { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: '网络连接失败，请检查网络', retryable: true } } : ok(session)
    },
  },
})

/** 跟正式的一样：每次登录换一份接口，只收得到这一次登录的事。 */
function worksForSession(session: number | null) {
  return {
    ...works,
    subscribe: (listener: (event: WorksDomainEvent) => void) => works.subscribe((event) => { if (event.sessionRevision === session) listener(event) }),
  }
}
window.appsHost = {
  activity: [],
  calls,
  historyScans: 0,
  reportRecovery(count, createdByDefault, sessionRevision = revision) {
    if (count > 0 && sessionRevision === revision) window.appsHost.history = true
    const snapshot = storageState(count, createdByDefault, sessionRevision)
    for (const listener of storageListeners) listener({ type: 'storage-changed', sessionRevision, snapshot })
  },
  holdHistory() {
    historyWait = new Promise((resolve) => { window.appsHost.releaseHistory = resolve })
  },
  showMetadataIssue(recoveryId) {
    metadata = recoveryId === null ? null : { metadataUnavailable: true, metadataRecoveryId: recoveryId }
    emit({ type: 'changed' })
  },
  holdMetadataRecovery() {
    recoveryWait = new Promise((resolve) => { window.appsHost.finishMetadataRecovery = resolve })
  },
  chosen: '记账小工具',
  switchFails: true,
  wantsInternet: false,
  captureHangs: false,
  switchHangs: false,
  refused: null,
  setWaiting(bots) {
    waiting = bots
    for (const listener of messageListeners) listener({ type: 'changed', sessionRevision: 1, snapshot: messagesNow() })
  },
  announce(title, popup = false, change) {
    const next: AnnouncementSummary = { id: title, kind: 'announcement', title, preview: '', publishedAt: new Date().toISOString(), endsAt: null, unread: true, muted: false, ...change }
    const items = [next, ...(announced?.items ?? []).filter((item) => item.id !== next.id)]
    publishAnnouncements({ loaded: true, items, unreadCount: items.filter(({ unread }) => unread).length, popupId: popup ? next.id : null })
  },
  withdraw: () => publishAnnouncements({ loaded: true, items: [], unreadCount: 0, popupId: null }),
  pictureHangs(hangs) {
    pictureArrived()
    if (hangs) picture = new Promise((resolve) => { pictureArrived = resolve })
  },
  readMarkHangs: false,
  clickNotice(target) {
    requested = target
    for (const listener of messageListeners) listener({ type: 'open-requested', sessionRevision: 1 })
  },
  pressInWork: (shortcut) => { if (opened) emit({ type: 'shortcut', workId: opened, shortcut }) },
  failView: (message) => { if (opened) emit({ type: 'view', workId: opened, state: 'failed', message }) },
  switchAccount() {
    added = []
    recent = []
    metadata = {}
    revision += 1
    fake.emit.account({ type: 'session-changed', sessionRevision: revision, session: sessionOf(8) })
  },
  expire() {
    revision += 1
    fake.emit.account({ type: 'session-expired', sessionRevision: revision, notice: { identifierHint: 'member-7' } } as never)
  },
  signOut() {
    revision += 1
    fake.emit.account({ type: 'session-changed', sessionRevision: revision, session: createFakeSession({ userId: null, revision }) })
  },
}

const ready = ['appCenter', 'works', 'messages', 'announcements', 'bots', 'teamwork', 'taskRollback', 'settings', 'diagnostics', 'storage', 'deviceData']
if (new URLSearchParams(location.search).has('promo')) ready.push('payments')
const bridge = {
  ...fake.bridge,
  domains: { list: async () => ok({ ready, failed: [] }), forSession: (session: number | null) => ({ appCenter, works: worksForSession(session), messages, bots: companion, teamwork, taskRollback, settings: alwaysReading, diagnostics: alwaysReading, payments: alwaysReading, announcements, storage, deviceData: alwaysReading }) },
} as unknown as XingmangUiBridgeApi

createRoot(document.getElementById('root')!).render(<HostApp bridge={bridge} />)
