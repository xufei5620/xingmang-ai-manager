import { describe, expect, it, vi } from 'vitest'
import { createFirstRunDispatcher, type FirstRunChatPort, type FirstRunDispatchRequest } from './dispatch'

function request(draft: Partial<FirstRunDispatchRequest['draft']> = {}): FirstRunDispatchRequest {
  return {
    clientRequestId: 'request-1', conversationId: null, isCurrent: () => true,
    draft: {
      providerId: 'dsh', billingSourceKind: 'xingmang-account', text: '你好', attachmentIds: ['a'], skillIds: [], folderId: null,
      modelId: 'm', reasoningEffort: null, permissionMode: 'ask', interactionMode: null, fastMode: null, ...draft,
    },
  }
}

function chat() {
  return {
    createConversation: vi.fn<FirstRunChatPort['createConversation']>(async () => ({ ok: true, data: { conversationId: 'chat-1' } })),
    submitTurn: vi.fn<FirstRunChatPort['submitTurn']>(async () => ({ outcome: 'accepted', turnId: 'turn-1' })),
  }
}

const whenToolReady = async () => ({ status: 'ready' as const })

describe('first run dispatcher', () => {
  it('sends nothing when an attachment, the model or the permission is missing', async () => {
    const port = chat()
    const attachments = [{ attachmentId: 'a', name: 'a', kind: 'text' as const, sizeBytes: 1 }]
    expect((await createFirstRunDispatcher({ chat: port, whenToolReady, resolveAttachments: () => null })(request())).ok).toBe(false)
    const dispatch = createFirstRunDispatcher({ chat: port, whenToolReady, resolveAttachments: () => attachments })
    expect(await dispatch(request({ modelId: null }))).toMatchObject({ code: 'MODEL_UNAVAILABLE' })
    expect(await dispatch(request({ permissionMode: null }))).toMatchObject({ code: 'PERMISSION_MODE_REQUIRED' })
    expect(port.createConversation).not.toHaveBeenCalled()
    expect(port.submitTurn).not.toHaveBeenCalled()
  })

  it('keeps the conversation and does not claim failure when no answer came back', async () => {
    const port = chat()
    port.submitTurn.mockRejectedValueOnce(new Error('disconnected'))
    const dispatch = createFirstRunDispatcher({ chat: port, whenToolReady, resolveAttachments: () => [] })
    expect(await dispatch(request())).toEqual({
      ok: false, code: 'DISPATCH_UNCONFIRMED', customerMessage: '未能确认消息是否已发送，请先核对对话。', actionHint: 'none', conversationId: 'chat-1',
    })
    expect(await dispatch({ ...request(), conversationId: 'chat-1' })).toMatchObject({ ok: true, conversationId: 'chat-1' })
    expect(port.createConversation).toHaveBeenCalledTimes(1)
  })

  it('tells an unknown outcome apart from a message that was not sent', async () => {
    const port = chat()
    const dispatch = createFirstRunDispatcher({ chat: port, whenToolReady, resolveAttachments: () => [] })
    port.submitTurn.mockResolvedValueOnce({ outcome: 'unknown', error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage: 'x' } })
    expect(await dispatch(request())).toMatchObject({ code: 'DISPATCH_UNCONFIRMED', actionHint: 'none' })
    port.submitTurn.mockResolvedValueOnce({ outcome: 'not-sent', error: { code: 'INSUFFICIENT_BALANCE', customerMessage: '余额不足。', actionHint: 'topup' } })
    expect(await dispatch(request())).toMatchObject({ code: 'INSUFFICIENT_BALANCE', customerMessage: '余额不足。', actionHint: 'topup' })
  })

  it('does not open a conversation before the tool has its key', async () => {
    const port = chat()
    const dispatch = createFirstRunDispatcher({
      chat: port, resolveAttachments: () => [], whenToolReady: async () => ({ status: 'needs-attention', reason: '请重试。' }),
    })
    expect(await dispatch(request())).toMatchObject({ code: 'TOOL_NOT_CONFIGURED', customerMessage: '请重试。', actionHint: 'configure-tool' })
    expect(port.createConversation).not.toHaveBeenCalled()
  })
})
