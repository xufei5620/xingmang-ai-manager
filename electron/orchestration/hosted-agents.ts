import type { ChatErrorCode, ChatPermissionPromptRequest } from '../ui-bridge/core/chat-contract'
import type { HostedChatEvent, HostedChatFileChange, HostedChatPort, HostedChatProviderId, HostedChatWriteTarget } from '../native-chat/internal/types'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { AgentEvent, AgentFailureKind, AgentPort, AgentRequestedAction } from './agent-port'

/** 一轮里最多替客户拒绝这么多次，再来就让客户看见，免得它一直重试一直花钱。 */
const maximumSilentRefusals = 5
const hostedProviderIds: ReadonlySet<string> = new Set<HostedChatProviderId>(['dsh', 'codex', 'claude'])

function isHostedProvider(providerId: string): providerId is HostedChatProviderId {
  return hostedProviderIds.has(providerId)
}

export function classifyChatFailure(code: ChatErrorCode, online: boolean): AgentFailureKind {
  if (code === 'CONVERSATION_IN_USE') return 'conversation-in-use'
  if (code === 'INSUFFICIENT_BALANCE') return 'insufficient-balance'
  if (code === 'MODEL_TEMPORARILY_UNAVAILABLE' || code === 'MODEL_UNAVAILABLE') return 'model-unavailable'
  if (code === 'TOOL_NOT_INSTALLED') return 'tool-not-installed'
  if (code === 'TOOL_NOT_CONFIGURED') return 'tool-not-configured'
  if (code === 'SUBSCRIPTION_LIMIT') return 'subscription-limit'
  if (code === 'CHAT_ALLOWANCE_LIMIT') return 'chat-allowance-limit'
  if (code === 'TOOL_EXITED') return 'tool-exited'
  if (!online) return 'local-network-offline'
  if (code === 'NETWORK_ERROR') return 'service-unreachable'
  if (code === 'PROVIDER_RESPONSE_FAILED') return 'response-failed'
  if (code === 'PROVIDER_UNAVAILABLE') return 'no-available-account'
  return 'unknown-error'
}

/** 内容完整、而且只删除文件的，才能照文件清单出「删除几个文件」那张卡片；又删又改的说不清，不算。 */
function readRemovals(request: ChatPermissionPromptRequest, changes: ReadonlyArray<HostedChatFileChange> | null): ReadonlyArray<string> | null {
  if (!request.approval.complete || request.approval.kind !== 'delete-file' || !changes || changes.length === 0) return null
  return changes.every(({ change }) => change === 'delete') ? changes.map(({ absolutePath }) => absolutePath) : null
}

function readAction(request: ChatPermissionPromptRequest, targets: ReadonlyArray<HostedChatWriteTarget> | null, removals: ReadonlyArray<string> | null): AgentRequestedAction {
  if (removals) return { kind: 'files', files: removals.map((file) => ({ path: file, operation: 'delete' })) }
  if (targets) return { kind: 'files', files: targets.map(({ absolutePath }) => ({ path: absolutePath, operation: 'write' })) }
  const { approval } = request
  if (approval.command) return { kind: 'command', command: approval.command }
  const names = approval.files.map(({ displayName }) => displayName).join('、')
  return { kind: 'other', summary: [approval.kind === 'delete-file' ? '删除文件' : approval.networkHost ?? approval.connectorName ?? '', names].filter(Boolean).join('：') || request.toolName }
}

/** 把主进程内部的对话入口接成分工要的样子。真的发、停、批准都在入口那一边。 */
export interface HostedAgentsOptions {
  readonly chats: HostedChatPort
  readonly isOnline: () => boolean
  readonly getLease: () => UiAccountLease | null
  readonly platform: NodeJS.Platform
}

