import { describe, expect, it, vi } from 'vitest'
import type { AnnouncementDetail } from '../../../core/announcements-contract'
import type { MessageCenterEvent, MessageCenterSnapshot } from '../../../core/messages-contract'
import { createLatestRequest } from '../latest-request'
import { toMessageEntry } from './message-view'
import { readAnnouncement, watchMessages } from './use-messages'

const empty: MessageCenterSnapshot = { categories: ['waiting'], items: [], unreadCount: 0 }

function createApi() {
  let listener: (event: MessageCenterEvent) => void = () => undefined
  const unsubscribe = vi.fn()
  let answer: (snapshot: MessageCenterSnapshot | null) => void = () => undefined
  const reading = new Promise<MessageCenterSnapshot | null>((resolve) => { answer = resolve })
  return {
    api: {
      getSnapshot: async () => {
        const data = await reading
        return data ? { ok: true as const, data } : { ok: false as const, error: { code: 'READ_FAILED' as const, customerMessage: '消息没有读到', retryable: true } }
      },
      subscribe(next: (event: MessageCenterEvent) => void) {
        listener = next
        return unsubscribe
      },
    },
    unsubscribe,
    answer: (snapshot: MessageCenterSnapshot | null) => answer(snapshot),
    push: (unreadCount: number) => listener({ type: 'changed', sessionRevision: 1, snapshot: { ...empty, unreadCount } }),
  }
}

describe('watching messages', () => {
  it('does not let an older read cover a newer change', async () => {
    const { api, answer, push } = createApi()
    const seen = vi.fn()
    watchMessages(api, seen, vi.fn())
    push(3)
    answer(empty)
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    expect(seen.mock.calls.map(([snapshot]) => snapshot.unreadCount)).toEqual([3])
  })

  it('reports a failed read, and nothing after it is stopped', async () => {
    const { api, answer, unsubscribe, push } = createApi()
    const seen = vi.fn()
    const failed = vi.fn()
    const stop = watchMessages(api, seen, failed)
    answer(null)
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1))
    stop()
    push(1)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(seen).not.toHaveBeenCalled()
  })

  it('gives every message a picture that fits where it comes from', () => {
    const item = { id: 'bots:r1', source: 'bots', category: 'task', title: '早报', detail: '已完成', at: '2026-12-27T01:00:00.000Z', unread: true, target: { kind: 'page', page: 'bots' } } as const
    expect(toMessageEntry(item)).toMatchObject({ id: 'bots:r1', icon: 'bird', tone: 'app', background: expect.stringContaining('gradient') })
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
