import { lstatSync, mkdirSync, renameSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServiceProviderId } from './service-model'
import { account, cleanUpServices, fixture } from './service.test-support'
import { take } from './service-scope'
import { NativeChatAdapterError } from './types'

afterEach(cleanUpServices)

async function movedProject(providerId: ServiceProviderId = 'codex', history: 'empty' | 'sent' | 'unknown' = 'sent') {
  const prior = { messageId: 'prior', turnId: 'first-turn', role: 'user', content: '已有的前文', status: 'completed', createdAt: '2026-12-26T00:00:00.000Z' } as const
  const f = fixture(history === 'unknown' ? { scriptsByRequestId: { first: { rejectWith: new Error('lost reply') } } } : {}, {
    history: async () => ({ ok: true, data: { messages: [prior], hasEarlier: false, nextBeforeMessageId: null, incomplete: false, title: null, modelId: null, updatedAt: null } }),
  })
  const oldPath = path.join(f.root, 'old')
  mkdirSync(oldPath)
  const { conversationId } = take(await f.chat.createConversation({
    providerId, permissionMode: 'ask', projectFolderId: take(await f.chat.hosted.grantFolder(oldPath)).folderId,
  }))
  if (history === 'sent') take(await f.send(conversationId))
  if (history === 'unknown') expect(await f.send(conversationId)).toMatchObject({ error: { code: 'SEND_UNCONFIRMED' } })
  await f.idle()
  const [original] = (await f.store.read(account)).conversations
  const projectPath = path.join(f.root, 'renamed')
  renameSync(oldPath, projectPath)
  const grant = take(await f.chat.hosted.grantFolder(projectPath))
  const target = { owner: { ...account }, projectPath, folderIdentity: original.folderIdentity! }
  const refuse = async () => {
    expect(await f.send(conversationId, 'unsent')).toMatchObject({ ok: false, error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
  }
  const fork = () => f.chat.hosted.forkProjectConversation(target, conversationId)
  return { ...f, conversationId, original, prior, grant, target, refuse, fork }
}

describe('continuing after the project folder was lost', () => {
  it('forks Codex history into the new folder once, without sending or changing the original', async () => {
    const f = await movedProject()
    await f.refuse()
    expect(await f.chat.forkConversationToCli({ conversationId: f.conversationId })).toMatchObject({ ok: false })
    const [first, second] = await Promise.all([f.fork(), f.fork()])
    const result = take(first)
    if (!result.forked) throw new Error('missing fork')
    const id = result.forkedSessionRef
    expect(second).toMatchObject({ error: { code: 'TURN_ALREADY_RUNNING' } })
    expect(await f.fork()).toEqual(first)
    expect(result).toMatchObject({ originalUnchanged: true, originalConversationId: f.conversationId })
    expect(JSON.stringify(result)).not.toContain(f.target.projectPath)
    expect(f.beginTurn).toHaveBeenCalledTimes(1)
    expect(f.operations).toHaveLength(2)
    expect(f.operations[1].getCalls().openOrResumeSession).toMatchObject([{
      projectFolder: f.target.projectPath, forkFromNativeSessionId: f.original.nativeSessionId, permissionMode: 'ask',
    }])
    expect(f.operations[1].getCalls().sendMessage).toHaveLength(0)
    expect(f.operations[1].getCalls().close.length).toBeGreaterThan(0)
    const copy = await f.read(id)
    expect(copy.messages).toContainEqual(f.prior)
    expect(copy.projectFolder.folderId).not.toBe(f.grant.folderId)
    expect(copy.projectFolder.folderId).not.toBe(f.original.projectFolder.folderId)
    expect(take(await f.chat.hosted.inspectFolder(f.grant.folderId)).projectPath).toBe(f.target.projectPath)
    expect((await f.store.read(account)).conversations).toEqual([f.original, expect.objectContaining({
      conversationId: id, nativeSessionId: 'native-' + id, projectPath: f.target.projectPath,
      folderIdentity: f.target.folderIdentity, receipts: [], activeTurnId: null,
    })])
    expect(await f.send(id, 'first')).toMatchObject({ error: { code: 'SEND_UNCONFIRMED' } })
    take(await f.send(id, 'unsent'))
    await f.idle()
    expect(f.resumedIds.at(-1)).toBe('native-' + id)
    expect(await f.fork()).toMatchObject({ ok: false })
    expect((await f.store.read(account)).conversations[0]).toEqual(f.original)
  })

  it.each([false, true])('forks a new question from the original once after using a copy (moved again: %s)', async again => {
    const f = await movedProject()
    await f.refuse()
    const first = take(await f.fork())
    if (!first.forked) throw new Error('missing first copy')
    // The panel assigns a separate request number when actually sending on the copy.
    take(await f.send(first.forkedSessionRef, 'copy-first'))
    await f.idle()
    const before = (await f.store.read(account)).conversations
    await f.refuse()
    expect(await f.fork()).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })

    if (again) {
      const next = f.target.projectPath + '-again'
      renameSync(f.target.projectPath, next)
      take(await f.chat.hosted.grantFolder(next))
      f.target.projectPath = next
    }
    const nextQuestion = () => f.send(f.conversationId, 'next-question')
    expect(await nextQuestion()).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    const second = take(await f.fork())
    if (!second.forked) throw new Error('missing next copy')
    expect(second.forkedSessionRef).not.toBe(first.forkedSessionRef)
    expect(await nextQuestion()).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect(take(await f.fork())).toEqual(second)
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
    expect((await f.read(second.forkedSessionRef)).messages).toContainEqual(f.prior)
    take(await f.send(second.forkedSessionRef, 'copy-next'))
    await f.idle()
    expect(await f.fork()).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(f.beginTurn).toHaveBeenCalledTimes(3)
    expect((await f.store.read(account)).conversations).toEqual([...before, expect.objectContaining({
      conversationId: second.forkedSessionRef, projectPath: f.target.projectPath,
      receipts: [expect.objectContaining({ requestId: 'copy-next' })],
    })])
  })

  it.each(['codex', 'claude', 'dsh'] as const)('gives an empty %s chat a new binding without opening a tool', async providerId => {
    const f = await movedProject(providerId, 'empty')
    await f.refuse()
    const result = take(await f.fork())
    if (!result.forked) throw new Error('missing copy')
    expect(take(await f.fork())).toEqual(result)
    expect(f.operations).toHaveLength(0)
    expect(f.beginTurn).not.toHaveBeenCalled()
    const copy = await f.read(result.forkedSessionRef)
    expect(copy).toMatchObject({ providerId, messages: [], projectFolder: { displayName: 'renamed' } })
    take(await f.send(copy.conversationId, 'unsent'))
    await f.idle()
    expect(f.resumedIds).toEqual([null])
    expect(f.operations[0].getCalls().openOrResumeSession).toMatchObject([{ projectFolder: f.target.projectPath }])
    expect((await f.store.read(account)).conversations[0]).toEqual(f.original)
  })

  it.each(['claude', 'dsh'] as const)('does not invent a new %s session with old history', async providerId => {
    const f = await movedProject(providerId)
    await f.refuse()
    expect(await f.fork()).toMatchObject({ error: { code: 'UNSUPPORTED', customerMessage: expect.stringContaining('新建对话') } })
    expect(f.operations).toHaveLength(1)
    expect((await f.store.read(account)).conversations).toEqual([f.original])
  })

  it('requires an unsent home message, the current lease and a still missing original folder', async () => {
    const f = await movedProject()
    expect(await f.fork()).toMatchObject({ ok: false })
    expect(await f.chat.submitTurn(f.input(f.conversationId, 'remote'), 'remote')).toMatchObject({ outcome: 'not-sent' })
    expect(await f.fork()).toMatchObject({ ok: false })
    await f.refuse()
    const release = f.chat.holdNewTurns()
    expect(await f.fork()).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })
    release()
    const stale = { ...f.target, owner: { ...account, sessionRevision: 7 } }
    expect(await f.chat.hosted.forkProjectConversation(stale, f.conversationId)).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    const other = path.join(f.root, 'other')
    mkdirSync(other)
    const info = lstatSync(other, { bigint: true })
    const target = { ...f.target, projectPath: other, folderIdentity: [info.ino, info.birthtimeNs].join(':') }
    expect(await f.chat.hosted.forkProjectConversation(target, f.conversationId)).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    take(await f.chat.hosted.grantFolder(other))
    renameSync(f.target.projectPath, f.original.projectPath)
    expect(await f.chat.hosted.forkProjectConversation(target, f.conversationId)).toMatchObject({ ok: false })
    renameSync(f.original.projectPath, f.target.projectPath)
    await f.switchTo(stale.owner)
    expect(await f.chat.hosted.forkProjectConversation(target, f.conversationId)).toMatchObject({ ok: false })
    expect(f.operations).toHaveLength(1)
    expect((await f.store.read(account)).conversations).toEqual([f.original])
  })

  it('does not continue an unconfirmed turn as though it were unsent', async () => {
    const f = await movedProject('codex', 'unknown')
    await f.refuse()
    expect(await f.fork()).toMatchObject({ error: { code: 'SEND_UNCONFIRMED' } })
    expect(f.operations).toHaveLength(1)
    expect((await f.store.read(account)).conversations).toEqual([f.original])
  })

  it('rechecks directory identity at insertion and retries only the index write for the same folder', async () => {
    const f = await movedProject()
    await f.refuse()
    const moved = f.target.projectPath + '-moved'
    const update = f.store.update.bind(f.store)
    vi.spyOn(f.store, 'update').mockImplementationOnce((lease, change) => {
      renameSync(f.target.projectPath, moved)
      mkdirSync(f.target.projectPath)
      return update(lease, change)
    })
    expect(await f.fork()).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect((await f.store.read(account)).conversations).toEqual([f.original])
    expect(f.operations).toHaveLength(2)
    renameSync(f.target.projectPath, f.target.projectPath + '-other')
    renameSync(moved, f.target.projectPath)
    expect(take(await f.fork())).toMatchObject({ forked: true })
    expect(f.operations).toHaveLength(2)
    expect((await f.store.read(account)).conversations[0]).toEqual(f.original)
  })
})

