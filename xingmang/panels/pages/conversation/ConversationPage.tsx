import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ChatConversationDetail, ChatErrorCode, ChatPlanDecision } from '../../../core/chat-contract'
import { Button, IconButton, MenuRow, SettlingButton } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { useSubmitOnceShown } from '../../ui/use-submit-once'
import '../history/history.css'
import { pasteFiles } from '../home/Composer'
import { questionDraftId } from '../shared/question-drafts'
import { ApprovalCard, PlanCard } from './ApprovalCard'
import { AssistantRow, UserBubble, type BubbleAttachment } from './Bubbles'
import { ConversationComposer, type ConversationComposerMenu, type ConversationComposerProps } from './ConversationComposer'
import { ConversationFrame, type ConversationHeader } from './ConversationFrame'
import { ClockContext } from './elapsed'
import type { FileDiff } from './FileChanges'
import { findLast } from './find-last'
import { writeLateAnswer, type QuestionResponse } from './question-draft'
import { mergeQuestionRecords, type QuestionLogEntry } from './question-log'
import { QuestionCard } from './QuestionCard'
import type { NoticeActionId, SendFailure } from './stop-notice'
import { Shimmer, StopCard, TurnView, type StopProgress, type TranscriptActions, type TranscriptProviderInfo } from './TranscriptView'
import { groupTurns } from './transcript'
import { useTranscriptScroll } from './use-transcript-scroll'
import { WorkPanel } from './WorkPanel'
import { collectChanges } from './work-panel'

export type ConversationState =
  | { status: 'loading' }
  /** 主程序说得出原因时带上，例如这段记录已经被那家工具删掉。 */
  | { status: 'failed'; customerMessage?: string }
  | { status: 'ready'; detail: ChatConversationDetail }

/** 点了发送、工具还没有接下来的那一句。接下来以后就在对话里了，这一份要清掉。 */
export interface OutgoingMessage {
  text: string
  hasReplacement?: boolean
  checkingFolder?: boolean
  attachments: ReadonlyArray<BubbleAttachment>
  status:
    | { kind: 'sending' }
    | { kind: 'unsent' }
    /** 星芒没让它发出去，例如还没安装、余额不足。 */
    | (SendFailure & { kind: 'blocked'; code: ChatErrorCode; modelId?: string })
}

interface RetryControls {
  replacement?: 'none' | 'ready' | 'choose'
  missing?: string
  order?: { names: readonly string[]; nextPosition?: number; onConfirm(): void; onReset(): void }
  onReselect?(): void
  onPasteImage?(): void
  onReplaceImage?(): void
  imageConflict?: boolean
  modelName?: string
  onChangeModel?(selecting: boolean): void
  onDismiss(): void
}

export interface ConversationPageActions extends Omit<TranscriptActions, 'onNoticeAction' | 'onOpenFolder' | 'onReopenQuestion'> {
  /** “更换模型”由页面自己打开模型菜单，不会传出来。 */
  onNoticeAction(action: Exclude<NoticeActionId, 'change-model'>, turnId: string | undefined): void
  onResend(): void
  onReload(): void
  onLoadEarlier(): void
  onApproval(requestId: string, decision: 'allow-once' | 'deny'): void
  onPlanDecision(requestId: string, decision: ChatPlanDecision): void
  onQuestion(requestId: string, response: QuestionResponse): void
  /** 跳过、过期以后补答的，当一句新的话发出去。工具收下以后把那条提问记成已经补过。 */
  onLateAnswer(text: string, requestId: string): void
  /** 没给的不显示，不留着点了没反应。 */
  onOpenFolder?(): void
  onNewConversation?(): void
  onOpenNativeApp?(): void
  onContinueInTerminal?(): void
}

