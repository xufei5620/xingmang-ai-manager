import { describe, expect, it } from 'vitest'
import type { AgentsSnapshot } from '../../../core/agents-contract'
import type { ChatConversationStatus, ChatConversationSummary, ChatProjectSummary } from '../../../core/index'
import { createFakeConversation, createFakeProvider } from '../fake-bridge'
import { toComposerProvider } from '../chat/provider-options'
import { findNativeTool } from './native-app'
import { findGroupId, findProject, findSummary, listProjectConversations, pickConversation, searchConversations, toColumnTools, toToolConversations } from './to-tool-column'
import type { ToolList, ToolListsState } from './tool-lists'

const loose = { folderId: 'w', displayName: '默认工作区', isDefaultWorkspace: true }

function talk(id: string, change: Partial<ChatConversationSummary> = {}): ChatConversationSummary {
  return createFakeConversation(id, { title: id, projectFolder: loose, ...change })
}

function inFolder(id: string, displayName: string, change: Partial<ChatConversationSummary> = {}): ChatConversationSummary {
  return talk(id, { projectFolder: { folderId: `grant-${id}`, displayName, isDefaultWorkspace: false }, ...change })
}

function project(projectId: string, displayName: string, conversationIds: ReadonlyArray<string>, isDefaultWorkspace = false): ChatProjectSummary {
  return { projectId, displayName, pinned: false, isDefaultWorkspace, conversationCount: conversationIds.length, updatedAt: '', conversationIds }
}

function ready(conversations: ReadonlyArray<ChatConversationSummary>, projects: ReadonlyArray<ChatProjectSummary> = [], removedIds: ReadonlyArray<string> = []): ToolList {
  return { status: 'ready', conversations, projects, removedIds: new Set(removedIds) }
}

function draw(list: ToolList, recentCount = 50) {
  const drawn = toToolConversations(list, recentCount)
  if (drawn.status !== 'ready') throw new Error('not ready')
  return drawn
}

