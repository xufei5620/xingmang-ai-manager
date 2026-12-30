import { describe, expect, it } from 'vitest'
import type { AnnouncementsSnapshot, AnnouncementSummary } from '../../../core/announcements-contract'
import { pickBarAnnouncement } from './BarAnnouncement'

const now = Date.parse('2026-12-28T12:00:00Z')

function item(id: string, change: Partial<AnnouncementSummary> = {}): AnnouncementSummary {
  return { id, kind: 'announcement', title: id, preview: '', publishedAt: '2026-12-27T12:00:00Z', endsAt: null, unread: true, muted: false, ...change }
}

function snapshot(items: AnnouncementSummary[], popupId: string | null = null): AnnouncementsSnapshot {
  return { loaded: true, items, unreadCount: items.filter(({ unread }) => unread).length, popupId }
}

function pick(items: AnnouncementSummary[], popupId: string | null = null, closedId: string | null = null): string | undefined {
  return pickBarAnnouncement(snapshot(items, popupId), closedId, now)?.id
}

describe('the announcement on the top bar', () => {
  it('is the newest one, while it is unread', () => {
    expect(pick([item('new'), item('old')])).toBe('new')
    expect(pickBarAnnouncement(null, null, now)).toBeNull()
    expect(pick([])).toBeUndefined()
  })

  it('does not bring up an older one after the newest was read or closed', () => {
    expect(pick([item('new', { unread: false }), item('old')])).toBeUndefined()
    expect(pick([item('new'), item('old')], null, 'new')).toBeUndefined()
  })

  it('leaves out an activity that is already over, without bringing up an older one', () => {
    expect(pick([item('sale', { ended: true }), item('old')])).toBeUndefined()
  })

  it.each(['recharge', 'invite'] as const)('stops showing an unread %s at its explicit deadline without another snapshot', (kind) => {
    const list = snapshot([item('sale', { kind, endsAt: new Date(now).toISOString() }), item('old')])
    expect(pickBarAnnouncement(list, null, now - 1)?.id).toBe('sale')
    expect(pickBarAnnouncement(list, null, now)).toBeNull()
    expect(pickBarAnnouncement(list, null, now + 1)).toBeNull()
  })

  it('waits while the same announcement is about to open by itself', () => {
    expect(pick([item('new')], 'new')).toBeUndefined()
    expect(pick([item('new'), item('old')], 'old')).toBe('new')
  })

  it('leaves out what is over a month old, and keeps the notice that has no date', () => {
    expect(pick([item('new', { publishedAt: '2026-11-20T12:00:00Z' })])).toBeUndefined()
    expect(pick([item('new', { publishedAt: null })])).toBe('new')
  })
})
