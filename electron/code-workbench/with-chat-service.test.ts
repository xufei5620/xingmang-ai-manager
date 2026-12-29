import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeNativeChatAdapter, type FakeNativeChatAdapterConfig } from '../native-chat/fake-adapter.test-support'
import { createClaudeTranscriptParser } from '../native-chat/history/claude'
import { readCodexTurn } from '../native-chat/history/codex'
import { createDeepSeekTranscriptParser } from '../native-chat/history/deepseek'
import { buildHistoryPathScope } from '../native-chat/history/transcript'
import { createChatDomain } from '../native-chat/service'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import type { NativeChatHistory } from '../native-chat/service-rooms'
import { mapErrorToNativeChatError, NativeChatAdapterError, type NativeChatAdapterOpenOrResumeSessionInput } from '../native-chat/types'
import type { ChatDomainEvent } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import { createCodeWorkbench } from './service'
import { createCodeWorkbenchStore } from './store'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const account: UiAccountLease = { siteId: 'xm', userId: 314, sessionRevision: 6 }

function take<T>(result: UiResult<T, string>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.data
}

// 真的对话服务和真的存盘，只有 AI 工具是假的。
function createFixture(config: FakeNativeChatAdapterConfig) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'xm-code-chat-')))
  const project = path.join(root, '小店')
  mkdirSync(project)
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const sessions: NativeChatAdapterOpenOrResumeSessionInput[] = []
  let requests = 0

  /** 一次打开软件。 */
  function start(history?: NativeChatHistory) {
    const chat = createChatDomain({
      history,
      currentLease: () => account,
      createRuntime({ providerId, conversationId }) {
        const adapter = createFakeNativeChatAdapter({ ...config, providerId: providerId === 'dsh' ? 'deepseek' : providerId })
        const open = adapter.openOrResumeSession
        adapter.openOrResumeSession = async (input) => {
          sessions.push(input)
          return { ...await open({ ...input, nativeSessionId: input.nativeSessionId ?? `native-${conversationId}` }), resumed: !!input.nativeSessionId }
        }
        return { adapter, beginTurn: async () => undefined, endTurn: () => undefined, hasForwarded: () => true, getSensitiveValues: () => [] }
      },
      store: createNativeChatIndexStore(path.join(root, 'chat')),
      chooseFolder: async () => null,
      listAccountModels: async () => ['fake-model-standard'],
      defaultProjectPath: () => path.join(root, 'workspace'),
    })
    cleanups.push(chat.dispose)
    const workbench = createCodeWorkbench({
      chat, store: createCodeWorkbenchStore(path.join(root, 'data')),
      readChanges: async () => ({ status: 'ready', files: [], truncated: false }), homeDirectory: root,
      captureAccount: () => ({ lease: account, isCurrent: () => true }), chooseFolder: async () => project, isFolder: () => true,
      openFolder: async () => undefined, now: () => new Date(), createId: () => 'project-1',
      setTimer(callback, delayMs) {
        const timer = setTimeout(callback, delayMs)
        return () => clearTimeout(timer)
      },
      onError: (step, error) => { throw new Error(step, { cause: error }) },
    })
    async function close() {
      await workbench.prepareToQuit()
      workbench.dispose()
      await chat.dispose()
    }
    cleanups.push(close)
    return {
      chat, close, service: workbench.service,
      async conversations() { return take(await workbench.service.getWorkspace()).projects[0].conversations },
      say: async (conversationId: string, text: string) => take(await chat.sendMessage({ conversationId, clientRequestId: `request-${requests += 1}`, text, permissionMode: 'ask' })),
    }
  }
  return { project, sessions, start }
}

