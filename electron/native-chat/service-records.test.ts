import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessageRecord } from '../ui-bridge/core/chat-contract'
import { nativeChatIndexLimits } from './service-index'
import { decodeNativeChatIndex, encodeNativeChatIndex } from './service-index-codec'
import { tidyNativeChatIndex } from './service-index-tidy'
import type { ChatSendReceipt } from './service-model'
import { createNativeChatQuestionLog } from './service-question-log'
import type { NativeChatHistory } from './service-rooms'
import { take } from './service-scope'
import { customerTitle, previewOf, titleOf } from './service-text'
import { account, cleanUpServices, fixture } from './service.test-support'

afterEach(cleanUpServices)

const answer = { defaultScript: { deltas: ['好的'], completionText: '好的' } }

function said(turn: number, role: 'user' | 'assistant', extra: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  const createdAt = `2026-01-01T10:${String(turn).padStart(2, '0')}:0${role === 'user' ? 0 : 5}.000Z`
  return { messageId: `t${turn}-${role}`, turnId: `t${turn}`, role, content: `${role} ${turn}`, createdAt, status: 'completed', ...extra }
}

/** A tool's own record of a conversation, handed out the way the real reader does it. */
function record(messages: readonly ChatMessageRecord[]) {
  return vi.fn<NativeChatHistory>(async (_lease, { beforeMessageId, limit = 50 }) => {
    const end = beforeMessageId ? messages.findIndex(message => message.messageId === beforeMessageId) : messages.length
    const start = Math.max(0, end - limit)
    const page = messages.slice(start, end) as never
    return {
      ok: true, data: {
        messages: page, hasEarlier: start > 0, nextBeforeMessageId: start > 0 ? messages[start].messageId : null,
        incomplete: false, title: null, modelId: null, updatedAt: null,
      },
    }
  })
}

