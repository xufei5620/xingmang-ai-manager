import path from 'node:path'
import type {
  HostedChatError, HostedChatEvent, HostedChatFileChange, HostedChatPort, HostedChatProviderId,
} from '../native-chat/internal/types'
import type { AutomationFailureReason, AutomationPendingChange } from '../ui-bridge/core/automation-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import {
  ownerOfLease, type AutomationConversationEvent, type AutomationConversationPort,
} from './conversation-port'
import type { FolderBook } from './folder-book'

// 没人看着，写文件和会改东西的命令一律先停下等客户。只读的命令，Codex 在 Windows 上也要问，别的系统上直接运行。
const permission = 'ask-every-write'
const defaultFolderName = '默认文件夹'

interface HostedTurn {
  readonly sessionRevision: number
  readonly clientRequestId: string
  turnId?: string
}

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
    case 'CHAT_ALLOWANCE_LIMIT':
      return 'chat-allowance-limit'
    case 'SUBSCRIPTION_LIMIT':
      return 'subscription-limit'
    case 'NETWORK_ERROR':
      return 'network'
    case 'MODEL_TEMPORARILY_UNAVAILABLE':
    case 'MODEL_UNAVAILABLE':
      return 'model-unavailable'
    case 'TOOL_NOT_INSTALLED':
    case 'TOOL_NOT_CONFIGURED':
    case 'PROVIDER_UNAVAILABLE':
    case 'EFFORT_UNSUPPORTED':
    case 'INTERACTION_MODE_UNSUPPORTED':
    case 'FAST_MODE_UNSUPPORTED':
    case 'PERMISSION_MODE_UNSUPPORTED':
      return 'ai-unavailable'
    case 'TURN_ALREADY_RUNNING':
      return 'ai-busy'
    case 'CONVERSATION_IN_USE':
      return 'conversation-in-use'
    case 'TOOL_EXITED':
      return 'tool-exited'
    case 'APP_RESTARTED':
      return 'app-restarted'
    default:
      return 'other'
  }
}

/** 登录失效会先拒绝请求，工具的收尾和回执可能都在后面。 */
function isGone({ code }: HostedChatError): boolean {
  return code === 'ACCOUNT_SWITCHED' || code === 'UNAUTHENTICATED' || code === 'CONVERSATION_NOT_FOUND'
}

function turnEnd(event: Extract<HostedChatEvent, { type: 'stopped' | 'failed' }>) {
  const { conversationId, clientRequestId, hasProgress, requestSent, toolClosed } = event
  return { conversationId, clientRequestId, hasProgress, requestSent, stillOpen: !toolClosed }
}

function toStopEvent(event: Extract<HostedChatEvent, { type: 'stopped' }>): AutomationConversationEvent {
  const end = turnEnd(event)
  switch (event.reason) {
    case 'network-disconnected':
      return { ...end, type: 'failed', reason: 'network' }
    case 'insufficient-balance':
      return { ...end, type: 'failed', reason: 'insufficient-balance' }
    case 'tool-exited':
      return { ...end, type: 'failed', reason: 'tool-exited' }
    case 'app-restarted':
      return { ...end, type: 'failed', reason: 'app-restarted' }
    case 'context-full':
      return { ...end, type: 'failed', reason: 'other' }
    default:
      return { ...end, type: 'stopped' }
  }
}

function describeChanges(changes: readonly HostedChatFileChange[]): AutomationPendingChange | null {
  const [first] = changes
  if (!first) return null
  return {
    action: changes.every(({ change }) => change === first.change) ? first.change : 'several',
    // 完整路径不出主进程。
    fileName: path.basename(first.absolutePath),
    fileCount: changes.length,
  }
}

/** 删除、移动只能拒绝，对话服务不收「允许」；内容看不全的也一样。 */
function toWaitingEvent(
  { conversationId, request, fileChanges }: Extract<HostedChatEvent, { type: 'approval-opened' }>,
): AutomationConversationEvent {
  const changes = fileChanges ?? []
  const refused = changes.filter(({ change }) => change === 'delete' || change === 'move')
  return {
    conversationId, type: 'waiting', kind: 'confirmation', requestId: request.requestId, canRemember: false,
    change: describeChanges(refused.length > 0 ? refused : changes),
    declineOnly: refused.length > 0 || !request.approval.complete,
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
      return toWaitingEvent(event)
    case 'question-opened':
      return {
        conversationId, type: 'waiting', kind: 'answer', requestId: event.request.requestId,
        canRemember: !event.request.questions.some(({ secretInput }) => secretInput),
      }
    case 'request-closed':
      return { conversationId, type: 'resolved', requestId: event.requestId }
    case 'completed':
      return { conversationId, clientRequestId: event.clientRequestId, type: 'completed', text: event.answer, stillOpen: !event.toolClosed }
    case 'stopped':
      return toStopEvent(event)
    case 'failed':
      return { ...turnEnd(event), type: 'failed', reason: toFailureReason(event.error) }
  }
}

