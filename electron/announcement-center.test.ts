import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAnnouncementCenter, type AnnouncementCenterOptions } from './announcement-center'
import { createAnnouncementRecordStore, type AnnouncementRecord, type AnnouncementRecordStore } from './announcement-record-store'
import type { RelayNotice, RelayNoticeBulletin } from './relay-backend'

const start = Date.parse('2026-12-26T04:00:00Z')
const hour = 60 * 60 * 1000

function bulletin(name: string, ageHours: number, content = `**${name}**\n${name}的正文`): RelayNoticeBulletin {
  return { id: `newapi-${name.padEnd(64, '0')}`, content, extra: '', publishedAt: new Date(start - ageHours * hour).toISOString(), type: 'default' }
}

function notice(...bulletins: RelayNoticeBulletin[]): RelayNotice {
  return { id: 'n', text: '', bulletins }
}

function memoryStore(): AnnouncementRecordStore & { saved: AnnouncementRecord | null } {
  const store: AnnouncementRecordStore & { saved: AnnouncementRecord | null } = {
    saved: null,
    read: async () => store.saved ?? { timelineKnown: false, noticeKnown: false, reminded: [], read: [], promoDays: {}, promoSnoozed: {}, promoMuted: [] },
    write: async (_owner, record) => { store.saved = record },
  }
  return store
}

function createFixture(overrides: Partial<AnnouncementCenterOptions> = {}) {
  const store = memoryStore()
  const state = { notice: null as RelayNotice | null, foreground: false, current: true, now: start }
  const notify = vi.fn(() => true)
  const onChanged = vi.fn()
  const onError = vi.fn()
  const options: AnnouncementCenterOptions = {
    owner: { siteId: 'xm', userId: 7 }, store, notify, onChanged, onError,
    readNotice: async () => state.notice,
    isForeground: () => state.foreground,
    isCurrent: () => state.current,
    now: () => state.now,
    ...overrides,
  }
  return { store, state, notify, onChanged, onError, center: createAnnouncementCenter(options), reopen: () => createAnnouncementCenter(options) }
}

const older = bulletin('a', 10 * 24)
const recent = bulletin('b', 2)
const fresh = bulletin('c', 0)
const promoText = '**充值满赠活动**\n截止：12月31日'

