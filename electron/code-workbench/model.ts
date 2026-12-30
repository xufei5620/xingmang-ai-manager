import path from 'node:path'
import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import {
  CODE_WORKBENCH_LIMITS as limits, CODE_WORKBENCH_PANELS, CODE_WORKBENCH_PROVIDER_IDS,
  type CodeWorkbenchConversation, type CodeWorkbenchConversationState, type CodeWorkbenchLayout, type CodeWorkbenchPanelId,
  type CodeWorkbenchProject, type CodeWorkbenchProviderId, type CodeWorkbenchSnapshot, type CodeWorkbenchTask,
} from '../ui-bridge/core/code-workbench-contract'
import type { UiSiteId } from '../ui-bridge/core/common'

export interface WorkbenchOwner {
  readonly siteId: UiSiteId
  readonly userId: number
}

export interface StoredConversation {
  readonly conversationId: string
  readonly providerId: CodeWorkbenchProviderId
  title: string
  /** 名字还是默认的，等客户说第一句时换成那一句。 */
  untitled: boolean
  state: CodeWorkbenchConversationState
  /** 正在做哪一步、等批准的是什么，只在内存里，不写进文件。 */
  detail?: string
  approval?: CodeWorkbenchConversation['approval']
  hasProgress?: boolean
  readonly createdAt: string
  updatedAt: string
}

export interface StoredProject {
  readonly projectId: string
  /** 完整路径只留在主进程，不进返回内容和事件。 */
  readonly path: string
  /** 客户从列表里移除的：不再列出来，里面的东西都留着。 */
  removed?: boolean
  lastUsedAt: string
  conversations: StoredConversation[]
  layout: CodeWorkbenchLayout | null
  viewedChangeIds: string[]
}

export interface StoredTask {
  readonly taskId: string
  readonly projectId: string
  readonly title: string
  done: boolean
  providerId?: CodeWorkbenchProviderId
  conversationId?: string
  updatedAt: string
}

export interface WorkbenchData {
  projects: StoredProject[]
  tasks: StoredTask[]
}

export const defaultTitle = '新对话'
export const maxViewedChanges = 1_000
const maxPathLength = 4_096
export const maxTitleLength = 256
const derivedTitleLength = 40

const activeStates: ReadonlySet<CodeWorkbenchConversationState> = new Set(['running', 'awaiting-approval', 'awaiting-answer'])
const states: ReadonlySet<unknown> = new Set<CodeWorkbenchConversationState>([...activeStates, 'idle', 'done', 'stopped', 'failed'])
const providers: ReadonlySet<unknown> = new Set(CODE_WORKBENCH_PROVIDER_IDS)
const panels: ReadonlySet<unknown> = new Set(CODE_WORKBENCH_PANELS)

export function isActive({ state }: { readonly state: CodeWorkbenchConversationState }): boolean {
  return activeStates.has(state)
}

export function emptyWorkbench(): WorkbenchData {
  return { projects: [], tasks: [] }
}

/** 同一个文件夹只算一个项目，Windows 不分大小写。 */
export function projectPathKey(folder: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? folder.toLowerCase() : folder
}

const knownFolders: Readonly<Record<string, string>> = { desktop: '桌面', documents: '文档', downloads: '下载', onedrive: 'OneDrive' }

/** 最后两级就够认出是哪个文件夹。上一级是个人文件夹时不写出来，那是客户的用户名。 */
export function labelFolder(folder: string, homeDirectory: string): string {
  const name = path.basename(folder)
  const parent = path.dirname(folder)
  // 只在显示时保守地隐藏用户名。项目去重仍按磁盘实际拼法，不能合并区分大小写的文件夹。
  if (parent.normalize().toLowerCase() === homeDirectory.normalize().toLowerCase()) return `个人文件夹${path.sep}${name}`
  const root = path.parse(parent).root
  if (parent === root) return `${root}${name}`
  const parentName = path.basename(parent)
  return `${knownFolders[parentName.toLowerCase()] ?? parentName}${path.sep}${name}`
}

