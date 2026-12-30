import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockUiBackend } from '../../xingmang/core'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import { account, cleanUpServices, fixture as chatFixture } from '../native-chat/service.test-support'
import type { IndexedConversation, NativeChatIndex, ServiceProviderId } from '../native-chat/service-model'
import type { UiAccountLease, UiResult } from '../ui-bridge/contract'
import { createChatProjects } from './chat-projects'

const owner: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 3 }
const roots: string[] = []

afterEach(async () => {
  await cleanUpServices()
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

function take<T>(result: UiResult<T, string>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

function conversation(id: number, providerId: ServiceProviderId, folder?: string): IndexedConversation {
  const updatedAt = new Date(Date.UTC(2026, 11, 1, 0, id)).toISOString()
  return {
    conversationId: 'chat-' + id, providerId, billingSourceKind: 'xingmang-account',
    title: 'private-title', titleSource: 'customer', pinned: false, preview: 'private-preview',
    projectLabel: null, projectPath: folder ?? '/private/default-' + id, folderIdentity: null,
    projectFolder: { folderId: 'grant-' + id, isDefaultWorkspace: !folder, displayName: folder?.split(/[\\/]/).pop() ?? '默认工作目录' },
    modelId: null, permissionMode: null, interactionMode: null, reasoningEffort: null, fastMode: null,
    nativeSessionId: null, activeTurnId: null, lastStopReason: null, lastStopHasProgress: false, lastStopRequestSent: false,
    createdAt: updatedAt, updatedAt, receipts: [], retiredRequests: '', skillTurns: [],
  }
}

function index(...conversations: IndexedConversation[]): NativeChatIndex {
  return { conversations, defaults: {}, defaultProviderId: null }
}

async function startProjectChat(chat: ReturnType<typeof chatFixture>['chat']) {
  const folder = take(await chat.selectProjectFolder()).folder!
  return take(await chat.createConversation({ providerId: 'codex', projectFolderId: folder.folderId, permissionMode: 'ask' })).conversationId
}

async function writeVersionOneIndex(root: string, original: NativeChatIndex) {
  const file = path.join(root, 'native-chat', 'v1', 'xm', 'user-314', 'index.json')
  const laterFields = ['titleSource', 'pinned', 'preview', 'folderIdentity', 'lastStopRequestSent', 'retiredRequests', 'skillTurns']
  const conversations = original.conversations.map(record =>
    Object.fromEntries(Object.entries(record).filter(([field]) => !laterFields.includes(field))))
  const payload = { version: 1, siteId: account.siteId, userId: account.userId, index: { ...original, conversations } }
  const checksum = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  const old = JSON.stringify({ ...payload, checksum }) + '\n'
  await fs.writeFile(file, old)
  return { file, old }
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-chat-projects-'))
  roots.push(root)
  const store = createNativeChatIndexStore(root)
  const file = path.join(root, 'native-chat', 'v1', 'xm', 'user-7', 'index.json')
  return { store, file, root, ...createChatProjects(store, () => owner, { dataDirectory: root }) }
}

describe('chat projects in the main window', () => {
  it('distinguishes namesakes before paging with just the parent name and no filesystem access to project paths', async () => {
    const read = async () => index(
      conversation(1, 'codex', '/private/北区/demo'), conversation(2, 'codex', 'D:\\private\\南区\\demo'),
      conversation(3, 'claude', '/private/other/solo'), conversation(4, 'codex', '/private/secret/solo'),
    )
    const { listProjects } = createChatProjects({ read }, () => owner)
    const page = take(await listProjects({ providerId: 'codex', limit: 2 }))
    expect(page.items[0]).not.toHaveProperty('parentName')
    expect(page.items[1]).toMatchObject({ displayName: 'demo', parentName: '南区' })
    const second = take(await listProjects({ providerId: 'codex', limit: 2, cursor: page.nextCursor! }))
    expect(second.items[0]).toMatchObject({ displayName: 'demo', parentName: '北区' })
    expect(JSON.stringify([page, second])).not.toMatch(/private|secret|[\\\/]|D:/)
  })

  it('persists independent tool column settings across restarts without losing parallel edits or crossing sites or users', async () => {
    const { store, root } = await fixture()
    const open = (who = owner) => createChatProjects(store, () => who, { dataDirectory: root })
    const first = open()
    const codex = { providerId: 'codex' }
    const defaults = { order: 'project', collapsed: false }
    expect(take(await first.getToolColumnPreferences(codex))).toEqual(defaults)
    const writes = await Promise.all([
      first.updateToolColumnPreferences({ ...codex, order: 'time' }),
      open().updateToolColumnPreferences({ ...codex, collapsed: true }),
    ])
    expect(writes.map(take)).toEqual([{ order: 'time', collapsed: false }, { order: 'time', collapsed: true }])
    const next = open({ ...owner, sessionRevision: 6 })
    expect(take(await next.getToolColumnPreferences(codex))).toEqual({ order: 'time', collapsed: true })
    expect(take(await next.getToolColumnPreferences({ providerId: 'claude' }))).toEqual(defaults)
    expect(take(await open({ ...owner, userId: 8 }).getToolColumnPreferences(codex))).toEqual(defaults)
    expect(take(await open({ ...owner, siteId: 'api' }).getToolColumnPreferences(codex))).toEqual(defaults)
    for (const input of [codex, { ...codex, order: 'alpha' }, { ...codex, collapsed: 1 }, { ...codex, collapsed: true, userId: 8 }]) {
      expect(await next.updateToolColumnPreferences(input as never)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    const pending = next.updateToolColumnPreferences({ ...codex, order: 'project' })
    next.pause()
    next.settle()
    expect(await pending).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(take(await first.getToolColumnPreferences(codex))).toEqual({ order: 'time', collapsed: true })
  })

  it('keeps long parent names distinct but leaves out the root and unsafe names', async () => {
    const safe = '目录'.repeat(60)
    const read = async () => index(
      conversation(1, 'codex', '/' + safe + '/demo'), conversation(2, 'codex', '/demo'),
      conversation(3, 'codex', '/private/hidden\u202Etxt/demo'),
    )
    const { listProjects } = createChatProjects({ read }, () => owner)
    const items = take(await listProjects()).items
    expect(items.map(item => item.parentName)).toEqual([undefined, undefined, safe])
    expect(JSON.stringify(items)).not.toMatch(/hidden|private/)
  })

  it('preserves newer or malformed tool column records without blocking the project list', async () => {
    const { root, getToolColumnPreferences, updateToolColumnPreferences, listProjects } = await fixture()
    const input = { providerId: 'dsh', order: 'time' as const }
    take(await updateToolColumnPreferences(input))
    const file = path.join(root, 'native-chat', 'v1', 'xm', 'user-7', 'tool-columns.json')
    const original = JSON.parse(await fs.readFile(file, 'utf8'))
    for (const invalid of [{ ...original, version: 2 }, { ...original, toolColumns: { dsh: { collapsed: 0, order: 'time' } } }]) {
      const raw = JSON.stringify(invalid)
      await fs.writeFile(file, raw)
      expect(await updateToolColumnPreferences(input)).toMatchObject({ ok: false })
      expect(await getToolColumnPreferences({ providerId: 'dsh' })).toMatchObject({ ok: false })
      expect(await fs.readFile(file, 'utf8')).toBe(raw)
      expect(take(await listProjects()).items).toEqual([])
    }
  })

  it('only restores a draft folder that is still listed, in place and available to this account', async () => {
    let chosen = ''
    const f = chatFixture({}, { chooseFolder: async () => chosen, rememberFolders: true })
    const projects = createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat: f.chat })
    const { siteId, userId } = account
    const draft = { conversationId: null, text: '  保留这句  ', extras: [{ kind: 'folder', name: '记录' } as const] }
    const save = async () => {
      const homeFolderId = take(await f.chat.selectProjectFolder()).folder!.folderId
      expect(take(await f.chat.saveDraft({ ...draft, owner: { siteId, userId }, homeFolderId })).kept).toBe(true)
    }
    const reopen = async (rememberFolders = true) => take(await f.build({ rememberFolders }).listDrafts(projects.resolveDraftFolder))
    const missing = { homeFolder: null, drafts: [draft] }
    chosen = path.join(f.root, '记录')
    await fs.mkdir(chosen)
    await save()
    expect(await reopen()).toMatchObject(missing)
    await startProjectChat(f.chat)
    await save()
    expect(await reopen(false)).toMatchObject(missing)
    const otherSite = f.build({ currentLease: () => ({ ...account, siteId: 'api' }) })
    expect(take(await otherSite.listDrafts(projects.resolveDraftFolder))).toMatchObject({ drafts: [], homeFolder: null })
    expect(await reopen()).toMatchObject({ homeFolder: { displayName: '记录' }, drafts: [draft] })
    await fs.rename(chosen, chosen + '-moved')
    expect(await reopen()).toMatchObject(missing)
    await fs.mkdir(chosen)
    expect(await reopen()).toMatchObject(missing)
    await fs.rmdir(chosen)
    await fs.rename(chosen + '-moved', chosen)
    const { projectId } = take(await projects.listProjects()).items[0]
    take(await projects.updateProject({ projectId, providerId: 'codex', action: 'remove' }))
    expect(await reopen()).toMatchObject(missing)
    expect(f.beginTurn).not.toHaveBeenCalled()
  })

  it('does not follow a project to a new location or infer a choice from an old draft label', async () => {
    let chosen = ''
    const f = chatFixture({}, { chooseFolder: async () => chosen, rememberFolders: true })
    const projects = createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat: f.chat })
    chosen = path.join(f.root, 'first', '项目')
    await fs.mkdir(chosen, { recursive: true })
    await startProjectChat(f.chat)
    const { projectId } = take(await projects.listProjects()).items[0]
    const owner = { siteId: account.siteId, userId: account.userId }
    const draft = { conversationId: null, text: '请整理', extras: [{ kind: 'folder', name: '项目' } as const] }
    const reopen = async () => take(await f.build().listDrafts(projects.resolveDraftFolder))
    expect(take(await f.chat.saveDraft({ owner, ...draft })).kept).toBe(true)
    expect(await reopen()).toMatchObject({ homeFolder: null, drafts: [draft] })
    const selected = take(await f.chat.selectProjectFolder()).folder!
    take(await f.chat.saveDraft({ owner, ...draft, homeFolderId: selected.folderId }))
    chosen = path.join(f.root, 'second', '项目')
    await fs.mkdir(chosen, { recursive: true })
    const moved = take(await projects.reselectProjectFolder({ projectId })).folder!
    expect(await reopen()).toMatchObject({ homeFolder: null, drafts: [draft] })
    take(await f.chat.saveDraft({ owner, ...draft, homeFolderId: moved.folderId }))
    const next = f.build()
    const saved = take(await next.listDrafts(projects.resolveDraftFolder))
    expect(saved.homeFolder?.folderId).toBeTruthy()
    // A different draft can be locked. Reading the list again must not use
    // up a new slot each time and evict the selection shown on the home page.
    expect(take(await next.listDrafts(projects.resolveDraftFolder)).homeFolder).toEqual(saved.homeFolder)
    expect(take(await next.hosted.inspectFolder(saved.homeFolder!.folderId)).projectPath).toBe(chosen)
    expect(saved).not.toHaveProperty('homeDirectoryId')
    expect(JSON.stringify(saved)).not.toContain('xm-chat-flow')
    await fs.rename(chosen, chosen + '-changed')
    await fs.mkdir(chosen)
    expect(await next.createConversation({ projectFolderId: saved.homeFolder!.folderId, providerId: 'codex', permissionMode: 'ask' })).toMatchObject({ ok: false })
  })

  it('discards a pending draft lookup when the login changes and keeps the words on project read errors', async () => {
    let chosen = ''
    const f = chatFixture({}, { chooseFolder: async () => chosen, rememberFolders: true })
    chosen = path.join(f.root, '任务')
    await fs.mkdir(chosen)
    await startProjectChat(f.chat)
    const owner = { siteId: account.siteId, userId: account.userId }
    const draft = { conversationId: null, text: '原话', extras: [{ kind: 'folder', name: '任务' } as const] }
    const homeFolderId = take(await f.chat.selectProjectFolder()).folder!.folderId
    take(await f.chat.saveDraft({ owner, ...draft, homeFolderId }))
    const failed = take(await f.chat.listDrafts(async () => { throw new Error('unreadable') }))
    expect(failed).toMatchObject({ drafts: [draft], homeFolder: null })
    const projects = createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat: f.chat })
    const late = await f.chat.listDrafts(async id => {
      const target = await projects.resolveDraftFolder(id)
      await f.switchTo({ ...account, userId: 315, sessionRevision: 7 })
      return target
    })
    expect(late).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(take(await f.chat.listDrafts(projects.resolveDraftFolder))).toMatchObject({ drafts: [], homeFolder: null })
  })

  it('opens or starts from a saved project after restart and checks its identity again after a positive status', async () => {
    let chosen = ''
    const openFolder = vi.fn(async (_directory: string) => {})
    const f = chatFixture({}, { chooseFolder: async () => chosen, openFolder, rememberFolders: true })
    chosen = path.join(f.root, 'workspace')
    await fs.mkdir(chosen)
    const first = await startProjectChat(f.chat)
    const projects = createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat: f.build() })
    const { projectId } = take(await projects.listProjects()).items[0]
    const input = { projectId, providerId: 'claude', permissionMode: 'ask' as const }
    expect(take(await projects.getProjectFolderStatus({ projectId }))).toEqual({ available: true })
    expect(openFolder).not.toHaveBeenCalled()
    expect(take(await projects.openProjectFolder({ projectId }))).toEqual({ opened: true })
    expect(openFolder).toHaveBeenCalledExactlyOnceWith(chosen)
    const created = take(await projects.createConversation(input))
    expect(JSON.stringify(created)).not.toContain('xm-chat-flow')
    expect([...take(await projects.listProjects()).items[0].conversationIds].sort()).toEqual([first, created.conversationId].sort())
    expect((await f.store.read(account)).conversations.map(item => item.projectPath)).toEqual([chosen, chosen])
    await fs.rename(chosen, chosen + '-moved')
    await fs.mkdir(chosen)
    const missing = { error: { code: 'PROJECT_FOLDER_NOT_FOUND' } }
    expect(await projects.openProjectFolder({ projectId })).toMatchObject(missing)
    expect(await projects.createConversation(input)).toMatchObject(missing)
    expect(take(await projects.getProjectFolderStatus({ projectId }))).toEqual({ available: false })
    expect(openFolder).toHaveBeenCalledTimes(1)
    expect((await f.store.read(account)).conversations).toHaveLength(2)
  })

  it('checks the current folder of the exact conversation for opening and continuing after a move', async () => {
    let chosen = ''
    const f = chatFixture({}, { chooseFolder: async () => chosen, rememberFolders: true })
    const nativeChat = f.chat
    const load = () => createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat })
    const original = path.join(f.root, 'one', 'demo')
    const replacement = path.join(f.root, 'two', 'demo')
    const other = path.join(f.root, 'three', 'demo')
    for (const directory of [original, replacement, other]) await fs.mkdir(directory, { recursive: true })
    chosen = original
    const conversationId = await startProjectChat(nativeChat)
    const { projectId } = take(await load().listProjects()).items[0]
    const initial = load()
    expect(await initial.resolveConversationWorkspace(conversationId, 'codex')).toBe(original)
    await expect(initial.resolveConversationWorkspace(conversationId, 'claude')).rejects.toThrow()
    await expect(initial.resolveConversationWorkspace('unknown', 'codex')).rejects.toThrow()
    expect(take(await initial.getProjectFolderStatus({ conversationId }))).toEqual({ available: false })
    chosen = other
    const unrelated = await startProjectChat(nativeChat)
    chosen = replacement
    take(await initial.reselectProjectFolder({ projectId }))
    const restored = load()
    expect(await restored.resolveConversationWorkspace(conversationId, 'codex')).toBe(replacement)
    expect(await restored.resolveConversationWorkspace(unrelated, 'codex')).toBe(other)
    const status = take(await restored.getProjectFolderStatus({ conversationId }))
    expect(status).toEqual({ available: true, replacementId: expect.stringMatching(/^[a-f0-9]{64}$/) })
    const replacementId = status.replacementId!
    const fork = vi.fn(async () => ({ ok: true, data: { forked: true, originalConversationId: conversationId, originalUnchanged: true, forkedSessionRef: 'copy' } } as const))
    nativeChat.hosted.forkProjectConversation = fork
    const input = { conversationId, replacementId }
    expect(await restored.forkProjectConversation({ ...input, conversationId: unrelated })).toMatchObject({ ok: false })
    expect(await restored.forkProjectConversation({ ...input, replacementId: projectId })).toMatchObject({ ok: false })
    expect(fork).not.toHaveBeenCalled()
    expect(take(await restored.forkProjectConversation(input))).toMatchObject({ forkedSessionRef: 'copy' })
    expect(fork).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectPath: replacement, owner: account }), conversationId)
    await fs.rename(replacement, replacement + '-moved')
    await fs.mkdir(replacement)
    await expect(restored.resolveConversationWorkspace(conversationId, 'codex')).rejects.toThrow()
    expect(take(await restored.getProjectFolderStatus({ conversationId }))).toEqual({ available: false })
    expect(await restored.forkProjectConversation(input)).toMatchObject({ ok: false })
    expect(fork).toHaveBeenCalledTimes(1)
  })

  it('keeps a confirmed default workspace distinct from an unavailable project and refuses stale reads', async () => {
    const f = chatFixture()
    const { conversationId } = take(await f.chat.createConversation({ providerId: 'codex', permissionMode: 'ask' }))
    const projects = createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat: f.chat })
    expect(await projects.resolveConversationWorkspace(conversationId, 'codex')).toBeNull()
    const pending = projects.resolveConversationWorkspace(conversationId, 'codex')
    projects.pause()
    projects.settle()
    await expect(pending).rejects.toThrow()
  })

  it('retains the latest selection without a new chat and never uses a previous folder as a fallback', async () => {
    let chosen = ''
    const openFolder = vi.fn(async (_directory: string) => {})
    const f = chatFixture({}, { chooseFolder: async () => chosen, openFolder, rememberFolders: true })
    const load = () => createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat: f.build() })
    const original = path.join(f.root, 'first', 'demo')
    const replacement = path.join(f.root, 'second', 'demo')
    const third = path.join(f.root, 'third', 'demo')
    for (const directory of [original, replacement, third]) await fs.mkdir(directory, { recursive: true })
    chosen = original
    const id = await startProjectChat(f.chat)
    const { projectId } = take(await load().listProjects()).items[0]
    chosen = third
    await startProjectChat(f.chat)
    chosen = replacement
    take(await load().reselectProjectFolder({ projectId }))
    const restored = load()
    expect(take(await restored.listProjects()).items.find(item => item.projectId === projectId)?.parentName).toBe('second')
    const file = path.join(f.root, 'native-chat', 'v1', 'xm', 'user-314', 'project-folders.json')
    const saved = await fs.readFile(file, 'utf8')
    const changed = JSON.parse(saved)
    const [target] = Object.keys(changed.projectFolders)
    changed.projectFolders[target].projectPath = third
    await fs.writeFile(file, JSON.stringify(changed))
    expect(take(await restored.listProjects()).items.find(item => item.projectId === projectId)).not.toHaveProperty('parentName')
    expect(take(await restored.getProjectFolderStatus({ projectId }))).toEqual({ available: false })
    expect(await restored.openProjectFolder({ projectId })).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect(openFolder).not.toHaveBeenCalled()
    await fs.writeFile(file, saved)
    expect(take(await restored.getProjectFolderStatus({ projectId }))).toEqual({ available: true })
    take(await restored.openProjectFolder({ projectId }))
    expect(openFolder).toHaveBeenCalledExactlyOnceWith(replacement)
    const input = { projectId, providerId: 'codex', permissionMode: 'ask' as const }
    const next = take(await restored.createConversation(input))
    const records = (await f.store.read(account)).conversations
    expect(records.find(entry => entry.conversationId === id)?.projectPath).toBe(original)
    expect(records.find(entry => entry.conversationId === next.conversationId)?.projectPath).toBe(replacement)
    await fs.rename(replacement, replacement + '-gone')
    expect(await load().openProjectFolder({ projectId })).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect(openFolder).toHaveBeenCalledTimes(1)
    chosen = original
    take(await restored.reselectProjectFolder({ projectId }))
    take(await load().openProjectFolder({ projectId }))
    expect(openFolder).toHaveBeenLastCalledWith(original)
  })

  it.each(['other', 'demo'])('never treats the last legacy alias (%s) as the selected folder after upgrade', async aliasName => {
    let chosen = ''
    const openFolder = vi.fn(async (_directory: string) => {})
    const f = chatFixture({}, { chooseFolder: async () => chosen, openFolder, rememberFolders: true })
    const load = () => createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat: f.build() })
    const original = path.join(f.root, 'first', 'demo')
    const alias = path.join(f.root, 'second', aliasName)
    const namesake = path.join(f.root, 'third', 'demo')
    for (const directory of [original, alias, namesake]) await fs.mkdir(directory, { recursive: true })
    chosen = original
    await startProjectChat(f.chat)
    const { projectId } = take(await load().listProjects()).items[0]
    chosen = alias
    const otherChat = await startProjectChat(f.chat)
    const other = take(await load().listProjects()).items.find(item => item.conversationIds.includes(otherChat))!
    chosen = namesake
    await startProjectChat(f.chat)

    // The old build kept the alias in place when the customer picked the original again.
    const file = path.join(f.root, 'native-chat', 'v1', 'xm', 'user-314', 'projects.json')
    const old = JSON.stringify({ version: 1, siteId: account.siteId, userId: account.userId, projects: {
      [projectId]: { linked: { ids: [other.projectId], displayName: 'demo' } },
    } })
    await fs.writeFile(file, old)
    const projects = load()
    const item = take(await projects.listProjects()).items.find(entry => entry.projectId === projectId)
    const input = { projectId, providerId: 'codex', permissionMode: 'ask' as const }
    const missing = { error: { code: 'PROJECT_FOLDER_NOT_FOUND', customerMessage: expect.stringContaining('重新选择') } }
    expect({
      status: take(await projects.getProjectFolderStatus({ projectId })),
      open: await projects.openProjectFolder({ projectId }),
      create: await projects.createConversation(input),
    }).toMatchObject({ status: { available: false }, open: missing, create: missing })
    expect(item).toMatchObject({ displayName: 'demo', conversationCount: 2 })
    expect(item).not.toHaveProperty('parentName')
    expect(openFolder).not.toHaveBeenCalled()
    expect((await f.store.read(account)).conversations).toHaveLength(3)
    expect(await fs.readFile(file, 'utf8')).toBe(old)

    chosen = original
    take(await projects.reselectProjectFolder({ projectId }))
    const restored = load()
    expect(take(await restored.listProjects()).items.find(entry => entry.projectId === projectId)?.parentName).toBe('first')
    take(await restored.openProjectFolder({ projectId }))
    expect(openFolder).toHaveBeenCalledExactlyOnceWith(original)
    const next = take(await restored.createConversation(input))
    const records = (await f.store.read(account)).conversations
    expect(records.find(entry => entry.conversationId === next.conversationId)?.projectPath).toBe(original)
    expect(records.find(entry => entry.conversationId === otherChat)?.projectPath).toBe(alias)
  })

  it('remembers a reselected folder after removing its last chat while another folder still has a chat', async () => {
    let chosen = ''
    const openFolder = vi.fn(async (_directory: string) => {})
    const f = chatFixture({}, { chooseFolder: async () => chosen, openFolder, rememberFolders: true })
    const load = () => createChatProjects(f.store, () => account, { dataDirectory: f.root, nativeChat: f.build() })
    const original = path.join(f.root, 'first')
    const other = path.join(f.root, 'second')
    await fs.mkdir(original)
    await fs.mkdir(other)
    chosen = original
    const first = await startProjectChat(f.chat)
    const projects = load()
    const { projectId } = take(await projects.listProjects()).items[0]
    const input = { projectId, providerId: 'codex', permissionMode: 'ask' as const }
    chosen = other
    take(await projects.reselectProjectFolder({ projectId }))
    const second = take(await projects.createConversation(input))
    chosen = original
    take(await projects.reselectProjectFolder({ projectId }))
    take(await f.chat.removeConversation({ conversationId: first }))
    expect(take(await projects.getProjectFolderStatus({ projectId }))).toEqual({ available: true })

    const restored = load()
    expect(take(await restored.listProjects()).items).toMatchObject([{ projectId, displayName: 'first', conversationIds: [second.conversationId] }])
    take(await restored.openProjectFolder({ projectId }))
    expect(openFolder).toHaveBeenCalledExactlyOnceWith(original)
    const next = take(await restored.createConversation(input))
    const records = (await f.store.read(account)).conversations
    expect(records.find(entry => entry.conversationId === second.conversationId)?.projectPath).toBe(other)
    expect(records.find(entry => entry.conversationId === next.conversationId)?.projectPath).toBe(original)
    take(await f.chat.removeConversation({ conversationId: next.conversationId }))
    await fs.rename(original, original + '-moved')
    await fs.mkdir(original)
    expect(take(await load().getProjectFolderStatus({ projectId }))).toEqual({ available: false })
    expect(await load().openProjectFolder({ projectId })).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect(await load().createConversation(input)).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect(openFolder).toHaveBeenCalledTimes(1)
  })

  it('does not use a project outside its current owner or an old path with no directory identity', async () => {
    const f = chatFixture({}, { rememberFolders: true })
    const directory = path.join(f.root, 'path-only')
    await fs.mkdir(directory)
    await f.store.update(account, draft => { draft.conversations.push(conversation(1, 'codex', directory)) })
    const open = (who: UiAccountLease) => createChatProjects(f.store, () => who, { dataDirectory: f.root, nativeChat: f.chat })
    const projects = open(account)
    const { projectId } = take(await projects.listProjects()).items[0]
    const input = { projectId, providerId: 'codex' }
    const missing = { error: { code: 'PROJECT_FOLDER_NOT_FOUND' } }
    expect(take(await projects.getProjectFolderStatus({ projectId }))).toEqual({ available: false })
    expect(await projects.createConversation(input)).toMatchObject(missing)
    expect(await projects.createConversation({ ...input, projectFolderId: null })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    for (const other of [open({ ...account, siteId: 'api' }), open({ ...account, userId: 7 })]) {
      expect(await other.openProjectFolder({ projectId })).toMatchObject(missing)
      expect(await other.createConversation(input)).toMatchObject(missing)
    }
    const waiting = projects.getProjectFolderStatus({ projectId })
    projects.pause()
    projects.settle()
    expect(await waiting).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
  })

  it('shares the name across tools, pins before paging and only hides the selected tool until a new chat arrives', async () => {
    const { store, file, root, listProjects, updateProject } = await fixture()
    await store.update(owner, draft => {
      draft.conversations.push(conversation(1, 'codex', '/old/app'), conversation(2, 'claude', '/old/app'),
        conversation(3, 'codex', '/other/app'), conversation(4, 'claude', '/other/app'))
    })
    const original = await fs.readFile(file)
    const projectId = take(await listProjects()).items[1].projectId
    const codex = { providerId: 'codex' }
    const claude = { providerId: 'claude' }
    const reopened = createChatProjects(store, () => ({ ...owner, sessionRevision: 4 }), { dataDirectory: root })
    const changes = await Promise.all([
      updateProject({ action: 'rename', projectId, displayName: '  我的项目  ' }),
      reopened.updateProject({ action: 'pin', projectId, ...codex, pinned: true }),
    ])
    expect(changes.map(take)).toEqual([{ updated: true }, { updated: true }])
    const first = take(await reopened.listProjects({ ...codex, limit: 1 }))
    expect(first.items).toMatchObject([{ projectId, pinned: true, displayName: '我的项目' }])
    expect(take(await listProjects({ ...codex, cursor: first.nextCursor! })).items).toMatchObject([{ displayName: 'app' }])
    expect(take(await listProjects(claude)).items).toMatchObject([
      { displayName: 'app' }, { projectId, pinned: false, displayName: '我的项目' },
    ])
    take(await updateProject({ action: 'remove', projectId, ...codex }))
    expect(take(await reopened.listProjects(codex)).items).toMatchObject([{ conversationIds: ['chat-3'] }])
    expect(take(await listProjects()).items[1].conversationIds).toEqual(['chat-2'])
    expect(await fs.readFile(file)).toEqual(original)
    await store.update(owner, draft => { draft.conversations[0].updatedAt = conversation(10, 'codex').updatedAt })
    expect(take(await listProjects(codex)).items).toHaveLength(1)
    await store.update(owner, draft => { draft.conversations.push(conversation(0, 'codex', '/old/app')) })
    expect(take(await listProjects(codex)).items[0]).toMatchObject({
      projectId, displayName: '我的项目', pinned: false, conversationIds: ['chat-1', 'chat-0'],
    })
    take(await updateProject({ projectId, action: 'rename', displayName: null }))
    expect(take(await listProjects(claude)).items[1].displayName).toBe('app')
  })

  it('keeps a restored project visible after pinning and removing just the new conversation', async () => {
    const { store, root, updateProject, listProjects } = await fixture()
    const folder = '/private/app'
    await store.update(owner, draft => {
      draft.conversations.push(conversation(1, 'codex', folder), conversation(2, 'claude', folder))
    })
    const { projectId } = take(await listProjects()).items[0]
    const codex = { providerId: 'codex' }
    const claude = { providerId: 'claude' }
    for (const tool of [codex, claude]) take(await updateProject({ projectId, action: 'remove', ...tool }))
    await store.update(owner, draft => { draft.conversations.push(conversation(3, 'codex', folder)) })
    take(await updateProject({ projectId, action: 'pin', ...codex, pinned: true }))
    expect(take(await listProjects(codex)).items).toMatchObject([{ pinned: true, conversationIds: ['chat-3', 'chat-1'] }])
    await store.update(owner, draft => { draft.conversations.pop() })
    const reopened = createChatProjects(store, () => owner, { dataDirectory: root })
    expect(take(await reopened.listProjects(codex)).items).toMatchObject([{ projectId, pinned: true, conversationIds: ['chat-1'] }])
    expect(take(await reopened.listProjects(claude)).items).toEqual([])
    take(await reopened.updateProject({ projectId, action: 'pin', ...codex, pinned: false }))
    expect(take(await listProjects()).items).toMatchObject([{ projectId, conversationIds: ['chat-1'] }])
  })

  it('restores a removed version-one project and keeps it pinned when just the new chat is deleted', async () => {
    let chosen = ''
    const { chat, store, root } = chatFixture({}, { chooseFolder: async () => chosen })
    chosen = path.join(root, 'demo')
    await fs.mkdir(chosen)
    const codex = { providerId: 'codex' }
    const first = await startProjectChat(chat)
    const { file, old } = await writeVersionOneIndex(root, await store.read(account))
    const open = () => createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    const { projectId } = take(await open().listProjects(codex)).items[0]
    take(await open().updateProject({ projectId, action: 'remove', ...codex }))
    expect(take(await open().listProjects(codex)).items).toEqual([])
    expect(await fs.readFile(file, 'utf8')).toBe(old)
    const second = await startProjectChat(chat)
    const before = await fs.readFile(file)
    const restored = take(await open().listProjects(codex)).items
    expect(restored).toMatchObject([{ projectId, conversationIds: [second, first], pinned: false }])
    take(await open().updateProject({ projectId, action: 'pin', ...codex, pinned: true }))
    expect(await fs.readFile(file)).toEqual(before)
    take(await chat.removeConversation({ conversationId: second }))
    expect(take(await open().listProjects(codex)).items).toMatchObject([{ projectId, pinned: true, conversationIds: [first] }])
    expect((await store.read(account)).conversations[0].folderIdentity).toBeNull()
  })

  it.each(['folder', 'parent'])('isolates an older replacement before the first legacy edit when moving the %s', async target => {
    let chosen = ''
    const { chat, store, root } = chatFixture({}, { chooseFolder: async () => chosen })
    const other = path.join(root, 'other')
    const previous = path.join(root, 'demo')
    const project = (base: string) => target === 'parent' ? path.join(base, 'nested') : base
    await fs.mkdir(project(other), { recursive: true })
    chosen = project(previous)
    await fs.mkdir(chosen, { recursive: true })
    const codex = { providerId: 'codex' }
    const first = await startProjectChat(chat)
    const { file, old } = await writeVersionOneIndex(root, await store.read(account))
    await fs.rename(previous, path.join(root, 'moved'))
    await fs.rename(other, previous)
    const open = () => createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    const { projectId } = take(await open().listProjects(codex)).items[0]
    take(await open().updateProject({ action: 'rename', projectId, displayName: '原项目' }))
    take(await open().updateProject({ action: 'remove', projectId, ...codex }))
    expect(await fs.readFile(file, 'utf8')).toBe(old)
    const second = await startProjectChat(chat)
    const visible = take(await open().listProjects(codex)).items
    expect(visible).toMatchObject([{ displayName: path.basename(chosen), conversationIds: [second], pinned: false }])
    expect(visible[0].projectId).not.toBe(projectId)
    take(await chat.removeConversation({ conversationId: first }))
    expect(take(await open().listProjects(codex)).items).toEqual(visible)
  })

  it.each([false, true])('keeps a replacement out of a removed legacy group even when older (delete original: %s)', async deleteOriginal => {
    let chosen = ''
    const { chat, store, root } = chatFixture({}, { chooseFolder: async () => chosen })
    const other = path.join(root, 'other')
    chosen = path.join(root, 'demo')
    await fs.mkdir(other)
    await fs.mkdir(chosen)
    const codex = { providerId: 'codex' }
    const original = { ...conversation(1, 'codex', chosen), createdAt: new Date().toISOString() }
    await store.update(account, draft => { draft.conversations.push(original) })
    const open = () => createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    const { projectId } = take(await open().listProjects()).items[0]
    take(await open().updateProject({ action: 'rename', projectId, displayName: '原项目' }))
    take(await open().updateProject({ action: 'remove', projectId, ...codex }))
    await fs.rename(chosen, path.join(root, 'moved'))
    await fs.rename(other, chosen)
    const folder = take(await chat.selectProjectFolder()).folder!
    const next = take(await chat.createConversation({ ...codex, projectFolderId: folder.folderId, permissionMode: 'ask' }))
    const visible = take(await open().listProjects(codex)).items
    expect(visible).toMatchObject([{ displayName: 'demo', conversationIds: [next.conversationId] }])
    expect(visible[0].projectId).not.toBe(projectId)
    if (deleteOriginal) {
      take(await chat.removeConversation({ conversationId: original.conversationId }))
      expect(take(await open().listProjects(codex)).items).toEqual(visible)
    }
    take(await open().updateProject({ action: 'pin', ...codex, projectId: visible[0].projectId, pinned: true }))
    take(await chat.removeConversation({ conversationId: next.conversationId }))
    expect(take(await open().listProjects(codex)).items).toEqual([])
  })

  it('keeps the verified legacy folder across tools without reviving another tool or adopting a replacement', async () => {
    const { store, listProjects, updateProject, file, root } = await fixture()
    const folder = path.join(await fs.realpath(root), 'demo')
    await fs.mkdir(folder)
    const info = await fs.lstat(folder, { bigint: true })
    const folderIdentity = [info.ino, info.birthtimeNs].join(':')
    // A chat started in the very millisecond the folder last changed cannot be told
    // from one started before it, so it is not adopted. Start this one a moment later.
    const createdAt = new Date(Number((await fs.lstat(root, { bigint: true })).ctimeNs / 1_000_000n) + 5).toISOString()
    const codex = { providerId: 'codex' }
    const claude = { providerId: 'claude' }
    await store.update(owner, draft => {
      draft.conversations.push({ ...conversation(1, 'codex', folder), createdAt }, { ...conversation(2, 'claude', folder), createdAt })
    })
    const { projectId } = take(await listProjects()).items[0]
    for (const tool of [codex, claude]) take(await updateProject({ projectId, action: 'remove', ...tool }))
    await store.update(owner, draft => {
      draft.conversations.push({ ...conversation(3, 'codex', folder), folderIdentity },
        { ...conversation(4, 'codex', '/two/demo'), folderIdentity })
    })
    const settings = path.join(path.dirname(file), 'projects.json')
    const before = await fs.readFile(settings)
    expect(take(await listProjects(codex)).items).toMatchObject([
      { conversationIds: ['chat-4'] }, { projectId, conversationIds: ['chat-3', 'chat-1'] },
    ])
    expect(take(await listProjects(claude)).items).toEqual([])
    expect(await fs.readFile(settings)).toEqual(before)
    // A different identity cannot inherit the earlier directory's settings in either tool.
    await store.update(owner, draft => {
      draft.conversations.push({ ...conversation(5, 'claude', folder), folderIdentity: '36:80' })
    })
    expect(take(await listProjects(codex)).items.map(item => item.conversationIds)).toEqual([['chat-4'], ['chat-3', 'chat-1']])
    expect(take(await listProjects(claude)).items).toMatchObject([{ conversationIds: ['chat-5'] }])
  })

  it('leaves unverified namesakes separate and accepts an explicit folder selection for the legacy project', async () => {
    let chosen: string | null = null
    const { chat, store, root } = chatFixture({}, { chooseFolder: async () => chosen })
    const old = conversation(1, 'codex', path.join(root, 'one', 'demo'))
    const windows = conversation(2, 'codex', path.join(root, 'K', 'demo'))
    const unknown = conversation(3, 'codex', path.join(root, 'two', 'demo'))
    const { listProjects, updateProject, reselectProjectFolder } = createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    await store.update(account, draft => { draft.conversations.push(old, windows, unknown) })
    const original = take(await listProjects()).items
    for (const { projectId } of original) {
      take(await updateProject({ projectId, action: 'remove', providerId: 'codex' }))
    }
    await store.update(account, draft => {
      draft.conversations.push(
        { ...conversation(4, 'codex', old.projectPath), folderIdentity: '21:' + (Date.parse(old.createdAt) + 1) + '000000' },
        { ...conversation(5, 'codex', path.join(root, '\u212a', 'demo')), folderIdentity: '22:90' },
        { ...conversation(6, 'codex', unknown.projectPath), folderIdentity: '23:0' },
      )
    })
    expect(take(await listProjects()).items.map(item => item.conversationIds)).toEqual([['chat-6'], ['chat-5'], ['chat-4']])
    const projectId = original.find(item => item.conversationIds.includes(old.conversationId))!.projectId
    expect(take(await reselectProjectFolder({ projectId })).canceled).toBe(true)
    chosen = path.join(root, 'moved')
    await fs.mkdir(chosen)
    const folder = take(await reselectProjectFolder({ projectId })).folder!
    const next = take(await chat.createConversation({ providerId: 'codex', permissionMode: 'ask', projectFolderId: folder.folderId }))
    const restored = take(await listProjects()).items.find(item => item.projectId === projectId)
    expect(restored?.conversationIds.slice().sort()).toEqual([next.conversationId, old.conversationId].sort())
  })

  it('retains unambiguous path-only preferences and links without writing during a read', async () => {
    const { root, file, store, listProjects } = await fixture()
    const first = conversation(1, 'codex', '/old/app')
    const second = conversation(2, 'codex', '/new/app')
    await store.update(owner, draft => { draft.conversations.push(first, second) })
    const [alias, source] = take(await listProjects()).items
    const settings = path.join(path.dirname(file), 'projects.json')
    const old = JSON.stringify({ version: 1, siteId: owner.siteId, userId: owner.userId, projects: {
      [source.projectId]: {
        displayName: '原项目', linked: { ids: [alias.projectId], displayName: 'app' },
        pinned: ['codex'], removed: { codex: ['chat-1', 'chat-2'] },
      },
    } })
    await fs.writeFile(settings, old)
    // The previous build keyed these same two indexed folders only by their paths.
    await store.update(owner, draft => {
      for (const record of draft.conversations) record.folderIdentity = '21:99'
    })
    const codex = { providerId: 'codex' }
    const page = take(await listProjects(codex))
    expect(page.items).toMatchObject([{ pinned: true, displayName: '原项目', conversationIds: ['chat-2', 'chat-1'] }])
    expect(await fs.readFile(settings, 'utf8')).toBe(old)
    const reopened = createChatProjects(store, () => owner, { dataDirectory: root })
    take(await reopened.updateProject({ projectId: page.items[0].projectId, action: 'pin', ...codex, pinned: false }))
    expect(take(await listProjects(codex)).items).toMatchObject([{ pinned: false, displayName: '原项目', conversationCount: 2 }])
  })

  it('keeps project preferences private and falls back to the original groups on unreadable preferences', async () => {
    const { store, file, root, updateProject, listProjects } = await fixture()
    const other = { ...owner, siteId: 'api' as const }
    for (const who of [owner, other]) {
      await store.update(who, draft => { draft.conversations.push(conversation(1, 'claude', '/private/one')) })
    }
    const { projectId } = take(await listProjects()).items[0]
    const rename = { projectId, action: 'rename' as const, displayName: '私有显示名' }
    take(await updateProject(rename))
    const second = createChatProjects(store, () => other, { dataDirectory: root })
    expect(take(await second.listProjects()).items[0].displayName).toBe('one')
    expect(await second.updateProject(rename)).toMatchObject({ ok: false })
    const preferences = path.join(path.dirname(file), 'projects.json')
    const corrupt = '{"version":1,"siteId":"xm","userId":7,"projects":{"bad":{}}}'
    await fs.writeFile(preferences, corrupt)
    expect(take(await listProjects()).items[0]).toMatchObject({ projectId, displayName: 'one' })
    expect(await updateProject(rename)).toMatchObject({ ok: false })
    expect(await fs.readFile(preferences, 'utf8')).toBe(corrupt)
  })

  it('offers a fresh folder for a missing default workspace without binding it to the default group', async () => {
    let chosen: string | null = null
    const { chat, store, root, create } = chatFixture({}, { chooseFolder: async () => chosen })
    const first = await create()
    const original = await store.read(account)
    await fs.rename(original.conversations[0].projectPath, path.join(root, 'moved'))
    const projects = createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    const { projectId } = take(await projects.listProjects()).items[0]
    expect(take(await projects.reselectProjectFolder({ projectId }))).toEqual({ canceled: true, folder: null })
    chosen = path.join(root, 'replacement')
    await fs.mkdir(chosen)
    const { folder } = take(await projects.reselectProjectFolder({ projectId }))
    expect(folder).toMatchObject({ displayName: 'replacement', isDefaultWorkspace: false })
    expect(await store.read(account)).toEqual(original)
    const input = { providerId: 'codex', projectFolderId: folder!.folderId, permissionMode: 'ask' as const }
    const next = take(await chat.createConversation(input))
    expect(await chat.createConversation(input)).toMatchObject({ ok: false })
    expect(take(await projects.listProjects()).items).toMatchObject([
      { isDefaultWorkspace: false, conversationIds: [next.conversationId] },
      { projectId, isDefaultWorkspace: true, conversationIds: [first] },
    ])
    await expect(fs.stat(path.join(root, 'native-chat', 'v1', 'xm', 'user-314', 'projects.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps a folder picked from the default project separate in the preview too', async () => {
    const { chat } = createMockUiBackend()
    const first = take(await chat.createConversation({ providerId: 'codex' }))
    const before = take(await chat.listProjects()).items.find(item => item.conversationIds.includes(first.conversationId))!
    expect(before.isDefaultWorkspace).toBe(true)
    const { folder } = take(await chat.reselectProjectFolder({ projectId: before.projectId }))
    const next = take(await chat.createConversation({ providerId: 'codex', projectFolderId: folder!.folderId }))
    const after = take(await chat.listProjects()).items
    expect(after.find(item => item.projectId === before.projectId)).toEqual(before)
    expect(after.find(item => item.conversationIds.includes(next.conversationId))).toMatchObject({ isDefaultWorkspace: false })
  })

  it('does not open a picker for an unknown project or pass on a default selection after switching accounts', async () => {
    let projects: ReturnType<typeof createChatProjects>
    const chooseFolder = vi.fn(async (): Promise<string> => {
      projects.pause()
      projects.settle()
      return root
    })
    const { chat, store, root, create } = chatFixture({}, { chooseFolder })
    await create()
    projects = createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    const { projectId } = take(await projects.listProjects()).items[0]
    expect(await projects.reselectProjectFolder({ projectId: '0'.repeat(64) })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(chooseFolder).not.toHaveBeenCalled()
    expect(await projects.reselectProjectFolder({ projectId })).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(chooseFolder).toHaveBeenCalledTimes(1)
  })

  it('groups future selections of the new directory after a restart without rebinding the original conversation', async () => {
    let chosen: string | null = null
    const { chat, store, root } = chatFixture({}, { chooseFolder: async () => chosen })
    const open = () => createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    const { listProjects, reselectProjectFolder, updateProject } = open()
    const oldPath = path.join(root, 'previous')
    const newPath = path.join(root, 'moved')
    await fs.mkdir(oldPath)
    chosen = oldPath
    const first = take(await chat.selectProjectFolder()).folder!
    const original = take(await chat.createConversation({ providerId: 'codex', projectFolderId: first.folderId, permissionMode: 'ask' }))
    const previous = take(await listProjects()).items[0]
    const { projectId } = previous
    const indexBefore = await store.read(account)
    await fs.rename(oldPath, newPath)
    chosen = null
    expect(take(await reselectProjectFolder({ projectId }))).toEqual({ canceled: true, folder: null })
    chosen = path.join(root, 'ordinary-file')
    await fs.writeFile(chosen, 'untouched')
    expect(await reselectProjectFolder({ projectId })).toMatchObject({ ok: false })
    expect(await fs.readFile(chosen, 'utf8')).toBe('untouched')
    expect(take(await listProjects()).items).toEqual([previous])
    chosen = newPath
    const selection = take(await reselectProjectFolder({ projectId }))
    expect(selection.folder).toMatchObject({ displayName: 'moved', isDefaultWorkspace: false })
    expect(JSON.stringify(selection)).not.toContain('xm-chat-flow')
    expect(await store.read(account)).toEqual(indexBefore)
    expect(take(await open().listProjects()).items).toMatchObject([{ projectId, displayName: 'moved' }])
    take(await updateProject({ projectId, action: 'remove', providerId: 'codex' }))
    const next = take(await chat.createConversation({ providerId: 'codex', projectFolderId: selection.folder!.folderId, permissionMode: 'ask' }))
    const third = take(await chat.selectProjectFolder()).folder!
    take(await chat.createConversation({ providerId: 'claude', projectFolderId: third.folderId, permissionMode: 'ask' }))
    expect(take(await open().listProjects()).items).toMatchObject([{ projectId, displayName: 'moved', conversationCount: 3 }])
    const records = (await store.read(account)).conversations
    expect(records.find(item => item.conversationId === original.conversationId)?.projectPath).toBe(oldPath)
    expect(records.find(item => item.conversationId === next.conversationId)?.projectPath).toBe(newPath)
    const settings = await fs.readFile(path.join(root, 'native-chat', 'v1', 'xm', 'user-314', 'projects.json'), 'utf8')
    expect(settings).not.toMatch(/xm-chat-flow|folderId|folderIdentity|projectPath/)
  })

  it('keeps a new folder at the old location separate from the moved project after restarting', async () => {
    let chosen = ''
    const { chat, store, root } = chatFixture({}, { chooseFolder: async () => chosen })
    const open = () => createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    const projects = open()
    const oldPath = path.join(root, 'demo')
    const moved = path.join(root, 'moved')
    async function create(folderId: string) {
      return take(await chat.createConversation({ providerId: 'codex', projectFolderId: folderId, permissionMode: 'ask' })).conversationId
    }
    chosen = oldPath
    await fs.mkdir(chosen)
    const first = await create(take(await chat.selectProjectFolder()).folder!.folderId)
    const codex = { providerId: 'codex' }
    const { projectId } = take(await projects.listProjects()).items[0]
    take(await projects.updateProject({ projectId, action: 'rename', displayName: '课程甲' }))
    take(await projects.updateProject({ projectId, action: 'pin', ...codex, pinned: true }))
    await fs.rename(oldPath, moved)
    chosen = moved
    const second = await create(take(await projects.reselectProjectFolder({ projectId })).folder!.folderId)
    chosen = oldPath
    await fs.mkdir(chosen)
    const third = await create(take(await chat.selectProjectFolder()).folder!.folderId)
    const original = await store.read(account)
    const indexFile = path.join(root, 'native-chat', 'v1', 'xm', 'user-314', 'index.json')
    const bytes = await fs.readFile(indexFile)
    const page = take(await open().listProjects(codex))
    expect(page.items).toMatchObject([
      { projectId, displayName: '课程甲', pinned: true, conversationCount: 2 },
      { displayName: 'demo', pinned: false, conversationIds: [third] },
    ])
    expect(page.items[0].conversationIds).toEqual(expect.arrayContaining([first, second]))
    take(await open().updateProject({ projectId, action: 'remove', ...codex }))
    expect(take(await open().listProjects()).items).toEqual([page.items[1]])
    expect(await store.read(account)).toEqual(original)
    expect(await fs.readFile(indexFile)).toEqual(bytes)
    const folder = take(await chat.selectProjectFolder()).folder!
    const other = take(await chat.createConversation({ providerId: 'claude', projectFolderId: folder.folderId, permissionMode: 'ask' }))
    expect(take(await open().listProjects({ providerId: 'claude' })).items).toMatchObject([
      { projectId: page.items[1].projectId, displayName: 'demo', pinned: false, conversationIds: [other.conversationId] },
    ])
  })

  it.each([['K', '\u212a'], ['\u0130', 'i\u0307']])('distinguishes different directory identities at %s and %s on Windows', async (one, two) => {
    const read = async () => index(
      { ...conversation(1, 'codex', path.win32.join('C:\\', one, 'demo')), folderIdentity: '10:80' },
      { ...conversation(2, 'codex', path.win32.join('C:\\', two, 'demo')), folderIdentity: '11:80' },
      { ...conversation(3, 'claude', 'c:/' + one + '/demo'), folderIdentity: '10:80' },
    )
    const { listProjects } = createChatProjects({ read }, () => owner)
    expect(take(await listProjects()).items.map(item => item.conversationIds)).toEqual([['chat-3', 'chat-1'], ['chat-2']])
  })

  it.each([1, 2])('refuses to absorb a project created during folder check %i', async (during) => {
    let chosen = ''
    const { chat, store, root } = chatFixture({}, { chooseFolder: async () => chosen })
    const projects = createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    chosen = path.join(root, 'one')
    await fs.mkdir(chosen)
    const first = take(await chat.selectProjectFolder()).folder!
    take(await chat.createConversation({ providerId: 'codex', permissionMode: 'ask', projectFolderId: first.folderId }))
    const { projectId } = take(await projects.listProjects()).items[0]
    chosen = path.join(root, 'two')
    await fs.mkdir(chosen)
    const other = take(await chat.selectProjectFolder()).folder!
    const inspect = chat.hosted.inspectFolder
    let checks = 0
    vi.spyOn(chat.hosted, 'inspectFolder').mockImplementation(async id => {
      const result = await inspect(id)
      if (++checks === during) {
        take(await chat.createConversation({ providerId: 'claude', permissionMode: 'ask', projectFolderId: other.folderId }))
      }
      return result
    })
    expect(await projects.reselectProjectFolder({ projectId })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    const items = take(await projects.listProjects()).items
    expect(items.map(item => item.displayName).sort()).toEqual(['one', 'two'])
    const target = items.find(item => item.displayName === 'two')!
    take(await projects.updateProject({ projectId: target.projectId, action: 'rename', displayName: '另一个项目' }))
  })

  it('rejects a folder replaced during the edit and never combines two existing projects', async () => {
    let chosen = ''
    const { chat, store, root } = chatFixture({}, { chooseFolder: async () => chosen })
    const { listProjects, reselectProjectFolder } = createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    for (const name of ['one', 'two']) {
      chosen = path.join(root, name)
      await fs.mkdir(chosen)
      const { folder } = take(await chat.selectProjectFolder())
      take(await chat.createConversation({ providerId: 'codex', permissionMode: 'ask', projectFolderId: folder!.folderId }))
    }
    const before = take(await listProjects())
    const { projectId } = before.items.find(item => item.displayName === 'one')!
    await fs.rename(path.join(root, 'one'), path.join(root, 'gone'))
    expect(await reselectProjectFolder({ projectId })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    chosen = path.join(root, 'replacement')
    await fs.mkdir(chosen)
    const inspect = chat.hosted.inspectFolder
    vi.spyOn(chat.hosted, 'inspectFolder').mockImplementationOnce(async folderId => {
      const result = await inspect(folderId)
      await fs.rename(chosen, path.join(root, 'removed'))
      await fs.writeFile(chosen, 'not a directory')
      return result
    })
    expect(await reselectProjectFolder({ projectId })).toMatchObject({ ok: false })
    expect(take(await listProjects())).toEqual(before)
    expect(await fs.readFile(chosen, 'utf8')).toBe('not a directory')
  })

  it('drops a stale edit and a late picker even after settling back to the same account', async () => {
    let picked!: () => void
    let release!: (choice: string) => void
    const waiting = new Promise<void>(resolve => { picked = resolve })
    const choice = new Promise<string>(resolve => { release = resolve })
    const { chat, store, root } = chatFixture({}, {
      chooseFolder() {
        picked()
        return choice
      },
    })
    await store.update(account, draft => { draft.conversations.push(conversation(1, 'codex', '/old/app')) })
    const projects = createChatProjects(store, () => account, { dataDirectory: root, nativeChat: chat })
    const before = take(await projects.listProjects())
    const { projectId } = before.items[0]
    const pending = projects.reselectProjectFolder({ projectId })
    await waiting
    const rename = projects.updateProject({ projectId, action: 'rename', displayName: '过期名称' })
    projects.pause()
    projects.settle()
    release(root)
    for (const result of await Promise.all([pending, rename])) {
      expect(result).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    }
    expect(take(await projects.listProjects())).toEqual(before)
    await expect(fs.stat(path.join(root, 'native-chat', 'v1', 'xm', 'user-314', 'projects.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps the preview in sync for project edits, removal and reselection', async () => {
    const { chat } = createMockUiBackend()
    const start = take(await chat.selectProjectFolder({ simulatedDisplayName: 'Demo' })).folder!
    const created = take(await chat.createConversation({ providerId: 'codex', projectFolderId: start.folderId }))
    const { projectId } = take(await chat.listProjects()).items.find(p => p.conversationIds.includes(created.conversationId))!
    take(await chat.updateProject({ projectId, action: 'rename', displayName: '演示' }))
    take(await chat.updateProject({ projectId, action: 'pin', providerId: 'codex', pinned: true }))
    expect(take(await chat.listProjects({ providerId: 'codex' })).items[0]).toMatchObject({ projectId, displayName: '演示', pinned: true })
    const { folder } = take(await chat.reselectProjectFolder({ projectId }))
    take(await chat.updateProject({ projectId, action: 'remove', providerId: 'codex' }))
    expect(take(await chat.listProjects()).items.map(item => item.projectId)).not.toContain(projectId)
    const next = take(await chat.createConversation({ providerId: 'codex', projectFolderId: folder!.folderId }))
    expect(take(await chat.listProjects()).items.find(item => item.projectId === projectId))
      .toMatchObject({ displayName: '演示', conversationCount: 2, pinned: false })
    take(await chat.updateProject({ projectId, action: 'pin', providerId: 'codex', pinned: true }))
    take(await chat.removeConversation({ conversationId: next.conversationId }))
    expect(take(await chat.listProjects({ providerId: 'codex' })).items[0])
      .toMatchObject({ projectId, pinned: true, conversationIds: [created.conversationId] })
  })

  it('groups fresh grants for one folder across tools, without merging namesakes or returning private fields', async () => {
    const { listProjects, store, file } = await fixture()
    await store.update(owner, draft => {
      draft.conversations.push(
        conversation(2, 'codex', '/private/a/demo'), conversation(1, 'codex', '/private/a/demo'),
        conversation(5, 'claude', '/private/a/demo'), conversation(3, 'codex', '/private/b/demo'),
        conversation(4, 'codex'), conversation(6, 'dsh'),
      )
    })
    const before = await fs.readFile(file)
    const all = take(await listProjects())
    expect(all.items).toMatchObject([
      { displayName: '未选择文件夹', isDefaultWorkspace: true, conversationCount: 2, conversationIds: ['chat-6', 'chat-4'] },
      { displayName: 'demo', isDefaultWorkspace: false, conversationCount: 3, conversationIds: ['chat-5', 'chat-2', 'chat-1'] },
      { displayName: 'demo', conversationCount: 1, conversationIds: ['chat-3'] },
    ])
    expect(new Set(all.items.map(item => item.projectId)).size).toBe(3)
    expect(JSON.stringify(all)).not.toMatch(/private|grant-|projectPath|folderIdentity|folderId|nativeSessionId/)
    expect(take(await listProjects({ providerId: 'codex' })).items).toMatchObject([
      { projectId: all.items[0].projectId, conversationCount: 1, conversationIds: ['chat-4'] },
      { projectId: all.items[2].projectId, conversationCount: 1 },
      { projectId: all.items[1].projectId, conversationCount: 2, updatedAt: conversation(2, 'codex').updatedAt },
    ])
    expect(take(await listProjects({ providerId: 'claude' })).items).toMatchObject([
      { projectId: all.items[1].projectId, conversationCount: 1, updatedAt: conversation(5, 'claude').updatedAt },
    ])
    expect(take(await listProjects({ providerId: 'dsh' })).items[0].conversationIds).toEqual(['chat-6'])
    expect(await fs.readFile(file)).toEqual(before)
  })

  it('paginates after grouping, with deterministic ties, and rejects cursors from a different filter or account', async () => {
    const read = vi.fn(async () => index(
      conversation(1, 'codex', 'D:\\One\\App'), conversation(2, 'codex', 'd:/one/App'),
      { ...conversation(3, 'codex', '/another/App'), updatedAt: conversation(2, 'codex').updatedAt },
    ))
    const { listProjects } = createChatProjects({ read }, () => owner)
    const first = take(await listProjects({ limit: 1 }))
    expect(first.hasMore).toBe(true)
    const cursor = first.nextCursor!
    const second = take(await listProjects({ limit: 1, cursor }))
    expect(second).toMatchObject({ hasMore: false, nextCursor: null })
    expect([...first.items, ...second.items]).toEqual(take(await listProjects()).items)
    expect([...first.items, ...second.items].map(item => item.conversationCount).sort()).toEqual([1, 2])
    expect(await listProjects({ providerId: 'codex', cursor })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    const other = createChatProjects({ read }, () => ({ ...owner, siteId: 'api' }))
    expect(await other.listProjects({ cursor })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(await listProjects({ cursor: 'missing' })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
  })

  it('returns each matching conversation exactly once over all pages, independent of grants and input order', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({ folder: fc.integer({ min: 0, max: 12 }), codex: fc.boolean() }), { maxLength: 60 }),
      fc.integer({ min: 1, max: 6 }),
      async (rows, limit) => {
        const records = rows.map(({ folder, codex }, i) =>
          conversation(i, codex ? 'codex' : 'claude', folder ? '/private/' + folder + '/demo' : undefined))
        const { listProjects } = createChatProjects({ read: async () => index(...records.reverse()) }, () => owner)
        const ids: string[] = []
        const groups = new Set<string>()
        let cursor: string | undefined
        do {
          const page = take(await listProjects({ providerId: 'codex', cursor, limit }))
          expect(page.items.length).toBeLessThanOrEqual(limit)
          for (const item of page.items) {
            expect(groups.has(item.projectId)).toBe(false)
            groups.add(item.projectId)
            expect(item.conversationCount).toBe(item.conversationIds.length)
            ids.push(...item.conversationIds)
          }
          expect(page.hasMore).toBe(page.nextCursor !== null)
          cursor = page.nextCursor ?? undefined
        } while (cursor)
        expect(groups.size).toBe(new Set(rows.filter(row => row.codex).map(row => row.folder)).size)
        expect(ids.sort()).toEqual(records.filter(item => item.providerId === 'codex').map(item => item.conversationId).sort())
      },
    ))
  })

  it('refuses invalid requests before reading and drops a late read even when the original account returns', async () => {
    const read = vi.fn(async () => index(conversation(1, 'codex')))
    const projects = createChatProjects({ read }, () => owner)
    for (const input of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { cursor: '' }, { providerId: '../bad' }]) {
      expect(await projects.listProjects(input)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(await projects.listProjects({ providerId: 'unknown' })).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(await createChatProjects({ read }, () => null).listProjects()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
    expect(read).not.toHaveBeenCalled()
    const late = projects.listProjects()
    projects.pause()
    projects.settle()
    expect(await late).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(take(await projects.listProjects()).items).toHaveLength(1)
    const quitting = projects.listProjects()
    projects.close()
    expect(await quitting).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
  })

  it('does not replace unreadable conversation records or create files when none exist', async () => {
    const { listProjects, file, store } = await fixture()
    expect(take(await listProjects())).toEqual({ items: [], hasMore: false, nextCursor: null })
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    await store.update(owner, draft => { draft.conversations.push(conversation(1, 'codex')) })
    await fs.writeFile(file, 'unreadable')
    expect(await listProjects()).toMatchObject({ error: { code: 'CONVERSATION_RECORDS_UNREADABLE' } })
    expect(await fs.readFile(file, 'utf8')).toBe('unreadable')
  })

  it('lists 2,000 conversations in 100 projects in a single bounded read', async () => {
    const { store, listProjects } = await fixture()
    await store.update(owner, draft => {
      for (let i = 0; i < 2000; i++) draft.conversations.push(conversation(i, 'codex', '/private/project-' + (i % 100)))
    })
    const read = vi.spyOn(store, 'read')
    const page = take(await listProjects({ providerId: 'codex', limit: 100 }))
    expect(read).toHaveBeenCalledTimes(1)
    expect(page.hasMore).toBe(false)
    expect(page.items).toHaveLength(100)
    expect(page.items.every(item => item.conversationCount === 20 && item.conversationIds.length === 20)).toBe(true)
  })

  it('lets the preview use the same group membership and filters as the real bridge', async () => {
    const { chat } = createMockUiBackend()
    const folder = take(await chat.selectProjectFolder({ simulatedDisplayName: 'Demo' })).folder!
    const created = take(await chat.createConversation({ providerId: 'codex', projectFolderId: folder.folderId }))
    const projects = take(await chat.listProjects({ providerId: 'codex' }))
    expect(projects.items).toContainEqual(expect.objectContaining({ displayName: 'Demo', conversationIds: [created.conversationId] }))
    const others = take(await chat.listProjects({ providerId: 'claude' }))
    expect(others.items.flatMap(item => item.conversationIds)).not.toContain(created.conversationId)
    expect(await createMockUiBackend({ scenario: 'unauthenticated' }).chat.listProjects()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
  })
})
