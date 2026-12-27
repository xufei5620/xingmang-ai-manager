import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SourceMessage, SourceMessages } from '../message-center/types'
import type { MessageSource } from '../ui-bridge/core/messages-contract'
import { createAppWaiting } from './waiting'

function message(key: string, category: SourceMessage['category'] = 'waiting'): SourceMessage {
  return { key, category, title: '每日资讯', detail: '待确认', at: '2026-12-27T00:00:00.000Z', target: { kind: 'page', page: 'bots' } }
}

function createSource(read: SourceMessages['read']) {
  const listeners = new Set<(messages: readonly SourceMessage[] | null) => void>()
  const source: SourceMessages = {
    read,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return { source, listeners, change: () => { for (const listener of listeners) listener(null) } }
}

function create(sources: ReadonlyMap<MessageSource, SourceMessages>) {
  const onReadFailed = vi.fn()
  const onChange = vi.fn()
  return { ...createAppWaiting({ sources: () => sources, onReadFailed, onChange }), onReadFailed, onChange }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('app waiting', () => {
  it('reports only what waits for the customer, under the app it belongs to', async () => {
    const waiting = create(new Map([
      ['bots', createSource(async () => [message('a'), message('b', 'task')]).source],
      ['groupChat', createSource(async () => [message('c'), message('d')]).source],
      ['teamwork', createSource(async () => [message('e')]).source],
      ['mail', createSource(async () => [message('f'), message('g', 'task')]).source],
    ]))
    const { items, failedDomainIds } = await waiting.read()
    expect(items.flatMap(({ approvals = [] }) => approvals.map(({ appId, approvalId }) => [appId, approvalId]))).toEqual([
      ['companion', 'bots:a'], ['compare', 'groupChat:c'], ['compare', 'groupChat:d'], ['mail', 'mail:f'],
    ])
    expect(failedDomainIds).toEqual([])
  })

  it('names the source that failed or never answered and keeps the others', async () => {
    const waiting = create(new Map([
      ['bots', createSource(async () => { throw new Error('读不到') }).source],
      ['automations', createSource(() => new Promise(() => undefined)).source],
      ['groupChat', createSource(async () => [message('c')]).source],
    ]))
    const reading = waiting.read()
    await vi.advanceTimersByTimeAsync(3_000)
    const { items, failedDomainIds } = await reading
    expect(items.flatMap(({ approvals = [] }) => approvals)).toHaveLength(1)
    expect([...failedDomainIds].sort()).toEqual(['automations', 'bots'])
    expect(waiting.onReadFailed).toHaveBeenCalledTimes(2)
  })

  it('tells about a burst of changes once and stops after dispose', async () => {
    const bots = createSource(async () => [])
    const waiting = create(new Map([['bots', bots.source]]))
    await waiting.read()
    await waiting.read()
    expect(bots.listeners.size).toBe(1)
    bots.change()
    bots.change()
    await vi.advanceTimersByTimeAsync(200)
    expect(waiting.onChange.mock.calls).toEqual([['companion']])
    bots.change()
    waiting.dispose()
    await vi.advanceTimersByTimeAsync(200)
    expect(waiting.onChange).toHaveBeenCalledOnce()
    expect(bots.listeners.size).toBe(0)
  })
})
