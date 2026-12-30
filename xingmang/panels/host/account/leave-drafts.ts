import type { FirstRunPendingSendSnapshot } from '../../../core/first-run-contract'
import { readSendFailure } from '../../pages/first-run/pending-send'
import { hasUnsentWords, type ChatSession, type ChatSessionState } from '../chat/chat-session'
import { hasWaitingMessage } from '../first-run/pending-control'
import { pageDraftLabels } from '../page-drafts'
import { hasCanvasDraft } from '../pages/canvas/kept-canvas'
import { hasTeamworkDraft } from '../pages/teamwork/drafts'
import type { LocalAccountWork } from '../settings/running-tasks'
import { pendingChatDraft } from '../unsaved-work'

/** 装好之前点了发送、现在还没发的那一条。明确没发出去的不叫人去核对，存好的说清去了哪里。 */
function describeWaitingMessage(pending: FirstRunPendingSendSnapshot): string {
  if (pending.phase === 'auto-dispatching' || readSendFailure(pending) === 'unconfirmed') return '待发送消息还没确认送达，请先核对发送结果。'
  return pending.savedForReturn
    ? '待发送消息未发出，再次登录后会把已存好的原文放回输入框，需要自己点发送。'
    : '待发送消息未发出，也还没存到这台电脑上，离开当前账号后可能丢失，请先复制。'
}

/**
 * 只在准备退出或换号时读。正文、附件和账号信息都不进提示。
 * `askedOnPage` 见 `pageDraftLabels`。
 */
export function readLocalAccountWork(scope: object, state: ChatSessionState, chat: ChatSession | null, pending?: FirstRunPendingSendSnapshot, askedOnPage = false): LocalAccountWork {
  const labels = pageDraftLabels(scope, askedOnPage)
  if (hasTeamworkDraft(scope)) labels.push('多 AI 分工')
  if (hasCanvasDraft(scope)) labels.push('无限画布')
  const notes: string[] = []
  if (labels.length) notes.push(`${labels.join('、')}中的草稿还没保存，离开当前账号后可能丢失。`)
  const draft = pendingChatDraft(state, chat)
  if (draft === 'text' || draft === 'both') notes.push('还有没保存的对话草稿，退出登录或切换账号后不会保留。请先取消，回去复制文字。')
  if (draft === 'attachment' || draft === 'both') notes.push('对话里的临时附件不会保留，请先另存。')
  const active = new Set(state.list.items.filter(item => item.activeTurnId !== null).map(item => item.conversationId))
  let starting = state.creating ? 1 : 0
  let uncertain = false
  for (const [id, view] of Object.entries(state.conversations)) {
    if (view.outgoing?.status.kind === 'sending' && !active.has(id) && !view.detail?.activeTurnId) starting++
    if (view.outgoing?.status.kind === 'blocked' && view.outgoing.status.code === 'SEND_UNCONFIRMED') uncertain = true
  }
  if (uncertain) notes.push('有消息还没确认送达，请先核对对话。')
  else if (hasUnsentWords({ ...state, wordsSaving: false }) && !draft && !starting) notes.push('对话里还有待发送的内容或临时选择，请先检查。')
  if (pending && hasWaitingMessage(pending)) notes.push(describeWaitingMessage(pending))
  return { starting, draftWarning: notes.join('') || undefined }
}
