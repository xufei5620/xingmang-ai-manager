import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { uiErr, uiOk } from '../../../core/index'
import { allFeatures } from '../../fixtures/open-features'
import { createFakeBridge, createFakeCatalog, createFakeConversation, createFakeProvider, settle } from '../fake-bridge'
import { createChatSession } from './chat-session'
import { HostConversation } from './HostConversation'
import { HostHistory } from './HostHistory'

function ignore() {}

describe('reading the conversation history', () => {
  it.each([true, false])('shows the host reason and only offers a usable retry (retryable: %s)', async retryable => {
    const detail = createFakeConversation('one', { historyPagination: { hasEarlier: true, nextBeforeMessageId: 'first' } })
    const { bridge } = createFakeBridge({ chat: {
      listProviders: async () => uiOk(createFakeCatalog([createFakeProvider('codex')])),
      listConversations: async () => uiErr('UNAUTHENTICATED', '请重新登录后查看记录'),
      getConversation: async ({ beforeMessageId }) => beforeMessageId
        ? uiErr('CONVERSATION_NOT_FOUND', '找不到这一段记录', { retryable })
        : uiOk(detail),
    } })
    const chat = createChatSession({ chat: bridge.chat, createId: () => 'one', now: () => new Date(), notify: ignore })
    const disconnect = chat.connect()
    chat.signIn('xm:7')
    chat.open('one')
    await settle()
    await chat.loadEarlier('one')
    const state = chat.getState()
    const history = renderToStaticMarkup(<HostHistory chat={chat} state={state} others={[]} onOpen={ignore} onNewConversation={ignore} />)
    const html = renderToStaticMarkup(<HostConversation
      chat={chat} state={state} conversationId="one" openFeatures={allFeatures}
      onNewConversation={ignore} onRecharge={ignore} onOpenDisabledKeys={ignore} onSignIn={ignore} onOpenAgents={ignore} onNotify={ignore}
    />)
    disconnect()
    expect.soft(history).toContain('请重新登录后查看记录')
    expect.soft(html).toContain('找不到这一段记录')
    expect(html.includes('>重新读取</button>')).toBe(retryable)
  })
})
