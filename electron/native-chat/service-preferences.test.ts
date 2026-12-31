import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, expect, it, vi } from 'vitest'
import { createClaudeNativeChatAdapter } from './claude'
import { createNativeChatService, type NativeChatServiceOptions } from './service'
import { createNativeChatRuntimeFactory } from './service-runtime'

// Only what they are made with matters here: no tool is started.
vi.mock('./claude', { spy: true })
vi.mock('./service-runtime', { spy: true })

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(hidden: boolean, readClaudePreferences?: NativeChatServiceOptions['readClaudePreferences']) {
  const userDataPath = mkdtempSync(path.join(os.tmpdir(), 'xm-chat-preferences-'))
  roots.push(userDataPath)
  const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as const
  const service = createNativeChatService({
    hidden, readClaudePreferences, userDataPath, currentLease: () => lease,
    routes: { lines: () => ({}) }, codexhostHost: { subscribe: () => () => undefined },
  } as unknown as NativeChatServiceOptions)
  const options = vi.mocked(createNativeChatRuntimeFactory).mock.lastCall![0]
  createNativeChatRuntimeFactory(options)({ providerId: 'claude', lease, conversationId: 'one', isCurrent: () => true })
  return { service, readPreferences: vi.mocked(createClaudeNativeChatAdapter).mock.lastCall![0].readPreferences }
}

it.each([false, true])('reads the current attribution setting and keeps instructions only for home chats (hidden: %s)', async hidden => {
  let current = { instructions: '先说结论', hidesCommitAttribution: true }
  const readClaudePreferences = vi.fn(() => current)
  const { service, readPreferences } = fixture(hidden, readClaudePreferences)
  expect(readClaudePreferences).not.toHaveBeenCalled()
  if (!hidden) expect(readPreferences).toBe(readClaudePreferences)
  expect(readPreferences?.()).toStrictEqual(hidden ? { hidesCommitAttribution: true } : current)
  current = { instructions: '请用英文回复', hidesCommitAttribution: false }
  expect(readPreferences?.()).toStrictEqual(hidden ? { hidesCommitAttribution: false } : current)
  await service.dispose()
})

it('never forwards customer instructions to a hidden chat, with random inputs', async () => {
  let current = { instructions: '', hidesCommitAttribution: false }
  const { service, readPreferences } = fixture(true, () => current)
  fc.assert(fc.property(fc.string(), fc.boolean(), (instructions, hidesCommitAttribution) => {
    current = { instructions, hidesCommitAttribution }
    expect(readPreferences?.()).toStrictEqual({ hidesCommitAttribution })
    expect(current).toEqual({ instructions, hidesCommitAttribution })
  }))
  await service.dispose()
})

it.each([false, true])('leaves the adapter without preferences when no reader is supplied (hidden: %s)', async hidden => {
  const { service, readPreferences } = fixture(hidden)
  expect(readPreferences).toBeUndefined()
  await service.dispose()
})
