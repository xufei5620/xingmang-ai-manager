import { describe, expect, it, vi } from 'vitest'
import { applyChatProjectUpdate, buildChatProjectPage, groupChatProjects, type ChatProjectPreference } from '../../../core/chat-contract'
import { uiErr, uiOk, type ChatBridgeService, type ChatConversationDetail, type ChatDomainEvent } from '../../../core/index'
import { createFakeBridge, createFakeConversation, settle } from '../fake-bridge'
import { createToolLists } from './tool-lists'

function talk(id: string, minute: number, folder?: string, change: Partial<ChatConversationDetail> = {}): ChatConversationDetail {
  return createFakeConversation(id, {
    title: id,
    updatedAt: new Date(Date.UTC(2026, 11, 28, 8, minute)).toISOString(),
    projectFolder: folder === undefined ? { folderId: `w-${id}`, displayName: '默认工作区', isDefaultWorkspace: true } : { folderId: `f-${id}`, displayName: folder, isDefaultWorkspace: false },
    ...change,
  })
}

function open(talks: ReadonlyArray<ChatConversationDetail>, chat: Partial<ChatBridgeService> = {}) {
  const stored = new Map(talks.map((detail) => [detail.conversationId, detail]))
  /** 主程序已经读出了这一页，还没交到界面手里的时候。 */
  const hooks: { onceRead?: () => void | Promise<void> } = {}
  const listConversations = vi.fn<ChatBridgeService['listConversations']>(async ({ providerId, cursor, limit = 50 } = {}) => {
    const mine = [...stored.values()].filter((detail) => detail.providerId === providerId)
    const start = cursor === undefined ? 0 : mine.findIndex(({ conversationId }) => conversationId === cursor) + 1
    if (cursor !== undefined && start === 0) return uiErr('INVALID_INPUT', '')
    const items = mine.slice(start, start + limit)
    const hasMore = start + items.length < mine.length
    const { onceRead } = hooks
    hooks.onceRead = undefined
    await onceRead?.()
    return uiOk({ items, hasMore, nextCursor: hasMore ? items.at(-1)?.conversationId ?? null : null })
  })
  const settings: Record<string, ChatProjectPreference> = {}
  const projectIdOf = ({ projectFolder: { isDefaultWorkspace, folderId, displayName } }: Pick<ChatConversationDetail, 'projectFolder'>) => isDefaultWorkspace ? 'loose' : `p-${folderId.includes('/') ? folderId : displayName}`
  const parentNameOf = (_id: string, { projectFolder }: Pick<ChatConversationDetail, 'projectFolder'>) => projectFolder.folderId.split('/').at(-2)
  const listProjects = vi.fn<ChatBridgeService['listProjects']>(async (input = {}) => {
    const page = buildChatProjectPage([...stored.values()], input, projectIdOf, settings, parentNameOf)
    return page ? uiOk(page) : uiErr('INVALID_INPUT', '')
  })
  const updateProject = vi.fn<ChatBridgeService['updateProject']>(async (input) => {
    const members = groupChatProjects([...stored.values()], projectIdOf, settings).get(input.projectId) ?? []
    return applyChatProjectUpdate(settings, members, input) ? uiOk({ updated: true }) : uiErr('INVALID_INPUT', '')
  })
  const fake = createFakeBridge({ chat: { listConversations, listProjects, updateProject, ...chat } })
  const lists = createToolLists(fake.bridge.chat)
  const stop = lists.connect()
  const emit = (event: Omit<Extract<ChatDomainEvent, { type: 'conversation-created' | 'conversation-updated' }>, 'sessionRevision'> | Omit<Extract<ChatDomainEvent, { type: 'conversation-removed' }>, 'sessionRevision'>) => fake.emit.chat({ ...event, sessionRevision: 1 } as ChatDomainEvent)
  const put = (detail: ChatConversationDetail) => {
    stored.set(detail.conversationId, detail)
    emit({ type: 'conversation-updated', conversation: detail })
  }
  const create = (detail: ChatConversationDetail) => {
    stored.set(detail.conversationId, detail)
    emit({ type: 'conversation-created', conversation: detail })
  }
  const reset = () => fake.emit.chat({ type: 'account-scope-reset', sessionRevision: 2, lease: { siteId: 'xm', userId: 7, sessionRevision: 2 } } as ChatDomainEvent)
  const ids = (toolId = 'codex') => lists.getState()[toolId]?.conversations.map(({ conversationId }) => conversationId)
  const removed = (toolId = 'codex') => [...lists.getState()[toolId]?.removedIds ?? []]
  return { lists, hooks, listConversations, listProjects, stored, emit, put, create, reset, stop, ids, removed }
}

