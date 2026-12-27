import { describe, expect, it } from 'vitest'
import type { MessageCenterItem, MessageSource } from '../../../core/messages-contract'
import { countWaiting } from './count-waiting'

function item(source: MessageSource, category: MessageCenterItem['category'] = 'waiting'): MessageCenterItem {
  return { id: `${source}:1`, source, category, title: '', detail: '', at: '2026-12-27T00:00:00.000Z', unread: false, target: { kind: 'page', page: 'bots' } }
}

describe('sidebar counts', () => {
  it('counts only what waits for the customer, next to the entry it belongs to', () => {
    expect(countWaiting(null)).toEqual({})
    expect(countWaiting({ categories: [], unreadCount: 0, items: [item('bots'), item('bots', 'task'), item('groupChat'), item('chat'), item('mail'), item('mail', 'task'), item('teamwork'), item('announcements', 'announcement')] }))
      .toEqual({ bots: 1, 'group-chat': 1, mail: 1, history: 2 })
  })
})
