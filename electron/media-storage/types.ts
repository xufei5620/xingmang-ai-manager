import type { UiResult } from '../native-chat/types'

/**
 * 与 xingmang/core/storage-contract.ts 保持同构：electron/ 的生产文件受 rootDir 约束不能导入那边，
 * 两份是否一致由 media-storage-service.test.ts 在编译期核对。
 */
export interface UiAccountLease {
  readonly siteId: 'xm' | 'api'
  readonly userId: number
  readonly sessionRevision: number
}

export type StorageErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  /** 选的位置已经过期，重新读一次列表。 */
  | 'PLACE_NOT_FOUND'
  /** 这个位置会被别的软件同步，要客户明确同意后带 syncedConfirmed 再调一次。 */
  | 'SYNC_CONFIRMATION_REQUIRED'
  | 'MOVE_IN_PROGRESS'
  | 'NOTHING_TO_CONTINUE'
  /** 位置不合要求、空间不够、文件夹不对等，原因直接显示 customerMessage。 */
  | 'FOLDER_REJECTED'
  | 'SERVER_ERROR'

export const STORAGE_FOLDER_STATES = [
  /** 登录后还在核对，或有旧任务没停下，稍后自动再试。 */
  'checking',
  /** 没能自动建好，少见。给「选择位置」，另给一个「找回原来的文件夹」。 */
  'missing',
  'ready',
  /** 选过，但现在找不到。给「重新检查」和「找回原来的文件夹」，不给「选择位置」。 */
  'unavailable',
  'moving',
  /** 上次搬到一半停了。给「继续」和「取消」。 */
  'move-paused',
] as const

export type StorageFolderState = (typeof STORAGE_FOLDER_STATES)[number]

export interface StoragePlace {
  readonly placeId: string
  /** 只给客户看，例如「D 盘 · 星芒AI素材」，不是完整路径。 */
  readonly displayLocation: string
  readonly availableBytes: number | null
  readonly onSystemDisk: boolean
  /** 有值时先说明会被哪个软件同步，客户同意后才能用。 */
  readonly syncedBy: string | null
}

export interface StorageMoveProgress {
  readonly files: number
  readonly totalFiles: number
  readonly bytes: number
  readonly totalBytes: number
}

export interface StorageMoveOutcome {
  readonly result: 'finished' | 'failed' | 'cancelled'
  readonly customerMessage: string
  readonly finishedAt: string
}

export interface StorageSnapshot {
  readonly sessionRevision: number
  readonly state: StorageFolderState
  readonly displayLocation: string | null
  /** 这次登录时自动建好的。提示一次「作品存放在这里，可以更换」，不用客户选了才能用。 */
  readonly createdByDefault: boolean
  readonly progress: StorageMoveProgress | null
  readonly lastMove: StorageMoveOutcome | null
  /** 还能取回的作品，选好文件夹后自动取。 */
  readonly waitingWorks: number
  /** 结果不明的作品。只提示核对用量记录，不给「重试」。 */
  readonly needsReviewWorks: number
}

export interface StorageFoundFolder {
  readonly foundId: string
  readonly displayLocation: string
  readonly works: number
}

export interface StorageChooseFolderInput {
  readonly placeId: string
  readonly syncedConfirmed?: boolean
}

export type StorageDomainEvent =
  | { readonly type: 'storage-changed'; readonly snapshot: StorageSnapshot }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

export interface StorageDomainService {
  getState(): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  /** 找不到文件夹时再看一次，例如客户把它放回原处以后。 */
  recheck(): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  /** 推荐的位置，第一个最合适。空的就只给「选择其他位置」。 */
  listPlaces(): Promise<UiResult<readonly StoragePlace[], StorageErrorCode>>
  /** 弹系统的选文件夹窗口。客户取消时 data 是 null。 */
  browseForPlace(): Promise<UiResult<StoragePlace | null, StorageErrorCode>>
  /** 没选过时直接用上；已经有了就开始搬家，立刻返回，进度和结果走事件。旧文件夹始终保留。 */
  chooseFolder(input: StorageChooseFolderInput): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  continueMove(): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  /** 正在搬或停在一半都能取消，回到原来的文件夹。 */
  cancelMove(): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  /** 弹系统的选文件夹窗口，只核对、不改动。客户取消时 data 是 null。 */
  browseForExistingFolder(): Promise<UiResult<StorageFoundFolder | null, StorageErrorCode>>
  /** 客户看过 works 数量、点了确认后调。 */
  useExistingFolder(input: { readonly foundId: string }): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  openFolder(): Promise<UiResult<null, StorageErrorCode>>
  subscribe(listener: (event: StorageDomainEvent) => void): () => void
}
