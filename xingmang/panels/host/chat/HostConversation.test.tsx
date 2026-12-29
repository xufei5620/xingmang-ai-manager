import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatErrorCode } from '../../../core/chat-contract'
import { allFeatures } from '../../fixtures/open-features'
import { createFakeBridge, createFakeConversation, createFakeMessage, createFakeProvider } from '../fake-bridge'
import { createChatSession, emptyChatState, type OpenConversation } from './chat-session'
import { HostConversation } from './HostConversation'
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
