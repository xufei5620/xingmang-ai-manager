import type { RefObject } from 'react'
import { MessagesPanel } from '../../app/MessagesPanel'
import { toMessageItems } from '../../pages/messages/message-list'
import { Popover } from '../../ui/Popover'
import { toMessageEntry } from './message-view'
import './messages-popover.css'
import { useMessageActions, type MessageActionsOptions } from './use-messages'

/** 小面板里只放最近几条，其余的去消息中心看。 */
const recentMessages = 5

export interface MessagesPopoverProps extends MessageActionsOptions {
  readonly anchor: RefObject<HTMLElement | null>
  readonly fromSidebar: 'collapsed' | 'expanded'
  onClose(): void
}

export function MessagesPopover({ anchor, fromSidebar, onClose, ...options }: MessagesPopoverProps) {
  const { snapshot, navigate, openConversation } = options
  const { reading, open, readAll } = useMessageActions({
    ...options,
    navigate(id) {
      onClose()
      navigate(id)
    },
    ...(openConversation && {
      openConversation(id: string) {
        onClose()
        openConversation(id)
      },
    }),
  })
  if (reading) return reading
  return (
    <Popover anchor={anchor} width={372} label="消息" fromSidebar={fromSidebar} onClose={onClose}>
      <div className="host-messages">
        <MessagesPanel
          messages={toMessageItems((snapshot?.items ?? []).slice(0, recentMessages).map(toMessageEntry), new Date())}
          onOpen={open}
          onReadAll={readAll}
          onShowAll={() => {
            onClose()
            navigate('messages')
          }}
        />
      </div>
    </Popover>
  )
}