describe('conversations after a restart', () => {
  it('lists them without starting anything, reads one back page by page and continues it', async () => {
    const f = fixture(answer)
    const id = await f.create()
    await f.send(id)
    await f.idle()
    await f.chat.dispose()
    const history = record([1, 2, 3].flatMap(turn => [said(turn, 'user'), said(turn, 'assistant')]))
    const again = f.build({ history })
    expect(take(await again.listConversations()).items).toMatchObject([
      { conversationId: id, title: '只作为模拟消息，不能进索引', lastMessagePreview: '好的', runState: 'idle', pinned: false },
    ])
    expect(history).not.toHaveBeenCalled()
    const newest = take(await again.getConversation({ conversationId: id, limit: 3 }))
    expect(newest.messages.map(message => message.messageId)).toEqual(['t2-assistant', 't3-user', 't3-assistant'])
    expect(newest.historyPagination).toEqual({ hasEarlier: true, nextBeforeMessageId: 't2-assistant' })
    const earlier = take(await again.getConversation({ conversationId: id, limit: 3, beforeMessageId: 't2-assistant' }))
    expect(earlier.messages.map(message => message.messageId)).toEqual(['t1-user', 't1-assistant', 't2-user'])
    expect(earlier.historyPagination).toEqual({ hasEarlier: false, nextBeforeMessageId: null })
    take(await again.getConversation({ conversationId: id }))
    expect(history).toHaveBeenCalledTimes(2)
    expect(history).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ providerId: 'codex', nativeSessionId: 'native-' + id }))
    take(await again.sendMessage(f.input(id, 'second')))
    await vi.waitFor(() => expect(again.getActiveTurnCount()).toBe(0))
    expect(take(await again.getConversation({ conversationId: id })).messages.map(message => message.content))
      .toEqual(['user 1', 'assistant 1', 'user 2', 'assistant 2', 'user 3', 'assistant 3', '只作为模拟消息，不能进索引', '好的'])
    expect(f.resumedIds.at(-1)).toBe('native-' + id)
  })

  it('shows a long new turn once, however many pages of the record it fills', async () => {
    const f = fixture(answer)
    const id = await f.create()
    await f.send(id)
    await f.idle()
    await f.chat.dispose()
    const now = new Date(Date.now() + 60_000).toISOString()
    const later = Array.from({ length: 7 }, (_, step) => said(9, 'assistant', { messageId: 'native-step-' + step, createdAt: now }))
    const history = record([said(1, 'user'), said(1, 'assistant'), said(9, 'user', { createdAt: now }), ...later])
    const again = f.build({ history })
    take(await again.sendMessage(f.input(id, 'second')))
    await vi.waitFor(() => expect(again.getActiveTurnCount()).toBe(0))
    const shown: string[] = []
    let before: string | undefined
    do {
      const { messages, historyPagination } = take(await again.getConversation({ conversationId: id, limit: 3, ...(before ? { beforeMessageId: before } : {}) }))
      expect(messages.length).toBeGreaterThan(0)
      shown.unshift(...messages.map(({ content }) => content))
      before = historyPagination?.nextBeforeMessageId ?? undefined
    } while (before)
    expect(shown).toEqual(['user 1', 'assistant 1', '只作为模拟消息，不能进索引', '好的'])
  })

  it('stops a slow reader, and waits until it is gone, before the account changes', async () => {
    const f = fixture(answer)
    const id = await f.create()
    await f.send(id)
    await f.idle()
    await f.chat.dispose()
    let closed = false
    const history = vi.fn<NativeChatHistory>((_lease, { signal }) => new Promise(resolve => {
      signal!.addEventListener('abort', () => setTimeout(() => {
        closed = true
        resolve({ ok: false, error: { code: 'CONVERSATION_READ_FAILED', chatErrorCode: 'CONVERSATION_READ_FAILED', customerMessage: '读取失败', retryable: true } })
      }, 20))
    }))
    const again = f.build({ history })
    const opened = again.getConversation({ conversationId: id })
    await vi.waitFor(() => expect(history).toHaveBeenCalledOnce())
    await again.quiesce()
    expect(closed).toBe(true)
    expect(await opened).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(history).toHaveBeenCalledOnce()
  })

  it('opens empty and goes on when the app was closed before the tool confirmed the first message', async () => {
    const f = fixture(answer)
    const id = await f.create()
    const { requestId, digest } = { requestId: 'lost', digest: 'b'.repeat(64) }
    await f.store.update(account, draft => {
      Object.assign(draft.conversations[0], {
        nativeSessionId: 'never-kept', activeTurnId: 'lost-turn',
        receipts: [{ requestId, digest, turnId: 'lost-turn', userMessageId: 'lost-message', status: 'pending' }],
      })
    })
    const history = record([])
    const again = f.build({ history })
    const opened = take(await again.getConversation({ conversationId: id }))
    expect(opened).toMatchObject({ messages: [], runState: 'idle', lastStopReason: 'app-restarted' })
    expect(history).not.toHaveBeenCalled()
    take(await again.sendMessage(f.input(id, 'second')))
    await vi.waitFor(() => expect(again.getActiveTurnCount()).toBe(0))
    expect(f.resumedIds).not.toContain('never-kept')
    const [saved] = (await f.store.read(account)).conversations
    expect(saved.receipts).toMatchObject([{ requestId, status: 'interrupted' }, { status: 'accepted' }])
  })

  it('is all still there when the same customer signs in again after the sign-in ran out', async () => {
    const approval = { approvalId: 'a', toolName: 'bash', summary: '查看状态', arguments: { command: 'git status' }, allowedDecisions: ['allow-once', 'deny'] as const }
    const previous = [said(1, 'user'), said(1, 'assistant')]
    const history = record(previous)
    const f = fixture({ defaultScript: { requireApproval: approval } }, { history })
    const id = await f.create()
    const sent = take(await f.send(id))
    if (!sent.accepted) throw new Error('Expected an accepted turn')
    await f.switchTo(null)
    expect(await f.chat.listConversations()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    await f.switchTo({ ...account, sessionRevision: 9 })
    expect(take(await f.chat.listConversations()).items).toMatchObject([{ conversationId: id, runState: 'idle' }])
    const reopened = await f.read(id)
    expect(reopened).toMatchObject({ activeTurnId: null, pendingRequest: null, lastStopReason: 'user-stopped' })
    expect(reopened.messages).toEqual([...previous, {
      messageId: sent.turnId + '-end', turnId: sent.turnId, role: 'system', content: '',
      createdAt: reopened.updatedAt, status: 'stopped', stopReason: 'user-stopped', historyMissing: true,
      hasProgress: true, requestSent: true,
    }])
    expect(await f.send(id, 'second')).toMatchObject({ ok: true })
  })

  it('does not show a message twice if it was sent before the older ones were read', async () => {
    const f = fixture(answer)
    const id = await f.create()
    await f.send(id)
    await f.idle()
    await f.chat.dispose()
    const old = [said(1, 'user'), said(1, 'assistant')]
    const messages = [...old]
    const again = f.build({ history: record(messages) })
    take(await again.sendMessage(f.input(id, 'second')))
    await vi.waitFor(() => expect(again.getActiveTurnCount()).toBe(0))
    // By now the tool has recorded the new turn too, with whole seconds only.
    const second = new Date().toISOString().slice(0, 19) + '.000Z'
    messages.push({ ...said(2, 'user'), createdAt: second }, { ...said(2, 'assistant'), createdAt: second })
    expect(take(await again.getConversation({ conversationId: id })).messages.map(message => message.content))
      .toEqual(['user 1', 'assistant 1', '只作为模拟消息，不能进索引', '好的'])
  })

  it('says why the last turn ended and whether something may have been charged', async () => {
    const f = fixture()
    const id = await f.create()
    await f.send(id)
    await f.idle()
    await f.store.update(account, draft => {
      const [item] = draft.conversations
      item.activeTurnId = item.receipts[0].turnId
    })
    await f.chat.dispose()
    const again = f.build({ history: record([said(1, 'user'), said(1, 'assistant', { status: 'stopped' })]) })
    expect(take(await again.listConversations()).items[0]).toMatchObject({
      activeTurnId: null, runState: 'idle', lastStopReason: 'app-restarted', lastStopHasProgress: true, lastStopRequestSent: true,
    })
    expect(take(await again.getConversation({ conversationId: id })).messages.at(-1)).toMatchObject({
      status: 'stopped', stopReason: 'app-restarted', hasProgress: true, requestSent: true,
    })
  })

  it('passes on why a conversation cannot be read, and tries again when asked', async () => {
    const f = fixture(answer)
    const id = await f.create()
    await f.send(id)
    await f.idle()
    await f.chat.dispose()
    const history = record([said(1, 'user')])
    const customerMessage = '这段对话过长，暂时打不开。'
    history.mockResolvedValueOnce({
      ok: false, error: { code: 'CONVERSATION_READ_FAILED', chatErrorCode: 'CONVERSATION_READ_FAILED', customerMessage, retryable: false } as never,
    })
    const again = f.build({ history })
    expect(await again.getConversation({ conversationId: id })).toMatchObject({ ok: false, error: { code: 'CONVERSATION_READ_FAILED', customerMessage } })
    expect(take(await again.listConversations()).items).toHaveLength(1)
    expect(take(await again.getConversation({ conversationId: id })).messages).toHaveLength(1)
  })

  it('lets the customer use the same choice of a folder again if a conversation could not be created', async () => {
    const f = fixture(answer)
    const project = path.join(f.root, 'mine')
    mkdirSync(project)
    const chat = f.build({ chooseFolder: async () => project })
    const { folder } = take(await chat.selectProjectFolder())
    const input = { providerId: 'codex', permissionMode: 'ask', projectFolderId: folder!.folderId } as const
    const update = vi.spyOn(f.store, 'update').mockRejectedValueOnce(new Error('disk'))
    expect(await chat.createConversation(input)).toMatchObject({ ok: false })
    expect(update).toHaveBeenCalledOnce()
    expect(await chat.createConversation({ ...input, modelId: 'nobody-has-this' })).toMatchObject({ ok: false, error: { code: 'MODEL_UNAVAILABLE' } })
    const { conversationId } = take(await chat.createConversation(input))
    take(await chat.sendMessage(f.input(conversationId)))
    // Still good for one conversation only.
    expect(await chat.createConversation(input)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  })

  it('opens the same folder again, but not another one in its place, and says so if it is gone', async () => {
    const f = fixture(answer)
    const project = path.join(f.root, 'mine')
    mkdirSync(project)
    const options = { chooseFolder: async () => project, rememberFolders: true }
    const first = f.build(options)
    const { folder } = take(await first.selectProjectFolder())
    const { conversationId } = take(await first.createConversation({ providerId: 'codex', permissionMode: 'ask', projectFolderId: folder!.folderId }))
    take(await first.sendMessage(f.input(conversationId, 'one')))
    await vi.waitFor(() => expect(first.getActiveTurnCount()).toBe(0))
    await first.dispose()
    // Without being told to remember, only a new choice opens it.
    const careful = f.build({ ...options, rememberFolders: false })
    expect(await careful.sendMessage(f.input(conversationId, 'two'))).toMatchObject({
      ok: false, error: { code: 'PROJECT_FOLDER_NOT_FOUND', customerMessage: '请重新选择这段对话的工作文件夹，再继续。' },
    })
    await careful.dispose()
    const second = f.build(options)
    expect(await second.sendMessage(f.input(conversationId, 'two'))).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(second.getActiveTurnCount()).toBe(0))
    await second.dispose()
    renameSync(project, project + '-moved')
    const third = f.build(options)
    expect(await third.sendMessage(f.input(conversationId, 'three'))).toMatchObject({
      ok: false, error: { code: 'PROJECT_FOLDER_NOT_FOUND', customerMessage: expect.stringContaining('找不到') },
    })
    mkdirSync(project)
    expect(await third.sendMessage(f.input(conversationId, 'three'))).toMatchObject({
      ok: false, error: { code: 'PROJECT_FOLDER_NOT_FOUND', customerMessage: expect.stringContaining('重新选择') },
    })
  })
})

