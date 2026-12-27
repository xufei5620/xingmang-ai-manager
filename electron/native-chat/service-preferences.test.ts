import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createClaudeNativeChatAdapter } from './claude'
import { createNativeChatService, type NativeChatServiceOptions } from './service'
import { createNativeChatRuntimeFactory } from './service-runtime'

// Only what they are made with matters here: no tool is started.
vi.mock('./claude', { spy: true })
vi.mock('./service-runtime', { spy: true })

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it.each([false, true])('gives Claude Code what the customer set, but not in the conversations the app runs by itself (hidden: %s)', async (hidden) => {
  const userDataPath = mkdtempSync(path.join(os.tmpdir(), 'xm-chat-preferences-'))
  roots.push(userDataPath)
  const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const
  const readClaudePreferences = vi.fn(() => ({ instructions: '先说结论', hidesCommitAttribution: true }))
  const service = createNativeChatService({
    hidden, readClaudePreferences, userDataPath, currentLease: () => lease,
    routes: { lines: () => ({}) }, codexhostHost: { subscribe: () => () => undefined },
  } as unknown as NativeChatServiceOptions)
  const options = vi.mocked(createNativeChatRuntimeFactory).mock.lastCall![0]
  createNativeChatRuntimeFactory(options)({ providerId: 'claude', lease, conversationId: 'one', isCurrent: () => true })
  expect(vi.mocked(createClaudeNativeChatAdapter).mock.lastCall![0].readPreferences).toBe(hidden ? undefined : readClaudePreferences)
  await service.dispose()
})
