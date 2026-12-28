import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { account, cleanUpServices, fixture } from './service.test-support'
import { take } from './service-scope'
import { NativeChatAdapterError } from './types'

afterEach(cleanUpServices)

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
