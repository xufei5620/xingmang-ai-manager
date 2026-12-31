import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { providerFillGapMs } from './service'
import { networkFailureMessages } from '../network-failure'
import type { ServiceProviderId } from './service-model'
import { runtimeError, safeAccountError } from './service-runtime-errors'
import { account, cleanUpServices, fixture } from './service.test-support'
import { take } from './service-scope'
import { conversationTooLargeMessage, mapErrorToNativeChatError, nativeChatRequestLimitBytes, NativeChatAdapterError, type NativeChatTiming } from './types'

afterEach(cleanUpServices)

const ask = {
  requireApproval: {
    approvalId: 'native-approval', toolName: 'bash', summary: '查看状态',
    arguments: { command: 'git status' }, allowedDecisions: ['allow-once', 'deny'] as const,
  },
}

const createInProject = { providerId: 'claude', permissionMode: 'ask' } as const
const projectMissing = { ok: false, error: { code: 'PROJECT_FOLDER_NOT_FOUND' } }

async function savedProject() {
  let projectPath = ''
  const openFolder = vi.fn(async (_directory: string) => {})
  const f = fixture({}, { chooseFolder: async () => projectPath, openFolder })
  projectPath = path.join(f.root, 'chosen')
  fs.mkdirSync(projectPath)
  const selected = take(await f.chat.selectProjectFolder()).folder!
  take(await f.chat.createConversation({ providerId: 'codex', permissionMode: 'ask', projectFolderId: selected.folderId }))
  const [original] = (await f.store.read(account)).conversations
  const target = { owner: { ...account }, projectPath, folderIdentity: original.folderIdentity! }
  return { ...f, openFolder, original, target }
}

