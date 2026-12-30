import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setRelocatedFolderPolicy } from '../relocated-folders'
import type { ChatProjectFolderRef } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createNativeChatFolders } from './service-folders'
import { createNativeChatIndexStore } from './service-index'
import type { IndexedConversation } from './service-model'

const xm: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const roots: string[] = []
const invalid = { ok: false, error: { code: 'INVALID_INPUT' } }
const switched = { ok: false, error: { code: 'ACCOUNT_SWITCHED' } }

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'folder-test-')))
  roots.push(root)
  const project = path.join(root, '样本项目-42')
  fs.mkdirSync(project)
  const store = createNativeChatIndexStore(path.join(root, 'data'))
  const state: { lease: UiAccountLease | null } = { lease: { ...xm } }
  const chooseFolder = vi.fn<() => Promise<string | null>>(async () => project)
  const defaultProjectPath = vi.fn((lease: UiAccountLease) =>
    path.join(root, 'workspaces', lease.siteId, 'user-' + lease.userId))
  const deps = {
    store, getLease: () => state.lease, chooseFolder, defaultProjectPath,
    isCurrent: (lease: UiAccountLease) => state.lease?.siteId === lease.siteId
      && state.lease.userId === lease.userId && state.lease.sessionRevision === lease.sessionRevision,
  }
  const service = createNativeChatFolders(deps)
  async function select(conversationId?: string): Promise<ChatProjectFolderRef> {
    const result = await service.selectProjectFolder(conversationId ? { conversationId } : undefined)
    if (!result.ok || !result.data.folder) throw new Error('expected a selected project')
    return result.data.folder
  }
  async function save(id: string, folderId?: string) {
    const result = await service.resolve(xm, folderId, id)
    if (!result.ok) throw new Error(result.error.customerMessage)
    const now = '2026-12-26T10:00:00.000Z'
    const item: IndexedConversation = {
      ...result.data, conversationId: id, providerId: 'codex', title: '新对话', billingSourceKind: 'xingmang-account',
      projectLabel: null, modelId: null, nativeSessionId: null, reasoningEffort: null, permissionMode: 'ask',
      interactionMode: null, fastMode: null, updatedAt: now, createdAt: now, activeTurnId: null,
      lastStopReason: null, titleSource: 'default', pinned: false, preview: null, lastStopHasProgress: false, lastStopRequestSent: false, receipts: [], retiredRequests: '', skillTurns: [],
    }
    await store.update(xm, draft => { draft.conversations.push(item) })
    return item
  }
  return { root, project, store, deps, state, service, select, save, chooseFolder, defaultProjectPath }
}

