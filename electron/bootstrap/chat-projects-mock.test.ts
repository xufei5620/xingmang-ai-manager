import { describe, expect, it } from 'vitest'
import { createMockUiBackend, type ChatBridgeService, type UiResult } from '../../xingmang/core'

function take<T>(result: UiResult<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

async function createProject(chat: ChatBridgeService) {
  const folder = take(await chat.selectProjectFolder({ simulatedDisplayName: 'Demo' })).folder!
  const { conversationId } = take(await chat.createConversation({ providerId: 'codex', projectFolderId: folder.folderId }))
  const project = take(await chat.listProjects()).items.find(item => item.conversationIds.includes(conversationId))!
  return { projectId: project.projectId, conversationId, folder }
}

const missing = { ok: false, error: { code: 'PROJECT_FOLDER_NOT_FOUND' } }
const invalid = { ok: false, error: { code: 'INVALID_INPUT' } }
const codex = { providerId: 'codex' }

describe('main window project preview', () => {
  it('uses the latest selected folder across tools without moving previous conversations', async () => {
    const { chat } = createMockUiBackend()
    const { projectId, conversationId, folder } = await createProject(chat)
    expect(take(await chat.openProjectFolder({ folderId: folder.folderId }))).toEqual({ opened: true })
    expect(take(await chat.openProjectFolder({ projectId }))).toEqual({ opened: true })
    expect(take(await chat.getProjectFolderStatus({ projectId }))).toEqual({ available: true })
    expect(take(await chat.createConversation({ ...codex, projectId })).projectFolder).toEqual(folder)
    take(await chat.reselectProjectFolder({ projectId }))
    const replacement = take(await chat.reselectProjectFolder({ projectId })).folder!
    const next = take(await chat.createConversation({ providerId: 'claude', projectId }))
    expect(next.projectFolder).toEqual(replacement)
    expect(take(await chat.getConversation({ conversationId })).projectFolder).toEqual(folder)
    expect(take(await chat.listProjects({ providerId: 'claude' })).items)
      .toContainEqual(expect.objectContaining({ projectId, conversationIds: [next.conversationId] }))
  })

  it('reports a missing directory only for a known project and recovers after reselection', async () => {
    const { chat, mockChat } = createMockUiBackend()
    const { projectId, folder } = await createProject(chat)
    mockChat.simulateProjectFolderRemoval(folder.folderId)
    expect(take(await chat.getProjectFolderStatus({ projectId }))).toEqual({ available: false })
    expect(await chat.openProjectFolder({ projectId })).toMatchObject(missing)
    expect(await chat.createConversation({ ...codex, projectId })).toMatchObject(missing)
    const replacement = take(await chat.reselectProjectFolder({ projectId })).folder!
    expect(take(await chat.getProjectFolderStatus({ projectId }))).toEqual({ available: true })
    expect(take(await chat.createConversation({ ...codex, projectId })).projectFolder).toEqual(replacement)
  })

  it('rejects mixed selectors and never falls back to a default, deleted or foreign project', async () => {
    const backend = createMockUiBackend()
    const { chat } = backend
    const { projectId, folder, conversationId } = await createProject(chat)
    const other = await createProject(chat)
    const before = take(await chat.listProjects())
    const virtual = before.items.find(item => item.isDefaultWorkspace)!
    for (const projectFolderId of [folder.folderId, null]) {
      expect(await chat.createConversation({ ...codex, projectId, projectFolderId })).toMatchObject(invalid)
    }
    // @ts-expect-error Both selectors must also be rejected at run time.
    expect(await chat.openProjectFolder({ projectId, folderId: folder.folderId })).toMatchObject(invalid)
    expect(take(await chat.listProjects())).toEqual(before)
    take(await chat.removeConversation({ conversationId }))
    for (const id of [virtual.projectId, projectId, other.projectId]) {
      if (id === other.projectId) backend.setSiteId('api')
      expect(await chat.createConversation({ ...codex, projectId: id })).toMatchObject(missing)
      expect(await chat.openProjectFolder({ projectId: id })).toMatchObject(missing)
      expect(await chat.getProjectFolderStatus({ projectId: id })).toMatchObject(missing)
    }
  })

  it('supplies distinct simple parent names only for duplicate project names', async () => {
    const { chat } = createMockUiBackend()
    const first = await createProject(chat)
    expect(take(await chat.listProjects()).items.find(item => item.projectId === first.projectId)).not.toHaveProperty('parentName')
    await createProject(chat)
    const names = take(await chat.listProjects()).items.filter(item => item.displayName === 'Demo').map(item => item.parentName)
    expect(names).toHaveLength(2)
    expect(new Set(names).size).toBe(2)
    for (const name of names) expect(name).toMatch(/^[^/\\:]+$/)
  })

  it('rejects paths, extra fields and unauthenticated requests', async () => {
    const backend = createMockUiBackend()
    const { chat } = backend
    const { projectId } = await createProject(chat)
    const extra = { projectId, path: '/example' }
    expect(await chat.openProjectFolder(extra)).toMatchObject(invalid)
    expect(await chat.getProjectFolderStatus(extra)).toMatchObject(invalid)
    expect(await chat.createConversation({ ...codex, ...extra })).toMatchObject(invalid)
    expect(await chat.openProjectFolder({ folderId: '/example' })).toMatchObject(invalid)
    expect(await chat.createConversation({ ...codex, projectId: '../example' })).toMatchObject(invalid)
    expect(await chat.getToolColumnPreferences({ providerId: '../example' })).toMatchObject(invalid)
    backend.switchAccount(null)
    const signedOut = { error: { code: 'UNAUTHENTICATED' } }
    expect(await chat.openProjectFolder({ projectId })).toMatchObject(signedOut)
    expect(await chat.getProjectFolderStatus({ projectId })).toMatchObject(signedOut)
    expect(await chat.createConversation({ ...codex, projectId })).toMatchObject(signedOut)
    expect(await chat.getToolColumnPreferences(codex)).toMatchObject(signedOut)
  })

  it('merges changes independently per site, user and tool and restores them after signing in again', async () => {
    const backend = createMockUiBackend()
    const { chat } = backend
    const owner = backend.getLease()!
    const defaults = { collapsed: false, order: 'project' }
    expect(take(await chat.getToolColumnPreferences(codex))).toEqual(defaults)
    expect(take(await chat.updateToolColumnPreferences({ ...codex, collapsed: true }))).toEqual({ ...defaults, collapsed: true })
    const saved = take(await chat.updateToolColumnPreferences({ ...codex, order: 'time' }))
    expect(saved).toEqual({ collapsed: true, order: 'time' })
    for (const providerId of ['claude', 'dsh']) {
      expect(take(await chat.getToolColumnPreferences({ providerId }))).toEqual(defaults)
    }
    backend.switchAccount({ ...owner, userId: owner.userId + 1 })
    expect(take(await chat.getToolColumnPreferences(codex))).toEqual(defaults)
    backend.switchAccount({ ...owner, siteId: 'api' })
    expect(take(await chat.getToolColumnPreferences(codex))).toEqual(defaults)
    backend.switchAccount(null)
    expect(await chat.updateToolColumnPreferences({ ...codex, collapsed: false })).toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
    backend.switchAccount(owner)
    expect(take(await chat.getToolColumnPreferences(codex))).toEqual(saved)
    expect(take(await chat.updateToolColumnPreferences({ ...codex, collapsed: false }))).toEqual({ collapsed: false, order: 'time' })
  })

  it('rejects empty and malformed column updates without saving any part of them', async () => {
    const { chat } = createMockUiBackend()
    const unsupported = { error: { code: 'UNSUPPORTED' } }
    expect(await chat.getToolColumnPreferences({ providerId: 'unknown' })).toMatchObject(unsupported)
    expect(await chat.updateToolColumnPreferences({ providerId: 'unknown', order: 'time' })).toMatchObject(unsupported)
    expect(await chat.updateToolColumnPreferences(codex)).toMatchObject(invalid)
    const extra = { ...codex, collapsed: true, path: 'untrusted' }
    expect(await chat.updateToolColumnPreferences(extra)).toMatchObject(invalid)
    // @ts-expect-error Simulate an untyped caller.
    expect(await chat.updateToolColumnPreferences({ ...codex, collapsed: 'yes' })).toMatchObject(invalid)
    // @ts-expect-error Reject the entire update when one field is invalid.
    expect(await chat.updateToolColumnPreferences({ ...codex, collapsed: true, order: 'custom' })).toMatchObject(invalid)
    expect(take(await chat.getToolColumnPreferences(codex))).toEqual({ collapsed: false, order: 'project' })
  })
})
