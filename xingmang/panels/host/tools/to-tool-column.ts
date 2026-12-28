import type { ChatConversationSummary } from '../../../core/index'
import { describeStatus } from '../../pages/history/history-list'
import type { ComposerProvider } from '../../pages/home/types'
import type { ColumnTool, ToolConversation, ToolConversations } from '../../pages/tool-column/types'
import { mostUrgent, type MarkStatus } from '../../ui/marks'
import type { ToolList, ToolListsState } from './tool-lists'

const looseProjectName = '未选择文件夹'

/** 客户自己停下的不算没做完，不亮记号。 */
function readMark(summary: ChatConversationSummary): MarkStatus | undefined {
  const status = describeStatus(summary, summary.pendingRequestKind)
  return status?.kind === 'stopped' ? undefined : status?.kind
}

export function toToolConversation(summary: ChatConversationSummary): ToolConversation {
  const { conversationId, title, updatedAt, projectFolder } = summary
  return { id: conversationId, title, status: readMark(summary), updatedAt, projectName: projectFolder.isDefaultWorkspace ? undefined : projectFolder.displayName }
}

/** 别的工具里等客户处理的、正在做的才亮。没做完的可能放了很久，一直亮着就没人看了。 */
function readToolStatus(list: ToolList | undefined): MarkStatus | undefined {
  return mostUrgent((list?.conversations ?? []).map(readMark).filter((status) => status !== 'failed'))
}

/** 换工具的菜单只列现在用得了的；正看着的这个卸载了也留着，不然不知道自己在哪。 */
export function toColumnTools(providers: ReadonlyArray<ComposerProvider>, lists: ToolListsState, currentId: string): ReadonlyArray<ColumnTool> {
  return providers.filter(({ id, unavailable }) => !unavailable || id === currentId).map(({ id, name, logo }) => ({ id, name, logo, status: readToolStatus(lists[id]) }))
}

/** 给的已经是最近用过的在前，项目的先后就是第一次碰到它的先后。 */
export function toToolConversations({ status, conversations, projects }: ToolList, recentCount: number): ToolConversations {
  if (status !== 'ready') return { status }
  const projectOf = new Map(projects.flatMap((project) => project.conversationIds.map((id) => [id, project] as const)))
  const groups = new Map<string, { id: string; name: string; loose: boolean; conversations: ToolConversation[] }>()
  for (const summary of conversations) {
    if (summary.pinned) continue
    const { projectFolder } = summary
    const project = projectOf.get(summary.conversationId)
    // 归组没读到的也要列出来，按它自己记的文件夹放，不能悄悄少一条。
    const id = project?.projectId ?? (projectFolder.isDefaultWorkspace ? projects.find(({ isDefaultWorkspace }) => isDefaultWorkspace)?.projectId ?? 'loose' : `folder:${projectFolder.folderId}`)
    const group = groups.get(id)
    if (group) group.conversations.push(toToolConversation(summary))
    else {
      const loose = project?.isDefaultWorkspace ?? projectFolder.isDefaultWorkspace
      groups.set(id, { id, name: loose ? looseProjectName : project?.displayName ?? projectFolder.displayName, loose, conversations: [toToolConversation(summary)] })
    }
  }
  const recent = conversations.filter(({ pinned }) => !pinned)
  return {
    status,
    pinned: conversations.filter(({ pinned }) => pinned).map(toToolConversation),
    projects: [...groups.values()].map((group) => ({ ...group, total: group.conversations.length })),
    recent: recent.slice(0, recentCount).map(toToolConversation),
    hasMoreRecent: recent.length > recentCount,
  }
}

/** 按名称找，也按项目名找：客户常常只记得是哪个文件夹里的。 */
export function searchConversations({ status, conversations }: ToolList, text: string): 'searching' | ReadonlyArray<ToolConversation> {
  if (status !== 'ready') return 'searching'
  const words = text.trim().toLocaleLowerCase()
  return conversations.map(toToolConversation).filter(({ title, projectName }) => `${title}\n${projectName ?? ''}`.toLocaleLowerCase().includes(words))
}

/** 切到一个工具时先开哪一条：这次看过的那条还在就是它，不然是最近用过的。 */
export function pickConversation(list: ToolList | undefined, lastOpenedId: string | undefined): string | undefined {
  const ids = (list?.conversations ?? []).map(({ conversationId }) => conversationId)
  return lastOpenedId !== undefined && ids.includes(lastOpenedId) ? lastOpenedId : ids[0]
}

/** 列表里还没翻到的对话，在这里也认得出是哪个工具的、叫什么。 */
export function findSummary(lists: ToolListsState | undefined, conversationId: string): ChatConversationSummary | undefined {
  return Object.values(lists ?? {}).flatMap(({ conversations }) => conversations).find((summary) => summary.conversationId === conversationId)
}