describe('the conversation list', () => {
  it('names a conversation after its first message until the customer does', async () => {
    const f = fixture(answer)
    const id = await f.create()
    expect((await f.read(id)).title).toBe('新对话')
    await f.send(id)
    await f.idle()
    expect((await f.read(id)).title).toBe('只作为模拟消息，不能进索引')
    expect(take(await f.chat.updateConversation({ conversationId: id, title: ' 我的网站 ', pinned: true }))).toMatchObject({ title: '我的网站', pinned: true })
    await f.send(id, 'second')
    await f.idle()
    expect((await f.read(id)).title).toBe('我的网站')
    const newer = await f.create()
    expect(take(await f.chat.listConversations()).items.map(item => item.conversationId)).toEqual([id, newer])
    for (const title of ['', '  ', 'a'.repeat(61), 'sk-1234567890abcdefghijklmn', 'a\nb']) {
      expect(await f.chat.updateConversation({ conversationId: id, title })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
  })

  it('removes a conversation from the list only, and never while it is answering', async () => {
    const f = fixture({ defaultScript: { delayMs: 60_000 } })
    const id = await f.create()
    const sending = f.send(id)
    await vi.waitFor(() => expect(f.chat.getActiveTurnCount()).toBe(1))
    expect(await f.chat.removeConversation({ conversationId: id })).toMatchObject({ ok: false, error: { code: 'TURN_ALREADY_RUNNING' } })
    await f.chat.stopTurn({ conversationId: id })
    await sending
    await f.idle()
    take(await f.chat.removeConversation({ conversationId: id }))
    expect(f.events.at(-1)).toMatchObject({ type: 'conversation-removed', conversationId: id })
    expect(take(await f.chat.listConversations()).items).toEqual([])
    expect(await f.chat.getConversation({ conversationId: id })).toMatchObject({ ok: false, error: { code: 'CONVERSATION_NOT_FOUND' } })
    expect(await f.send(id)).toMatchObject({ ok: false, error: { code: 'CONVERSATION_NOT_FOUND' } })
  })

  it('can create, rename and send with a damaged backup and keeps both conversations on restart', async () => {
    const f = fixture(answer)
    const first = await f.create()
    const backup = path.join(f.root, 'native-chat', 'v1', 'xm', 'user-314', 'index.json.bak')
    writeFileSync(backup, '{broken')
    const conversationId = await f.create()
    writeFileSync(backup, '')
    take(await f.chat.updateConversation({ conversationId, title: '我的网站' }))
    writeFileSync(backup, '{"version":4}')
    take(await f.send(conversationId))
    await f.idle()
    await f.chat.dispose()

    const items = take(await f.build().listConversations()).items
    expect(items).toHaveLength(2)
    expect(items.find(item => item.conversationId === first)).toBeDefined()
    expect(items.find(item => item.conversationId === conversationId)).toMatchObject({
      title: '我的网站', lastMessagePreview: '好的', runState: 'idle',
    })
    expect(f.beginTurn).toHaveBeenCalledTimes(1)
  })

  it('starts over only if the records are really unreadable, and keeps the old file', async () => {
    const f = fixture()
    await f.create()
    expect(await f.chat.resetConversationRecords()).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    const folder = path.join(f.root, 'native-chat', 'v1', 'xm', 'user-314')
    writeFileSync(path.join(folder, 'index.json'), '{"version":')
    const again = f.build()
    expect(await again.listConversations()).toMatchObject({ ok: false, error: { code: 'CONVERSATION_RECORDS_UNREADABLE' } })
    expect(take(await again.resetConversationRecords())).toEqual({ reset: true })
    expect(take(await again.listConversations()).items).toEqual([])
    const kept = readdirSync(folder).find(name => /^index\.json\.unreadable-\d+$/.test(name))!
    expect(readFileSync(path.join(folder, kept), 'utf8')).toBe('{"version":')
    take(await again.createConversation({ providerId: 'codex', permissionMode: 'ask' }))
  })

  it('does not read or save a conversation twice while exporting and allows a retry after failure', async () => {
    const f = fixture(answer)
    const conversationId = await f.create()
    await f.send(conversationId)
    await f.idle()
    await f.chat.dispose()
    const history = record([said(1, 'user'), said(1, 'assistant')])
    let opened!: () => void
    const saving = new Promise<void>(resolve => { opened = resolve })
    let fail!: (error: Error) => void
    const dialog = new Promise<boolean>((_resolve, reject) => { fail = reject })
    const saveExport = vi.fn(async () => true).mockImplementationOnce(() => {
      opened()
      return dialog
    })
    const chat = f.build({ saveExport, history })
    const start = () => chat.exportConversation({ conversationId })
    const first = start()
    const repeated = start()
    await saving
    const replies = await Promise.all([repeated, start()])
    fail(new Error('save failed'))
    expect(await first).toMatchObject({ ok: false })
    expect(saveExport).toHaveBeenCalledTimes(1)
    expect(history).toHaveBeenCalledTimes(1)
    for (const reply of replies) expect(reply).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('正在导出') } })
    expect(take(await start())).toEqual({ canceled: false })
    expect(saveExport).toHaveBeenCalledTimes(2)
  })

  it('exports questions and answers without thoughts, output or where files are', async () => {
    const saveExport = vi.fn(async () => true)
    const f = fixture(answer)
    const id = await f.create()
    await f.send(id)
    await f.idle()
    await f.chat.dispose()
    const again = f.build({ saveExport, history: record([
      said(1, 'user'), said(1, 'assistant', { messageId: 'r', role: 'reasoning', content: '秘密思考' }),
      said(1, 'assistant', { messageId: 'a', role: 'tool', content: '', activity: { activityId: 'a', sequence: 1, kind: 'command', status: 'failed', label: '检查文件', output: '输出内容' } }),
      said(1, 'assistant', { messageId: 'remote', role: 'tool', content: '', activity: { activityId: 'remote', sequence: 2, kind: 'connector', status: 'completed' } }),
      said(1, 'assistant', { messageId: 'b', role: 'tool', toolName: 'read_mcp_resource', content: '', activity: { activityId: 'b', sequence: 3, kind: 'read-file', status: 'completed', fileNames: ['a.txt'] } }),
      said(1, 'assistant', { content: `写在 ${path.join(f.root, 'project', 'xm', '314', 'a.txt')}，密钥 sk-1234567890abcdefghijklmn` }),
    ]) })
    expect(take(await again.exportConversation({ conversationId: id }))).toEqual({ canceled: false })
    const [name, text] = saveExport.mock.calls[0] as unknown as [string, string]
    expect(name).toBe('只作为模拟消息，不能进索引.md')
    expect(text).toContain('## 我\n\nuser 1\n\n- 运行命令：检查文件（失败）\n- 使用外部服务（MCP）\n- 读取文件：a.txt\n\n## AI\n\n写在 a.txt，密钥 ')
    expect(text).not.toMatch(/秘密思考|输出内容|sk-1234567890/)
    expect(text).not.toContain(f.root)
    saveExport.mockResolvedValueOnce(false)
    expect(take(await again.exportConversation({ conversationId: id }))).toEqual({ canceled: true })
  })
})

