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
  | 'running-tasks'
  | 'orders'
  | 'usage'
  | 'recharge'
  | 'subscription'
  | 'history'
  | 'new-conversation'
  | 'image-generation'
  | 'assets'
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
  /** 检测修复里对应的那一项。这台电脑上正好有这个毛病时，直接给“立即修复”。 */
  readonly issueId?: string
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

export interface HelpService {
  readonly id: string
  readonly label: string
  readonly state: 'normal' | 'slow' | 'maintenance'
}

export interface HelpServiceStatus {
  readonly services: ReadonlyArray<HelpService>
  readonly updatedLabel?: string
  /** 分不出各项时只写这一句，不列各项。 */
  readonly note?: string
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
  onCaptureScreenshot?(): MaybePromise<SupportCaptured | HostActionFailure>
  onCopyMessage(message: SupportMessage): MaybePromise<SupportCopied | HostActionFailure>
  onCopyAccount?(text: string): MaybePromise<HostActionResult>
  onOpenConversation(): MaybePromise<HostActionResult>
  /** unsent 是写了东西还没复制就关掉：外面提示一句“内容已保留”，给个“继续编辑”。 */
  onClose(unsent: boolean): void
  onNotify(toast: ToastMessage): void
}