describe('announcement center', () => {
  it('stays silent about everything that was already there after the upgrade', async () => {
    const { center, state, notify } = createFixture()
    state.notice = notice(recent, older, bulletin('d', 1, promoText))
    await center.refresh()
    expect(notify).not.toHaveBeenCalled()
    const snapshot = center.snapshot()
    expect(snapshot.popupId).toBeNull()
    // 一周内的标未读，更早的算读过。
    expect(snapshot.items.map(({ title, unread }) => [title, unread])).toEqual([['充值满赠活动', true], ['b', true], ['a', false]])
    // 第二天也不拿旧活动再提。
    state.now += 24 * hour
    await center.refresh('cached')
    expect(notify).not.toHaveBeenCalled()
  })

  it('reminds once about a new announcement, also across restarts', async () => {
    const { center, reopen, state, notify } = createFixture()
    state.notice = notice(recent)
    await center.refresh()
    state.notice = notice(fresh, recent)
    await center.refresh()
    await center.refresh()
    const again = reopen()
    await again.refresh()
    expect(notify).toHaveBeenCalledExactlyOnceWith({ kind: 'announcement', ids: [fresh.id] })
    expect(again.snapshot().popupId).toBeNull()
  })

  it('offers a popup in the foreground instead, and opening it is the only reminder', async () => {
    const { center, state, notify } = createFixture()
    state.notice = notice(recent)
    await center.refresh()
    state.foreground = true
    state.notice = notice(fresh, recent)
    await center.refresh()
    expect(notify).not.toHaveBeenCalled()
    expect(center.snapshot().popupId).toBe(fresh.id)
    expect(await center.open(fresh.id)).toMatchObject({ announcement: { title: 'c', unread: false }, sections: [{ title: null, text: 'c的正文' }] })
    expect(center.snapshot().popupId).toBeNull()
    state.foreground = false
    await center.refresh()
    expect(notify).not.toHaveBeenCalled()
  })

  it('falls back to the popup when the system notification could not be shown', async () => {
    const { center, state, notify } = createFixture()
    notify.mockReturnValue(false)
    state.notice = notice(recent)
    await center.refresh()
    state.notice = notice(fresh, recent)
    await center.refresh()
    await center.refresh()
    expect(notify).toHaveBeenCalledTimes(1)
    expect(center.snapshot().popupId).toBe(fresh.id)
    await center.markAllRead()
    expect(center.snapshot()).toMatchObject({ popupId: null, unreadCount: 0 })
  })

  it('does not swallow the timeline when the first read only brought the system notice', async () => {
    const { center, state, notify } = createFixture()
    state.notice = { id: 'only-text', text: '**维护**\n今晚维护' }
    await center.refresh()
    state.notice = { id: 'only-text', text: '**维护**\n今晚维护', bulletins: [recent] }
    await center.refresh()
    expect(notify).not.toHaveBeenCalled()
  })

  it('announces a recharge promo once, then daily until it is snoozed, muted or over', async () => {
    const { center, state, notify } = createFixture()
    state.notice = notice(recent)
    await center.refresh()
    const promo = bulletin('p', 0, promoText)
    state.notice = notice(promo, recent)
    await center.refresh()
    await center.refresh()
    expect(notify.mock.calls).toEqual([[{ kind: 'promo', ids: [promo.id] }]])
    state.now += 24 * hour
    await center.refresh()
    await center.refresh()
    expect(notify.mock.calls.slice(1)).toEqual([[{ kind: 'promo-daily', ids: [promo.id] }]])
    state.now += 24 * hour
    expect(await center.setPromoReminder(promo.id, 'today')).toBe(true)
    await center.refresh()
    expect(notify).toHaveBeenCalledTimes(2)
    state.now += 24 * hour
    expect(await center.setPromoReminder(promo.id, 'never')).toBe(true)
    await center.refresh()
    expect(notify).toHaveBeenCalledTimes(2)
    expect(center.snapshot().items[0]).toMatchObject({ kind: 'recharge', muted: true, endsAt: '2026-12-31T15:59:59.000Z' })
    expect(center.snapshot().items[0]).not.toHaveProperty('ended')
    state.now = Date.parse('2027-01-02T00:00:00Z')
    expect(center.snapshot().items[0]).toMatchObject({ kind: 'announcement', endsAt: null, ended: true })
    expect(center.snapshot().items[1]).not.toHaveProperty('ended')
    expect(await center.setPromoReminder(promo.id, 'never')).toBe(false)
  })

  it('does not remind again on the day the customer opened the promo', async () => {
    const { center, state, notify } = createFixture()
    state.notice = notice(recent)
    await center.refresh()
    const promo = bulletin('p', 0, promoText)
    state.foreground = true
    state.notice = notice(promo, recent)
    await center.refresh()
    await center.open(promo.id)
    state.foreground = false
    await center.refresh()
    expect(notify).not.toHaveBeenCalled()
  })

  it('writes and shows nothing when the account changed while reading', async () => {
    let release!: (value: RelayNotice) => void
    const { center, store, state, notify, onChanged } = createFixture({
      readNotice: () => new Promise((resolve) => { release = resolve }),
    })
    const reading = center.refresh()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    state.current = false
    release(notice(fresh))
    await reading
    expect(store.saved).toBeNull()
    expect(notify).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('stays quiet but readable when the record cannot be written', async () => {
    const { center, store, state, notify, onError } = createFixture()
    state.notice = notice(recent)
    await center.refresh()
    store.write = async () => { throw new Error('disk full') }
    state.notice = notice(fresh, recent)
    await center.refresh()
    expect(notify).not.toHaveBeenCalled()
    expect(center.snapshot().items).toHaveLength(2)
    expect(onError).toHaveBeenCalledWith('record-write', expect.any(Error))
  })

  it('shares read marks with the classic UI and the station', async () => {
    const syncClassicReads = vi.fn(async (ids: readonly string[]) => [recent.id, ...ids])
    const markServerRead = vi.fn(async () => undefined)
    const { center, state } = createFixture({ syncClassicReads, markServerRead })
    state.notice = notice(fresh, recent)
    await center.refresh()
    expect(center.snapshot().items.map(({ unread }) => unread)).toEqual([true, false])
    await center.open(fresh.id)
    expect(syncClassicReads).toHaveBeenLastCalledWith([fresh.id])
    expect(markServerRead).not.toHaveBeenCalled()
    state.notice = { id: 'served', text: '', entries: [{ id: '9', title: '标题', text: '正文', read: false }] }
    await center.refresh()
    await center.open('9')
    expect(markServerRead).toHaveBeenCalledExactlyOnceWith('served', '9')
    expect(await center.open('missing')).toBeNull()
  })

  it('shows the text when the picture cannot be downloaded', async () => {
    const { center, state } = createFixture({ readImage: async () => { throw new Error('offline') } })
    state.notice = notice(bulletin('i', 0, '**标题**\n正文\n![海报](https://example.com/a.png)'))
    await center.refresh()
    expect(await center.open(center.snapshot().items[0].id)).toMatchObject({ image: null, sections: [{ title: null, text: '正文' }] })
  })

  it.each([
    ['cancellation', '**充值活动已取消**\n请留意后续通知', { title: '充值活动已取消', kind: 'announcement' }, '请留意后续通知'],
    ['earlier deadline', '**充值满赠活动**\n截止：12月26日 13:00', { ended: true, kind: 'announcement' }, '截止：12月26日 13:00'],
  ] as const)('uses the latest text and drops the old picture after a same-id %s', async (_, content, expected, text) => {
    let arrive: (url: string) => void = () => undefined
    const { center, state } = createFixture({ readImage: () => new Promise((resolve) => { arrive = resolve }) })
    const original = bulletin('p', 1, promoText + '\n![海报](https://example.com/a.png)')
    state.notice = notice(original)
    await center.refresh()
    const late = center.open(original.id)
    state.now += hour
    state.notice = notice({ ...original, content })
    await center.refresh()
    arrive('data:image/png;base64,AA==')
    expect(await late).toMatchObject({
      announcement: { ...expected, id: original.id, unread: false },
      sections: [{ title: null, text }],
      image: null,
    })
  })

  it('does not hand out an announcement that was taken down while its picture was on the way', async () => {
    let arrive: (url: string) => void = () => undefined
    const { center, state } = createFixture({ readImage: () => new Promise((resolve) => { arrive = resolve }) })
    const pictured = bulletin('i', 0, '**标题**\n正文\n![海报](https://example.com/a.png)')
    state.notice = notice(pictured)
    await center.refresh()
    const kept = center.open(pictured.id)
    // 又读了一次、还在，照样给正文。
    await center.refresh()
    arrive('data:image/png;base64,AA==')
    expect(await kept).toMatchObject({ announcement: { title: '标题' } })
    const late = center.open(pictured.id)
    state.notice = notice()
    await center.refresh()
    arrive('data:image/png;base64,AA==')
    expect(await late).toBeNull()
  })

  it('keeps an ordinary notice and its pending picture when a refresh fails', async () => {
    let arrive: (url: string) => void = () => undefined
    const pictured = bulletin('i', 0, '**系统维护**\n正文\n![海报](https://example.com/a.png)')
    const readNotice = vi.fn().mockResolvedValueOnce(notice(pictured)).mockRejectedValueOnce(new Error('offline'))
    const { center } = createFixture({ readNotice, readImage: () => new Promise((resolve) => { arrive = resolve }) })
    await center.refresh()
    const opening = center.open(pictured.id)
    await expect(center.refresh()).rejects.toThrow('offline')
    const url = 'data:image/png;base64,AA=='
    arrive(url)
    expect(await opening).toMatchObject({ announcement: { title: '系统维护' }, sections: [{ text: '正文' }], image: { url } })
  })
})

describe('announcement record store', () => {
  const directories: string[] = []
  afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }) })

  it('keeps accounts apart and never replaces a damaged file', async () => {
    const directory = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-announcements-'))), 'records')
    directories.push(path.dirname(directory))
    const store = createAnnouncementRecordStore(directory)
    const record = { ...await store.read({ siteId: 'xm', userId: 1 }), reminded: ['newapi-a'], promoDays: { 'newapi-a': '20261226' } }
    await store.write({ siteId: 'xm', userId: 1 }, record)
    expect(await store.read({ siteId: 'xm', userId: 1 })).toEqual(record)
    expect((await store.read({ siteId: 'api', userId: 1 })).reminded).toEqual([])
    fs.writeFileSync(path.join(directory, 'xm-1.json'), '{"version":1')
    await expect(store.read({ siteId: 'xm', userId: 1 })).rejects.toThrow('原文件已保留')
    expect(fs.readFileSync(path.join(directory, 'xm-1.json'), 'utf8')).toBe('{"version":1')
    await expect(store.read({ siteId: '../xm', userId: 1 })).rejects.toThrow('格式错误')
  })
})