describe('which tool to begin with', () => {
  it('tells a tool the customer picked from one that was picked for them, installed or not', async () => {
    const f = fixture(answer)
    expect(take(await f.chat.getProviderHistory())).toEqual({ chosen: null, newest: null })
    take(await f.chat.getDefaultProvider())
    expect(take(await f.chat.getProviderHistory())).toEqual({ chosen: null, newest: null })
    await f.create()
    take(await f.chat.setDefaultProvider({ providerId: 'claude' }))
    expect(take(await f.chat.getProviderHistory())).toEqual({ chosen: 'claude', newest: 'codex' })
  })
})

describe('what was asked and answered', () => {
  it('stays in its place after a restart, without the private answers', async () => {
    const probe = fixture()
    const questions = createNativeChatQuestionLog(probe.root)
    const f = fixture({ defaultScript: { requireQuestion: {
      questionId: 'native-question', questions: [
        { id: 'a', question: '选哪个？', options: [{ label: '甲' }, { label: '乙' }], multiSelect: false },
        { id: 'b', question: '口令？', options: [], allowFreeText: true, multiSelect: false, secretInput: true },
      ],
    }, completionText: '好的' } }, { questions })
    const id = await f.create()
    const sending = f.send(id)
    await vi.waitFor(async () => expect((await f.read(id)).pendingRequest?.kind).toBe('question'))
    expect(take(await f.chat.listConversations()).items[0]).toMatchObject({ hasPendingRequest: true, pendingRequestKind: 'question' })
    expect(await f.chat.removeConversation({ conversationId: id })).toMatchObject({ ok: false, error: { code: 'TURN_ALREADY_RUNNING' } })
    const { requestId } = (await f.read(id)).pendingRequest!
    take(await f.chat.respondInteractiveRequest({
      kind: 'question', conversationId: id, requestId, answers: { q1: ['乙'] }, freeTextAnswers: { q2: '不能留下的口令' },
    }))
    await sending
    await f.idle()
    const note = { role: 'system', question: { state: 'answered', items: [{ question: '选哪个？', selected: ['乙'] }, { question: '口令？', selected: [], secretFilled: true }] } }
    expect((await f.read(id)).messages.filter(message => message.question)).toMatchObject([note])
    expect(f.events.filter(event => event.type === 'question-recorded')).toMatchObject([{ message: note }])
    const file = path.join(probe.root, 'native-chat', 'v1', 'xm', 'user-314', 'questions', id + '.json')
    await vi.waitFor(() => expect(existsSync(file)).toBe(true))
    expect(readFileSync(file, 'utf8')).not.toContain('不能留下')
    await f.chat.dispose()
    const again = f.build({ questions, history: record([said(1, 'user'), said(1, 'assistant')]) })
    expect(take(await again.getConversation({ conversationId: id })).messages.at(-1)).toMatchObject(note)
    take(await again.removeConversation({ conversationId: id }))
    expect(existsSync(file)).toBe(false)
  })
})

