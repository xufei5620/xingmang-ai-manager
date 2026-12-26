import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChatConversationDetail, ChatErrorCode, ChatPlanDecision } from '../../../core/chat-contract'
import { Button, IconButton, MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ApprovalCard, PlanCard } from './ApprovalCard'
import { AssistantRow, UserBubble, type BubbleAttachment } from './Bubbles'
import { ConversationComposer, type ConversationComposerMenu, type ConversationComposerProps } from './ConversationComposer'
import { ConversationFrame, type ConversationHeader } from './ConversationFrame'
import { ClockContext } from './elapsed'
import type { FileDiff } from './FileChanges'
import { findLast } from './find-last'
import type { NoticeActionId } from './stop-notice'
import { Shimmer, StopCard, TurnView, type StopProgress, type TranscriptActions } from './Transcript'
import { groupTurns } from './transcript'
import { useTranscriptScroll } from './use-transcript-scroll'

export type ConversationState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; detail: ChatConversationDetail }

/** 点了发送、工具还没有接下来的那一句。接下来以后就在对话里了，这一份要清掉。 */
export interface OutgoingMessage {
  text: string
  attachments: ReadonlyArray<BubbleAttachment>
  status:
    | { kind: 'sending' }
    | { kind: 'unsent' }
    /** 星芒没让它发出去，例如还没安装、余额不足。 */
    | { kind: 'blocked'; code: ChatErrorCode; customerMessage?: string }
}

export interface ConversationPageActions extends Omit<TranscriptActions, 'onNoticeAction' | 'onOpenFolder'> {
  /** “更换模型”由页面自己打开模型菜单，不会传出来。 */
  onNoticeAction(action: Exclude<NoticeActionId, 'change-model'>, turnId: string | undefined): void
  onResend(): void
  onReload(): void
  onLoadEarlier(): void
  onApproval(requestId: string, decision: 'allow-once' | 'deny'): void
  onPlanDecision(requestId: string, decision: ChatPlanDecision): void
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
  earlier: 'idle' | 'loading' | 'failed'
  compacting?: boolean
  /** 正在交上去的那一条批准。这时再点不算。 */
  answeringRequestId?: string
  diffs: Readonly<Record<string, FileDiff>>
  isSystemOpenable(relativePath: string): boolean
  actions: ConversationPageActions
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

function ReadFailed({ onReload }: { onReload(): void }) {
  return (
    <div className="conversation-unreadable" role="alert">
      <Icon name="message-circle-x" size={30} /><b>对话内容读取失败</b>
      <Button variant="primary" onClick={onReload}><Icon name="refresh-cw" size={16} />重新读取</Button>
    </div>
  )
}

function Outgoing({ message, providerName, providerLogo, modelName, onResend, onNoticeAction, ...progress }: { message: OutgoingMessage; providerName: string; providerLogo: ConversationComposerProps['provider']['logo']; modelName?: string; onResend(): void; onNoticeAction: TranscriptActions['onNoticeAction'] } & StopProgress) {
  const { status, text, attachments } = message
  return (
    <div className="conversation-turn">
      <UserBubble text={text} attachments={attachments} note={status.kind === 'unsent' && <div className="conversation-unsent" role="status"><Icon name="circle-alert" size={15} />未发送<Button variant="quiet" onClick={onResend}>重新发送</Button></div>} />
      {status.kind !== 'unsent' && (
        <AssistantRow logo={providerLogo}>
          {status.kind === 'sending'
            ? <Shimmer>正在启动 {providerName}</Shimmer>
            : <StopCard cause={{ code: status.code, customerMessage: status.customerMessage, hasProgress: false, providerName, modelName }} onAction={onNoticeAction} {...progress} />}
        </AssistantRow>
      )}
    </div>
  )
}

/** 动作每次都是新的函数时，几十轮对话会跟着全部重画。这里给一份从头到尾不变的，点的时候再去取最新的。 */
function useStableActions(actions: ConversationPageActions, openModelMenu: () => void): TranscriptActions {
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
    onOpenFolder: canOpenFolder ? () => latest.current.actions.onOpenFolder?.() : undefined,
    onNoticeAction: (action, turnId) => action === 'change-model' ? latest.current.openModelMenu() : latest.current.actions.onNoticeAction(action, turnId),
  }), [canOpenFolder])
}

