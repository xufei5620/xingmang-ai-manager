import type { MessageCenterItem, MessageSource } from '../../../core/messages-contract'
import { sidebarApps } from '../../app/navigation'
import type { MessageEntry } from '../../pages/messages/message-list'

const taskLook = { tone: 'project', background: '#e4ecf6' } as const

const looks: Readonly<Record<MessageSource, Pick<MessageEntry, 'icon' | 'tone' | 'background'>>> = {
  automations: { ...taskLook, icon: 'calendar-clock' },
  bots: { icon: 'bird', tone: 'app', background: sidebarApps.find(({ id }) => id === 'bots')?.background },
  teamwork: { ...taskLook, icon: 'workflow' },
  groupChat: { icon: 'messages-square', tone: 'app', background: sidebarApps.find(({ id }) => id === 'group-chat')?.background },
  chat: { ...taskLook, icon: 'message-circle' },
  mail: { icon: 'mail-open', tone: 'app', background: sidebarApps.find(({ id }) => id === 'mail')?.background },
  announcements: { icon: 'megaphone', tone: 'system' },
  diagnostics: { icon: 'scan-search', tone: 'system' },
  settings: { icon: 'settings-2', tone: 'system' },
}

export function toMessageEntry({ id, source, category, title, detail, at, unread }: MessageCenterItem): MessageEntry {
  // 主程序把首次告知也归在公告里。只调整列表的筛选，不影响告知、已读和设置里的待确认项。
  const privacyNotice = source === 'settings' && category === 'announcement'
  return { id, category: privacyNotice ? null : category, title, detail, at, unread, ...looks[source] }
}
