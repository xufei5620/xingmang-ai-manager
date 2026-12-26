import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import type { AiMediaLibraryEntry } from '../../ai-media-asset-service'
import { assetThumbnailUrl } from '../../asset-thumbnail'
import type { ByteRange } from '../../byte-range'
import type { UiResult } from '../../ui-bridge/core/common'
import type { RecentWork, WorksDomainEvent, WorksDomainService, WorksErrorCode } from '../../ui-bridge/core/works-contract'
import { cleanWorkTitle, collectWorkFile, collectWorkFolder, readPageTitle, WorkPackageRejected } from '../../work-package'
import { openWorkView, type WorkContent, type WorkView, type WorkViewOptions } from '../../work-view'
import type { UiAccountTicket, UiDomainEnvironment, UiDomainRuntime } from './types'
import { createWorksStore, type SavedWork, type WorksStore } from './works-store'

export interface WorksDependencies {
  listLibrary(userId: number, limit: number): Promise<readonly AiMediaLibraryEntry[]>
  readMedia(userId: number, kind: 'image' | 'video', assetId: string, select: (totalBytes: number) => ByteRange | null): Promise<{ readonly bytes: Buffer; readonly totalBytes: number; readonly mimeType: string }>
  store(account: UiAccountTicket['lease']): WorksStore
  choose(from: 'file' | 'folder'): Promise<string | null>
  openView(options: WorkViewOptions): WorkView
}

const maximumWorks = 60
const recentLimit = 30

function failure(code: WorksErrorCode, customerMessage: string, retryable = false): UiResult<never, WorksErrorCode> {
  return { ok: false, error: { code, customerMessage, retryable } }
}

