import type { ChatPermissionMode } from '../../../core/chat-contract'
import type { IconName } from '../../ui/Icon'
import type { ProviderLogoName } from '../../ui/ProviderLogo'

export interface TeamworkProvider {
  id: string
  name: string
  logo: ProviderLogoName
  /** 「未安装」「暂不可用」这类短词，有就不能选。 */
  unavailableLabel?: string
}

export type TeamworkTaskStatus =
  | 'waiting'
  | 'running'
  | 'awaiting-approval'
  | 'awaiting-answer'
  | 'checking'
  | 'reworking'
  | 'interrupted'
  /** 自动退回到上限、检查结论读不出、两项任务抢同一个文件这类，要客户决定。 */
  | 'needs-decision'
  | 'stopped'
  | 'skipped'
  | 'completed'

export type TeamworkStepStatus = 'waiting' | 'running' | 'awaiting-customer' | 'failed' | 'completed'

export interface TeamworkStep {
  id: string
  title: string
  status: TeamworkStepStatus
}

export interface TeamworkArtifact {
  name: string
  icon: IconName
  /** 已经写出来了，可以打开。 */
  exists: boolean
  undone?: boolean
}

export interface TeamworkReview {
  id: string
  providerId: string
  verdict: 'running' | 'passed' | 'returned' | 'failed'
  summary?: string
}

export interface TeamworkTask {
  id: string
  title: string
  /** 从 1 开始，同一个数字的同时做。 */
  stage: number
  providerId: string
  /** 主 AI 建议的那一家，客户换过以后菜单里还标着「推荐」。 */
  suggestedProviderId?: string
  reviewerId?: string
  status: TeamworkTaskStatus
  /** 等客户决定是否采用时，检查中的原稿仍可看，重写中的旧稿不再展示。 */
  phase?: 'work' | 'review'
  /** 写 false 就不给「更换 AI」，例如正在做的先不能换。 */
  canChangeProvider?: boolean
  steps: ReadonlyArray<TeamworkStep>
  artifact?: TeamworkArtifact
  /** 做完时说的一句。 */
  resultSummary?: string
  /** 没有文件时交付的原文，保留换行和缩进。 */
  resultText?: string
  executionNotice?: string
  /** 客户中途补充的要求。 */
  customerNote?: string
  reviews: ReadonlyArray<TeamworkReview>
}

export type TeamworkEntry =
  | { id: string; kind: 'customer-message'; text: string }
  | { id: string; kind: 'coordinator-message'; text: string }
  | { id: string; kind: 'task-completed'; taskId: string }
  | { id: string; kind: 'task-returned'; taskId: string; reason: string }
  | { id: string; kind: 'question-answered'; skipped: boolean; answers: ReadonlyArray<{ question: string; answer?: string; secret?: boolean }> }
  | { id: string; kind: 'notice'; icon: IconName; text: string }

export interface TeamworkRequestAction {
  id: string
  label: string
  variant: 'primary' | 'plain' | 'quiet'
}

/** 要客户处理的一件事：删除、大文件、断线、检查不过。能点哪几个由主进程定，界面不自己加。 */
export interface TeamworkRequest {
  id: string
  providerId: string
  tone: 'ask' | 'error'
  title: string
  detail: string
  files?: ReadonlyArray<{ name: string; icon: IconName }>
  /** 命令原文，原样显示。 */
  command?: string
  actions: ReadonlyArray<TeamworkRequestAction>
}

export type FileChangeKind = 'created' | 'modified' | 'deleted' | 'moved'

export interface TeamworkFileChange {
  id: string
  name: string
  icon: IconName
  kind: FileChangeKind
  providerId: string
  undone?: boolean
  /** 做完以后客户自己又改过，默认不选。 */
  editedByCustomer?: boolean
  editNotice?: string
  /** 后来别的任务又改过，撤销会连那次一起退掉，也默认不选。 */
  editedLater?: boolean
  /** 有值就是退不回来，写明原因。 */
  blockedReason?: string
  /** 命令改动也可能有备份，只有未留住原样的才标记。 */
  blockedByCommand?: boolean
}

export interface ConsentedFile {
  location: string
  /** 没写就是分不清，按写入算。 */
  change?: 'create' | 'modify'
}

export type TeamworkPhase = 'planning' | 'plan-failed' | 'awaiting-start' | 'running' | 'stopped' | 'summarizing' | 'completed'

export interface Teamwork {
  title: string
  request: string
  phase: TeamworkPhase
  /** 进度和保存分开看，没写进磁盘时仍能查看已收到的结果。 */
  savePending?: boolean
  coordinatorId: string
  permissionMode: ChatPermissionMode
  coordinatorRejected?: boolean
  /** 给客户认的文件夹名，由主进程给，界面不拼路径。 */
  folderLabel: string
  /** 看过的文件夹里有什么。没有就不写。 */
  folderContents?: string
  reviewEnabled: boolean
  /** 只有一家能用时不能互相检查。 */
  reviewAvailable: boolean
  /**
   * 点「开始」就等于同意写入的文件，由主进程核对过再给，逐个写出名字。
   * 只有请求批准档会逐次询问清单外的普通写入。没有清单就不显示这一段。
   */
  consentedFiles?: ReadonlyArray<ConsentedFile>
  /** 还不能开始的原因。 */
  startBlockedReason?: string
  /** 只有主程序明确说可能扣过费，才在重新生成前提醒。 */
  planMayHaveCharged?: boolean
  /** 还没装的那几家，清单下面提示装上可以分给更多 AI。 */
  suggestedInstallIds?: ReadonlyArray<string>
  providers: ReadonlyArray<TeamworkProvider>
  tasks: ReadonlyArray<TeamworkTask>
  entries: ReadonlyArray<TeamworkEntry>
  requests: ReadonlyArray<TeamworkRequest>
  summary: ReadonlyArray<string>
  /** 最后交给客户的那一份在哪一项里。没写就用最后一步的最后一项。 */
  primaryTaskId?: string
  changes: ReadonlyArray<TeamworkFileChange>
  /** 主程序汇总里有无法撤销的命令改动，明细可能不全。 */
  hasUntrackedCommandChanges?: boolean
  uncheckedCommandNotice?: string
  /** 恢复只对应一次撤销，文件清单还包括其他批次的历史。 */
  restoreCount?: number
  undoFailures?: ReadonlyArray<{ id: string; name: string; reason: string }>
  restoreFailures?: ReadonlyArray<{ id: string; name: string; reason: string; retryable: boolean }>
}

export type TeamworkTab = 'graph' | 'result' | 'files'

export type BotFrequency = 'daily' | 'workdays' | 'weekly' | 'monthly'

export interface BotMemoryItem {
  id: string
  text: string
  /** 保密内容不存，运行时再填。 */
  secret?: boolean
}

export interface BotMascot {
  imageUrl: string
  width: number
  height: number
  background: string
}

export interface BotDraft {
  name: string
  description: string
  mascot: BotMascot
  frequency: BotFrequency
  timeLabel: string
  firstRunLabel: string
  providerIds: ReadonlyArray<string>
  folderLabel: string
  notifyOnFinish: boolean
  memory: ReadonlyArray<BotMemoryItem>
}
