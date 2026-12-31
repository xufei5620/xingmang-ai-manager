import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, vi } from 'vitest'
import type { ChatDomainEvent, ChatSendMessageInput } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createFakeNativeChatAdapter, type FakeNativeChatAdapter, type FakeNativeChatAdapterConfig } from './fake-adapter.test-support'
import { createChatDomain, type NativeChatService } from './service'
import { createNativeChatDrafts } from './service-drafts'
import { createNativeChatIndexStore } from './service-index'
import type { NativeChatRuntimeFactory, ServiceProviderId } from './service-model'
import { take } from './service-scope'

const cleanups: (() => Promise<void>)[] = []

/** Call it after each test. */
export async function cleanUpServices(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}

export const account: UiAccountLease = { siteId: 'xm', userId: 314, sessionRevision: 6 }

/** The real service with fake tools, a fake account and a data folder of its own. */
export function fixture(config: FakeNativeChatAdapterConfig = {}, extra: Partial<Parameters<typeof createChatDomain>[0]> = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'xm-chat-flow-')))
  const store = createNativeChatIndexStore(root)
  const events: ChatDomainEvent[] = []
  const operations: FakeNativeChatAdapter[] = []
  const beginTurn = vi.fn(async (_: { requestId: string; modelId: string | null }) => {})
  const endTurn = vi.fn()
  // As a rule a fake turn has reached the site, unless a test says otherwise.
  const hasForwarded = vi.fn(() => true)
  const lastRequestBytes = vi.fn(() => 0)
  const readOptions = vi.fn()
  const resumedIds: (string | null)[] = []
  let lease: UiAccountLease | null = account
  /** What every turn was told about the answer before it, oldest first. */
  const unfinishedAnswers: (string | undefined)[] = []
  const createRuntime: NativeChatRuntimeFactory = ({ providerId, conversationId, unfinishedAnswer }) => {
    if (conversationId) unfinishedAnswers.push(unfinishedAnswer)
    const adapter = createFakeNativeChatAdapter({ ...config, providerId: providerId === 'dsh' ? 'deepseek' : providerId })
    // Separate fake processes otherwise all start their counter at session-1.
    const open = adapter.openOrResumeSession
    adapter.openOrResumeSession = async input => {
      resumedIds.push(input.nativeSessionId ?? null)
      const opened = await open({ ...input, nativeSessionId: input.nativeSessionId ?? 'native-' + conversationId })
      return { ...opened, resumed: !!input.nativeSessionId }
    }
    if (conversationId) operations.push(adapter)
    else readOptions(providerId)
    return {
      adapter, endTurn, hasForwarded, lastRequestBytes, getSensitiveValues: () => [],
      async beginTurn(input) {
        await beginTurn(input)
        if (providerId === 'dsh') return { deepSeekGroupHash: 'a'.repeat(64) }
      },
    }
  }
  const listAccountModels = vi.fn(async () => ['fake-model-standard'])
  const services: NativeChatService[] = []
  function build(more: Partial<Parameters<typeof createChatDomain>[0]> = {}) {
    const app = createChatDomain({
      currentLease: () => lease, createRuntime, store, drafts: createNativeChatDrafts(root), listAccountModels, chooseFolder: async () => null,
      defaultProjectPath: current => path.join(root, 'project', current.siteId, String(current.userId)),
      ...extra, ...more,
    })
    services.push(app)
    return app
  }
  const chat = build()
  const unsubscribe = chat.subscribe(event => events.push(event))
  cleanups.push(async () => {
    await Promise.all(services.map(service => service.dispose()))
    rmSync(root, { recursive: true, force: true })
  })
  async function create(providerId: ServiceProviderId = 'codex') {
    return take(await chat.createConversation({ providerId, permissionMode: 'ask' })).conversationId
  }
  function input(conversationId: string, clientRequestId = 'first'): ChatSendMessageInput {
    return { conversationId, clientRequestId, text: '只作为模拟消息，不能进索引' }
  }
  async function read(conversationId: string) {
    return take(await chat.getConversation({ conversationId }))
  }
  async function idle() {
    await vi.waitFor(() => expect(chat.getActiveTurnCount()).toBe(0), { timeout: 5000, interval: 10 })
  }
  function send(id: string, request?: string) { return chat.sendMessage(input(id, request)) }
  return {
    root, chat, store, operations, resumedIds, events, unfinishedAnswers, create, input, read, send, idle, build, beginTurn, endTurn, hasForwarded, lastRequestBytes, readOptions, unsubscribe, listAccountModels,
    renew() { lease = lease && { ...lease } },
    switchTo(next: UiAccountLease | null) { lease = next; return chat.accountSwitched() },
  }
}
