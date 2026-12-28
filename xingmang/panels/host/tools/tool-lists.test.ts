import { describe, expect, it, vi } from 'vitest'
import { buildChatProjectPage } from '../../../core/chat-contract'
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
  const listProjects = vi.fn<ChatBridgeService['listProjects']>(async (input = {}) => {
    const page = buildChatProjectPage([...stored.values()], input, ({ projectFolder }) => projectFolder.isDefaultWorkspace ? 'loose' : `p-${projectFolder.displayName}`)
    return page ? uiOk(page) : uiErr('INVALID_INPUT', '')
  })
  const fake = createFakeBridge({ chat: { listConversations, listProjects, ...chat } })
  const lists = createToolLists(fake.bridge.chat)
  const stop = lists.connect()
  const emit = (event: Omit<Extract<ChatDomainEvent, { type: 'conversation-updated' }>, 'sessionRevision'> | Omit<Extract<ChatDomainEvent, { type: 'conversation-removed' }>, 'sessionRevision'>) => fake.emit.chat({ ...event, sessionRevision: 1 } as ChatDomainEvent)
  const put = (detail: ChatConversationDetail) => {
    stored.set(detail.conversationId, detail)
    emit({ type: 'conversation-updated', conversation: detail })
  }
  const reset = () => fake.emit.chat({ type: 'account-scope-reset', sessionRevision: 2, lease: { siteId: 'xm', userId: 7, sessionRevision: 2 } } as ChatDomainEvent)
  const ids = (toolId = 'codex') => lists.getState()[toolId]?.conversations.map(({ conversationId }) => conversationId)
  return { lists, hooks, listConversations, listProjects, stored, emit, put, reset, stop, ids }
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

  it('still lists a new conversation when the projects cannot be read again', async () => {
    const { lists, put, ids, listProjects } = open([talk('a', 1)])
    lists.load('codex')
    await settle()
    listProjects.mockResolvedValueOnce(uiErr('UNSUPPORTED', ''))
    put(talk('new', 5, '账本'))
    await settle()
    expect(ids()).toEqual(['new', 'a'])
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
    listConversations.mockResolvedValueOnce(uiErr('CONVERSATION_RECORDS_UNREADABLE', ''))
    reset()
    await settle()
    expect(lists.getState().codex).toMatchObject({ status: 'ready', conversations: [{ conversationId: 'a' }] })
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
