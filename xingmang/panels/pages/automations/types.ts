import type { AutomationDomainService, AutomationFolder, AutomationOverview, AutomationTaskDraft } from '../../../core/automation-contract'
import type { UiResult } from '../../../core/index'
import type { DesktopPlatform } from '../../app/types'
import type { ToastMessage } from '../../ui/Toast'

/** 推荐任务要靠它才做得成。传进来的名单里没有的，这条推荐就不显示。 */
export type AutomationNeed = 'web' | 'image' | 'calendar' | 'shop' | 'payment'

/** 公用部分会多回几种错误码，页面只用里面那句话，不挑是哪一种。 */
type AnyError<TService> = {
  readonly [TName in keyof TService]: TService[TName] extends (...args: infer TArgs) => Promise<UiResult<infer TData>>
    ? (...args: TArgs) => Promise<UiResult<TData>>
    : never
}

/** 页面用到的动作，形状就是主进程那份接口，接线时原样传进来。 */
export type AutomationActions = AnyError<Pick<
  AutomationDomainService,
  | 'startOver'
  | 'createTask'
  | 'updateTask'
  | 'setEnabled'
  | 'removeTask'
  | 'restoreTask'
  | 'tryTask'
  | 'continueRun'
  | 'stopRun'
  | 'declineRequest'
  | 'chooseFolder'
  | 'setLaunchAtLogin'
>>

export interface AutomationLoadError {
  text: string
  /** 任务文件坏了，再读也一样，给「重新开始」。 */
  damaged: boolean
  /** 新版本的星芒写的，这一版再读也一样，只能更新。 */
  newer?: boolean
}

/** 只留在当前账号的界面里，提交时仍只传草稿里的 folderId。 */
export interface UnfinishedTask extends AutomationTaskDraft {
  readonly folder?: AutomationFolder
}

export interface AutomationsPageProps {
  /** 还在读为 null。 */
  overview: AutomationOverview | null
  /** 没读到时写的原因，读到了不给。 */
  loadError?: AutomationLoadError
  now: Date
  /** 现在做得成的几样。 */
  available: ReadonlySet<AutomationNeed>
  actions: AutomationActions
  /** 上次没填完的新任务。放在外面，换一页再回来还在。 */
  unfinished: UnfinishedTask | null
  /** 从别处带着内容来新建，一打开就是填写窗口。 */
  initialDraft?: AutomationTaskDraft
  /** 不给就不显示「选择文件夹」。 */
  folders?: boolean
  /** 不给就不提醒这种电脑上 AI 什么时候会停下来问。 */
  platform?: DesktopPlatform
  onUnfinishedChange(draft: UnfinishedTask | null): void
  /** 还在编辑时也要提醒退出。切页暂存仍由 onUnfinishedChange 负责。 */
  onDraftStatus?(pending: boolean): void
  onReload(): void
  onOpenConversation(conversationId: string): void
  /** 去设置的「版本更新」。没开放就不给，页面上只写要更新。 */
  onOpenUpdates?(): void
  /** 工具页可用时，未安装的客户可以带着未完成的草稿离开。 */
  onOpenAgents?(): void
  /** 「每日资讯」「文件整理」有现成的 Bot，开放了就去那边建。 */
  onOpenBotPreset?(templateId: string): void
  /** 不给就不显示「添加插件」。 */
  onAddPlugin?(): void
  onNotify(message: Pick<ToastMessage, 'text' | 'actionLabel' | 'actionGroup' | 'onAction'>): void
}
