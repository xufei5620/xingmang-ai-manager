import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { createTeamworkStartDrafts } from './teamwork-start-draft'
import type { UiDomainEnvironment } from './types'

const storage = vi.hoisted(() => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'mock',
  encryptString: (value: string) => Buffer.from(value).reverse(),
  decryptString: (value: Buffer) => Buffer.from(value).reverse().toString(),
}))
vi.mock('electron', () => ({ safeStorage: storage }))

let root: string
let folder: string
const first: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const words = { clientRequestId: 'first', text: '整理上周的销售数据' }

/** 客户选过的文件夹由 `folders` 给编号，重开以后编号全换，盘上的还在。 */
function fixture({ platform = 'darwin', executionMode = 'same-user' }: { platform?: NodeJS.Platform; executionMode?: string } = {}) {
  let lease: UiAccountLease | null = first
  const folders = new Map<string, string>()
  const refused = { ok: false, error: { code: 'INVALID_INPUT', customerMessage: '不行' } } as const
  const inspectFolder = vi.fn(async ({ folderId }: { folderId: string | null }) => {
    const found = folderId === null ? undefined : folders.get(folderId)
    return found ? { ok: true, data: { projectPath: found, displayName: path.basename(found) } } as const : refused
  })
  const grantFolder = vi.fn(async ({ projectPath }: { projectPath: string }) => {
    if (!fs.existsSync(projectPath)) return refused
    const folderId = `again-${grantFolder.mock.calls.length}`
    folders.set(folderId, projectPath)
    return { ok: true, data: { folderId, displayName: path.basename(projectPath) } } as const
  })
  const environment = {
    platform, userDataDirectory: root, runtimeLog: { log: vi.fn(), exception: vi.fn() },
    hostOptions: { systemService: { windowsExecutionMode: executionMode } },
    captureAccount() {
      const captured = lease
      return captured && { lease: captured, isCurrent: () => lease === captured }
    },
  } as unknown as UiDomainEnvironment
  const drafts = createTeamworkStartDrafts(environment, { inspectFolder, grantFolder } as unknown as Parameters<typeof createTeamworkStartDrafts>[1])
  return { ...drafts, folders, inspectFolder, grantFolder, environment, signIn: (next: UiAccountLease | null) => { lease = next } }
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teamwork-start-')))
  folder = path.join(root, '销售数据')
  fs.mkdirSync(folder)
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('teamwork start draft', () => {
  it('brings the words and the folder back after a restart without giving the page or a plain file the location', async () => {
    const before = fixture()
    before.folders.set('picked', folder)
    expect(await before.saveStartDraft({ ...words, folderId: 'picked' })).toMatchObject({ ok: true })
    const file = path.join(root, 'follow-up-drafts', 'teamwork-start', 'xm-7.dat')
    expect(fs.readFileSync(file).includes(Buffer.from('销售'))).toBe(false)
    const after = fixture()
    const read = await after.readStartDraft()
    expect(read).toEqual({ ok: true, data: { ...words, folder: { folderId: 'again-1', name: '销售数据' } } })
    expect(JSON.stringify(read)).not.toContain(path.basename(root))
    after.signIn({ ...first, userId: 9 })
    expect(await after.readStartDraft()).toEqual({ ok: true, data: null })
  })

  it('names a folder that is gone and keeps asking until the customer decides', async () => {
    const before = fixture()
    before.folders.set('picked', folder)
    await before.saveStartDraft({ ...words, folderId: 'picked' })
    fs.rmSync(folder, { recursive: true })
    const after = fixture()
    const missing = { ...words, folder: null, missingFolder: '销售数据' }
    expect(await after.readStartDraft()).toEqual({ ok: true, data: missing })
    await after.saveStartDraft({ ...words, text: '改了两个字', folderId: null, missingFolder: '销售数据' })
    expect(await fixture().readStartDraft()).toEqual({ ok: true, data: { ...missing, text: '改了两个字' } })
    await after.saveStartDraft({ ...words, folderId: null })
    expect(await fixture().readStartDraft()).toEqual({ ok: true, data: { ...words, folder: null } })
  })

  it('never reuses a remembered location while Windows runs elevated', async () => {
    const before = fixture({ platform: 'win32' })
    before.folders.set('picked', folder)
    await before.saveStartDraft({ ...words, folderId: 'picked' })
    const elevated = fixture({ platform: 'win32', executionMode: 'trusted-only' })
    expect(await elevated.readStartDraft()).toEqual({ ok: true, data: { ...words, folder: null, missingFolder: '销售数据' } })
    expect(elevated.grantFolder).not.toHaveBeenCalled()
    expect(await fixture({ platform: 'win32' }).readStartDraft()).toMatchObject({ data: { folder: { name: '销售数据' } } })
  })

  it('keeps the last version when an earlier folder lookup finishes late, and quitting waits for it', async () => {
    const drafts = fixture()
    drafts.folders.set('picked', folder)
    let release = () => {}
    const waiting = new Promise<void>((resolve) => { release = resolve })
    const look = drafts.inspectFolder.getMockImplementation()
    drafts.inspectFolder.mockImplementationOnce(async (input) => {
      await waiting
      return look!(input)
    })
    const slow = drafts.saveStartDraft({ ...words, folderId: 'picked' })
    const last = drafts.saveStartDraft({ ...words, clientRequestId: 'second', text: '最后一版', folderId: null })
    const flushed = drafts.flush()
    release()
    await flushed
    expect(await fixture().readStartDraft()).toEqual({ ok: true, data: { clientRequestId: 'second', text: '最后一版', folder: null } })
    expect([await slow, await last]).toMatchObject([{ ok: true }, { ok: true }])
  })

  it('still knows a folder whose selection has expired, but only for the same person', async () => {
    const drafts = fixture()
    drafts.folders.set('picked', folder)
    await drafts.saveStartDraft({ ...words, folderId: 'picked' })
    drafts.folders.clear()
    await drafts.saveStartDraft({ ...words, text: '半小时以后又改', folderId: 'picked' })
    expect(drafts.pickedFolder('picked')).toEqual({ folder, displayName: '销售数据' })
    expect(drafts.pickedFolder('unknown')).toBeNull()
    expect(await fixture().readStartDraft()).toMatchObject({ data: { text: '半小时以后又改', folder: { name: '销售数据' } } })
    drafts.signIn(null)
    expect(drafts.pickedFolder('picked')).toBeNull()
    drafts.signIn({ ...first, sessionRevision: 2 })
    await drafts.saveStartDraft({ ...words, text: '重新登录以后接着写', folderId: 'picked' })
    expect(drafts.pickedFolder('picked')).toEqual({ folder, displayName: '销售数据' })
    expect(await fixture().readStartDraft()).toMatchObject({ data: { text: '重新登录以后接着写', folder: { name: '销售数据' } } })
    drafts.signIn({ ...first, userId: 9 })
    expect(drafts.pickedFolder('picked')).toBeNull()
    drafts.signIn(first)
    expect(drafts.pickedFolder('picked')).toBeNull()
  })

  it('does not save under the next account when the folder lookup outlives the sign-in', async () => {
    const drafts = fixture()
    drafts.inspectFolder.mockImplementationOnce(async () => {
      drafts.signIn({ ...first, userId: 9 })
      return { ok: true, data: { projectPath: folder, displayName: '销售数据' } } as const
    })
    expect(await drafts.saveStartDraft({ ...words, folderId: 'picked' })).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(await drafts.readStartDraft()).toEqual({ ok: true, data: null })
  })

  it('forgets what was started even if the same version is written again late', async () => {
    const drafts = fixture()
    await drafts.saveStartDraft({ ...words, folderId: null })
    await drafts.started(drafts.environment.captureAccount(), 'first')
    await drafts.saveStartDraft({ ...words, folderId: null })
    expect(await fixture().readStartDraft()).toEqual({ ok: true, data: null })
  })

  it.each([{ folder: { path: '相对/目录', name: '目录' } }, { folder: { path: '/tmp/a\0b', name: '目录' } }, { folder: 'x' }, { folderId: '../x', text: 3 }])('refuses a damaged record instead of guessing: %j', async (change) => {
    const drafts = fixture()
    await drafts.saveStartDraft({ ...words, folderId: null })
    const file = path.join(root, 'follow-up-drafts', 'teamwork-start', 'xm-7.dat')
    const record = JSON.parse(storage.decryptString(fs.readFileSync(file)))
    Object.assign(record.drafts[0], change)
    fs.writeFileSync(file, storage.encryptString(JSON.stringify(record)))
    expect(await fixture().readStartDraft()).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
  })
})
