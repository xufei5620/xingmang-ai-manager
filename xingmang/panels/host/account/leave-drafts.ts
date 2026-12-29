import type { FirstRunPendingSendSnapshot } from '../../../core/first-run-contract'
import { hasUnsentWords, type ChatSession, type ChatSessionState } from '../chat/chat-session'
import { hasWaitingMessage } from '../first-run/pending-control'
import { pageDraftLabels } from '../page-drafts'
import { hasCanvasDraft } from '../pages/canvas/kept-canvas'
import { hasTeamworkDraft } from '../pages/teamwork/drafts'
import type { LocalAccountWork } from '../settings/running-tasks'
import { pendingChatDraft } from '../unsaved-work'

/** 只在准备退出或换号时读。正文、附件和账号信息都不进提示。 */
export function readLocalAccountWork(scope: object, state: ChatSessionState, chat: ChatSession | null, pending?: FirstRunPendingSendSnapshot): LocalAccountWork {
  const labels = pageDraftLabels(scope)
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
  else if (hasUnsentWords(state) && !draft && !starting) notes.push('对话里还有待发送的内容或临时选择，请先检查。')
  if (hasWaitingMessage(pending) && !labels.includes('待发送消息')) {
    notes.push(pending?.phase === 'auto-dispatching' || pending?.phase === 'dispatch-failed'
      ? '待发送消息还没确认送达，请先核对发送结果。'
      : '还有一条待发送消息，离开当前账号后不会保留。')
  }
  return { starting, draftWarning: notes.join('') || undefined }
}