/** 对话名取客户说的第一行。看着像密钥的不拿来当名字。 */
export function deriveTitle(text: string): string | null {
  for (const part of text.split(/[\r\n]/)) {
    const line = part.replace(/[\u0000-\u001f\u007f\ufffd]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!line) continue
    if (/\b(?:sk-|gh[pousr]_|Bearer\s)/i.test(line) || redactSecretPatterns(line) !== line) return null
    return [...line].slice(0, derivedTitleLength).join('').trim()
  }
  return null
}

function isText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(value)
}

// 沿用项目文件和界面原来都接受的格式：界面通用编号允许 @，项目文件不认，写进去下次就读不回来了。
export function isChangeId(value: unknown): value is string {
  return isId(value) && value.length <= 128 && !value.includes('..')
}

function validViewedChanges(ids: readonly unknown[]): boolean {
  return ids.length <= maxViewedChanges && ids.every(isChangeId)
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
}

function isUnique(ids: readonly string[]): boolean {
  return new Set(ids).size === ids.length
}

/** 存下来的摆法只认这个项目里还在的对话：对话没了，那一格跟着没有，别的照旧。 */
export function settleLayout(layout: CodeWorkbenchLayout, conversationIds: ReadonlySet<string>): CodeWorkbenchLayout {
  const windowIds = [...new Set(layout.windowIds)].filter((id) => conversationIds.has(id)).slice(0, limits.maxWindows)
  const shown = new Set(windowIds)
  const { focusedId, maximizedId, panel, panelFull, panelWidth } = layout
  return {
    windowIds,
    ...(focusedId !== undefined && shown.has(focusedId) ? { focusedId } : {}),
    ...(maximizedId !== undefined && shown.has(maximizedId) ? { maximizedId } : {}),
    ...(panel === undefined ? {} : { panel }),
    ...(panelFull ? { panelFull } : {}),
    ...(panelWidth === undefined ? {} : { panelWidth }),
  }
}

function parseLayout(value: unknown): CodeWorkbenchLayout | null | undefined {
  if (value === null) return null
  if (!isRecord(value)) return undefined
  const { windowIds, focusedId, maximizedId, panel, panelFull, panelWidth } = value
  if (!Array.isArray(windowIds) || windowIds.length > limits.maxWindows || !windowIds.every(isId)
    || (focusedId !== undefined && !isId(focusedId)) || (maximizedId !== undefined && !isId(maximizedId))
    || (panelFull !== undefined && typeof panelFull !== 'boolean')
    || (panelWidth !== undefined && !Number.isSafeInteger(panelWidth))) return undefined
  return {
    windowIds, focusedId, maximizedId, panelFull, panelWidth: panelWidth as number | undefined,
    // 以后的版本有别的面板，换回旧版时当作没打开，不算文件坏了。
    panel: panels.has(panel) ? panel as CodeWorkbenchPanelId : undefined,
  }
}

function parseConversation(value: unknown): StoredConversation | null {
  if (!isRecord(value)) return null
  const { conversationId, providerId, title, untitled, state, hasProgress, createdAt, updatedAt } = value
  if (!isId(conversationId) || !providers.has(providerId) || !isText(title, maxTitleLength) || typeof untitled !== 'boolean'
    || !states.has(state) || (hasProgress !== undefined && typeof hasProgress !== 'boolean') || !isTime(createdAt) || !isTime(updatedAt)) return null
  return {
    conversationId, providerId: providerId as CodeWorkbenchProviderId, title, untitled,
    state: state as CodeWorkbenchConversationState, createdAt, updatedAt, ...(hasProgress === undefined ? {} : { hasProgress }),
  }
}

function parseProject(value: unknown): StoredProject | null {
  if (!isRecord(value) || !Array.isArray(value.conversations) || !Array.isArray(value.viewedChangeIds)) return null
  const { projectId, removed, lastUsedAt, viewedChangeIds } = value
  const conversations = value.conversations.map(parseConversation)
  const layout = parseLayout(value.layout)
  if (!isId(projectId) || !isText(value.path, maxPathLength) || !path.isAbsolute(value.path) || value.path.includes('\0')
    || (removed !== undefined && typeof removed !== 'boolean') || !isTime(lastUsedAt) || layout === undefined || conversations.length > limits.maxConversationsPerProject
    || !validViewedChanges(viewedChangeIds)) return null
  const known = conversations.filter((conversation) => conversation !== null)
  const ids = known.map(({ conversationId }) => conversationId)
  if (known.length !== conversations.length || !isUnique(ids)) return null
  return {
    projectId, path: value.path, lastUsedAt, conversations: known, viewedChangeIds: [...viewedChangeIds],
    layout: layout && settleLayout(layout, new Set(ids)), ...(removed ? { removed } : {}),
  }
}

