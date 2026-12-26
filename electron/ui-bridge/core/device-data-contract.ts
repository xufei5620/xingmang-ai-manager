// 不要改这里。这一份抄自 xingmang/core/device-data-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

export type UiStoragePartId = 'works' | 'conversations' | 'reclaimable'

export interface UiStoragePart {
  readonly part: UiStoragePartId
  /** 大约多少字节；读不了那个文件夹是 null。 */
  readonly bytes: number | null
}

export interface UiStorageUsage {
  readonly parts: ReadonlyArray<UiStoragePart>
}

export interface UiToolBackup {
  readonly backupId: string
  readonly providerId: string
  readonly reason: 'manual' | 'before-change' | 'before-restore'
  readonly createdAt: string
  /** 备份里的接入密钥属于谁：当前账号、别的账号、备份里没有，或者说不准。 */
  readonly owner: 'current' | 'other' | 'none' | 'unknown'
  /** `other` 而且记得是哪个账号时给。 */
  readonly ownerName: string | null
}

export interface UiToolBackupList {
  /** 新的在前。 */
  readonly backups: ReadonlyArray<UiToolBackup>
  /** 最多保留多少份，再多就从最旧的删起。 */
  readonly limit: number
}

export type UiDeviceDataErrorCode =
  | 'UNAVAILABLE'
  /** 有工具正在安装，或者文件正被占用。 */
  | 'BUSY'
  | 'NOTHING_TO_BACK_UP'
  | 'BACKUP_FAILED'
  | 'RESTORE_FAILED'
  /** 不是当前账号的，或者说不准是谁的，要先提醒客户用量会计入别处。还没动手。 */
  | 'OTHER_OWNER'

export interface UiBackupsChangedEvent {
  readonly type: 'backups-changed'
}

/** 本机的占用空间、工具配置备份和运行日志。跟哪个账号登录没有关系，不返回任何本机路径。 */
export interface DeviceDataDomainService {
  getStorageUsage(): Promise<UiResult<UiStorageUsage, UiDeviceDataErrorCode>>
  /** 只清能重新生成、重新下载的，不碰对话、作品和备份。 */
  cleanUp(): Promise<UiResult<{ readonly freedBytes: number }, UiDeviceDataErrorCode>>
  listBackups(): Promise<UiResult<UiToolBackupList, UiDeviceDataErrorCode>>
  /** 每个配置过的工具各备份一份。 */
  createBackup(): Promise<UiResult<{ readonly created: number }, UiDeviceDataErrorCode>>
  /** 还原之前先把现在的配置备份一份。提醒过客户归属以后才带 `acceptOtherOwner: true`。 */
  restoreBackup(input: { readonly backupId: string; readonly acceptOtherOwner: boolean }): Promise<UiResult<{ readonly providerId: string }, UiDeviceDataErrorCode>>
  /** 在系统的文件管理器里打开运行日志。 */
  openLogs(): Promise<UiResult<{ readonly opened: true }, UiDeviceDataErrorCode>>
  /** 随软件带的第三方许可清单，原文。没打包时没有这份文件，回 UNAVAILABLE。 */
  readLicenses(): Promise<UiResult<{ readonly text: string }, UiDeviceDataErrorCode>>
  subscribe(listener: (event: UiBackupsChangedEvent) => void): UiUnsubscribe
}
