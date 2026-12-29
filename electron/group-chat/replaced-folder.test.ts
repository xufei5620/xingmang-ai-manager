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

let lease: GroupChatLease
const owner: GroupChatLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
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
  lease = owner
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

/** 照页面上写着的那一条点「重试」「改回写入前」；没有提示时就是撤销。 */
async function undoAsShown(groupId: string, earlier = false): ReturnType<GroupChatService['undoAdoption']> {
  const { unrestoredNoticeId, unrestoredReason, earlierFolder } = await view(groupId)
  const [noticeId, reason] = earlier ? [earlierFolder?.noticeId, earlierFolder?.reason] : [unrestoredNoticeId, unrestoredReason]
  if (!earlier && !noticeId) {
    const preview = await service.previewUndo({ groupId })
    if (!preview.ok) return preview
    return service.undoAdoption({ groupId, previewId: preview.data.previewId })
  }
  return service.undoAdoption({ groupId, ...(earlier ? { earlierFolder: true } : {}), ...(noticeId && reason ? { notice: { noticeId, reason } } : {}) })
}

async function view(groupId: string): Promise<GroupChatView> {
  const group = data(await service.getSnapshot()).groups.find((candidate) => candidate.groupId === groupId)
  if (!group) throw new Error('group missing')
  return group
}

/**
 * 读列表、重开以后的退回都在后台做，一样一样排队。这里等队里的都做完，不猜要多久：机器一慢，猜的时间就不够，
 * 「一个文件都没动」那几条还会因为没等到而照样绿。
 */
async function settleBackground(groupId: string): Promise<void> {
  // 看预览要先等文件夹看完一遍。看预览本身成不成都行。
  const waitForLook = () => service.previewAdoption({ groupId, providerId: 'codex', version: 1 })
  await waitForLook()
  if ((await view(groupId)).earlierFolder === null) {
    // 没有离开过的文件夹时，上面那一次不排队。「恢复原来那个」一定排队，轮到了发现没有要恢复的，什么都不做。
    expect(await service.undoAdoption({ groupId, earlierFolder: true })).toMatchObject({ ok: false, error: { code: 'ADOPTION_NOT_FOUND' } })
  }
  // 上面读列表又起了一次，等它也看完，后面用例才好搬文件夹。
  await waitForLook()
}

async function lookAgain(groupId: string): Promise<GroupChatView> {
  await settleBackground(groupId)
  const seen = await view(groupId)
  await settleBackground(groupId)
  return seen
}

function readFiles(folder: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(folder).sort().map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')]))
}

