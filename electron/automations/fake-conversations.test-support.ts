import type { UiAccountLease } from '../ui-bridge/core/common'
import type {
  AutomationConversationEvent, AutomationConversationPort, AutomationOpenInput, AutomationOpenResult,
  AutomationReconnectInput, AutomationReconnectResult, AutomationSendInput, AutomationSendResult,
} from './conversation-port'

type EventBody = AutomationConversationEvent extends infer Event
  ? Event extends AutomationConversationEvent ? Omit<Event, 'conversationId'> : never
  : never

/** 不启动任何工具。发出去的都记下来，什么时候回答由用例决定。 */
export function createFakeConversations() {
  const listeners = new Set<(event: AutomationConversationEvent) => void>()
  const opened: AutomationOpenInput[] = []
  const sent: AutomationSendInput[] = []
  const lastRequest = new Map<string, string>()
  const stopped: string[] = []
  const declined: string[] = []
  const signIn = { current: null as UiAccountLease | null }
  /** 跟真的入口一样：登录的不是这个人、这一次，就什么都不做。 */
  function refused(lease: UiAccountLease): boolean {
    const { current } = signIn
    return current !== null && (lease.siteId !== current.siteId || lease.userId !== current.userId || lease.sessionRevision !== current.sessionRevision)
  }
  const behavior = {
    open: async (input: AutomationOpenInput): Promise<AutomationOpenResult> => (
      { ok: true, conversationId: `conversation-${opened.length}`, folderName: input.folderId ? '店里' : '默认文件夹' }
    ),
    reconnect: async (_input: AutomationReconnectInput): Promise<AutomationReconnectResult> => ({ ok: true }),
    send: async (_input: AutomationSendInput): Promise<AutomationSendResult> => ({ outcome: 'accepted' }),
    stop: async (conversationId: string): Promise<void> => {
      const clientRequestId = lastRequest.get(conversationId)
      if (clientRequestId) emit(conversationId, { type: 'stopped', clientRequestId, stillOpen: false })
    },
    decline: async (): Promise<boolean> => true,
    /** 打开软件以后客户自己发的那一轮答了什么。 */
    readNewAnswer: async (_conversationId: string): Promise<string | null> => null,
  }
  const port: AutomationConversationPort = {
    listAiOptions: async () => [{ providerId: 'codex', displayName: 'Codex', available: true, unavailableReason: null }],
    async open(input) {
      if (refused(input.lease)) return { ok: false, reason: 'account-switched' }
      opened.push(input)
      return behavior.open(input)
    },
    reconnect: async (input) => (refused(input.lease) ? { ok: false, reason: 'account-switched' } : behavior.reconnect(input)),
    async send(input) {
      if (refused(input.lease)) return { outcome: 'not-sent', reason: 'account-switched' }
      sent.push(input)
      lastRequest.set(input.conversationId, input.clientRequestId)
      return behavior.send(input)
    },
    async stop({ lease, conversationId }) {
      if (refused(lease)) return
      stopped.push(conversationId)
      return behavior.stop(conversationId)
    },
    readNewAnswer: async ({ lease, conversationId }) => (refused(lease) ? null : behavior.readNewAnswer(conversationId)),
    async decline({ lease, requestId }) {
      if (refused(lease)) return false
      declined.push(requestId)
      return behavior.decline()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  function emit(conversationId: string, body: EventBody): void {
    // 真实对话服务在收尾时带回原请求编号和关闭结果。显式传 undefined 仍可模拟缺失。
    const end = body.type === 'completed' || body.type === 'failed' || body.type === 'stopped'
    const defaults = end ? { clientRequestId: lastRequest.get(conversationId), stillOpen: false } : {}
    for (const listener of [...listeners]) listener({ ...defaults, ...body, conversationId } as AutomationConversationEvent)
  }
  return {
    port, behavior, emit,
    /** 只有登录变了，自动任务这边还没收到通知。不设就不核对。 */
    signIn, opened, sent, stopped, declined,
    listenerCount: () => listeners.size,
  }
}
