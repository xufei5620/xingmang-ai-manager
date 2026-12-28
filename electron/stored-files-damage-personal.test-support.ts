import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { createFakeConversations } from './automations/fake-conversations.test-support'
import { createFolderBook } from './automations/folder-book'
import { createAutomationService } from './automations/service'
import { createAutomationStore, type AutomationStore, type StoredTask } from './automations/store'
import { createUnattendedRateLimiter } from './automations/unattended-rate-limiter'
import { createBotStore } from './bots/bot-store'
import { createBotsService } from './bots/bots-service'
import { unwrap } from './bots/bots.test-support'
import { defaultMailProfile, type StoredProfile } from './mail/mail-records'
import { storedConclusion, storedMail, storedReport } from './mail/mail-records.test-support'
import { createMailService } from './mail/mail-service'
import { createMailStore } from './mail/mail-store'
import { damageFile, damageSuite, fakeStorage, knownOverwrite } from './stored-files-damage-fixtures.test-support'

const owner = { realmId: 'xm-account', userId: '7' } as const
const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const
const encoded = { base64: true }

function now(): Date {
  return new Date(2026, 11, 23, 10)
}

function offline(): never {
  throw new Error('Unexpected external request')
}

function bots(userDataPath: string) {
  return createBotsService({
    store: createBotStore({ userDataPath, storage: fakeStorage }),
    currentAccount: () => ({ owner, lease }), onAccountChanged: () => () => undefined,
    model: { listOptions: async () => [], complete: offline }, limiter: createUnattendedRateLimiter(),
    folders: { home: userDataPath, ownFolders: [], platform: process.platform },
    now, timers: { setTimer: () => () => undefined }, startsWithComputer: () => false,
    findPlace: () => null, findDocuments: () => null, chooseFolder: offline, isElevated: () => false,
    web: { collect: offline, readPage: offline }, openPath: offline, openExternal: offline, printHtml: offline, log: () => undefined,
  })
}

function registerBotTests(): void {
  damageSuite('bot.dat isolates an unreadable bot from the other cards', async (root, kind) => {
    const initial = bots(root)
    const { companionId } = unwrap(await initial.addPreset({ kind: 'news' }))
    const other = unwrap(await initial.addPreset({ kind: 'tidy' }))
    await initial.dispose()
    const store = createBotStore({ userDataPath: root, storage: fakeStorage })
    const saved = await store.load(owner)
    expect(saved.unreadable).toBe(0)
    expect(saved.bots.map((bot) => bot.botId).sort()).toEqual([companionId, other.companionId].sort())
    const file = path.join(root, 'companions/v1/xm-account/user-7', companionId, 'bot.dat')
    const damaged = await damageFile(file, kind, encoded)
    // Bot 校验完整字段表，多出来的字段也不能猜着读。
    expect(await store.load(owner)).toEqual({ bots: saved.bots.filter((bot) => bot.botId === other.companionId), unreadable: 1 })
    const reopened = bots(root)
    try {
      expect(unwrap(await reopened.getOverview()).companions).toMatchObject([{ companionId: other.companionId, kind: 'tidy' }])
      expect(await reopened.getCompanion({ companionId })).toMatchObject({ ok: false, error: { code: 'COMPANION_NOT_FOUND', customerMessage: '这个 Bot 已不存在' } })
    } finally {
      await reopened.dispose()
    }
    expect(await readFile(file)).toEqual(damaged)
  })
}

const task: StoredTask = {
  taskId: 'daily', revision: 1, templateId: null, title: '整理笔记', content: '汇总', providerId: 'codex',
  schedule: { frequency: 'daily', time: '12:00' }, enabled: true, after: '2026-12-23 09:00',
  folder: null, notifyOnCompletion: true, failures: 0,
}

function automations(store: AutomationStore) {
  const conversations = createFakeConversations()
  const service = createAutomationService({
    store, conversations: conversations.port, now, limiter: createUnattendedRateLimiter(),
    setTimer: () => () => undefined, onError: () => undefined,
    host: { notify: () => undefined, chooseFolder: offline, resolveFolder: offline, readLaunchAtLogin: async () => false, writeLaunchAtLogin: offline },
  })
  return { service, conversations }
}