async function occupied(pickProject = false) {
  const log = vi.fn()
  const chooseFolder = vi.fn<() => Promise<string | null>>()
  const f = fixture({}, { log, chooseFolder })
  chooseFolder.mockResolvedValue(f.root)
  const conversationId = pickProject
    ? take(await f.chat.createConversation({
      providerId: 'codex', permissionMode: 'ask', projectFolderId: take(await f.chat.selectProjectFolder()).folder!.folderId,
    })).conversationId
    : await f.create()
  take(await f.send(conversationId))
  await f.idle()
  const original = (await f.store.read(account)).conversations[0]
  f.hasForwarded.mockReturnValue(false)
  f.beginTurn.mockImplementationOnce(async () => {
    f.operations.at(-1)!.setOpenError(new NativeChatAdapterError('CONVERSATION_IN_USE',
      'thread test already has an active writer ' + os.homedir() + ' Bearer abc123example'))
  })
  const input = { ...f.input(conversationId, 'unsent'), reasoningEffort: 'high', permissionMode: 'accept-edits' as const }
  const refused = await f.chat.sendMessage(input)
  const fork = () => f.chat.forkConversationToCli({ conversationId })
  return { f, log, original, conversationId, input, refused, fork }
}

describe('continuing a busy Codex conversation', () => {
  it.each([false, true])('resumes copied history even when the original first receipt was lost (restart: %s)', async restart => {
    const prior = { messageId: 'prior', turnId: 'first-turn', role: 'user', content: '已有的前文', status: 'completed', createdAt: '2026-12-26T00:00:00.000Z' } as const
    const f = fixture({ scriptsByRequestId: { first: { rejectWith: new Error('lost reply') } } }, {
      history: async () => ({ ok: true, data: { messages: [prior], hasEarlier: false, nextBeforeMessageId: null, incomplete: false, title: null, modelId: null, updatedAt: null } }),
    })
    const conversationId = await f.create()
    expect(await f.send(conversationId)).toMatchObject({ error: { code: 'SEND_UNCONFIRMED' } })
    const original = (await f.store.read(account)).conversations[0]
    expect(original.receipts.map(r => r.status)).toEqual(['interrupted'])
    f.beginTurn.mockImplementationOnce(async () => {
      f.operations.at(-1)!.setOpenError(new NativeChatAdapterError('CONVERSATION_IN_USE', 'busy'))
    })
    expect(await f.send(conversationId, 'follow-up')).toMatchObject({ error: { code: 'CONVERSATION_IN_USE' } })
    const fork = take(await f.chat.forkConversationToCli({ conversationId }))
    if (!fork.forked) throw new Error('missing fork')
    const id = fork.forkedSessionRef
    expect((await f.read(id)).messages).toContainEqual(prior)
    const request = f.input(id, 'retry')
    f.beginTurn.mockRejectedValueOnce(new Error('offline'))
    expect(await f.chat.sendMessage(request)).toMatchObject({ ok: false })
    const chat = restart ? f.build() : f.chat
    expect(take(await chat.getConversation({ conversationId: id })).messages).toContainEqual(prior)
    const accepted = take(await chat.sendMessage(request))
    expect(f.resumedIds.at(-1)).toBe('native-' + id)
    expect(take(await chat.sendMessage(request))).toEqual(accepted)
    expect(f.operations.flatMap(tool => tool.getCalls().sendMessage).filter(call => call.requestId === 'retry')).toHaveLength(1)
    expect((await f.store.read(account)).conversations[0]).toEqual(original)
  })

  it('replaces a removed copy only on another explicit fork and never reuses a copy that took a turn', async () => {
    const { f, fork, original } = await occupied()
    const first = take(await fork())
    if (!first.forked) throw new Error('missing fork')
    take(await f.chat.removeConversation({ conversationId: first.forkedSessionRef }))
    const next = take(await fork())
    if (!next.forked) throw new Error('missing replacement')
    expect(next.forkedSessionRef).not.toBe(first.forkedSessionRef)
    expect(take(await fork())).toEqual(next)
    take(await f.send(next.forkedSessionRef, 'other'))
    await f.idle()
    expect(await fork()).toMatchObject({ ok: false })
    expect((await f.store.read(account)).conversations[0]).toEqual(original)
  })

  it('keeps the original and its request number available for an explicit retry, logging only a redacted error', async () => {
    const { f, log, original, refused, input } = await occupied()
    expect(refused).toMatchObject({ ok: false, error: { code: 'CONVERSATION_IN_USE', customerMessage: expect.stringContaining('完全退出 Codex') } })
    expect(JSON.stringify(refused)).not.toContain('active writer')
    expect(log).toHaveBeenCalledWith('native-chat.open-session.failed', { providerId: 'codex', reason: expect.stringContaining('active writer') })
    expect(JSON.stringify(log.mock.calls)).not.toContain('abc123example')
    expect(log.mock.calls[0][1].reason).not.toContain(os.homedir())
    expect(f.operations[1].getCalls().sendMessage).toHaveLength(0)
    expect((await f.store.read(account)).conversations).toEqual([original])
    expect(take(await f.chat.sendMessage(input))).toMatchObject({ accepted: true, conversationId: input.conversationId })
    await f.idle()
    expect(f.resumedIds).toEqual([null, original.nativeSessionId, original.nativeSessionId])
  })

  it('creates one independent history entry on two clicks, without starting or paying for a turn', async () => {
    const { f, original, conversationId, fork, input } = await occupied()
    const [one, two] = await Promise.all([fork(), fork()])
    const result = take(one)
    expect(result).toMatchObject({ forked: true, originalConversationId: conversationId, originalUnchanged: true })
    if (!result.forked) throw new Error('missing fork')
    const id = result.forkedSessionRef
    expect(id).not.toBe(conversationId)
    expect(two).toMatchObject({ ok: false, error: { code: 'TURN_ALREADY_RUNNING' } })
    expect(await fork()).toEqual(one)
    expect(f.beginTurn).toHaveBeenCalledTimes(2)
    expect(f.operations).toHaveLength(3)
    expect(f.operations[2].getCalls().openOrResumeSession).toMatchObject([
      { forkFromNativeSessionId: original.nativeSessionId, permissionMode: 'accept-edits', reasoningEffort: 'high' },
    ])
    expect(f.operations[2].getCalls().sendMessage).toHaveLength(0)
    expect(f.operations[2].getCalls().close.length).toBeGreaterThan(0)
    const saved = (await f.store.read(account)).conversations
    expect(saved).toEqual([original, expect.objectContaining({
      conversationId: id, nativeSessionId: 'native-' + id, projectPath: original.projectPath, receipts: [], activeTurnId: null,
      permissionMode: 'accept-edits', reasoningEffort: 'high',
    })])
    expect(JSON.stringify(one)).not.toContain('native-')
    expect(f.events.filter(event => event.type === 'conversation-created')).toHaveLength(2)
    const next = { ...input, conversationId: id }
    const accepted = await f.chat.sendMessage(next)
    expect(take(accepted)).toMatchObject({ accepted: true, conversationId: id })
    await f.idle()
    expect(await f.chat.sendMessage(next)).toEqual(accepted)
    expect(f.operations).toHaveLength(4)
    expect(f.resumedIds.at(-1)).toBe('native-' + id)
    expect((await f.store.read(account)).conversations[0]).toEqual(original)
  })

  it('binds a fresh grant for the same project and keeps the fork after a failed first send and a restart', async () => {
    const { f, original, fork } = await occupied(true)
    const result = take(await fork())
    if (!result.forked) throw new Error('missing fork')
    const id = result.forkedSessionRef
    const { projectFolder } = await f.read(id)
    expect(projectFolder.folderId).not.toBe(original.projectFolder.folderId)
    expect(projectFolder.displayName).toEqual(original.projectFolder.displayName)
    f.beginTurn.mockRejectedValueOnce(new Error('offline'))
    expect(await f.send(id, 'not-yet')).toMatchObject({ ok: false })
    const copy = (await f.store.read(account)).conversations[1]
    expect(copy).toMatchObject({ nativeSessionId: 'native-' + id, receipts: [], projectPath: f.root })
    // The process died after reserving the first new question. The tool already has the inherited turns.
    await f.store.update(account, draft => {
      draft.conversations[1].activeTurnId = 'pending-turn'
      draft.conversations[1].receipts.push({
        turnId: 'pending-turn', requestId: 'pending', status: 'pending', digest: 'a'.repeat(64), userMessageId: 'pending-message',
      })
    })
    const restarted = f.build({ rememberFolders: true })
    take(await restarted.listConversations())
    expect((await f.store.read(account)).conversations[1].nativeSessionId).toBe(copy.nativeSessionId)
    expect(take(await restarted.sendMessage(f.input(id, 'after-restart')))).toMatchObject({ accepted: true })
    expect(f.resumedIds.at(-1)).toBe(copy.nativeSessionId)
    expect(take(await f.chat.getProviderOptions({ providerId: 'codex', conversationId: original.conversationId }))).toBeDefined()
  })

  it('does not open a tool after sign-out or while new turns are held', async () => {
    const { f, fork, original } = await occupied()
    const release = f.chat.holdNewTurns()
    expect(await fork()).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    release()
    await f.switchTo(null)
    expect(await fork()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    await f.switchTo({ ...account, sessionRevision: 7 })
    expect(await fork()).toMatchObject({ ok: false })
    expect((await f.store.read(account)).conversations).toEqual([original])
    expect(f.operations).toHaveLength(2)
  })

  it('keeps the original and only retries the index write when the copy cannot be saved', async () => {
    const { f, original, fork } = await occupied()
    vi.spyOn(f.store, 'update').mockRejectedValueOnce(new Error('disk full'))
    expect(await fork()).toMatchObject({ ok: false })
    expect((await f.store.read(account)).conversations).toEqual([original])
    expect(f.operations[2].getCalls().sendMessage).toHaveLength(0)
    expect(f.events.filter(event => event.type === 'conversation-created')).toHaveLength(1)
    expect(take(await fork())).toMatchObject({ forked: true })
    expect(f.operations).toHaveLength(3)
    expect((await f.store.read(account)).conversations[0]).toEqual(original)
  })

  it('never opens a renderer-supplied thread or forks an unblocked conversation', async () => {
    const f = fixture()
    const conversationId = await f.create()
    const supplied = { conversationId, nativeSessionId: 'not-from-the-index' }
    expect(await f.chat.forkConversationToCli(supplied)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await f.chat.forkConversationToCli({ conversationId })).toMatchObject({ ok: false })
    expect(f.operations).toHaveLength(0)
  })

  it('also records unrelated open failures without returning diagnostic details', async () => {
    const log = vi.fn()
    const f = fixture({ openError: new Error('unrelated open failure') }, { log })
    const id = await f.create()
    const reply = await f.send(id)
    expect(reply).toMatchObject({ ok: false, error: { code: 'PROVIDER_RESPONSE_FAILED' } })
    expect(JSON.stringify(reply)).not.toContain('unrelated open failure')
    expect(log).toHaveBeenCalledWith('native-chat.open-session.failed', { providerId: 'codex', reason: expect.stringContaining('unrelated open failure') })
  })
})
