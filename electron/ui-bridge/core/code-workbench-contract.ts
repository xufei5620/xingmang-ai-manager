// 不要改这里。这一份抄自 xingmang/core/code-workbench-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/**
 * 智能编程：客户选过的项目文件夹、每个项目里开过哪几段对话、窗口怎么摆、改了哪些文件、任务清单。
 *
 * 对话里的事（读内容、发送、批准、停止）一律走对话服务（chat-contract.ts），这里只认对话编号。
 * 项目编号一直不变，别处要记「属于哪个项目」就记它。完整路径只留在主进程。
 */
export const CODE_WORKBENCH_LIMITS = {
  maxProjects: 100,
  maxConversationsPerProject: 200,
  maxTasks: 500,
  maxTaskTitleLength: 200,
  maxWindows: 24,
  maxChangedFiles: 300,
  maxLinesPerFile: 2_000,
} as const

/** 跟对话服务里的厂商编号一样。 */
export const CODE_WORKBENCH_PROVIDER_IDS = ['dsh', 'codex', 'claude'] as const

export type CodeWorkbenchProviderId = (typeof CODE_WORKBENCH_PROVIDER_IDS)[number]

export const CODE_WORKBENCH_PANELS = ['changes'] as const

/** 右边那一块能放什么。 */
export type CodeWorkbenchPanelId = (typeof CODE_WORKBENCH_PANELS)[number]

/** stopped：客户自己点了停止；failed：没做完就断了，包括软件关掉、换登录时停下的。 */
export type CodeWorkbenchConversationState =
  | 'idle'
  | 'running'
  | 'awaiting-approval'
  | 'awaiting-answer'
  | 'done'
  | 'stopped'
  | 'failed'

