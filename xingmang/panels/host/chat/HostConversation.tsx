import { useEffect } from 'react'
import type { ChatConversationSummary, ChatHeldQuestion } from '../../../core/chat-contract'
import type { OpenFeatures } from '../../app/features'
import type { ConversationHeader } from '../../pages/conversation/ConversationFrame'
import { ConversationPage } from '../../pages/conversation/ConversationPage'
import { useSubmitOnce } from '../../ui/use-submit-once'
import { useLatestRequest } from '../latest-request'
import { canHoldQuestion, isMissingImage, retryImageChoice, retryImageConflict, retryProvider, toComposerAttachment, type ChatSession, type ChatSessionState } from './chat-session'
import { modelReadStatus, unfinishedComposerProps, usedPercentOf } from './composer-props'
import { describeMissing, missingChoiceHint } from './draft-extras'
import { describeMissingProvider, toSelection } from './provider-options'
import { buildSkillProps } from './skill-props'
import { useFreshSkills } from './use-fresh-skills'

export interface HostConversationProps {
  readonly chat: ChatSession
  readonly state: ChatSessionState
  readonly conversationId: string
  readonly openFeatures: OpenFeatures
  /** 不给就没有标题栏，放进别的页面的一格里用。 */
  readonly header?: Pick<ConversationHeader, 'back' | 'media'>
  /** 左边那一栏里已经知道的。内容读回来以前先写上名称，不会先是“对话”再跳成别的。 */
  readonly summary?: ChatConversationSummary
  /** 客户给这个项目改过名的，标题旁边写改过的那个。 */
  readonly projectName?: string
  /** 文件夹不在了，重新指一个，在新对话里接着用。 */
  onChooseFolder?(): Promise<void>
  onNewConversation(): void
  onRecharge(): void
  onOpenDisabledKeys(): void
  onOpenNetworkSettings?(): void
  onSignIn(): void
  /** 去安装、配置 AI 的那一页。 */
  onOpenAgents(): void
  onOpenSkills?(): void
  /** 换一家 AI 另开一段对话。一段对话从头到尾是同一家。 */
  onUseProvider?(providerId: string): void
  onOpenFolder?(): void
  onNotify(text: string): void
}

/** 仅供没有主程序判定的旧记录使用。 */
function legacySystemOpenable(path: string): boolean {
  return /\.(?:xlsx?|csv|md|txt|png|jpe?g|gif|webp|pdf|docx?|pptx?)$/i.test(path)
}

export function HostConversation(props: HostConversationProps) {
  return <ConversationVisit key={props.conversationId} {...props} />
}