const finished = { 'extra.css': 'new', 'index.html': 'new' }
const original = { 'index.html': 'old' }
/** 两个文件只写了一个。 */
const halfway = { 'index.html': 'new' }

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
async function losePower(groupId: string, folder: string, { forgetFolder = false, finished: complete = false } = {}): Promise<void> {
  await service.prepareToQuit()
  if (!complete) fs.rmSync(path.join(folder, 'extra.css'))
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
async function savedElsewhere({ forgetFolder = false } = {}): Promise<{ groupId: string; away: string; saved: string }> {
  const { groupId } = await adoptOnce(true)
  await losePower(groupId, project, { forgetFolder })
  const away = `${project}-away`
  fs.renameSync(project, away)
  restart()
  expect(await lookAgain(groupId)).toMatchObject({ folder: { missing: true }, unrestoredFiles: ['extra.css', 'index.html'] })
  await saveElsewhere(groupId)
  const saved = path.join(projects, 'shop')
  expect(readFiles(saved)).toEqual(finished)
  return { groupId, away, saved }
}

describe('a folder that is no longer the one that was written to', () => {
  it('never takes a new folder in the same place for the old one, and keeps what was just saved there', async () => {
    const { groupId, folder } = await adoptOnce(false)
    await losePower(groupId, folder)
    fs.rmSync(folder, { recursive: true })
    restart()
    expect((await lookAgain(groupId)).folder.missing).toBe(true)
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
    expect((await lookAgain(groupId)).folder.missing).toBe(true)
    await saveElsewhere(groupId)
    data(await undoAsShown(groupId))
    expect(readFiles(folder)).toEqual({})
    expect((await lookAgain(groupId)).adoption).toBeNull()
  })

  it('leaves a copy that the customer put back in the old place alone, and still lists what would be lost', async () => {
    const { groupId, saved } = await savedElsewhere()
    fs.cpSync(saved, project, { recursive: true })
    expect(await lookAgain(groupId)).toMatchObject({ adoption: { version: 1 }, folder: { missing: false } })
    expect(readFiles(project)).toEqual(finished)
    expect((await service.deleteGroup({ groupId })).ok).toBe(false)
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['index.html'])
    data(await service.deleteGroup({ groupId }))
    expect(readFiles(project)).toEqual(finished)
  })

  it('keeps the debt while an empty folder sits in the old place, and settles it once the real one is back', async () => {
    const { groupId, away, saved } = await savedElsewhere()
    fs.mkdirSync(project)
    await lookAgain(groupId)
    expect(readFiles(project)).toEqual({})
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['index.html'])
    fs.rmdirSync(project)
    fs.renameSync(away, project)
    expect((await lookAgain(groupId)).earlierFolder).toEqual({ noticeId: expect.any(String), name: 'shop', unrestoredFiles: ['index.html'], reason: 'changed' })
    expect(readFiles(project)).toEqual(halfway)
    data(await undoAsShown(groupId, true))
    expect(readFiles(project)).toEqual(original)
    expect(readFiles(saved)).toEqual(finished)
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual([])
  })

  it.each(['an empty folder', 'a folder with other files'])('restores nothing on retry and offers a new folder when %s took the place', async (kind) => {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, project)
    fs.renameSync(project, `${project}-away`)
    fs.mkdirSync(project)
    const mine = kind === 'an empty folder' ? {} : { 'index.html': 'mine' }
    for (const [name, content] of Object.entries(mine)) fs.writeFileSync(path.join(project, name), content)
    restart()
    expect(await lookAgain(groupId)).toMatchObject({ folder: { missing: true }, unrestoredFiles: ['extra.css', 'index.html'] })
    expect((await undoAsShown(groupId)).ok).toBe(false)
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
    expect(await undoAsShown(groupId)).toMatchObject({ ok: false, error: { code: 'FOLDER_UNAVAILABLE' } })
    expect(readFiles(project)).toEqual(finished)
  })
})

