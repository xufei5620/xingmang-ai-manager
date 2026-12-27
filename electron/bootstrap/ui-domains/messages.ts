import path from 'node:path'
import { createMessageCenter } from '../../message-center/center'
import { createChatMessages } from '../../message-center/chat-source'
import { createMessageReadStore } from '../../message-center/read-store'
import type { MessagesDomainService } from '../../ui-bridge/core/messages-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

export function createMessagesRuntime(environment: UiDomainEnvironment): UiDomainRuntime<MessagesDomainService> {
  const { nativeChat } = environment
  const center = createMessageCenter({
    store: createMessageReadStore(path.join(environment.userDataDirectory, 'message-center')),
    captureAccount: () => environment.captureAccount(),
    sources: () => new Map([
      ...environment.messageSources(),
      ...(nativeChat ? [['chat', createChatMessages(nativeChat, environment.whenChatReady)] as const] : []),
    ]),
    onError: (step, error) => environment.runtimeLog.exception('main', 'message-center.failed', error, { step }),
  })
  void environment.accountSessionReady.then(() => center.follow(), () => undefined)
  return {
    service: center.service,
    accountChanged: ({ userChanged }) => { if (userChanged) center.reset() },
    transitionSettled: () => center.follow(),
    dispose: () => center.dispose(),
  }
}