export function createHostedAgents({ chats, isOnline, getLease, platform }: HostedAgentsOptions): AgentPort {
  const listeners = new Set<(event: AgentEvent) => void>()
  const sessions = new Map<string, { lease: UiAccountLease; toolRound?: string }>()
  /** 每个对话里答应过、还没看到做完的那一次，和它是哪一步。 */
  const steps = new Map<string, Map<string, string>>()
  const refusals = new Map<string, number>()

  function emit(event: AgentEvent): void {
    for (const listener of listeners) listener(event)
  }

  function receive(event: HostedChatEvent): void {
    if (event.type === 'account-reset') return
    const session = sessions.get(event.conversationId)
    if (!session) return
    const { lease } = session
    const scope = { sessionId: event.conversationId, roundId: event.clientRequestId }
    if (event.type === 'step' || event.type === 'approval-opened' || event.type === 'question-opened') session.toolRound = scope.roundId
    if (event.type === 'text') {
      const afterTool = session.toolRound === scope.roundId
      if (afterTool) session.toolRound = undefined
      emit({ ...scope, type: 'text', messageId: event.messageId, delta: event.delta, afterTool })
    } else if (event.type === 'approval-opened') {
      const { request, writeTargets, fileChanges } = event
      const refused = refusals.get(event.clientRequestId) ?? 0
      const removals = readRemovals(request, fileChanges)
      if (writeTargets === null && removals === null && (request.approval.kind === 'edit-file' || request.approval.kind === 'delete-file') && refused < maximumSilentRefusals) {
        // 说不清要写哪几个文件，就没法先留副本，不能放行；客户在这里也只能点拒绝，所以先让它换个办法再来。
        refusals.set(event.clientRequestId, refused + 1)
        const moves = fileChanges?.some(({ change }) => change === 'delete' || change === 'move')
        void chats.respondApproval({ lease, conversationId: event.conversationId, requestId: request.requestId, decision: 'deny', reason: moves ? '删除请单独做，不要跟别的修改放在一起；挪动请改用命令。一次一个，会请客户确认。' : '请一次只写一个文件，并写明完整的文件名。' }).catch(() => undefined)
        return
      }
      emit({ ...scope, type: 'approval-requested', approvalId: request.requestId, action: readAction(request, writeTargets, removals), incomplete: !request.approval.complete })
    } else if (event.type === 'question-opened') emit({ ...scope, type: 'question-requested', questionId: event.request.requestId, questions: event.request.questions })
    else if (event.type === 'step') {
      const { activity } = event.message
      const waiting = steps.get(event.conversationId) ?? new Map<string, string>()
      steps.set(event.conversationId, waiting)
      if (event.requestId) waiting.set(event.message.messageId, event.requestId)
      const approvalId = waiting.get(event.message.messageId)
      if (approvalId === undefined || !activity || activity.awaitingApproval || activity.status === 'running') return
      waiting.delete(event.message.messageId)
      emit({ ...scope, type: 'action-finished', approvalId })
    } else if (event.type === 'completed') emit({ ...scope, type: 'round-completed', text: event.answer, toolClosed: event.toolClosed })
    else if (event.type === 'failed' || event.type === 'stopped') {
      const failure = event.type === 'failed' ? classifyChatFailure(event.error.code, isOnline())
        : event.reason === 'insufficient-balance' ? 'insufficient-balance'
          : event.reason === 'network-disconnected' ? classifyChatFailure('NETWORK_ERROR', isOnline()) : 'tool-exited'
      emit({ ...scope, type: 'round-failed', failure, hasProgress: event.hasProgress, toolClosed: event.toolClosed, requestSent: event.requestSent })
    }
    if (event.type === 'completed' || event.type === 'failed' || event.type === 'stopped') {
      steps.delete(event.conversationId)
      refusals.delete(event.clientRequestId)
    }
  }

  const unsubscribe = chats.subscribe(receive)

  return {
    async listProviders() {
      const lease = getLease()
      const result = lease ? await chats.listProviders({ lease }) : null
      if (!result?.ok) return []
      return result.data.providers.filter(({ id }) => isHostedProvider(id)).map((provider) => ({
        providerId: provider.id,
        displayName: provider.displayName,
        available: provider.availability === 'ready',
        unavailableLabel: provider.availability === 'ready' ? null : '暂不可用',
        billingSource: provider.billingSource.activeSource ?? 'xingmang-account',
        // 一律用「每次写文件都先问」打开，三家都做得到。
        asksBeforeWriting: true,
        readsByCommand: provider.id === 'codex' && platform === 'win32',
      }))
    },

    async openSession({ lease, providerId, folder, sessionId, modelId, reasoningEffort }) {
      if (!isHostedProvider(providerId)) return { ok: false, failure: 'no-available-account' }
      if (sessionId !== null) {
        const resumed = await chats.resume({ lease, conversationId: sessionId, projectPath: folder })
        if (resumed.ok) {
          sessions.set(sessionId, { lease })
          return { ok: true, sessionId, resumed: true }
        }
        if (resumed.error.code !== 'CONVERSATION_NOT_FOUND' && resumed.error.code !== 'CONVERSATION_READ_FAILED') return { ok: false, failure: classifyChatFailure(resumed.error.code, isOnline()) }
      }
      const opened = await chats.open({ lease, providerId, projectPath: folder, permission: 'ask-every-write', ...(modelId ? { modelId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) })
      if (!opened.ok) return { ok: false, failure: classifyChatFailure(opened.error.code, isOnline()) }
      sessions.set(opened.data.conversationId, { lease })
      return { ok: true, sessionId: opened.data.conversationId, resumed: false }
    },

    async send({ lease, sessionId, roundId, text }) {
      const sent = await chats.send({ lease, conversationId: sessionId, clientRequestId: roundId, text, permission: 'ask-every-write' })
      if (sent.outcome === 'accepted') return { outcome: 'accepted' }
      return sent.outcome === 'unknown' ? { outcome: 'unknown' } : { outcome: 'not-sent', failure: classifyChatFailure(sent.error.code, isOnline()) }
    },

    async stop({ lease, sessionId }) {
      const result = await chats.stop({ lease, conversationId: sessionId })
      return { toolClosed: result.ok && result.data.toolClosed }
    },

    async respondApproval({ lease, sessionId, approvalId, allow, reason }) {
      return (await chats.respondApproval({ lease, conversationId: sessionId, requestId: approvalId, decision: allow ? 'allow-once' : 'deny', ...(reason ? { reason } : {}) })).ok
    },

    async respondQuestion({ lease, sessionId, questionId, answers, freeTextAnswers, skipped }) {
      return (await chats.respondQuestion({ lease, conversationId: sessionId, requestId: questionId, answers, freeTextAnswers, ...(skipped ? { unanswered: true } : {}) })).ok
    },

    async closeSession({ lease, sessionId }) {
      sessions.delete(sessionId)
      await chats.close({ lease, conversationId: sessionId })
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) unsubscribe()
      }
    },
  }
}
