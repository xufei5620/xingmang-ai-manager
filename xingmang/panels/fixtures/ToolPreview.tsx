import { useMemo, useState } from 'react'
import type { OpenFeatures } from '../app/features'
import { settleSelection } from '../pages/home/composer-state'
import type { ComposerSelection } from '../pages/home/types'
import { ToolLayout } from '../pages/tool-column/ToolLayout'
import { nameProject } from '../pages/tool-column/tool-column-view'
import { ToolStart } from '../pages/tool-column/ToolStart'
import type { ConversationOrder, ToolConversation, ToolConversations, ToolProject } from '../pages/tool-column/types'
import type { BackTarget } from '../ui/BackButton'
import type { ToastMessage } from '../ui/Toast'
import { openedConversation } from './conversation'
import { ConversationPreview } from './ConversationPreview'
import { composerProviders, composerSelections, composerSkills } from './home'
import { sampleTalks, sampleTools, toolNow, toToolConversations, type SampleTalks, type SampleToolId } from './tool-talks'

export interface ToolScene {
  tool?: SampleToolId
  /** 换掉这个工具平常那一份对话。 */
  talks?: SampleTalks
  status?: 'loading' | 'failed'
  /** 不写就是第一个项目里的第一条。 */
  activeId?: string
  startingIn?: string | null
  order?: ConversationOrder
  collapsed?: boolean
}

interface ToolPreviewProps {
  scene: ToolScene
  openFeatures: OpenFeatures
  back: BackTarget
  onShowAll(): void
  onNotify(message: ToastMessage): void
}