/** 自动任务的那几个动作，落到对话服务的内部入口上。入口每次用时现取：还没建好时什么都不做，也不会发出去。 */
export function createHostedConversations(
  readChats: () => HostedChatPort | null, folders: Pick<FolderBook, 'pathOf'>,
): AutomationConversationPort {
  /** 这次打开、这次登录里已经接上的对话。别的要先接回来才能发。 */
  const connected = new Map<string, number>()
  const turns = new Map<string, HostedTurn>()
  const listeners = new Set<(event: AutomationConversationEvent) => void>()
  let source: { readonly chats: HostedChatPort; readonly unsubscribe: () => void } | null = null

  function relay(event: HostedChatEvent): void {
    if (event.type === 'account-reset' || event.origin !== 'automation') return
    // 同一对话可能接着发过。认发送当时的登录代次，续期不丢回执，换人、换轮也不串。
    const turn = turns.get(event.conversationId)
    if (!turn || turn.sessionRevision !== event.sessionRevision || turn.clientRequestId !== event.clientRequestId) return
    if (event.type === 'turn-started') turn.turnId ??= event.turnId
    if (turn.turnId !== event.turnId) return
    // 工具未关稳的失败或停止，后面可能还有同一轮的关闭回执。
    if (event.type === 'completed' || ((event.type === 'failed' || event.type === 'stopped') && event.toolClosed)) {
      turns.delete(event.conversationId)
    }
    const mapped = toConversationEvent(event)
    if (mapped) for (const listener of [...listeners]) listener(mapped)
  }

  /** 发之前一定先听着，不然做完了也不知道。 */
  function connect(): HostedChatPort | null {
    const chats = readChats()
    if (chats && listeners.size > 0 && chats !== source?.chats) {
      source?.unsubscribe()
      connected.clear()
      turns.clear()
      source = { chats, unsubscribe: chats.subscribe(relay) }
    }
    return chats
  }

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
      const result = await connect()?.listProviders({ lease })
      if (!result?.ok) return []
      return result.data.providers.filter(({ id }) => isHostedProvider(id)).map(({ id, displayName, availability, unavailableReason }) => ({
        providerId: id,
        displayName,
        available: availability === 'ready',
        unavailableReason: availability === 'ready' ? null : unavailableReason ?? null,
      }))
    },
    async open({ lease, title, providerId, folderId }) {
      const chats = connect()
      if (!chats || !isHostedProvider(providerId)) return { ok: false, reason: 'ai-unavailable' }
      const located = await locate(lease, folderId)
      if (!located) return { ok: false, reason: 'folder-unavailable' }
      const { projectPath } = located
      const result = await chats.open({ lease, title, providerId, projectPath, permission })
      if (!result.ok) return { ok: false, reason: toOpenFailure(result.error, folderId) }
      const { conversationId } = result.data
      connected.set(conversationId, lease.sessionRevision)
      return { ok: true, conversationId, folderName: projectPath === null ? defaultFolderName : path.basename(projectPath) }
    },
    async reconnect({ lease, conversationId, folderId }) {
      const chats = connect()
      if (!chats) return { ok: false, reason: 'ai-unavailable' }
      if (connected.get(conversationId) === lease.sessionRevision) return { ok: true }
      const located = await locate(lease, folderId)
      if (!located) return { ok: false, reason: 'folder-unavailable' }
      const resumed = await chats.resume({ lease, conversationId, projectPath: located.projectPath })
      if (!resumed.ok) return { ok: false, reason: toOpenFailure(resumed.error, folderId) }
      connected.set(conversationId, lease.sessionRevision)
      return { ok: true }
    },
    async send({ lease, conversationId, clientRequestId, text }) {
      const chats = connect()
      if (!chats) return { outcome: 'not-sent', reason: 'ai-unavailable' }
      // 开始、甚至完成的事件都可能比 send 的返回值先到。
      const turn: HostedTurn = { sessionRevision: lease.sessionRevision, clientRequestId }
      if (listeners.size > 0) turns.set(conversationId, turn)
      try {
        const sent = await chats.send({ lease, conversationId, clientRequestId, text, permission })
        if (sent.outcome === 'not-sent') return { outcome: 'not-sent', reason: toFailureReason(sent.error) }
        if (sent.outcome === 'accepted') turn.turnId ??= sent.turnId
        return { outcome: sent.outcome }
      } finally {
        if (!turn.turnId && turns.get(conversationId) === turn) turns.delete(conversationId)
      }
    },
    async stop({ lease, conversationId, forQuit }) {
      const result = await connect()?.stop({ lease, conversationId })
      if (result?.ok && result.data.toolClosed === true) return
      if (!forQuit && result && !result.ok && isGone(result.error)) return 'unconfirmed'
      // 没法证明已经停下，任务那边记「结果未确认」。
      throw new Error('没有确认停下')
    },
    async readNewAnswer({ lease, conversationId }) {
      const result = await connect()?.readLatestAnswer({ lease, conversationId })
      // 编号是空的，是从工具自己的记录里读出来的旧回答。
      return result?.ok && result.data.status === 'found' && result.data.turnId !== null ? result.data.text : null
    },
    async decline({ lease, conversationId, requestId }) {
      const result = await connect()?.respondApproval({ lease, conversationId, requestId, decision: 'deny' })
      return result?.ok === true
    },
    subscribe(listener) {
      listeners.add(listener)
      connect()
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        source?.unsubscribe()
        turns.clear()
        source = null
      }
    },
  }
}
