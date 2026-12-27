import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { compareFolders } from './adoption'
import { FakeGroupChatPort } from './fake-port.test-support'
import { createGroupChatFolders, type GroupChatFolders } from './folder-list'
import { createGroupChatService, type GroupChatService } from './service'
import type { GroupChatLease, GroupChatResult, GroupChatView } from './types'

// 文件夹名单、写入记录、磁盘都用真的：问题全出在「那个位置上的是不是原来那一个」，假的名单试不出来。

const lease: GroupChatLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
let root: string
let projects: string
let project: string
let port: FakeGroupChatPort
let folders: GroupChatFolders
let service: GroupChatService
let requestCount: number

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'group-replaced-')))
  projects = path.join(root, 'projects')
  project = path.join(root, 'shop')
  fs.mkdirSync(projects)
  port = new FakeGroupChatPort()
  requestCount = 0
  restart()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await service.prepareToQuit()
  fs.rmSync(root, { recursive: true, force: true })
})

function restart(): void {
  folders = createGroupChatFolders({
    root: path.join(root, 'lists'),
    platform: process.platform,
    home: path.join(root, 'home'),
    projectsDirectory: () => projects,
    currentLease: () => lease,
    pickFolder: async () => project,
  })
  service = createGroupChatService({
    root: path.join(root, 'data'),
    port,
    folders,
    pictures: { draw: async () => ({ bytes: Buffer.from('picture'), mimeType: 'image/webp', width: 1120, height: 900 }), dispose: () => undefined },
    currentLease: () => lease,
    freeBytes: async () => 100 * 1024 ** 3,
    stopTimeoutMs: 60,
  })
}

function data<TData>(result: GroupChatResult<TData>): TData {
  if (!result.ok) throw new Error(`${result.error.code} ${result.error.customerMessage}`)
  return result.data
}

async function view(groupId: string): Promise<GroupChatView> {
  const group = data(await service.getSnapshot()).groups.find((candidate) => candidate.groupId === groupId)
  if (!group) throw new Error('group missing')
  return group
}

/** 读列表时离开过的文件夹在后台看，多读几次、等它们都看完。 */
async function lookAgain(groupId: string): Promise<GroupChatView> {
  for (let round = 0; round < 3; round += 1) {
    await view(groupId)
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  return view(groupId)
}

function readFiles(folder: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(folder).sort().map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')]))
}

const finished = { 'extra.css': 'new', 'index.html': 'new' }
const original = { 'index.html': 'old' }

/** 做好一版并写进项目。folder 不给就是「新建文件夹」。 */
async function adoptOnce(useProject: boolean): Promise<{ groupId: string; folder: string }> {
  let folder: { kind: 'new' } | { kind: 'project'; folderId: string } = { kind: 'new' }
  if (useProject) {
    fs.mkdirSync(project)
    fs.writeFileSync(path.join(project, 'index.html'), 'old')
    folder = { kind: 'project', folderId: data(await chooseFolder()).folderId }
  }
  const { groupId } = data(await service.start({ clientRequestId: `request-${requestCount += 1}`, text: '花店', providerIds: ['codex'], folder }))
  await vi.waitFor(() => expect(port.sends).toHaveLength(1), { timeout: 3000 })
  await vi.waitFor(async () => expect((await view(groupId)).members[0].state).toBe('running'), { timeout: 3000 })
  port.finish('codex', finished)
  await vi.waitFor(async () => expect((await view(groupId)).members[0].state).toBe('ready'), { timeout: 3000 })
  const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
  data(await service.adopt({ previewId: preview.previewId }))
  return { groupId, folder: useProject ? project : path.join(projects, '花店') }
}

async function chooseFolder(): Promise<GroupChatResult<{ folderId: string }>> {
  const chosen = await folders.choose()
  if (!chosen) throw new Error('nothing chosen')
  return { ok: true, data: chosen }
}

function journalOf(groupId: string): string {
  const adoptions = path.join(root, 'data', 'xm-7', groupId, 'adoptions')
  const [adoptionId] = fs.readdirSync(adoptions)
  return path.join(adoptions, adoptionId, 'journal.json')
}

/** 断电那一刻的样子：文件写了，账还没记成写完。 */
async function losePower(groupId: string, forgetFolder = false): Promise<void> {
  await service.prepareToQuit()
  const recordFile = path.join(root, 'data', 'xm-7', groupId, 'group.json')
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'))
  const [adoption] = record.adoptions
  fs.writeFileSync(recordFile, JSON.stringify({ ...record, adoptions: [], pendingAdoption: { ...adoption, folder: { folderId: record.folderId, name: record.folderName } } }))
  const { targetFolder, ...journal } = JSON.parse(fs.readFileSync(journalOf(groupId), 'utf8'))
  expect(targetFolder).toBeDefined()
  fs.writeFileSync(journalOf(groupId), JSON.stringify({ ...journal, phase: 'applying', ...(forgetFolder ? {} : { targetFolder }) }))
}

async function saveElsewhere(groupId: string): Promise<GroupChatView> {
  const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1, destination: { kind: 'new' } }))
  return data(await service.adopt({ previewId: preview.previewId }))
}