function ConversationVisit(props: HostConversationProps) {
  const { chat, state, onNotify, conversationId: id } = props
  const visit = useLatestRequest()
  const submitOnce = useSubmitOnce()
  const view = state.conversations[id]
  const detail = view?.detail
  const movingFolder = state.folderMove?.from === id
  const stranded = props.header && detail && !detail.projectFolder.isDefaultWorkspace &&
    view?.outgoing?.status.kind === 'blocked' && view.outgoing.status.code === 'PROJECT_FOLDER_NOT_FOUND'
    ? view.outgoing.status : undefined
  const replacementId = stranded ? view.outgoing?.replacementId : undefined
  // 从项目菜单换过目录后，其他旧对话也能接上。只认这一次被退回的原句。
  useEffect(() => {
    if (!stranded || state.folderMove || view?.forking) return
    let current = true
    void chat.findReplacement(id, () => current)
    return () => { current = false }
  }, [chat, id, stranded, state.folderMove, view?.forking])
  const deepSeek = state.providers.find(candidate => candidate.id === 'dsh')

  useEffect(() => {
    chat.open(id)
  }, [chat, id, deepSeek])
  useFreshSkills(chat, id)

  const known = detail ?? state.list.items.find(({ conversationId }) => conversationId === id) ?? props.summary
  const providerId = known?.providerId ?? state.providerId
  const provider = retryProvider(state.providers.find((candidate) => candidate.id === providerId) ?? describeMissingProvider(providerId), view)
  const models = modelReadStatus(state, provider, chat)

  const missing = view?.missing ?? []
  const missingCount = missing.filter(extra => extra.kind === 'attachment').length
  const imageChoice = view && retryImageChoice(view)
  const otherMissing = imageChoice ? missing.filter(extra => extra.kind !== 'attachment' || extra.name !== '图片') : missing
  const reminder = [
    missingCount ? `还缺 ${missingCount} 个附件` : undefined,
    describeMissing(otherMissing),
    imageChoice && `原图没有保留文件名，用“${imageChoice.file.name}”补哪一张？`,
  ].filter(Boolean).join('。')
  const missingHint = imageChoice ? '请确认图片的位置，不补时可点“知道了”' : missingChoiceHint
  const retry = view?.outgoing && view.selectingRetry
  const imageConflict = view && retryImageConflict(view, provider)
  const replacement: 'none' | 'ready' | 'choose' | undefined = view?.outgoing?.refusedModel
    ? !provider.models.length ? 'none' : chat.choiceFor(id).modelId ? 'ready' : 'choose'
    : undefined
  const retryHint = retry && (replacement === 'none' ? '消息未发送，原话和附件仍在上方'
    : !provider.models.length ? undefined
    : replacement === 'choose' ? '请选择其他模型，再重试原消息'
    : imageConflict ? '请换一个能看图片的模型，或点「不重试了」'
    : `请选好模型和权限，再点原消息上的「${view.outgoing?.status.kind === 'unsent' ? '重新发送' : '重试'}」`)

  function retryControls(item?: ChatHeldQuestion) {
    const missing = (item ? chat.heldMissing(item) : view?.outgoingMissing) ?? []
    const needsImage = missing.some(isMissingImage)
    return {
      order: chat.retryOrder(id, item),
      missing: describeMissing(missing),
      onReselect: missing.some(extra => extra.kind === 'attachment') ? () => void chat.reselectRetryAttachments(id, item) : undefined,
      onPasteImage: needsImage ? () => void chat.reselectRetryAttachments(id, item, 'paste') : undefined,
      onReplaceImage: needsImage ? () => void chat.reselectRetryAttachments(id, item, 'replace-image') : undefined,
      replacement: item ? undefined : replacement,
      imageConflict: !item && imageConflict,
      modelName: !item ? provider.models.find(model => model.id === view?.retryChoice?.modelId)?.name : undefined,
      onChangeModel: !item ? (selecting: boolean) => chat.selectRetryModel(id, selecting) : undefined,
      onDismiss: () => chat.dismissRetry(id, item),
    }
  }

  const { onUseProvider } = props
  const { block: skillBlock, ...skillProps } = buildSkillProps({
    chat, state, provider, conversationId: id, onOpenAgents: props.onOpenAgents, onOpenSkills: props.onOpenSkills,
    switchTo: onUseProvider && { label: (name) => `用 ${name} 新建对话`, onSelect: onUseProvider },
  })

  function fork() {
    if (!props.header) return
    void chat.forkAndResend(id, visit.capture(), replacementId ?? undefined)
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
      header={props.header && { ...props.header, title: known?.title ?? '对话', folder: known && !known.projectFolder.isDefaultWorkspace ? { name: props.projectName ?? known.projectFolder.displayName } : undefined }}
      outgoing={stranded && view.outgoing ? { ...view.outgoing, checkingFolder: replacementId === undefined, hasReplacement: Boolean(replacementId) } : view?.outgoing}
      retry={view && canHoldQuestion(view) ? retryControls() : undefined}
      heldQuestions={view?.heldQuestions?.map(item => {
        const message = { text: item.retryText, attachments: chat.heldAttachments(item) }
        if (item.dismissed || item.unconfirmed) return { ...message, unconfirmed: item.unconfirmed, onRemove: () => chat.removeDismissed(id, item) }
        return { ...message, retry: retryControls(item), onResend: () => submitOnce(() => chat.retryHeld(id, item)) }
      })}
      forking={view?.forking}
      movingFolder={movingFolder || Boolean(stranded && view?.forking)}
      earlier={view?.earlier ?? 'idle'}
      earlierFailure={view?.earlierFailure}
      answeringRequestId={view?.answeringRequestId}
      questionLog={view?.questionLog}
      rechargedBalanceLabel={view?.rechargedBalanceLabel}
      canOpenNetworkSettings={!!props.onOpenNetworkSettings}
      diffs={view?.diffs ?? {}}
      isSystemOpenable={legacySystemOpenable}
      composer={{
        ...unfinishedComposerProps,
        ...skillProps,
        sendBlockedBy: view?.forking ? '正在新开对话，请稍候' : movingFolder ? '正在换到新文件夹' : models.block || retryHint || (reminder ? missingHint : skillBlock),
        onReloadModels: view?.forking || movingFolder ? undefined : models.reload,
        openFeatures: props.openFeatures,
        provider,
        text: view?.text ?? '',
        missing: !reminder ? undefined : {
          text: reminder,
          choices: imageChoice?.positions.map(({ number, index }) => ({
            label: `补第 ${number} 张图`, onChoose: () => chat.confirmRetryImage(id, imageChoice.file.attachmentId, index),
          })),
          onDismiss: () => chat.dismissMissing(id),
        },
        attachments: (view?.attachments ?? []).map(toComposerAttachment),
        ...(state.acceptsAttachments ? { onUpload: () => void chat.addAttachments(id, 'dialog'), onPasteFiles: () => void chat.addAttachments(id, 'paste'), onDropFiles: (dropped) => void chat.addAttachments(id, dropped) } : {}),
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
            case 'fork': return submitOnce(fork)
            // 没发成的那一句还用原来的编号；已经开始过又什么都没做的，按客户的原话重来一轮。
            case 'retry':
              if (turnId !== undefined) return chat.retry(id, turnId)
              if (view?.outgoing?.status.kind === 'blocked' && view.outgoing.status.code === 'CONVERSATION_IN_USE') return submitOnce(() => chat.resend(id))
              return chat.resend(id)
            case 'recharge': return props.onRecharge()
            case 'reload-models': return submitOnce(chat.reloadCatalog)
            case 'enable-key': return props.onOpenDisabledKeys()
            case 'network-settings': return props.onOpenNetworkSettings?.()
            case 'install':
            case 'configure': return props.onOpenAgents()
            case 'sign-in': return props.onSignIn()
            case 'new-conversation': return props.onNewConversation()
            case 'choose-folder': return submitOnce(async () => props.onChooseFolder?.())
          }
        },
        onResend: () => view?.retryChoice ? submitOnce(() => chat.resend(id)) : chat.resend(id),
        onReload: () => void chat.reload(id),
        onLoadEarlier: () => void chat.loadEarlier(id),
        onApproval: (requestId, decision) => void chat.respondToApproval(id, requestId, decision),
        onPlanDecision: (requestId, decision) => void chat.decidePlan(id, requestId, decision),
        onQuestion: (requestId, response) => void chat.answerQuestion(id, requestId, response),
        onLateAnswer: (text, requestId) => chat.answerLate(id, text, requestId),
        onNewConversation: props.onNewConversation,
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