describe('M1-27 native chat service', () => {
  it('does not resolve a key for the catalog, defaults, folder, list, conversation or edit; requires an explicit permission', async () => {
    const f = fixture()
    const { chat } = f
    const catalog = take(await chat.listProviders({ includeUnverified: true }))
    expect(catalog.providers.map(p => p.id)).toEqual(['dsh', 'codex', 'claude'])
    expect(take(await chat.getDefaultProvider()).defaultProviderId).toBe('dsh')
    expect(take(await chat.setDefaultProvider({ providerId: 'codex' })).defaultProviderId).toBe('codex')
    expect(take(await chat.selectProjectFolder())).toEqual({ canceled: true, folder: null })
    expect(await chat.createConversation({ providerId: 'codex' })).toMatchObject({ ok: false, error: { code: 'PERMISSION_MODE_REQUIRED' } })
    take(await chat.updateDefaults({ providerId: 'codex', permissionMode: 'ask' }))
    expect(take(await chat.getDefaults({ providerId: 'codex' })).permissionMode).toBe('ask')
    const { conversationId } = take(await chat.createConversation({ providerId: 'codex' }))
    expect(take(await chat.getProviderOptions({ providerId: 'codex', conversationId })).selectedModelId).toBe('fake-model-standard')
    const updated = take(await chat.updateConversationOptions({ conversationId, reasoningEffort: 'high' }))
    expect(updated.selectedReasoningEffort).toBe('high')
    expect(take(await chat.listConversations()).items[0]).toMatchObject({ conversationId, reasoningEffort: 'high' })
    expect(f.beginTurn).not.toHaveBeenCalled()
    expect(f.operations).toHaveLength(0)
  })

  it('reserves before dispatch, shares in-flight calls, rejects changed content, preserves accepted receipts after completion and restart', async () => {
    let receiptAtSend: string | undefined
    const f = fixture({
      async onSendMessage() {
        receiptAtSend = (await f.store.read(account)).conversations[0].receipts[0]?.status
      },
      defaultScript: { deltas: ['一', '二', '三'], completionText: '一二三' },
    })
    const id = await f.create()
    const request = f.input(id)
    const result = await Promise.all([f.send(id), f.send(id), f.chat.sendMessage({ ...request, text: '不同' })])
    expect(result[2]).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(take(result[0])).toMatchObject({ accepted: true, conversationId: id })
    expect(result[1]).toEqual(result[0])
    expect(receiptAtSend).toBe('pending')
    await f.idle()
    expect(f.events.filter(e => e.type === 'message-delta').map(e => e.delta).join('')).toBe('一二三')
    expect(f.events.filter(e => e.type === 'turn-completed')).toHaveLength(1)
    expect((await f.read(id)).messages.map(m => m.content)).toEqual([request.text, '一二三'])
    expect(await f.send(id)).toEqual(result[0])
    expect(await f.chat.sendMessage({ ...request, reasoningEffort: 'low' })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    const saved = await f.store.read(account)
    expect(saved.conversations[0]).toMatchObject({ activeTurnId: null, receipts: [{ requestId: 'first', status: 'accepted' }] })
    // Two short lines for the list are all that is kept of what was said.
    const { title, preview, ...rest } = saved.conversations[0]
    expect([title, preview]).toEqual([request.text, '一二三'])
    expect(JSON.stringify(rest)).not.toMatch(/模拟消息|一二三/)
    await f.chat.dispose()
    const restarted = f.build()
    expect(take(await restarted.listConversations()).items).toMatchObject([{ conversationId: id, runState: 'idle' }])
    expect(await restarted.sendMessage(request)).toEqual(result[0])
    expect(f.operations).toHaveLength(1)
    expect(f.operations[0].getCalls().sendMessage).toMatchObject([{ requestId: 'first', permissionMode: 'ask' }])
  })

  it('opens a folder that was just chosen, only by its number, and never passes the reason of the system on', async () => {
    const f = fixture()
    const { chooseFolder, openFolder } = { chooseFolder: async () => f.root, openFolder: vi.fn(async (_: string) => {}) }
    const chat = f.build({ chooseFolder, openFolder })
    const { folderId } = take(await chat.selectProjectFolder()).folder!
    const opened = await chat.openProjectFolder({ folderId })
    expect(opened).toEqual({ ok: true, data: { opened: true } })
    expect(openFolder.mock.calls).toEqual([[f.root]])
    openFolder.mockRejectedValueOnce(new Error('Failed to open C:\\private'))
    expect(await chat.openProjectFolder({ folderId })).toMatchObject({ ok: false, error: { customerMessage: '文件夹没有打开，请重试。' } })
    openFolder.mockClear()
    for (const input of [{ folderId: 'another' }, { folderId: f.root }, { folderId, path: f.root }, {}]) {
      expect(await chat.openProjectFolder(input as never), JSON.stringify(input)).toMatchObject({ ok: false })
    }
    expect(openFolder).not.toHaveBeenCalled()
    expect(await f.chat.openProjectFolder({ folderId })).toMatchObject({ error: { code: 'UNSUPPORTED' } })
  })

  it('opens and creates from a checked project with a fresh binding, leaving every staged folder usable', async () => {
    const { chat, target, openFolder, store, original, beginTurn, root } = await savedProject()
    const pending = []
    for (let i = 0; i < 32; ++i) pending.push(take(await chat.hosted.grantFolder(root)).folderId)
    expect(take(await chat.hosted.checkProjectFolder(target))).toEqual({ available: true })
    expect(openFolder).not.toHaveBeenCalled()
    expect(take(await chat.hosted.openProjectFolder(target))).toEqual({ opened: true })
    expect(openFolder.mock.calls).toEqual([[target.projectPath]])
    openFolder.mockRejectedValueOnce(new Error(target.projectPath))
    const failed = await chat.hosted.openProjectFolder(target)
    expect(failed).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(JSON.stringify(failed)).not.toContain('xm-chat-flow')
    vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('disk full'))
    expect(await chat.hosted.createProjectConversation(target, createInProject)).toMatchObject({ ok: false })
    expect((await store.read(account)).conversations).toEqual([original])
    const created = take(await chat.hosted.createProjectConversation(target, createInProject))
    expect(created.projectFolder).toMatchObject({ displayName: 'chosen', isDefaultWorkspace: false })
    expect(created.projectFolder.folderId).not.toBe(original.projectFolder.folderId)
    expect(JSON.stringify(created)).not.toContain('xm-chat-flow')
    expect((await store.read(account)).conversations).toEqual([original, expect.objectContaining({
      conversationId: created.conversationId, projectPath: target.projectPath, folderIdentity: target.folderIdentity,
    })])
    for (const { providerId, conversationId } of [original, created]) {
      expect(await chat.getProviderOptions({ providerId, conversationId })).toMatchObject({ ok: true })
    }
    for (const folderId of pending) expect(take(await chat.hosted.inspectFolder(folderId)).projectPath).toBe(root)
    expect(beginTurn).not.toHaveBeenCalled()
  })

  it('rejects stale account leases, mixed selectors and untrusted records without a default fallback', async () => {
    const { build, target, root, openFolder, store, original, readOptions } = await savedProject()
    const { hosted } = build({ rememberFolders: true })
    const switched = { error: { code: 'ACCOUNT_SWITCHED' } }
    readOptions.mockClear()
    for (const owner of [{ ...account, siteId: 'api' } as const, { ...account, userId: 10 }, { ...account, sessionRevision: 8 }]) {
      const stale = { ...target, owner }
      expect(await hosted.checkProjectFolder(stale)).toMatchObject(switched)
      expect(await hosted.openProjectFolder(stale)).toMatchObject(switched)
      expect(await hosted.createProjectConversation(stale, createInProject)).toMatchObject(switched)
    }
    for (const selector of [{ projectFolderId: null }, { projectFolderId: 'picked' }, { projectId: 'other' }]) {
      expect(await hosted.createProjectConversation(target, { ...createInProject, ...selector }))
        .toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    const untrusted = build({ rememberFolders: false }).hosted
    expect(take(await untrusted.checkProjectFolder(target))).toEqual({ available: false })
    expect(await untrusted.openProjectFolder(target)).toMatchObject(projectMissing)
    expect(await untrusted.createProjectConversation(target, createInProject)).toMatchObject(projectMissing)
    fs.renameSync(target.projectPath, target.projectPath + '-moved')
    expect(take(await hosted.checkProjectFolder(target))).toEqual({ available: false })
    expect(await hosted.openProjectFolder(target)).toMatchObject(projectMissing)
    expect(await hosted.createProjectConversation(target, createInProject)).toMatchObject(projectMissing)
    expect(openFolder).not.toHaveBeenCalled()
    expect(readOptions).not.toHaveBeenCalled()
    expect(fs.existsSync(target.projectPath)).toBe(false)
    expect(fs.existsSync(path.join(root, 'project'))).toBe(false)
    expect((await store.read(account)).conversations).toEqual([original])
  })

  it('rechecks the project after the catalog wait and before inserting a conversation', async () => {
    const { chat, target, original, store, listAccountModels } = await savedProject()
    listAccountModels.mockImplementationOnce(async () => {
      fs.renameSync(target.projectPath, target.projectPath + '-moved')
      fs.mkdirSync(target.projectPath)
      return ['fake-model-standard']
    })
    expect(await chat.hosted.createProjectConversation(target, createInProject)).toMatchObject(projectMissing)
    expect((await store.read(account)).conversations).toEqual([original])
    expect(take(await chat.hosted.checkProjectFolder(target))).toEqual({ available: false })
  })

  it('passes chosen skills on once and shows them with the message', async () => {
    const f = fixture()
    const id = await f.create()
    const request = { ...f.input(id), skillIds: ['周报整理', 'PDF 处理'] }
    const [sent, again, changed] = await Promise.all([f.chat.sendMessage(request), f.chat.sendMessage(request), f.chat.sendMessage({ ...request, skillIds: ['周报整理'] })])
    expect(sent).toMatchObject({ ok: true })
    expect(again).toEqual(sent)
    expect(changed).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    await f.idle()
    expect(f.operations[0].getCalls().sendMessage).toMatchObject([{ text: request.text, skillIds: request.skillIds }])
    expect((await f.read(id)).messages[0]).toMatchObject({ content: request.text, skillIds: request.skillIds })
    expect(f.beginTurn).toHaveBeenCalledTimes(1)
  })

  it('never sends without the skills instead: a bad name, too many, or a tool that cannot use them', async () => {
    const f = fixture()
    const id = await f.create()
    for (const skillIds of [['../bad'], ['a', 'a'], ['a\nb'], Array.from({ length: 9 }, (_, i) => `skill-${i}`), 'code-review']) {
      expect(await f.chat.sendMessage({ ...f.input(id), skillIds } as never), JSON.stringify(skillIds)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    for (const provider of ['claude', 'dsh'] as const) {
      const other = await f.create(provider)
      expect(await f.chat.sendMessage({ ...f.input(other), skillIds: ['code-review'] })).toMatchObject({ ok: false, error: { code: 'SKILL_UNSUPPORTED' } })
    }
    expect(f.operations).toHaveLength(0)
  })

  it('sends nothing and says so when it is stopped before the tool has begun', async () => {
    const f = fixture({
      onSendMessage: ({ signal }) => new Promise((_, refuse) => {
        signal?.addEventListener('abort', () => refuse(new NativeChatAdapterError('TURN_NOT_RUNNING', 'private-raw')), { once: true })
      }),
    })
    f.hasForwarded.mockReturnValue(false)
    const id = await f.create()
    const sent = f.chat.sendMessage({ ...f.input(id), skillIds: ['周报整理'] })
    await vi.waitFor(() => expect(f.operations[0]?.getCalls().sendMessage).toHaveLength(1), { timeout: 5000, interval: 10 })
    take(await f.chat.stopTurn({ conversationId: id }))
    expect(await sent).toMatchObject({ ok: false, error: { code: 'TURN_NOT_RUNNING' } })
    expect((await f.store.read(account)).conversations[0]).toMatchObject({ receipts: [], activeTurnId: null, skillTurns: [] })
  })

  it('can send the same words again after a skill was not found any more', async () => {
    let missing = true
    const f = fixture({ async onSendMessage() { if (missing) throw new NativeChatAdapterError('SKILL_UNAVAILABLE', 'private-raw') } })
    f.hasForwarded.mockReturnValue(false)
    const id = await f.create()
    const refused = await f.chat.sendMessage({ ...f.input(id), skillIds: ['周报整理'] })
    expect(refused).toMatchObject({ ok: false, error: { code: 'SKILL_UNAVAILABLE', customerMessage: '没有找到所选的技能，可能已被移除、停用或改名。这条消息没有发出去，请重新选择技能。' } })
    expect((await f.store.read(account)).conversations[0].receipts).toEqual([])
    missing = false
    take(await f.send(id, 'second'))
    await f.idle()
    expect((await f.read(id)).messages[0]).not.toHaveProperty('skillIds')
  })

  it('refuses an ambiguous receipt after a crash and does not create a second worker', async () => {
    const f = fixture()
    const id = await f.create()
    take(await f.send(id))
    await f.idle()
    await f.store.update(account, draft => {
      const record = draft.conversations[0]
      record.activeTurnId = record.receipts[0].turnId
      record.receipts[0].status = 'pending'
    })
    await f.chat.dispose()
    const again = f.build()
    expect(await again.sendMessage(f.input(id))).toMatchObject({
      ok: false, error: { code: 'SEND_UNCONFIRMED', customerMessage: '未能确认上一次发送的结果，请先核对对话内容。' },
    })
    expect(f.operations).toHaveLength(1)
  })

  it('allows an explicit retry with the same ID after a pre-dispatch failure, without leaking the raw error', async () => {
    const f = fixture()
    const id = await f.create()
    f.beginTurn.mockRejectedValueOnce(new NativeChatAdapterError('INSUFFICIENT_BALANCE', 'private-raw-upstream'))
    const error = await f.send(id)
    expect(error).toMatchObject({ ok: false, error: { code: 'INSUFFICIENT_BALANCE', actionHint: 'topup' } })
    expect(JSON.stringify(error)).not.toContain('private-raw')
    expect(f.operations[0].getCalls().sendMessage).toHaveLength(0)
    expect((await f.store.read(account)).conversations[0].receipts).toEqual([])
    take(await f.send(id))
    await f.idle()
    expect(f.operations[1].getCalls().sendMessage).toHaveLength(1)
  })

  it('rejects an unexpected permission and retires the session without sending', async () => {
    const f = fixture({ openPermissionModeOverride: 'full-access' })
    const id = await f.create()
    expect(await f.send(id)).toMatchObject({ error: { code: 'PERMISSION_MODE_UNSUPPORTED' } })
    expect(f.operations[0].getCalls().close.length).toBeGreaterThan(0)
    expect(f.operations[0].getCalls().sendMessage).toHaveLength(0)
    expect(f.chat.getActiveTurnCount()).toBe(0)
  })

  it('counts two live conversations with a lost renderer, stops one, and accepts only the other active prompt', async () => {
    const f = fixture({ defaultScript: ask })
    const ids = [await f.create(), await f.create()]
    f.unsubscribe()
    const responses = await Promise.all(ids.map(id => f.send(id)))
    expect(responses.map(take)).toMatchObject([{ accepted: true }, { accepted: true }])
    expect(f.chat.getActiveTurnCount()).toBe(2)
    const left = await f.read(ids[0])
    const right = await f.read(ids[1])
    expect(left.runState).toBe('awaiting-answer')
    expect(right.pendingRequest?.kind).toBe('permission')
    expect(await f.chat.stopTurn({ conversationId: ids[0], turnId: right.activeTurnId! })).toMatchObject({ error: { code: 'TURN_MISMATCH' } })
    expect(await f.send(ids[1], 'another')).toMatchObject({ error: { code: 'TURN_ALREADY_RUNNING' } })
    const stopping = f.chat.stopTurn({ conversationId: ids[0], turnId: left.activeTurnId! })
    expect(f.chat.getActiveTurnCount()).toBe(2)
    take(await stopping)
    expect(f.chat.getActiveTurnCount()).toBe(1)
    expect((await f.read(ids[0])).lastStopReason).toBe('user-stopped')
    const response = { kind: 'permission', conversationId: ids[1], decision: 'allow-once' } as const
    expect(await f.chat.respondInteractiveRequest({ ...response, requestId: left.pendingRequest!.requestId })).toMatchObject({ ok: false })
    take(await f.chat.respondInteractiveRequest({ ...response, requestId: right.pendingRequest!.requestId }))
    await f.idle()
    expect(f.operations.flatMap(op => op.getCalls().respondApproval)).toMatchObject([{ decision: 'allow-once' }])
    expect(f.events.some(e => e.type === 'turn-completed')).toBe(false)
    expect((await f.read(ids[1])).messages.length).toBeGreaterThanOrEqual(2)
  })

  it('logs only tool and field names for an unrecognized approval, even with hostile field names', async () => {
    const log = vi.fn()
    const f = fixture({ defaultScript: { requireApproval: {
      ...ask.requireApproval, toolName: 'Write', summary: 'private summary',
      arguments: { file_path: 'private/index.html', content: 'private text', extra: { secret: 'private' }, '/private/key': 1 },
    } } }, { log })
    const conversationId = await f.create('claude')
    take(await f.send(conversationId))
    const { pendingRequest } = await f.read(conversationId)
    expect(pendingRequest).toMatchObject({ approval: { complete: false } })
    expect(log).toHaveBeenCalledExactlyOnceWith('native-chat.approval.unrecognized', {
      providerId: 'claude', reason: 'Write(content,extra,file_path)',
    })
    take(await f.chat.respondInteractiveRequest({ kind: 'permission', conversationId, requestId: pendingRequest!.requestId, decision: 'deny' }))
    await f.idle()
  })

  it('a rejected request cannot be reused after the renderer comes back', async () => {
    const f = fixture({ defaultScript: ask })
    const id = await f.create('claude')
    take(await f.send(id))
    const { pendingRequest } = await f.read(id)
    const input = { kind: 'permission', conversationId: id, requestId: pendingRequest!.requestId, decision: 'deny' } as const
    take(await f.chat.respondInteractiveRequest(input))
    await f.idle()
    expect(await f.chat.respondInteractiveRequest(input)).toMatchObject({ error: { code: 'INTERACTIVE_REQUEST_EXPIRED' } })
    expect(f.operations[0].getCalls().respondApproval).toMatchObject([{ decision: 'deny' }])
  })

  it.each([false, true])('delivers explicit answers or a skip to the right turn (skip=%s)', async skip => {
    const f = fixture({ defaultScript: { requireQuestion: {
      questionId: 'private-question', questions: [{ id: 'private-option', question: '确认选项', options: [{ label: '甲' }], multiSelect: false }],
    } } })
    const id = await f.create('dsh')
    take(await f.send(id))
    const { pendingRequest } = await f.read(id)
    expect(pendingRequest?.kind).toBe('question')
    take(await f.chat.respondInteractiveRequest({
      conversationId: id, kind: 'question', requestId: pendingRequest!.requestId,
      ...(skip ? { unanswered: true, answers: {} } : { answers: { q1: ['甲'] } }),
    }))
    await f.idle()
    const [reply] = f.operations[0].getCalls().respondQuestion
    expect(!!reply.unanswered).toBe(skip)
    if (!skip) expect(reply.answers).toMatchObject({ 'private-option': ['甲'] })
    expect(JSON.stringify(f.events)).not.toContain('private-question')
  })

  it.each(['dsh', 'codex', 'claude'] as const)('%s command completed then disconnected before text counts as progress', async providerId => {
    const f = fixture({ defaultScript: {
      deltas: [], actions: [{ actionId: 'action', actionType: 'command', title: '读取目录', output: 'ok' }],
      emitDisconnected: { reason: 'ECONNRESET' },
    } })
    const id = await f.create(providerId)
    take(await f.send(id))
    await f.idle()
    expect(f.events.find(e => e.type === 'turn-failed')).toMatchObject({ hasProgress: true })
    expect(await f.read(id)).toMatchObject({ runState: 'failed', lastStopHasProgress: true })
    expect(f.operations).toHaveLength(1)
  })

  it('revokes the old turn before switching, retains the same account after renewal, then clears different owners', async () => {
    const f = fixture({ defaultScript: ask })
    const id = await f.create()
    const accepted = await f.send(id)
    take(accepted)
    const approval = (await f.read(id)).pendingRequest!
    const barrier = f.chat.quiesce()
    expect(f.endTurn).toHaveBeenCalledWith('first')
    expect(await f.send(id, 'not-allowed')).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    await barrier
    await f.switchTo({ ...account, sessionRevision: 7 })
    expect((await f.read(id)).pendingRequest).toBeNull()
    expect(await f.send(id)).toEqual(accepted)
    expect(await f.chat.respondInteractiveRequest({
      kind: 'permission', conversationId: id, requestId: approval.requestId, decision: 'allow-once',
    })).toMatchObject({ ok: false })
    take(await f.send(id, 'second'))
    await f.switchTo({ ...account, sessionRevision: 8, siteId: 'api' })
    expect(take(await f.chat.listConversations()).items).toHaveLength(0)
    expect(await f.chat.getConversation({ conversationId: id })).toMatchObject({ error: { code: 'CONVERSATION_NOT_FOUND' } })
    expect(f.operations.flatMap(a => a.getCalls().respondApproval)).toHaveLength(0)
    await f.switchTo(null)
    expect(await f.chat.listConversations()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } })
  })

  it('can refuse new messages while running ones go on, without recording them', async () => {
    const f = fixture({ defaultScript: ask })
    const id = await f.create()
    const other = await f.create()
    const accepted = await f.send(id)
    take(accepted)
    const letGo = f.chat.holdNewTurns()
    const again = f.chat.holdNewTurns()
    expect(await f.send(other, 'second')).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage: '正在切换账号或准备退出，这一条没有发出去，请稍后再发。' } })
    expect(await f.chat.submitTurn(f.input(other, 'third'), 'automation')).toMatchObject({ outcome: 'not-sent' })
    expect(await f.send(id)).toEqual(accepted)
    const approval = (await f.read(id)).pendingRequest!
    take(await f.chat.respondInteractiveRequest({ kind: 'permission', conversationId: id, requestId: approval.requestId, decision: 'allow-once' }))
    await f.idle()
    // A message that did go out is not called unsent now that its turn is over.
    expect(await f.send(id)).toEqual(accepted)
    letGo()
    letGo()
    expect(await f.send(other, 'second')).toMatchObject({ ok: false })
    again()
    take(await f.send(other, 'second'))
    f.chat.holdNewTurns()
    // Quitting does not stop halfway because the account changed as well.
    const quit = f.chat.holdNewTurns('released')
    await f.switchTo({ ...account, sessionRevision: 7 })
    expect(await f.send(other, 'fourth')).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })
    quit()
    take(await f.send(other, 'fourth'))
  })

  it('does not hand a message to a tool when blocked on credentials during a switch', async () => {
    const f = fixture()
    const id = await f.create()
    let release!: () => void
    const preparation = new Promise<void>(resolve => { release = resolve })
    f.beginTurn.mockImplementationOnce(() => preparation)
    const result = f.send(id)
    let barrier: Promise<void>
    try {
      await vi.waitFor(() => expect(f.beginTurn).toHaveBeenCalledOnce(), { timeout: 10000, interval: 20 })
      barrier = f.chat.quiesce()
    } finally {
      release()
    }
    await barrier
    expect(await result).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(f.operations[0].getCalls().sendMessage).toHaveLength(0)
    expect((await f.store.read(account)).conversations[0].receipts).toEqual([])
    await f.switchTo(account)
    take(await f.send(id))
    await f.idle()
  })

  it('validates request identifiers before any send, and rejects unsupported operations without native calls', async () => {
    const f = fixture()
    const id = await f.create()
    for (const value of [null, undefined, '', 'id 1', 'a_b', 'a'.repeat(65)]) {
      expect(await f.chat.sendMessage({ ...f.input(id), clientRequestId: value as string })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(await f.chat.selectAttachments()).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(await f.chat.getVoiceInputState()).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(await f.chat.openInNativeApp({ conversationId: id })).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    expect(f.beginTurn).not.toHaveBeenCalled()
  })

  describe('the outcome of a send', () => {
    const exited = new NativeChatAdapterError('TOOL_EXITED', 'private-raw')

    it('frees the number when the tool is gone and nothing had left for the site', async () => {
      const f = fixture({ defaultScript: { rejectWith: exited } })
      f.hasForwarded.mockReturnValue(false)
      const id = await f.create()
      expect(await f.chat.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'not-sent', error: { code: 'TOOL_EXITED' } })
      expect((await f.store.read(account)).conversations[0]).toMatchObject({ activeTurnId: null, receipts: [] })
      expect((await f.read(id)).messages).toEqual([])
      expect(f.events.some(e => e.type === 'turn-started' || e.type === 'turn-failed')).toBe(false)
      // The same draft can be sent again as it is, and starts one new attempt.
      f.chat.submitTurn(f.input(id), 'home')
      await vi.waitFor(() => expect(f.operations).toHaveLength(2))
      await f.idle()
    })

    it('frees the number when the tool plainly refuses the message', async () => {
      const f = fixture({ async onSendMessage(input) {
        return { accepted: false, code: 'CONTEXT_FULL', nativeSessionId: input.nativeSessionId, requestId: input.requestId } as never
      } })
      f.hasForwarded.mockReturnValue(false)
      const id = await f.create()
      expect(await f.chat.submitTurn(f.input(id), 'remote')).toMatchObject({ outcome: 'not-sent' })
      expect((await f.store.read(account)).conversations[0].receipts).toEqual([])
    })

    it('keeps the number and says so when a request had left but no answer came', async () => {
      const f = fixture({ defaultScript: { rejectWith: exited } })
      const id = await f.create()
      const unconfirmed = { outcome: 'unknown', error: { customerMessage: '未能确认上一次发送的结果，请先核对对话内容。' } }
      expect(await f.chat.submitTurn(f.input(id), 'automation')).toMatchObject(unconfirmed)
      expect(await f.chat.submitTurn(f.input(id), 'automation')).toMatchObject(unconfirmed)
      expect(f.operations).toHaveLength(1)
      // The conversation shows it as interrupted, never as something to simply retry.
      expect(f.events.find(e => e.type === 'turn-failed')).toMatchObject({ hasProgress: true })
      expect(await f.read(id)).toMatchObject({ runState: 'failed', lastStopHasProgress: true, activeTurnId: null })
      expect((await f.read(id)).messages[0]).toMatchObject({ role: 'user', content: f.input(id).text })
      expect(JSON.stringify(f.events)).not.toContain('private-raw')
      // A different message is not blocked by it.
      f.chat.submitTurn(f.input(id, 'second'), 'automation')
      await vi.waitFor(() => expect(f.operations).toHaveLength(2))
      await f.idle()
    })

    it('does not call it unsent while the tool may still be running', async () => {
      const f = fixture({ defaultScript: { rejectWith: exited }, closeReturnsFalse: true, forceTerminateError: new Error('stuck') })
      f.hasForwarded.mockReturnValue(false)
      const id = await f.create()
      expect(await f.chat.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'unknown' })
      expect((await f.store.read(account)).conversations[0].receipts).toMatchObject([{ status: 'interrupted' }])
    })

    it('starts no second tool until the last one is really gone, and says so on stop', async () => {
      const f = fixture({ defaultScript: ask, closeReturnsFalse: true, forceTerminateError: new Error('private-raw') })
      const id = await f.create()
      expect(await f.chat.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'accepted' })
      const blocked = { code: 'BACKEND_GUARD_BLOCKED', customerMessage: expect.stringContaining('还没有完全关闭') }
      expect(await f.chat.stopTurn({ conversationId: id })).toMatchObject({ ok: false, error: blocked })
      expect(await f.chat.submitTurn(f.input(id, 'second'), 'home')).toMatchObject({ outcome: 'not-sent', error: blocked })
      expect(f.operations).toHaveLength(1)
      // What was sent before is still answered from the record.
      expect(await f.chat.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'accepted' })
      // Other conversations go on, and so do signing out and quitting.
      const other = await f.create()
      expect(await f.chat.submitTurn(f.input(other), 'home')).toMatchObject({ outcome: 'accepted' })
      await f.chat.quiesce()
      await f.chat.accountSwitched()
      f.operations[0].setCloseReturnsFalse(false)
      expect(await f.chat.submitTurn(f.input(id, 'second'), 'home')).toMatchObject({ outcome: 'accepted' })
      expect(f.operations).toHaveLength(3)
      for (const tool of f.operations) tool.setCloseReturnsFalse(false)
      await f.chat.dispose()
    })

    it('tells the main process who is running, with the permission of this turn only', async () => {
      const f = fixture({ defaultScript: ask })
      const id = await f.create()
      take(await f.chat.updateConversationOptions({ conversationId: id, permissionMode: 'accept-edits' }))
      expect(await f.chat.submitTurn({ ...f.input(id), permissionMode: 'ask' }, 'remote')).toMatchObject({ outcome: 'accepted' })
      expect(f.chat.getActiveTurns()).toEqual([{ conversationId: id, origin: 'remote' }])
      expect(f.operations[0].getCalls().sendMessage).toMatchObject([{ permissionMode: 'ask' }])
      take(await f.chat.stopTurn({ conversationId: id }))
      expect(f.chat.getActiveTurns()).toEqual([])
    })
  })

  it('answers the next message even if the result of the last one could not be saved', async () => {
    const f = fixture()
    const id = await f.create()
    const update = f.store.update.bind(f.store)
    const failing = vi.spyOn(f.store, 'update').mockImplementation(async (lease, change) => update(lease, draft => {
      const running = draft.conversations[0].activeTurnId
      const result = change(draft)
      if (running && !draft.conversations[0].activeTurnId) throw new Error('disk full')
      return result
    }))
    take(await f.send(id))
    await f.idle()
    expect((await f.store.read(account)).conversations[0].activeTurnId).toBeTruthy()
    failing.mockRestore()
    take(await f.chat.updateConversationOptions({ conversationId: id, reasoningEffort: 'high' }))
    expect((await f.store.read(account)).conversations[0]).toMatchObject({
      activeTurnId: null, lastStopReason: 'app-restarted', lastStopHasProgress: true,
    })
    take(await f.send(id, 'second'))
    await f.idle()
    expect((await f.store.read(account)).conversations[0]).toMatchObject({ activeTurnId: null, lastStopReason: null })
  })

  it('offers the newest still answering home conversation, never a manual stop or a remote turn', async () => {
    const f = fixture({ defaultScript: ask })
    const first = await f.create('codex')
    const second = await f.create('dsh')
    const remote = await f.create('claude')
    const one = take(await f.send(first))
    const two = take(await f.send(second))
    if (!one.accepted || !two.accepted) throw new Error('expected both replies to be running')
    expect(await f.chat.submitTurn(f.input(remote), 'remote')).toMatchObject({ outcome: 'accepted' })
    expect(f.chat.getUnfinishedHomeTurn()).toEqual({ conversationId: second, turnId: two.turnId })
    const stopping = f.chat.stopTurn({ conversationId: second })
    expect(f.chat.getUnfinishedHomeTurn()).toEqual({ conversationId: first, turnId: one.turnId })
    take(await stopping)
    take(await f.chat.stopTurn({ conversationId: first }))
    expect(f.chat.getUnfinishedHomeTurn()).toBeNull()
    await f.chat.quiesce()
  })

  it('marks a turn left behind by a crash as interrupted before anything else', async () => {
    const f = fixture()
    const id = await f.create()
    take(await f.send(id))
    await f.idle()
    await f.store.update(account, draft => {
      const record = draft.conversations[0]
      record.activeTurnId = record.receipts[0].turnId
      record.receipts[0].status = 'pending'
    })
    await f.chat.dispose()
    const again = f.build()
    expect(await again.submitTurn(f.input(id), 'home')).toMatchObject({ outcome: 'unknown' })
    expect((await f.store.read(account)).conversations[0]).toMatchObject({
      activeTurnId: null, lastStopReason: 'app-restarted', lastStopHasProgress: true, receipts: [{ status: 'interrupted' }],
    })
  })

  it('takes nothing a tool sends after the stop, however fast it comes', async () => {
    const f = fixture({ defaultScript: { ...ask, deltas: ['先说'] } })
    const id = await f.create()
    take(await f.send(id))
    await vi.waitFor(async () => expect((await f.read(id)).pendingRequest).toBeTruthy())
    const operation = f.operations[0]
    const { sendMessage: [sent], } = operation.getCalls()
    const stop = operation.stopTurn
    operation.stopTurn = input => {
      operation.emitEvent({ type: 'text-delta', nativeSessionId: input.nativeSessionId, turnId: input.turnId ?? 'x', requestId: sent.requestId, delta: '后来的' })
      return stop(input)
    }
    take(await f.chat.stopTurn({ conversationId: id }))
    expect((await f.read(id)).messages.map(m => m.content)).toEqual([f.input(id).text, '先说'])
    expect(f.events.at(-1)).not.toMatchObject({ type: 'message-delta' })
  })

  it('starts each tool once for the list, the default, the options and the first message, and again after a change', async () => {
    const f = fixture()
    await Promise.all([f.chat.listProviders(), f.chat.getDefaultProvider(), f.chat.getProviderOptions({ providerId: 'codex' })])
    expect(f.readOptions.mock.calls.flat().sort()).toEqual(['claude', 'codex', 'dsh'])
    await f.chat.getDefaults({ providerId: 'codex' })
    expect(f.readOptions).toHaveBeenCalledTimes(3)
    const id = await f.create()
    f.readOptions.mockClear()
    take(await f.send(id))
    await f.idle()
    take(await f.send(id, 'second'))
    await f.idle()
    expect(f.readOptions).not.toHaveBeenCalled()
    await f.chat.toolsChanged()
    expect(f.readOptions).toHaveBeenCalledTimes(3)
    expect(f.events.at(-1)).toMatchObject({ type: 'providers-changed' })
    f.readOptions.mockClear()
    await f.switchTo({ ...account, sessionRevision: 7 })
    await f.chat.getProviderOptions({ providerId: 'codex' })
    expect(f.readOptions).toHaveBeenCalledTimes(1)
  })

  it('reads the list again once the site can be reached, starting only the tools it knows nothing about', async () => {
    const f = fixture()
    await f.chat.listProviders()
    f.readOptions.mockClear()
    await f.chat.refreshProviders()
    expect(f.readOptions).not.toHaveBeenCalled()
    expect(f.events.at(-1)).toMatchObject({ type: 'providers-changed' })
    const offered = f.listAccountModels.getMockImplementation()!
    f.listAccountModels.mockRejectedValue(new Error('offline'))
    await f.chat.toolsChanged()
    expect(f.events.at(-1)).toMatchObject({ snapshot: { providers: [{ availability: 'unavailable' }, { availability: 'unavailable' }, { availability: 'unavailable' }] } })
    f.listAccountModels.mockImplementation(offered)
    f.readOptions.mockClear()
    await f.chat.refreshProviders()
    expect(f.readOptions).toHaveBeenCalledTimes(3)
    expect(f.events.at(-1)).toMatchObject({ type: 'providers-changed', snapshot: { providers: [{ availability: 'ready' }, { availability: 'ready' }, { availability: 'ready' }] } })
  })

  it('fills a list that lacks the models of the account, without starting a tool in vain or too often', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const f = fixture()
      const told = () => f.events.filter(({ type }) => type === 'providers-changed').length
      await f.chat.listProviders()
      const asked = f.listAccountModels.mock.calls.length
      await f.chat.fillProviders()
      expect([told(), f.listAccountModels.mock.calls.length]).toEqual([0, asked])

      const offered = f.listAccountModels.getMockImplementation()!
      f.listAccountModels.mockRejectedValue(new Error('offline'))
      await f.chat.toolsChanged()
      f.readOptions.mockClear()
      f.listAccountModels.mockClear()
      // The balance can be read but the models still cannot: one question, no tool started, nothing said.
      await f.chat.fillProviders()
      expect([told(), f.listAccountModels.mock.calls.length, f.readOptions.mock.calls.length]).toEqual([1, 1, 0])
      f.listAccountModels.mockImplementation(offered)
      vi.setSystemTime(Date.now() + providerFillGapMs - 1)
      await f.chat.fillProviders()
      expect(told()).toBe(1)
      vi.setSystemTime(Date.now() + 1)
      await f.chat.fillProviders()
      expect(f.events.at(-1)).toMatchObject({ type: 'providers-changed', snapshot: { providers: [{ availability: 'ready' }, { availability: 'ready' }, { availability: 'ready' }] } })
      vi.setSystemTime(Date.now() + providerFillGapMs)
      await f.chat.fillProviders()
      expect(told()).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not take the answer of a read that set out before the site could be reached', async () => {
    const f = fixture()
    const offered = f.listAccountModels.getMockImplementation()!
    const lost: Array<() => void> = []
    f.listAccountModels.mockImplementation(() => new Promise((_resolve, reject) => { lost.push(() => reject(new Error('timeout'))) }))
    const early = f.chat.toolsChanged()
    await vi.waitFor(() => expect(lost).toHaveLength(3))
    f.listAccountModels.mockImplementation(offered)
    await f.chat.refreshProviders()
    for (const lose of lost) lose()
    await early
    const told = f.events.filter(({ type }) => type === 'providers-changed')
    expect(told).toHaveLength(1)
    expect(told[0]).toMatchObject({ snapshot: { providers: [{ availability: 'ready' }, { availability: 'ready' }, { availability: 'ready' }] } })
  })

  it('tells nobody about a list that arrives after somebody else signed in', async () => {
    const f = fixture()
    const answers: Array<() => void> = []
    f.listAccountModels.mockImplementation(() => new Promise((resolve) => { answers.push(() => resolve(['fake-model-standard'])) }))
    const late = f.chat.refreshProviders()
    await vi.waitFor(() => expect(answers).toHaveLength(3))
    await f.switchTo({ ...account, userId: 315, sessionRevision: 7 })
    for (const answer of answers) answer()
    await late
    expect(f.events.filter(({ type }) => type === 'providers-changed')).toEqual([])
  })

  it('asks the tool again after it turned a message down', async () => {
    const f = fixture({ openPermissionModeOverride: 'full-access' })
    const id = await f.create()
    f.readOptions.mockClear()
    await f.send(id)
    expect(f.readOptions).not.toHaveBeenCalled()
    await f.send(id)
    expect(f.readOptions).toHaveBeenCalledTimes(1)
  })

  it('keeps answering while the same sign-in is renewed in the background', async () => {
    const f = fixture({ defaultScript: { delayMs: 60, deltas: ['还在', '回答'], completionText: '还在回答' } })
    const id = await f.create()
    take(await f.send(id))
    // Renewing hands out a new object with the same content, and no account switch.
    f.renew()
    await f.idle()
    expect(f.events.at(-1)).toMatchObject({ type: 'conversation-updated', conversation: { runState: 'idle', lastStopReason: null } })
    expect((await f.read(id)).messages.at(-1)).toMatchObject({ content: '还在回答', status: 'completed' })
  })

  it('opens a fresh session after the very first message was stopped before it left', async () => {
    const f = fixture()
    const id = await f.create()
    f.hasForwarded.mockReturnValue(false)
    const write = f.store.update
    const stopping = vi.spyOn(f.store, 'update').mockImplementation(async (lease, change) => {
      const result = await write(lease, change)
      const saved = (await f.store.read(account)).conversations[0]
      // The number of the session is on disk, the message is not yet on its way.
      if (saved?.nativeSessionId && saved.activeTurnId) void f.chat.stopTurn({ conversationId: id })
      return result
    })
    expect(await f.send(id)).toMatchObject({ ok: false, error: { code: 'TURN_NOT_RUNNING' } })
    stopping.mockRestore()
    await f.idle()
    expect(f.operations[0].getCalls().sendMessage).toEqual([])
    expect((await f.store.read(account)).conversations[0]).toMatchObject({ nativeSessionId: null, receipts: [], activeTurnId: null })
    f.hasForwarded.mockReturnValue(true)
    expect(await f.send(id, 'second')).toMatchObject({ ok: true })
    expect(f.resumedIds).toEqual([null, null])
  })

  it.each(['codex', 'dsh'] as const)('%s: refuses a message that no longer fits before anything is sent, and only in that conversation', async providerId => {
    const f = fixture()
    const id = await f.create(providerId)
    f.lastRequestBytes.mockReturnValue(20 * 1024 * 1024)
    take(await f.send(id))
    await f.idle()
    f.lastRequestBytes.mockReturnValue(nativeChatRequestLimitBytes - 100)
    take(await f.send(id, 'second'))
    await f.idle()
    const before = (await f.store.read(account)).conversations[0]
    const events = f.events.length
    expect(await f.send(id, 'third')).toMatchObject({
      ok: false, error: { code: 'ATTACHMENT_LIMIT_EXCEEDED', customerMessage: conversationTooLargeMessage },
    })
    await f.idle()
    expect(f.operations).toHaveLength(2)
    expect(f.events.slice(events)).toEqual([])
    expect((await f.store.read(account)).conversations[0]).toEqual(before)
    take(await f.send(await f.create(providerId), 'elsewhere'))
  })

  it('counts new pictures at the size they travel in', async () => {
    const f = fixture()
    const id = await f.create('codex')
    f.lastRequestBytes.mockReturnValue(26 * 1024 * 1024)
    take(await f.send(id))
    await f.idle()
    const picture = (megabytes: number) => ({ images: [{ mimeType: 'image/png' as const, bytes: Buffer.alloc(megabytes * 1024 * 1024) }] })
    expect(await f.chat.hosted.submitTurn(f.input(id, 'second'), 'group', picture(4))).toMatchObject({
      outcome: 'not-sent', error: { customerMessage: conversationTooLargeMessage },
    })
    expect(await f.chat.hosted.submitTurn(f.input(id, 'second'), 'group', picture(3))).toMatchObject({ outcome: 'accepted' })
  })

  it.each(['codex', 'claude'] as const)('%s: after a conversation turned out not to fit, only Claude Code may try again, because it shortens its own', async providerId => {
    const f = fixture({ defaultScript: { deltas: [], emitTurnFailed: mapErrorToNativeChatError(new NativeChatAdapterError('ATTACHMENT_LIMIT_EXCEEDED', 'full')) } })
    const id = await f.create(providerId)
    f.lastRequestBytes.mockReturnValue(providerId === 'claude' ? nativeChatRequestLimitBytes : 0)
    take(await f.send(id))
    await f.idle()
    expect(await f.send(id, 'second')).toMatchObject({ ok: providerId === 'claude' })
  })

  describe.each(['codex', 'claude'] as const)('%s without a network', providerId => {
    const unsent = { code: 'NETWORK_ERROR', customerMessage: '网络断了，没有发出去。连上网后再试。' }
    const offline = () => safeAccountError(new Error('net::ERR_INTERNET_DISCONNECTED'))

    it('says so when the conversation cannot be opened from the home page', async () => {
      const f = fixture()
      f.listAccountModels.mockRejectedValue(offline())
      expect(await f.chat.createConversation({ providerId, permissionMode: 'ask' })).toMatchObject({ ok: false, error: unsent })
      expect(take(await f.chat.listProviders({ includeUnverified: true })).providers.find(({ id }) => id === providerId)).toMatchObject({
        availability: 'unavailable', unavailableReason: networkFailureMessages.offline,
      })
    })

    it('says so when the key cannot be looked up, sends nothing again by itself, and takes the same number later', async () => {
      const f = fixture()
      const id = await f.create(providerId)
      f.hasForwarded.mockReturnValue(false)
      f.beginTurn.mockRejectedValueOnce(offline())
      expect(await f.send(id)).toMatchObject({ ok: false, error: unsent })
      await f.idle()
      expect(f.operations[0].getCalls().sendMessage).toHaveLength(0)
      expect(f.beginTurn).toHaveBeenCalledTimes(1)
      f.hasForwarded.mockReturnValue(true)
      take(await f.send(id))
    })

    it('does not call a message unsent that may have left', async () => {
      const f = fixture({ async onSendMessage() { throw offline() } })
      const id = await f.create(providerId)
      const result = await f.send(id)
      expect(result).toMatchObject({ ok: false, error: { code: 'SEND_UNCONFIRMED' } })
      expect(JSON.stringify([result, f.events])).not.toContain('没有发出去')
    })

    it('leaves other failures as they were', async () => {
      const f = fixture()
      const id = await f.create(providerId)
      f.beginTurn.mockRejectedValueOnce(safeAccountError(new Error('boom')))
      expect(await f.send(id)).toMatchObject({ ok: false, error: { code: 'PROVIDER_UNAVAILABLE', customerMessage: '当前对话服务暂不可用，请稍后再试。' } })
    })
  })

  it('keeps the session when something else than opening it failed', async () => {
    const f = fixture()
    const id = await f.create()
    await f.send(id)
    await f.idle()
    // The last result was never confirmed, although the tool may have said something.
    await f.store.update(account, draft => { draft.conversations[0].receipts[0].status = 'interrupted' })
    f.beginTurn.mockRejectedValueOnce(new Error('offline'))
    expect(await f.send(id, 'second')).toMatchObject({ ok: false })
    await f.idle()
    expect((await f.store.read(account)).conversations[0].nativeSessionId).toBe('native-' + id)
  })

  it('cancels a message that is stopped before the conversation has even been read', async () => {
    const f = fixture()
    const id = await f.create()
    const sending = f.chat.submitTurn(f.input(id), 'home')
    const stopping = f.chat.stopTurn({ conversationId: id })
    expect(await stopping).toMatchObject({ ok: true })
    expect(await sending).toMatchObject({ outcome: 'not-sent' })
    expect(f.operations).toHaveLength(0)
  })

  it('lets go at once when stopped while the key is still being looked up', async () => {
    const f = fixture()
    const id = await f.create()
    f.hasForwarded.mockReturnValue(false)
    f.beginTurn.mockImplementationOnce(() => new Promise(() => {}))
    const sending = f.send(id)
    await vi.waitFor(() => expect(f.beginTurn).toHaveBeenCalled())
    take(await f.chat.stopTurn({ conversationId: id }))
    expect(await sending).toMatchObject({ ok: false })
    expect(await f.send(id)).toMatchObject({ ok: true })
  })

  it('does not send a message that was stopped while the last tool was still being put away', async () => {
    const f = fixture({ defaultScript: { deltas: ['好'], completionText: '好' }, closeDelayMs: 300 })
    const id = await f.create()
    let next: ReturnType<typeof f.chat.submitTurn> | undefined
    let stopped: ReturnType<typeof f.chat.stopTurn> | undefined
    f.chat.subscribe(event => {
      if (event.type !== 'turn-completed' || next) return
      next = f.chat.submitTurn(f.input(id, 'second'), 'home')
      stopped = new Promise(resolve => setTimeout(resolve, 20)).then(() => f.chat.stopTurn({ conversationId: id }))
    })
    expect(await f.send(id)).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(stopped).toBeDefined())
    expect(await stopped).toMatchObject({ ok: true })
    expect(await next).toMatchObject({ outcome: 'not-sent' })
    await f.idle()
    expect(f.operations.flatMap(operation => operation.getCalls().sendMessage)).toHaveLength(1)
    // Its number was never used, so the customer may send the same draft after all.
    expect(await f.send(id, 'second')).toMatchObject({ ok: true })
  })

  it('takes the next message as soon as the answer is complete on screen', async () => {
    const f = fixture({ defaultScript: { deltas: ['好'], completionText: '好' } })
    const id = await f.create()
    let next: Promise<unknown> | undefined
    f.chat.subscribe(event => {
      if (event.type === 'turn-completed' && !next) next = f.send(id, 'second')
    })
    expect(await f.send(id)).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(next).toBeDefined())
    expect(await next).toMatchObject({ ok: true })
    await f.idle()
    expect((await f.read(id)).messages.filter(message => message.role === 'assistant')).toHaveLength(2)
  })

  it.each([
    ['the tool could not answer', 'native-chat.read-options.failed', (f: ReturnType<typeof fixture>) => f, 'app-server exited', 'unavailable'],
    ['the account could not be asked', 'native-chat.account-models.failed', (f: ReturnType<typeof fixture>) => {
      f.listAccountModels.mockRejectedValue(runtimeError('NETWORK_ERROR'))
      return f
    }, 'NETWORK_ERROR', 'unavailable'],
    ['the account names none', 'native-chat.account-models.failed', (f: ReturnType<typeof fixture>) => {
      f.listAccountModels.mockResolvedValue([])
      return f
    }, 'MODEL_UNAVAILABLE', 'not-configured'],
  ])('leaves a redacted reason in the log when the models are missing because %s', async (_, event, arrange, reason, shown) => {
    const log = vi.fn()
    const readOptionsError = event === 'native-chat.read-options.failed' ? new Error('app-server exited sk-private123456789') : undefined
    const { chat } = arrange(fixture({ readOptionsError }, { log }))
    const { providers } = take(await chat.listProviders({ includeUnverified: true }))
    expect(providers.map(({ id, availability }) => [id, availability])).toContainEqual(['codex', shown])
    expect(log).toHaveBeenCalledWith(event, { providerId: 'codex', reason: expect.stringContaining(reason) })
    expect(JSON.stringify(log.mock.calls)).not.toContain('private123456789')
  })

  it('logs only the tool, the step and the time, and forgets the tool after a failed turn', async () => {
    const timings: NativeChatTiming[] = []
    const forgetTool = vi.fn()
    const f = fixture({}, { onTiming: timing => { timings.push(timing) }, forgetTool })
    const id = await f.create()
    expect((await f.chat.sendMessage(f.input(id))).ok).toBe(true)
    await f.idle()
    expect(timings.map(({ step }) => step).slice(0, 2)).toEqual(['prepare', 'open'])
    for (const timing of timings) {
      expect(timing).toEqual({ providerId: 'codex', step: timing.step, milliseconds: expect.any(Number) })
    }
    expect(forgetTool).not.toHaveBeenCalled()
    f.beginTurn.mockRejectedValueOnce(new Error('lost'))
    expect((await f.chat.sendMessage(f.input(id, 'second'))).ok).toBe(false)
    expect(forgetTool).toHaveBeenCalledWith('codex')
    await f.chat.toolsChanged()
    expect(forgetTool).toHaveBeenLastCalledWith(undefined)
  })
})
