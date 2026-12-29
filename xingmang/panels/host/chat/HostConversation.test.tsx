import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatErrorCode } from '../../../core/chat-contract'
import { uiErr, uiOk } from '../../../core/index'
import { allFeatures } from '../../fixtures/open-features'
import { createFakeBridge, createFakeCatalog, createFakeConversation, createFakeMessage, createFakeProvider, settle } from '../fake-bridge'
import { createChatSession, emptyChatState, type OpenConversation } from './chat-session'
import { HostConversation } from './HostConversation'
import { HostHistory } from './HostHistory'
import { emptyChoice, toComposerProvider } from './provider-options'

function draw(code: ChatErrorCode, blocked: boolean, empty = false) {
  const noop = () => undefined
  const chat = createChatSession({ chat: createFakeBridge().bridge.chat, createId: () => 'a', now: () => new Date(), notify: noop })
  const option = createFakeProvider('dsh', { displayName: 'DeepSeek', ...(empty && { models: [], availability: 'not-configured' }) })
  const failure = { code, customerMessage: 'private', retryable: false }
  const detail = createFakeConversation('a', {
    providerId: 'dsh',
    messages: blocked ? [] : [{ ...createFakeMessage('m', 't', 'system', ''), status: 'failed', failure, hasProgress: true }],
  })
  const view: OpenConversation = {
    status: 'ready', detail, text: '', attachments: [], skills: [], earlier: 'idle', diffs: {}, questionLog: [],
    ...(blocked && {
      outgoing: { text: '保留这句', attachments: [], status: { kind: 'blocked', ...failure } },
      retryChoice: emptyChoice, selectingRetry: true,
    }),
  }
  return renderToStaticMarkup(<HostConversation chat={chat} conversationId="a" openFeatures={allFeatures}
    state={{ ...emptyChatState, catalog: 'ready', providers: [toComposerProvider(option)], conversations: { a: view } }}
    onNewConversation={noop} onRecharge={noop} onOpenDisabledKeys={noop} onSignIn={noop} onOpenAgents={noop} onNotify={noop} />)
}

describe('host conversation recovery', () => {
  it.each([true, false])('only offers a new conversation for a full context without compaction (blocked: %s)', blocked => {
    const html = draw('CONTEXT_FULL', blocked)
    expect(html).toContain('>新建对话</')
    expect(html).not.toMatch(/压缩|private/)
  })

  it.each(['MODEL_UNAVAILABLE', 'MODEL_TEMPORARILY_UNAVAILABLE'] as const)('does not open or suggest an empty model menu on %s', code => {
    for (const blocked of [true, false]) {
      const html = draw(code, blocked, true)
      expect(html).toContain('暂无可用模型')
      expect(html).not.toMatch(/更换模型|换一个模型|请选好模型|请选择模型|title="模型"|>重试<|>继续<|private/)
    }
  })
})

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
