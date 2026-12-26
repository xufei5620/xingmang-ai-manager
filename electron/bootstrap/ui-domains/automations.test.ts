import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutomationNotice } from '../../automations/conversation-port'
import { createFakeHostedChatPort } from '../../native-chat/internal/fake.test-support'
import type { AutomationDomainEvent, AutomationTaskDraft } from '../../ui-bridge/core/automation-contract'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { createAutomationsRuntime } from './automations'

const picked = vi.hoisted(() => ({ canceled: false, filePaths: [] as string[] }))
vi.mock('electron', () => ({
  dialog: { showOpenDialog: async () => picked },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(Buffer.from(text).toString('hex')),
    decryptString: (data: Buffer) => Buffer.from(data.toString(), 'hex').toString(),
  },
}))

const alice: UiAccountLease = { siteId: 'xm', userId: 1, sessionRevision: 1 }
const bob: UiAccountLease = { siteId: 'xm', userId: 2, sessionRevision: 2 }
const number = '00000000-0000-4000-8000-000000000001'
const draft: AutomationTaskDraft = {
  templateId: null, title: '日报', content: '做日报', schedule: { frequency: 'daily', time: '09:00' },
  providerId: 'codex', folderId: null, notifyOnCompletion: true,
}
const directories: string[] = []

async function createFixture() {
  const userDataDirectory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-automations-')))
  directories.push(userDataDirectory)
  let lease: UiAccountLease | null = alice
  const chats = createFakeHostedChatPort({ origin: 'automation', lease })
  const notices: AutomationNotice[] = []
  const log = vi.fn()
  const runtime = createAutomationsRuntime({
    userDataDirectory,
    runtimeLog: { log, exception: vi.fn() },
    accountSessionReady: Promise.resolve(),
    captureAccount: () => (lease ? { lease, isCurrent: () => true } : null),
    mainWindow: () => null,
  }, {
    chats: chats.port, notify: (notice) => notices.push(notice), readLaunchAtLogin: async () => null, writeLaunchAtLogin: async () => undefined,
  })
  await vi.waitFor(async () => expect((await runtime.service.getOverview()).ok).toBe(true))
  return {
    runtime, chats, notices, log, userDataDirectory,
    async tasks() {
      const reply = await runtime.service.getOverview()
      if (!reply.ok) throw new Error(reply.error.customerMessage)
      return reply.data
    },
    async switchTo(next: UiAccountLease | null) {
      await runtime.quiesce?.()
      lease = next
      chats.accountSwitched(next)
      runtime.accountChanged?.({ lease: next, previous: alice, userChanged: true })
      runtime.transitionSettled?.()
    },
    renew(next: UiAccountLease) {
      lease = next
      chats.changeLease(next)
      runtime.accountChanged?.({ lease: next, previous: alice, userChanged: false })
    },
  }
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('automations runtime', () => {
  it('runs a trial in the chosen folder without showing its path, and reports it as running', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    const shop = path.join(fixture.userDataDirectory, '店里')
    picked.filePaths = [shop]
    const folder = await service.chooseFolder()
    if (!folder.ok || !folder.data) throw new Error('no folder')
    const events: AutomationDomainEvent[] = []
    service.subscribe((event) => events.push(event))
    await service.tryTask({ clientRequestId: number, taskId: null, draft: { ...draft, folderId: folder.data.folderId } })
    await vi.waitFor(() => expect(fixture.chats.turns).toHaveLength(1))
    expect(fixture.chats.opened()[0].projectPath).toBe(shop)
    expect(fixture.runtime.activeWork?.()).toEqual([{ label: '自动任务', count: 1 }])
    fixture.chats.turns[0].complete('做好了')
    await vi.waitFor(() => expect(events.at(-1)?.overview.runs[0]).toMatchObject({ status: 'completed', summary: '做好了', folderName: '店里' }))
    expect(events.at(-1)?.sessionRevision).toBe(1)
    expect(JSON.stringify([events, folder, fixture.log.mock.calls])).not.toContain(fixture.userDataDirectory)
    expect(fixture.runtime.activeWork?.()).toEqual([{ label: '自动任务', count: 0 }])
  })

  it('stops the work of the previous account and writes nothing of it into the next one', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    await service.createTask({ draft })
    await service.tryTask({ clientRequestId: number, taskId: null, draft })
    await vi.waitFor(() => expect(fixture.chats.turns).toHaveLength(1))
    const events: AutomationDomainEvent[] = []
    service.subscribe((event) => events.push(event))
    await fixture.switchTo(bob)
    fixture.chats.turns[0].complete('晚到的')
    await vi.waitFor(async () => expect(await fixture.tasks()).toMatchObject({ tasks: [], runs: [] }))
    expect(events.filter(({ sessionRevision }) => sessionRevision === 2).every(({ overview }) => overview.runs.length === 0)).toBe(true)
    await fixture.switchTo({ ...alice, sessionRevision: 3 })
    await vi.waitFor(async () => expect(await fixture.tasks()).toMatchObject({ tasks: [{ title: '日报' }], runs: [{ status: 'stopped' }] }))
  })

  it('goes on after the same customer renews the sign-in or a switch falls through', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    await service.tryTask({ clientRequestId: number, taskId: null, draft })
    await vi.waitFor(() => expect(fixture.chats.turns).toHaveLength(1))
    fixture.renew({ ...alice, sessionRevision: 4 })
    expect(fixture.runtime.activeWork?.()).toEqual([{ label: '自动任务', count: 1 }])
    const { runs } = await fixture.tasks()
    expect(await service.stopRun({ runId: runs[0].runId })).toMatchObject({ ok: true })
    expect(fixture.chats.turns[0].settled).toBe('stopped')
    await fixture.runtime.quiesce?.()
    expect((await service.getOverview()).ok).toBe(false)
    fixture.runtime.transitionSettled?.()
    await vi.waitFor(async () => expect((await service.getOverview()).ok).toBe(true))
  })

  it('leaves no timer behind after quitting', async () => {
    const fixture = await createFixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await fixture.runtime.service.createTask({ draft })
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      await fixture.runtime.prepareToQuit?.()
      fixture.runtime.dispose?.()
      fixture.runtime.transitionSettled?.()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
