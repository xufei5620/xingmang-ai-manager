import { describe, expect, it, vi } from 'vitest'
import type { AnnouncementDetail, AnnouncementsSnapshot, AnnouncementSummary } from '../../../core/announcements-contract'
import { createLatestRequest } from '../latest-request'
import { isWithdrawn, readAnnouncement } from './use-announcement-reader'

describe('an announcement the site took down', () => {
  const item: AnnouncementSummary = { id: 'sale', kind: 'recharge', title: '充值活动', preview: '', publishedAt: null, endsAt: null, unread: true, muted: false }
  const snapshot = (items: AnnouncementSummary[], loaded = true): AnnouncementsSnapshot => ({ loaded, items, unreadCount: 0, popupId: null })

  it('is gone from a list that was really read', () => {
    expect(isWithdrawn(snapshot([]), 'sale')).toBe(true)
    expect(isWithdrawn(snapshot([{ ...item, id: 'other' }]), 'sale')).toBe(true)
  })

  it('is not confused with one that was read, or with a list that could not be loaded yet', () => {
    expect(isWithdrawn(snapshot([{ ...item, unread: false }]), 'sale')).toBe(false)
    expect(isWithdrawn(snapshot([], false), 'sale')).toBe(false)
  })
})

describe('opening an announcement', () => {
  function createReader() {
    const pending = new Map<string, () => void>()
    const latest = createLatestRequest()
    const shown: string[] = []
    const onError = vi.fn()
    const api = {
      open: ({ id }: { id: string }) => new Promise<{ ok: true; data: AnnouncementDetail }>((resolve) => {
        pending.set(id, () => resolve({ ok: true, data: { announcement: { id } } as AnnouncementDetail }))
      }),
    }
    return {
      latest, shown, onError,
      read: (id: string) => readAnnouncement(api, latest, id, ({ announcement }) => shown.push(announcement.id), onError),
      async arrive(id: string) {
        pending.get(id)!()
        await new Promise((resolve) => { setTimeout(resolve, 0) })
      },
    }
  }

  it('shows only the one clicked last, whichever arrives first', async () => {
    const { read, arrive, shown } = createReader()
    read('with-picture')
    read('short')
    await arrive('short')
    await arrive('with-picture')
    expect(shown).toEqual(['short'])
  })

  it('does not pop up after the customer closed it or opened something else', async () => {
    const { read, arrive, shown, latest } = createReader()
    read('slow')
    latest.invalidate()
    await arrive('slow')
    expect(shown).toEqual([])
  })
})