export interface ConversationPageProps extends StopProgress {
  /** 不给就只有内容和输入框，放进别的页面的一格里用。 */
  header?: ConversationHeader
  state: ConversationState
  composer: Omit<ConversationComposerProps, 'running' | 'stopping' | 'textareaRef' | 'menu' | 'onMenuChange' | 'usageExcludesSubagents'>
  outgoing?: OutgoingMessage
  retry?: RetryControls
  heldQuestions?: ReadonlyArray<{ text: string; attachments: readonly BubbleAttachment[]; unconfirmed?: boolean; retry?: RetryControls; onResend?(): void; onRemove?(): void }>
  forking?: boolean
  /** 没发出去的那一句正往新文件夹里的对话搬，搬完以前不能再动它。 */
  movingFolder?: boolean
  earlier: 'idle' | 'loading' | 'failed'
  earlierFailure?: { customerMessage: string; retryable: boolean }
  compacting?: boolean
  /** 正在交上去的那一条批准。这时再点不算。 */
  answeringRequestId?: string
  /** 问过客户什么、怎么答的，见 question-log.ts。 */
  questionLog?: ReadonlyArray<QuestionLogEntry>
  diffs: Readonly<Record<string, FileDiff>>
  isSystemOpenable(relativePath: string): boolean
  actions: ConversationPageActions
  /** 一打开就把右边的“文件、过程”摊开。平时收着，改过文件以后标题栏上才有按钮。 */
  workPanelOpen?: boolean
  /** 只有截图比对时才给，平时用电脑的时间。 */
  now?(): number
}

