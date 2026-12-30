import type { BackTarget } from '../../ui/BackButton'
import type { ToastMessage } from '../../ui/Toast'
import type { HostActionFailure, HostActionResult, MaybePromise } from '../shared/host-action'

export interface DiagnosisIssue {
  readonly id: string
  /** 毛病本身，例如“Codex 的 API Key 已失效”。 */
  readonly title: string
  /** 会怎么修；不能自动修的写客户自己要做什么。 */
  readonly remedy: string
  /** 不能自动修的不给“修复”按钮。 */
  readonly fixable: boolean
  /** 修好以后怎么说，例如“Codex 已重新配置”。 */
  readonly fixedLabel: string
  /** 客户搜索问题时可能会打的字，用来对上这一项。 */
  readonly keywords: ReadonlyArray<string>
}

export interface DiagnosisFixedItem {
  readonly id: string
  readonly label: string
  /** 改回去的办法没有了（备份已清掉）就不给“撤销”。 */
  readonly undoable: boolean
}

export type DiagnosisOptionalStatus =
  | { readonly kind: 'missing' }
  /** 还不知道进度时传 null，只写“正在安装”，不写 0%。 */
  | { readonly kind: 'installing'; readonly percent: number | null }
  | { readonly kind: 'installed' }

export interface DiagnosisOptionalItem {
  readonly id: string
  readonly name: string
  readonly status: DiagnosisOptionalStatus
}

export interface DiagnosisHealthyItem {
  readonly id: string
  readonly name: string
  readonly detail: string
}

export type DiagnosisRun =
  /** 打开软件以后还没检测过。 */
  | { readonly status: 'idle' }
  | { readonly status: 'running'; readonly completed: number; readonly total: number; readonly currentName: string }
  /** 客户点了停止，只查了前面几项。 */
  | { readonly status: 'stopped'; readonly completed: number; readonly total: number }
  | { readonly status: 'failed'; readonly message?: string }
  | { readonly status: 'done'; readonly total: number; readonly finishedLabel: string }

export interface DiagnosisExport {
  readonly ok: true
  readonly folderLabel: string
  /** 只定位这一次导出的文件，页面不接收路径。 */
  openFolder(): MaybePromise<HostActionResult>
}

export interface DiagnosisPageProps {
  readonly back?: BackTarget
  /** 跟接口里的同名字段一个意思。变了（换账号）就不再管之前没做完的动作。 */
  readonly sessionRevision: number
  readonly run: DiagnosisRun
  /** 检测中传已经查出来的几项。 */
  readonly issues: ReadonlyArray<DiagnosisIssue>
  readonly fixed: ReadonlyArray<DiagnosisFixedItem>
  readonly optional: ReadonlyArray<DiagnosisOptionalItem>
  readonly healthy: ReadonlyArray<DiagnosisHealthyItem>
  onStart(): MaybePromise<HostActionResult>
  onStop(): MaybePromise<HostActionResult>
  /** 修好并且重新查过没有问题才算成功。成功后由主程序把这一项从 issues 挪到 fixed。 */
  onFix(issueId: string): MaybePromise<HostActionResult>
  /** 修复途中登录状态变化、原检测结果被清空时返回 false。 */
  isCheckCurrent?(): boolean
  onUndo(issueId: string): MaybePromise<HostActionResult>
  /** 装完才返回，装的过程里进度从 optional 传进来。 */
  onInstall(itemId: string): MaybePromise<HostActionResult>
  onOpenLogs?(): void
  /** 导出给客服排查用的诊断包。没有这个能力就不传。 */
  onExportBundle?(): MaybePromise<DiagnosisExport | HostActionFailure>
  onContactSupport?(): void
  onNotify(toast: ToastMessage): void
}
