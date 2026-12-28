import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, vi } from 'vitest'
import { createAnnouncementCenter } from './announcement-center'
import { AnnouncementReadStore } from './announcement-read-store'
import { createAnnouncementRecordStore, emptyAnnouncementRecord } from './announcement-record-store'
import { createAppChoiceStore } from './app-center/choice-store'
import { createAppCenterService, defaultMyAppIds } from './app-center/service'
import { createBalanceAlerts, createSpendSpikeRecordStore } from './balance-alerts'
import { createDomainFixture } from './bootstrap/ui-domains/domain-fixture.test-support'
import { createInvitesRuntime, createInviteVisitStore } from './bootstrap/ui-domains/invites'
import { createEmptyBalanceRecordStore } from './empty-balance-alert'
import { createUpgradeNotice } from './first-run/upgrade-notice'
import { createMessageCenter } from './message-center/center'
import { createMessageReadStore } from './message-center/read-store'
import type { SourceMessages } from './message-center/types'
import { createSpendSpikeWatch } from './spend-spike'
import { damageFile, damageSuite, knownOverwrite } from './stored-files-damage-fixtures.test-support'
import { createToolInstallBoard } from './tool-install-board'
import { createToolUpdateReminder, createToolUpdateReminderStore } from './tool-update-reminder'
import { invitesDomain } from './ui-bridge/domains/invites'

const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const
const account = { lease, isCurrent: () => true }
const balanceScope = 'solov:7'
const publishedAt = '2026-12-25T08:00:00.000Z'
const at = Date.parse(publishedAt)
const bulletinId = `newapi-${'a'.repeat(64)}`

async function prepareToolReminder(root: string) {
  const store = createToolUpdateReminderStore(root)
  await store.write({ codex: '1.0.0' })
  expect(await store.read()).toEqual({ codex: '1.0.0' })
  const notify = vi.fn()
  return { file: path.join(root, 'tool-update-reminders.json'), notify, reminder: createToolUpdateReminder({ store, notify }) }
}

async function prepareUpgrade(root: string) {
  const file = path.join(root, 'first-run', 'upgrade-notice.json')
  const open = (justUpdated: boolean) => createUpgradeNotice({
    filePath: file, currentVersion: '1.0.0', links: [], rollbackTargetVersion: null, now: () => new Date(at),
    installedRelease: { justUpdated, previousVersion: justUpdated ? '0.2.28' : '1.0.0' },
  })
  await open(true).whenSaved()
  expect(open(false).snapshot()).toMatchObject({ visible: true, previousVersion: '0.2.28' })
  return { file, open }
}

async function interruptedInstall(root: string) {
  const filePath = path.join(root, 'first-run', 'unfinished-installs.json')
  const open = () => createToolInstallBoard({ filePath })
  const board = open()
  board.start('codex', 'agents', () => ({ cancelled: true, reason: null }))
  board.close()
  await board.whenSaved()
  expect(open().interrupted('codex')).toBe(true)
  return { filePath, open }
}

async function prepareAppChoice(root: string) {
  const directory = path.join(root, 'app-center')
  const store = createAppChoiceStore(directory)
  await store.write(lease, ['tools'], () => undefined)
  expect(store.read(lease)).toEqual(['tools'])
  const center = createAppCenterService({
    store, captureAccount: () => account, connectedDomainIds: () => [],
    readActivity: () => ({ items: [], failedDomainIds: [] }), noteReadFailure: vi.fn(),
  })
  return { file: path.join(directory, 'xm-7.json'), center }
}

