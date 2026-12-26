import type { BackTarget } from '../../ui/BackButton'
import type { ToastMessage } from '../../ui/Toast'
import type { HostActionFailure, HostActionResult, HostActionSuccess, MaybePromise } from '../shared/host-action'
import type { LoadState } from '../shared/load-state'

export type LogLevel = 'error' | 'warning' | 'info'

export interface LogSource {
  readonly id: string
  readonly label: string
}

export interface LogEntry {
  readonly id: string
  readonly timeLabel: string
  readonly level: LogLevel
  readonly sourceId: string
  /** 给客户看的一句话。主程序那边已经去掉密钥和个人路径。 */
  readonly message: string
  /** 点开以后的几行细节，同样去掉过。没有就不能点开。 */
  readonly detail?: string
}

export interface LogExported extends HostActionSuccess {
  /** 实际写进文件的条数。 */
  readonly count: number
  /** 存到哪里，例如“下载”。 */
  readonly folderLabel: string
}

export interface LogsPageProps {
  readonly back?: BackTarget
  readonly sessionRevision: number
  readonly sources: ReadonlyArray<LogSource>
  /** 新的在前。页面有几条画几条，条数由主程序限住。 */
  readonly entries: LoadState<ReadonlyArray<LogEntry>>
  onReload(): void
  onOpenFolder?(): MaybePromise<HostActionResult>
  /** 只导出画面上筛出来的这几条。 */
  onExport?(entryIds: ReadonlyArray<string>): MaybePromise<LogExported | HostActionFailure>
  /** 打开刚导出的文件。 */
  onOpenExported?(): MaybePromise<HostActionResult>
  onCopy(text: string, entryId: string): MaybePromise<HostActionResult>
  onNotify(toast: ToastMessage): void
}
