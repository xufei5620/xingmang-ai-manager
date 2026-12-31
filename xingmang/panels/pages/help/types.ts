import type { BackTarget } from '../../ui/BackButton'
import type { IconName } from '../../ui/Icon'
import type { ToastMessage } from '../../ui/Toast'
import type { DiagnosisFixedItem, DiagnosisIssue } from '../diagnosis/types'
import type { HostActionFailure, HostActionResult, HostActionSuccess, MaybePromise } from '../shared/host-action'
import type { LoadState } from '../shared/load-state'

/** 解决步骤里的按钮能去的地方，由主程序那一层换成具体页面。 */
export type HelpTarget =
  | 'agents'
  | 'network-settings'
  | 'diagnosis'
  | 'updates'
  | 'orders'
  | 'usage'
  | 'recharge'
  | 'subscription'
  | 'history'
  | 'new-conversation'
  | 'canvas'
  | 'apps'
  | 'support'

export interface HelpCategory {
  readonly id: string
  readonly icon: IconName
  readonly label: string
}

export interface HelpStep {
  readonly text: string
  readonly action?: { readonly label: string; readonly target: HelpTarget }
}

export interface HelpArticle {
  readonly id: string
  readonly categoryId: string
  readonly title: string
  /** 客户可能会打的别的说法，用空格隔开，只用来搜索。 */
  readonly keywords: string
  readonly steps: ReadonlyArray<HelpStep>
  /** 同一现象可能有几个原因，检测到的未处理项优先于已经修好的项。 */
  readonly issueIds?: readonly string[]
  /** 从这一篇去找客服时归到哪一类，不写是“问题反馈”。 */
  readonly supportTopic?: SupportTopic
}

export interface HelpContent {
  readonly categories: ReadonlyArray<HelpCategory>
  readonly articles: ReadonlyArray<HelpArticle>
}

/** 搜索词和分类由外面存着，从一篇步骤退回来时还在。 */
export interface HelpView {
  readonly query: string
  /** null 是全部。 */
  readonly categoryId: string | null
}

export type DiagnosisSummary =
  | { readonly status: 'idle' | 'running' | 'failed' }
  | { readonly status: 'done'; readonly issues: ReadonlyArray<DiagnosisIssue>; readonly fixed: ReadonlyArray<DiagnosisFixedItem> }

/** 只读得到有没有在维护，分不出各项服务，所以不写“全部正常”。 */
export interface HelpServiceStatus {
  readonly maintenance: boolean
  readonly updatedLabel?: string
}

export type SupportTopic = 'problem' | 'billing' | 'suggestion'

/** 从哪里点的“联系客服”，就先写上是哪件事。 */
export interface SupportRequest {
  readonly topic: SupportTopic
  readonly text: string
}

export interface HelpPageProps extends HelpContent {
  readonly back?: BackTarget
  readonly sessionRevision: number
  readonly view: HelpView
  readonly diagnosis: DiagnosisSummary
  readonly services: LoadState<HelpServiceStatus>
  /** 微信客服二维码。没有就不画。 */
  readonly supportQrUrl?: string
  onViewChange(change: Partial<HelpView>): void
  /** 打开检测修复，不重新检测。 */
  onOpenDiagnosis(): void
  /** 打开检测修复，并且马上开始检测。 */
  onStartDiagnosis(): void
  onFixIssue(issueId: string): MaybePromise<HostActionResult>
  onReloadServices(): void
  onOpenArticle(articleId: string): void
  onContactSupport(request: SupportRequest): void
  onOpenSupportInBrowser?(): MaybePromise<HostActionResult>
  onOpenLogs?(): void
  onOpenTerms?(): void
  onOpenPrivacy?(): void
  onOpenReleaseNotes?(): void
  onNotify(toast: ToastMessage): void
}

export interface HelpArticlePageProps extends HelpContent {
  readonly back?: BackTarget
  readonly sessionRevision: number
  readonly articleId: string
  readonly diagnosis: DiagnosisSummary
  /** 客户说过“已解决”的几篇，再打开时还记得。 */
  readonly solvedArticleIds: ReadonlyArray<string>
  onOpenArticle(articleId: string): void
  onOpenTarget(target: HelpTarget, articleId: string): void
  onOpenDiagnosis(): void
  onFixIssue(issueId: string): MaybePromise<HostActionResult>
  /** 不给就不问“是否已解决”。 */
  onMarkSolved?(articleId: string): MaybePromise<HostActionResult>
  onContactSupport(request: SupportRequest): void
  onNotify(toast: ToastMessage): void
}

export interface SupportScreenshot {
  readonly id: string
  readonly url: string
}

export interface SupportDraft extends SupportRequest {
  readonly screenshot?: SupportScreenshot
  readonly includeReport: boolean
}

/** 画面上写的就是会复制出去的：没勾的、没生成出来的都是 null。 */
export interface SupportMessage extends SupportRequest {
  readonly report: string | null
  readonly screenshotId: string | null
}

export interface SupportCopied extends HostActionSuccess {
  /** 截图不是每次都能跟文字一起放进剪贴板，实际放进去了才写 true。 */
  readonly screenshotIncluded: boolean
  /** 主进程已没有这张截图。区别于图片仍在，但系统剪贴板只收了文字。 */
  readonly screenshotMissing?: true
}

export interface SupportCaptured extends HostActionSuccess {
  readonly screenshot: SupportScreenshot
}

export interface SupportDialogProps {
  readonly sessionRevision: number
  /** 草稿由外面存着，写到一半关掉，再打开还在。 */
  readonly draft: SupportDraft
  /** 诊断报告全文，已经去掉密钥和个人路径。没有这个能力就不传。 */
  readonly report?: LoadState<string>
  /** 版本、系统、账号，一行一条。 */
  readonly accountLines: ReadonlyArray<string>
  readonly qrUrl?: string
  onDraftChange(change: Partial<SupportDraft>): void
  onReloadReport?(): void
  /** 按钮截取当前页面，粘贴时只交本次事件携带的图片。 */
  onCaptureScreenshot?(pasted?: Uint8Array): MaybePromise<SupportCaptured | HostActionFailure>
  onCopyMessage(message: SupportMessage): MaybePromise<SupportCopied | HostActionFailure>
  onCopyAccount?(text: string): MaybePromise<HostActionResult>
  onOpenConversation(): MaybePromise<HostActionResult>
  /** 复制和打开对话都不代表已经发出，只有客户自己知道。 */
  onSent?(): void
  /** unsent 是写了东西还没复制就关掉：外面提示一句“内容已保留”，给个“继续编辑”。 */
  onClose(unsent: boolean): void
  onNotify(toast: ToastMessage): void
}
