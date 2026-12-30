import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { app, dialog, session, type BrowserWindow, type OpenDialogOptions } from 'electron'
import type { AiMediaLibraryEntry, AiMediaLibraryPage } from '../../ai-media-asset-service'
import { assetThumbnailUrl } from '../../asset-thumbnail'
import type { ByteRange } from '../../byte-range'
import type { UiResult } from '../../ui-bridge/core/common'
import type { RecentWork, WorksDomainEvent, WorksDomainService, WorksErrorCode } from '../../ui-bridge/core/works-contract'
import { recoveredFailureState } from '../../vault-recovered'
import { cleanWorkTitle, collectWorkFile, collectWorkFolder, readPageTitle, usesOnlineContent, WorkPackageRejected } from '../../work-package'
import { buildWorkStorageKey, clearWorkStorage, deleteWorkStorage } from '../../work-storage'
import { openWorkView, type WorkContent, type WorkView, type WorkViewOptions } from '../../work-view'
import type { UiAccountTicket, UiDomainEnvironment, UiDomainRuntime } from './types'
import { createWorksHistory, type HistorySources } from './works-history'
import { createWorksStore, listWorksAccounts, type SavedWork, type WorksAccount, type WorksStore } from './works-store'

interface LibraryOptions {
  readonly includeMetadataRecovery: true
}

export interface WorksDependencies extends HistorySources {
  listLibrary(userId: number, limit: number, options?: LibraryOptions): Promise<Pick<AiMediaLibraryPage, 'items' | 'metadataUnavailable' | 'metadataRecoveryId'>>
  recoverMetadata(userId: number, recoveryId: string, isCurrent: () => boolean): Promise<boolean>
  readMedia(userId: number, kind: 'image' | 'video', assetId: string, select: (totalBytes: number) => ByteRange | null): Promise<{ readonly bytes: Buffer; readonly totalBytes: number; readonly mimeType: string }>
  store(account: WorksAccount): WorksStore
  accounts(): Promise<readonly WorksAccount[]>
  /** 刚删掉的：先清空，再删文件夹。这次运行里开过的，文件夹要等下次启动才删得掉。 */
  clearStorage(storageKey: string): Promise<void>
  /** 启动时还没有人用它，直接删文件夹。 */
  deleteStorage(storageKey: string): Promise<void>
  choose(from: 'file' | 'folder'): Promise<string | null>
  openView(options: WorkViewOptions): WorkView
}

const historyFailures = {
  offline: '素材文件夹的硬盘没有接上，接好后再打开',
  missing: '找不到原文件，可能移走或删除了',
  damaged: '这一件现在读不出来，请重新读取',
}

const maximumWorks = 60
const recentLimit = 30

function failure(code: WorksErrorCode, customerMessage: string, retryable = false): UiResult<never, WorksErrorCode> {
  return { ok: false, error: { code, customerMessage, retryable } }
}

