import type {
  CompanionAiFamily,
  CompanionAvatar,
  CompanionDetail,
  CompanionDraft,
  CompanionOverview,
  CompanionSchedule,
} from '../../../core/companion-contract'
import type { UiResult } from '../../../core/common'
import type { ReactNode } from 'react'
import type { ToastMessage } from '../../ui/Toast'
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
  /** 一个 Bot 都没有时带上新建到一半的那份，列表上才回得去。 */
  | { readonly page: 'overview'; readonly draft?: CompanionDraft }
  /** 只在刚提交或主动点「重新描述」「停止」时带上原话。 */
  | { readonly page: 'create'; readonly draft: CompanionDraft | null; readonly request?: string }
  | { readonly page: 'detail'; readonly bot: BotDetailView }

export interface SettingsChange {
  readonly schedule?: CompanionSchedule
  readonly scheduleEnabled?: boolean
  readonly ai?: CompanionAiFamily
  readonly chooseFolder?: true
  readonly folderId?: string
  readonly selectedFileIds?: ReadonlyArray<string>
  readonly folderAllowed?: boolean
  readonly webAllowed?: boolean
  readonly removeSiteId?: string
  readonly addSite?: string
}

export interface DraftChange extends Omit<SettingsChange, 'scheduleEnabled' | 'chooseFolder' | 'folderId'> {
  readonly name?: string
  readonly avatar?: CompanionAvatar
  readonly description?: string
}

export interface NewsChange {
  readonly topics?: ReadonlyArray<string>
  readonly recommendedSourcesEnabled?: boolean
  readonly removeSiteId?: string
  readonly addSite?: string
}

export type SuggestedKind = CompanionOverview['suggestedKinds'][number]

/**
 * 动作做完回 true，没成回 false，原因已经提示过客户。没做完之前按钮是灰的。
 * 保存类的也回结果：没存上的，输入框要变回原来的字。
 */
export type ActionResult = Promise<boolean> | void

/** 回执和读回都失败时，只能核对这一次，不能再新增一条。 */
export type MemorySaveResult = boolean | { recheck(): Promise<MemorySaveResult> }

export interface MemoryRetry {
  readonly companionId: string
  readonly memoryId: string
  readonly text: string
  retry(): Promise<boolean>
}

export interface BotDetailView extends CompanionDetail {
  readonly memoryRetries?: readonly MemoryRetry[]
}

export interface BotsActions {
  onOpenOverview(): void
  onOpenBot(companionId: string): ActionResult
  onOpenMail(): void
  onCreate(): void
  /** 打开推荐的 Bot，设置完成才加入“我的 Bot”。邮件的去连接邮箱。 */
  onAddSuggested(kind: SuggestedKind): ActionResult
  onChangeStartAtLogin(enabled: boolean): void
  onRecharge(): void

  /** ai 是上一次没生成成以后，客户亲自换的那一家。 */
  onDescribe(request: string, ai?: CompanionAiFamily): ActionResult
  /** 只在客户改了描述时通知，读回原文不算。 */
  onEditRequest?(): void
  onChangeDraft(change: DraftChange): ActionResult
  /** 不要这张了，从头描述。正在生成配置的也停下。 */
  onDiscardDraft(): ActionResult
  /** 停下试运行，配置留着。 */
  onStopDraft(): ActionResult
  onChooseDraftFolder(): ActionResult
  onTryDraft(feedback?: string): ActionResult
  onEnableDraft(): ActionResult
  onOpenDraftOutput(fileId: string): ActionResult
  onPrintDraft(): ActionResult

  onRun(companionId: string): ActionResult
  onContinue(companionId: string, saveAnswerId?: string): ActionResult
  onStop(companionId: string): ActionResult
  onPause(companionId: string): ActionResult
  onResume(companionId: string): ActionResult
  onRemove(companionId: string): ActionResult
  onChangeSettings(companionId: string, change: SettingsChange): ActionResult
  onSaveMemory(companionId: string, text: string, memoryId?: string): Promise<MemorySaveResult> | void
  onRemoveMemory(companionId: string, memoryId: string): ActionResult
  onAnswer(companionId: string, requestId: string, answer: QuestionAnswer): ActionResult
  onDecideNewFiles(bot: Pick<CompanionDetail, 'companionId' | 'newFiles'>, decision: 'allow' | 'ignore'): ActionResult
  onOpenOutput(companionId: string, fileId?: string): ActionResult
  onPrint(companionId: string, runId: string): ActionResult

  onChangeNews(companionId: string, change: NewsChange): ActionResult
  onReduceNews(companionId: string, itemId: string, reduced: boolean): ActionResult
  onOpenNewsSource(companionId: string, itemId: string): ActionResult

  onChooseTidyFolder(companionId: string, place: 'downloads' | 'desktop' | 'other'): ActionResult
  onMoveTidyFile(companionId: string, fileId: string, targetFolderId: string | null): ActionResult
  onRenameTidyFolder(companionId: string, folderId: string, name: string): ActionResult
  onConfirmTidy(companionId: string): ActionResult
  /** 接着做没做成的那些，不再用 AI。 */
  onContinueTidy(companionId: string, save?: { planId: string; saveRevision: number }): ActionResult
  /** 传 runId 就是还原历史里的那一次。 */
  onRestoreTidy(companionId: string, runId?: string): ActionResult
  onOpenTidyFolder(companionId: string, folderId?: string): ActionResult
  /** 界面自己发现的小问题，例如网址写得不对。 */
  onNotify(message: ToastMessage): void
}

export interface RequestDraft {
  read(): Promise<UiResult<string | null>>
  save(text: string): Promise<UiResult<null>>
  /** 上一页离开时还没写完的那一笔，在这个账号下等它回来。 */
  readonly pending?: { readonly text: string; readonly done: Promise<UiResult<null>> }
  handled(done: Promise<UiResult<null>>): void
  /** 失败已经交给本页的离开询问。退出和换人仍需看到它，直到客户离开编辑框。 */
  showFailure(done: Promise<UiResult<null>>): () => void
}

export interface BotsPageProps {
  readonly requestDraft?: RequestDraft
  readonly describing?: boolean
  readonly view: BotsView
  readonly overview: CompanionOverview
  /** 左栏只需要知道哪些 Bot 还有记忆没恢复。 */
  readonly memoryRetryIds?: ReadonlySet<string>
  readonly mail: MailBot | null
  /** 邮件还没开放、停用了、不知道连没连时写 false，不请客户去连邮箱。 */
  readonly mailOpen?: boolean
  readonly now: Date
  /** 刚建好的那一个，第一次出现时飞到树枝上。 */
  readonly newCompanionId?: string
  /** 语音按钮跟首页输入框共用一个，由外面传进来。 */
  readonly voiceButton?: ReactNode
  readonly back: BackTarget
  readonly actions: BotsActions
}