describe('a folder that cannot be told apart', () => {
  it('waits for the customer before touching a folder that was left behind', async () => {
    const { groupId, away, saved } = await savedElsewhere({ forgetFolder: true })
    fs.renameSync(away, project)
    expect((await lookAgain(groupId)).earlierFolder).toEqual({ noticeId: expect.any(String), name: 'shop', unrestoredFiles: ['index.html'], reason: 'unsure' })
    expect(readFiles(project)).toEqual(halfway)
    expect(data(await undoAsShown(groupId, true))).toMatchObject({ restored: 1, kept: [], blocked: [], group: { earlierFolder: null, adoption: { version: 1 } } })
    expect(readFiles(project)).toEqual(original)
    expect(readFiles(saved)).toEqual(finished)
  })

  it('waits for the customer before finishing a write that broke off', async () => {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, project, { forgetFolder: true })
    restart()
    expect(await lookAgain(groupId)).toMatchObject({ unrestoredFiles: ['index.html'], unrestoredReason: 'unsure', folder: { missing: false } })
    expect(readFiles(project)).toEqual(halfway)
    expect(data(await undoAsShown(groupId))).toMatchObject({ restored: 1, group: { unrestoredFiles: [] } })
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

describe('a write that broke off, by what the files look like now', () => {
  /** 真断电以后重开，看完一遍。 */
  async function reopenAfter(change: () => void, complete = false): Promise<string> {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, project, { finished: complete })
    change()
    restart()
    await lookAgain(groupId)
    return groupId
  }

  it('goes back by itself when only part was written and nobody touched it', async () => {
    const groupId = await reopenAfter(() => undefined)
    expect(readFiles(project)).toEqual(original)
    expect(await view(groupId)).toMatchObject({ adoption: null, unrestoredFiles: [], unrestoredReason: null })
  })

  it.each(['the power went after the last file', 'the customer filled in the rest'])('counts it as written when %s, and it can still be undone', async (how) => {
    const groupId = how.startsWith('the power') ? await reopenAfter(() => undefined, true) : await reopenAfter(() => fs.writeFileSync(path.join(project, 'extra.css'), 'new'))
    expect(readFiles(project)).toEqual(finished)
    expect(await view(groupId)).toMatchObject({ adoption: { version: 1 }, unrestoredFiles: [] })
    data(await undoAsShown(groupId))
    expect(readFiles(project)).toEqual(original)
  })

  it('asks first when a file was changed since, and keeps that file when told to go back', async () => {
    const groupId = await reopenAfter(() => fs.writeFileSync(path.join(project, 'extra.css'), 'mine'))
    expect(await view(groupId)).toMatchObject({ unrestoredFiles: ['extra.css', 'index.html'], unrestoredReason: 'changed', folder: { missing: false } })
    expect(readFiles(project)).toEqual({ 'extra.css': 'mine', 'index.html': 'new' })
    expect(data(await undoAsShown(groupId))).toMatchObject({ restored: 1, kept: ['extra.css'], blocked: [] })
    expect(readFiles(project)).toEqual({ 'extra.css': 'mine', 'index.html': 'old' })
  })

  it.each(['open', 'closed'])('leaves the old folder as the customer completed it from the saved copy, with the app %s', async (app) => {
    const { groupId, away, saved } = await savedElsewhere()
    if (app === 'closed') await service.prepareToQuit()
    fs.renameSync(away, project)
    fs.cpSync(saved, project, { recursive: true })
    if (app === 'closed') restart()
    expect(await lookAgain(groupId)).toMatchObject({ adoption: { version: 1 }, earlierFolder: null })
    expect(readFiles(project)).toEqual(finished)
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual([])
    // 新的撤销完，才轮到原来那个；每一步都是客户点的。
    data(await undoAsShown(groupId))
    expect(readFiles(saved)).toEqual({})
    expect(readFiles(project)).toEqual(finished)
    expect(await lookAgain(groupId)).toMatchObject({ adoption: { version: 1 }, folder: { name: 'shop' } })
    data(await undoAsShown(groupId))
    expect(readFiles(project)).toEqual(original)
  })

  it('asks before going back in a folder that was left behind half written', async () => {
    const { groupId, away } = await savedElsewhere()
    fs.renameSync(away, project)
    expect((await lookAgain(groupId)).earlierFolder?.reason).toBe('changed')
    expect(readFiles(project)).toEqual(halfway)
    // 不想改回去的，也删得掉这个群聊，文件不动。
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(['index.html'])
    data(await service.deleteGroup({ groupId }))
    expect(readFiles(project)).toEqual(halfway)
  })
})

describe('keeping things as they are', () => {
  /** 横条上写着的那一条。 */
  function noticeOf(group: GroupChatView): string {
    return group.unrestoredNoticeId ?? group.earlierFolder?.noticeId ?? ''
  }

  function listStats(folder: string): unknown {
    return fs.readdirSync(folder).sort().map((name) => {
      const { ino, size, mtimeMs, ctimeMs, mode } = fs.lstatSync(path.join(folder, name))
      return { name, ino, size, mtimeMs, ctimeMs, mode }
    })
  }

  it.each(['the folder in use, changed by the customer', 'the folder in use, not certain', 'the folder left behind'])('settles the debt for %s without touching a byte, and never asks again', async (kind) => {
    let groupId: string
    if (kind === 'the folder left behind') {
      const left = await savedElsewhere()
      groupId = left.groupId
      fs.renameSync(left.away, project)
    } else {
      groupId = (await adoptOnce(true)).groupId
      const unsure = kind.endsWith('not certain')
      await losePower(groupId, project, { forgetFolder: unsure })
      if (!unsure) fs.writeFileSync(path.join(project, 'extra.css'), 'mine')
      restart()
    }
    const asked = await lookAgain(groupId)
    const backup = path.join(path.dirname(journalOf(groupId)), 'backup')
    const [files, stats] = [readFiles(project), listStats(project)]
    data(await service.undoAdoption({ groupId, keepNoticeId: noticeOf(asked) }))
    for (const again of [false, true]) {
      if (again) {
        await service.prepareToQuit()
        restart()
      }
      expect(await lookAgain(groupId)).toMatchObject({ unrestoredFiles: [], unrestoredNoticeId: null, earlierFolder: null })
      expect(readFiles(project)).toEqual(files)
      expect(listStats(project)).toEqual(stats)
    }
    if (kind !== 'the folder left behind') expect(fs.existsSync(backup)).toBe(false)
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual([])
    // 同一条再点一次，已经没有这回事了。
    expect((await service.undoAdoption({ groupId, keepNoticeId: noticeOf(asked) })).ok).toBe(false)
  })

  it('is refused while the folder is away, for another notice, and once the folder was swapped', async () => {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, project)
    fs.writeFileSync(path.join(project, 'extra.css'), 'mine')
    restart()
    const keepNoticeId = noticeOf(await lookAgain(groupId))
    expect((await service.undoAdoption({ groupId, keepNoticeId: '0123456789ab' })).ok).toBe(false)
    fs.renameSync(project, `${project}-away`)
    expect((await service.undoAdoption({ groupId, keepNoticeId })).ok).toBe(false)
    fs.mkdirSync(project)
    expect((await service.undoAdoption({ groupId, keepNoticeId })).ok).toBe(false)
    fs.rmdirSync(project)
    fs.renameSync(`${project}-away`, project)
    expect(data(await undoAsShown(groupId))).toMatchObject({ restored: 1, kept: ['extra.css'] })
  })

  it('cannot be reached by the next account', async () => {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, project)
    fs.writeFileSync(path.join(project, 'extra.css'), 'mine')
    restart()
    const keepNoticeId = noticeOf(await lookAgain(groupId))
    const before = fs.readFileSync(journalOf(groupId), 'utf8')
    lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    await service.handleAccountChange()
    expect(await service.undoAdoption({ groupId, keepNoticeId })).toMatchObject({ ok: false, error: { code: 'GROUP_NOT_FOUND' } })
    // 点下去那一刻换的，也不算。
    lease = owner
    const clicked = service.undoAdoption({ groupId, keepNoticeId })
    lease = { siteId: 'xm', userId: 8, sessionRevision: 3 }
    expect((await clicked).ok).toBe(false)
    expect(fs.readFileSync(journalOf(groupId), 'utf8')).toBe(before)
    expect(readFiles(project)).toEqual({ 'extra.css': 'mine', 'index.html': 'new' })
  })
})

