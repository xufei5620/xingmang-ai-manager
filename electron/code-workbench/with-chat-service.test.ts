import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeNativeChatAdapter, type FakeNativeChatAdapterConfig } from '../native-chat/fake-adapter.test-support'
import { createChatDomain } from '../native-chat/service'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import type { NativeChatAdapterOpenOrResumeSessionInput } from '../native-chat/types'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import { connectWorkbenchChat } from './chat-host'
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
function createFixture(skip: (note: string) => never, config: FakeNativeChatAdapterConfig) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'xm-code-chat-')))
  const project = path.join(root, '小店')
  mkdirSync(project)
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const sessions: NativeChatAdapterOpenOrResumeSessionInput[] = []
  let requests = 0

  /** 一次打开软件。 */
  function start() {
    const chat = createChatDomain({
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
    // 对话服务给出 hosted 以后，这两条自己就开始跑。
    const connected = connectWorkbenchChat(chat) ?? skip('the chat service has nothing for the main process yet')
    const workbench = createCodeWorkbench({
      chat: connected, store: createCodeWorkbenchStore(path.join(root, 'data')),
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
  it('runs every window in the folder the customer chose, and goes on with the same tool session after a restart', async ({ skip }) => {
    const { project, sessions, start } = createFixture(skip, { defaultScript: { deltas: ['好', '了'], completionText: '好了' } })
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

  it('shows what waits for an answer, and an approval given there reaches the tool', async ({ skip }) => {
    const { start } = createFixture(skip, { defaultScript: { requireApproval: { approvalId: 'a1', toolName: 'bash', summary: '安装', arguments: { command: 'npm install' }, allowedDecisions: ['allow-once', 'deny'] }, completionText: '好了' } })
    const app = start()
    const { projectId } = take(await app.service.addProject()).project!
    const { conversationId } = take(await app.service.createConversation({ projectId, providerId: 'claude' }))
    await app.say(conversationId, '安装依赖')
    const waiting = await vi.waitFor(async () => {
      const [conversation] = await app.conversations()
      expect(conversation).toMatchObject({ state: 'awaiting-approval', approval: { command: 'npm install' } })
      return conversation
    })
    take(await app.chat.respondInteractiveRequest({ kind: 'permission', conversationId, requestId: waiting.approval!.requestId, decision: 'allow-once' }))
    await vi.waitFor(async () => expect((await app.conversations())[0].state).toBe('done'))
  })
})
