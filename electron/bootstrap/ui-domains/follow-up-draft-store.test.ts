import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { teamworkDomain } from '../../ui-bridge/domains/teamwork'
import { createFollowUpDraftStore } from './follow-up-draft-store'

const storage = vi.hoisted(() => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: vi.fn(() => 'mock'),
  encryptString: (value: string) => Buffer.from(value).reverse(),
  decryptString: (value: Buffer) => Buffer.from(value).reverse().toString(),
}))
vi.mock('electron', () => ({ safeStorage: storage }))

let root: string
const draft = { conversationId: 'one', clientRequestId: 'first', text: '第一句' }
const next = { ...draft, clientRequestId: 'second', text: '下一句' }

function fixture() {
  let active = true
  const ticket = { lease: { siteId: 'xm' as const, userId: 7, sessionRevision: 1 }, isCurrent: () => active }
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const environment = { userDataDirectory: root, captureAccount: () => ticket, runtimeLog }
  const store = createFollowUpDraftStore(environment, 'teamwork', teamworkDomain.methods.saveFollowUpDraft.input)
  return { ...store, runtimeLog, ticket, expire: () => { active = false } }
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'follow-up-drafts-')))
  storage.getSelectedStorageBackend.mockReturnValue('mock')
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('follow-up draft storage', () => {
  it('keeps newer typing through an old receipt, including a late duplicate write', async () => {
    const store = fixture()
    const other = { ...draft, conversationId: 'two' }
    await store.saveFollowUpDraft(other)
    await store.saveFollowUpDraft(draft)
    const accepted = store.forget(store.ticket, 'one', 'first')
    const saving = store.saveFollowUpDraft(next)
    await store.saveFollowUpDraft(draft)
    await accepted
    expect(await saving).toMatchObject({ ok: true })
    await store.forget(store.ticket, 'one', 'first')
    expect(await fixture().listFollowUpDrafts()).toEqual({ ok: true, data: [other, next] })
    await store.forget(store.ticket, 'one', 'second')
    expect(await fixture().listFollowUpDrafts()).toEqual({ ok: true, data: [other] })
    await store.forget(store.ticket, 'two')
    expect(await fixture().listFollowUpDrafts()).toEqual({ ok: true, data: [] })
  })

  it('rejects a stale save or read and never returns the previous account draft', async () => {
    const store = fixture()
    await store.saveFollowUpDraft(draft)
    const saving = store.saveFollowUpDraft(next)
    const reading = store.listFollowUpDrafts()
    store.expire()
    expect(await saving).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(await reading).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(await fixture().listFollowUpDrafts()).toEqual({ ok: true, data: [draft] })
  })

  it('keeps unreadable records intact and never falls back to plaintext', async () => {
    const store = fixture()
    storage.getSelectedStorageBackend.mockReturnValue('basic_text')
    expect(await store.saveFollowUpDraft(draft)).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    expect(fs.readdirSync(root)).toEqual([])
    storage.getSelectedStorageBackend.mockReturnValue('mock')
    await store.saveFollowUpDraft(draft)
    const file = path.join(root, 'follow-up-drafts', 'teamwork', 'xm-7.dat')
    const content = fs.readFileSync(file)
    expect(content.includes(draft.text)).toBe(false)
    const record = JSON.parse(storage.decryptString(content))
    for (const invalid of [{ owner: 'api-7' }, { domain: 'group-chat' }, { version: 2 }, { drafts: [draft, draft] }, { drafts: [{ ...draft, path: root }] }]) {
      const bytes = storage.encryptString(JSON.stringify({ ...record, ...invalid }))
      fs.writeFileSync(file, bytes)
      expect(await store.listFollowUpDrafts()).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
      expect(await store.saveFollowUpDraft(next)).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
      expect(fs.readFileSync(file)).toEqual(bytes)
    }
  })

  it('does not return an accepted draft when clearing it failed or log its text', async () => {
    const store = fixture()
    await store.saveFollowUpDraft(draft)
    storage.getSelectedStorageBackend.mockReturnValue('basic_text')
    await store.forget(store.ticket, 'one', 'first')
    storage.getSelectedStorageBackend.mockReturnValue('mock')
    expect(await store.listFollowUpDrafts()).toEqual({ ok: true, data: [] })
    expect(store.runtimeLog.log).toHaveBeenCalledOnce()
    expect(JSON.stringify(store.runtimeLog.log.mock.calls)).not.toContain(draft.text)
    await store.flush()
    expect(await fixture().listFollowUpDrafts()).toEqual({ ok: true, data: [] })
  })
})