describe('one AI tool as its own column', () => {
  it('files conversations by project, the project used last first, and two folders of one name apart', () => {
    const list = ready(
      [inFolder('a', '网店'), talk('b'), inFolder('c', '网店'), inFolder('d', '网店')],
      [project('p2', '网店', ['c']), project('p1', '网店', ['a', 'd']), project('p0', '未选择文件夹', ['b'], true)],
    )
    expect(draw(list).projects.map(({ id, name, loose: isLoose, total, conversations }) => [id, name, isLoose, total, conversations.map((each) => each.id)])).toEqual([
      ['p1', '网店', false, 2, ['a', 'd']],
      ['p0', '未选择文件夹', true, 1, ['b']],
      ['p2', '网店', false, 1, ['c']],
    ])
  })

  it('keeps a project when its only conversation is pinned and lists the conversation just once', () => {
    const drawn = draw(ready([inFolder('a', '网店', { pinned: true }), talk('b')], [project('p1', '网店', ['a']), project('p0', '', ['b'], true)]))
    expect(drawn.pinned).toMatchObject([{ id: 'a', projectName: '网店' }])
    expect(drawn.projects).toMatchObject([
      { id: 'p1', name: '网店', total: 0, conversations: [] },
      { id: 'p0', name: '未选择文件夹', total: 1, conversations: [{ id: 'b' }] },
    ])
    expect(drawn.recent.map(({ id }) => id)).toEqual(['b'])
  })

  it('keeps the project pin and missing folder state when all its conversations are pinned', () => {
    const list = ready(
      [inFolder('a', '账本'), inFolder('b', '网店', { pinned: true }), inFolder('c', '网店', { pinned: true })],
      [project('p1', '账本', ['a']), { ...project('p2', '陶艺课', ['b', 'c']), pinned: true }],
    )
    const drawn = toToolConversations(list, 1, new Set(['b']))
    expect(drawn).toMatchObject({
      pinned: [{ id: 'b' }, { id: 'c' }],
      projects: [
        { id: 'p2', name: '陶艺课', pinned: true, missing: true, total: 0, conversations: [] },
        { id: 'p1', total: 1, conversations: [{ id: 'a' }] },
      ],
      recent: [{ id: 'a' }],
      hasMoreRecent: false,
    })
  })

  it('does not create empty placeholder groups for pinned conversations without a project', () => {
    const drawn = draw(ready([talk('a', { pinned: true }), inFolder('b', '网店', { pinned: true })], [project('p0', '', ['a'], true)]))
    expect(drawn.pinned.map(({ id }) => id)).toEqual(['a', 'b'])
    expect(drawn.projects).toEqual([])
    expect(drawn.recent).toEqual([])
  })

  it('never loses a conversation that no project claims', () => {
    const drawn = draw(ready([inFolder('new', '账本'), talk('b'), talk('c'), inFolder('old', '账本')], [project('p0', '', ['c'], true)]))
    expect(drawn.projects.map(({ id, conversations }) => [id, conversations.length])).toEqual([['folder:账本', 2], ['p0', 2]])
    expect(draw(ready([talk('b')])).projects).toMatchObject([{ name: '未选择文件夹', loose: true }])
  })

  it('leaves the conversations of a removed project out, except pinned ones, and still finds them by name', () => {
    const list = ready([inFolder('a', '网店'), inFolder('keep', '网店', { pinned: true }), talk('b')], [project('p0', '', ['b'], true)], ['a', 'keep'])
    const drawn = draw(list)
    expect(drawn.projects.map(({ id }) => id)).toEqual(['p0'])
    expect(drawn.recent.map(({ id }) => id)).toEqual(['b'])
    expect(drawn.pinned.map(({ id }) => id)).toEqual(['keep'])
    expect(searchConversations(list, '网店')).toHaveLength(2)
    expect(pickConversation(list, 'a')).toBe('keep')
  })

  it('puts pinned projects first and writes the name the customer gave everywhere', () => {
    const list = ready([inFolder('a', '账本'), inFolder('b', '网店'), inFolder('c', '网店', { pinned: true })], [project('p1', '账本', ['a']), { ...project('p2', '陶艺课', ['b', 'c']), pinned: true }])
    const drawn = draw(list)
    expect(drawn.projects.map(({ name, pinned }) => [name, pinned])).toEqual([['陶艺课', true], ['账本', false]])
    expect(drawn.projects[0]).toMatchObject({ total: 1, conversations: [{ id: 'b' }] })
    expect([...drawn.pinned, ...drawn.recent].map(({ projectName }) => projectName)).toEqual(['陶艺课', '账本', '陶艺课'])
    expect(searchConversations(list, '陶艺')).toHaveLength(2)
    expect(findProject({ codex: list }, 'c')?.projectId).toBe('p2')
    expect(findProject({ codex: list }, 'gone')).toBeUndefined()
  })

  it('says a folder is gone once sending in it was refused for that', () => {
    const list = ready([inFolder('a', '网店'), inFolder('b', '账本')], [project('p1', '网店', ['a']), project('p2', '账本', ['b'])])
    const drawn = toToolConversations(list, 50, new Set(['b']))
    expect(drawn.status === 'ready' && drawn.projects.map(({ missing }) => missing)).toEqual([false, true])
  })

  it('does not call a project missing for an old conversation once a newer one uses another folder', () => {
    const old = inFolder('old', '网店', { createdAt: '2026-01-01T00:00:00.000Z' })
    const moved = inFolder('moved', '网店（新）', { createdAt: '2026-01-02T00:00:00.000Z' })
    const missing = (conversations: ReadonlyArray<ChatConversationSummary>, ...strandedIds: string[]) => {
      const drawn = toToolConversations(ready(conversations, [project('p1', '网店', conversations.map(({ conversationId }) => conversationId))]), 50, new Set(strandedIds))
      return drawn.status === 'ready' && drawn.projects.map((each) => each.missing)
    }
    expect(missing([moved, old], 'old')).toEqual([false])
    expect(missing([moved, old], 'old', 'moved')).toEqual([true])
    // 同一个文件夹里晚建的，说明不了它还在。
    expect(missing([inFolder('later', '网店', { createdAt: '2026-01-02T00:00:00.000Z' }), old], 'old')).toEqual([true])
  })

  it('never calls the group without a folder missing, and knows which group a conversation is drawn in', () => {
    const list = ready([talk('a'), inFolder('b', '网店'), inFolder('c', '对账')], [project('p0', '未选择文件夹', ['a'], true), project('p1', '网店', ['b'])])
    const drawn = toToolConversations(list, 50, new Set(['a', 'c']))
    expect(drawn.status === 'ready' && drawn.projects.map(({ id, missing }) => [id, missing])).toEqual([['p0', false], ['p1', false], ['folder:对账', true]])
    const lists = { [list.conversations[0].providerId]: list, other: ready([], [project('p1', '网店', ['z'])]) }
    expect(list.conversations.map((summary) => findGroupId(lists, summary))).toEqual(['p0', 'p1', 'folder:对账'])
    // 只有真的项目能在原来的里面另选文件夹，几个工具里的对话都算。
    expect(['p0', 'p1', 'folder:对账'].map((id) => listProjectConversations(lists, id))).toEqual([[], ['b', 'z'], []])
  })

  it('marks what waits, runs or broke off, and not what the customer stopped', () => {
    const drawn = draw(ready([
      talk('asks', { hasPendingRequest: true, pendingRequestKind: 'question' }), talk('runs', { runState: 'running' }), talk('broke', { lastStopReason: 'network-disconnected' }), talk('stopped', { lastStopReason: 'user-stopped' }), talk('done'),
    ]))
    expect(drawn.recent.map(({ status }) => status)).toEqual(['waiting', 'running', 'failed', undefined, undefined])
  })

  it('hands a long list out a part at a time when ordered by time', () => {
    const list = ready(Array.from({ length: 5 }, (_, index) => talk(`t${index}`)))
    expect(draw(list, 3)).toMatchObject({ hasMoreRecent: true, recent: [{ id: 't0' }, { id: 't1' }, { id: 't2' }] })
    expect(draw(list, 5).hasMoreRecent).toBe(false)
  })

  it('offers the tools that work now, keeps the one on screen, and lights only what needs the customer or still runs', () => {
    const providers = [createFakeProvider('codex'), createFakeProvider('claude'), createFakeProvider('dsh', { availability: 'not-installed' }), createFakeProvider('grok', { availability: 'not-installed' })].map(toComposerProvider)
    const lists = { codex: ready([talk('a', { lastStopReason: 'network-disconnected' })]), claude: ready([talk('b', { runState: 'running' }), talk('c', { hasPendingRequest: true })]) }
    expect(toColumnTools(providers, lists, 'grok').map(({ id, status }) => [id, status])).toEqual([['codex', undefined], ['claude', 'waiting'], ['grok', undefined]])
  })

  it('marks an answer nobody saw and one open in the original app only when the main process is sure', () => {
    const known = (conversationId: string, change: Partial<ChatConversationStatus>): [string, ChatConversationStatus] => [conversationId, { conversationId, readSessionId: 's', providerId: 'codex', nativeState: 'unknown', canOpenInNativeApp: false, readAt: null, answeredAt: null, unread: false, ...change }]
    const statuses = new Map([known('new', { unread: true }), known('unsure', { unread: null }), known('native', { nativeState: 'open' }), known('closed', { nativeState: 'closed' })])
    const list = ready(['new', 'unsure', 'native', 'closed', 'unlisted'].map((id) => talk(id)))
    const drawn = toToolConversations(list, 50, new Set(), statuses)
    expect(drawn.status === 'ready' && drawn.recent.map(({ id, unread, openInNativeApp }) => [id, unread, openInNativeApp])).toEqual([['new', true, false], ['unsure', false, false], ['native', false, true], ['closed', false, false], ['unlisted', false, false]])
    expect(searchConversations(list, 'new', statuses)).toMatchObject([{ id: 'new', unread: true }])
  })

  it('lights a tool for an answer nobody saw, but not for one the customer cannot find in its column', () => {
    const providers = [createFakeProvider('codex'), createFakeProvider('claude')].map(toComposerProvider)
    const unread = { readSessionId: 's', providerId: 'claude', nativeState: 'unknown', canOpenInNativeApp: false, readAt: null, answeredAt: '', unread: true } as const
    const statuses = new Map([['b', { ...unread, conversationId: 'b' }]])
    const claude = ready([talk('b', { providerId: 'claude' })])
    const marked = (lists: ToolListsState) => toColumnTools(providers, lists, 'codex', statuses).map((tool) => tool.unread)
    expect(marked({ claude })).toEqual([false, true])
    expect(marked({ claude: { ...claude, removedIds: new Set(['b']) } })).toEqual([false, false])
  })

  it('finds conversations by name or by project, and says so while the list is still being read', () => {
    const list = ready([talk('修改 Logo'), inFolder('首页', '陶艺课网站'), talk('别的')])
    expect(searchConversations(list, ' logo ')).toMatchObject([{ id: '修改 Logo' }])
    expect(searchConversations(list, '陶艺')).toMatchObject([{ id: '首页' }])
    expect(searchConversations({ ...list, status: 'loading' }, '陶艺')).toBe('searching')
  })

  it('goes back to the conversation seen last in a tool, or to its latest one', () => {
    const list = ready([talk('a'), talk('b')])
    expect(pickConversation(list, 'b')).toBe('b')
    expect(pickConversation(list, 'gone')).toBe('a')
    expect(pickConversation(ready([]), 'b')).toBeUndefined()
    expect(pickConversation(undefined, undefined)).toBeUndefined()
    expect(findSummary({ codex: list }, 'b')?.conversationId).toBe('b')
    expect(findSummary(undefined, 'b')).toBeUndefined()
  })
})