describe('the conversations of each AI tool', () => {
  it('reads every page of one tool, newest first, and leaves the other tools alone', async () => {
    const many = Array.from({ length: 450 }, (_, index) => talk(`t${index}`, -index))
    const { lists, listConversations, ids } = open([...many, talk('other', 1, undefined, { providerId: 'claude' })])
    lists.load('codex')
    expect(lists.getState().codex?.status).toBe('loading')
    await settle()
    expect(ids()).toHaveLength(450)
    expect(ids()?.slice(0, 2)).toEqual(['t0', 't1'])
    expect(listConversations).toHaveBeenCalledTimes(3)
    expect(lists.getState().claude).toBeUndefined()
    lists.load('codex')
    await settle()
    expect(listConversations).toHaveBeenCalledTimes(3)
  })

  it('starts over when the conversation the next page counts from was removed meanwhile', async () => {
    const many = Array.from({ length: 250 }, (_, index) => talk(`t${index}`, -index))
    const { lists, hooks, stored, ids } = open(many)
    hooks.onceRead = () => void stored.delete('t199')
    lists.load('codex')
    await settle()
    expect(lists.getState().codex?.status).toBe('ready')
    expect(ids()).toHaveLength(249)
  })

  const day = (index: number, folder: string) => talk(`t${index}`, -index, folder)
  /** 前 199 个项目各一条，后面依次是甲一条、乙几条、甲一条。 */
  const crowded = (middle = 2) => [...Array.from({ length: 199 }, (_, index) => day(index, `项目${index}`)), day(199, '甲'), ...Array.from({ length: middle }, (_, index) => day(200 + index, '乙')), day(200 + middle, '甲')]

  it('reads projects and conversations again together when one was removed between two pages of either', async () => {
    for (const which of ['listProjects', 'listConversations'] as const) {
      for (const told of [true, false]) {
        const opened = open(crowded())
        const { lists, stored, emit, removed } = opened
        const original = opened[which].getMockImplementation() as (input: unknown) => Promise<unknown>
        opened[which].mockImplementationOnce(async (input: unknown) => {
          const page = await original(input)
          stored.delete('t199')
          if (told) emit({ type: 'conversation-removed', conversationId: 't199' })
          return page as never
        })
        lists.load('codex')
        await settle()
        const { conversations = [], projects = [] } = lists.getState().codex ?? {}
        expect(projects).toHaveLength(201)
        expect(projects.find(({ displayName }) => displayName === '乙')?.conversationIds).toEqual(['t200', 't201'])
        expect(new Set(conversations.map(({ conversationId }) => conversationId)).size).toBe(202)
        expect(conversations).toHaveLength(202)
        expect(removed()).toEqual([])
      }
    }
  })

  it('keeps a large project listed when another one moves behind it between two pages', async () => {
    const { lists, stored, listProjects, removed, ids } = open(crowded(1799))
    const original = listProjects.getMockImplementation() as (input: unknown) => Promise<unknown>
    listProjects.mockImplementationOnce(async (input: unknown) => {
      const page = await original(input)
      stored.delete('t199')
      return page as never
    })
    lists.load('codex')
    await vi.waitFor(() => expect(lists.getState().codex?.status).toBe('ready'))
    expect([ids().length, new Set(ids()).size, removed().length, lists.getState().codex?.projects.length]).toEqual([1999, 1999, 0, 201])
  })

  it('misses nothing when the last one of a page moves elsewhere before the next page is read', async () => {
    const many = Array.from({ length: 650 }, (_, index) => talk(`t${index}`, -index, '网店'))
    const { lists, hooks, stored, ids } = open(many)
    hooks.onceRead = () => {
      const last = many[199]
      stored.delete('t199')
      stored.set('t199', last)
    }
    lists.load('codex')
    await vi.waitFor(() => expect(ids()).toHaveLength(650))
  })

  it('keeps removed projects aside in a list of many pages', async () => {
    const { lists, removed } = open(crowded())
    lists.load('codex')
    await settle()
    await lists.updateProject({ projectId: 'p-乙', action: 'remove', providerId: 'codex' })
    expect(removed()).toEqual(['t200', 't201'])
    lists.reload('codex')
    await settle()
    expect(removed()).toEqual(['t200', 't201'])
  })

  it('believes what happened while reading over the copy that comes back', async () => {
    let release: () => void = () => undefined
    const { lists, hooks, put, emit, stored } = open([talk('a', 1), talk('b', 2)])
    hooks.onceRead = () => new Promise((resolve) => { release = resolve })
    lists.load('codex')
    await settle()
    put(talk('a', 9, undefined, { title: '改过名' }))
    stored.delete('b')
    emit({ type: 'conversation-removed', conversationId: 'b' })
    release()
    await settle()
    expect(lists.getState().codex?.conversations.map(({ title }) => title)).toEqual(['改过名'])
  })

  it('puts a new conversation in only once it is known which project it belongs to', async () => {
    const { lists, put, ids, listProjects } = open([talk('a', 1, '网店')])
    lists.load('codex')
    await settle()
    const seen: unknown[] = []
    lists.subscribe(() => seen.push(ids()))
    put(talk('new', 5, '账本'))
    expect(ids()).toEqual(['a'])
    await settle()
    expect(seen).toEqual([['new', 'a']])
    expect(lists.getState().codex?.projects.map(({ displayName }) => displayName)).toEqual(['账本', '网店'])
    // 认得的那条再变，不用重读归组。
    const calls = listProjects.mock.calls.length
    put(talk('new', 6, '账本', { title: '改名' }))
    expect(lists.getState().codex?.conversations[0]?.title).toBe('改名')
    expect(listProjects).toHaveBeenCalledTimes(calls)
  })

  it('names the folder above in both projects as soon as a second one of the same name appears', async () => {
    const inFolder = (id: string, minute: number, parent: string) => talk(id, minute, '进货表整理', { projectFolder: { folderId: `${parent}/进货表整理`, displayName: '进货表整理', isDefaultWorkspace: false } })
    const { lists, create, listConversations } = open([inFolder('a', 1, '网店')])
    const parents = () => lists.getState().codex?.projects.map(({ displayName, parentName }) => [displayName, parentName])
    lists.load('codex')
    await settle()
    expect(parents()).toEqual([['进货表整理', undefined]])
    create(inFolder('b', 2, '归档'))
    await settle()
    expect(parents()).toEqual([['进货表整理', '归档'], ['进货表整理', '网店']])
    expect(listConversations).toHaveBeenCalledTimes(1)
  })

  it('still lists a new conversation when the projects cannot be read again', async () => {
    const { lists, put, ids, listProjects } = open([talk('a', 1)])
    lists.load('codex')
    await settle()
    listProjects.mockResolvedValueOnce(uiErr('UNSUPPORTED', ''))
    put(talk('new', 5, '账本'))
    await settle()
    expect(ids()).toEqual(['new', 'a'])
  })

  it('sets a removed project aside until something new is started in it', async () => {
    const { lists, put, create, removed, listProjects } = open([talk('a', 1, '网店'), talk('b', 2, '网店'), talk('c', 3, '账本')])
    lists.load('codex')
    await settle()
    expect(removed()).toEqual([])
    await expect(lists.updateProject({ projectId: 'p-网店', action: 'remove', providerId: 'codex' })).resolves.toMatchObject({ ok: true })
    expect(removed()).toEqual(['b', 'a'])
    // 从历史对话里接着聊旧的那条，不算新的，也不用每次都重读。
    const calls = listProjects.mock.calls.length
    put(talk('a', 5, '网店'))
    await settle()
    expect(removed()).toEqual(['b', 'a'])
    expect(listProjects).toHaveBeenCalledTimes(calls)
    create(talk('d', 6, '网店'))
    await settle()
    expect(removed()).toEqual([])
  })

  it('does not take a conversation started while reading for one of a removed project', async () => {
    let release: () => void = () => undefined
    const { lists, hooks, create, ids, removed } = open([talk('a', 1, '网店')])
    hooks.onceRead = () => new Promise((resolve) => { release = resolve })
    lists.load('codex')
    await settle()
    create(talk('new', 5, '账本'))
    release()
    await settle()
    expect(ids()).toEqual(['new', 'a'])
    expect(removed()).toEqual([])
    expect(lists.getState().codex?.projects.map(({ displayName }) => displayName)).toEqual(['账本', '网店'])
  })

  it('shows a new project name in every tool, a pin only in its own, and says what was refused', async () => {
    const { lists } = open([talk('a', 1, '网店'), talk('b', 2, '网店', { providerId: 'claude' })])
    lists.load('codex')
    lists.load('claude')
    await settle()
    await lists.updateProject({ projectId: 'p-网店', action: 'rename', displayName: '陶艺课' })
    await lists.updateProject({ projectId: 'p-网店', action: 'pin', providerId: 'codex', pinned: true })
    const shown = () => ['codex', 'claude'].map((toolId) => lists.getState()[toolId]?.projects.map(({ displayName, pinned }) => [displayName, pinned]))
    expect(shown()).toEqual([[['陶艺课', true]], [['陶艺课', false]]])
    await expect(lists.updateProject({ projectId: 'p-网店', action: 'rename', displayName: 'a/b' })).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    await lists.updateProject({ projectId: 'p-网店', action: 'rename', displayName: null })
    expect(shown()).toEqual([[['网店', true]], [['网店', false]]])
  })

  it('says when reading failed, reads again on request, and never empties a list that was there', async () => {
    const { lists, listConversations, ids, reset } = open([talk('a', 1)])
    listConversations.mockRejectedValueOnce(new Error('closed'))
    lists.load('codex')
    await settle()
    expect(lists.getState().codex?.status).toBe('failed')
    lists.reload('codex')
    expect(lists.getState().codex?.status).toBe('loading')
    await settle()
    expect(ids()).toEqual(['a'])
    listConversations.mockResolvedValueOnce(uiErr('CONVERSATION_RECORDS_UNREADABLE', '打不开'))
    reset()
    await settle()
    expect(lists.getState().codex).toMatchObject({ status: 'ready', conversations: [{ conversationId: 'a' }], problem: '打不开' })
    lists.reload('codex')
    await settle()
    expect(lists.getState().codex?.problem).toBeUndefined()
  })

  it('waits for the new session instead of calling a switch a failure, then reads again', async () => {
    const { lists, listProjects, reset, ids } = open([talk('a', 1)])
    listProjects.mockResolvedValueOnce(uiErr('ACCOUNT_SWITCHED', ''))
    lists.load('codex')
    await settle()
    expect(lists.getState().codex?.status).toBe('loading')
    reset()
    await settle()
    expect(ids()).toEqual(['a'])
  })

  it('stops listening once it is put away', async () => {
    const { lists, put, stop, ids } = open([talk('a', 1)])
    lists.load('codex')
    await settle()
    stop()
    put(talk('b', 2))
    await settle()
    expect(ids()).toEqual(['a'])
  })
})
