import type { CustomerNotification } from '../desktop-notifications'
import type { NativeChatService } from '../native-chat/service'
import type { ChatDomainEvent, ChatInteractiveRequest, ChatTurnStopReason } from '../ui-bridge/core/chat-contract'
import type { MessageSource, MessageTarget } from '../ui-bridge/core/messages-contract'
import type { SourceMessage } from './types'

export interface DesktopNotice extends Pick<CustomerNotification, 'key' | 'title' | 'body'> {
  readonly kind: 'task' | 'cliTrouble'
  readonly target: MessageTarget
}

const providerNames: Readonly<Record<string, string>> = { codex: 'Codex', claude: 'Claude', dsh: 'DeepSeek' }

const requestTexts: Readonly<Record<ChatInteractiveRequest['kind'], Pick<DesktopNotice, 'title' | 'body'>>> = {
  permission: { title: '待确认', body: '有操作需要确认，请返回星芒处理。' },
  question: { title: '待回答', body: '有问题需要回答，请返回星芒查看。' },
  plan: { title: '方案待确认', body: '方案已列出，请返回星芒查看。' },
}

const stopTexts: Readonly<Partial<Record<ChatTurnStopReason, string>>> = {
  'insufficient-balance': '余额不足，请返回星芒查看。',
}

/** 消息中心新来的一条要不要弹。自动任务、邮件、公告各自弹过了；对话的做完、没做完不进消息中心，在下面另外听。 */
export function buildArrivalNotice(source: MessageSource, { key, category, title, detail, interrupted, quiet, target }: SourceMessage): DesktopNotice | null {
  if (quiet || category === 'announcement') return null
  const kind = interrupted ? 'cliTrouble' as const : 'task' as const
  const body = category === 'waiting' ? '待处理，请返回星芒查看。' : interrupted ? '未完成，请返回星芒查看原因。' : '已完成，请返回星芒查看结果。'
  const notice = { key: `${source}:${key}`, kind, body, target }
  switch (source) {
    // 名字是客户自己给 Bot 取的。别处的标题、说明里有对话内容，不放进系统通知。
    case 'bots': return { ...notice, title }
    case 'teamwork': return { ...notice, title: '多 AI 分工' }
    case 'groupChat': return { ...notice, title: 'AI 群聊' }
    // 要重开哪几样工具，都是写死的字。
    case 'settings': return { ...notice, title, body: detail }
    default: return null
  }
}

export type HomeChat = Pick<NativeChatService, 'subscribe' | 'getActiveTurns'>

/** 首页和对话页里客户自己发的那些。自动任务、手机发起的由它们自己告诉客户。 */
export function watchHomeChat(chat: HomeChat, show: (notice: DesktopNotice) => void): () => void {
  const providerIds = new Map<string, string>()

  function describe(event: ChatDomainEvent): Pick<DesktopNotice, 'key' | 'kind' | 'title' | 'body'> | null {
    switch (event.type) {
      case 'interactive-request-opened': return { key: `chat:${event.request.requestId}`, kind: 'task', ...requestTexts[event.request.kind] }
      case 'turn-completed': return { key: `chat:${event.turnId}`, kind: 'task', title: '已完成', body: '请返回星芒查看结果。' }
      case 'turn-failed': return {
        key: `chat:${event.turnId}`, kind: 'cliTrouble', title: '未完成',
        body: (event.stopReason && stopTexts[event.stopReason]) ?? '请返回星芒查看原因。',
      }
      // 客户自己停的不用说。
      default: return null
    }
  }

  return chat.subscribe((event) => {
    if (event.type === 'account-scope-reset') return providerIds.clear()
    if (event.type === 'conversation-created' || event.type === 'conversation-updated') {
      providerIds.set(event.conversation.conversationId, event.conversation.providerId)
      return
    }
    const described = describe(event)
    if (!described || !('conversationId' in event)) return
    const { conversationId } = event
    const turn = chat.getActiveTurns().find((active) => active.conversationId === conversationId)
    if (turn && turn.origin !== 'home') return
    const name = providerNames[providerIds.get(conversationId) ?? ''] ?? 'AI'
    show({ ...described, title: `${name} ${described.title}`, target: { kind: 'conversation', conversationId } })
  })
}