describe('files that were left out of it', () => {
  async function halfWritten(): Promise<{ groupId: string; leftover: string }> {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, project)
    const { operations } = JSON.parse(fs.readFileSync(journalOf(groupId), 'utf8'))
    const { temporary } = operations.find((operation: { path: string }) => operation.path === 'extra.css')
    fs.writeFileSync(path.join(project, temporary), 'ne')
    return { groupId, leftover: temporary }
  }

  it.each(['the customer filled in the rest', 'the customer kept things as they are'])('clears the half-written copy it noted down, and no other, once %s', async (how) => {
    const { groupId, leftover } = await halfWritten()
    const lookalike = '.0f8fad5b-d9cb-469f-a165-70867728950e.xingmang.tmp'
    fs.writeFileSync(path.join(project, lookalike), 'not ours')
    fs.writeFileSync(path.join(project, 'extra.css'), how.includes('rest') ? 'new' : 'mine')
    restart()
    if (how.includes('kept')) {
      let keepNoticeId = ''
      await vi.waitFor(async () => {
        const group = await view(groupId)
        expect(group.unrestoredReason).toBe('changed')
        keepNoticeId = group.unrestoredNoticeId ?? ''
      }, { timeout: 3000 })
      expect(fs.existsSync(path.join(project, leftover))).toBe(true)
      data(await service.undoAdoption({ groupId, keepNoticeId }))
    }
    await view(groupId)
    await vi.waitFor(() => expect(fs.existsSync(path.join(project, leftover))).toBe(false), { timeout: 3000 })
    expect(readFiles(project)).toEqual({ [lookalike]: 'not ours', 'extra.css': how.includes('rest') ? 'new' : 'mine', 'index.html': 'new' })
  })

  it('lets the next version be adopted after keeping things as they are', async () => {
    const { groupId } = await halfWritten()
    fs.writeFileSync(path.join(project, 'extra.css'), 'mine')
    restart()
    await vi.waitFor(async () => expect((await view(groupId)).unrestoredReason).toBe('changed'), { timeout: 3000 })
    data(await service.undoAdoption({ groupId, keepNoticeId: (await view(groupId)).unrestoredNoticeId }))
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
    // 客户改过的照样要问，不会因为销了账就直接盖掉。
    expect(preview.conflicts.map(({ relativePath }) => relativePath)).toEqual(['extra.css'])
    expect(data(await service.adopt({ previewId: preview.previewId, conflictChoices: { 'extra.css': 'new' } }))).toMatchObject({ adoption: { version: 1 } })
    expect(readFiles(project)).toEqual(finished)
  })

  it('opens the kept file in the folder it was kept in, not one of the same name in the new folder', async () => {
    const { groupId, away, saved } = await savedElsewhere()
    fs.writeFileSync(path.join(away, 'extra.css'), 'mine')
    fs.renameSync(away, project)
    await vi.waitFor(async () => expect((await view(groupId)).earlierFolder?.reason).toBe('changed'), { timeout: 3000 })
    expect(data(await undoAsShown(groupId, true))).toMatchObject({ restored: 1, kept: ['extra.css'] })
    const ask = { groupId, relativePath: 'extra.css', kept: true }
    expect(data(await service.locate(ask))).toEqual({ path: path.join(project, 'extra.css'), kind: 'file' })
    expect(data(await service.locate({ groupId, relativePath: 'extra.css' }))).toEqual({ path: path.join(saved, 'extra.css'), kind: 'file' })
    // 只认结果窗口里列着的。
    expect((await service.locate({ ...ask, relativePath: 'index.html' })).ok).toBe(false)
    fs.renameSync(project, away)
    fs.mkdirSync(project)
    expect((await service.locate(ask)).ok).toBe(false)
  })
})

