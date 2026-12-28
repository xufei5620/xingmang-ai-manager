import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockUiBackend } from '../../xingmang/core'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import type { IndexedConversation, NativeChatIndex, ServiceProviderId } from '../native-chat/service-model'
import type { UiAccountLease, UiResult } from '../ui-bridge/contract'
import { createChatProjects } from './chat-projects'

const owner: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 3 }
const roots: string[] = []

afterEach(async () => {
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

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xm-chat-projects-'))
  roots.push(root)
  const store = createNativeChatIndexStore(root)
  const file = path.join(root, 'native-chat', 'v1', 'xm', 'user-7', 'index.json')
  return { store, file, ...createChatProjects(store, () => owner) }
}

describe('chat projects in the main window', () => {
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
