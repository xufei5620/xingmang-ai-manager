import type {
  CompanionAiFamily,
  CompanionAvatar,
  CompanionDetail,
  CompanionDraft,
  CompanionOverview,
  CompanionSchedule,
} from '../../../core/companion-contract'
import type { ReactNode } from 'react'
import type { BackTarget } from '../../ui/BackButton'
import type { BotTone } from './bot-state'
import type { QuestionAnswer } from './question-state'

/** 邮件助手由“邮件汇报”自己管，这里只放一个入口。没连接邮箱时不传。 */
export interface MailBot {
  readonly name: string
  readonly tone: BotTone
  readonly statusLabel: string
  readonly attentionText: string | null
  /** 今天运行过才有。 */
  readonly lastRun: { readonly startedAt: string; readonly summary: string } | null
}

export type BotsView =
  | { readonly page: 'overview' }
  | { readonly page: 'create'; readonly draft: CompanionDraft | null }
  | { readonly page: 'detail'; readonly bot: CompanionDetail }

export interface SettingsChange {
  readonly schedule?: CompanionSchedule
  readonly ai?: CompanionAiFamily
  readonly folderAllowed?: boolean
  readonly webAllowed?: boolean
  readonly removeSiteId?: string
  readonly addSite?: string
}

export interface DraftChange extends SettingsChange {
  readonly name?: string
  readonly avatar?: CompanionAvatar
  readonly description?: string
  readonly selectedFileIds?: ReadonlyArray<string>
}

export interface NewsChange {
  readonly topics?: ReadonlyArray<string>
  readonly recommendedSourcesEnabled?: boolean
  readonly removeSiteId?: string
  readonly addSite?: string
}

export type SuggestedKind = CompanionOverview['suggestedKinds'][number]

export interface BotsActions {
  onOpenOverview(): void
  onOpenBot(companionId: string): void
  onOpenMail(): void
  onCreate(): void
  /** 点推荐里的那几个：还没有就加上，再打开它。邮件的去连接邮箱。 */
  onAddSuggested(kind: SuggestedKind): void
  onChangeStartAtLogin(enabled: boolean): void
  onRecharge(): void

  onDescribe(request: string): void
  onChangeDraft(change: DraftChange): void
  onChooseDraftFolder(): void
  onTryDraft(feedback?: string): void
  onEnableDraft(): void
  onOpenDraftOutput(fileId: string): void
  onPrintDraft(): void

  onRun(companionId: string): void
  onContinue(companionId: string): void
  onStop(companionId: string): void
  onPause(companionId: string): void
  onResume(companionId: string): void
  onRemove(companionId: string): void
  onChangeSettings(companionId: string, change: SettingsChange): void
  onSaveMemory(companionId: string, text: string, memoryId?: string): void
  onRemoveMemory(companionId: string, memoryId: string): void
  onAnswer(companionId: string, answer: QuestionAnswer): void
  onDecideNewFiles(companionId: string, decision: 'allow' | 'ignore'): void
  onOpenOutput(companionId: string, fileId?: string): void
  onPrint(companionId: string): void

  onChangeNews(companionId: string, change: NewsChange): void
  onReduceNews(companionId: string, itemId: string, reduced: boolean): void
  onOpenNewsSource(companionId: string, itemId: string): void

  onChooseTidyFolder(companionId: string, place: 'downloads' | 'desktop' | 'other'): void
  onMoveTidyFile(companionId: string, fileId: string, targetFolderId: string | null): void
  onRenameTidyFolder(companionId: string, folderId: string, name: string): void
  onConfirmTidy(companionId: string): void
  /** 接着做没做成的那些，不再用 AI。 */
  onContinueTidy(companionId: string): void
  onRestoreTidy(companionId: string): void
  onOpenTidyFolder(companionId: string, folderId?: string): void
  /** 界面自己发现的小问题，例如网址写得不对。 */
  onNotify(message: string): void
}

export interface BotsPageProps {
  readonly view: BotsView
  readonly overview: CompanionOverview
  readonly mail: MailBot | null
  readonly now: Date
  /** 刚建好的那一个，第一次出现时飞到树枝上。 */
  readonly newCompanionId?: string
  /** 语音按钮跟首页输入框共用一个，由外面传进来。 */
  readonly voiceButton?: ReactNode
  readonly back: BackTarget
  readonly actions: BotsActions
}
