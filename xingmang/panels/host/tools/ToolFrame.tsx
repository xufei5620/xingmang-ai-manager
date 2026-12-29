import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { AgentsDomainService } from '../../../core/agents-contract'
import type { ChatUpdateProjectInput } from '../../../core/index'
import type { ConversationHeader } from '../../pages/conversation/ConversationFrame'
import type { ComposerProvider } from '../../pages/home/types'
import { ToolLayout } from '../../pages/tool-column/ToolLayout'
import type { BackTarget } from '../../ui/BackButton'
import type { ToastMessage } from '../../ui/Toast'
import type { UiDomainApi } from '../bridge'
import type { ChatSession } from '../chat/chat-session'
import { defaultColumnView, type ToolColumnView } from './column-views'
import { useNativeApp } from './native-app'
import type { TalkStatuses } from './talk-status'
import { findRealProject, searchConversations, toColumnTools, toToolConversations } from './to-tool-column'
import { useProjectFolderStates, type ToolColumns } from './use-tool-columns'

export interface ToolFrameProps {
  readonly chat: ChatSession
  readonly columns: ToolColumns
  readonly statuses: TalkStatuses
  readonly provider: ComposerProvider
  readonly providers: ReadonlyArray<ComposerProvider>
  /** 正看着的那条。正在新建时没有。 */
  readonly activeId?: string
  readonly choosingFolder: boolean
  readonly starting: boolean
  /** 正要在哪个项目里新建。 */
  readonly startingIn?: string
  readonly back: BackTarget
  /** 没接通时没有「打开原版」。 */
  readonly agents: UiDomainApi<AgentsDomainService> | undefined
  onSwitchTool(providerId: string): void
  onStart(): void
  onStartInProject(projectId: string): void
  onOpen(conversationId: string): void
  onRemove(conversationId: string): void
  /** 项目从这一栏移除了，跟着不再列出来的是这几条。 */
  onRemovedProject(projectId: string, conversationIds: ReadonlyArray<string>): void
  onChooseFolder(projectId: string): void
  onShowAll(): void
  showToast(message: ToastMessage): void
  children(header: Pick<ConversationHeader, 'back' | 'media'>): ReactNode
}

/** 按时间排时一次多列这么多，对话多的客户不用一下子全画出来。 */
const recentStep = 60

/** 一个 AI 工具的对话：左边是它自己的一栏，在里面怎么切，这一栏都不重来。 */
export function ToolFrame({ chat, columns, statuses, provider, providers, activeId, choosingFolder, starting, startingIn, back, agents, showToast, children, ...actions }: ToolFrameProps) {
  const { lists, folders, views } = columns
  const state = useSyncExternalStore(lists.subscribe, lists.getState, lists.getState)
  const available = useProjectFolderStates(columns)
  const toolId = provider.id
  const view = useSyncExternalStore(views.subscribe, views.getState, views.getState)[toolId] ?? defaultColumnView
  const list = state[toolId]
  // 平时只先读用得了的那几个；没装的点开旧对话才来到这里。
  useEffect(() => {
    lists.load(toolId)
    void views.load(toolId)
  }, [lists, views, toolId])
  const [searchText, setSearchText] = useState('')
  const [recent, setRecent] = useState({ toolId, count: recentStep })
  const recentCount = recent.toolId === toolId ? recent.count : recentStep
  const conversations = useMemo(() => list ? toToolConversations(list, recentCount, available, statuses) : { status: 'loading' as const }, [list, recentCount, available, statuses])
  const found = useMemo(() => list && searchText.trim() !== '' ? searchConversations(list, searchText, statuses) : undefined, [list, searchText, statuses])
  const tools = useMemo(() => toColumnTools(providers, state, toolId, statuses), [providers, state, toolId, statuses])
  const openNativeApp = useNativeApp(agents, toolId, showToast, activeId)

  const onViewChange = (change: Partial<ToolColumnView>) => views.change(toolId, change)
  const idsIn = (id: string) => list?.projects.find(({ projectId }) => projectId === id)?.conversationIds ?? []

  function removeProject(projectId: string) {
    const kept = new Set(list?.conversations.filter(({ pinned }) => pinned).map(({ conversationId }) => conversationId))
    const removed = idsIn(projectId).filter((id) => !kept.has(id))
    void updateProject({ projectId, action: 'remove', providerId: toolId }, () => {
      showToast({ text: '已从列表移除' })
      actions.onRemovedProject(projectId, removed)
    })
  }

  async function updateProject(input: ChatUpdateProjectInput, onDone?: () => void) {
    const result = await lists.updateProject(input)
    if (result.ok) return onDone?.()
    // 换了登录，这一栏已经是另一个人的了。
    if (result.error.code === 'ACCOUNT_SWITCHED') return
    const badName = input.action === 'rename' && result.error.code === 'INVALID_INPUT'
    showToast({ text: badName ? '项目名称中有不支持的符号，请换一个' : result.error.customerMessage || '操作未完成，请重试' })
  }

  return (
    <ToolLayout
      tool={provider}
      tools={tools}
      back={back}
      list={conversations}
      order={view.order}
      activeId={activeId}
      starting={starting}
      startingIn={idsIn(startingIn ?? '').length > 0 ? startingIn : undefined}
      found={found}
      choosingFolder={choosingFolder}
      collapsed={view.collapsed}
      onCollapsedChange={(collapsed) => onViewChange({ collapsed })}
      actions={{
        onSwitchTool: actions.onSwitchTool,
        onStart: actions.onStart,
        onOpen: actions.onOpen,
        onShowAll: actions.onShowAll,
        onReload: () => lists.reload(toolId),
        onOrderChange: (order) => onViewChange({ order }),
        onSearch: setSearchText,
        onLoadMoreRecent: () => setRecent({ toolId, count: recentCount + recentStep }),
        onOpenNativeApp: openNativeApp,
        onRename: (id, title) => void chat.rename(id, title),
        onPin: (id, pinned) => void chat.pin(id, pinned),
        onExport: (id) => void chat.exportConversation(id),
        onRemove: actions.onRemove,
        onLookAtProject: (projectId) => {
          if (findRealProject(state, projectId)) void folders.check(projectId)
        },
        onStartInProject: actions.onStartInProject,
        // 没打开的原因主程序会说。顺便再看一眼，不在了的那一行要跟着写明。
        onOpenFolder: (projectId) => void chat.openProject(projectId).then(() => folders.check(projectId)),
        onChooseFolder: actions.onChooseFolder,
        onRenameProject: (projectId, displayName) => void updateProject({ projectId, action: 'rename', displayName }),
        onPinProject: (projectId, pinned) => void updateProject({ projectId, action: 'pin', providerId: toolId, pinned }),
        onRemoveProject: removeProject,
      }}
    >
      {children}
    </ToolLayout>
  )
}