function registerAutomationTests(): void {
  const older = { tasks: [task], runs: [] }
  const latest = { tasks: [{ ...task, title: '整理本周笔记', revision: 2 }], runs: [] }
  for (const suffix of ['', '.previous']) {
    damageSuite(`state.dat${suffix} selects the readable save or stops without running tasks`, async (root, kind) => {
      const options = { userDataPath: root, storage: fakeStorage }
      const store = createAutomationStore(options)
      await store.write(owner, older)
      expect(await store.read(owner)).toEqual(older)
      await store.write(owner, latest)
      expect(await store.read(owner)).toEqual(latest)
      const file = path.join(root, 'automations/v1/xm-account/user-7/state.dat')
      await damageFile(file + suffix, kind, encoded)
      if (suffix) {
        // 先证明只坏上一份时不受影响，再让主档也读不懂，真正走到上一份。
        expect(await createAutomationStore(options).read(owner)).toEqual(latest)
        await damageFile(file, 'truncated', encoded)
      }
      const main = await readFile(file)
      const previous = await readFile(file + '.previous')
      const reopened = createAutomationStore(options)
      const failed = kind === 'future' ? 'STORAGE_NEWER' : suffix && kind !== 'unknown' ? 'STORAGE_DAMAGED' : null
      const restored = !!suffix || kind !== 'unknown'
      if (failed) await expect(reopened.read(owner)).rejects.toMatchObject({ code: failed })
      else expect(await reopened.read(owner)).toEqual(restored ? { ...older, restored: true } : latest)
      expect(await readFile(file)).toEqual(main)
      expect(await readFile(file + '.previous')).toEqual(previous)

      const { service, conversations } = automations(reopened)
      try {
        await service.switchAccount(lease)
        const result = await service.getOverview()
        if (failed) {
          const message = failed === 'STORAGE_NEWER' ? '请更新星芒 AI' : '自动任务读取失败，原有内容未修改'
          expect(result).toMatchObject({ ok: false, error: { code: failed, customerMessage: expect.stringContaining(message) } })
          if (failed === 'STORAGE_NEWER') {
            await expect(reopened.write(owner, older)).rejects.toMatchObject({ code: failed })
            expect(await service.startOver()).toMatchObject({ ok: false, error: { code: failed } })
          }
          expect(await readFile(file)).toEqual(main)
          expect(await readFile(file + '.previous')).toEqual(previous)
          if (failed === 'STORAGE_DAMAGED') {
            expect(unwrap(await service.startOver())).toMatchObject({ tasks: [], runs: [] })
            expect(await readFile(file + '.damaged')).toEqual(main)
          }
        } else {
          const overview = unwrap(result)
          expect(overview.tasks.map(({ title }) => title)).toEqual([restored ? task.title : latest.tasks[0]!.title])
          expect(overview.restored).toBe(restored ? true : undefined)
          if (restored) expect(await readFile(file + '.damaged')).toEqual(main)
          expect(await readFile(file + '.previous')).toEqual(restored ? previous : main)
        }
        expect(conversations.opened).toEqual([])
      } finally {
        await service.dispose()
      }
    })

    damageSuite(`folders.dat${suffix} keeps only known folder choices and protects newer data`, async (root, kind) => {
      const options = { userDataPath: root, storage: fakeStorage }
      const book = createFolderBook(options)
      const first = await book.add(owner, path.join(root, 'first'))
      const second = await book.add(owner, path.join(root, 'second'))
      const choices = async () => {
        const opened = createFolderBook(options)
        return Promise.all([first, second].map(({ folderId }) => opened.resolve(owner, folderId)))
      }
      expect(await choices()).toEqual([first, second])
      const file = path.join(root, 'automations/v1/xm-account/user-7/folders.dat')
      await damageFile(file + suffix, kind, encoded)
      if (suffix) {
        expect(await choices()).toEqual([first, second])
        await damageFile(file, 'truncated', encoded)
      }
      const main = await readFile(file)
      const previous = await readFile(file + '.previous')
      const reopened = createFolderBook(options)
      const folder = path.join(root, 'third')
      if (kind === 'future') {
        const error = { code: 'STORAGE_NEWER', message: expect.stringContaining('请更新星芒 AI') }
        await expect(reopened.resolve(owner, first.folderId)).rejects.toMatchObject(error)
        await expect(reopened.add(owner, folder)).rejects.toMatchObject(error)
      } else {
        const available = kind === 'unknown'
        expect(await choices()).toEqual([!suffix || available ? first : null, !suffix && available ? second : null])
      }
      expect(await readFile(file)).toEqual(main)
      expect(await readFile(file + '.previous')).toEqual(previous)
      if (kind !== 'future' && (suffix || kind !== 'unknown')) {
        const added = await reopened.add(owner, folder)
        expect(await readFile(file + '.damaged')).toEqual(main)
        expect(await createFolderBook(options).pathOf(owner, added.folderId)).toBe(folder)
      }
    })
  }

  // 主档能读时，打开任务页、再选一个文件夹都可能滚动备份，没检查上一份的版本。
  knownOverwrite('automation startup with a newer state.dat.previous', async (root) => {
    const options = { userDataPath: root, storage: fakeStorage }
    const store = createAutomationStore(options)
    await store.write(owner, older)
    await store.write(owner, latest)
    const file = path.join(root, 'automations/v1/xm-account/user-7/state.dat.previous')
    const newer = await damageFile(file, 'future', encoded)
    const { service } = automations(createAutomationStore(options))
    try {
      await service.switchAccount(lease)
      expect(unwrap(await service.getOverview()).tasks).toMatchObject([{ revision: 2 }])
    } finally {
      await service.dispose()
    }
    expect(await createAutomationStore(options).read(owner)).toEqual(latest)
    return (await readFile(file)).equals(newer)
  })

  knownOverwrite('adding a folder with a newer folders.dat.previous', async (root) => {
    const options = { userDataPath: root, storage: fakeStorage }
    const book = createFolderBook(options)
    const first = await book.add(owner, path.join(root, 'first'))
    await book.add(owner, path.join(root, 'second'))
    const file = path.join(root, 'automations/v1/xm-account/user-7/folders.dat.previous')
    const newer = await damageFile(file, 'future', encoded)
    const added = await createFolderBook(options).add(owner, path.join(root, 'third'))
    expect(await book.resolve(owner, first.folderId)).toEqual(first)
    expect(await book.resolve(owner, added.folderId)).toEqual(added)
    return (await readFile(file)).equals(newer)
  })
}

