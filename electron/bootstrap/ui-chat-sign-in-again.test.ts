import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeNativeChatAdapter } from '../native-chat/fake-adapter.test-support'
import { createChatDomain } from '../native-chat/service'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import { take } from '../native-chat/service-scope'
import type { UiAccountLease } from '../ui-bridge/core/common'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** 真的对话服务，只有工具是假的；没有人时只停、有人了才说（ui-services.ts 的 settleChat）。 */
function createHarness() {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'xm-chat-expiry-')))
  let lease: UiAccountLease | null = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  const chat = createChatDomain({
    currentLease: () => lease,
    createRuntime: ({ providerId, conversationId }) => {
      const adapter = createFakeNativeChatAdapter({
        providerId: providerId === 'dsh' ? 'deepseek' : providerId,
        defaultScript: { requireApproval: { approvalId: 'a', toolName: 'bash', summary: '查看状态', arguments: { command: 'git status' }, allowedDecisions: ['allow-once', 'deny'] } },
      })
      const open = adapter.openOrResumeSession
      adapter.openOrResumeSession = (input) => open({ ...input, nativeSessionId: input.nativeSessionId ?? `native-${conversationId}` })
      return { adapter, beginTurn: async () => undefined, endTurn: () => undefined, hasForwarded: () => true, getSensitiveValues: () => [] }
    },
    store: createNativeChatIndexStore(root),
    listAccountModels: async () => ['fake-model-standard'],
    chooseFolder: async () => null,
    defaultProjectPath: (current) => path.join(root, 'project', String(current.userId)),
  })
  cleanups.push(async () => {
    await chat.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    chat,
    async expire() { lease = null; await chat.quiesce() },
    async signIn(userId: number, sessionRevision: number) { lease = { siteId: 'xm', userId, sessionRevision }; await chat.accountSwitched() },
  }
}

describe('chat after the sign-in expired', () => {
  it('lets the same person go on where the answer was cut off', async () => {
    const { chat, expire, signIn } = createHarness()
    const { conversationId } = take(await chat.createConversation({ providerId: 'codex', permissionMode: 'ask' }))
    take(await chat.sendMessage({ conversationId, clientRequestId: 'one', text: '第一句' }))
    await vi.waitFor(async () => expect(take(await chat.getConversation({ conversationId })).runState).toBe('awaiting-answer'))
    await expire()
    expect((await chat.getConversation({ conversationId })).ok).toBe(false)
    await signIn(7, 3)
    expect(take(await chat.listConversations()).items.map((item) => item.conversationId)).toEqual([conversationId])
    const detail = take(await chat.getConversation({ conversationId }))
    expect(detail.messages[0].content).toBe('第一句')
    expect(detail).toMatchObject({ runState: 'idle' })
    expect(take(await chat.sendMessage({ conversationId, clientRequestId: 'two', text: '第二句' }))).toMatchObject({ accepted: true })
  })

  it('shows nothing of the last person to somebody else', async () => {
    const { chat, expire, signIn } = createHarness()
    const { conversationId } = take(await chat.createConversation({ providerId: 'codex', permissionMode: 'ask' }))
    await expire()
    await signIn(8, 3)
    expect(take(await chat.listConversations()).items).toEqual([])
    expect((await chat.getConversation({ conversationId })).ok).toBe(false)
  })
})
