import { useState } from 'react'
import { messageEntries, messagePages, messagesNow } from '../../fixtures/messages'
import { MessagesPage } from '../../pages/messages/MessagesPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'

function MessagesPreview({ back, goTo, notify }: PreviewContext) {
  const [entries, setEntries] = useState(messageEntries)
  return (
    <MessagesPage
      state={{ status: 'ready', entries }}
      back={back}
      now={() => messagesNow}
      onOpen={(id) => {
        setEntries((current) => current.map((entry) => entry.id === id ? { ...entry, unread: false } : entry))
        goTo(messagePages[id] ?? 'conversation')
      }}
      onReadAll={() => {
        setEntries((current) => current.map((entry) => ({ ...entry, unread: false })))
        notify({ text: '已全部标为已读' })
      }}
      onReload={() => setEntries(messageEntries)}
      onNotificationSettings={() => goTo('general')}
    />
  )
}

export default definePreviewPage<undefined>({
  id: 'messages',
  place: 'main',
  data: undefined,
  scenarios: { 首页_消息中心: {} },
  draw: (_data, context) => <MessagesPreview {...context} />,
})