function registerMailTests(): void {
  const dueDate = '2026-12-26'
  const mail = storedMail('1', { state: 'done', conclusion: storedConclusion({ deadline: { text: '周六', date: dueDate } }) })
  const profile: StoredProfile = {
    ...defaultMailProfile, enabled: true, after: '2026-12-23 10:00',
    mailboxes: [{ mailboxId: mail.mailboxId, providerId: 'qq', address: 'a@example.test', credential: 'fixture', health: 'ok', receivedUntil: null, senders: [] }],
  }
  const report = storedReport({ status: 'ready', mails: [mail] })
  const other = storedReport({ reportId: 'report-0002', date: '2026-12-22', status: 'ready' })
  const reminders = [{ mailId: mail.mailId, mailboxId: mail.mailboxId, dueDate, summary: '报价' }]
  const files = { profile: 'profile.dat', report: `reports/${report.reportId}.dat`, reminders: 'reminders.dat' }
  async function seed(root: string, name: string) {
    const options = { userDataDirectory: root, storage: fakeStorage, owner, isCurrent: () => true }
    const store = createMailStore(options)
    await store.saveProfile(profile)
    await store.saveReport(report)
    await store.saveReport(other)
    await store.saveReminders(reminders)
    const saved = await createMailStore(options).load()
    expect(saved).toEqual({ profile, isProfileLost: false, reports: expect.arrayContaining([report, other]), reminders })
    return { options, saved, file: path.join(root, 'mail-digest/v1/xm-account/user-7', name) }
  }

  function open(root: string) {
    return createMailService({
      createStore: (owner, isCurrent) => createMailStore({ userDataDirectory: root, storage: fakeStorage, owner, isCurrent }),
      now, setTimer: () => () => undefined, model: { listOptions: async () => [], complete: offline },
      limiter: createUnattendedRateLimiter(), readFeatureOff: () => null, openUrl: offline, openSocket: offline,
      notifyReminder: () => undefined, onError: () => undefined,
    })
  }

  for (const [part, name] of Object.entries(files)) {
    damageSuite(`mail ${name} keeps independent settings, reports and reminders`, async (root, kind) => {
      const { options, saved, file } = await seed(root, name)
      const damaged = await damageFile(file, kind, encoded)
      const lost = kind === 'unknown' ? null : part
      const settingsLost = lost === 'profile'
      expect(await createMailStore(options).load()).toEqual({
        profile: settingsLost ? null : profile, isProfileLost: settingsLost,
        reports: lost === 'report' ? [other] : saved.reports, reminders: lost === 'reminders' ? [] : reminders,
      })
      const service = open(root)
      try {
        await service.switchAccount(lease)
        const state = unwrap(await service.getState())
        expect(state.settingsLost).toBe(settingsLost)
        expect(state.enabled).toBe(!settingsLost)
        expect(state.mailboxes.map(({ mailboxId }) => mailboxId)).toEqual(settingsLost ? [] : [mail.mailboxId])
        expect(state.reports.map(({ reportId }) => reportId)).toEqual(lost === 'report' ? [other.reportId] : [report.reportId, other.reportId])
        const view = await service.getReport({ reportId: report.reportId })
        if (lost === 'report') expect(view).toMatchObject({ ok: false, error: { code: 'REPORT_NOT_FOUND', customerMessage: '这份汇报已被清理' } })
        else expect(unwrap(view).items).toMatchObject([{ mailId: mail.mailId, reminder: lost === 'reminders' ? 'off' : 'on' }])
      } finally {
        await service.dispose()
      }
      expect(await readFile(file)).toEqual(damaged)
    })
  }

  knownOverwrite('mail cleanup after eight days with a newer report', async (root) => {
    const { options, file } = await seed(root, files.report)
    const newer = await damageFile(file, 'future', encoded)
    const modified = (await stat(file)).mtimeMs
    const afterDays = (days: number) => createMailStore({ ...options, now: () => new Date(modified + days * 86_400_000) }).load()
    const remaining = { profile, isProfileLost: false, reports: [other], reminders }
    expect(await afterDays(8)).toEqual(remaining)
    expect(await readFile(file)).toEqual(newer)
    expect(await afterDays(9)).toEqual(remaining)
    const present = (await readdir(path.dirname(file))).includes(path.basename(file))
    return present && (await readFile(file)).equals(newer)
  })

  for (const part of ['profile', 'reminders'] as const) {
    knownOverwrite(`saving mail settings with a newer ${files[part]}`, async (root) => {
      const { file } = await seed(root, files[part])
      const newer = await damageFile(file, 'future', encoded)
      const service = open(root)
      try {
        await service.switchAccount(lease)
        const state = unwrap(await service.getState())
        expect(state.settingsLost).toBe(part === 'profile')
        expect(await readFile(file)).toEqual(newer)
        if (part === 'profile') {
          const settings = unwrap(await service.updateSettings({ expectedRevision: state.settings.revision, dailyTime: '11:00' }))
          expect(settings.dailyTime).toBe('11:00')
        } else {
          const ref = { reportId: report.reportId, mailId: mail.mailId }
          expect(unwrap(await service.getReport(ref)).items).toMatchObject([{ reminder: 'off' }])
          const changed = unwrap(await service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
          expect(changed.items).toMatchObject([{ reminder: 'on' }])
        }
      } finally {
        await service.dispose()
      }
      return (await readFile(file)).equals(newer)
    })
  }
}

export function registerPersonalTests(): void {
  registerBotTests()
  registerAutomationTests()
  registerMailTests()
}