function parseTask(value: unknown, projectIds: ReadonlySet<string>): StoredTask | null {
  if (!isRecord(value)) return null
  const { taskId, projectId, title, done, providerId, conversationId, updatedAt } = value
  if (!isId(taskId) || !isId(projectId) || !projectIds.has(projectId) || !isText(title, limits.maxTaskTitleLength)
    || typeof done !== 'boolean' || (providerId !== undefined && !providers.has(providerId))
    || (conversationId !== undefined && !isId(conversationId)) || !isTime(updatedAt)) return null
  return {
    taskId, projectId, title, done, updatedAt,
    ...(providerId === undefined ? {} : { providerId: providerId as CodeWorkbenchProviderId }),
    ...(conversationId === undefined ? {} : { conversationId }),
  }
}

/** 读不懂的是 null。文件总是整份换掉，读不懂就是整份坏了，不挑里面还能用的。 */
export function parseWorkbench(value: Readonly<Record<string, unknown>>): WorkbenchData | null {
  if (!Array.isArray(value.projects) || !Array.isArray(value.tasks)
    || value.projects.length > limits.maxProjects || value.tasks.length > limits.maxTasks) return null
  const projects = value.projects.map(parseProject).filter((project) => project !== null)
  const ids = new Set(projects.map(({ projectId }) => projectId))
  const tasks = value.tasks.map((task) => parseTask(task, ids)).filter((task) => task !== null)
  if (projects.length !== value.projects.length || ids.size !== projects.length || tasks.length !== value.tasks.length
    || !isUnique(tasks.map(({ taskId }) => taskId))) return null
  return { projects, tasks }
}

/** 写进文件的那一份。正在做哪一步、等批准的命令不写。 */
export function serializeWorkbench({ projects, tasks }: WorkbenchData): object {
  if (projects.some((project) => !validViewedChanges(project.viewedChangeIds))) throw new Error('改动编号无效')
  return {
    projects: projects.map((project) => ({
      ...project,
      conversations: project.conversations.map(({ detail: _detail, approval: _approval, ...conversation }) => conversation),
    })),
    tasks,
  }
}

export function toProject(project: StoredProject, homeDirectory: string): CodeWorkbenchProject {
  const { projectId, layout, lastUsedAt } = project
  return {
    projectId, layout, lastUsedAt,
    name: path.basename(project.path),
    folderLabel: labelFolder(project.path, homeDirectory),
    conversations: project.conversations.map(({ conversationId, providerId, title, state, detail, approval, hasProgress, createdAt, updatedAt }) => ({
      conversationId, providerId, title, state, createdAt, updatedAt,
      ...(detail === undefined ? {} : { detail }), ...(approval === undefined ? {} : { approval }), ...(hasProgress === undefined ? {} : { hasProgress }),
    })),
  }
}

export function toTask({ taskId, projectId, title, done, providerId, conversationId, updatedAt }: StoredTask): CodeWorkbenchTask {
  return {
    taskId, projectId, title, updatedAt, state: done ? 'done' : conversationId === undefined ? 'todo' : 'running',
    ...(providerId === undefined ? {} : { providerId }), ...(conversationId === undefined ? {} : { conversationId }),
  }
}

export function toSnapshot({ projects, tasks }: WorkbenchData, homeDirectory: string): CodeWorkbenchSnapshot {
  const listed = projects.filter(({ removed }) => !removed)
  const ids = new Set(listed.map(({ projectId }) => projectId))
  return {
    projects: listed.map((project) => toProject(project, homeDirectory)).sort((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt)),
    tasks: tasks.filter(({ projectId }) => ids.has(projectId)).map(toTask),
  }
}