function createDependencies(environment: UiDomainEnvironment): WorksDependencies {
  return {
    legacyOutputRoot: () => environment.currentBusiness().aiOutputPlacement.root,
    legacyHome: app.isPackaged ? os.homedir() : undefined,
    captureRecovery: () => environment.currentBusiness().recovery.capture(),
    listLibrary: async (userId, limit, options) => environment.currentBusiness().mediaAssets.listOwnedLibrary(userId, { limit }, options),
    recoverMetadata: (userId, recoveryId, isCurrent) => environment.currentBusiness().mediaAssets.recoverMetadata(userId, recoveryId, isCurrent),
    async readMedia(userId, kind, assetId, select) {
      const business = environment.currentBusiness()
      if (kind === 'video') {
        const { bytes, totalBytes, asset } = await business.videoAssets.readOwnedRange(userId, assetId, select)
        return { bytes, totalBytes, mimeType: asset.mimeType }
      }
      const { bytes, asset } = await business.assetStore.readOwned(userId, assetId)
      const range = select(bytes.byteLength)
      return { bytes: range ? bytes.subarray(range.start, range.end + 1) : Buffer.alloc(0), totalBytes: bytes.byteLength, mimeType: asset.mimeType }
    },
    store: (account) => createWorksStore(environment.userDataDirectory, account),
    accounts: () => listWorksAccounts(environment.userDataDirectory),
    clearStorage: (storageKey) => clearWorkStorage(app.getPath('sessionData'), storageKey, (partition) => session.fromPartition(partition)),
    deleteStorage: (storageKey) => deleteWorkStorage(app.getPath('sessionData'), storageKey),
    async choose(from) {
      const options: OpenDialogOptions = from === 'file'
        ? { title: '选择网页文件', properties: ['openFile'], filters: [{ name: '网页', extensions: ['html', 'htm'] }] }
        : { title: '选择放着网页的文件夹', properties: ['openDirectory'] }
      const parent: BrowserWindow | null = environment.mainWindow()
      const result = parent && !parent.isDestroyed() ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    openView: (options) => openWorkView(options),
  }
}

function padClock(value: number): string {
  return String(value).padStart(2, '0')
}

/** 客户起过名字用名字，没起过用当时说的话，都没有就写什么时候做的。 */
export function titleOfAsset(entry: Pick<AiMediaLibraryEntry, 'mediaType' | 'name' | 'prompt' | 'createdAt'>): string {
  const at = new Date(entry.createdAt)
  const when = Number.isFinite(at.getTime()) ? ` ${at.getMonth() + 1}月${at.getDate()}日 ${padClock(at.getHours())}:${padClock(at.getMinutes())}` : ''
  const fallback = `${entry.mediaType === 'image' ? '图片' : '视频'}${when}`
  return cleanWorkTitle(entry.name?.replace(/\.[A-Za-z0-9]{2,5}$/, '') ?? entry.prompt?.slice(0, 200) ?? '', fallback)
}

function toRecent(entry: AiMediaLibraryEntry): RecentWork {
  return { id: `${entry.mediaType}-${entry.assetId}`, title: titleOfAsset(entry), kind: entry.mediaType }
}

function assetIdOf(work: Pick<SavedWork, 'id'>): string {
  return work.id.slice('image-'.length)
}

interface MetadataConfirmation {
  readonly id: string
  readonly storageId: string
  readonly userId: number
  readonly sessionRevision: number
  readonly isCurrent: () => boolean
  used: boolean
}

interface OpenedWork {
  readonly workId: string
  account: UiAccountTicket
  view: WorkView | null
  place: WorkViewOptions['place']
  saveHistory?: () => Promise<boolean>
  /** 网页已经打开了，里面可能有客户填了一半的内容。 */
  page?: { state: 'open' | 'expired' | 'resuming'; readonly wantsInternet: boolean }
}

function sameOwner(left: WorksAccount, right: WorksAccount): boolean {
  return left.siteId === right.siteId && left.userId === right.userId
}

export function createWorksRuntime(
  environment: UiDomainEnvironment,
  dependencies: WorksDependencies = createDependencies(environment),
): UiDomainRuntime<WorksDomainService> {
  const { runtimeLog } = environment
  const history = createWorksHistory(environment, dependencies)
  const listeners = new Set<(event: WorksDomainEvent) => void>()
  let opened: OpenedWork | null = null
  let choosing = false
  let latestOverview: symbol | undefined
  let confirmation: MetadataConfirmation | undefined
  // 名单改一次写一次，排着队来：同时改两样时后写的不能盖掉先写的。
  let tail: Promise<unknown> = Promise.resolve()

  function emit(event: WorksDomainEvent): void {
    for (const listener of [...listeners]) listener(event)
  }

  function requireAccount(): UiAccountTicket {
    const account = environment.captureAccount()
    // 公用部分已经挡过没登录的，走到这里没有只可能是正在换账号。
    if (!account) throw new Error('账号正在切换，请稍后重试')
    return account
  }

  function resetConfirmation(): void {
    latestOverview = undefined
    confirmation = undefined
  }

  async function readRecent(account: UiAccountTicket, options?: LibraryOptions) {
    if (!account.isCurrent()) return null
    const library = await dependencies.listLibrary(account.lease.userId, recentLimit, options).catch((error: unknown) => {
      runtimeLog.exception('main', 'works.library-failed', error)
      return null
    })
    return account.isCurrent() ? library : null
  }

  function change<T>(
    account: UiAccountTicket,
    run: (works: readonly SavedWork[], save: (works: readonly SavedWork[], removed?: string) => Promise<void>, store: WorksStore) => Promise<UiResult<T, WorksErrorCode>>,
    failedMessage = '没有保存成功，请稍后再试',
  ): Promise<UiResult<T, WorksErrorCode>> {
    const work = tail.then(async () => {
      const store = dependencies.store(account.lease)
      try {
        const { works, clearing } = await store.read()
        const result = await run(works, (next, removed) => store.write({ works: next, clearing: removed ? [...clearing, removed] : clearing }), store)
        if (result.ok && account.isCurrent()) emit({ type: 'changed', sessionRevision: account.lease.sessionRevision })
        return result
      } catch (error) {
        runtimeLog.exception('main', 'works.save-failed', error)
        return failure('FAILED', failedMessage, true)
      }
    })
    tail = work
    return work
  }

  /** 上次删了没清干净的，趁还没有人用接着清。清不掉的还记着，下次再来。 */
  async function clearLeftovers(): Promise<void> {
    for (const account of await dependencies.accounts()) {
      try {
        const store = dependencies.store(account)
        const { works, clearing } = await store.read()
        const left: string[] = []
        for (const workId of clearing) {
          try {
            await store.removePage(workId)
            await dependencies.deleteStorage(buildWorkStorageKey(account, workId))
          } catch (error) {
            left.push(workId)
            runtimeLog.exception('main', 'works.clear-failed', error)
          }
        }
        if (left.length < clearing.length) await store.write({ works, clearing: left })
      } catch (error) {
        runtimeLog.exception('main', 'works.clear-failed', error)
      }
    }
  }

  tail = clearLeftovers().catch((error: unknown) => runtimeLog.exception('main', 'works.clear-failed', error))

  function closeView(): void {
    const closing = opened
    opened = null
    closing?.view?.close()
  }

  function attached(work: OpenedWork): boolean {
    return (!work.page || work.page.state === 'open') && work.account.isCurrent()
  }

  function reportOpen(work: OpenedWork): void {
    const online = work.page?.wantsInternet ? { wantsInternet: true } as const : {}
    emit({ type: 'view', workId: work.workId, state: 'open', ...online, sessionRevision: work.account.lease.sessionRevision })
  }

  /** 换账号的这段时间一直藏着，界面说要显示也不露出来：上一个人的作品不能盖在登录页上。 */
  function applyPlace(): void {
    if (!opened) return
    const { view, place } = opened
    view?.place({ ...place, visible: place.visible && attached(opened) })
  }

  // 只有账号服务明确说这个人的登录过期，才给他留着。主动退出也会收到空账号，不能据此猜是过期。
  const unsubscribeExpiry = environment.hostOptions.realmAccounts?.onSessionExpired?.((owner) => {
    if (!opened?.page) return
    const { siteId, userId } = opened.account.lease
    if (owner.realmId !== `${siteId}-account` || owner.userId !== String(userId)) return
    opened.page.state = 'expired'
    applyPlace()
  })

  /**
   * 要换账号了，这时还不知道换不换得成。填了一半的网页先藏着，真换了人再收，没换成接着用。
   * 图片、视频这段时间读不到，里面也没有会丢的内容；还没打开的也一样。都收掉，没换成时界面会来重新打开。
   */
  function hideOrClose(): void {
    if (opened?.page) applyPlace()
    else closeView()
  }

  async function loadContent(account: UiAccountTicket, work: SavedWork): Promise<WorkContent> {
    const { kind } = work
    if (kind === 'web') return { kind, storageKey: buildWorkStorageKey(account.lease, work.id), work: await dependencies.store(account.lease).readPage(work.id) }
    const { userId } = account.lease
    // 先确认还在：删掉的作品不要开出一个空白页来。
    await dependencies.readMedia(userId, kind, assetIdOf(work), () => null)
    return {
      kind,
      title: work.title,
      async read(select) {
        if (!account.isCurrent()) throw new Error('账号已经换了')
        return dependencies.readMedia(userId, kind, assetIdOf(work), select)
      },
    }
  }

  async function show(mine: OpenedWork, work?: SavedWork): Promise<void> {
    const isMine = () => opened === mine && attached(mine)
    const fail = (reason: unknown, message: string) => {
      runtimeLog.log('warn', 'main', 'works.open-failed', message, { reason: reason instanceof Error ? reason.message : String(reason) })
      if (opened !== mine) return
      opened = null
      // 正在换账号时说了界面也收不到，换完它会来问还在不在。
      if (attached(mine)) emit({ type: 'view', workId: mine.workId, state: 'failed', message, sessionRevision: mine.account.lease.sessionRevision })
    }
    let content: WorkContent
    let saveHistory: (() => Promise<boolean>) | undefined
    try {
      if (work) {
        content = await loadContent(mine.account, work)
      } else {
        const media = await history.open(mine.workId, isMine)
        content = media.content
        saveHistory = media.save
      }
    } catch (error) {
      if (work) fail(error, '这个作品的文件找不到了')
      else fail('history', historyFailures[recoveredFailureState(error)])
      return
    }
    if (!isMine()) return
    const wantsInternet = content.kind === 'web' && usesOnlineContent(content.work)
    const window = environment.mainWindow()
    if (!window || window.isDestroyed()) return fail('no window', '作品没有打开，请重新打开')
    try {
      mine.view = dependencies.openView({
        window,
        content,
        place: mine.place,
        onOpen: () => {
          if (!isMine()) return
          if (content.kind === 'web') mine.page = { state: 'open', wantsInternet }
          if (saveHistory) mine.saveHistory = saveHistory
          reportOpen(mine)
        },
        onFailed: (reason) => fail(reason, '作品没有打开，请重新打开'),
        onStorageFull: () => fail('storage full', '这个作品存的内容太多，已关闭。填写的内容还在'),
        onShortcut: (shortcut) => { if (isMine()) emit({ type: 'shortcut', workId: mine.workId, shortcut, sessionRevision: mine.account.lease.sessionRevision }) },
      })
    } catch (error) {
      fail(error, '作品没有打开，请重新打开')
    }
  }

  return {
    service: {
      async getWorks() {
        const account = requireAccount()
        const { userId, sessionRevision } = account.lease
        const request = Symbol()
        latestOverview = request
        const isCurrent = () => account.isCurrent() && account.lease.sessionRevision === sessionRevision
        const stale = () => latestOverview !== request || !isCurrent()
        const unreadable = failure('FAILED', '我的作品暂时读不到，请重新读取', true)
        let saved: readonly SavedWork[]
        try {
          await tail
          if (stale()) return unreadable
          saved = (await dependencies.store(account.lease).read()).works
        } catch (error) {
          if (!stale()) resetConfirmation()
          runtimeLog.exception('main', 'works.read-failed', error)
          return unreadable
        }
        if (stale()) return unreadable
        const library = await readRecent(account, { includeMetadataRecovery: true })
        if (stale()) return unreadable
        // 同一份坏记录也要按登录隔离，不能把存储标识直接当作本次登录的确认编号。
        const storageId = library?.metadataUnavailable && library.metadataRecoveryId
        if (!storageId) confirmation = undefined
        else if (confirmation?.storageId !== storageId || !confirmation.isCurrent()) {
          confirmation = { id: randomBytes(16).toString('hex'), storageId, userId, sessionRevision, isCurrent, used: false }
        }
        return {
          ok: true,
          data: {
            added: saved.map((work) => ({
              ...work,
              ...(work.kind === 'web' ? {} : { previewUrl: assetThumbnailUrl(assetIdOf(work), work.kind) }),
            })),
            recent: (library?.items ?? []).map(toRecent).filter(({ id }) => !saved.some((work) => work.id === id)),
            recentUnavailable: library === null,
            ...(library?.metadataUnavailable ? { metadataUnavailable: true } : {}),
            ...(confirmation ? { metadataRecoveryId: confirmation.id } : {}),
          },
        }
      },
      async recoverMetadata({ recoveryId }) {
        const mine = confirmation
        const changed = failure('FAILED', '作品记录已变化，请重新读取', true)
        if (!mine || mine.id !== recoveryId || mine.used || !mine.isCurrent()) return changed
        mine.used = true
        const isCurrent = () => mine === confirmation && mine.isCurrent()
        try {
          const recovered = await dependencies.recoverMetadata(mine.userId, mine.storageId, isCurrent)
          if (!recovered || !isCurrent()) return changed
          emit({ type: 'changed', sessionRevision: mine.sessionRevision })
          return { ok: true, data: { recovered: true } }
        } catch (error) {
          runtimeLog.exception('main', 'works.recover-metadata-failed', error)
          return failure('FAILED', '暂时无法显示这些作品，请重新读取', true)
        } finally {
          if (mine === confirmation) resetConfirmation()
        }
      },
      async listHistory(input) {
        try {
          return { ok: true, data: await history.list(input) }
        } catch {
          return failure('FAILED', '以前的内容暂时读不到，请重新读取', true)
        }
      },
      async readHistory({ id }) {
        try {
          return { ok: true, data: { text: await history.read(id) } }
        } catch {
          return failure('NOT_FOUND', '这一件现在读不出来，请重新读取', true)
        }
      },
      async saveHistory({ id }) {
        if (choosing) return failure('BUSY', '请先在打开的窗口里选好')
        if (!opened?.saveHistory || opened.workId !== id || !attached(opened)) return failure('NOT_FOUND', '请重新打开图片或视频')
        choosing = true
        try {
          return { ok: true, data: { saved: await opened.saveHistory() } }
        } catch {
          return failure('FAILED', '没有另存成功，请换一个新文件名或位置再试', true)
        } finally {
          choosing = false
        }
      },
      async addWork({ workId }) {
        const account = requireAccount()
        // 只认这会儿真在这个账号作品库里的，界面交来的编号和名字都不算数。
        const library = await readRecent(account)
        const entry = library?.items.map(toRecent).find(({ id }) => id === workId)
        return change<{ readonly workId: string }>(account, async (works, save) => {
          if (works.some(({ id }) => id === workId)) return { ok: true, data: { workId } }
          if (!entry && library?.metadataUnavailable) return failure('FAILED', '暂时无法确认作品是否在回收站，请重新读取', true)
          if (!entry) return failure('NOT_FOUND', '这个作品已经不在了，请重新读取')
          if (works.length >= maximumWorks) return failure('TOO_MANY', `最多放 ${maximumWorks} 个作品，请先移除几个`)
          await save([...works, { ...entry, inSidebar: false }])
          return { ok: true, data: { workId } }
        })
      },
      async importPage({ from }) {
        const account = requireAccount()
        if (choosing) return failure('BUSY', '请先在打开的窗口里选好')
        choosing = true
        try {
          const chosen = await dependencies.choose(from)
          if (chosen === null) return { ok: true, data: { workId: null } }
          const page = from === 'file' ? await collectWorkFile(chosen) : await collectWorkFolder(chosen)
          if (!account.isCurrent()) return failure('FAILED', '账号已经切换，请重新添加')
          const workId = `page-${randomBytes(12).toString('hex')}`
          return await change<{ readonly workId: string }>(account, async (works, save, store) => {
            if (works.length >= maximumWorks) return failure('TOO_MANY', `最多放 ${maximumWorks} 个作品，请先移除几个`)
            await store.writePage(workId, page)
            try {
              await save([...works, { id: workId, kind: 'web', title: readPageTitle(page, path.parse(chosen).name), inSidebar: false }])
            } catch (error) {
              // 名单没写进去，抄进来的这份就没人认得了。
              await store.removePage(workId).catch(() => undefined)
              throw error
            }
            return { ok: true, data: { workId } }
          })
        } catch (error) {
          if (error instanceof WorkPackageRejected) return failure('NOT_A_PAGE', error.message)
          runtimeLog.exception('main', 'works.import-failed', error)
          return failure('FAILED', '没有添加成功，请检查文件后再试')
        } finally {
          choosing = false
        }
      },
      removeWork({ workId }) {
        if (opened?.workId === workId) closeView()
        const account = requireAccount()
        return change(account, async (works, save, store) => {
          if (works.some(({ id }) => id === workId)) {
            const isPage = workId.startsWith('page-')
            // 先记下要清，再动手清。清完也先不划掉：这次运行里开过的，关软件时还会往那个文件夹里写一点，下次启动再收干净。
            await save(works.filter(({ id }) => id !== workId), isPage ? workId : undefined)
            // 删的是抄进来的那份和在里面填的内容，客户自己的原文件不碰。
            if (isPage) {
              const notCleared = (error: unknown) => runtimeLog.exception('main', 'works.clear-failed', error)
              void store.removePage(workId).catch(notCleared)
              void dependencies.clearStorage(buildWorkStorageKey(account.lease, workId)).catch(notCleared)
            }
          }
          return { ok: true, data: { removed: true } }
        }, '没能移除，请重试')
      },
      setInSidebar({ workId, inSidebar }) {
        return change<{ readonly inSidebar: boolean }>(requireAccount(), async (works, save) => {
          if (!works.some(({ id }) => id === workId)) return failure('NOT_FOUND', '这个作品已经不在了，请重新读取')
          await save(works.map((work) => (work.id === workId ? { ...work, inSidebar } : work)))
          return { ok: true, data: { inSidebar } }
        })
      },
      async openWork({ workId, bounds, visible }) {
        const account = requireAccount()
        // 新作品页已订阅、量好了位置才接回去。过期前的账号票据已经作废，后续事件也要用新的。
        if (opened?.page?.state === 'resuming' && opened.workId === workId && sameOwner(opened.account.lease, account.lease)) {
          opened.account = account
          opened.page.state = 'open'
          opened.place = { bounds, visible }
          applyPlace()
          reportOpen(opened)
          return { ok: true, data: { opening: true } }
        }
        closeView()
        const mine: OpenedWork = { workId, account, view: null, place: { bounds, visible } }
        opened = mine
        if (workId.startsWith('history-')) {
          void show(mine)
          return { ok: true, data: { opening: true } }
        }
        let work: SavedWork | undefined
        try {
          work = (await dependencies.store(account.lease).read()).works.find(({ id }) => id === workId)
        } catch (error) {
          runtimeLog.exception('main', 'works.read-failed', error)
        }
        if (!work) {
          if (opened === mine) opened = null
          return failure('NOT_FOUND', '这个作品已经不在了')
        }
        void show(mine, work)
        return { ok: true, data: { opening: true } }
      },
      async placeWork(place) {
        if (!opened || (opened.page && opened.page.state !== 'open')) return { ok: true, data: { placed: false } }
        opened.place = place
        applyPlace()
        return { ok: true, data: { placed: true } }
      },
      async captureWork() {
        const mine = opened
        // 历史媒体只在隔离视图中显示，不把画面送回主窗口。
        if (!mine?.view || mine.workId.startsWith('history-') || !attached(mine)) return { ok: true, data: { picture: null } }
        const account = mine.account
        const picture = await mine.view.capture()
        // 就算同一个人已经接回原网页，过期以前截的那一张也不要。
        return { ok: true, data: { picture: opened === mine && account === mine.account && attached(mine) ? picture : null } }
      },
      async closeWork() {
        // 登录过期时旧作品页卸载也会来关一次，它不能关掉等着新作品页来接的那一层。
        if (!opened?.page || opened.page.state === 'open') closeView()
        return { ok: true, data: { closed: true } }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    quiesce() {
      resetConfirmation()
      history.reset()
      hideOrClose()
    },
    accountChanged({ userChanged, lease, previous }) {
      if (userChanged || previous?.sessionRevision !== lease?.sessionRevision) resetConfirmation()
      history.reset()
      if (!userChanged || !opened) return
      if (opened.page?.state === 'expired') {
        if (!lease) return
        if (sameOwner(opened.account.lease, lease)) {
          opened.page.state = 'resuming'
          return
        }
      }
      closeView()
    },
    transitionSettled: applyPlace,
    rendererReleased() {
      resetConfirmation()
      history.reset()
      closeView()
    },
    dispose() {
      resetConfirmation()
      history.reset()
      unsubscribeExpiry?.()
      closeView()
      listeners.clear()
    },
  }
}
