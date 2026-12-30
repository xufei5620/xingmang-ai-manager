import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  defaultMediaRootInHome, describeMediaRootFolder, detectSyncedFolder, listDefaultMediaRootFolders, suggestMediaRootFolders,
  type MediaRootChoiceContext, type MediaRootPlace,
} from '../media-root-choice'
import { MediaRootMoveUnsettled, MediaRootWorkChanged, type MediaRootMoveResult } from '../media-root-move'
import { RecoveryBusy } from '../recovery-account'
import type { RecoveryInbox, RecoveryTakeoverReport } from '../recovery-inbox'
import type {
  StorageChooseFolderInput, StorageCopyCleanup, StorageDomainEvent, StorageDomainService, StorageErrorCode, StorageFolderState,
  StorageFoundFolder, StorageMoveOutcome, StorageMoveProgress, StoragePlace, StorageSnapshot,
} from '../ui-bridge/core/storage-contract'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'

export interface MediaStorageServiceOptions {
  readonly recovery: Pick<RecoveryInbox, 'takeOver' | 'chooseFirstRoot' | 'mediaRoots' | 'onDelivered'>
  readonly getLease: () => UiAccountLease | null
  readonly choice: MediaRootChoiceContext
  /** The system's own folder window. Null when the customer closed it. */
  readonly pickFolder: (title: string) => Promise<string | null>
  readonly openDirectory: (directory: string) => Promise<void>
  /** Works can be stored now: fetch what is waiting. Never submits anything. */
  readonly onFolderReady: (userId: number) => void
  readonly log?: (level: 'info' | 'warn', event: string, error?: unknown) => void
  readonly now?: () => Date
  /** Older work that is still running delays the takeover. Tried again after this long. */
  readonly retryDelayMs?: number
}

export interface MediaStorageHost {
  readonly service: StorageDomainService
  /** After login, before anything old is resumed. Never rejects: what went wrong is in the snapshot. */
  onAccountChanged(): Promise<void>
  /** The account may be about to change: stops a move and waits until the old folder is back in place. */
  quiesce(): Promise<void>
  /** Back online: works that could not be fetched are tried again. */
  resumeWaiting(fetchWaiting?: MediaStorageServiceOptions['onFolderReady']): void
  moving(): boolean
  dispose(): void
}

interface Session {
  readonly lease: UiAccountLease
  state: StorageFolderState
  displayLocation: string | null
  currentDirectory: string | null
  progress: StorageMoveProgress | null
  lastMove: StorageMoveOutcome | null
  waiting: number
  readonly recovered: Set<string>
  stopDeliveryNotices?: () => void
  noticeTimer?: ReturnType<typeof setTimeout>
  needsReview: number
  missingWorks: number
  createdByDefault: boolean
  defaultTried: boolean
  earlier: StorageFoundFolder | null
  places: Map<string, MediaRootPlace>
  found: Map<string, { directory: string; missingWorks: number }>
  move: { readonly controller: AbortController; readonly done: Promise<void> } | null
  /** Something was read or moved while the account was changing. Read again if it turns out to be the same login. */
  stale: boolean
  /** Choosing, adopting and cancelling change the same table, one at a time. */
  busy: boolean
  retry: ReturnType<typeof setTimeout> | null
  /** How often a folder that cannot be found was looked for again on its own. */
  searches: number
}

type Failure = UiResult<never, StorageErrorCode>

const generalMessage = '素材文件夹暂时不可用，请稍后重试。'
const cancelledMessage = '已取消搬家，仍在使用原来的文件夹。'
const progressIntervalMs = 250
const confirmations = new Set(['syncedConfirmed', 'lostConfirmed', 'changedConfirmed'])

function fail(code: StorageErrorCode, customerMessage: string, retryable = false): Failure {
  return { ok: false, error: { code, customerMessage, retryable, actionHint: retryable ? 'retry' : 'none' } }
}

/** Our own refusals are plain Chinese sentences. Anything else may carry a path or system wording. */
export function storageCustomerMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('符号链接或目录联接')) return '这只是个快捷入口，请选真正存放文件的那个文件夹。'
  return /^[\u4e00-\u9fff][^\\/:\n]{0,160}$/.test(message) ? message : generalMessage
}

