import { describe, expect, it, vi } from 'vitest'
import type { MessageCenterEvent, MessageCenterSnapshot } from '../../../core/messages-contract'
import { toMessageEntry } from './message-view'
import { watchMessages } from './use-messages'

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
