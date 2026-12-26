import type {
  AutomationConversationEvent, AutomationConversationPort, AutomationOpenInput, AutomationOpenResult,
  AutomationSendInput, AutomationSendResult,
} from './conversation-port'

type EventBody = AutomationConversationEvent extends infer Event
  ? Event extends AutomationConversationEvent ? Omit<Event, 'conversationId'> : never
  : never

/** 不启动任何工具。发出去的都记下来，什么时候回答由用例决定。 */
export function createFakeConversations() {
  const listeners = new Set<(event: AutomationConversationEvent) => void>()
  const opened: AutomationOpenInput[] = []
  const sent: AutomationSendInput[] = []
  const stopped: string[] = []
  const declined: string[] = []
  const behavior = {
    open: async (input: AutomationOpenInput): Promise<AutomationOpenResult> => (
      { ok: true, conversationId: `conversation-${opened.length}`, folderName: input.folderId ? '店里' : '默认文件夹' }
    ),
    send: async (_input: AutomationSendInput): Promise<AutomationSendResult> => ({ outcome: 'accepted' }),
    stop: async (_conversationId: string): Promise<void> => undefined,
    decline: async (): Promise<boolean> => true,
  }
  const port: AutomationConversationPort = {
    listAiOptions: async () => [{ providerId: 'codex', displayName: 'Codex', available: true, unavailableReason: null }],
    open(input) {
      opened.push(input)
      return behavior.open(input)
    },
    send(input) {
      sent.push(input)
      return behavior.send(input)
    },
    stop(conversationId) {
      stopped.push(conversationId)
      return behavior.stop(conversationId)
    },
    decline({ requestId }) {
      declined.push(requestId)
      return behavior.decline()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return {
    port, behavior, opened, sent, stopped, declined,
    listenerCount: () => listeners.size,
    emit(conversationId: string, body: EventBody) {
      for (const listener of [...listeners]) listener({ ...body, conversationId } as AutomationConversationEvent)
    },
  }
}
