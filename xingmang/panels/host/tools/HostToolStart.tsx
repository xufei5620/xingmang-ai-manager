import { useEffect, useRef } from 'react'
import type { OpenFeatures } from '../../app/features'
import type { ConversationHeader } from '../../pages/conversation/ConversationFrame'
import type { ComposerProvider } from '../../pages/home/types'
import { ToolStart, type StartingProject } from '../../pages/tool-column/ToolStart'
import { toComposerAttachment, type ChatSession, type ChatSessionState } from '../chat/chat-session'
import { unfinishedComposerProps } from '../chat/composer-props'
import { describeMissing, missingChoiceHint } from '../chat/draft-extras'
import { emptyChoice, toSelection } from '../chat/provider-options'
import { buildSkillProps } from '../chat/skill-props'
import { useFreshSkills } from '../chat/use-fresh-skills'
import { useLatestRequest } from '../latest-request'

export interface HostToolStartProps {
  readonly chat: ChatSession
  readonly state: ChatSessionState
  readonly provider: ComposerProvider
  readonly openFeatures: OpenFeatures
  readonly header: Pick<ConversationHeader, 'back' | 'media'>
  /** 在哪个已有的项目里新建。没有就照选好的文件夹。 */
  readonly project?: StartingProject
  /** 要用到项目的文件夹了，看看它还在不在。 */
  onCheckProject(projectId: string): void
  /** 对话建好了就打开它，不等回答。客户已经走开了就不叫，不把人拉回来。 */
  onOpenConversation(id: string): void
  onOpenAgents(): void
  onOpenSkills(): void
  /** 这个 AI 用不了技能，换一家来新建。 */
  onUseProvider(providerId: string): void
}

/**
 * 直接用这个工具开始一段新对话。跟首页是同一份草稿：哪边写了一半，到另一边接着写；
 * 首页选着哪一家不跟着变。
 */
export function HostToolStart({ chat, state, provider, openFeatures, header, project, onCheckProject, onOpenConversation, onOpenAgents, onOpenSkills, onUseProvider }: HostToolStartProps) {
  const providerId = provider.id
  const input = useRef<HTMLTextAreaElement>(null)
  useFreshSkills(chat, null, providerId)
  const visit = useLatestRequest()
  const usable = !provider.unavailable
  useEffect(() => {
    if (usable) void chat.loadDefaults(providerId)
  }, [chat, providerId, usable])
  useEffect(() => input.current?.focus(), [providerId])

  const projectId = state.startProject?.projectId
  // 去恢复了文件夹、插上了硬盘再回来，不用重新点一遍。
  useEffect(() => {
    if (projectId === undefined) return undefined
    const look = () => onCheckProject(projectId)
    look()
    window.addEventListener('focus', look)
    return () => window.removeEventListener('focus', look)
  }, [projectId])

  const missing = describeMissing(state.homeMissing)
  const { block: skillBlock, ...skillProps } = buildSkillProps({
    chat, state, provider, conversationId: null, onOpenAgents, onOpenSkills,
    switchTo: { label: (name) => `用 ${name} 新建对话`, onSelect: onUseProvider },
  })

  async function send() {
    if (missing) return
    const stillHere = visit.capture()
    const id = await chat.sendFromHome(providerId)
    if (id !== undefined && stillHere()) onOpenConversation(id)
    // 没建成可能就是文件夹刚没了，写到中间那一格上，不只靠底下闪一句。
    if (id === undefined && projectId !== undefined && stillHere()) onCheckProject(projectId)
  }

  return (
    <ToolStart
      header={header}
      project={project}
      composer={{
        ...unfinishedComposerProps,
        ...skillProps,
        textareaRef: input,
        openFeatures,
        provider,
        text: state.homeText,
        missing: missing === undefined ? undefined : { text: missing, onDismiss: () => chat.dismissMissing(null) },
        attachments: state.homeAttachments.map(toComposerAttachment),
        ...(state.acceptsAttachments ? { onUpload: () => void chat.addAttachments(null, 'dialog', providerId), onPasteFiles: () => void chat.addAttachments(null, 'paste', providerId), onDropFiles: (dropped) => void chat.addAttachments(null, dropped, providerId) } : {}),
        onRemoveAttachment: (attachmentId) => chat.removeAttachment(null, attachmentId),
        selection: toSelection(provider, state.choices[providerId] ?? emptyChoice, null, state.notices[providerId]),
        folders: state.folders,
        folderId: state.folderId,
        sendBlockedBy: state.creating ? '正在新建对话' : project?.missing ? '工作文件夹不可用，请重新选择' : missing ? missingChoiceHint : skillBlock,
        onTextChange: chat.setHomeText,
        onSelectionChange: (change) => chat.changeHomeSelection(change, providerId),
        onSend: () => void send(),
        onFolderChange: chat.selectFolder,
        onBrowseFolder: () => void chat.browseFolder(),
      }}
    />
  )
}
