// 不要改这里。这一份抄自 xingmang/core/storage-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiAccountLease, UiResult, UiUnsubscribe } from './common'

export type StorageErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  /** 选的位置已经过期，重新读一次列表。 */
  | 'PLACE_NOT_FOUND'
  /** 这个位置会被别的软件同步，要客户明确同意后带 syncedConfirmed 再调一次。 */
  | 'SYNC_CONFIRMATION_REQUIRED'
  /** 原来的文件夹找不到，要换新位置继续用。跟客户确认两次「原来的盘不在了」，再带 lostConfirmed 调一次。 */
  | 'LOST_CONFIRMATION_REQUIRED'
  | 'MOVE_IN_PROGRESS'
  | 'NOTHING_TO_CONTINUE'
  /** 位置不合要求、空间不够、文件夹不对等，原因直接显示 customerMessage。 */
  | 'FOLDER_REJECTED'
  | 'SERVER_ERROR'

export const STORAGE_FOLDER_STATES = [
  /** 登录后还在核对，或有旧任务没停下，稍后自动再试。 */
  'checking',
  /** 作品记录读不出来，什么都没改。给「重新检查」，后台也会隔几分钟自己再试。 */
  'check-failed',
  /** 没有自动建。earlierFolder 有值时先问要不要接着用它；另给「选择位置」和「找回原文件夹」。 */
  'missing',
  'ready',
  /** 选过，但现在找不到。给「重新检查」和「找回原文件夹」，再给一个不显眼的「原来的盘不在了，换新位置」。 */
  'unavailable',
  'moving',
  /** 上次搬到一半停了。给「继续」和「取消」。 */
  'move-paused',
] as const

export type StorageFolderState = (typeof STORAGE_FOLDER_STATES)[number]

export interface StoragePlace {
  readonly placeId: string
  /** 由主进程按实际目录判断，显示名相同的两个目录可能不是同一个。 */
  readonly current?: boolean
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
  /** 有值时是因为有作品被别的软件改过才停下。客户确认「按现在的样子搬」后，用它带 changedConfirmed 调 chooseFolder。 */
  readonly changedWorkPlaceId: string | null
}

export interface StorageFoundFolder {
  readonly foundId: string
  readonly displayLocation: string
  readonly works: number
  /** 里面有几个画布。没数出来是 null，不能写成没有。 */
  readonly boards: number | null
  /** 大于 0 时这是一份比较旧的（例如以前的备份），少这么多件后来的作品。先告诉客户，点了确认再用。 */
  readonly missingWorks: number
}

export interface StorageSnapshot {
  readonly sessionRevision: number
  readonly state: StorageFolderState
  readonly displayLocation: string | null
  /** 只在 unavailable 时会大于 0：原位置有一份旧的，少这么多件后来的作品，所以没有自动用。 */
  readonly missingWorks: number
  /** 这次登录时自动建好的。提示一次「作品存放在这里，可以更换」，不用客户选了才能用。 */
  readonly createdByDefault: boolean
  /** 重装以后在硬盘上看到的、这个账号以前的文件夹。客户点了确认，拿 foundId 调 useExistingFolder。
   * 只找得到默认位置的，旁边要写「如果后来换过文件夹，请选后来那个」。选错了以后也还能再找回后来那个。 */
  readonly earlierFolder: StorageFoundFolder | null
  readonly progress: StorageMoveProgress | null
  readonly lastMove: StorageMoveOutcome | null
  /** 还能取回的作品，选好文件夹后自动取。 */
  readonly waitingWorks: number
  /** 只算本次登录新找回并且已经存好的旧作品。 */
  readonly recoveredWorks?: number
  /** 结果不明的作品。只提示核对用量记录，不给「重试」。 */
  readonly needsReviewWorks: number
}

export interface StorageChooseFolderInput {
  readonly placeId: string
  readonly syncedConfirmed?: boolean
  readonly lostConfirmed?: boolean
  readonly changedConfirmed?: boolean
}

export type StorageDomainEvent =
  | { readonly type: 'storage-changed'; readonly sessionRevision: number; readonly snapshot: StorageSnapshot }
  | { readonly type: 'account-scope-reset'; readonly sessionRevision: number; readonly lease: UiAccountLease | null }

export interface StorageCopyCleanup {
  readonly freedBytes: number
  /** 核对或删除失败时才有。大小是清理前估算的，不含确认过内容不同的文件。 */
  readonly remaining?: { readonly count: number; readonly bytes: number }
}

export interface StorageDomainService {
  getState(): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  /** 找不到文件夹时再看一次，例如客户把它放回原处以后。 */
  recheck(): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  /** 推荐的位置，第一个最合适。空的就只给「选择其他位置」。 */
  listPlaces(): Promise<UiResult<readonly StoragePlace[], StorageErrorCode>>
  /** 弹系统的选文件夹窗口。客户取消时 data 是 null。 */
  browseForPlace(): Promise<UiResult<StoragePlace | null, StorageErrorCode>>
  /**
   * 没选过时直接用上；已经有了就开始搬家，立刻返回，进度和结果走事件。旧文件夹始终保留。
   * 原来的找不到、客户确认不在了时，换到新位置继续用；旧位置仍记着，接回来作品照样能看。
   */
  chooseFolder(input: StorageChooseFolderInput): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  continueMove(): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  /** 正在搬或停在一半都能取消，回到原来的文件夹。 */
  cancelMove(): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  /** 弹系统的选文件夹窗口，只核对、不改动。客户取消时 data 是 null。 */
  browseForExistingFolder(): Promise<UiResult<StorageFoundFolder | null, StorageErrorCode>>
  /** 客户看过 works 数量、点了确认后调。 */
  useExistingFolder(input: { readonly foundId: string }): Promise<UiResult<StorageSnapshot, StorageErrorCode>>
  /** 来回换文件夹留下的、现在的文件夹里也有的旧副本占多少。只看名字和大小，不改动。 */
  measureOlderCopies(): Promise<UiResult<{ readonly bytes: number }, StorageErrorCode>>
  /** 客户点头后调。逐个读过、内容完全相同才删旧的那份，不一样的都留着。 */
  removeOlderCopies(): Promise<UiResult<StorageCopyCleanup, StorageErrorCode>>
  openFolder(): Promise<UiResult<null, StorageErrorCode>>
  subscribe(listener: (event: StorageDomainEvent) => void): UiUnsubscribe
}
