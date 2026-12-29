import type { ChatConversationSummary, ChatProjectSummary } from '../../../core/index'
import { describeStatus } from '../../pages/history/history-list'
import type { ComposerProvider } from '../../pages/home/types'
import { nameProject } from '../../pages/tool-column/tool-column-view'
import type { ColumnTool, ToolConversation, ToolConversations, ToolProject } from '../../pages/tool-column/types'
import { mostUrgent, type MarkStatus } from '../../ui/marks'
import { nothingKnown, type TalkStatuses } from './talk-status'
import type { ToolList, ToolListsState } from './tool-lists'

const looseProjectName = '未选择文件夹'

/** 客户自己停下的不算没做完，不亮记号。 */
function readMark(summary: ChatConversationSummary): MarkStatus | undefined {
  const status = describeStatus(summary, summary.pendingRequestKind)
  return status?.kind === 'stopped' ? undefined : status?.kind
}

function mapProjects({ projects }: ToolList): ReadonlyMap<string, ChatProjectSummary> {
  return new Map(projects.flatMap((project) => project.conversationIds.map((id) => [id, project] as const)))
}

/** 只写一个名字的地方用它：有同名的，带上上一层文件夹才分得清。 */
export function nameOfProject({ displayName, parentName }: ChatProjectSummary): string {
  return nameProject({ name: displayName, parentName })
}

/** 客户给项目改过名的，到处都写改过的那个。原版开没开着、看没看过，主程序说准了才标。 */
function toToolConversation(summary: ChatConversationSummary, project: ChatProjectSummary | undefined, statuses: TalkStatuses): ToolConversation {
  const { conversationId, title, updatedAt, projectFolder } = summary
  const known = statuses.get(conversationId)
  return {
    id: conversationId,
    title,
    status: readMark(summary),
    openInNativeApp: known?.nativeState === 'open',
    unread: known?.unread === true,
    updatedAt,
    projectName: projectFolder.isDefaultWorkspace ? undefined : project ? nameOfProject(project) : projectFolder.displayName,
  }
}

/** 项目移除了，里面的不再列在这一栏。单独置顶的是客户另外留下的，还在。 */
export function isListed({ removedIds }: ToolList, { conversationId, pinned }: ChatConversationSummary): boolean {
  return pinned || !removedIds.has(conversationId)
}

/** 别的工具里等客户处理的、正在做的才亮。没做完的可能放了很久，一直亮着就没人看了。 */
function readToolStatus(list: ToolList | undefined): MarkStatus | undefined {
  return mostUrgent((list?.conversations ?? []).map(readMark).filter((status) => status !== 'failed'))
}

/** 移除了的项目里的不算：点过去那一栏里没有它，记号就一直灭不掉。 */
function hasUnread(list: ToolList | undefined, statuses: TalkStatuses): boolean {
  return list?.conversations.some((summary) => statuses.get(summary.conversationId)?.unread === true && isListed(list, summary)) ?? false
}

/** 换工具的菜单只列现在用得了的；正看着的这个卸载了也留着，不然不知道自己在哪。 */
export function toColumnTools(providers: ReadonlyArray<ComposerProvider>, lists: ToolListsState, currentId: string, statuses = nothingKnown): ReadonlyArray<ColumnTool> {
  return providers.filter(({ id, unavailable }) => !unavailable || id === currentId).map(({ id, name, logo }) => ({ id, name, logo, status: readToolStatus(lists[id]), unread: hasUnread(lists[id], statuses) }))
}

/** 归组没读到的对话也要有地方列。每选一次文件夹编号都不一样，只能按名字放在一起。 */
function spareGroupId(projects: ToolList['projects'], { projectFolder }: ChatConversationSummary): string {
  return projectFolder.isDefaultWorkspace ? projects.find(({ isDefaultWorkspace }) => isDefaultWorkspace)?.projectId ?? 'loose' : `folder:${projectFolder.displayName}`
}

/**
 * 给的已经是最近用过的在前，项目的先后就是第一次碰到它的先后，置顶的排在最前面。
 * `folders` 是查过的项目，现在的文件夹用不用得了；没查过的不写不可用。
 */