/** 写到一半时拔掉、另存到了新文件夹。原来那个放在 away。 */
async function savedElsewhere(forgetFolder = false): Promise<{ groupId: string; away: string; saved: string }> {
  const { groupId } = await adoptOnce(true)
  await losePower(groupId, forgetFolder)
  const away = `${project}-away`
  fs.renameSync(project, away)
  restart()
  await vi.waitFor(async () => expect(await view(groupId)).toMatchObject({ folder: { missing: true }, unrestoredFiles: ['extra.css', 'index.html'] }))
  await saveElsewhere(groupId)
  const saved = path.join(projects, 'shop')
  expect(readFiles(saved)).toEqual(finished)
  return { groupId, away, saved }
}

describe('a folder that is no longer the one that was written to', () => {
  it('never takes a new folder in the same place for the old one, and keeps what was just saved there', async () => {
    const { groupId, folder } = await adoptOnce(false)
    await losePower(groupId)
    fs.rmSync(folder, { recursive: true })
    restart()
    await vi.waitFor(async () => expect((await view(groupId)).folder.missing).toBe(true))
    await saveElsewhere(groupId)
    expect(readFiles(folder)).toEqual(finished)
    expect(await lookAgain(groupId)).toMatchObject({ adoption: { version: 1 }, folder: { missing: false }, unrestoredFiles: [], earlierFolder: null })
    restart()
    await lookAgain(groupId)
    expect(readFiles(folder)).toEqual(finished)
  })

  it('does not say a version is still in the project after undoing it in a folder made in the same place', async () => {
    const { groupId, folder } = await adoptOnce(false)
    fs.rmSync(folder, { recursive: true })
    await vi.waitFor(async () => expect((await view(groupId)).folder.missing).toBe(true))
    await saveElsewhere(groupId)
    data(await service.undoAdoption({ groupId }))
    expect(readFiles(folder)).toEqual({})
    expect((await lookAgain(groupId)).adoption).toBeNull()
  })

  it('leaves a copy that the customer put back in the old place alone, and still lists what would be lost', async () => {
    const { groupId, saved } = await savedElsewhere()
    fs.cpSync(saved, project, { recursive: true })
    expect(await lookAgain(groupId)).toMatchObject({ adoption: { version: 1 }, folder: { missing: false } })
    expect(readFiles(project)).toEqual(finished)
    expect((await service.deleteGroup({ groupId })).ok).toBe(false)
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['extra.css', 'index.html'])
    data(await service.deleteGroup({ groupId }))
    expect(readFiles(project)).toEqual(finished)
  })

  it('keeps the debt while an empty folder sits in the old place, and settles it once the real one is back', async () => {
    const { groupId, away, saved } = await savedElsewhere()
    fs.mkdirSync(project)
    await lookAgain(groupId)
    expect(readFiles(project)).toEqual({})
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['extra.css', 'index.html'])
    fs.rmdirSync(project)
    fs.renameSync(away, project)
    await lookAgain(groupId)
    expect(readFiles(project)).toEqual(original)
    expect(readFiles(saved)).toEqual(finished)
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual([])
  })

  it.each(['an empty folder', 'a folder with other files'])('restores nothing on retry and offers a new folder when %s took the place', async (kind) => {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId)
    fs.renameSync(project, `${project}-away`)
    fs.mkdirSync(project)
    const mine = kind === 'an empty folder' ? {} : { 'index.html': 'mine' }
    for (const [name, content] of Object.entries(mine)) fs.writeFileSync(path.join(project, name), content)
    restart()
    await vi.waitFor(async () => expect(await view(groupId)).toMatchObject({ folder: { missing: true }, unrestoredFiles: ['extra.css', 'index.html'] }))
    expect((await service.undoAdoption({ groupId })).ok).toBe(false)
    expect(readFiles(project)).toEqual(mine)
    await saveElsewhere(groupId)
    expect(readFiles(path.join(projects, 'shop'))).toEqual(finished)
    expect(readFiles(project)).toEqual(mine)
  })

  it('refuses to undo a finished write in another folder', async () => {
    const { groupId } = await adoptOnce(true)
    fs.cpSync(project, `${project}-copy`, { recursive: true })
    fs.renameSync(project, `${project}-away`)
    fs.renameSync(`${project}-copy`, project)
    expect(await service.undoAdoption({ groupId })).toMatchObject({ ok: false, error: { code: 'FOLDER_UNAVAILABLE' } })
    expect(readFiles(project)).toEqual(finished)
  })
})