describe('files that cannot be read', () => {
  /** 被别的软件独占打开的样子：一读就报 EBUSY。 */
  function lockFile(name: string): { release(): void } {
    const open = fs.promises.open.bind(fs.promises)
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, ...rest) => {
      if (String(file) === path.join(project, name)) throw Object.assign(new Error('locked'), { code: 'EBUSY' })
      return open(file, ...rest)
    })
    return { release: () => spy.mockRestore() }
  }

  it.each(['the folder in use', 'the folder left behind'])('says the file may be in use, refuses to delete, and trying again is no consent to go back, in %s', async (where) => {
    let groupId: string
    const isHome = where === 'the folder in use'
    if (isHome) {
      groupId = (await adoptOnce(true)).groupId
      await losePower(groupId, project)
      fs.writeFileSync(path.join(project, 'extra.css'), 'mine')
    } else {
      const left = await savedElsewhere()
      groupId = left.groupId
      fs.writeFileSync(path.join(left.away, 'extra.css'), 'mine')
      fs.renameSync(left.away, project)
    }
    const held = async (): Promise<unknown> => {
      const group = await view(groupId)
      return isHome ? group.unrestoredReason : group.earlierFolder?.reason
    }
    const lock = lockFile('extra.css')
    try {
      if (isHome) restart()
      await vi.waitFor(async () => expect(await held()).toBe('busy'), { timeout: 3000 })
      data(await service.previewDeletion({ groupId }))
      expect((await service.deleteGroup({ groupId })).ok).toBe(false)
      // 只说读不了的那一个。
      const { unrestoredFiles, earlierFolder } = await view(groupId)
      expect(isHome ? unrestoredFiles : earlierFolder?.unrestoredFiles).toEqual(['extra.css'])
      const retried = await undoAsShown(groupId, !isHome)
      expect(retried.ok ? retried.data.blocked : retried.error.code).toEqual(isHome ? 'STORAGE_FAILED' : ['extra.css'])
    } finally {
      lock.release()
    }
    // 松开以后先重看一遍，看出客户改过，换成请客户定。文件还一个都没动。
    expect(data(await undoAsShown(groupId, !isHome))).toMatchObject({ restored: 0, kept: [], blocked: [] })
    expect(await held()).toBe('changed')
    expect(readFiles(project)).toEqual({ 'extra.css': 'mine', 'index.html': 'new' })
    expect(data(await undoAsShown(groupId, !isHome))).toMatchObject({ restored: 1, kept: ['extra.css'] })
    expect(readFiles(project)).toEqual({ 'extra.css': 'mine', 'index.html': 'old' })
  })

  it.each([['the folder in use', 0], ['the folder in use', 120], ['the folder in use', 250], ['the folder left behind', 0], ['the folder left behind', 120], ['the folder left behind', 250]] as const)('touches nothing when trying again is clicked twice in %s, %i ms apart', async (where, gap) => {
    const isHome = where === 'the folder in use'
    let groupId: string
    if (isHome) {
      groupId = (await adoptOnce(true)).groupId
      await losePower(groupId, project)
    } else {
      const left = await savedElsewhere()
      groupId = left.groupId
      fs.renameSync(left.away, project)
    }
    fs.writeFileSync(path.join(project, 'extra.css'), 'mine')
    const lock = lockFile('extra.css')
    if (isHome) restart()
    let asked: Parameters<GroupChatService['undoAdoption']>[0] = null
    await vi.waitFor(async () => {
      const { unrestoredNoticeId, unrestoredReason, earlierFolder } = await view(groupId)
      expect(isHome ? unrestoredReason : earlierFolder?.reason).toBe('busy')
      asked = { groupId, ...(isHome ? {} : { earlierFolder: true }), notice: { noticeId: isHome ? unrestoredNoticeId : earlierFolder?.noticeId, reason: 'busy' } }
    }, { timeout: 3000 })
    lock.release()
    const first = service.undoAdoption(asked)
    await new Promise((resolve) => setTimeout(resolve, gap))
    for (const result of [await first, await service.undoAdoption(asked)]) expect(data(result)).toMatchObject({ restored: 0, kept: [], blocked: [] })
    // 没带、编号不对的也不动。
    for (const notice of [undefined, { noticeId: '0123456789ab', reason: 'changed' }]) {
      expect(data(await service.undoAdoption({ groupId, ...(isHome ? {} : { earlierFolder: true }), notice }))).toMatchObject({ restored: 0 })
    }
    expect(readFiles(project)).toEqual({ 'extra.css': 'mine', 'index.html': 'new' })
    expect(data(await undoAsShown(groupId, !isHome))).toMatchObject({ restored: 1, kept: ['extra.css'] })
  })

  it('looks again instead of going back when the folder was away and has been changed since', async () => {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, project)
    fs.renameSync(project, `${project}-away`)
    restart()
    await vi.waitFor(async () => expect((await view(groupId)).unrestoredReason).toBe('missing'), { timeout: 3000 })
    fs.writeFileSync(path.join(`${project}-away`, 'extra.css'), 'mine')
    fs.renameSync(`${project}-away`, project)
    await vi.waitFor(async () => expect((await view(groupId)).folder.missing).toBe(false), { timeout: 3000 })
    expect(data(await undoAsShown(groupId))).toMatchObject({ restored: 0, group: { unrestoredReason: 'changed' } })
    expect(readFiles(project)).toEqual({ 'extra.css': 'mine', 'index.html': 'new' })
  })

  it('does not say the folder is missing when only the record is damaged, and says what can be done', async () => {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, project)
    fs.writeFileSync(journalOf(groupId), '{')
    restart()
    expect((await lookAgain(groupId)).folder.missing).toBe(false)
    const preview = data(await service.previewAdoption({ groupId, providerId: 'codex', version: 1 }))
    expect(await service.adopt({ previewId: preview.previewId })).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('写入记录已损坏') } })
  })
})