describe('keeping the index small', () => {
  function receipt(name: string, status: ChatSendReceipt['status']): ChatSendReceipt {
    return { requestId: name, digest: 'a'.repeat(64), turnId: 't-' + name, userMessageId: 'm-' + name, status }
  }

  it('lets go of old accepted numbers, but never of one that may have been charged', async () => {
    const f = fixture()
    const id = await f.create()
    await f.store.update(account, draft => {
      draft.conversations[0].receipts = [
        receipt('unknown', 'interrupted'), ...Array.from({ length: 50 }, (_, index) => receipt('old-' + index, 'accepted')), receipt('last', 'accepted'),
      ]
    })
    const [{ receipts, conversationId }] = (await f.store.read(account)).conversations
    expect(conversationId).toBe(id)
    expect(receipts).toHaveLength(21)
    expect(receipts[0].requestId).toBe('unknown')
    expect(receipts.at(-1)?.requestId).toBe('last')
  })

  it('stays below the limits and quick with as many conversations as fit', async () => {
    const f = fixture()
    await f.create()
    const { conversations: [item], ...rest } = await f.store.read(account)
    const index = { ...rest, conversations: Array.from({ length: nativeChatIndexLimits.conversations }, (_, position) => ({
      ...structuredClone(item), conversationId: 'c' + position, preview: '字'.repeat(80), title: '题'.repeat(30),
      receipts: Array.from({ length: 5 }, (_, number) => receipt(`${position}-${number}`, 'accepted')),
    })) }
    tidyNativeChatIndex(index)
    const content = encodeNativeChatIndex(account, index)
    const start = performance.now()
    encodeNativeChatIndex(account, decodeNativeChatIndex(account, content))
    expect(performance.now() - start).toBeLessThan(1500)
  })

  it('never starts an old number again, and keeps no more of it than that', async () => {
    const f = fixture(answer)
    const id = await f.create()
    for (let number = 0; number < 25; number += 1) {
      take(await f.chat.sendMessage(f.input(id, 'number-' + number)))
      await f.idle()
    }
    const [saved] = (await f.store.read(account)).conversations
    expect(saved.receipts.some(({ requestId }) => requestId === 'number-0')).toBe(false)
    expect(saved.retiredRequests).toHaveLength(12 * (25 - saved.receipts.length))
    const sent = f.beginTurn.mock.calls.length
    const again = f.build()
    for (const chat of [f.chat, again]) {
      await chat.getConversation({ conversationId: id })
      expect(await chat.submitTurn(f.input(id, 'number-0'), 'remote')).toMatchObject({ outcome: 'unknown' })
    }
    expect(f.beginTurn).toHaveBeenCalledTimes(sent)
    expect((await f.store.read(account)).conversations[0]).toMatchObject({ activeTurnId: null, lastStopReason: null })
  })

  it('gives up the oldest fingerprints before the file gets too big', async () => {
    const f = fixture()
    await f.create()
    const index = await f.store.read(account)
    const [item] = index.conversations
    const full = '0123456789ab'.repeat(50_000)
    index.conversations = [
      { ...structuredClone(item), conversationId: 'old', updatedAt: '2025-01-01T00:00:00.000Z', retiredRequests: 'aaaaaaaaaaaa' + full },
      { ...structuredClone(item), conversationId: 'new', updatedAt: '2025-01-02T00:00:00.000Z', retiredRequests: full },
    ]
    tidyNativeChatIndex(index)
    expect(index.conversations.map(({ retiredRequests }) => retiredRequests.length / 12)).toEqual([30_000, 50_000])
    expect(index.conversations[0].retiredRequests.startsWith('0123')).toBe(true)
    expect(() => encodeNativeChatIndex(account, index)).not.toThrow()
  })

  it('forgets the skills of the oldest messages first, and takes only a turn and plain names', async () => {
    const f = fixture()
    await f.create()
    const index = await f.store.read(account)
    const [item] = index.conversations
    const turns = (count: number, prefix: string) => Array.from({ length: count }, (_, number) => ({ turnId: `${prefix}-${number}`, skillIds: ['技'.repeat(64)] }))
    index.conversations = [
      { ...structuredClone(item), conversationId: 'old', updatedAt: '2025-01-01T00:00:00.000Z', skillTurns: turns(2_000, 'old') },
      { ...structuredClone(item), conversationId: 'new', updatedAt: '2025-01-02T00:00:00.000Z', skillTurns: turns(2_000, 'new') },
    ]
    tidyNativeChatIndex(index)
    const [old, recent] = index.conversations.map(({ skillTurns }) => skillTurns)
    expect(recent).toHaveLength(2_000)
    expect(old.length).toBeGreaterThan(0)
    expect(old.length).toBeLessThan(2_000)
    expect(old.at(-1)?.turnId).toBe('old-1999')
    expect(() => encodeNativeChatIndex(account, index)).not.toThrow()
    for (const wrong of [
      { turnId: 'a', skillIds: [] }, { turnId: '../a', skillIds: ['a'] }, { turnId: 'a', skillIds: ['a', 'a'] }, { turnId: 'a', skillIds: ['C:\\SKILL.md'] },
      { turnId: 'a', skillIds: ['a'], text: '客户写的字' }, { turnId: 'a', skillIds: Array.from({ length: 9 }, (_, number) => 'a' + number) },
    ]) {
      index.conversations[0].skillTurns = [wrong]
      expect(() => encodeNativeChatIndex(account, index), JSON.stringify(wrong)).toThrow()
    }
  })

  it('reads the earlier versions, and refuses one from the future', async () => {
    const f = fixture()
    await f.create()
    const index = await f.store.read(account)
    const { createHash } = await import('node:crypto')
    function file(version: number, content: unknown) {
      const payload = { version, siteId: 'xm', userId: 314, index: content }
      return JSON.stringify({ ...payload, checksum: createHash('sha256').update(JSON.stringify(payload)).digest('hex') }) + '\n'
    }
    const third = { ...index, conversations: index.conversations.map(({ skillTurns: _, ...item }) => item) }
    expect(decodeNativeChatIndex(account, file(3, third))).toEqual(index)
    expect(() => decodeNativeChatIndex(account, file(3, index))).toThrow()
    const second = { ...third, conversations: third.conversations.map(({ retiredRequests: _, ...item }) => item) }
    expect(decodeNativeChatIndex(account, file(2, second))).toEqual(index)
    expect(() => decodeNativeChatIndex(account, file(2, third))).toThrow()
    const old = { ...second, conversations: second.conversations.map(({
      titleSource: _a, pinned: _b, preview: _c, folderIdentity: _d, lastStopRequestSent: _e, ...item
    }) => item) }
    // A v1 fixture predates the folder identity, even for a default workspace.
    expect(index.conversations[0].folderIdentity).toMatch(/^\d+:\d+$/)
    expect(decodeNativeChatIndex(account, file(1, old))).toEqual({
      ...index, conversations: index.conversations.map(item => ({ ...item, folderIdentity: null })),
    })
    expect(() => decodeNativeChatIndex(account, file(1, index))).toThrow()
    expect(decodeNativeChatIndex(account, file(4, index))).toEqual(index)
    expect(decodeNativeChatIndex(account, file(5, index))).toStrictEqual(index)
    // 第六版只写给带着原对话记录的副本，没有这一项就是写坏了。
    expect(() => decodeNativeChatIndex(account, file(6, index))).toThrow()
    expect(() => decodeNativeChatIndex(account, file(7, index))).toThrow()
    for (const reason of ['insufficient-balance', 'tool-exited'] as const) {
      const previous = structuredClone(index)
      Object.assign(previous.conversations[0], { lastStopReason: reason, lastStopRequestSent: true })
      expect(decodeNativeChatIndex(account, file(4, previous)).conversations[0])
        .toMatchObject({ lastStopReason: null, lastStopRequestSent: true })
    }
    const bound = { ...index, conversations: index.conversations.map(item => ({
      ...item, providerId: 'dsh', modelId: 'deepseek-flash', deepSeekGroupHash: 'a'.repeat(64),
    })) }
    expect(() => decodeNativeChatIndex(account, file(4, bound))).toThrow()
    expect(decodeNativeChatIndex(account, file(5, bound))).toEqual(bound)
    expect(() => decodeNativeChatIndex(account, file(7, bound))).toThrow()

    const current = path.join(f.root, 'native-chat', 'v1', 'xm', 'user-314', 'index.json')
    const original = readFileSync(current)
    const newer = file(7, index)
    writeFileSync(current + '.bak', newer)
    const conversationId = index.conversations[0].conversationId
    expect(await f.chat.updateConversation({ conversationId, title: '新名字' })).toMatchObject({
      ok: false, error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage: expect.stringContaining('更新') },
    })
    expect(await f.chat.resetConversationRecords()).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(readFileSync(current)).toEqual(original)
    expect(readFileSync(current + '.bak', 'utf8')).toBe(newer)
  })
})

describe('titles and previews', () => {
  it('are short, on one line and free of secrets', () => {
    expect(titleOf('\n  # \n帮我做一个网页\n第二行')).toBe('帮我做一个网页')
    expect(titleOf('???')).toBeNull()
    expect(titleOf('a'.repeat(100))).toBe('a'.repeat(29) + '…')
    expect(previewOf('一\n\n二\u202e三')).toBe('一 二 三')
    expect(previewOf('字'.repeat(500))).toHaveLength(80)
    expect(previewOf('用这个 sk-1234567890abcdefghijklmn') ?? '').not.toContain('1234567890')
    expect(customerTitle('😀'.repeat(60))).not.toBeNull()
    expect(customerTitle('😀'.repeat(61))).toBeNull()
  })
})