function createDependencies(environment: UiDomainEnvironment): WorksDependencies {
  return {
    listLibrary: async (userId, limit) => (await environment.currentBusiness().mediaAssets.listOwnedLibrary(userId, { limit })).items,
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

export function createWorksRuntime(
  environment: UiDomainEnvironment,
  dependencies: WorksDependencies = createDependencies(environment),
): UiDomainRuntime<WorksDomainService> {
  const { runtimeLog } = environment
  const listeners = new Set<(event: WorksDomainEvent) => void>()
  let opened: { readonly workId: string; view: WorkView | null; place: WorkViewOptions['place'] } | null = null
  let choosing = false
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

  function change<T>(account: UiAccountTicket, run: (works: SavedWork[], store: WorksStore) => Promise<UiResult<T, WorksErrorCode>>): Promise<UiResult<T, WorksErrorCode>> {
    const work = tail.then(async () => {
      const store = dependencies.store(account.lease)
      try {
        const result = await run(await store.read(), store)
        if (result.ok && account.isCurrent()) emit({ type: 'changed', sessionRevision: account.lease.sessionRevision })
        return result
      } catch (error) {
        runtimeLog.exception('main', 'works.save-failed', error)
        return failure('FAILED', '没有保存成功，请稍后再试', true)
      }
    })
    tail = work
    return work
  }

  function closeView(): void {
    const closing = opened
    opened = null
    closing?.view?.close()
  }

  async function loadContent(account: UiAccountTicket, work: SavedWork): Promise<WorkContent> {
    const { kind } = work
    if (kind === 'web') return { kind, work: await dependencies.store(account.lease).readPage(work.id) }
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

  async function show(account: UiAccountTicket, work: SavedWork, mine: NonNullable<typeof opened>): Promise<void> {
    const isMine = () => opened === mine && account.isCurrent()
    const fail = (reason: unknown, message: string) => {
      runtimeLog.log('warn', 'main', 'works.open-failed', message, { reason: reason instanceof Error ? reason.message : String(reason) })
      if (!isMine()) return
      opened = null
      emit({ type: 'view', workId: work.id, state: 'failed', message, sessionRevision: account.lease.sessionRevision })
    }
    let content: WorkContent
    try {
      content = await loadContent(account, work)
    } catch (error) {
      fail(error, '这个作品的文件找不到了')
      return
    }
    if (!isMine()) return
    const window = environment.mainWindow()
    if (!window || window.isDestroyed()) return fail('no window', '作品没有打开，请重新打开')
    try {
      mine.view = dependencies.openView({
        window,
        content,
        place: mine.place,
        onOpen: () => { if (isMine()) emit({ type: 'view', workId: work.id, state: 'open', sessionRevision: account.lease.sessionRevision }) },
        onFailed: (reason) => fail(reason, '作品没有打开，请重新打开'),
      })
    } catch (error) {
      fail(error, '作品没有打开，请重新打开')
    }
  }

  return {
    service: {
      async getWorks() {
        const account = requireAccount()
        let saved: SavedWork[]
        try {
          await tail
          saved = await dependencies.store(account.lease).read()
        } catch (error) {
          runtimeLog.exception('main', 'works.read-failed', error)
          return failure('FAILED', '我的作品暂时读不到，请重新读取', true)
        }
        const library = await dependencies.listLibrary(account.lease.userId, recentLimit).catch((error: unknown) => {
          runtimeLog.exception('main', 'works.library-failed', error)
          return null
        })
        return {
          ok: true,
          data: {
            added: saved.map((work) => ({
              ...work,
              ...(work.kind === 'web' ? {} : { previewUrl: assetThumbnailUrl(assetIdOf(work), work.kind) }),
            })),
            recent: (library ?? []).map(toRecent).filter(({ id }) => !saved.some((work) => work.id === id)),
            recentUnavailable: library === null,
          },
        }
      },
      async addWork({ workId }) {
        const account = requireAccount()
        // 只认这会儿真在这个账号作品库里的，界面交来的编号和名字都不算数。
        const entry = (await dependencies.listLibrary(account.lease.userId, recentLimit)
          .catch((error: unknown) => {
            runtimeLog.exception('main', 'works.library-failed', error)
            return []
          })).map(toRecent).find(({ id }) => id === workId)
        return change<{ readonly workId: string }>(account, async (works, store) => {
          if (works.some(({ id }) => id === workId)) return { ok: true, data: { workId } }
          if (!entry) return failure('NOT_FOUND', '这个作品已经不在了，请重新读取')
          if (works.length >= maximumWorks) return failure('TOO_MANY', `最多放 ${maximumWorks} 个作品，请先移除几个`)
          await store.write([...works, { ...entry, inSidebar: false }])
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
          return await change<{ readonly workId: string }>(account, async (works, store) => {
            if (works.length >= maximumWorks) return failure('TOO_MANY', `最多放 ${maximumWorks} 个作品，请先移除几个`)
            await store.writePage(workId, page)
            try {
              await store.write([...works, { id: workId, kind: 'web', title: readPageTitle(page, path.parse(chosen).name), inSidebar: false }])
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
        return change(requireAccount(), async (works, store) => {
          if (works.some(({ id }) => id === workId)) {
            await store.write(works.filter(({ id }) => id !== workId))
            // 删的是抄进来的那份，客户自己的原文件不碰。删不掉只是多占一点地方。
            if (workId.startsWith('page-')) await store.removePage(workId).catch((error: unknown) => runtimeLog.exception('main', 'works.remove-page-failed', error))
          }
          return { ok: true, data: { removed: true } }
        })
      },
      setInSidebar({ workId, inSidebar }) {
        return change<{ readonly inSidebar: boolean }>(requireAccount(), async (works, store) => {
          if (!works.some(({ id }) => id === workId)) return failure('NOT_FOUND', '这个作品已经不在了，请重新读取')
          await store.write(works.map((work) => (work.id === workId ? { ...work, inSidebar } : work)))
          return { ok: true, data: { inSidebar } }
        })
      },
      async openWork({ workId, bounds, visible }) {
        const account = requireAccount()
        closeView()
        const mine = { workId, view: null, place: { bounds, visible } }
        opened = mine
        let work: SavedWork | undefined
        try {
          work = (await dependencies.store(account.lease).read()).find(({ id }) => id === workId)
        } catch (error) {
          runtimeLog.exception('main', 'works.read-failed', error)
        }
        if (!work) {
          if (opened === mine) opened = null
          return failure('NOT_FOUND', '这个作品已经不在了')
        }
        void show(account, work, mine)
        return { ok: true, data: { opening: true } }
      },
      async placeWork(place) {
        if (!opened) return { ok: true, data: { placed: false } }
        opened.place = place
        opened.view?.place(place)
        return { ok: true, data: { placed: true } }
      },
      async closeWork() {
        closeView()
        return { ok: true, data: { closed: true } }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    // 一开始换账号就收掉：上一个人的作品不能盖在登录页上。
    quiesce: closeView,
    rendererReleased: closeView,
    dispose() {
      closeView()
      listeners.clear()
    },
  }
}
