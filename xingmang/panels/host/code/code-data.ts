import type {
  CODE_WORKBENCH_LIMITS, CodeWorkbenchChanges, CodeWorkbenchConversation, CodeWorkbenchLayout, CodeWorkbenchPanelId, CodeWorkbenchProject,
  CodeWorkbenchProviderId, CodeWorkbenchSnapshot,
} from '../../../core/code-workbench-contract'
import type { ChatProviderOption } from '../../../core/index'
import type { ChangesState } from '../../pages/code/ChangesPanel'
import type { CodeConversation, CodePanelId, CodeProject, CodeTask, CodeTool, CodeToolId, RecentWork, RunningWork } from '../../pages/code/types'
import type { CodeWorkspaceState } from '../../pages/code/workspace-state'
import { formatUpdatedAt } from '../../pages/history/history-list'

/** 界面上的工具编号跟主程序的厂商编号不一样，只在这里换。 */
const toolIds: Readonly<Record<CodeWorkbenchProviderId, CodeToolId>> = { dsh: 'deepseek', codex: 'codex', claude: 'claude-code' }

const toolInfo: Readonly<Record<CodeWorkbenchProviderId, Pick<CodeTool, 'name' | 'fullName' | 'logo'>>> = {
  dsh: { name: 'DeepSeek', fullName: 'DeepSeek', logo: 'deepseek' },
  codex: { name: 'Codex', fullName: 'Codex', logo: 'openai' },
  claude: { name: 'Claude Code', fullName: 'Claude Code', logo: 'claude-code' },
}

const providerIds: readonly CodeWorkbenchProviderId[] = ['dsh', 'codex', 'claude']

const states: Readonly<Record<CodeWorkbenchConversation['state'], CodeConversation['state']>> = {
  idle: 'idle', running: 'running', 'awaiting-approval': 'approval', 'awaiting-answer': 'answer', done: 'done', stopped: 'idle', failed: 'failed',
}

const folderBackgrounds = ['#f3ebdd', '#e4ecf6', '#e6eef0', '#e9e8f3'] as const
const recentMs = 7 * 24 * 60 * 60_000
const maxRecents = 6
const maxFinished = 20
/** 主程序一个项目最多记这么多格。写错了编译不过。 */
const maxSavedWindows: (typeof CODE_WORKBENCH_LIMITS)['maxWindows'] = 24
/** 主程序能记住的面板，多一个少一个都编译不过。 */
const savedPanels: Readonly<Record<CodeWorkbenchPanelId, true>> = { changes: true }

export function toProviderId(toolId: CodeToolId): CodeWorkbenchProviderId | undefined {
  return providerIds.find((id) => toolIds[id] === toolId)
}

/**
 * 能用的几家。名单还没读到时先都摆出来，点了由主程序说行不行；读到以后，这台电脑上用不了的不摆，
 * 除非已经有对话是它开的，那段对话得认得出是谁。
 */
export function toCodeTools(options: ReadonlyArray<Pick<ChatProviderOption, 'id' | 'availability' | 'unavailableReason'>>, { projects }: CodeWorkbenchSnapshot): ReadonlyArray<CodeTool> {
  const used = new Set(projects.flatMap(({ conversations }) => conversations.map(({ providerId }) => providerId)))
  return providerIds.flatMap((id) => {
    const option = options.find((candidate) => candidate.id === id)
    const usable = options.length === 0 || (option !== undefined && option.availability !== 'unsupported-on-platform')
    if (!usable && !used.has(id)) return []
    const installed = options.length === 0 || (option !== undefined && option.availability !== 'not-installed')
    const unavailable = installed && option !== undefined && option.availability !== 'ready'
    return [{ id: toolIds[id], ...toolInfo[id], installed, ...(unavailable ? { unavailable, unavailableReason: option.unavailableReason } : {}) }]
  })
}

function pickBackground(projectId: string): string {
  let sum = 0
  for (const letter of projectId) sum = (sum * 31 + letter.charCodeAt(0)) >>> 0
  return folderBackgrounds[sum % folderBackgrounds.length]
}

function isRecent(time: string, now: Date): boolean {
  return now.getTime() - Date.parse(time) < recentMs
}

/** 按对话数，不按屏幕上的格子数。同一条对话关联的任务也不再加一次。 */
export function codeActivityOf({ projects }: CodeWorkbenchSnapshot) {
  let running = 0
  let approval = 0
  let answer = 0
  for (const { conversations } of projects) {
    for (const { state } of conversations) {
      if (state === 'running') running += 1
      if (state === 'awaiting-approval') approval += 1
      if (state === 'awaiting-answer') answer += 1
    }
  }
  if (!running && !approval && !answer) return undefined
  const label = [
    running && `${running} 条运行中`,
    approval && `${approval} 条待确认`,
    answer && `${answer} 条待回答`,
  ].filter(Boolean).join('，')
  return { running, waiting: approval + answer, label }
}

export function toCodeProject({ projectId, name, folderLabel, conversations, lastUsedAt }: CodeWorkbenchProject, now: Date): CodeProject {
  return {
    id: projectId, name, folderLabel, icon: 'folder', background: pickBackground(projectId),
    ...(isRecent(lastUsedAt, now) ? {} : { older: true }),
    // 最近的在上面，跟历史对话一样。
    conversations: [...conversations].sort((first, second) => second.createdAt.localeCompare(first.createdAt))
      .map((conversation) => ({ id: conversation.conversationId, toolId: toolIds[conversation.providerId], title: conversation.title, state: states[conversation.state] })),
  }
}