export function registerNoticeTests(): void {
  damageSuite('unfinished tool installs', async (root, kind) => {
    const { filePath, open } = await interruptedInstall(root)
    const bytes = await damageFile(filePath, kind)
    const board = open()
    expect(board.interrupted('codex')).toBe(kind === 'unknown')
    expect(board.current('codex')).toBeNull()
    await board.whenSaved()
    expect(await readFile(filePath)).toEqual(bytes)
  })

  knownOverwrite('starting another install with a newer progress record', async root => {
    const { filePath, open } = await interruptedInstall(root)
    const bytes = await damageFile(filePath, 'future')
    const board = open()
    board.start('claude', 'agents', () => ({ cancelled: true, reason: null }))
    await board.whenSaved()
    return (await readFile(filePath)).equals(bytes)
  })

  damageSuite('message center read markers', async (root, kind) => {
    const directory = path.join(root, 'message-center')
    const file = path.join(directory, 'xm-7.json')
    const store = createMessageReadStore(directory)
    const record = { read: ['bots:one'], firstSeen: {} }
    await store.write(lease, record)
    expect(await store.read(lease)).toEqual(record)
    const bytes = await damageFile(file, kind)
    const source: SourceMessages = {
      read: async () => [{ key: 'one', category: 'task', title: '任务', detail: '已完成', at: publishedAt, target: { kind: 'page', page: 'bots' } }],
      subscribe: () => () => undefined,
    }
    const onError = vi.fn()
    const center = createMessageCenter({ store, captureAccount: () => account, sources: () => new Map([['bots', source]]), onError })
    try {
      const unread = kind !== 'unknown'
      expect(await center.service.getSnapshot()).toMatchObject({ ok: true, data: { items: [{ id: 'bots:one', unread }], unreadCount: Number(unread) } })
      if (unread) expect(onError).toHaveBeenCalledWith('record-read', expect.any(Error))
      expect(await center.service.markAllRead()).toMatchObject({ ok: true, data: { unreadCount: 0 } })
      expect(await readFile(file)).toEqual(bytes)
    } finally {
      center.dispose()
    }
  })

  damageSuite('announcement read and reminder records', async (root, kind) => {
    const directory = path.join(root, 'announcement-records')
    const file = path.join(directory, 'xm-7.json')
    const store = createAnnouncementRecordStore(directory)
    const record = { ...emptyAnnouncementRecord, timelineKnown: true, read: [bulletinId], reminded: [bulletinId] }
    await store.write(lease, record)
    expect(await store.read(lease)).toEqual(record)
    const bytes = await damageFile(file, kind)
    const notify = vi.fn(() => true)
    const onError = vi.fn()
    const center = createAnnouncementCenter({
      owner: lease, store, notify, onError, onChanged: vi.fn(), isCurrent: account.isCurrent, isForeground: () => false, now: () => at,
      readNotice: async () => ({ id: 'n', text: '', bulletins: [{ id: bulletinId, content: '**公告**\n正文', extra: '', publishedAt, type: 'default' }] }),
    })
    await center.refresh()
    const unread = kind !== 'unknown'
    expect(center.snapshot()).toMatchObject({ loaded: true, items: [{ id: bulletinId, unread }], popupId: null })
    if (unread) expect(onError).toHaveBeenCalledWith('record-read', expect.any(Error))
    await center.markAllRead()
    expect(center.snapshot().unreadCount).toBe(0)
    expect(notify).not.toHaveBeenCalled()
    expect(await readFile(file)).toEqual(bytes)
  })

  damageSuite('announcement markers shared with the classic client', async (root, kind) => {
    const directory = path.join(root, 'announcement-reads')
    const file = path.join(directory, 'xm-account-7.json')
    const reads = new AnnouncementReadStore(directory)
    await reads.sync('xm-account:7', [bulletinId])
    expect(await reads.sync('xm-account:7', [])).toEqual([bulletinId])
    const bytes = await damageFile(file, kind)
    await expect(reads.sync('xm-account:7', [`newapi-${'b'.repeat(64)}`])).rejects.toThrow('公告已读记录损坏或格式不兼容')
    expect(await readFile(file)).toEqual(bytes)
  })

  damageSuite('tool update reminders for an unchanged target', async (root, kind) => {
    const { file, notify, reminder } = await prepareToolReminder(root)
    const bytes = await damageFile(file, kind)
    const observed = reminder.observe([{ id: 'codex', version: '1.0.0' }])
    if (kind === 'unknown' || kind === 'future') await expect(observed).resolves.toBe(false)
    else await expect(observed).rejects.toThrow(SyntaxError)
    expect(notify).not.toHaveBeenCalled()
    expect(await readFile(file)).toEqual(bytes)
  })

  damageSuite('pending upgrade notice after an ordinary restart', async (root, kind) => {
    const { file, open } = await prepareUpgrade(root)
    const bytes = await damageFile(file, kind)
    const notice = open(false)
    expect(notice.snapshot()).toMatchObject({ visible: kind === 'unknown', previousVersion: kind === 'unknown' ? '0.2.28' : null })
    await notice.whenSaved()
    expect(await readFile(file)).toEqual(bytes)
  })

  damageSuite('app center sidebar choices', async (root, kind) => {
    const { file, center } = await prepareAppChoice(root)
    const bytes = await damageFile(file, kind)
    const result = await center.service.listApps()
    center.dispose()
    if (!result.ok) throw new Error(result.error.customerMessage)
    const pinned = result.data.filter(app => app.inMyApps).map(app => app.appId)
    expect(pinned.sort()).toEqual(kind === 'unknown' ? ['tools'] : [...defaultMyAppIds].sort())
    expect(await readFile(file)).toEqual(bytes)
  })

  // These three files are account maps without a schema version. A numeric
  // "version" entry is another key, not a supported newer-format check.
  damageSuite('empty balance notification history', async (root, kind) => {
    const file = path.join(root, 'balance-empty-notified.json')
    const initial = createEmptyBalanceRecordStore(root)
    expect(await initial.claim(balanceScope, at)).toBe(true)
    expect(await createEmptyBalanceRecordStore(root).claim(balanceScope, at)).toBe(false)
    const bytes = await damageFile(file, kind, { versionKey: null })
    const emptyRecord = createEmptyBalanceRecordStore(root)
    await emptyRecord.release('solov:8')
    expect(await readFile(file)).toEqual(bytes)
    const notify = vi.fn()
    const alerts = createBalanceAlerts({
      emptyRecord, notify, ...createSpendSpikeRecordStore(root, () => at), readBaseline: async () => ({ hourQuota: 0, weekQuota: 0 }),
    })
    const sample = { scope: balanceScope, userId: 7, quota: 0, quotaPerUnit: 1, at: at + 1, subscribed: false, supportsUsage: false }
    await alerts.observe(sample)
    await alerts.observe(sample)
    if (kind === 'unknown' || kind === 'future') {
      expect(notify).not.toHaveBeenCalled()
      expect(await readFile(file)).toEqual(bytes)
    } else expect(notify).toHaveBeenCalledExactlyOnceWith('balance', `balance-empty:7:${sample.at}`)
  })

  damageSuite('spending spike quiet period', async (root, kind) => {
    const file = path.join(root, 'spend-spike-notified.json')
    const open = () => createSpendSpikeRecordStore(root, () => at)
    await open().rememberNotifiedAt(balanceScope, at)
    expect(await open().readNotifiedAt(balanceScope)).toBe(at)
    const bytes = await damageFile(file, kind, { versionKey: null })
    const records = open()
    const quiet = kind === 'unknown' || kind === 'future'
    expect(await records.readNotifiedAt(balanceScope)).toBe(quiet ? at : null)
    expect(await readFile(file)).toEqual(bytes)
    const notify = vi.fn()
    const watch = createSpendSpikeWatch({ ...records, notify, readBaseline: async () => ({ hourQuota: 6, weekQuota: 6 }) })
    const sample = { scope: balanceScope, account: balanceScope, quotaPerUnit: 1 }
    await watch.observe({ ...sample, at, quota: 10 })
    await watch.observe({ ...sample, at: at + 1, quota: 4 })
    if (quiet) {
      expect(notify).not.toHaveBeenCalled()
      expect(await readFile(file)).toEqual(bytes)
    } else expect(notify).toHaveBeenCalledExactlyOnceWith(`spend:solov-7:${at + 1}`, { cents: 600, multiple: null })
  })

  damageSuite('last invite count and new friend indicator', async (root, kind) => {
    const file = path.join(root, 'ui-invites', 'visits.json')
    const visits = createInviteVisitStore(root)
    await visits.write('xm:7', 1)
    expect(await visits.read('xm:7')).toBe(1)
    const bytes = await damageFile(file, kind, { versionKey: null })
    const known = kind === 'unknown' || kind === 'future'
    if (known) await expect(visits.read('xm:7')).resolves.toBe(1)
    else await expect(visits.read('xm:7')).rejects.toThrow(SyntaxError)
    expect(await readFile(file)).toEqual(bytes)
    const accountService = {
      getProfile: async () => ({
        userId: 7, username: 'demo', displayName: null, email: null, group: null, quota: 0, usedQuota: 0,
        requestCount: 0, affCode: null, affCount: 2, affQuota: 0, affHistoryQuota: 0,
      }),
      getBalance: async () => ({ quotaPerUnit: 1, displayAmount: 0 }),
    }
    const fixture = createDomainFixture({
      definition: invitesDomain, lease,
      parts: { userDataDirectory: root, hostOptions: { accountService } as never },
      create: env => createInvitesRuntime(env, undefined, visits),
    })
    try {
      expect(await fixture.call('getSummary')).toMatchObject({ ok: true, data: { invitedCount: 2, joinedSinceLastVisit: known } })
    } finally {
      fixture.host.dispose()
    }
  })

  knownOverwrite('newer tool reminder after detecting a different version', async root => {
    const { file, reminder, notify } = await prepareToolReminder(root)
    const bytes = await damageFile(file, 'future')
    expect(await reminder.observe([{ id: 'codex', version: '2.0.0' }])).toBe(true)
    expect(notify).toHaveBeenCalledExactlyOnceWith('cli-update:codex.2.0.0')
    return (await readFile(file)).equals(bytes)
  })

  knownOverwrite('newer app choices after changing the sidebar', async root => {
    const { file, center } = await prepareAppChoice(root)
    const bytes = await damageFile(file, 'future')
    const result = await center.service.setMyApps({ appIds: ['chat'] })
    center.dispose()
    if (!result.ok) throw new Error(result.error.customerMessage)
    expect(result.data.filter(app => app.inMyApps).map(app => app.appId)).toEqual(['chat'])
    return (await readFile(file)).equals(bytes)
  })

  knownOverwrite('newer upgrade record when crossing from the classic version again', async root => {
    const { file, open } = await prepareUpgrade(root)
    const bytes = await damageFile(file, 'future')
    const notice = open(true)
    await notice.whenSaved()
    expect(notice.snapshot()).toMatchObject({ visible: true, previousVersion: '0.2.28' })
    return (await readFile(file)).equals(bytes)
  })
}