describe('the original app of a tool', () => {
  const snapshotOf = (tools: Record<string, unknown>) => ({ accountLabel: '', tools: Object.entries(tools).map(([id, status]) => ({ id, status })) }) as unknown as AgentsSnapshot
  const installed = { kind: 'installed', version: null, updateVersion: null }

  it('prefers the desktop app and falls back to the command line one', () => {
    expect(findNativeTool(snapshotOf({ codex: installed, 'codex-desktop': installed }), 'codex')).toBe('codex-desktop')
    expect(findNativeTool(snapshotOf({ codex: installed, 'codex-desktop': { kind: 'not-installed' } }), 'codex')).toBe('codex')
    expect(findNativeTool(snapshotOf({ claude: { kind: 'failed', task: 'update', installed: true } }), 'claude')).toBe('claude')
  })

  it('offers nothing when it is not installed, not known yet, or the tool has no app of its own', () => {
    expect(findNativeTool(snapshotOf({ codex: { kind: 'not-installed' }, 'codex-desktop': { kind: 'checking' } }), 'codex')).toBeUndefined()
    expect(findNativeTool(snapshotOf({ claude: { kind: 'failed', task: 'install' } }), 'claude')).toBeUndefined()
    expect(findNativeTool(snapshotOf({ deepseek: installed }), 'dsh')).toBeUndefined()
    expect(findNativeTool(null, 'codex')).toBeUndefined()
  })
})
