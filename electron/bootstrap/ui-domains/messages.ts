import path from 'node:path'
import { createMessageCenter } from '../../message-center/center'
import { createChatMessages } from '../../message-center/chat-source'
import { createArrivalNotices, watchHomeChat, type DesktopNotice } from '../../message-center/desktop-notices'
import { createMessageReadStore } from '../../message-center/read-store'
import type { MessagesDomainService, MessageSource } from '../../ui-bridge/core/messages-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

export function createMessagesRuntime(environment: UiDomainEnvironment): UiDomainRuntime<MessagesDomainService> {
  const { nativeChat } = environment
  const buildArrivalNotices = createArrivalNotices()

  function show({ target, ...notice }: DesktopNotice, from?: { readonly source: MessageSource; readonly keys: readonly string[] }): void {
    const account = environment.captureAccount()
    environment.notifyWhenAway({
      ...notice,
      // 通知留在系统里很久才点、那时已经换了人的，只把窗口叫出来。
      onClick: () => { if (account?.isCurrent()) center.requestOpen(target, from) },
    })
  }

  const center = createMessageCenter({
    store: createMessageReadStore(path.join(environment.userDataDirectory, 'message-center')),
    captureAccount: () => environment.captureAccount(),
    sources: () => new Map([
      ...environment.messageSources(),
      ...(nativeChat ? [['chat', createChatMessages(nativeChat, environment.whenChatReady)] as const] : []),
    ]),
    onError: (step, error) => environment.runtimeLog.exception('main', 'message-center.failed', error, { step }),
    onArrived(source, messages) {
      for (const { keys, ...notice } of buildArrivalNotices(source, messages)) show(notice, { source, keys })
    },
  })
  const stopWatchingChat = nativeChat ? watchHomeChat(nativeChat, (notice) => show(notice)) : null
  void environment.accountSessionReady.then(() => center.follow(), () => undefined)
  return {
    service: center.service,
    accountChanged: ({ userChanged }) => { if (userChanged) center.reset() },
    transitionSettled: () => center.follow(),
    dispose() {
      stopWatchingChat?.()
      center.dispose()
    },
  }
}
