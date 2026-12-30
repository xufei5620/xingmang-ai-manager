// 不要改这里。这一份抄自 xingmang/core/updates-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

export type UiUpdateState =
  /** 启动时或更新被撤回后，没有可据以判断是否最新的检查结果。 */
  | { readonly status: 'idle' }
  | { readonly status: 'current' }
  | { readonly status: 'checking' }
  | { readonly status: 'check-failed'; readonly message: string }
  | { readonly status: 'available'; readonly version: string }
  | {
      readonly status: 'downloading'
      readonly version: string
      readonly percent: number
      readonly transferredBytes: number
      readonly totalBytes: number
      /** 刚开始下、还算不出来时是 null。 */
      readonly bytesPerSecond: number | null
    }
  | { readonly status: 'ready'; readonly version: string }
  /** 查到或已下载的版本过低。交给系统后暂时不能换包时，显示 blockedMessage，不给重新检查入口。 */
  | { readonly status: 'outdated'; readonly version: string; readonly blockedMessage?: string }
  /** 没写哪一步的是下载。只能手动安装时保留提示，不提供重试。 */
  | { readonly status: 'failed'; readonly version: string; readonly message: string; readonly failedStep?: 'install'; readonly manualInstallOnly?: boolean; readonly canOpenDownloadPage?: boolean }

export interface UiReleaseNote {
  readonly version: string
  readonly changes: ReadonlyArray<string>
}

export interface UiUpdateSnapshot {
  readonly state: UiUpdateState
  readonly currentVersion: string
  /** 新版本在前，当前版本在后。没有说明的不列。 */
  readonly releases: ReadonlyArray<UiReleaseNote>
  /** 这一版已经停用，不更新不能继续用。 */
  readonly required: boolean
  /** 自动检查可能隐藏了退回前的版本，不能称当前版本为最新版。 */
  readonly pausedAfterRollback?: boolean
  /** 记录读不准时只说明暂停，不断言发生过退回。 */
  readonly rollbackRecordUnreadable?: boolean
  /** 装更新要客户自己在系统的安装窗口里点一下，不会自动重开。 */
  readonly needsSystemInstaller: boolean
  /** 装之前要先告诉客户的一句，例如 Mac 重开时会弹系统密码框。没有就是 null。 */
  readonly installNote: string | null
  /** Mac 手动卸载前，主进程能否单独收回命令行提醒和状态行。 */
  readonly canRemoveCliHooks?: boolean
}

export type UiUpdateErrorCode = 'NOT_READY' | 'FAILED'

export interface UiUpdateChangedEvent {
  readonly type: 'update-changed'
  readonly snapshot: UiUpdateSnapshot
  /** 确认期间换了安装包。只提醒这一次，重新打开更新页不再提示。 */
  readonly installChangedFrom?: string
}

export interface UpdatesDomainService {
  getState(): Promise<UiResult<UiUpdateSnapshot, UiUpdateErrorCode>>
  /** 三个都是先回“开始了”，结果走事件。 */
  check(): Promise<UiResult<{ readonly started: true }, UiUpdateErrorCode>>
  download(): Promise<UiResult<{ readonly started: true }, UiUpdateErrorCode>>
  /** 只安装客户点击的那一版。有没做完的活，主进程会先问客户一句。 */
  install(input: { readonly version: string }): Promise<UiResult<{ readonly started: true }, UiUpdateErrorCode>>
  /** Windows 拦下自动安装或 Mac 拒绝签名后可用。主进程按安装包选站，界面不传网址。 */
  openDownloadPage(): Promise<UiResult<{ readonly opened: true }, UiUpdateErrorCode>>
  /** 不收路径、不移走程序。成功表示要收回的设置都已处理完。 */
  removeCliHooks(): Promise<UiResult<{ readonly removed: true }, UiUpdateErrorCode>>
  subscribe(listener: (event: UiUpdateChangedEvent) => void): UiUnsubscribe
}
