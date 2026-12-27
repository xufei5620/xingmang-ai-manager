import { uiErr, uiOk, type UiResult } from '../common'
import type {
  StorageDomainEvent, StorageDomainService, StorageErrorCode, StorageFolderState, StoragePlace, StorageSnapshot,
} from '../storage-contract'

export interface StorageMockOptions {
  readonly olderBytes?: number
  readonly state?: StorageFolderState
  readonly places?: readonly StoragePlace[]
  readonly waitingWorks?: number
  readonly needsReviewWorks?: number
}

export interface StorageMock extends StorageDomainService {
  /** 摆出某一刻的样子，例如搬到一半。 */
  show(change: Partial<StorageSnapshot>): void
}

const samplePlaces: readonly StoragePlace[] = [
  { placeId: 'place-d', displayLocation: 'D 盘 · 星芒AI素材', availableBytes: 412 * 1024 ** 3, onSystemDisk: false, syncedBy: null },
  { placeId: 'place-c', displayLocation: 'C 盘 · 个人文件夹 · 星芒AI素材', availableBytes: 38 * 1024 ** 3, onSystemDisk: true, syncedBy: null },
]
const syncedPlace: StoragePlace = {
  placeId: 'place-synced', displayLocation: 'C 盘 · 个人文件夹 · 我的作品', availableBytes: 38 * 1024 ** 3, onSystemDisk: true, syncedBy: 'OneDrive',
}

export function createStorageMock(options: StorageMockOptions = {}): StorageMock {
  const places = options.places ?? samplePlaces
  const listeners = new Set<(event: StorageDomainEvent) => void>()
  const initial = options.state ?? 'missing'
  let target: string | null = null
  let olderBytes = options.olderBytes ?? 0
  let snapshot: StorageSnapshot = {
    sessionRevision: 1, state: initial, progress: null, lastMove: null, createdByDefault: false, missingWorks: 0, earlierFolder: null,
    displayLocation: initial === 'missing' || initial === 'checking' ? null : 'D 盘 · 星芒AI素材',
    waitingWorks: options.waitingWorks ?? 0, needsReviewWorks: options.needsReviewWorks ?? 0,
  }

  function show(change: Partial<StorageSnapshot>): void {
    snapshot = { ...snapshot, ...change }
    for (const listener of [...listeners]) listener({ type: 'storage-changed', sessionRevision: snapshot.sessionRevision, snapshot })
  }

  function answer(): UiResult<StorageSnapshot, StorageErrorCode> {
    return uiOk(snapshot)
  }

  return {
    show,
    async getState() { return answer() },
    async recheck() { return answer() },
    async listPlaces() { return uiOk(places) },
    async browseForPlace() { return uiOk(syncedPlace) },
    async chooseFolder(input) {
      const place = [...places, syncedPlace].find((entry) => entry.placeId === input.placeId)
      if (!place) return uiErr('PLACE_NOT_FOUND', '请重新选择素材文件夹。')
      if (place.syncedBy && !input.syncedConfirmed) {
        return uiErr('SYNC_CONFIRMATION_REQUIRED', '这个位置会被「' + place.syncedBy + '」同步，作品可能被上传、移走或占用。确认后仍可使用。')
      }
      if (snapshot.state === 'unavailable') {
        if (!input.lostConfirmed) return uiErr('LOST_CONFIRMATION_REQUIRED', '原来的素材文件夹没有找到。确认那块硬盘不在了，才能换到新位置。')
        show({ state: 'ready', displayLocation: place.displayLocation })
      } else if (snapshot.state === 'missing') show({ state: 'ready', displayLocation: place.displayLocation, waitingWorks: 0, earlierFolder: null })
      else if (snapshot.state === 'ready') {
        target = place.displayLocation
        show({ state: 'moving', lastMove: null, progress: { files: 12, totalFiles: 80, bytes: 96 * 1024 ** 2, totalBytes: 640 * 1024 ** 2 } })
      } else return uiErr('MOVE_IN_PROGRESS', '素材文件夹正在处理，请稍候。')
      return answer()
    },
    async continueMove() {
      if (snapshot.state !== 'move-paused') return uiErr('NOTHING_TO_CONTINUE', '没有需要继续的搬家。')
      show({
        state: 'ready', progress: null, displayLocation: target ?? 'E 盘 · 星芒AI素材',
        lastMove: { result: 'finished', customerMessage: '已换到新的素材文件夹。原来的文件夹没有改动。', finishedAt: '2026-12-27T00:00:00.000Z', changedWorkPlaceId: null },
      })
      return answer()
    },
    async cancelMove() {
      if (snapshot.state !== 'moving' && snapshot.state !== 'move-paused') return uiErr('NOTHING_TO_CONTINUE', '没有需要取消的搬家。')
      show({
        state: 'ready', progress: null,
        lastMove: { result: 'cancelled', customerMessage: '已取消搬家，仍在使用原来的文件夹。', finishedAt: '2026-12-27T00:00:00.000Z', changedWorkPlaceId: null },
      })
      return answer()
    },
    async browseForExistingFolder() {
      return uiOk({ foundId: 'found-1', displayLocation: 'E 盘 · 星芒AI素材', works: 36, boards: 2, missingWorks: 0 })
    },
    async useExistingFolder(input) {
      if (input.foundId !== 'found-1' && input.foundId !== snapshot.earlierFolder?.foundId) return uiErr('PLACE_NOT_FOUND', '请重新选择素材文件夹。')
      show({ state: 'ready', displayLocation: 'E 盘 · 星芒AI素材', earlierFolder: null })
      return answer()
    },
    async measureOlderCopies() { return uiOk({ bytes: olderBytes }) },
    async removeOlderCopies() {
      const freedBytes = olderBytes
      olderBytes = 0
      return uiOk({ freedBytes })
    },
    async openFolder() { return uiOk(null) },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