/** 用示例数据把一个工具的一栏跑起来：换工具、改名、置顶、移除、搜索都是真的改，只是不存。 */
export function ToolPreview({ scene, openFeatures, back, onShowAll, onNotify }: ToolPreviewProps) {
  const [toolId, setToolId] = useState<SampleToolId>(scene.tool ?? 'codex')
  const [talks, setTalks] = useState<Readonly<Record<SampleToolId, SampleTalks>>>(() => ({ ...sampleTalks, ...(scene.talks && { [scene.tool ?? 'codex']: scene.talks }) }))
  const [status, setStatus] = useState(scene.status)
  const [order, setOrder] = useState<ConversationOrder>(scene.order ?? 'project')
  const [collapsed, setCollapsed] = useState(scene.collapsed ?? false)
  const [found, setFound] = useState<ReadonlyArray<ToolConversation>>()
  const mine = talks[toolId]
  const firstId = mine.projects[0]?.conversations[0]?.id
  const [activeId, setActiveId] = useState(scene.startingIn === undefined ? scene.activeId ?? firstId : undefined)
  const [startingIn, setStartingIn] = useState<string | null>(scene.startingIn ?? null)
  const [text, setText] = useState('')
  const list: ToolConversations = useMemo(() => status ? { status } : toToolConversations(mine), [mine, status])
  const tool = sampleTools.find(({ id }) => id === toolId) ?? sampleTools[0]
  const provider = composerProviders.find(({ id }) => id === toolId)
  const [selection, setSelection] = useState<ComposerSelection>({ ...composerSelections[toolId], usedPercent: 0 })
  if (!tool || !provider) return null

  const notYet = () => onNotify({ text: '示例数据，不会真的执行' })
  const allConversations = [...mine.pinned, ...mine.projects.flatMap(({ conversations }) => conversations)]
  const active = allConversations.find(({ id }) => id === activeId)

  function change(update: (current: SampleTalks) => SampleTalks) {
    setTalks((current) => ({ ...current, [toolId]: update(current[toolId]) }))
  }
  function changeConversations(update: (conversations: ReadonlyArray<ToolConversation>) => ReadonlyArray<ToolConversation>) {
    change(({ pinned, projects }) => ({ pinned: update(pinned), projects: projects.map((project) => ({ ...project, conversations: update(project.conversations) })) }))
  }
  function changeProject(id: string, update: Partial<ToolProject>) {
    change((current) => ({ ...current, projects: current.projects.map((project) => project.id === id ? { ...project, ...update } : project) }))
  }
  function start(projectId: string | null) {
    setActiveId(undefined)
    setStartingIn(projectId)
  }
  function switchTool(id: string) {
    const next = sampleTools.find((candidate) => candidate.id === id)
    if (!next) return
    setToolId(next.id)
    setActiveId(talks[next.id].projects[0]?.conversations[0]?.id)
    setSelection({ ...composerSelections[next.id], usedPercent: 0 })
  }
  function pin(id: string, pinned: boolean) {
    const conversation = allConversations.find((candidate) => candidate.id === id)
    if (!conversation) return
    change((current) => ({
      pinned: pinned ? [...current.pinned, conversation] : current.pinned.filter((candidate) => candidate.id !== id),
      projects: current.projects.map((project) => {
        const others = project.conversations.filter((candidate) => candidate.id !== id)
        const home = pinned ? others.length < project.conversations.length : project.loose ? conversation.projectName === undefined : project.name === conversation.projectName
        return home ? { ...project, conversations: pinned ? others : [conversation, ...others], total: project.total + (pinned ? -1 : 1) } : project
      }),
    }))
  }
  function remove(id: string) {
    change((current) => ({
      pinned: current.pinned.filter((candidate) => candidate.id !== id),
      projects: current.projects.map((project) => {
        const conversations = project.conversations.filter((candidate) => candidate.id !== id)
        return { ...project, conversations, total: project.total - (project.conversations.length - conversations.length) }
      }),
    }))
    if (id === activeId) start(null)
    onNotify({ text: '已从列表移除' })
  }

  const startProject = mine.projects.find(({ id }) => id === startingIn)
  const folders = mine.projects.filter(({ id, loose, missing }) => !loose && !missing && id !== startingIn).map((project) => ({ id: project.id, name: nameProject(project) }))
  return (
    <ToolLayout
      tool={tool}
      tools={sampleTools}
      back={back}
      list={list}
      order={order}
      activeId={activeId}
      starting={activeId === undefined}
      startingIn={activeId === undefined && startingIn !== null ? startingIn : undefined}
      found={found}
      collapsed={collapsed}
      onCollapsedChange={setCollapsed}
      now={() => toolNow}
      actions={{
        onSwitchTool: switchTool,
        onStart: () => start(mine.projects.find(({ loose, conversations }) => !loose && conversations.some(({ id }) => id === activeId))?.id ?? null),
        onOpen: (id) => {
          setActiveId(id)
          changeConversations((conversations) => conversations.map((conversation) => conversation.id === id ? { ...conversation, unread: false } : conversation))
        },
        onShowAll,
        onReload: () => setStatus(undefined),
        onOrderChange: setOrder,
        onSearch: (wanted) => setFound(allConversations.filter(({ title }) => title.toLocaleLowerCase().includes(wanted.trim().toLocaleLowerCase()))),
        onOpenNativeApp: notYet,
        onRename: (id, title) => changeConversations((conversations) => conversations.map((conversation) => conversation.id === id ? { ...conversation, title } : conversation)),
        onPin: pin,
        onOpenInNativeApp: notYet,
        onExport: notYet,
        onRemove: remove,
        onStartInProject: start,
        onOpenFolder: notYet,
        onChooseFolder: (id) => changeProject(id, { missing: false }),
        onRenameProject: (id, name) => changeProject(id, { name: name ?? sampleTalks[toolId].projects.find((project) => project.id === id)?.name ?? '' }),
        onPinProject: (id, pinned) => {
          changeProject(id, { pinned })
          change((current) => ({ ...current, projects: [...current.projects].sort((left, right) => Number(right.pinned ?? false) - Number(left.pinned ?? false)) }))
        },
        onRemoveProject: (id) => {
          change((current) => ({ ...current, projects: current.projects.filter((project) => project.id !== id) }))
          onNotify({ text: '已从列表移除' })
        },
      }}
    >
      {(header) => active
        ? <ConversationPreview key={`${toolId}:${active.id}`} scenario={{ ...openedConversation, provider: toolId, title: active.title }} openFeatures={openFeatures} header={{ ...header, folder: active.projectName === undefined ? undefined : { name: active.projectName, onOpen: notYet } }} onNotify={onNotify} />
        : <ToolStart
            header={header}
            project={startProject && { name: nameProject(startProject), missing: startProject.missing, onChooseFolder: () => changeProject(startProject.id, { missing: false }) }}
            composer={{
              text,
              provider,
              selection,
              attachments: [],
              folders,
              folderId: null,
              skills: composerSkills,
              chosenSkillIds: [],
              desktopControl: 'off',
              openFeatures,
              voice: { status: 'needs-download', sizeLabel: '241 MB' },
              onTextChange: setText,
              onSelectionChange: (update) => setSelection((current) => settleSelection(provider, { ...current, ...update })),
              onSend: notYet,
              onUpload: notYet,
              onRemoveAttachment: notYet,
              onFolderChange: setStartingIn,
              onBrowseFolder: notYet,
              onSkillToggle: notYet,
              onDesktopControl: notYet,
              onInspiration: notYet,
              onVoiceDownload: notYet,
              onVoiceCancelDownload: notYet,
              onVoiceStart: notYet,
              onVoiceFinish: notYet,
              onMicrophoneSettings: notYet,
              onCompact: notYet,
            }}
          />}
    </ToolLayout>
  )
}