/** Enough to recognise the folder, never the path itself. */
export function describeStorageLocation(directory: string, platform: NodeJS.Platform, home: string): string {
  const impl = platform === 'win32' ? path.win32 : path.posix
  const parts: string[] = []
  if (platform === 'win32') parts.push(directory.slice(0, 1).toUpperCase() + ' 盘')
  const relative = impl.relative(home, directory)
  if (relative !== '' && relative.split(impl.sep)[0] !== '..' && !impl.isAbsolute(relative)) parts.push('个人文件夹')
  parts.push(impl.basename(directory))
  return parts.join(' · ')
}

/** Says what did not come along, so that nobody looks for it in the new folder or empties the old one too early. */
function finishedMessage(moved: MediaRootMoveResult | null): string {
  const gone = moved ? moved.missing - moved.differing : 0
  return '已换到新的素材文件夹。原来的文件夹没有改动。'
    + (moved?.changed ? '有 ' + moved.changed + ' 件改过的作品按现在的样子搬了过来。' : '')
    + (moved?.differing ? '有 ' + moved.differing + ' 件作品只找到同名但大小不同的文件，没有采用，也没有删除。' : '')
    + (gone ? '有 ' + gone + ' 件作品的文件在原来的文件夹里就找不到，没有搬过来。' : '')
    + (moved?.leftBehind ? '另有 ' + moved.leftBehind + ' 项不是本软件创建的内容，仍留在原来的文件夹里。' : '')
}

function sameLease(left: UiAccountLease | null, right: UiAccountLease): boolean {
  return left !== null && left.siteId === right.siteId && left.userId === right.userId && left.sessionRevision === right.sessionRevision
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)
}

function parseChooseInput(value: unknown): StorageChooseFolderInput | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (!isIdentifier(input.placeId)) return null
  const { placeId, ...answers } = input
  if (Object.entries(answers).some(([key, value]) => !confirmations.has(key) || (value !== undefined && typeof value !== 'boolean'))) return null
  return {
    placeId, syncedConfirmed: input.syncedConfirmed === true, lostConfirmed: input.lostConfirmed === true,
    changedConfirmed: input.changedConfirmed === true,
  }
}