describe('coding workspace on the real chat service', () => {
  it.each(['claude', 'codex', 'dsh'] as const)('only opens an unconfirmed %s turn even when the failure event says network error', async providerId => {
    const text = '写一份说明'
    const { start, project } = createFixture({ defaultScript: { rejectWith: new NativeChatAdapterError('NETWORK_ERROR', 'offline') } })
    const first = start()
    const { projectId } = take(await first.service.addProject()).project!
    const { conversationId } = take(await first.service.createConversation({ projectId, providerId }))
    const events: ChatDomainEvent[] = []
    first.chat.subscribe(event => events.push(event))
    const result = await first.chat.sendMessage({ conversationId, clientRequestId: 'first', text, permissionMode: 'ask' })
    expect(result).toMatchObject({ ok: false, error: { code: 'SEND_UNCONFIRMED' } })
    expect(events.find(event => event.type === 'turn-failed')).toMatchObject({
      error: { code: 'NETWORK_ERROR' }, requestSent: true, hasProgress: true, sendUnconfirmed: true,
    })

    // 走列表的继续入口，连点也不能把旧卡片上的“继续”送进这段对话。
    const host = path.join(__dirname, '../../xingmang/panels/host')
    const { createCodeSession } = await import(/* @vite-ignore */ pathToFileURL(path.join(host, 'code/code-session.ts')).href)
    const { createChatSession } = await import(/* @vite-ignore */ pathToFileURL(path.join(host, 'chat/chat-session.ts')).href)
    async function openOnly(app: typeof first) {
      const [entry] = await app.conversations()
      expect(entry.state).toBe('failed')
      expect.soft(entry).not.toHaveProperty('hasProgress')
      const send = vi.spyOn(app.chat, 'sendMessage')
      const options = { now: () => new Date(), notify: vi.fn() }
      const chat = createChatSession({ ...options, chat: app.chat, createId: () => 'next' })
      const code = createCodeSession({ ...options, chat, setTimer: () => () => undefined })
      const disconnect = code.connect(app.service)
      await code.reload()
      await Promise.all([code.resume(projectId, conversationId), code.resume(projectId, conversationId)])
      expect(chat.getState().conversations[conversationId]).toMatchObject({ status: 'ready', detail: { conversationId } })
      expect.soft(send).not.toHaveBeenCalled()
      disconnect()
    }
    await openOnly(first)
    await first.close()

    // 工具只存下了客户的问题。历史解析会补一条空的结束记录，对话服务仍须防止重发原话。
    const scope = buildHistoryPathScope([project], project)
    const claude = createClaudeTranscriptParser(() => scope)
    claude.row({ type: 'user', uuid: 'question', message: { content: text } })
    const deepseek = createDeepSeekTranscriptParser(scope)
    deepseek.row({ type: 'turn/start', data: { turn: 1 } })
    deepseek.row({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
    const messages = providerId === 'codex' ? readCodexTurn({
      id: 'native', status: 'interrupted', items: [{ type: 'userMessage', id: 'question', content: [{ type: 'text', text }] }],
    }, scope).messages : (providerId === 'claude' ? claude : deepseek).finish().messages
    const second = start(async () => ({ ok: true, data: {
      messages, incomplete: false, hasEarlier: false, nextBeforeMessageId: null, title: null, modelId: null, updatedAt: null,
    } }))
    await openOnly(second)
    expect(take(await second.chat.getConversation({ conversationId })).messages).toMatchObject([
      { role: 'user', content: text }, { role: 'assistant', content: '', hasProgress: true, requestSent: true },
    ])
  })

  it('retains real progress after an acknowledged turn fails with the same network error', async () => {
    const { start } = createFixture({ defaultScript: {
      deltas: ['先写提纲'], emitTurnFailed: mapErrorToNativeChatError({ code: 'NETWORK_ERROR' }),
    } })
    const first = start()
    const { projectId } = take(await first.service.addProject()).project!
    const { conversationId } = take(await first.service.createConversation({ projectId, providerId: 'claude' }))
    await first.say(conversationId, '写一份说明')
    expect((await first.conversations())[0]).toMatchObject({ state: 'failed', hasProgress: true })
    await first.close()
    expect((await start().conversations())[0]).toMatchObject({ state: 'failed', hasProgress: true })
  })

  it('runs every window in the folder the customer chose, and goes on with the same tool session after a restart', async () => {
    const { project, sessions, start } = createFixture({ defaultScript: { deltas: ['好', '了'], completionText: '好了' } })
    const first = start()
    const { projectId } = take(await first.service.addProject()).project!
    const ids = [take(await first.service.createConversation({ projectId, providerId: 'codex' })).conversationId, take(await first.service.createConversation({ projectId, providerId: 'claude' })).conversationId]
    await first.say(ids[0], '把首页改成蓝色')
    await vi.waitFor(async () => expect((await first.conversations()).map(({ state }) => state)).toEqual(['done', 'idle']))
    expect((await first.conversations())[0].title).toBe('把首页改成蓝色')
    expect(sessions).toMatchObject([{ projectFolder: project }])
    await first.close()

    const second = start()
    expect((await second.conversations()).map(({ conversationId, state }) => [conversationId, state])).toEqual([[ids[0], 'done'], [ids[1], 'idle']])
    expect(take(await second.service.openConversation({ projectId, conversationId: ids[0] }))).toEqual({ resumed: true })
    expect(take(await second.chat.getConversation({ conversationId: ids[0] }))).toMatchObject({ conversationId: ids[0], messages: [] })
    await second.say(ids[0], '再加一个按钮')
    await vi.waitFor(() => expect(sessions).toHaveLength(2))
    expect(sessions[1]).toMatchObject({ projectFolder: project, nativeSessionId: `native-${ids[0]}` })
    expect(take(await second.service.openConversation({ projectId, conversationId: ids[1] }))).toEqual({ resumed: true })
  })

  it('shows what waits for an answer, and an approval given there reaches the tool', async () => {
    const { start } = createFixture({ defaultScript: { requireApproval: { approvalId: 'a1', toolName: 'bash', summary: '安装', arguments: { command: 'npm install' }, allowedDecisions: ['allow-once', 'deny'] }, completionText: '好了' } })
    const app = start()
    const { projectId } = take(await app.service.addProject()).project!
    const { conversationId } = take(await app.service.createConversation({ projectId, providerId: 'claude' }))
    await app.say(conversationId, '安装依赖')
    const waiting = await vi.waitFor(async () => {
      const [conversation] = await app.conversations()
      expect(conversation).toMatchObject({ state: 'awaiting-approval', approval: { runsCommand: true } })
      return conversation
    })
    take(await app.chat.respondInteractiveRequest({ kind: 'permission', conversationId, requestId: waiting.approval!.requestId, decision: 'allow-once' }))
    await vi.waitFor(async () => expect((await app.conversations())[0].state).toBe('done'))
  })
})