describe('trouble while putting an old folder right', () => {
  it('names only the file that is in use, and refuses to delete its backup', async () => {
    const { groupId } = await adoptOnce(true)
    await losePower(groupId, project)
    const rename = fs.promises.rename
    const busy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === path.join(project, 'index.html')) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
      return rename(from, to)
    })
    restart()
    expect(await lookAgain(groupId)).toMatchObject({ unrestoredFiles: ['index.html'], unrestoredReason: 'busy' })
    data(await service.previewDeletion({ groupId }))
    const refused = await service.deleteGroup({ groupId })
    expect(refused.ok ? '' : refused.error.customerMessage).toContain('“index.html”未能恢复')
    busy.mockRestore()
    expect(data(await undoAsShown(groupId)).group).toMatchObject({ unrestoredFiles: [], unrestoredReason: null })
    expect(readFiles(project)).toEqual(original)
  }, 20_000)

  it.each(['a finished write', 'a write that broke off'])('can delete a group whose record of %s is damaged, after saying what is lost', async (kind) => {
    const { groupId } = await adoptOnce(true)
    const broken = kind === 'a write that broke off'
    if (broken) await losePower(groupId, project)
    fs.writeFileSync(journalOf(groupId), '{"adoptionId":')
    if (broken) {
      restart()
      await lookAgain(groupId)
      expect((await service.deleteGroup({ groupId })).ok).toBe(false)
    }
    expect(data(await service.previewDeletion({ groupId })).unrestoredFiles).toEqual(broken ? ['extra.css', 'index.html'] : [])
    data(await service.deleteGroup({ groupId }))
    expect(readFiles(project)).toEqual(broken ? halfway : finished)
  })

  it('does not make another empty folder on every attempt when the record cannot be read', async () => {
    const { groupId } = await adoptOnce(true)
    fs.writeFileSync(journalOf(groupId), 'broken')
    fs.renameSync(project, `${project}-away`)
    expect((await lookAgain(groupId)).folder.missing).toBe(true)
    for (let attempt = 0; attempt < 2; attempt += 1) await expect(saveElsewhere(groupId)).rejects.toThrow()
    expect(fs.readdirSync(projects)).toEqual([])
  })
})