export function createMediaStorageService(options: MediaStorageServiceOptions): MediaStorageHost {
  const { recovery, choice } = options
  const now = options.now ?? (() => new Date())
  const listeners = new Set<(event: StorageDomainEvent) => void>()
  let current: Session | null = null
  let closingMove: Promise<void> | undefined
  let disposed = false

  function emit(event: StorageDomainEvent): void {
    for (const listener of [...listeners]) {
      try { listener(event) } catch (error) { options.log?.('warn', 'storage.listener.failed', error) }
    }
  }

  function alive(session: Session): boolean {
    return !disposed && current === session && sameLease(options.getLease(), session.lease)
  }

  function snapshot(session: Session): StorageSnapshot {
    return {
      sessionRevision: session.lease.sessionRevision, state: session.state, displayLocation: session.displayLocation,
      createdByDefault: session.createdByDefault, missingWorks: session.missingWorks, earlierFolder: session.state === 'missing' ? session.earlier : null,
      progress: session.progress, lastMove: session.lastMove,
      waitingWorks: session.waiting, needsReviewWorks: session.needsReview,
      ...(session.recovered.size ? { recoveredWorks: session.recovered.size } : {}),
    }
  }

  function changed(session: Session): void {
    if (alive(session)) emit({ type: 'storage-changed', sessionRevision: session.lease.sessionRevision, snapshot: snapshot(session) })
  }

  function found(session: Session, directory: string, { works, boards, missing = 0 }: { works: number; boards: number | null; missing?: number }): StorageFoundFolder {
    const foundId = randomUUID()
    session.found.set(foundId, { directory, missingWorks: missing })
    return { foundId, displayLocation: display(directory), works, boards, missingWorks: missing }
  }

  function display(directory: string): string {
    // A relocated profile and the drive root can both offer a folder with the same name.
    const home = choice.platform === 'win32' && directory === defaultMediaRootInHome(choice)
      ? path.win32.dirname(directory) : choice.home
    return describeStorageLocation(directory, choice.platform, home)
  }

  function close(session: Session): void {
    session.stopDeliveryNotices?.()
    clearTimeout(session.noticeTimer)
    if (session.retry) clearTimeout(session.retry)
    session.retry = null
    session.move?.controller.abort()
  }

  function watchDeliveries(session: Session): void {
    if (session.stopDeliveryNotices) return
    session.stopDeliveryNotices = recovery.onDelivered(session.lease.userId, (id) => {
      if (!alive(session) || session.recovered.has(id)) return
      session.recovered.add(id)
      session.waiting = Math.max(0, session.waiting - 1)
      // 同一批图只说一次。还有视频在等时，也别让已经找回的图片一直等下去。
      clearTimeout(session.noticeTimer)
      if (!session.waiting) changed(session)
      else session.noticeTimer = setTimeout(() => changed(session), 600)
    })
  }

  /** Reads everything again from disk. The state shown is never guessed from what a call was meant to do. */
  async function refresh(session: Session): Promise<void> {
    const { userId } = session.lease
    if (session.retry) clearTimeout(session.retry)
    session.retry = null
    let report: RecoveryTakeoverReport
    try {
      report = await recovery.takeOver(userId)
    } catch (error) {
      if (!alive(session)) { session.stale = true; return }
      const waitingForWork = error instanceof RecoveryBusy
      session.state = waitingForWork ? 'checking' : 'check-failed'
      if (!waitingForWork) options.log?.('warn', 'storage.takeover.failed', error)
      session.retry = setTimeout(() => { void refresh(session) }, (options.retryDelayMs ?? 30_000) * (waitingForWork ? 1 : 10))
      session.retry.unref()
      changed(session)
      return
    }
    if (!alive(session)) { session.stale = true; return }
    const place = report.mediaRoot === 'missing' ? null : await recovery.mediaRoots.describe(userId).catch(() => null)
    if (!alive(session)) { session.stale = true; return }
    if (report.mediaRoot === 'missing' && await useDefaultFolder(session)) return refresh(session)
    if (!alive(session)) { session.stale = true; return }
    session.stale = false
    session.waiting = report.waiting
    session.needsReview = report.needsReview
    session.state = report.mediaRoot === 'moving' ? 'move-paused' : report.mediaRoot
    session.missingWorks = session.state === 'unavailable' ? place?.missingWorks ?? 0 : 0
    session.displayLocation = place?.directory ? display(place.directory) : place?.name ?? null
    session.currentDirectory = session.state === 'ready' ? place?.directory ?? null : null
    changed(session)
    if (session.state === 'ready' && alive(session)) {
      try { watchDeliveries(session) } catch (error) { options.log?.('warn', 'storage.recovery-notice.failed', error) }
      options.onFolderReady(userId)
    }
    if (session.state === 'unavailable') searchAgain(session)
    else session.searches = 0
  }

  /** The disk may only have been slow, or be plugged in again. Less and less often, because every look starts a system tool. */
  function searchAgain(session: Session): void {
    const base = options.retryDelayMs ?? 30_000
    session.retry = setTimeout(() => {
      if (!alive(session)) return
      if (session.busy || session.move) return searchAgain(session)
      void exclusive(async () => {
        await refresh(session)
        return { ok: true, data: null }
      })
    }, base * Math.min(2 ** session.searches, 20))
    session.searches++
    session.retry.unref()
  }

  /**
   * Older works must not wait for a choice, so a folder is made where the
   * recommendation would point. The customer is told and can change it later.
   * A folder that cannot be used, for example because it already holds earlier
   * works, leaves the choice to the customer. So does an earlier folder of this
   * account on any disk: after a new installation the works are still there, and
   * an empty folder beside them would look as if they were gone.
   */
  async function useDefaultFolder(session: Session): Promise<boolean> {
    if (session.defaultTried) return false
    session.defaultTried = true
    try {
      const { userId } = session.lease
      const defaults = await listDefaultMediaRootFolders(choice)
      const earlier = await recovery.mediaRoots.findEarlier(userId, defaults)
      if (!alive(session)) return false
      if (earlier.usable) session.earlier = found(session, earlier.usable.directory, earlier.usable)
      if (earlier.present) return false
      const [place] = await suggestMediaRootFolders(choice)
      const directory = place?.directory ?? defaultMediaRootInHome(choice)
      if (!alive(session) || !defaults.includes(directory) || (!place && detectSyncedFolder(directory, choice))) return false
      await recovery.chooseFirstRoot(userId, directory)
      session.createdByDefault = true
      return alive(session)
    } catch (error) {
      options.log?.('warn', 'storage.default.failed', error)
      return false
    }
  }

  async function onAccountChanged(): Promise<void> {
    const lease = options.getLease()
    if (disposed || (!current && !lease)) return
    if (current && sameLease(lease, current.lease)) {
      if (current.stale) await refresh(current)
      return
    }
    if (current) {
      closingMove = current.move?.done
      close(current)
      current = null
    }
    // 过期时立即清空旧作用域。重新登录要等旧搬家释放锁，再按盘上的记录接管。
    if (lease && closingMove) {
      await closingMove
      closingMove = undefined
      if (disposed || current || !sameLease(options.getLease(), lease)) return
    }
    emit({ type: 'account-scope-reset', sessionRevision: lease?.sessionRevision ?? 0, lease })
    if (!lease) return
    const session: Session = {
      lease, state: 'checking', displayLocation: null, currentDirectory: null, progress: null, lastMove: null, waiting: 0, recovered: new Set(), needsReview: 0, missingWorks: 0,
      createdByDefault: false, defaultTried: false, earlier: null, places: new Map(), found: new Map(), move: null, stale: false, busy: false, retry: null, searches: 0,
    }
    current = session
    await refresh(session)
  }

  async function run<T>(work: (session: Session) => Promise<UiResult<T, StorageErrorCode>>): Promise<UiResult<T, StorageErrorCode>> {
    const session = current
    if (!session || !alive(session)) return fail('UNAUTHENTICATED', '请先登录。')
    let result: UiResult<T, StorageErrorCode>
    try {
      result = await work(session)
    } catch (error) {
      const customerMessage = storageCustomerMessage(error)
      options.log?.('warn', 'storage.request.failed', error)
      result = customerMessage === generalMessage ? fail('SERVER_ERROR', customerMessage, true) : fail('FOLDER_REJECTED', customerMessage)
    }
    return alive(session) ? result : fail('ACCOUNT_SWITCHED', '账号已切换，请重新操作。')
  }

  function exclusive<T>(work: (session: Session) => Promise<UiResult<T, StorageErrorCode>>): Promise<UiResult<T, StorageErrorCode>> {
    return run(async (session) => {
      if (session.busy || session.move) return fail('MOVE_IN_PROGRESS', '素材文件夹正在处理，请稍候。')
      session.busy = true
      try { return await work(session) } finally { session.busy = false }
    })
  }

  function isCurrentPlace(session: Session, place: MediaRootPlace): boolean {
    const paths = choice.platform === 'win32' ? path.win32 : path.posix
    return session.state === 'ready' && session.currentDirectory !== null
      && paths.relative(session.currentDirectory, place.directory) === ''
  }

  function remember(session: Session, place: MediaRootPlace): StoragePlace {
    const placeId = randomUUID()
    session.places.set(placeId, place)
    return {
      placeId, displayLocation: display(place.directory), availableBytes: place.availableBytes,
      onSystemDisk: place.onSystemDisk, syncedBy: place.syncedBy, current: isCurrentPlace(session, place),
    }
  }

  function startMove(session: Session, work: (options: {
    signal: AbortSignal
    onProgress(progress: StorageMoveProgress): void
  }) => Promise<MediaRootMoveResult | null>): void {
    const controller = new AbortController()
    session.createdByDefault = false
    session.state = 'moving'
    session.progress = null
    session.lastMove = null
    let reported = 0
    const done = (async () => {
      let outcome: StorageMoveOutcome
      try {
        const moved = await work({
          signal: controller.signal,
          onProgress(progress) {
            session.progress = { ...progress }
            const at = Date.now()
            if (at - reported < progressIntervalMs) return
            reported = at
            changed(session)
          },
        })
        outcome = { result: 'finished', customerMessage: finishedMessage(moved), finishedAt: now().toISOString(), changedWorkPlaceId: null }
      } catch (error) {
        const cancelled = controller.signal.aborted && !(error instanceof MediaRootMoveUnsettled)
        if (!cancelled) options.log?.('warn', 'storage.move.failed', error)
        outcome = {
          result: cancelled ? 'cancelled' : 'failed', finishedAt: now().toISOString(),
          customerMessage: cancelled ? cancelledMessage : storageCustomerMessage(error),
          changedWorkPlaceId: !cancelled && error instanceof MediaRootWorkChanged
            ? remember(session, await describeMediaRootFolder(error.directory, choice)).placeId : null,
        }
      }
      session.move = null
      session.progress = null
      session.lastMove = outcome
      if (alive(session)) await refresh(session)
      else session.stale = true
    })()
    session.move = { controller, done }
    changed(session)
  }

  const service: StorageDomainService = {
    getState: () => run(async (session) => ({ ok: true, data: snapshot(session) })),
    recheck: () => exclusive<StorageSnapshot>(async (session) => {
      await refresh(session)
      return { ok: true, data: snapshot(session) }
    }),
    listPlaces: () => run(async (session) => {
      const places = await suggestMediaRootFolders(choice)
      const data = places.map((place) => remember(session, place))
      // 自选目录可能不在推荐列表中。只供显示，不凭已存的路径给出移动权限。
      if (session.state === 'ready' && session.currentDirectory && !data.some((place) => place.current)) {
        const directory = session.currentDirectory
        const place = await describeMediaRootFolder(directory, choice)
        if (isCurrentPlace(session, place)) data.unshift({
          placeId: randomUUID(), displayLocation: display(directory), current: true,
          availableBytes: place.availableBytes, onSystemDisk: place.onSystemDisk, syncedBy: place.syncedBy,
        })
      }
      return { ok: true, data }
    }),
    browseForPlace: () => run<StoragePlace | null>(async (session) => {
      const directory = await options.pickFolder('选择素材文件夹')
      if (directory === null || !alive(session)) return { ok: true, data: null }
      return { ok: true, data: remember(session, await describeMediaRootFolder(directory, choice)) }
    }),
    chooseFolder: (input) => exclusive<StorageSnapshot>(async (session) => {
      const parsed = parseChooseInput(input)
      if (!parsed) return fail('INVALID_INPUT', '请重新选择素材文件夹。')
      const place = session.places.get(parsed.placeId)
      if (!place) return fail('PLACE_NOT_FOUND', '请重新选择素材文件夹。')
      if (isCurrentPlace(session, place)) return fail('INVALID_INPUT', '现在用的就是这个文件夹。')
      if (place.syncedBy && !parsed.syncedConfirmed) {
        return fail('SYNC_CONFIRMATION_REQUIRED', '这个位置会被「' + place.syncedBy + '」同步，作品可能被上传、移走或占用。确认后仍可使用。')
      }
      if (session.state === 'missing') {
        await recovery.chooseFirstRoot(session.lease.userId, place.directory)
        if (alive(session)) await refresh(session)
      } else if (session.state === 'ready') {
        startMove(session, (move) =>
          recovery.mediaRoots.move(session.lease.userId, place.directory, { ...move, acceptChanged: parsed.changedConfirmed }))
      } else if (session.state === 'unavailable') {
        if (!parsed.lostConfirmed) {
          return fail('LOST_CONFIRMATION_REQUIRED', '原来的素材文件夹没有找到。确认那块硬盘不在了，才能换到新位置。以后接回来，里面的作品照样能看。')
        }
        await recovery.mediaRoots.replaceLost(session.lease.userId, place.directory)
        if (alive(session)) await refresh(session)
      } else if (session.state === 'move-paused') {
        return fail('MOVE_IN_PROGRESS', '上次换文件夹还没有完成，请先继续或取消那一次。')
      } else if (session.state === 'check-failed') {
        return fail('SERVER_ERROR', '素材文件夹检查失败，请先重新检查。', true)
      } else {
        return fail('SERVER_ERROR', '正在核对原来的作品，请稍候再试。', true)
      }
      return { ok: true, data: snapshot(session) }
    }),
    continueMove: () => exclusive<StorageSnapshot>(async (session) => {
      if (session.state !== 'move-paused') return fail('NOTHING_TO_CONTINUE', '没有需要继续的搬家。')
      startMove(session, (move) => recovery.mediaRoots.continueMove(session.lease.userId, move))
      return { ok: true, data: snapshot(session) }
    }),
    cancelMove: () => run<StorageSnapshot>(async (session) => {
      if (session.move) {
        session.move.controller.abort()
        return { ok: true, data: snapshot(session) }
      }
      if (session.busy) return fail('MOVE_IN_PROGRESS', '素材文件夹正在处理，请稍候。')
      if (session.state !== 'move-paused') return fail('NOTHING_TO_CONTINUE', '没有需要取消的搬家。')
      session.busy = true
      try {
        await recovery.mediaRoots.cancelMove(session.lease.userId)
        session.lastMove = { result: 'cancelled', customerMessage: cancelledMessage, finishedAt: now().toISOString(), changedWorkPlaceId: null }
        if (alive(session)) await refresh(session)
      } finally {
        session.busy = false
      }
      return { ok: true, data: snapshot(session) }
    }),
    browseForExistingFolder: () => exclusive<StorageFoundFolder | null>(async (session) => {
      const directory = await options.pickFolder('找回原来的素材文件夹')
      if (directory === null || !alive(session)) return { ok: true, data: null }
      const inspected = await recovery.mediaRoots.inspect(session.lease.userId, directory)
      return { ok: true, data: found(session, directory, inspected) }
    }),
    useExistingFolder: (input) => exclusive<StorageSnapshot>(async (session) => {
      const chosen = isIdentifier(input?.foundId) ? session.found.get(input.foundId) : undefined
      if (!chosen) return fail('PLACE_NOT_FOUND', '请重新选择素材文件夹。')
      await recovery.mediaRoots.adopt(session.lease.userId, chosen.directory, chosen.missingWorks)
      if (alive(session)) await refresh(session)
      return { ok: true, data: snapshot(session) }
    }),
    measureOlderCopies: () => run(async (session) => {
      if (session.state !== 'ready' || session.move) return { ok: true, data: { bytes: 0 } }
      return { ok: true, data: { bytes: await recovery.mediaRoots.measureOlderCopies(session.lease.userId) } }
    }),
    removeOlderCopies: () => exclusive<StorageCopyCleanup>(async (session) => {
      if (session.state !== 'ready') return fail('MOVE_IN_PROGRESS', '素材文件夹还没有就绪，请稍后再清理。')
      return { ok: true, data: await recovery.mediaRoots.removeOlderCopies(session.lease.userId) }
    }),
    openFolder: () => run<null>(async (session) => {
      if (session.move) return fail('MOVE_IN_PROGRESS', '正在搬家，完成后再打开。')
      const { directory } = await recovery.mediaRoots.describe(session.lease.userId)
      if (!alive(session)) return { ok: true, data: null }
      if (!directory) {
        // 盘是开着软件时没的，这里才知道。不重新看一遍，页面还一直写着作品保存在那里。
        void exclusive<null>(async () => {
          await refresh(session)
          return { ok: true, data: null }
        })
        return fail('FOLDER_REJECTED', '素材文件夹没有找到。')
      }
      await options.openDirectory(directory)
      return { ok: true, data: null }
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  return {
    service, onAccountChanged,
    async quiesce() {
      const move = current?.move
      move?.controller.abort()
      await (move?.done ?? closingMove)
    },
    resumeWaiting(fetchWaiting = options.onFolderReady) {
      if (current && alive(current) && current.state === 'ready') fetchWaiting(current.lease.userId)
    },
    moving: () => current?.move != null,
    dispose() {
      disposed = true
      if (current) close(current)
      current = null
      listeners.clear()
    },
  }
}
