import { useEffect, useState } from 'react'
import type { OpenFeatures } from '../../app/features'
import { ConversationPage } from '../../pages/conversation/ConversationPage'
import type { BackTarget } from '../../ui/BackButton'
import { useSubmitOnce } from '../../ui/use-submit-once'
import { useLatestRequest } from '../latest-request'
import { toComposerAttachment, type ChatSession, type ChatSessionState } from './chat-session'
import { unfinishedComposerProps, usedPercentOf } from './composer-props'
import { describeMissing } from './draft-extras'
import { describeMissingProvider, toSelection } from './provider-options'
import { buildSkillProps } from './skill-props'
import { useFreshSkills } from './use-fresh-skills'

export interface HostConversationProps {
  readonly chat: ChatSession
  readonly state: ChatSessionState
  readonly conversationId: string
  readonly openFeatures: OpenFeatures
  /** 不给就没有标题栏，放进别的页面的一格里用。 */
  readonly back?: BackTarget
  onNewConversation(): void
  onRecharge(): void
  onSignIn(): void
  /** 去安装、配置 AI 的那一页。 */
  onOpenAgents(): void
  onOpenSkills?(): void
  /** 换一家 AI 另开一段对话。一段对话从头到尾是同一家。 */
  onUseProvider?(providerId: string): void
  onOpenFolder?(): void
  onNotify(text: string): void
}

/** 系统里双击就能打开看的。程序、脚本不在里面，免得 AI 写的东西被一点就运行。 */
const openableExtensions = /\.(?:xlsx?|csv|md|txt|png|jpe?g|gif|webp|pdf|docx?|pptx?)$/i

export function HostConversation(props: HostConversationProps) {
  // 新开的对话只接管这一次打开的页面。回到历史再点原记录，仍然打开原记录。
  return <ConversationVisit key={props.conversationId} {...props} />
}

function ConversationVisit(props: HostConversationProps) {
  const { chat, state, onNotify } = props
  const [forkedId, setForkedId] = useState<string>()
  const id = props.back && forkedId ? forkedId : props.conversationId
  const visit = useLatestRequest()
  const submitOnce = useSubmitOnce()
  const view = state.conversations[id]
  const detail = view?.detail

  useEffect(() => {
    chat.open(id)
  }, [chat, id])
  useFreshSkills(chat, id)

  const providerId = detail?.providerId ?? state.list.items.find(({ conversationId }) => conversationId === id)?.providerId ?? state.providerId
  const provider = state.providers.find((candidate) => candidate.id === providerId) ?? describeMissingProvider(providerId)

  const missing = describeMissing(view?.missing ?? [])

  const { onUseProvider } = props
  const { block: skillBlock, ...skillProps } = buildSkillProps({
    chat, state, provider, conversationId: id, onOpenAgents: props.onOpenAgents, onOpenSkills: props.onOpenSkills,
    switchTo: onUseProvider && { label: (name) => `用 ${name} 新建对话`, onSelect: onUseProvider },
  })

  async function fork() {
    if (!props.back) return
    const current = visit.capture()
    const next = await chat.forkAndResend(id, current)
    if (next && current()) setForkedId(next)
  }

  function newConversation() {
    if (id !== props.conversationId) chat.carryUnsentHome(id)
    props.onNewConversation()
  }

  async function copy(text: string, done: string) {
    try {
      await navigator.clipboard.writeText(text)
      onNotify(done)
    } catch {
      onNotify('复制失败，请重试')
    }
  }

  return (
    <ConversationPage
      key={id}
      state={detail ? { status: 'ready', detail } : view?.status === 'failed' ? { status: 'failed', customerMessage: view.failedMessage } : { status: 'loading' }}
      header={props.back && { title: detail?.title ?? '对话', back: props.back }}
      outgoing={view?.outgoing}
      forking={view?.forking}
      earlier={view?.earlier ?? 'idle'}
      answeringRequestId={view?.answeringRequestId}
      questionLog={view?.questionLog}
      rechargedBalanceLabel={view?.rechargedBalanceLabel}
      diffs={view?.diffs ?? {}}
      isSystemOpenable={(path) => openableExtensions.test(path)}
      composer={{
        ...unfinishedComposerProps,
        ...skillProps,
        sendBlockedBy: view?.forking ? '正在新开对话，请稍候' : skillBlock,
        openFeatures: props.openFeatures,
        provider,
        text: view?.text ?? '',
        missing: missing === undefined ? undefined : { text: missing, onDismiss: () => chat.dismissMissing(id) },
        attachments: (view?.attachments ?? []).map(toComposerAttachment),
        ...(state.acceptsAttachments ? { onUpload: () => void chat.addAttachments(id, 'dialog'), onPasteFiles: () => void chat.addAttachments(id, 'paste') } : {}),
        onRemoveAttachment: (attachmentId) => chat.removeAttachment(id, attachmentId),
        selection: toSelection(provider, chat.choiceFor(id), usedPercentOf(detail?.contextUsage)),
        folders: [],
        folderId: null,
        onTextChange: (text) => chat.setText(id, text),
        onSelectionChange: (change) => chat.changeSelection(id, change),
        onSend: () => chat.send(id),
        onStop: () => void chat.stop(id),
        onBrowseFolder: () => undefined,
      }}
      actions={{
        onNoticeAction(action, turnId) {
          switch (action) {
            case 'continue': return chat.say(id, '继续')
            case 'fork': return submitOnce(() => void fork())
            // 没发成的那一句还用原来的编号；已经开始过又什么都没做的，按客户的原话重来一轮。
            case 'retry':
              if (turnId !== undefined) return chat.retry(id, turnId)
              if (view?.outgoing?.status.kind === 'blocked' && view.outgoing.status.code === 'CONVERSATION_IN_USE') return submitOnce(() => chat.resend(id))
              return chat.resend(id)
            case 'recharge': return props.onRecharge()
            case 'install':
            case 'configure': return props.onOpenAgents()
            case 'sign-in': return props.onSignIn()
            case 'new-conversation': return newConversation()
            case 'compact': return onNotify('暂不支持压缩上下文，请新建对话继续')
          }
        },
        onResend: () => chat.resend(id),
        onReload: () => void chat.reload(id),
        onLoadEarlier: () => void chat.loadEarlier(id),
        onApproval: (requestId, decision) => void chat.respondToApproval(id, requestId, decision),
        onPlanDecision: (requestId, decision) => void chat.decidePlan(id, requestId, decision),
        onQuestion: (requestId, response) => void chat.answerQuestion(id, requestId, response),
        onLateAnswer: (text, requestId) => chat.answerLate(id, text, requestId),
        onNewConversation: newConversation,
        onOpenFolder: props.onOpenFolder,
        // AI 写的网址不在允许打开的名单里，先给客户复制。
        onOpenLink: (url) => void copy(url, '链接已复制，请在浏览器中打开'),
        onCopy: (text) => void copy(text, '已复制'),
        onRequestDiff: (changeId) => void chat.requestDiff(id, changeId),
        onOpenFile: (changeId) => void chat.openFile(id, changeId),
        onRevealFile: (changeId) => void chat.revealFile(id, changeId),
      }}
    />
  )
}