function MoreMenu({ providerName, actions }: { providerName: string; actions: ConversationPageActions }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const { onOpenNativeApp, onContinueInTerminal, onOpenFolder } = actions
  if (!onOpenNativeApp && !onContinueInTerminal && !onOpenFolder) return null
  function choose(action: () => void) {
    setOpen(false)
    action()
  }
  return (
    <>
      <IconButton ref={anchor} icon="ellipsis" iconSize={19} label="更多" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
      {open && (
        <Popover compact anchor={anchor} boundary={anchor} width={250} label="更多" onClose={() => setOpen(false)}>
          <PopoverCard>
            {onOpenNativeApp && <MenuRow icon="external-link" label={`在 ${providerName} 中打开`} onSelect={() => choose(onOpenNativeApp)} />}
            {onContinueInTerminal && <MenuRow icon="terminal" label="在命令行中继续" onSelect={() => choose(onContinueInTerminal)} />}
            {onOpenFolder && <MenuRow icon="folder-open" label="打开文件夹" onSelect={() => choose(onOpenFolder)} />}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

function Skeleton() {
  return <div className="conversation-skeleton" role="status" aria-label="正在读取对话"><i className="bubble" /><i /><i /><i /><i className="bubble second" /><i /><i /></div>
}

function ReadFailed({ customerMessage, onReload }: { customerMessage?: string; onReload(): void }) {
  return (
    <div className="conversation-unreadable" role="alert">
      <Icon name="message-circle-x" size={30} /><b>对话内容读取失败</b>
      {customerMessage && <small>{customerMessage}</small>}
      <Button variant="primary" onClick={onReload}><Icon name="refresh-cw" size={16} />重新读取</Button>
    </div>
  )
}

interface UnsentDecision {
  conversationId: string
  heldIndex?: number
  message: Pick<OutgoingMessage, 'text' | 'attachments'>
  action: 'dismiss' | 'remove'
  unconfirmed?: boolean
  confirm(): void
}

function stillApplies(decision: UnsentDecision, props: ConversationPageProps): boolean {
  const { conversationId, heldIndex, message, action } = decision
  if (props.state.status !== 'ready' || props.state.detail.conversationId !== conversationId) return false
  // 补图晚到时，原消息已经换了；不能拿看见新图之前的决定去删它。
  if (heldIndex === undefined) return props.outgoing === message && !!props.retry
  const held = props.heldQuestions?.[heldIndex]
  return !!held && (action === 'remove' ? !!held.onRemove : !!held.retry) && held.text === message.text
    && held.attachments.length === message.attachments.length && held.attachments.every(({ key }, i) => key === message.attachments[i].key)
}

function UnsentDialog({ decision, onClose }: { decision: UnsentDecision; onClose(): void }) {
  const guard = useSubmitOnceShown()
  const remove = decision.action === 'remove'
  const removing = decision.unconfirmed ? '消息' : '未发送的消息'
  const hasFiles = decision.message.attachments.some(({ icon }) => icon !== 'wand-sparkles')
  return (
    <Dialog label={remove ? `移除${removing}` : '放弃重试'} width={420} className="history-remove-dialog" onClose={onClose}>
      <h2>{remove ? `移除这条${removing}？` : '放弃重试这条消息？'}</h2>
      <p>{remove ? '这条消息的文字会被删除，无法恢复。输入框里的草稿不受影响。' : '文字会保留，仍可复制，但不能再直接重试这条消息。'}</p>
      {!remove && hasFiles && <p>附件会从这条消息移除。只有这条消息在用的临时截图会被删除，无法恢复。</p>}
      <div className="xm-dialog-actions">
        <Button data-autofocus onClick={onClose}>取消</Button>
        <SettlingButton variant="danger" guard={guard} onSubmit={() => { onClose(); decision.confirm() }}>{remove ? '移除' : '放弃重试'}</SettlingButton>
      </div>
    </Dialog>
  )
}

function RetryNote({ retry, onResend, disabled }: { retry: RetryControls; onResend?: () => void; disabled: boolean }) {
  return (
    <div className="conversation-unsent conversation-retry" role="status" onPaste={event => pasteFiles(event, disabled || retry.order ? undefined : retry.onPasteImage)}>
      {retry.order ? (
        <>
          <span>{retry.order.nextPosition ? '附件显示的名称相同，请按发送顺序逐个选择' : '有附件重名，请核对发送顺序'}</span>
          <ol aria-label="附件发送顺序">
            {retry.order.names.map((name, index) => <li key={index}>{name}</li>)}
          </ol>
          <Button variant="quiet" disabled={disabled} onClick={retry.order.onReset}>重选顺序</Button>
          {retry.order.nextPosition
            ? <Button variant="quiet" disabled={disabled} onClick={retry.onReselect}>选择第 {retry.order.nextPosition} 个附件</Button>
            : <Button variant="quiet" disabled={disabled} onClick={retry.order.onConfirm}>确认附件顺序</Button>}
        </>
      ) : retry.replacement ? (
        <>
          <span>{retry.replacement === 'none' ? '原模型的付款分组不可用，暂时没有其他可用模型' : '原模型或付款分组不可用，消息未发送'}</span>
          {retry.replacement === 'choose' && <Button variant="quiet" disabled={disabled} onClick={() => retry.onChangeModel?.(true)}>更换模型</Button>}
          {retry.replacement === 'ready' && <Button variant="quiet" disabled={disabled} onClick={onResend}>重试</Button>}
        </>
      ) : retry.imageConflict ? (
        <>
          <span>这个模型看不了图片</span>
          <Button variant="quiet" disabled={disabled} onClick={() => retry.onChangeModel?.(true)}>换一个模型</Button>
        </>
      ) : (
        <>
          {retry.modelName && <Button variant="quiet" disabled={disabled} onClick={() => retry.onChangeModel?.(true)}>原消息使用 {retry.modelName}<Icon name="chevron-down" size={14} /></Button>}
          {retry.missing && <span>{retry.missing}</span>}
          {retry.onReselect && <Button variant="quiet" disabled={disabled} onClick={retry.onReselect}>重新选择附件</Button>}
          {retry.onPasteImage && <Button variant="quiet" disabled={disabled} onClick={retry.onPasteImage}>粘贴图片</Button>}
          {retry.onReplaceImage && <Button variant="quiet" disabled={disabled} onClick={retry.onReplaceImage}>选择其他图片</Button>}
          {onResend && !retry.onReselect && <><span>未发送</span><Button variant="quiet" disabled={disabled} onClick={onResend}>重新发送</Button></>}
        </>
      )}
      <Button variant="quiet" aria-haspopup="dialog" disabled={disabled} onClick={retry.onDismiss}>不重试了</Button>
    </div>
  )
}

function Outgoing({ message, providerName, providerLogo, modelName, canChangeModel, canCompact, canFork, canChooseFolder, inDefaultWorkspace, movingFolder, onResend, onNoticeAction, retry, disabled, reloadInComposer, ...progress }: { message: OutgoingMessage; canFork: boolean; canChooseFolder: boolean; inDefaultWorkspace: boolean; movingFolder?: boolean; onResend(): void; onNoticeAction: TranscriptActions['onNoticeAction']; retry?: RetryControls; disabled: boolean; reloadInComposer: boolean } & TranscriptProviderInfo & StopProgress) {
  const { status, text, attachments } = message
  return (
    <div className="conversation-turn">
      <UserBubble text={text} attachments={attachments} note={retry
        ? <RetryNote retry={retry} disabled={disabled} onResend={status.kind === 'unsent' || retry.replacement === 'ready' ? onResend : undefined} />
        : status.kind === 'unsent' && <div className="conversation-unsent" role="status"><Icon name="circle-alert" size={15} />未发送<Button variant="quiet" onClick={onResend}>重新发送</Button></div>} />
      {status.kind !== 'unsent' && !retry?.replacement && (
        <AssistantRow logo={providerLogo}>
          {status.kind === 'sending'
            ? <Shimmer>正在启动 {providerName}</Shimmer>
            : <StopCard cause={{
              ...status, unsent: true, hasProgress: false, providerName, modelName, canChangeModel, canCompact, reloadInComposer,
              canFork: disabled ? undefined : canFork, canChooseFolder, inDefaultWorkspace, movingFolder,
              hasReplacement: message.hasReplacement, checkingFolder: message.checkingFolder,
            }} onAction={onNoticeAction} {...progress} />}
        </AssistantRow>
      )}
    </div>
  )
}

/** 动作每次都是新的函数时，几十轮对话会跟着全部重画。这里给一份从头到尾不变的，点的时候再去取最新的。 */
function useStableActions(actions: ConversationPageActions, openModelMenu: () => void, onReopenQuestion: (requestId: string) => void): TranscriptActions {
  const latest = useRef({ actions, openModelMenu })
  useEffect(() => {
    latest.current = { actions, openModelMenu }
  })
  const canOpenFolder = actions.onOpenFolder !== undefined
  return useMemo(() => ({
    onOpenLink: (url) => latest.current.actions.onOpenLink(url),
    onCopy: (text, kind) => latest.current.actions.onCopy(text, kind),
    onRequestDiff: (changeId) => latest.current.actions.onRequestDiff(changeId),
    onOpenFile: (changeId) => latest.current.actions.onOpenFile(changeId),
    onRevealFile: (changeId) => latest.current.actions.onRevealFile(changeId),
    onReopenQuestion,
    onOpenFolder: canOpenFolder ? () => latest.current.actions.onOpenFolder?.() : undefined,
    onNoticeAction: (action, turnId) => action === 'change-model' ? latest.current.openModelMenu() : latest.current.actions.onNoticeAction(action, turnId),
  }), [canOpenFolder, onReopenQuestion])
}

const waitingKinds = { permission: 'approval', plan: 'plan', question: 'question' } as const

function groupQuestions(log: ReadonlyArray<QuestionLogEntry> = []): ReadonlyMap<string, ReadonlyArray<QuestionLogEntry>> {
  const groups = new Map<string, QuestionLogEntry[]>()
  for (const entry of log) groups.set(entry.turnId, [...groups.get(entry.turnId) ?? [], entry])
  return groups
}

export function ConversationPage(props: ConversationPageProps) {
  const { state, composer, outgoing, actions, earlier, rechargedBalanceLabel, installPercent } = props
  const [menu, setMenu] = useState<ConversationComposerMenu | null>(null)
  const [decision, setDecision] = useState<UnsentDecision>()
  const [reopenedId, setReopenedId] = useState<string>()
  const [panelOpen, setPanelOpen] = useState(props.workPanelOpen ?? false)
  const view = useRef<HTMLDivElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const detail = state.status === 'ready' ? state.detail : undefined
  const turns = useMemo(() => groupTurns(detail?.messages ?? []), [detail?.messages])
  const changes = useMemo(() => collectChanges(detail?.messages ?? []), [detail?.messages])
  const { provider } = composer
  const modelName = provider.models.find(({ id }) => id === (detail?.modelId ?? composer.selection.modelId))?.name
  const canChangeModel = provider.models.length > 0
  const identity = { providerName: provider.name, providerLogo: provider.logo, modelName, canChangeModel, canCompact: !!composer.onCompact, canOpenNetworkSettings: props.canOpenNetworkSettings }
  const refusedModelId = outgoing?.status.kind === 'blocked' ? outgoing.status.modelId : undefined
  const refusedModelName = refusedModelId && provider.models.find(({ id }) => id === refusedModelId)?.name
  const request = detail?.pendingRequest ?? undefined
  const stopping = detail?.runState === 'stopping'
  const running = outgoing?.status.kind === 'sending' || stopping || detail?.runState === 'running' || detail?.runState === 'awaiting-answer'
  const canFork = props.header !== undefined && detail?.providerId === 'codex'
  const retryDisabled = running || !!props.forking || !!props.movingFolder || !!request
  if (decision && (retryDisabled || !stillApplies(decision, props))) setDecision(undefined)
  function askUnsent(action: UnsentDecision['action'], confirm: () => void, heldIndex?: number) {
    const held = heldIndex === undefined ? undefined : props.heldQuestions?.[heldIndex]
    const message = heldIndex === undefined ? outgoing : held
    // 两条原话可以一模一样。确认时只调用点下那一条自带的动作，不能按位置重新找。
    if (detail && message && !retryDisabled) setDecision({ conversationId: detail.conversationId, heldIndex, message, action, unconfirmed: held?.unconfirmed, confirm })
  }
  function retryControls(retry: RetryControls, heldIndex?: number): RetryControls {
    const controls = { ...retry, onDismiss: () => askUnsent('dismiss', retry.onDismiss, heldIndex) }
    return heldIndex === undefined ? { ...controls, onChangeModel: openModelMenu } : controls
  }
  function openModelMenu() {
    if (!canChangeModel) return
    props.retry?.onChangeModel?.(true)
    setMenu('model')
  }
  function changeMenu(next: ConversationComposerMenu | null) {
    if (menu === 'model' && next !== menu) props.retry?.onChangeModel?.(false)
    setMenu(next)
  }
  useEffect(() => {
    if (menu === 'model' && !canChangeModel) {
      props.retry?.onChangeModel?.(false)
      setMenu(null)
    }
  }, [menu, canChangeModel, props.retry])
  const questionLog = useMemo(() => mergeQuestionRecords(detail?.messages ?? [], props.questionLog), [detail?.messages, props.questionLog])
  const questionsByTurn = useMemo(() => groupQuestions(questionLog), [questionLog])
  // 补答的卡片也占输入框的位置；又来了要客户处理的事，或者又开始做事了，就先让开。
  const reopened = running || request ? undefined : questionLog.find(({ requestId, settled }) => requestId === reopenedId && !settled)
  const usage = detail?.contextUsage
  const { lastStopReason, lastStopHasProgress, lastStopRequestSent } = detail ?? {}
  const lastStop = useMemo(() => ({ lastStopReason, lastStopHasProgress, lastStopRequestSent }), [lastStopReason, lastStopHasProgress, lastStopRequestSent])
  const stable = useStableActions(actions, openModelMenu, setReopenedId)
  const hasEarlier = Boolean(detail?.historyPagination?.hasEarlier)
  const earlierMessage = earlier === 'failed' ? props.earlierFailure?.customerMessage || '较早的内容读取失败' : undefined
  const loadEarlier = earlier === 'failed' && props.earlierFailure?.retryable === false ? undefined : actions.onLoadEarlier
  const sentCount = (findLast(detail?.messages ?? [], ({ role }) => role === 'user')?.messageId ?? '') + (outgoing ? `:${outgoing.text}` : '')
  const { away, jumpToLatest } = useTranscriptScroll({
    view,
    firstTurnId: turns[0]?.turnId,
    sentKey: `${detail?.conversationId ?? ''}:${sentCount}`,
    onNearTop: hasEarlier && earlier === 'idle' ? actions.onLoadEarlier : undefined,
  })

  // 批准完、计划要接着改时，光标回到输入框；客户已经点到别处去了就不抢。
  const promptId = request?.requestId ?? reopened?.requestId
  const previousPromptId = useRef(promptId)
  useEffect(() => {
    if (previousPromptId.current !== undefined && promptId === undefined && (document.activeElement === null || document.activeElement === document.body)) textarea.current?.focus({ preventScroll: true })
    previousPromptId.current = promptId
  }, [promptId])

  // 打开一段对话就能直接打字。焦点已经在别的地方（例如一路按 Tab 过来）时不抢；一页放好几格的由外面决定落在哪一格。
  const openedId = props.header && detail?.conversationId
  useEffect(() => {
    if (openedId !== undefined && (document.activeElement === null || document.activeElement === document.body)) textarea.current?.focus({ preventScroll: true })
  }, [openedId])

  const folder = detail && !detail.projectFolder.isDefaultWorkspace ? { name: detail.projectFolder.displayName, onOpen: actions.onOpenFolder } : undefined
  const promptActions = { busy: promptId !== undefined && props.answeringRequestId === promptId, stopping, onStop: composer.onStop }

  // 更早的还没读，或本轮改动记录不全，都不能当作没改过。
  const hasPanel = props.header !== undefined && (changes.items.length > 0 || !changes.complete || hasEarlier)

  function drawFooter(): ReactNode {
    if (!detail) return undefined
    if (request?.kind === 'permission') return <ApprovalCard key={request.requestId} approval={request.approval} {...identity} {...promptActions} onOpenFolder={actions.onOpenFolder} onDeny={() => actions.onApproval(request.requestId, 'deny')} onAllow={() => actions.onApproval(request.requestId, 'allow-once')} />
    if (request?.kind === 'plan') return <PlanCard key={request.requestId} folder={folder} {...promptActions} onRefine={() => actions.onPlanDecision(request.requestId, 'continue-refining')} onExecute={() => actions.onPlanDecision(request.requestId, 'start-execution')} />
    if (request?.kind === 'question') {
      const draftId = questionDraftId('conversation', detail.conversationId, request.turnId, request.requestId)
      return <QuestionCard key={draftId.key} draftId={draftId} questions={request.questions} providerName={provider.name} resumes={request.replyAsMessage} {...promptActions} onSubmit={(response) => actions.onQuestion(request.requestId, response)} />
    }
    if (reopened) {
      const { requestId, questions } = reopened
      return (
        <QuestionCard
          key={`late:${requestId}`}
          draftId={questionDraftId('late', detail.conversationId, reopened.turnId, requestId)}
          mode="late"
          questions={questions}
          providerName={provider.name}
          onStop={composer.onStop}
          onCancel={() => setReopenedId(undefined)}
          onSubmit={(response) => {
            setReopenedId(undefined)
            actions.onLateAnswer(writeLateAnswer(questions, response), requestId)
          }}
        />
      )
    }
    return <ConversationComposer {...composer} running={running} stopping={stopping} textareaRef={textarea} menu={menu} onMenuChange={changeMenu} usageExcludesSubagents={usage?.status === 'known' && Boolean(usage.excludesSubagents)} />
  }

  return (
    <ClockContext value={props.now ?? Date.now}>
      <ConversationFrame
        header={props.header}
        viewRef={view}
        aside={hasPanel && panelOpen ? <WorkPanel turns={turns} changes={changes} earlier={hasEarlier ? earlier : undefined} earlierMessage={earlierMessage} onLoadEarlier={loadEarlier} activeTurnId={running || request !== undefined ? detail?.activeTurnId ?? undefined : undefined} questionsByTurn={questionsByTurn} diffs={props.diffs} isSystemOpenable={props.isSystemOpenable} actions={stable} /> : undefined}
        actions={<>{hasPanel && <IconButton className="conversation-panel-toggle" icon={panelOpen ? 'panel-left-close' : 'panel-left-open'} iconSize={18} label="文件和过程" aria-expanded={panelOpen} onClick={() => setPanelOpen(!panelOpen)} />}{actions.onNewConversation && <IconButton icon="square-pen" iconSize={18} label="新建对话" onClick={actions.onNewConversation} />}<MoreMenu providerName={provider.name} actions={actions} /></>}
        footer={drawFooter()}
        floating={detail && away && <button type="button" onClick={jumpToLatest}><Icon name="arrow-down" size={16} />回到最新{running && <i />}</button>}
      >
        {state.status === 'loading' && <Skeleton />}
        {state.status === 'failed' && <ReadFailed customerMessage={state.customerMessage} onReload={actions.onReload} />}
        {detail && earlier === 'loading' && <div className="conversation-earlier" role="status"><Icon name="loader-circle" size={16} className="conversation-spin" />正在读取较早的内容</div>}
        {detail && earlierMessage && <div className="conversation-earlier" role="status">{earlierMessage}{loadEarlier && <Button variant="quiet" onClick={loadEarlier}>重新读取</Button>}</div>}
        {detail && turns.map(({ turnId, messages }, index) => {
          const latest = index === turns.length - 1 && !outgoing
          return (
            <TurnView
              key={turnId}
              turnId={turnId}
              messages={messages}
              {...identity}
              active={detail.activeTurnId === turnId && (running || request !== undefined)}
              responding={detail.activeTurnId === turnId && detail.runState === 'running'}
              latest={latest}
              lastStop={latest ? lastStop : undefined}
              waiting={request?.turnId !== turnId ? undefined : waitingKinds[request.kind]}
              planMarkdown={request?.kind === 'plan' && request.turnId === turnId ? request.planMarkdown : undefined}
              questions={questionsByTurn.get(turnId)}
              reopenedQuestionId={reopened?.turnId === turnId ? reopened.requestId : undefined}
              rechargedBalanceLabel={latest ? rechargedBalanceLabel : undefined}
              installPercent={latest ? installPercent : undefined}
              diffs={props.diffs}
              isSystemOpenable={props.isSystemOpenable}
              actions={stable}
            />
          )
        })}
        {detail && props.compacting && <div className="conversation-earlier"><Shimmer>正在压缩上下文</Shimmer></div>}
        {detail && props.heldQuestions?.map(({ text, attachments, unconfirmed, retry, onResend, onRemove }, index) => (
          <div key={index} className="conversation-turn">
            <UserBubble text={text} attachments={attachments} note={retry
              ? <RetryNote retry={retryControls(retry, index)} disabled={retryDisabled} onResend={onResend} />
              : <div className="conversation-unsent conversation-retry">
                  <span>{unconfirmed ? '发送结果未确认，请先核对对话内容' : '未发送'}</span>
                  <Button variant="quiet" onClick={() => actions.onCopy(text, 'text')}>复制</Button>
                  {onRemove && <Button variant="quiet" aria-haspopup="dialog" disabled={retryDisabled} onClick={() => askUnsent('remove', onRemove, index)}>移除</Button>}
                </div>} />
          </div>
        ))}
        {detail && outgoing && <Outgoing message={outgoing} {...identity} modelName={refusedModelName} canFork={canFork} canChooseFolder={props.header !== undefined} inDefaultWorkspace={detail.projectFolder.isDefaultWorkspace} movingFolder={props.movingFolder} disabled={retryDisabled} retry={props.retry && retryControls(props.retry)} reloadInComposer={!!composer.onReloadModels} rechargedBalanceLabel={rechargedBalanceLabel} installPercent={installPercent} onResend={actions.onResend} onNoticeAction={stable.onNoticeAction} />}
      </ConversationFrame>
      {decision && <UnsentDialog decision={decision} onClose={() => setDecision(undefined)} />}
    </ClockContext>
  )
}