describe('a folder that cannot be told apart', () => {
  it('waits for the customer before touching a folder that was left behind', async () => {
    const { groupId, away, saved } = await savedElsewhere(true)
    fs.renameSync(away, project)
    expect((await lookAgain(groupId)).earlierFolder).toEqual({ name: 'shop', unrestoredFiles: ['extra.css', 'index.html'] })
    expect(readFiles(project)).toEqual(finished)
    expect(data(await service.undoAdoption({ groupId, earlierFolder: true }))).toMatchObject({ restored: 2, kept: [], blocked: [], group: { earlierFolder: null, adoption: { version: 1 } } })
    expect(readFiles(project)).toEqual(original)
    expect(readFiles(saved)).toEqual(finished)
  })

  it('waits for the customer before finishing a write that broke off', async () => {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, true)
    restart()
    await vi.waitFor(async () => expect((await view(groupId)).unrestoredFiles).toEqual(['extra.css', 'index.html']))
    expect((await lookAgain(groupId)).folder.missing).toBe(false)
    expect(readFiles(project)).toEqual(finished)
    expect(data(await service.undoAdoption({ groupId }))).toMatchObject({ restored: 2, group: { unrestoredFiles: [] } })
    expect(readFiles(project)).toEqual(original)
  })

  it('compares the number and the creation time', () => {
    const recorded = { number: '1', createdAt: '5' }
    expect(compareFolders(recorded, recorded)).toBe('same')
    // 删了重建，编号常常给回同一个。
    expect(compareFolders(recorded, { number: '1', createdAt: '6' })).toBe('other')
    expect(compareFolders(recorded, { number: '2', createdAt: '5' })).toBe('unsure')
    expect(compareFolders(undefined, recorded)).toBe('unsure')
    expect(compareFolders({ number: '1', createdAt: '0' }, { number: '1', createdAt: '0' })).toBe('unsure')
  })
})

describe('trouble while putting an old folder right', () => {
  it('names only the file that is in use, on the page and when deleting', async () => {
    const { groupId, away } = await savedElsewhere()
    const rename = fs.promises.rename
    const busy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === path.join(project, 'index.html')) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return rename(from, to)
    })
    fs.renameSync(away, project)
    await view(groupId)
    await vi.waitFor(async () => expect((await view(groupId)).earlierFolder).toEqual({ name: 'shop', unrestoredFiles: ['index.html'] }), { timeout: 8000 })
    const refused = await service.deleteGroup({ groupId })
    expect(refused.ok ? '' : refused.error.customerMessage).toContain('“index.html”未能恢复')
    busy.mockRestore()
    expect(data(await service.undoAdoption({ groupId, earlierFolder: true })).group.earlierFolder).toBeNull()
    expect(readFiles(project)).toEqual(original)
  }, 20_000)

  it('does not make another empty folder on every attempt when the record cannot be read', async () => {
    const { groupId } = await adoptOnce(true)
    fs.writeFileSync(journalOf(groupId), 'broken')
    fs.renameSync(project, `${project}-away`)
    await vi.waitFor(async () => expect((await view(groupId)).folder.missing).toBe(true))
    for (let attempt = 0; attempt < 2; attempt += 1) await expect(saveElsewhere(groupId)).rejects.toThrow()
    expect(fs.readdirSync(projects)).toEqual([])
  })
})
