import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageCenterItem, MessageSource } from '../ui-bridge/core/messages-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createMessageCenter, resolveCategories, selectMessages } from './center'
import { createMessageReadStore, mergeReadIds, type MessageRecord, type MessageReadStore } from './read-store'
import { buildBotMessages, buildTeamworkMessages } from './source-messages'
import type { SourceMessage, SourceMessages } from './types'

function message(key: string, change: Partial<SourceMessage> = {}): SourceMessage {
  return { key, category: 'task', title: key, detail: '任务已完成', at: '2026-12-27T01:00:00.000Z', target: { kind: 'page', page: 'bots' }, ...change }
}

function createSource(messages: readonly SourceMessage[]) {
  const listeners = new Set<(messages: readonly SourceMessage[] | null) => void>()
  return {
    read: vi.fn(async () => messages),
    subscribe(listener: (messages: readonly SourceMessage[] | null) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    push(next: readonly SourceMessage[] | null) { for (const listener of listeners) listener(next) },
    listeners,
  }
}

function createFixture(sources: Partial<Record<MessageSource, SourceMessages>>, saved = new Map<string, MessageRecord>()) {
  let lease: UiAccountLease | null = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  let epoch = 0
  const store: MessageReadStore = {
    read: vi.fn(async ({ siteId, userId }) => saved.get(`${siteId}-${userId}`) ?? { read: [], firstSeen: {} }),
    write: vi.fn(async ({ siteId, userId }, record) => { saved.set(`${siteId}-${userId}`, record) }),
  }
  const onError = vi.fn()
  const arrived = vi.fn<(source: MessageSource, messages: readonly SourceMessage[]) => void>()
  const center = createMessageCenter({
    store,
    onError,
    onArrived: arrived,
    sources: () => new Map(Object.entries(sources) as [MessageSource, SourceMessages][]),
    captureAccount() {
      const captured = lease
      const at = epoch
      return captured && { get lease() { return lease ?? captured }, isCurrent: () => at === epoch && lease !== null }
    },
  })
  const events = vi.fn()
  center.service.subscribe(events)
  return {
    center, store, saved, onError, arrived, events,
    switchTo(next: UiAccountLease | null) {
      lease = next
      epoch += 1
      center.reset()
      center.follow()
    },
  }
}

async function readItems({ center }: ReturnType<typeof createFixture>) {
  const result = await center.service.getSnapshot()
  if (!result.ok) throw new Error(result.error.customerMessage)
  return result.data
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('message center', () => {
  it('puts the sources together, newest first, and counts the unread ones', async () => {
    const fixture = createFixture({
      bots: createSource([message('old', { at: '2026-12-26T01:00:00.000Z' })]),
      announcements: createSource([message('news', { category: 'announcement', read: true })]),
    })
    expect(await readItems(fixture)).toMatchObject({
      categories: ['waiting', 'task', 'announcement'],
      items: [{ id: 'announcements:news', unread: false }, { id: 'bots:old', unread: true }],
      unreadCount: 1,
    })
  })

  it('remembers what was read for each account on its own', async () => {
    const source = createSource([message('one'), message('two')])
    const fixture = createFixture({ bots: source })
    expect(await fixture.center.service.markRead({ id: 'bots:one' })).toMatchObject({ ok: true, data: { unreadCount: 1 } })
    fixture.switchTo({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    expect(await readItems(fixture)).toMatchObject({ unreadCount: 2 })
    fixture.switchTo({ siteId: 'xm', userId: 7, sessionRevision: 3 })
    expect(await readItems(fixture)).toMatchObject({ unreadCount: 1 })
    expect(fixture.saved).toEqual(new Map([['xm-7', { read: ['bots:one'], firstSeen: {} }]]))
  })

  it('counts a second stop of the same teamwork or bot as unread, but not a stop that only got older', async () => {
    const at = '2026-12-27T01:00:00.000Z'
    const team = (stopId: string, updatedAt = at) => buildTeamworkMessages([
      { teamworkId: 'w1', conversationId: 'c1', title: '改官网', status: 'awaiting-customer', coordinatorProviderId: 'claude', folderName: 'site', updatedAt, stopId },
    ])
    const bot = (id: string, since = at) => buildBotMessages({
      companions: [{
        companionId: 'b1', kind: 'custom', name: '对账', avatar: 'tidy', state: 'awaiting-answer', stopReason: null, statusLabel: '待回答', needsCustomer: true,
        attentionText: '是否计入？', newFiles: [], quickQuestion: null, waiting: { id, since },
      }],
      recentRuns: [],
    })
    const teamwork = createSource(team('first'))
    const bots = createSource(bot('q1'))
    const fixture = createFixture({ teamwork, bots })
    expect(await fixture.center.service.markAllRead()).toMatchObject({ ok: true, data: { unreadCount: 0 } })
    teamwork.push(team('first', '2026-12-27T01:05:00.000Z'))
    bots.push(bot('q1', '2026-12-27T01:05:00.000Z'))
    expect(await readItems(fixture)).toMatchObject({ items: [{}, {}], unreadCount: 0 })
    teamwork.push(team('second'))
    expect(await readItems(fixture)).toMatchObject({ items: [{}, {}], unreadCount: 1 })
    bots.push(bot('q2'))
    expect(await readItems(fixture)).toMatchObject({ items: [{}, {}], unreadCount: 2 })
  })

  it('reads at once when something changes while it waits to try again', async () => {
    const source = createSource([message('one')])
    source.read.mockRejectedValue(new Error('busy'))
    const fixture = createFixture({ bots: source })
    await fixture.center.service.getSnapshot()
    // 过了 2 秒、10 秒那两次，正在等 60 秒那一次。
    await vi.advanceTimersByTimeAsync(20_000)
    source.read.mockResolvedValue([message('one')])
    fixture.events.mockClear()
    source.push(null)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fixture.events).toHaveBeenCalledTimes(1)
  })

  it('drops what the previous account was still reading', async () => {
    let finish: (messages: readonly SourceMessage[]) => void = () => undefined
    const source = createSource([message('mine')])
    source.read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const fixture = createFixture({ bots: source })
    fixture.center.follow()
    await vi.advanceTimersByTimeAsync(0)
    fixture.switchTo({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    finish([message('theirs')])
    await vi.advanceTimersByTimeAsync(0)
    expect((await readItems(fixture)).items.map(({ id }) => id)).toEqual(['bots:mine'])
    expect(fixture.events.mock.calls.every(([event]) => event.sessionRevision === 2)).toBe(true)
  })

  it('ignores a change that arrives while signed out', async () => {
    const source = createSource([message('one')])
    const fixture = createFixture({ bots: source })
    await readItems(fixture)
    fixture.switchTo(null)
    fixture.events.mockClear()
    source.push([message('late')])
    expect(fixture.events).not.toHaveBeenCalled()
    expect(await fixture.center.service.getSnapshot()).toMatchObject({ ok: false })
  })

  it('takes pushed messages at once and gathers bare change signals into one read', async () => {
    const source = createSource([message('one')])
    const fixture = createFixture({ bots: source })
    await readItems(fixture)
    source.push([message('one'), message('two')])
    expect(fixture.events).toHaveBeenLastCalledWith(expect.objectContaining({ snapshot: expect.objectContaining({ unreadCount: 2 }) }))
    source.read.mockClear()
    for (let index = 0; index < 20; index += 1) source.push(null)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(source.read).toHaveBeenCalledTimes(1)
  })

  it('still shows the others when one source fails, then stops retrying and says so once', async () => {
    const broken = createSource([])
    broken.read.mockRejectedValue(new Error('坏了'))
    const fixture = createFixture({ bots: broken, teamwork: createSource([message('done')]) })
    expect((await readItems(fixture)).items).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(fixture.onError).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('says it could not read when nothing could be read', async () => {
    const broken = createSource([])
    broken.read.mockRejectedValue(new Error('坏了'))
    expect(await createFixture({ bots: broken }).center.service.getSnapshot()).toMatchObject({ ok: false, error: { code: 'READ_FAILED' } })
  })

  it('does not wait forever for a slow source', async () => {
    const slow = createSource([])
    slow.read.mockReturnValue(new Promise(() => undefined))
    const reading = readItems(createFixture({ chat: slow, bots: createSource([message('one')]) }))
    await vi.advanceTimersByTimeAsync(5_000)
    expect((await reading).items).toHaveLength(1)
  })

  it('leaves the read marks of announcements to the announcements themselves', async () => {
    let read = false
    const markRead = vi.fn(async () => { read = true })
    const source = { ...createSource([]), read: async () => [message('a:b', { category: 'announcement', read })], markRead }
    const fixture = createFixture({ announcements: source })
    expect(await fixture.center.service.markAllRead()).toMatchObject({ ok: true, data: { unreadCount: 0 } })
    expect(markRead).toHaveBeenCalledExactlyOnceWith(['a:b'])
    expect(fixture.store.write).not.toHaveBeenCalled()
  })

  it('shows a message without a time where it was first seen, also after a restart, until it goes away', async () => {
    vi.setSystemTime('2026-12-27T01:00:00.000Z')
    const source = createSource([message('files', { at: null })])
    const saved = new Map<string, MessageRecord>()
    const seenAt = async (fixture: ReturnType<typeof createFixture>) => (await readItems(fixture)).items.map(({ at }) => at)
    const fixture = createFixture({ bots: source }, saved)
    expect(await seenAt(fixture)).toEqual(['2026-12-27T01:00:00.000Z'])
    expect(await fixture.center.service.markAllRead()).toMatchObject({ ok: true })
    fixture.center.dispose()

    vi.setSystemTime('2026-12-28T01:00:00.000Z')
    const reopened = createFixture({ bots: source }, saved)
    reopened.center.follow()
    // 记录还没读回来就来了变化，也不能把原来的时间冲掉。
    source.push([message('files', { at: null })])
    expect(await readItems(reopened)).toMatchObject({ unreadCount: 0, items: [{ at: '2026-12-27T01:00:00.000Z' }] })

    source.push([])
    source.push([message('files', { at: null })])
    expect(await seenAt(reopened)).toEqual(['2026-12-28T01:00:00.000Z'])
    await vi.waitFor(() => expect(saved.get('xm-7')).toEqual({ read: ['bots:files'], firstSeen: { 'bots:files': '2026-12-28T01:00:00.000Z' } }))
  })

  it('keeps a message unread when the mark could not be saved', async () => {
    const fixture = createFixture({ bots: createSource([message('one')]) })
    vi.mocked(fixture.store.write).mockRejectedValueOnce(new Error('磁盘满了'))
    expect(await fixture.center.service.markAllRead()).toMatchObject({ ok: false, error: { code: 'WRITE_FAILED' } })
    expect(await readItems(fixture)).toMatchObject({ unreadCount: 1 })
  })

  it('leaves no timer and no listener behind', async () => {
    const source = createSource([message('one')])
    const fixture = createFixture({ bots: source })
    await readItems(fixture)
    source.push(null)
    fixture.center.dispose()
    expect(vi.getTimerCount()).toBe(0)
    expect(source.listeners.size).toBe(0)
  })
})

describe('selecting messages', () => {
  const item = (id: string, change: Partial<MessageCenterItem> = {}): MessageCenterItem => (
    { id, source: 'automations', category: 'task', title: id, detail: '', at: '2026-12-27T01:00:00.000Z', unread: true, target: { kind: 'page', page: 'automations' }, ...change }
  )

  it('mentions a waiting automation conversation once', () => {
    const target = { kind: 'conversation', conversationId: 'c1' } as const
    expect(selectMessages([item('chat', { source: 'chat', category: 'waiting', target }), item('run', { category: 'waiting', target })]).map(({ id }) => id)).toEqual(['run'])
  })

  it('never drops what waits for the customer, however old', () => {
    const many = Array.from({ length: 150 }, (_, index) => item(`t${index}`))
    const selected = selectMessages([...many, item('waiting', { category: 'waiting', at: '2026-01-01T00:00:00.000Z' })])
    expect(selected).toHaveLength(101)
    expect(selected.at(-1)?.id).toBe('waiting')
  })

  it('offers only categories that have a source', () => {
    expect(resolveCategories(['announcements'])).toEqual(['announcement'])
    expect(resolveCategories(['chat'])).toEqual(['waiting'])
    expect(resolveCategories(['groupChat'])).toEqual(['waiting', 'task'])
  })
})

describe('message read store', () => {
  const owner = { siteId: 'xm', userId: 7 }
  let directory = ''
  beforeEach(() => { directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-messages-')) })
  afterEach(async () => { await fs.promises.rm(directory, { recursive: true, force: true }) })

  it('keeps a file for each account and leaves a damaged one alone', async () => {
    vi.useRealTimers()
    const folder = path.join(directory, 'message-center')
    const store = createMessageReadStore(folder)
    const empty = { read: [], firstSeen: {} }
    const saved = { read: ['bots:one'], firstSeen: { 'bots:two': '2026-12-27T01:00:00.000Z' } }
    expect(await store.read(owner)).toEqual(empty)
    await store.write(owner, saved)
    expect(await store.read(owner)).toEqual(saved)
    expect(await store.read({ siteId: 'api', userId: 7 })).toEqual(empty)
    const file = path.join(folder, 'xm-7.json')
    fs.writeFileSync(file, '{"version":1,"read":["bots:one"]}')
    expect(await store.read(owner)).toEqual({ read: ['bots:one'], firstSeen: {} })
    fs.writeFileSync(file, '{"version":1,"read":["../x y"]}')
    await expect(store.read(owner)).rejects.toThrow('原文件已保留')
    expect(fs.readFileSync(file, 'utf8')).toContain('../x y')
    await expect(store.read({ siteId: '../a', userId: 7 })).rejects.toThrow()
  })

  it('keeps the newest marks when there are too many', () => {
    const ids = mergeReadIds(Array.from({ length: 600 }, (_, index) => `a:${index}`), ['a:new'])
    expect(ids).toHaveLength(600)
    expect(ids.at(-1)).toBe('a:new')
  })
})

describe('what arrives while the app is open', () => {
  it.each(['records-unavailable', 'settings-lost', 'storage-unavailable'])('announces a newly discovered %s once, even on the first successful mail read', async (key) => {
    const failure = message(key, { category: 'waiting', at: null, target: { kind: 'page', page: 'mail' } })
    const old = [message('report:2026-12-27'), message('stopped:earlier', { category: 'waiting' }), message('mailbox:old', { category: 'waiting', at: null })]
    const mail = createSource([failure, ...old])
    mail.read.mockRejectedValueOnce(new Error('still starting'))
    const fixture = createFixture({ mail })
    expect((await readItems(fixture)).unreadCount).toBe(4)
    expect(fixture.arrived).toHaveBeenCalledExactlyOnceWith('mail', [failure])
    mail.push([failure, ...old])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(fixture.arrived).toHaveBeenCalledTimes(1)
    fixture.center.dispose()

    const reopened = createFixture({ mail }, fixture.saved)
    expect((await readItems(reopened)).unreadCount).toBe(4)
    expect(reopened.arrived).not.toHaveBeenCalled()
    reopened.switchTo({ siteId: 'api', userId: 7, sessionRevision: 2 })
    await readItems(reopened)
    expect(reopened.arrived).toHaveBeenCalledExactlyOnceWith('mail', [failure])
    reopened.switchTo({ siteId: 'xm', userId: 7, sessionRevision: 3 })
    await readItems(reopened)
    expect(reopened.arrived).toHaveBeenCalledTimes(1)
  })

  it('waits for saved mail history when asked to follow the same account twice during startup', async () => {
    const mail = createSource([message('settings-lost', { category: 'waiting', at: null })])
    const fixture = createFixture({ mail })
    let finish: (record: MessageRecord) => void = () => undefined
    vi.mocked(fixture.store.read).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    fixture.center.follow()
    fixture.center.follow()
    await vi.advanceTimersByTimeAsync(0)
    expect(mail.read).not.toHaveBeenCalled()
    const at = '2026-12-25T00:00:00.000Z'
    finish({ read: [], firstSeen: { 'mail:settings-lost': at } })
    expect((await readItems(fixture)).items).toMatchObject([{ at, unread: true }])
    expect(fixture.arrived).not.toHaveBeenCalled()
  })

  it('keeps a read mail failure quiet and ignores late results from the previous account', async () => {
    const failure = message('settings-lost', { category: 'waiting', at: null })
    const mail = createSource([failure])
    let finish: (result: readonly SourceMessage[]) => void = () => undefined
    mail.read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const fixture = createFixture({ mail }, new Map([['xm-8', { read: ['mail:settings-lost'], firstSeen: {} }]]))
    fixture.center.follow()
    await vi.advanceTimersByTimeAsync(0)
    fixture.switchTo({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    finish([message('records-unavailable', { category: 'waiting', at: null })])
    expect((await readItems(fixture)).unreadCount).toBe(0)
    expect(fixture.arrived).not.toHaveBeenCalled()
  })

  it('tells each new one once, not what was there before', async () => {
    const bots = createSource([message('old')])
    const fixture = createFixture({ bots })
    await readItems(fixture)
    expect(fixture.arrived).not.toHaveBeenCalled()
    bots.push([message('old'), message('new')])
    bots.push([message('new')])
    // Answered, then back in the list: still the same one.
    bots.push([])
    bots.push([message('new'), message('old')])
    expect(fixture.arrived.mock.calls).toEqual([['bots', [expect.objectContaining({ key: 'new' })]]])
  })

  it('says nothing about one that is read already', async () => {
    const announcements = createSource([])
    const bots = createSource([])
    const fixture = createFixture({ announcements, bots }, new Map([['xm-7', { read: ['bots:seen'], firstSeen: {} }]]))
    await readItems(fixture)
    announcements.push([message('news', { category: 'announcement', read: true })])
    bots.push([message('seen')])
    expect(fixture.arrived).not.toHaveBeenCalled()
  })

  it('starts over for the next account', async () => {
    const bots = createSource([message('first')])
    const fixture = createFixture({ bots })
    await readItems(fixture)
    bots.read.mockResolvedValue([message('second')])
    fixture.switchTo({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    await readItems(fixture)
    expect(fixture.arrived).not.toHaveBeenCalled()
  })

  it('goes on when a notice cannot be raised', async () => {
    const bots = createSource([])
    const fixture = createFixture({ bots })
    await readItems(fixture)
    fixture.arrived.mockImplementationOnce(() => { throw new Error('no notifications') })
    bots.push([message('a')])
    expect(fixture.onError).toHaveBeenCalledWith('arrived', expect.any(Error))
    bots.push([message('a'), message('b'), message('c')])
    expect(fixture.arrived.mock.lastCall?.[1].map(({ key }) => key)).toEqual(['b', 'c'])
    expect((await readItems(fixture)).unreadCount).toBe(3)
  })
})

describe('opening a message from a notice', () => {
  const target = { kind: 'page', page: 'bots' } as const

  it('gives the one that was clicked last, once, and counts all it was about as read', async () => {
    const fixture = createFixture({ bots: createSource([message('a'), message('b'), message('c')]) })
    await readItems(fixture)
    fixture.center.requestOpen({ kind: 'conversation', conversationId: 'c1' })
    fixture.center.requestOpen(target, { source: 'bots', keys: ['b', 'c'] })
    expect(fixture.events).toHaveBeenLastCalledWith({ type: 'open-requested', sessionRevision: 1 })
    expect(await fixture.center.service.takeRequested()).toEqual({ ok: true, data: { target } })
    expect(await fixture.center.service.takeRequested()).toEqual({ ok: true, data: { target: null } })
    await vi.waitFor(async () => expect((await readItems(fixture)).items.map(({ id, unread }) => [id, unread])).toEqual([['bots:a', true], ['bots:b', false], ['bots:c', false]]))
  })

  it('opens a conversation that has no message of its own', async () => {
    const fixture = createFixture({ bots: createSource([message('a')]) })
    await readItems(fixture)
    fixture.center.requestOpen({ kind: 'conversation', conversationId: 'c1' })
    expect(await fixture.center.service.takeRequested()).toEqual({ ok: true, data: { target: { kind: 'conversation', conversationId: 'c1' } } })
    expect((await readItems(fixture)).unreadCount).toBe(1)
  })

  it('never opens it for the next account', async () => {
    const fixture = createFixture({ bots: createSource([]) })
    await readItems(fixture)
    fixture.center.requestOpen(target)
    fixture.switchTo({ siteId: 'xm', userId: 8, sessionRevision: 2 })
    expect(await fixture.center.service.takeRequested()).toEqual({ ok: true, data: { target: null } })
  })
})
