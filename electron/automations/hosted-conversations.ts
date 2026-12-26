import path from 'node:path'
import type {
  HostedChatError, HostedChatEvent, HostedChatPort, HostedChatProviderId,
} from '../native-chat/internal/types'
import type { AutomationFailureReason } from '../ui-bridge/core/automation-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import {
  ownerOfLease, type AutomationConversationEvent, type AutomationConversationPort,
} from './conversation-port'
import type { FolderBook } from './folder-book'

// 没人看着，写文件和运行命令一律先停下等客户。
const permission = 'ask-every-write'
const defaultFolderName = '默认文件夹'

function isHostedProvider(id: string): id is HostedChatProviderId {
  return id === 'dsh' || id === 'codex' || id === 'claude'
}

function toFailureReason({ code }: HostedChatError): AutomationFailureReason {
  switch (code) {
    case 'ACCOUNT_SWITCHED':
    case 'UNAUTHENTICATED':
      return 'account-switched'
    case 'INSUFFICIENT_BALANCE':
      return 'insufficient-balance'
    case 'NETWORK_ERROR':
      return 'network'
    case 'TOOL_NOT_INSTALLED':
    case 'TOOL_NOT_CONFIGURED':
    case 'PROVIDER_UNAVAILABLE':
    case 'MODEL_UNAVAILABLE':
    case 'PERMISSION_MODE_UNSUPPORTED':
      return 'ai-unavailable'
    case 'TURN_ALREADY_RUNNING':
      return 'ai-busy'
    case 'TOOL_EXITED':
      return 'tool-exited'
    case 'APP_RESTARTED':
      return 'app-restarted'
    default:
      return 'other'
  }
}

/** 已经不是这次登录了：对话服务换账号时把它的都停了，没有还在跑的。 */
function isGone({ code }: HostedChatError): boolean {
  return code === 'ACCOUNT_SWITCHED' || code === 'UNAUTHENTICATED' || code === 'CONVERSATION_NOT_FOUND'
}

function toStopEvent(event: Extract<HostedChatEvent, { type: 'stopped' }>): AutomationConversationEvent {
  const { conversationId } = event
  switch (event.reason) {
    case 'network-disconnected':
      return { conversationId, type: 'failed', reason: 'network' }
    case 'insufficient-balance':
      return { conversationId, type: 'failed', reason: 'insufficient-balance' }
    case 'tool-exited':
      return { conversationId, type: 'failed', reason: 'tool-exited' }
    case 'app-restarted':
      return { conversationId, type: 'failed', reason: 'app-restarted' }
    case 'context-full':
      return { conversationId, type: 'failed', reason: 'other' }
    default:
      return { conversationId, type: 'stopped' }
  }
}

export function toConversationEvent(event: HostedChatEvent): AutomationConversationEvent | null {
  if (event.type === 'account-reset') return null
  const { conversationId } = event
  switch (event.type) {
    case 'turn-started':
      return { conversationId, type: 'turn-started', clientRequestId: event.clientRequestId }
    case 'text':
    case 'reasoning':
    case 'step':
      return { conversationId, type: 'progress' }
    case 'approval-opened':
      return { conversationId, type: 'waiting', kind: 'confirmation', requestId: event.request.requestId, canRemember: false }
    case 'question-opened':
      return { conversationId, type: 'waiting', kind: 'answer', requestId: event.request.requestId, canRemember: true }
    case 'request-closed':
      return { conversationId, type: 'resolved' }
    case 'completed':
      return { conversationId, type: 'completed', text: event.answer }
    case 'stopped':
      return toStopEvent(event)
    case 'failed':
      return { conversationId, type: 'failed', reason: toFailureReason(event.error) }
  }
}

/** 自动任务的那几个动作，落到对话服务的内部入口上。 */
export function createHostedConversations(chats: HostedChatPort, folders: Pick<FolderBook, 'pathOf'>): AutomationConversationPort {
  /** 这次打开、这次登录里已经接上的对话。别的要先接回来才能发。 */
  const connected = new Map<string, number>()

  async function locate(lease: UiAccountLease, folderId: string | null): Promise<{ readonly projectPath: string | null } | null> {
    if (folderId === null) return { projectPath: null }
    const projectPath = await folders.pathOf(ownerOfLease(lease), folderId)
    return projectPath === null ? null : { projectPath }
  }

  function toOpenFailure(error: HostedChatError, folderId: string | null): AutomationFailureReason {
    // 除了文件夹，别的都是主进程自己填的：说参数不对，就是文件夹被删、被移走了。
    return folderId !== null && error.code === 'INVALID_INPUT' ? 'folder-unavailable' : toFailureReason(error)
  }

  return {
    async listAiOptions(lease) {
      const result = await chats.listProviders({ lease })
      if (!result.ok) return []
      return result.data.providers.filter(({ id }) => isHostedProvider(id)).map(({ id, displayName, availability, unavailableReason }) => ({
        providerId: id,
        displayName,
        available: availability === 'ready',
        unavailableReason: availability === 'ready' ? null : unavailableReason ?? null,
      }))
    },
    async open({ lease, title, providerId, folderId }) {
      if (!isHostedProvider(providerId)) return { ok: false, reason: 'ai-unavailable' }
      const located = await locate(lease, folderId)
      if (!located) return { ok: false, reason: 'folder-unavailable' }
      const { projectPath } = located
      const result = await chats.open({ lease, title, providerId, projectPath, permission })
      if (!result.ok) return { ok: false, reason: toOpenFailure(result.error, folderId) }
      const { conversationId } = result.data
      connected.set(conversationId, lease.sessionRevision)
      return { ok: true, conversationId, folderName: projectPath === null ? defaultFolderName : path.basename(projectPath) }
    },
    async send({ lease, conversationId, folderId, clientRequestId, text }) {
      if (connected.get(conversationId) !== lease.sessionRevision) {
        const located = await locate(lease, folderId)
        if (!located) return { outcome: 'not-sent', reason: 'folder-unavailable' }
        const resumed = await chats.resume({ lease, conversationId, projectPath: located.projectPath })
        if (!resumed.ok) return { outcome: 'not-sent', reason: toOpenFailure(resumed.error, folderId) }
        connected.set(conversationId, lease.sessionRevision)
      }
      const sent = await chats.send({ lease, conversationId, clientRequestId, text, permission })
      if (sent.outcome === 'not-sent') return { outcome: 'not-sent', reason: toFailureReason(sent.error) }
      return { outcome: sent.outcome }
    },
    async stop({ lease, conversationId }) {
      const result = await chats.stop({ lease, conversationId })
      if (result.ok ? result.data.toolClosed : isGone(result.error)) return
      // 没法证明已经停下，任务那边记「结果未确认」。
      throw new Error('没有确认停下')
    },
    async decline({ lease, conversationId, requestId }) {
      const result = await chats.respondApproval({ lease, conversationId, requestId, decision: 'deny' })
      return result.ok
    },
    subscribe: (listener) => chats.subscribe((event) => {
      const mapped = toConversationEvent(event)
      if (mapped) listener(mapped)
    }),
  }
}
