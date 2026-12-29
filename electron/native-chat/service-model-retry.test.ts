import { createRequire } from 'node:module'
import { afterEach, expect, it } from 'vitest'
import type { ChatDomainService } from '../ui-bridge/core/chat-contract'
import { take } from './service-scope'
import { cleanUpServices, fixture } from './service.test-support'

afterEach(cleanUpServices)

it('sends a refused question from the conversation page to the tool once with its original approval', async () => {
  // The page still lists Small. The service already knows only Large is available.
  const f = fixture({ defaultScript: { deltas: ['模拟回复'], completionText: '模拟回复' }, options: { models: [{
    id: 'codex-large', displayName: 'Large', isDefault: true, supportsImages: true, supportsReasoningEffort: true,
    reasoningEfforts: [{ id: 'medium', displayName: '中', isDefault: true }], defaultReasoningEffort: 'medium',
  }] } })
  f.listAccountModels.mockResolvedValue(['codex-large'])
  const { conversationId } = take(await f.chat.createConversation({ providerId: 'codex', title: '当前记录', permissionMode: 'ask' }))
  // Playwright sends the initializer to Chromium. Its dynamic imports must stay browser imports.
  const { retryFromConversation }: {
    retryFromConversation(read: () => ReturnType<typeof f.read>, send: ChatDomainService['sendMessage']): Promise<unknown>
  } = createRequire(__filename)('../../e2e/panels/codex-in-use.mjs')
  const page = await retryFromConversation(() => f.read(conversationId), async input => {
    const result = await f.chat.sendMessage(input)
    await f.idle()
    return result
  })
  expect(f.operations.flatMap(adapter => adapter.getCalls().sendMessage)).toMatchObject([
    { text: '先看报告', modelId: 'codex-large', permissionMode: 'ask' },
  ])
  expect(page).toEqual({ refused: 'Small 暂不可用', draft: '下一句', permission: '替我审批', model: 'Small' })
  // The limit also covers starting the page server and a browser, and loading the whole interface.
}, 60_000)
