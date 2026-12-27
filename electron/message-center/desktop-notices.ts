import type { CustomerNotification } from '../desktop-notifications'
import type { NativeChatService } from '../native-chat/service'
import type { ChatDomainEvent, ChatInteractiveRequest, ChatTurnStopReason } from '../ui-bridge/core/chat-contract'
import type { MessageSource, MessageTarget } from '../ui-bridge/core/messages-contract'
import type { SourceMessage } from './types'

export interface DesktopNotice extends Pick<CustomerNotification, 'key' | 'topic' | 'title' | 'body'> {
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

export interface ArrivalNotice extends DesktopNotice {
  /** 这一条说的是消息中心里的哪几条。 */
  readonly keys: readonly string[]
}

/** 同一个群聊、同一组分工、同一个对话里的几条说的是一件事；Bot 各是各的。 */
function topicOf(source: MessageSource, { key, target }: SourceMessage): string {
  switch (target.kind) {
    case 'group-chat': return `${source}:${target.groupId}`
    case 'teamwork':
    case 'conversation': return `${source}:${target.conversationId}`
    default: return `${source}:${key}`
  }
}

function describeArrivals(messages: readonly SourceMessage[], failedBefore: boolean): Pick<DesktopNotice, 'kind' | 'body'> {
  if (messages.some(({ category }) => category === 'waiting')) return { kind: 'task', body: '待处理，请返回星芒查看。' }
  const failed = messages.filter(({ interrupted }) => interrupted).length
  if (failed === messages.length) return { kind: 'cliTrouble', body: '未完成，请返回星芒查看原因。' }
  if (failed > 0 || failedBefore) return { kind: 'task', body: '部分未完成，请返回星芒查看原因。' }
  return { kind: 'task', body: '已完成，请返回星芒查看结果。' }
}

/**
 * 消息中心新来的几条要不要弹。同一件事一次来了几条只弹一条。自动任务、邮件、公告各自弹过了；
 * 对话的做完、没做完不进消息中心，在下面另外听。
 */
export function createArrivalNotices(): (source: MessageSource, messages: readonly SourceMessage[]) => readonly ArrivalNotice[] {
  /** 别的 AI 还在做时没做成的，当时没弹，等最后一家做完一起说。 */
  const failedQuietly = new Set<string>()

  function titleOf(source: MessageSource, { title }: SourceMessage): string | null {
    switch (source) {
      // 名字是客户自己给 Bot 取的；要重开哪几样工具是写死的字。别处的标题、说明里有对话内容，不放进系统通知。
      case 'bots':
      case 'settings': return title
      case 'teamwork': return '多 AI 分工'
      case 'groupChat': return 'AI 群聊'
      default: return null
    }
  }

  return (source, messages) => {
    const topics = new Map<string, SourceMessage[]>()
    for (const message of messages) {
      if (message.category === 'announcement') continue
      const topic = topicOf(source, message)
      topics.set(topic, [...topics.get(topic) ?? [], message])
    }
    return [...topics].flatMap(([topic, together]): ArrivalNotice[] => {
      const last = together.at(-1)!
      const title = titleOf(source, last)
      if (title === null) return []
      const failedBefore = failedQuietly.has(topic)
      if (together.some(({ quiet, interrupted }) => quiet && interrupted)) failedQuietly.add(topic)
      if (together.every(({ quiet }) => quiet)) return []
      if (together.every(({ category }) => category === 'task')) failedQuietly.delete(topic)
      return [{
        key: `${source}:${last.key}`,
        topic,
        title,
        ...describeArrivals(together, failedBefore),
        ...(source === 'settings' ? { body: last.detail } : {}),
        target: last.target,
        keys: together.map(({ key }) => key),
      }]
    })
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
    show({ ...described, topic: `chat:${conversationId}`, title: `${name} ${described.title}`, target: { kind: 'conversation', conversationId } })
  })
}
