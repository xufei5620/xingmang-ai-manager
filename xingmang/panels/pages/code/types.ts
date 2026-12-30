import type { ReactNode } from 'react'
import type { IconName } from '../../ui/Icon'
import type { ProviderLogoName } from '../../ui/ProviderLogo'

export type CodeToolId = 'deepseek' | 'codex' | 'claude-code' | 'grok' | 'antigravity'

export interface CodeTool {
  id: CodeToolId
  /** 窗口标题里的名字，例如 DeepSeek。 */
  name: string
  /** 编程工具页和“新建窗口”菜单里的全名，例如 DeepSeek Harness。 */
  fullName: string
  logo: ProviderLogoName
  installed: boolean
  /** 装着但现在开不了，跟别处一样写“暂不可用”。 */
  unavailable?: boolean
  unavailableReason?: string
  /** 装着这一家的桌面端时才给，写它的名字。 */
  desktopAppName?: string
}

/** answer：停下来提问；approval：等客户批准；其余是正在做、中断、做完、还没开始。 */
export type CodeConversationState = 'answer' | 'approval' | 'running' | 'failed' | 'done' | 'idle'

export interface CodeConversation {
  id: string
  toolId: CodeToolId
  title: string
  state: CodeConversationState
  /** 由哪段对话分派出来的。 */
  parentId?: string
}

export interface CodeProject {
  id: string
  name: string
  icon: IconName
  background: string
  /** 给客户看的文件夹位置。界面只显示，不拿它去读写。 */
  folderLabel: string
  /** 放在“更早”那一段。 */
  older?: boolean
  conversations: ReadonlyArray<CodeConversation>
}

export type CodeWindowView = 'chat' | 'terminal'
export type CodePanelId = 'web' | 'changes' | 'files' | 'teamwork'
export type CodeSectionId = 'tools' | 'running' | 'tasks' | 'merge-requests' | 'remote'

/** 还没做好的入口，没写的当作没开放，不显示。 */
export interface CodeCapabilities {
  /** 窗口里能开命令行。 */
  terminal?: boolean
  /** 转交给别的 AI。 */
  handoff?: boolean
  /** 新窗口可以在项目的独立副本里做。 */
  separateCopy?: boolean
  /** 能在这里打开各家自己的桌面端。 */
  desktopApps?: boolean
  moreTools?: boolean
  mergeRequests?: boolean
  remote?: boolean
}

export type CodeLineKind = 'context' | 'added' | 'removed'

export interface CodeLine {
  kind: CodeLineKind
  number: number
  text: string
  /** 从第二处改动开始，由主程序标出每一段的第一行。 */
  hunkStart?: true
}

export interface ChangedFile {
  id: string
  name: string
  /** 合并请求的旧数据里没有这一项，不能从增减行数猜。 */
  kind?: 'added' | 'modified' | 'deleted'
  added: number
  removed: number
  lines: ReadonlyArray<CodeLine>
  viewed?: boolean
  /** 太大或不是文字时没有逐行内容，说明一句。 */
  notice?: string
  /** 行数太多，lines 只有前面一段。 */
  truncated?: boolean
}

export type ProjectFileKind = 'code' | 'text' | 'table' | 'image'

export interface ProjectFile {
  id: string
  name: string
  kind: ProjectFileKind
  changed?: boolean
}

export interface ProjectFolder {
  id: string
  name: string
  files: ReadonlyArray<ProjectFile>
}

export type ProjectEntry = ProjectFile | ProjectFolder

export type FilePreview =
  | { kind: 'loading' }
  | { kind: 'code'; lines: ReadonlyArray<CodeLine> }
  | { kind: 'markdown'; text: string }
  | { kind: 'image'; url: string }
  | { kind: 'none' }

export interface TeamMessage {
  id: string
  fromToolId: CodeToolId
  toToolId: CodeToolId
  text: string
  timeLabel: string
  state: 'waiting' | 'running' | 'asking' | 'done' | 'failed'
  questions?: ReadonlyArray<{ toolId: CodeToolId; text: string }>
  result?: string
}

export interface RecentWork {
  id: string
  toolId: CodeToolId
  title: string
  projectName?: string
  timeLabel: string
}

export interface RunningWork {
  id: string
  conversationId: string
  toolId: CodeToolId
  title: string
  projectName: string
  state: 'approval' | 'running' | 'failed' | 'stopped' | 'done'
  /** 正在做哪一步，或者为什么停了。 */
  detail?: string
  /** 只在等批准时有。要做的是什么到对话里看全，这里只说是不是运行命令。 */
  approval?: { requestId: string; runsCommand: boolean }
  /** 断掉的那一轮做没做过事。说不准时只打开对话。 */
  hasProgress?: boolean
  /** 0 到 1。不知道就不给，不编一个数。 */
  progress?: number
  timeLabel?: string
}

export interface CodeTask {
  id: string
  title: string
  projectName: string
  projectIcon: IconName
  state: 'todo' | 'running' | 'done'
  assigningTo?: string
  toolId?: CodeToolId
  timeLabel: string
  /** 从哪里同步来的，例如 GitHub。 */
  source?: string
}

export interface MergeRequest {
  id: string
  title: string
  projectName: string
  toolId: CodeToolId
  state: 'checking' | 'ready' | 'failed'
  files: ReadonlyArray<ChangedFile>
}

export interface RemoteDevice {
  id: string
  name: string
  system: string
  online: boolean
  detail?: string
}

export interface RemoteWork {
  id: string
  toolId: CodeToolId
  title: string
  deviceName: string
  running: boolean
  detail: string
}

/** 窗口里的内容由外面给：聊天用对话页那一套，命令行是单独隔离的一块。 */
export type RenderCodeWindow = (conversation: CodeConversation, view: CodeWindowView) => ReactNode
