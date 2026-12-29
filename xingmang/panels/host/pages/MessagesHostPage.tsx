import type { MessagesState } from '../../pages/messages/MessagesPage'
import { MessagesPage as MessagesView } from '../../pages/messages/MessagesPage'
import { toMessageEntry } from '../messages/message-view'
import { useMessageActions, useMessages, type MessagesView as LoadedMessages } from '../messages/use-messages'
import { defineHostPage, type HostPageProps } from './define'

function toState({ snapshot, failed }: LoadedMessages): MessagesState {
  if (snapshot) return { status: 'ready', entries: snapshot.items.map(toMessageEntry) }
  return { status: failed ? 'failed' : 'loading' }
}

function MessagesHostPage({ domains, openFeatures, showToast, navigate, openConversation, back }: HostPageProps<'messages' | 'announcements'>) {
  // 换了人整页会重来，这里不用再分是谁的。
  const messages = useMessages(domains.messages, null)
  const { reading, open, readAll } = useMessageActions({
    domains, snapshot: messages.snapshot, canRecharge: openFeatures.has('recharge'), showToast, navigate, openConversation,
  })
  return (
    <>
      <MessagesView back={back} state={toState(messages)} categories={messages.snapshot?.categories} onOpen={open} onReadAll={readAll} onReload={messages.reload} />
      {reading}
    </>
  )
}

export const messagesPage = defineHostPage({
  id: 'messages',
  requires: ['messages', 'announcements'],
  Page: MessagesHostPage,
})