describe('native chat project folders', () => {
  it('keeps the default reference stable without creating a directory until resolution', async () => {
    const { service, deps, chooseFolder, defaultProjectPath, save, state } = fixture()
    const ref = service.defaultProjectFolder(xm)
    expect(ref).toEqual({ folderId: expect.any(String), displayName: '默认文件夹', isDefaultWorkspace: true })
    expect(service.defaultProjectFolder({ ...xm })).toEqual(ref)
    expect(defaultProjectPath).not.toHaveBeenCalled()
    const item = await save('conversation', ref.folderId)
    expect(item.projectPath).toBe(defaultProjectPath(xm))
    const other = await save('another')
    expect(other.projectPath).toBe(item.projectPath)
    expect(other.projectFolder).toEqual(ref)
    expect(fs.lstatSync(item.projectPath).isDirectory()).toBe(true)
    expect(await service.verify(xm, item)).toBe(true)
    expect(await createNativeChatFolders(deps).verify(xm, item)).toBe(true)
    expect(chooseFolder).not.toHaveBeenCalled()
    for (const lease of [{ ...xm, siteId: 'api' } as const, { ...xm, userId: 8 }, { ...xm, sessionRevision: 2 }]) {
      state.lease = lease
      expect(service.defaultProjectFolder(lease).folderId).not.toBe(ref.folderId)
      expect((await service.resolve(lease, ref.folderId)).ok).toBe(false)
      expect(await service.resolve(lease, null)).toMatchObject({ ok: true, data: { projectPath: defaultProjectPath(lease) } })
      expect(await service.verify(lease, item)).toBe(lease.sessionRevision === 2)
    }
  })

  it('returns only an opaque reference and binds each resolved choice to its own conversation', async () => {
    const { service, project, select, save, store } = fixture()
    const ref = await select()
    expect(ref).toEqual({ folderId: expect.any(String), displayName: path.basename(project), isDefaultWorkspace: false })
    expect((await select()).folderId).not.toBe(ref.folderId)
    expect(JSON.stringify(ref)).not.toContain(path.dirname(project))
    const item = await save('first', ref.folderId)
    expect(item.projectPath).toBe(project)
    expect(await service.resolve(xm, ref.folderId, 'second')).toMatchObject(invalid)
    expect(await service.verify(xm, item)).toBe(true)
    expect(await service.verify(xm, { ...item, projectPath: path.dirname(project) })).toBe(false)
    const copy = { ...item, conversationId: 'copy' }
    await store.update(xm, draft => { draft.conversations.push(copy) })
    expect(await service.verify(xm, copy)).toBe(false)
    await store.update(xm, draft => { draft.conversations = [] })
    expect(await service.verify(xm, item)).toBe(false)
  })

  it('requires explicit re-selection of the stored project after a restart or account reset', async () => {
    const { service, deps, chooseFolder, project, save, select, root } = fixture()
    const item = await save('first', (await select()).folderId)
    const restarted = createNativeChatFolders(deps)
    expect(await restarted.verify(xm, item)).toBe(false)
    chooseFolder.mockResolvedValueOnce(root)
    await restarted.selectProjectFolder({ conversationId: 'first' })
    expect(await restarted.verify(xm, item)).toBe(false)
    const choice = await restarted.selectProjectFolder({ conversationId: 'first' })
    if (!choice.ok || !choice.data.folder) throw new Error('expected a selected folder')
    expect(await restarted.resolve(xm, choice.data.folder.folderId, 'other')).toMatchObject(invalid)
    expect(await restarted.verify(xm, item)).toBe(true)
    expect(await restarted.resolve(xm, item.projectFolder.folderId)).toMatchObject(invalid)
    expect(await restarted.resolve(xm, choice.data.folder.folderId, 'first')).toMatchObject({ data: { projectPath: project } })
    service.clear()
    expect(await service.verify(xm, item)).toBe(false)
  })

  it('reconfirms only the selected legacy conversation and rejects a later workspace replacement', async () => {
    const { deps, save, chooseFolder, store } = fixture()
    const first = await save('one')
    await save('two')
    await store.update(xm, draft => {
      for (const item of draft.conversations) item.folderIdentity = null
    })
    const restarted = createNativeChatFolders(deps)
    chooseFolder.mockResolvedValue(first.projectPath)
    const result = await restarted.selectProjectFolder({ conversationId: 'one' })
    expect(result).toEqual({ ok: true, data: { canceled: false, folder: first.projectFolder } })
    const { conversations } = await store.read(xm)
    expect(conversations.map(item => item.folderIdentity)).toEqual([first.folderIdentity, null])
    fs.renameSync(first.projectPath, first.projectPath + '-moved')
    fs.mkdirSync(first.projectPath)
    const after = createNativeChatFolders(deps)
    await expect(after.confirm(xm, conversations[0], { existingOnly: true })).rejects.toThrow('PROJECT_FOLDER_NOT_FOUND')
    expect(chooseFolder).toHaveBeenCalledTimes(1)
  })

  it.each(['account', 'directory', 'conversation'])('drops confirmation when the %s changes during the dialog', async change => {
    const { deps, save, chooseFolder, store, state } = fixture()
    const first = await save('one')
    await store.update(xm, draft => { draft.conversations[0].folderIdentity = null })
    const restarted = createNativeChatFolders(deps)
    chooseFolder.mockImplementationOnce(async () => {
      if (change === 'account') state.lease = { ...xm, siteId: 'api' }
      if (change === 'directory') {
        fs.renameSync(first.projectPath, first.projectPath + '-moved')
        fs.mkdirSync(first.projectPath)
      }
      if (change === 'conversation') {
        await store.update(xm, draft => { draft.conversations[0].projectFolder = { ...first.projectFolder, folderId: 'different' } })
      }
      return first.projectPath
    })
    expect(await restarted.selectProjectFolder({ conversationId: 'one' })).toMatchObject(change === 'account' ? switched : { ok: false })
    expect(chooseFolder).toHaveBeenCalledTimes(1)
    expect((await store.read(xm)).conversations[0].folderIdentity).toBeNull()
  })

  it('rejects OS paths, mock input and unknown fields before entering the native chooser', async () => {
    const { service, project, chooseFolder, state } = fixture()
    const getter = vi.fn(() => 'first')
    for (const input of [null, [], { projectPath: project }, { folderId: project }, { simulateCancel: true },
      { simulatedDisplayName: 'name' }, { get conversationId() { return getter() } },
      { conversationId: project }, { conversationId: '' }, Object.create({ conversationId: 'first' })]) {
      expect(await service.selectProjectFolder(input)).toMatchObject(invalid)
    }
    await fc.assert(fc.asyncProperty(fc.string(), async value => {
      expect(await service.resolve(xm, value)).toMatchObject(invalid)
    }))
    expect(getter).not.toHaveBeenCalled()
    expect(await service.selectProjectFolder({ conversationId: 'missing' })).toMatchObject({
      error: { code: 'CONVERSATION_NOT_FOUND' },
    })
    state.lease = null
    expect(await service.selectProjectFolder()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
    expect(chooseFolder).not.toHaveBeenCalled()
  })

  it('handles cancellation and never echoes a rejected dialog path or system error', async () => {
    const { chooseFolder, project, service, root } = fixture()
    chooseFolder.mockResolvedValueOnce(null)
    expect(await service.selectProjectFolder()).toEqual({ ok: true, data: { canceled: true, folder: null } })
    const file = path.join(root, 'example.txt')
    fs.writeFileSync(file, 'sample')
    for (const value of [file, path.join(root, 'missing'), path.parse(root).root, 'relative', '', project + '\0',
      root + path.sep + '..' + path.sep + path.basename(root), '\\\\server\\share\\folder']) {
      chooseFolder.mockResolvedValueOnce(value)
      expect(await service.selectProjectFolder()).toMatchObject(invalid)
    }
    chooseFolder.mockRejectedValueOnce(new Error(project))
    const failure = await service.selectProjectFolder()
    expect(failure).toMatchObject(invalid)
    expect(JSON.stringify(failure)).not.toContain(path.basename(project))
  })

  it('drops late dialog results on clear or switch, including an in-place lease mutation', async () => {
    const { service, project, chooseFolder, state } = fixture()
    for (const change of [service.clear, () => Object.assign(state.lease!, { sessionRevision: 2 })]) {
      let finish!: (value: string) => void
      chooseFolder.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      const pending = service.selectProjectFolder()
      expect((await service.selectProjectFolder()).ok).toBe(false)
      change()
      finish(project)
      expect(await pending).toMatchObject(switched)
    }
    expect(chooseFolder).toHaveBeenCalledTimes(2)
  })

  it('rejects a changed owner or expired handle even when the same directory is still available', async () => {
    const { service, state, select } = fixture()
    const initial = await select()
    state.lease = { ...xm, siteId: 'api' }
    expect(await service.resolve(xm, initial.folderId)).toMatchObject(switched)
    expect((await service.resolve(state.lease, initial.folderId)).ok).toBe(false)
    state.lease = { ...xm, sessionRevision: 2 }
    const ref = await select()
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 86_400_000)
    expect(await service.resolve(state.lease, ref.folderId)).toMatchObject(invalid)
  })

  it('keeps only bound directory proofs across a same-owner renewal and drops them on sign-out', async () => {
    const { service, select, save, state } = fixture()
    const item = await save('first', (await select()).folderId)
    const pending = await select()
    const defaultId = service.defaultProjectFolder(xm).folderId
    const next = { ...xm, sessionRevision: 2 }
    state.lease = next
    service.clear(next)
    expect(await service.verify(xm, item)).toBe(false)
    expect(await service.verify(next, item)).toBe(true)
    expect(await service.resolve(next, pending.folderId)).toMatchObject(invalid)
    expect(await service.resolve(next, defaultId)).toMatchObject(invalid)
    expect(await service.resolve(next, item.projectFolder.folderId)).toMatchObject(invalid)
    service.clear(null)
    expect(await service.verify(next, item)).toBe(false)
  })

  it.each([{ ...xm, siteId: 'api' } as const, { ...xm, userId: 8 }])(
    'cannot recover a previous account proof by switching to %o and back', async other => {
      const { service, select, save, state } = fixture()
      const item = await save('first', (await select()).folderId)
      state.lease = other
      service.clear(other)
      state.lease = { ...xm, sessionRevision: 3 }
      service.clear(state.lease)
      expect(await service.verify(state.lease, item)).toBe(false)
    },
  )

  it('rejects an in-flight index read from before renewal even if the project is retained', async () => {
    const { service, state, store, select, save } = fixture()
    const item = await save('first', (await select()).folderId)
    const current = await store.read(xm)
    const next = { ...xm, sessionRevision: 2 }
    vi.spyOn(store, 'read').mockImplementationOnce(async () => {
      state.lease = next
      service.clear(next)
      return current
    })
    expect(await service.verify(xm, item)).toBe(false)
    expect(await service.verify(next, item)).toBe(true)
  })

  it('does not approve a different conversation substituted while the index read is pending', async () => {
    const { service, select, save } = fixture()
    const item = await save('first', (await select()).folderId)
    const pending = service.verify(xm, item)
    item.conversationId = 'replacement'
    expect(await pending).toBe(false)
  })

  it('bounds abandoned selections without evicting a conversation already in use', async () => {
    const { service, save, select } = fixture()
    const item = await save('first', (await select()).folderId)
    const first = await select()
    for (let i = 0; i < 32; i += 1) await select()
    expect(await service.resolve(xm, first.folderId)).toMatchObject(invalid)
    expect(await service.verify(xm, item)).toBe(true)
  })

  it('rejects replacement directories both before binding and before every send', async () => {
    const { service, project, save, select } = fixture()
    const first = await select()
    fs.renameSync(project, project + '-original')
    fs.mkdirSync(project)
    expect(await service.resolve(xm, first.folderId)).toMatchObject(invalid)
    const item = await save('first', (await select()).folderId)
    fs.writeFileSync(path.join(project, 'message.txt'), 'ok')
    expect(await service.verify(xm, item)).toBe(true)
    fs.renameSync(project, project + '-second')
    fs.mkdirSync(project)
    expect(await service.verify(xm, item)).toBe(false)
  })

  it('finds a chosen folder again to open it, as often as needed, and never uses the choice up', async () => {
    const { service, project, select } = fixture()
    const { folderId } = await select()
    for (let i = 0; i < 2; i += 1) expect(service.locate(xm, folderId)).toEqual({ ok: true, data: project })
    expect(await service.resolve(xm, folderId)).toMatchObject({ ok: true })
  })

  it('requires a live choice or binding for a saved path unless the host allows remembered folders', async () => {
    const { service, deps, save, select, project, chooseFolder, defaultProjectPath } = fixture()
    const saved = await save('first', (await select()).folderId)
    const target = { owner: { ...xm }, projectPath: project, folderIdentity: saved.folderIdentity! }
    expect(service.inspectProject(xm, target)).toBe(project)
    const restarted = createNativeChatFolders(deps)
    const remembered = createNativeChatFolders({ ...deps, rememberFolders: true })
    expect(restarted.inspectProject(xm, target)).toBeNull()
    expect(remembered.inspectProject(xm, target)).toBe(project)
    const picked = await restarted.selectProjectFolder()
    if (!picked.ok || !picked.data.folder) throw new Error('expected a selected folder')
    expect(restarted.inspectProject(xm, target)).toBe(project)
    expect(restarted.locate(xm, picked.data.folder.folderId)).toEqual({ ok: true, data: project })
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000)
    expect(restarted.inspectProject(xm, target)).toBeNull()
    expect(service.inspectProject(xm, target)).toBe(project)
    expect(chooseFolder).toHaveBeenCalledTimes(2)
    expect(defaultProjectPath).not.toHaveBeenCalled()
  })

  it('never follows a junction to the original directory or accepts another directory in its place', async () => {
    const { deps, save, select, project, root } = fixture()
    const saved = await save('first', (await select()).folderId)
    const target = { owner: xm, projectPath: project, folderIdentity: saved.folderIdentity! }
    const remembered = createNativeChatFolders({ ...deps, rememberFolders: true })
    fc.assert(fc.property(fc.string(), folderIdentity => {
      fc.pre(folderIdentity !== target.folderIdentity)
      expect(remembered.inspectProject(xm, { ...target, folderIdentity })).toBeNull()
    }))
    const moved = path.join(root, 'moved')
    fs.renameSync(project, moved)
    expect(remembered.inspectProject(xm, target)).toBeNull()
    expect(fs.existsSync(project)).toBe(false)
    fs.symlinkSync(moved, project, 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
    expect(remembered.inspectProject(xm, target)).toBeNull()
    fs.unlinkSync(project)
    fs.mkdirSync(project)
    expect(remembered.inspectProject(xm, target)).toBeNull()
  })

  it('says whether a chosen folder is gone, closed to this user, swapped for another, or chosen too long ago', async () => {
    const { service, project, select, state } = fixture()
    const { folderId } = await select()
    const said = () => {
      const found = service.locate(xm, folderId)
      return found.ok ? null : found.error.customerMessage
    }
    const denied = vi.spyOn(fs, 'opendirSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) })
    expect(said()).toBe('没有权限打开这个文件夹，请换一个文件夹。')
    denied.mockRestore()
    fs.renameSync(project, project + '-moved')
    expect(said()).toBe('这个文件夹已不存在，可能已改名、移走或删除，请重新选择。')
    fs.mkdirSync(project)
    expect(said()).toBe('无法使用这个工作文件夹，请重新选择。')
    fs.rmdirSync(project)
    fs.writeFileSync(project, '')
    expect(said()).toBe('这个文件夹已不存在，可能已改名、移走或删除，请重新选择。')
    fs.rmSync(project)
    fs.renameSync(project + '-moved', project)
    expect(said()).toBeNull()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000)
    expect(said()).toBe('这次选择已过期，请重新选择文件夹。')
    state.lease = { ...xm, userId: 8 }
    expect(service.locate(xm, folderId)).toMatchObject(switched)
  })

  it('follows a moved Desktop to where it really is, and applies every check there', async () => {
    const { root, service, chooseFolder, deps } = fixture()
    const home = path.join(root, 'home')
    const moved = path.join(root, 'D', 'Desktop')
    fs.mkdirSync(path.join(moved, '报价'), { recursive: true })
    fs.mkdirSync(home)
    fs.symlinkSync(moved, path.join(home, 'Desktop'), 'junction')
    const chosen = path.join(home, 'Desktop', '报价')
    chooseFolder.mockResolvedValue(chosen)
    // Without the same-user policy (an elevated run never has it) nothing is followed.
    expect(await service.selectProjectFolder()).toMatchObject(invalid)
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: target => target.startsWith(path.join(root, 'D')) })
    const selected = await service.selectProjectFolder()
    expect(selected).toMatchObject({ ok: true, data: { folder: { displayName: '报价' } } })
    if (!selected.ok) return
    const resolved = await service.resolve(xm, selected.data.folder!.folderId)
    expect(resolved).toMatchObject({ ok: true, data: { projectPath: path.join(moved, '报价') } })
    expect(deps.chooseFolder).toHaveBeenCalledTimes(2)
  })

  it('still rejects a link outside home, to a refused drive, without writing through it', async () => {
    const { root, project, service, chooseFolder, defaultProjectPath } = fixture()
    const home = path.join(root, 'home')
    const outside = path.join(root, 'alias')
    fs.mkdirSync(home)
    fs.symlinkSync(project, outside, 'junction')
    fs.symlinkSync(project, path.join(home, 'share'), 'junction')
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
    chooseFolder.mockResolvedValueOnce(outside)
    expect(await service.selectProjectFolder()).toMatchObject(invalid)
    // The policy decides about network and removable drives.
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => false })
    chooseFolder.mockResolvedValueOnce(path.join(home, 'share'))
    expect(await service.selectProjectFolder()).toMatchObject(invalid)
    defaultProjectPath.mockReturnValueOnce(path.join(outside, 'workspace'))
    expect(await service.resolve(xm)).toMatchObject(invalid)
    expect(fs.readdirSync(project)).toEqual([])
  })
})
