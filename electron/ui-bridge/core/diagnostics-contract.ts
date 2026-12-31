// 不要改这里。这一份抄自 xingmang/core/diagnostics-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

// 帮助、检测修复、运行日志、联系客服共用的接口。只有本机草稿要登录。
// 诊断和日志由主进程去掉密钥、个人目录和本机用户名。草稿是当前客户自己写的原文。

export type DiagnosticsCheckRun =
  /** 打开软件以后还没检测过。 */
  | { readonly status: 'idle' }
  | { readonly status: 'running'; readonly completed: number; readonly total: number; readonly currentName: string }
  | { readonly status: 'stopped'; readonly completed: number; readonly total: number }
  | { readonly status: 'failed' }
  | { readonly status: 'done'; readonly total: number; readonly finishedAt: string }

export interface DiagnosticsCheckIssue {
  readonly id: string
  readonly title: string
  readonly remedy: string
  /** 不能自动修的，`remedy` 写的是客户自己要做什么。 */
  readonly fixable: boolean
  readonly fixedLabel: string
  readonly keywords: readonly string[]
}

export interface DiagnosticsFixedItem {
  readonly id: string
  readonly label: string
  readonly undoable: boolean
}

export interface DiagnosticsOptionalItem {
  readonly id: string
  readonly name: string
  readonly status:
    | { readonly kind: 'missing' }
    | { readonly kind: 'installing'; readonly percent: number | null }
    | { readonly kind: 'installed' }
}

export interface DiagnosticsHealthyItem {
  readonly id: string
  readonly name: string
  readonly detail: string
}

export interface DiagnosticsCheckState {
  /** 每变一次加一。先到的旧状态不会盖掉新的。 */
  readonly revision: number
  readonly run: DiagnosticsCheckRun
  readonly issues: readonly DiagnosticsCheckIssue[]
  readonly fixed: readonly DiagnosticsFixedItem[]
  readonly optional: readonly DiagnosticsOptionalItem[]
  readonly healthy: readonly DiagnosticsHealthyItem[]
}

/** 修复、撤销、安装可能要好几分钟，先回这个编号，做完另发 `action-settled`。 */
export interface DiagnosticsActionStarted {
  readonly actionId: string
}

export type DiagnosticsLogSourceId = 'tools' | 'chat' | 'network' | 'account' | 'install'

export interface DiagnosticsLogEntry {
  readonly id: string
  readonly at: string
  readonly level: 'error' | 'warning' | 'info'
  readonly sourceId: DiagnosticsLogSourceId
  readonly message: string
  readonly detail?: string
}

export interface DiagnosticsExported {
  /** 只能拿来打开这次导出的文件。文件在哪不告诉界面。 */
  readonly exportId: string
  readonly count: number
  readonly folderLabel: string
}

export interface DiagnosticsServiceStatus {
  /** 只读得到有没有发维护通知。false 是“没在维护”，不等于各项服务都正常。 */
  readonly maintenance: boolean
  readonly checkedAt: string
}

export interface DiagnosticsSupportInfo {
  /** 复制的时候交回来：复制出去的就是界面上预览过的那一份。 */
  readonly reportId: string
  readonly report: string
  /** 重新登录后主进程可能已清掉原图。这里只告诉界面是否还在。 */
  readonly screenshotAvailable?: boolean
}

export interface DiagnosticsSupportContact {
  /** 版本、系统、账号，一行一条。 */
  readonly accountLines: readonly string[]
  /** 客服二维码，data: 图片。 */
  readonly qrDataUrl: string | null
}

export interface DiagnosticsScreenshot {
  readonly screenshotId: string
  readonly dataUrl: string
}

/** 客服截图仅在内存中留一份，粘贴原图和转换后的 PNG 都受此限制。 */
export const SUPPORT_SCREENSHOT_MAX_BYTES = 20 * 1024 * 1024

export type DiagnosticsSupportTopic = 'problem' | 'billing' | 'suggestion'

/** 不存截图和报告。空文字表示清掉原来的存档。 */
export interface DiagnosticsSupportDraft {
  readonly topic: DiagnosticsSupportTopic
  readonly text: string
  readonly includeReport: boolean
}

export interface DiagnosticsCopySupportInput {
  readonly topic: DiagnosticsSupportTopic
  readonly text: string
  readonly reportId: string | null
  readonly screenshotId: string | null
}