export function ConversationPage(props: ConversationPageProps) {
  const { state, composer, outgoing, actions, earlier, rechargedBalanceLabel, installPercent } = props
  const [menu, setMenu] = useState<ConversationComposerMenu | null>(null)
  const view = useRef<HTMLDivElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const detail = state.status === 'ready' ? state.detail : undefined
  const turns = useMemo(() => groupTurns(detail?.messages ?? []), [detail?.messages])
  const { provider } = composer
  const modelName = provider.models.find(({ id }) => id === (detail?.modelId ?? composer.selection.modelId))?.name
  const identity = { providerName: provider.name, providerLogo: provider.logo, modelName }
  const request = detail?.pendingRequest ?? undefined
  const prompt = request?.kind === 'permission' || request?.kind === 'plan' ? request : undefined
  const stopping = detail?.runState === 'stopping'
  const running = outgoing?.status.kind === 'sending' || stopping || detail?.runState === 'running' || detail?.runState === 'awaiting-answer'
  const usage = detail?.contextUsage
  const { lastStopReason, lastStopHasProgress } = detail ?? {}
  const lastStop = useMemo(() => ({ lastStopReason, lastStopHasProgress }), [lastStopReason, lastStopHasProgress])
  const stable = useStableActions(actions, () => setMenu('model'))
  const hasEarlier = Boolean(detail?.historyPagination?.hasEarlier)
  const sentCount = (findLast(detail?.messages ?? [], ({ role }) => role === 'user')?.messageId ?? '') + (outgoing ? `:${outgoing.text}` : '')
  const { away, jumpToLatest } = useTranscriptScroll({
    view,
    firstTurnId: turns[0]?.turnId,
    sentKey: `${detail?.conversationId ?? ''}:${sentCount}`,
    onNearTop: hasEarlier && earlier === 'idle' ? actions.onLoadEarlier : undefined,
  })

  // 批准完、计划要接着改时，光标回到输入框；客户已经点到别处去了就不抢。
  const promptId = prompt?.requestId
  const previousPromptId = useRef(promptId)
  useEffect(() => {
    if (previousPromptId.current !== undefined && promptId === undefined && (document.activeElement === null || document.activeElement === document.body)) textarea.current?.focus({ preventScroll: true })
    previousPromptId.current = promptId
  }, [promptId])

  const folder = detail && !detail.projectFolder.isDefaultWorkspace ? { name: detail.projectFolder.displayName, onOpen: actions.onOpenFolder } : undefined
  const busy = promptId !== undefined && (props.answeringRequestId === promptId || stopping)
  const footer = !detail ? undefined
    : prompt?.kind === 'permission'
      ? <ApprovalCard key={prompt.requestId} approval={prompt.approval} {...identity} busy={busy} onOpenFolder={actions.onOpenFolder} onStop={composer.onStop} onDeny={() => actions.onApproval(prompt.requestId, 'deny')} onAllow={() => actions.onApproval(prompt.requestId, 'allow-once')} />
      : prompt?.kind === 'plan'
        ? <PlanCard key={prompt.requestId} folder={folder} busy={busy} onStop={composer.onStop} onRefine={() => actions.onPlanDecision(prompt.requestId, 'continue-refining')} onExecute={() => actions.onPlanDecision(prompt.requestId, 'start-execution')} />
        : <ConversationComposer {...composer} running={running} stopping={stopping} textareaRef={textarea} menu={menu} onMenuChange={setMenu} usageExcludesSubagents={usage?.status === 'known' && Boolean(usage.excludesSubagents)} />

  return (
    <ClockContext value={props.now ?? Date.now}>
      <ConversationFrame
        header={props.header}
        viewRef={view}
        actions={<>{actions.onNewConversation && <IconButton icon="square-pen" iconSize={18} label="新建对话" onClick={actions.onNewConversation} />}<MoreMenu providerName={provider.name} actions={actions} /></>}
        footer={footer}
        floating={detail && away && <button type="button" onClick={jumpToLatest}><Icon name="arrow-down" size={16} />回到最新{running && <i />}</button>}
      >
        {state.status === 'loading' && <Skeleton />}
        {state.status === 'failed' && <ReadFailed onReload={actions.onReload} />}
        {detail && earlier === 'loading' && <div className="conversation-earlier" role="status"><Icon name="loader-circle" size={16} className="conversation-spin" />正在读取较早的内容</div>}
        {detail && earlier === 'failed' && <div className="conversation-earlier" role="status">较早的内容读取失败<Button variant="quiet" onClick={actions.onLoadEarlier}>重新读取</Button></div>}
        {detail && turns.map(({ turnId, messages }, index) => {
          const latest = index === turns.length - 1 && !outgoing
          return (
            <TurnView
              key={turnId}
              turnId={turnId}
              messages={messages}
              {...identity}
              active={detail.activeTurnId === turnId && (running || prompt !== undefined)}
              latest={latest}
              lastStop={latest ? lastStop : undefined}
              waiting={prompt?.turnId !== turnId ? undefined : prompt.kind === 'plan' ? 'plan' : 'approval'}
              planMarkdown={prompt?.kind === 'plan' && prompt.turnId === turnId ? prompt.planMarkdown : undefined}
              rechargedBalanceLabel={latest ? rechargedBalanceLabel : undefined}
              installPercent={latest ? installPercent : undefined}
              diffs={props.diffs}
              isSystemOpenable={props.isSystemOpenable}
              actions={stable}
            />
          )
        })}
        {detail && props.compacting && <div className="conversation-earlier"><Shimmer>正在压缩上下文</Shimmer></div>}
        {detail && outgoing && <Outgoing message={outgoing} {...identity} rechargedBalanceLabel={rechargedBalanceLabel} installPercent={installPercent} onResend={actions.onResend} onNoticeAction={stable.onNoticeAction} />}
      </ConversationFrame>
    </ClockContext>
  )
}
