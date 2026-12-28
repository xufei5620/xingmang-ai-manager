import { describe, expect, it, vi } from 'vitest'
import type { AnnouncementDetail } from '../../../core/announcements-contract'
import type { MessageCenterEvent, MessageCenterSnapshot, MessageTarget } from '../../../core/messages-contract'
import { groupMessages, toMessageItems } from '../../pages/messages/message-list'
import { createLatestRequest } from '../latest-request'
import { diagnosisRequest, groupRequest, settingsRequest } from '../page-request'
import { teamworkEntryPrefix } from '../pages/teamwork/to-teamwork'
import { toMessageEntry } from './message-view'
import { openMessageTarget, readAnnouncement, watchMessages, watchRequestedMessage } from './use-messages'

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

  it('keeps privacy notices in the bell and All without listing them as announcements', () => {
    const now = new Date('2026-12-28T00:00:00Z')
    const common = { category: 'announcement', title: '提醒', detail: '', at: now.toISOString(), unread: true } as const
    const entries = [
      toMessageEntry({ ...common, id: 's', source: 'settings', target: { kind: 'settings', section: 'privacy' } }),
      toMessageEntry({ ...common, id: 'a', source: 'announcements', target: { kind: 'announcement', announcementId: 'a' } }),
      toMessageEntry({ ...common, id: 'w', source: 'settings', category: 'waiting', target: { kind: 'settings', section: 'network' } }),
    ]
    const ids = (filter: Parameters<typeof groupMessages>[1]) =>
      groupMessages(entries, filter, now).flatMap(({ rows }) => rows.map(({ entry }) => entry.id))
    expect(ids('announcement')).toEqual(['a'])
    expect(ids('waiting')).toEqual(['w'])
    expect(ids('task')).toEqual([])
    expect(ids('billing')).toEqual([])
    expect(ids('all')).toEqual(['s', 'a', 'w'])
    expect(toMessageItems(entries, now)[0]).toMatchObject({ id: 's', unread: true, icon: 'settings-2' })
  })
})

describe('opening what a notice leads to', () => {
  const target: MessageTarget = { kind: 'conversation', conversationId: 'c1' }

  function createRequests(...waiting: (MessageTarget | null)[]) {
    let listener: (event: MessageCenterEvent) => void = () => undefined
    const unsubscribe = vi.fn()
    const takeRequested = vi.fn(async () => ({ ok: true as const, data: { target: waiting.shift() ?? null } }))
    return {
      api: { takeRequested, subscribe(next: (event: MessageCenterEvent) => void) { listener = next; return unsubscribe } },
      waiting, takeRequested, unsubscribe,
      push: (event: MessageCenterEvent) => listener(event),
    }
  }
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 0) })

  it('takes one clicked before the page was there, and each one clicked later', async () => {
    const { api, waiting, takeRequested, push } = createRequests(target)
    const opened = vi.fn()
    watchRequestedMessage(api, opened)
    await settle()
    expect(opened.mock.calls).toEqual([[target]])
    push({ type: 'changed', sessionRevision: 1, snapshot: empty })
    expect(takeRequested).toHaveBeenCalledTimes(1)
    waiting.push({ kind: 'page', page: 'bots' })
    push({ type: 'open-requested', sessionRevision: 1 })
    await settle()
    expect(opened).toHaveBeenLastCalledWith({ kind: 'page', page: 'bots' })
  })

  it('stays where it is when there is none, when it cannot be read, or after it was stopped', async () => {
    const opened = vi.fn()
    watchRequestedMessage(createRequests(null).api, opened)
    const failing = createRequests()
    failing.takeRequested.mockRejectedValueOnce(new Error('closed'))
    watchRequestedMessage(failing.api, opened)
    const { api, unsubscribe } = createRequests(target)
    watchRequestedMessage(api, opened)()
    await settle()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(opened).not.toHaveBeenCalled()
  })

  it('goes to the conversation, the group, the teamwork or the page', () => {
    const navigate = vi.fn()
    const openConversation = vi.fn()
    const routes = { navigate, openConversation }
    openMessageTarget({ kind: 'page', page: 'bots' }, routes)
    openMessageTarget({ kind: 'group-chat', groupId: 'g1' }, routes)
    openMessageTarget({ kind: 'teamwork', conversationId: 'c2' }, routes)
    openMessageTarget({ kind: 'conversation', conversationId: 'c1' }, routes)
    openMessageTarget({ kind: 'diagnosis' }, routes)
    openMessageTarget({ kind: 'settings', section: 'privacy' }, routes)
    expect(navigate.mock.calls).toEqual([['bots'], ['group-chat'], ['help'], ['settings']])
    expect([groupRequest.take(), diagnosisRequest.take(), settingsRequest.take()]).toEqual(['g1', true, 'privacy'])
    expect(openConversation.mock.calls).toEqual([[`${teamworkEntryPrefix}c2`], ['c1']])
    openMessageTarget({ kind: 'conversation', conversationId: 'c1' }, { navigate })
    expect(navigate).toHaveBeenLastCalledWith('history')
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