export interface CodeWorkbenchConversation {
  readonly conversationId: string
  readonly providerId: CodeWorkbenchProviderId
  readonly title: string
  readonly state: CodeWorkbenchConversationState
  /** 正在做哪一步，或者为什么停了。 */
  readonly detail?: string
  /**
   * 只在 awaiting-approval 时有。批准还是拒绝，交给对话服务；要做的是什么在对话里看，
   * 这里不带命令原文。
   */
  readonly approval?: { readonly requestId: string; readonly runsCommand: boolean }
  /** 只在 stopped、failed 时有：断掉的那一轮做没做过事。没有这一项就是说不准，当作做过。 */
  readonly hasProgress?: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

export interface CodeWorkbenchLayout {
  /** 第一个是主窗口。 */
  readonly windowIds: readonly string[]
  readonly focusedId?: string
  readonly maximizedId?: string
  readonly panel?: CodeWorkbenchPanelId
  readonly panelFull?: boolean
  readonly panelWidth?: number
}

export interface CodeWorkbenchProject {
  readonly projectId: string
  readonly name: string
  /** 只有最后两级，给客户认是哪个文件夹用。 */
  readonly folderLabel: string
  readonly conversations: readonly CodeWorkbenchConversation[]
  /** 还没摆过窗口时是 null。 */
  readonly layout: CodeWorkbenchLayout | null
  readonly lastUsedAt: string
}

export interface CodeWorkbenchTask {
  readonly taskId: string
  readonly projectId: string
  readonly title: string
  /** running：已经指派出去，客户还没划掉。 */
  readonly state: 'todo' | 'running' | 'done'
  /** 正在为这项任务打开对话。只在本次登录的快照里有，不写进存档。 */
  readonly assigningTo?: CodeWorkbenchProviderId
  readonly providerId?: CodeWorkbenchProviderId
  readonly conversationId?: string
  readonly updatedAt: string
}

export interface CodeWorkbenchSnapshot {
  /** 最近用过的在前面。 */
  readonly projects: readonly CodeWorkbenchProject[]
  /** 新加的在前面。 */
  readonly tasks: readonly CodeWorkbenchTask[]
}

export interface CodeWorkbenchDiffLine {
  readonly kind: 'context' | 'added' | 'removed'
  /** 删掉的行是原来的行号，其余是现在的行号。 */
  readonly number: number
  readonly text: string
}

export interface CodeWorkbenchChangedFile {
  /** 内容变了编号就变，「已查看」跟着编号走。 */
  readonly changeId: string
  /** 项目文件夹里的位置。 */
  readonly name: string
  readonly kind: 'added' | 'modified' | 'deleted'
  readonly added: number
  readonly removed: number
  readonly lines: readonly CodeWorkbenchDiffLine[]
  /** 行数太多，lines 只有前面一段。 */
  readonly truncated?: true
  /** 没有逐行内容的原因。 */
  readonly hidden?: 'binary' | 'too-large' | 'preview-limit' | 'unreadable'
  readonly viewed: boolean
}

export type CodeWorkbenchChanges =
  | {
      readonly status: 'ready'
      readonly files: readonly CodeWorkbenchChangedFile[]
      /** 改动的文件太多，没有列全。 */
      readonly truncated: boolean
    }
  | {
      readonly status: 'unsupported'
      /** elevated：以管理员身份运行时不读，免得被项目里的 Git 设置利用。 */
      readonly reason: 'no-history' | 'git-missing' | 'elevated'
    }

export type CodeWorkbenchErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'PROJECT_BUSY'
  | 'CONVERSATION_NOT_FOUND'
  | 'TASK_NOT_FOUND'
  | 'FOLDER_MISSING'
  | 'FOLDER_NOT_ALLOWED'
  | 'LIMIT_REACHED'
  | 'TOOL_UNAVAILABLE'
  | 'OPEN_FAILED'
  | 'READ_FAILED'
  | 'SAVE_FAILED'

/** 项目、对话、任务有一样变了就给完整的一份。窗口怎么摆是界面自己存的，不再发回来。 */
export interface CodeWorkbenchDomainEvent {
  readonly type: 'workspace-changed'
  readonly sessionRevision: number
  readonly snapshot: CodeWorkbenchSnapshot
}

type Reply<TData> = Promise<UiResult<TData, CodeWorkbenchErrorCode>>

export interface CodeWorkbenchDomainService {
  getWorkspace(): Reply<CodeWorkbenchSnapshot>
  /** 打开系统的选择框。选了已经有的文件夹，给回原来那个项目。 */
  addProject(): Reply<{ readonly canceled: boolean; readonly project: CodeWorkbenchProject | null }>
  /** 只是不再列出来，文件夹、对话和任务都留着，再选同一个文件夹就都回来。还有对话在做、在等客户时不给拿。 */
  removeProject(input: { readonly projectId: string }): Reply<{ readonly removed: true }>
  /** 撤销刚才的移除。没移除过的照样算成。 */
  restoreProject(input: { readonly projectId: string }): Reply<{ readonly restored: true }>
  /** 在项目文件夹里新开一段对话，不发消息，不产生费用。 */
  createConversation(input: {
    readonly projectId: string
    readonly providerId: CodeWorkbenchProviderId
  }): Reply<{ readonly conversationId: string }>
  /**
   * 读对话内容之前先叫一次：上次打开软件时的对话要先接回来，对话服务才认得。
   * `resumed` 为 true 时是以前开的、这次接回来的，之前的内容由对话服务从工具自己的记录里读。
   */
  openConversation(input: { readonly projectId: string; readonly conversationId: string }): Reply<{ readonly resumed: boolean }>
  saveLayout(input: { readonly projectId: string; readonly layout: CodeWorkbenchLayout }): Reply<{ readonly saved: true }>
  openFolder(input: { readonly projectId: string }): Reply<{ readonly opened: true }>
  /** 只读，跟项目自己的版本记录比。 */
  listChanges(input: { readonly projectId: string }): Reply<CodeWorkbenchChanges>
  setChangeViewed(input: {
    readonly projectId: string
    readonly changeId: string
    readonly viewed: boolean
  }): Reply<{ readonly viewed: boolean }>
  addTask(input: { readonly projectId: string; readonly title: string }): Reply<CodeWorkbenchTask>
  setTaskDone(input: { readonly taskId: string; readonly done: boolean }): Reply<CodeWorkbenchTask>
  /** 只从清单移除一项，或清空当前可见项目中已完成的任务。关联的对话不变。 */
  removeTasks(input: { readonly taskId: string } | { readonly completed: true }): Reply<{ readonly removed: number; readonly undoId: string }>
  /** 用本次登录收到的撤销编号，按原顺序恢复整批任务。成功后编号失效。 */
  restoreTasks(input: { readonly undoId: string }): Reply<{ readonly restored: number }>
  /** 只是开一段新对话，把任务写进输入框由界面做，发不发由客户定。 */
  assignTask(input: {
    readonly taskId: string
    readonly providerId: CodeWorkbenchProviderId
  }): Reply<{ readonly projectId: string; readonly conversationId: string }>
  subscribe(listener: (event: CodeWorkbenchDomainEvent) => void): UiUnsubscribe
}