export function toWorkspace(layout: CodeWorkbenchLayout): CodeWorkspaceState {
  return { ...layout, views: {} }
}

function isSavedPanel(panel: CodePanelId | undefined): panel is CodeWorkbenchPanelId {
  return panel !== undefined && Object.hasOwn(savedPanels, panel)
}

export function toLayout({ windowIds, focusedId, maximizedId, panel, panelFull, panelWidth }: CodeWorkspaceState): CodeWorkbenchLayout {
  return {
    windowIds: windowIds.slice(0, maxSavedWindows),
    ...(focusedId === undefined ? {} : { focusedId }),
    ...(maximizedId === undefined ? {} : { maximizedId }),
    ...(isSavedPanel(panel) ? { panel } : {}),
    ...(panelFull ? { panelFull } : {}),
    ...(panelWidth === undefined ? {} : { panelWidth: Math.max(0, Math.round(panelWidth)) }),
  }
}

interface Entry {
  readonly project: CodeWorkbenchProject
  readonly conversation: CodeWorkbenchConversation
}

function listEntries({ projects }: CodeWorkbenchSnapshot): Entry[] {
  return projects.flatMap((project) => project.conversations.map((conversation) => ({ project, conversation })))
    .sort((first, second) => second.conversation.updatedAt.localeCompare(first.conversation.updatedAt))
}

/** 没说过话的不算用过。 */
export function toRecentWorks(snapshot: CodeWorkbenchSnapshot, now: Date): ReadonlyArray<RecentWork> {
  return listEntries(snapshot).filter(({ conversation }) => conversation.state !== 'idle').slice(0, maxRecents).map(({ project, conversation }) => ({
    id: conversation.conversationId, toolId: toolIds[conversation.providerId], title: conversation.title, projectName: project.name, timeLabel: formatUpdatedAt(conversation.updatedAt, now),
  }))
}

export function toRunningWorks(snapshot: CodeWorkbenchSnapshot, now: Date): ReadonlyArray<RunningWork> {
  let finished = 0
  return listEntries(snapshot).flatMap(({ project, conversation }): RunningWork[] => {
    const { conversationId, providerId, title, state, detail, approval, hasProgress, updatedAt } = conversation
    if (state === 'idle') return []
    // 停下来很久的不一直挂在「进行中」下面，对话还在左边。
    if ((state === 'failed' || state === 'stopped') && !isRecent(updatedAt, now)) return []
    if (state === 'done' && (finished += 1) > maxFinished) return []
    const work = { id: conversationId, conversationId, toolId: toolIds[providerId], title, projectName: project.name, timeLabel: formatUpdatedAt(updatedAt, now) }
    if (state === 'awaiting-approval') return [{ ...work, state: 'approval', approval }]
    // 提问要在对话里答，这里只提醒一句。
    if (state === 'awaiting-answer') return [{ ...work, state: 'running', detail: '等待回答' }]
    return [{ ...work, state, detail, hasProgress }]
  })
}

export function toCodeTasks({ projects, tasks }: CodeWorkbenchSnapshot, now: Date): ReadonlyArray<CodeTask> {
  return tasks.flatMap(({ taskId, projectId, title, state, providerId, assigningTo, updatedAt }) => {
    const project = projects.find((candidate) => candidate.projectId === projectId)
    return project ? [{
      id: taskId, title, projectName: project.name, projectIcon: 'folder' as const, state, timeLabel: formatUpdatedAt(updatedAt, now),
      ...(assigningTo === undefined ? {} : { assigningTo: toolInfo[assigningTo].fullName }),
      ...(providerId === undefined ? {} : { toolId: toolIds[providerId] }),
    }] : []
  })
}

/** 等客户确认时，主程序给的是请求编号，对话时间仍可能是这轮开始的时间。 */
export function shouldReloadChanges(before: readonly CodeWorkbenchConversation[], after: readonly CodeWorkbenchConversation[]): boolean {
  if (before === after) return false
  const previous = new Map(before.map((entry) => [entry.conversationId, entry]))
  return after.some(({ conversationId, state, updatedAt, approval }) => {
    if (state === 'idle' || state === 'running') return false
    const last = previous.get(conversationId)
    return last?.state !== state || last.updatedAt !== updatedAt || last.approval?.requestId !== approval?.requestId
  })
}

const hiddenNotices = {
  binary: '该文件不是文本，无法显示改动',
  'too-large': '文件过大，无法显示改动',
  'preview-limit': '新文件合计超过预览上限，本次未显示这个文件的改动',
  unreadable: '该文件无法读取',
} as const

export function toChangesState(changes: CodeWorkbenchChanges): ChangesState {
  if (changes.status === 'unsupported') return changes
  return {
    status: 'ready',
    truncated: changes.truncated,
    files: changes.files.map(({ changeId, name, added, removed, lines, truncated, hidden, viewed }) => ({
      id: changeId, name, added, removed, lines, viewed,
      ...(hidden === undefined ? {} : { notice: hiddenNotices[hidden] }),
      ...(hidden === 'too-large' ? { tooLarge: true } : {}),
      ...(hidden === 'preview-limit' ? { previewLimited: true } : {}),
      ...(truncated ? { truncated } : {}),
    })),
  }
}

export function findConversation({ projects }: CodeWorkbenchSnapshot, conversationId: string): Entry | undefined {
  for (const project of projects) {
    const conversation = project.conversations.find((candidate) => candidate.conversationId === conversationId)
    if (conversation) return { project, conversation }
  }
  return undefined
}