export function toToolConversations(list: ToolList, recentCount: number, folders: ReadonlyMap<string, boolean> = new Map(), statuses = nothingKnown): ToolConversations {
  const { status, projects, problem } = list
  if (status === 'loading') return { status }
  if (status === 'failed') return { status, problem }
  const projectOf = mapProjects(list)
  const conversations = list.conversations.filter((summary) => isListed(list, summary))
  const recent = conversations.filter(({ pinned }) => !pinned)
  const draw = (summary: ChatConversationSummary) => toToolConversation(summary, projectOf.get(summary.conversationId), statuses)
  // 置顶只把对话移到最上面，原项目的菜单还要留着。未选择文件夹、临时归组和已移除的项目不留空行。
  const members = conversations.filter(({ conversationId, pinned }) => !pinned || (!list.removedIds.has(conversationId) && projectOf.get(conversationId)?.isDefaultWorkspace === false))
  const groups = new Map<string, Omit<ToolProject, 'conversations' | 'total'> & { conversations: ToolConversation[] }>()
  for (const summary of members) {
    const { projectFolder } = summary
    const project = projectOf.get(summary.conversationId)
    const id = project?.projectId ?? spareGroupId(projects, summary)
    let group = groups.get(id)
    if (!group) {
      const loose = project?.isDefaultWorkspace ?? projectFolder.isDefaultWorkspace
      group = {
        id,
        name: loose ? looseProjectName : project?.displayName ?? projectFolder.displayName,
        parentName: project?.parentName,
        loose,
        unsorted: project === undefined,
        missing: !loose && folders.get(id) === false,
        pinned: project?.pinned ?? false,
        conversations: [],
      }
      groups.set(id, group)
    }
    if (!summary.pinned) group.conversations.push(draw(summary))
  }
  const ordered = [...groups.values()].map((group) => ({ ...group, total: group.conversations.length }))
  return {
    status,
    problem,
    pinned: conversations.filter(({ pinned }) => pinned).map(draw),
    projects: [...ordered.filter(({ pinned }) => pinned), ...ordered.filter(({ pinned }) => !pinned)],
    recent: recent.slice(0, recentCount).map(draw),
    hasMoreRecent: recent.length > recentCount,
  }
}

/** 按名称找，也按项目名找：客户常常只记得是哪个文件夹里的。移除了的项目里的也找得到。 */
export function searchConversations(list: ToolList, text: string, statuses = nothingKnown): 'searching' | ReadonlyArray<ToolConversation> {
  if (list.status !== 'ready') return 'searching'
  const projectOf = mapProjects(list)
  const words = text.trim().toLocaleLowerCase()
  return list.conversations.map((summary) => toToolConversation(summary, projectOf.get(summary.conversationId), statuses)).filter(({ title, projectName }) => `${title}\n${projectName ?? ''}`.toLocaleLowerCase().includes(words))
}

/** 切到一个工具时先开哪一条：这次看过的那条还在就是它，不然是最近用过的。 */
export function pickConversation(list: ToolList | undefined, lastOpenedId: string | undefined): string | undefined {
  const ids = list ? list.conversations.filter((summary) => isListed(list, summary)).map(({ conversationId }) => conversationId) : []
  return lastOpenedId !== undefined && ids.includes(lastOpenedId) ? lastOpenedId : ids[0]
}

/** 列表里还没翻到的对话，在这里也认得出是哪个工具的、叫什么。 */
export function findSummary(lists: ToolListsState | undefined, conversationId: string): ChatConversationSummary | undefined {
  return Object.values(lists ?? {}).flatMap(({ conversations }) => conversations).find((summary) => summary.conversationId === conversationId)
}

function listProjects(lists: ToolListsState | undefined): ReadonlyArray<ChatProjectSummary> {
  return Object.values(lists ?? {}).flatMap(({ projects }) => projects)
}

export function findProject(lists: ToolListsState | undefined, conversationId: string): ChatProjectSummary | undefined {
  return listProjects(lists).find(({ conversationIds }) => conversationIds.includes(conversationId))
}

/** 能在里面新建、能打开文件夹的真项目。没选过文件夹的那一组、归组没读到的都不是。 */
export function findRealProject(lists: ToolListsState | undefined, projectId: string, providerId?: string): ChatProjectSummary | undefined {
  // 同一个项目在这一栏可能要带上一级文件夹才能分清，在另一栏却不用。
  const matches = (project: ChatProjectSummary) => project.projectId === projectId && !project.isDefaultWorkspace
  const local = providerId === undefined ? undefined : lists?.[providerId]?.projects.find(matches)
  return local ?? listProjects(lists).find(matches)
}

/** 这条对话在左栏的哪一组里，跟 `toToolConversations` 分出来的编号是同一个。 */
export function findGroupId(lists: ToolListsState | undefined, summary: ChatConversationSummary): string {
  return findProject(lists, summary.conversationId)?.projectId ?? spareGroupId(lists?.[summary.providerId]?.projects ?? [], summary)
}

/**
 * 能在原来的项目里另选文件夹的，给出里面的对话；同一个项目在几个工具里都有对话，这里是全部的。
 * 没选过文件夹的那一组不是项目，归组没读到的不知道是哪个项目，都没有。
 */
export function listProjectConversations(lists: ToolListsState | undefined, groupId: string): ReadonlyArray<string> {
  return listProjects(lists).filter(({ projectId, isDefaultWorkspace }) => projectId === groupId && !isDefaultWorkspace).flatMap(({ conversationIds }) => conversationIds)
}