export type DiagnosticsLink = 'support' | 'terms' | 'privacy'

export type DiagnosticsErrorCode =
  | 'BUSY'
  | 'NOT_FOUND'
  | 'READ_FAILED'
  | 'WRITE_FAILED'
  | 'OPEN_FAILED'

export type DiagnosticsDomainEvent =
  | { readonly type: 'check-changed'; readonly state: DiagnosticsCheckState }
  | {
      readonly type: 'action-settled'
      readonly actionId: string
      readonly ok: boolean
      /** 客户自己在系统窗口里点了取消，什么都没做。 */
      readonly canceled?: true
      readonly customerMessage?: string
    }

export interface DiagnosticsDomainService {
  getCheckState(): Promise<UiResult<DiagnosticsCheckState, DiagnosticsErrorCode>>
  startCheck(): Promise<UiResult<{ readonly started: true }, DiagnosticsErrorCode>>
  stopCheck(): Promise<UiResult<{ readonly stopped: true }, DiagnosticsErrorCode>>
  /** 修好并且重新查过没有问题，`action-settled` 才是成功。 */
  fixIssue(input: { readonly issueId: string }): Promise<UiResult<DiagnosticsActionStarted, DiagnosticsErrorCode>>
  undoFix(input: { readonly issueId: string }): Promise<UiResult<DiagnosticsActionStarted, DiagnosticsErrorCode>>
  installOptional(input: { readonly itemId: string }): Promise<UiResult<DiagnosticsActionStarted, DiagnosticsErrorCode>>
  /** 新的在前。 */
  listLogs(): Promise<UiResult<readonly DiagnosticsLogEntry[], DiagnosticsErrorCode>>
  openLogFolder(): Promise<UiResult<{ readonly opened: true }, DiagnosticsErrorCode>>
  exportLogs(input: { readonly entryIds: readonly string[] }): Promise<UiResult<DiagnosticsExported, DiagnosticsErrorCode>>
  /** 诊断包：给客服排查用的压缩包，不含密钥、聊天内容、截图和本机用户名。 */
  exportBundle(): Promise<UiResult<DiagnosticsExported, DiagnosticsErrorCode>>
  revealExport(input: { readonly exportId: string }): Promise<UiResult<{ readonly opened: true }, DiagnosticsErrorCode>>
  getServiceStatus(): Promise<UiResult<DiagnosticsServiceStatus, DiagnosticsErrorCode>>
  getSupportContact(): Promise<UiResult<DiagnosticsSupportContact, DiagnosticsErrorCode>>
  getSupportDraft(): Promise<UiResult<DiagnosticsSupportDraft | null, DiagnosticsErrorCode>>
  saveSupportDraft(input: DiagnosticsSupportDraft): Promise<UiResult<{ readonly saved: true }, DiagnosticsErrorCode>>
  createSupportReport(): Promise<UiResult<DiagnosticsSupportInfo, DiagnosticsErrorCode>>
  captureWindow(): Promise<UiResult<DiagnosticsScreenshot, DiagnosticsErrorCode>>
  attachSupportScreenshot(input: { readonly bytes: Uint8Array }): Promise<UiResult<DiagnosticsScreenshot, DiagnosticsErrorCode>>
  /** 只释放指定的原图。已清除或已换图时返回 released: false。 */
  releaseSupportScreenshot(input: { readonly screenshotId: string }): Promise<UiResult<{ readonly released: boolean }, DiagnosticsErrorCode>>
  copySupportMessage(input: DiagnosticsCopySupportInput): Promise<UiResult<{ readonly screenshotIncluded: boolean; readonly screenshotMissing?: true }, DiagnosticsErrorCode>>
  /** 复制一条日志。内容由主进程写，跟导出的一样不带聊天内容。 */
  copyLog(input: { readonly entryId: string }): Promise<UiResult<{ readonly copied: true }, DiagnosticsErrorCode>>
  copyText(input: { readonly text: string }): Promise<UiResult<{ readonly copied: true }, DiagnosticsErrorCode>>
  openLink(input: { readonly link: DiagnosticsLink }): Promise<UiResult<{ readonly opened: true }, DiagnosticsErrorCode>>
  subscribe(listener: (event: DiagnosticsDomainEvent) => void): UiUnsubscribe
}
