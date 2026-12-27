import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyAnnouncementRecord, type AnnouncementRecord, type AnnouncementRecordStore } from '../../announcement-record-store'
import type { RelayNotice } from '../../relay-backend'
import { announcementsDomain } from '../../ui-bridge/domains/announcements'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { buildAnnouncementNotification, createAnnouncementsRuntime } from './announcements'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))

function text(content: string): RelayNotice {
  return { id: content, text: content }
}

function createFixture() {
  let lease: UiAccountLease | null = { siteId: 'xm', userId: 7, sessionRevision: 1 } as UiAccountLease
  let epoch = 0
  const saved = new Map<string, AnnouncementRecord>()
  const store: AnnouncementRecordStore = {
    read: async ({ siteId, userId }) => saved.get(`${siteId}:${userId}`) ?? emptyAnnouncementRecord,
    write: async ({ siteId, userId }, record) => { saved.set(`${siteId}:${userId}`, record) },
  }
  const getNotice = vi.fn(async (_mode?: 'cached'): Promise<RelayNotice | null> => text('**甲**\n正文'))
  const notify = vi.fn(() => 'requested')
  const environment = {
    userDataDirectory: '/data',
    runtimeLog: { log: vi.fn(), exception: vi.fn() },
    accountSessionReady: Promise.resolve(),
    mainWindow: () => null,
    notify,
    hostOptions: { accountService: { getNotice } },
    captureAccount() {
      if (!lease) return null
      const captured = lease
      const at = epoch
      return { get lease() { return lease ?? captured }, isCurrent: () => at === epoch && lease !== null }
    },
  } as unknown as UiDomainEnvironment
  const runtime = createAnnouncementsRuntime(environment, store)!
  return {
    runtime, getNotice, notify, saved,
    switchTo(next: UiAccountLease | null) { lease = next; epoch += 1 },
    renew() { lease = { ...lease!, sessionRevision: lease!.sessionRevision + 1 } },
  }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('announcements domain', () => {
  it('reads after start, publishes, and reads afresh on every poll so that a changed notice shows up', async () => {
    const { runtime, getNotice, notify } = createFixture()
    const listener = vi.fn()
    runtime.service.subscribe(listener)
    await vi.advanceTimersByTimeAsync(0)
    expect(getNotice.mock.calls).toEqual([[undefined]])
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'changed', sessionRevision: 1, snapshot: expect.objectContaining({ loaded: true, unreadCount: 1, popupId: null }) })
    getNotice.mockResolvedValue(text('**乙**\n正文'))
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(getNotice.mock.calls).toEqual([[undefined], [undefined]])
    expect(notify).toHaveBeenCalledExactlyOnceWith({ activity: 'announcement', eventKey: expect.stringMatching(/^notice-[a-f0-9]{24}$/) })
    runtime.dispose?.()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('hands its announcements to the message center with the same read marks as here', async () => {
    const { runtime } = createFixture()
    runtime.service.subscribe(vi.fn())
    await vi.advanceTimersByTimeAsync(0)
    const heard = vi.fn()
    runtime.messages!.subscribe(heard)
    const snapshot = await runtime.service.getSnapshot()
    await runtime.messages!.markRead!(snapshot.ok ? snapshot.data.items.map(({ id }) => id) : [])
    expect(heard).toHaveBeenCalledTimes(1)
    expect(await runtime.service.getSnapshot()).toMatchObject({ ok: true, data: { unreadCount: 0 } })
    runtime.dispose?.()
  })

  it('keeps each account to itself and follows a renewed session', async () => {
    const { runtime, saved, switchTo, renew } = createFixture()
    await vi.advanceTimersByTimeAsync(0)
    renew()
    const listener = vi.fn()
    runtime.service.subscribe(listener)
    expect(await runtime.service.markAllRead()).toMatchObject({ ok: true, data: { unreadCount: 0 } })
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ sessionRevision: 2 }))
    switchTo({ siteId: 'api', userId: 7, sessionRevision: 3 } as UiAccountLease)
    runtime.transitionSettled?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(await runtime.service.getSnapshot()).toMatchObject({ ok: true, data: { unreadCount: 1 } })
    expect([...saved.keys()]).toEqual(['xm:7', 'api:7'])
    switchTo(null)
    expect(await runtime.service.getSnapshot()).toMatchObject({ ok: false, error: { code: 'READ_FAILED' } })
    runtime.dispose?.()
  })

  it('explains a failed read and a withdrawn announcement', async () => {
    const { runtime, getNotice } = createFixture()
    await vi.advanceTimersByTimeAsync(0)
    getNotice.mockRejectedValue(new Error('ECONNRESET'))
    expect(await runtime.service.refresh()).toMatchObject({ ok: false, error: { code: 'READ_FAILED', retryable: true } })
    expect(await runtime.service.open({ id: 'gone' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    runtime.dispose?.()
  })

  it('builds stable notification keys the notification layer accepts', () => {
    const at = new Date(2026, 11, 26, 12).getTime()
    expect(buildAnnouncementNotification({ kind: 'announcement', ids: ['乙', '甲'] }, at)).toEqual(buildAnnouncementNotification({ kind: 'announcement', ids: ['甲', '乙'] }, at))
    expect(buildAnnouncementNotification({ kind: 'promo', ids: ['a'] }, at)).toMatchObject({ eventKey: expect.stringMatching(/^promo:notice-/) })
    expect(buildAnnouncementNotification({ kind: 'promo-daily', ids: ['a'] }, at)).toMatchObject({ eventKey: expect.stringMatching(/^promo-daily:notice-[a-f0-9]{24}:20261226$/) })
  })

  it('refuses unknown, missing and unsafe input fields', () => {
    const open = announcementsDomain.methods.open.input as (value: unknown) => unknown
    const choose = announcementsDomain.methods.setPromoReminder.input as (value: unknown) => unknown
    expect(open({ id: 'newapi-1' })).toEqual({ id: 'newapi-1' })
    for (const value of [{}, { id: '' }, { id: '../a' }, { id: 'a', url: 'x' }, null]) expect(() => open(value)).toThrow()
    expect(choose({ id: 'a', choice: 'today' })).toEqual({ id: 'a', choice: 'today' })
    for (const value of [{ id: 'a' }, { id: 'a', choice: 'always' }, { choice: 'today' }, { id: 'a', choice: 'never', x: 1 }]) expect(() => choose(value)).toThrow()
  })
})
