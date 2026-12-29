import type { ToolSetupAttention } from '../account-tool-setup-plan'
import type { ChatBillingSourceKind, ChatMessageAttachmentInput } from '../ui-bridge/core/chat-contract'
import type { UiActionHint, UiResult } from '../ui-bridge/core/common'
import type { FirstRunPendingSendDraft } from '../ui-bridge/core/first-run-contract'

export interface FirstRunDispatchRequest {
  readonly draft: FirstRunPendingSendDraft
  /** 同一份内容重点几次都是同一个编号，对话服务据此认出是同一条，不重复扣费。 */
  readonly clientRequestId: string
  /** 上次已经建好、但消息没发出去的对话，重发时接着用。 */
  readonly conversationId: string | null
  /** 发出去之前最后问一次：账号还在、这条还没被撤回。 */
  readonly isCurrent: () => boolean
  /** 读取修复配置后的最新权限，不拿安装前的名单或另一份默认值代替。 */
  readonly allowsPermission?: (mode: NonNullable<FirstRunPendingSendDraft['permissionMode']>) => boolean
  /** 上次配置失败后主动重发。客户已修好时只更新名单，不再写配置。 */
  readonly retryToolSetup?: (repair: boolean) => Promise<void>
  /** 等着的时候在这台电脑上留了一份的。只是核对上一次的不给：那时候已经没有这一份了。 */
  readonly held?: {
    /** 交出去之前先拿掉。没拿掉就不能发，不然发过、扣过钱的话下次打开又回到输入框里。 */
    release(): Promise<boolean>
    /** 确定没发出去，再留回来。 */
    restore(): Promise<void>
  }
}

export type FirstRunDispatchOutcome =
  | { readonly ok: true; readonly conversationId: string; readonly turnId: string }
  | {
      readonly ok: false
      readonly code: string
      readonly customerMessage: string
      readonly actionHint: UiActionHint
      readonly conversationId: string | null
    }

/** 对话服务里用得到的两个方法，跟 native-chat/service.ts 的一致。 */
export interface FirstRunChatPort {
  createConversation(input: {
    readonly providerId: string
    readonly billingSourceKind: ChatBillingSourceKind
    readonly projectFolderId?: string
    readonly modelId?: string
    readonly reasoningEffort?: string | null
    readonly permissionMode?: FirstRunPendingSendDraft['permissionMode'] & string
    readonly interactionMode?: FirstRunPendingSendDraft['interactionMode'] & string
    readonly fastMode?: boolean
  }): Promise<UiResult<{ readonly conversationId: string }>>
  /** 客户点的发送。「没发出去」和「说不准」分开给：说不准的绝不能当成没发。 */
  submitTurn(input: {
    readonly conversationId: string
    readonly clientRequestId: string
    readonly text: string
    readonly attachments: readonly ChatMessageAttachmentInput[]
    readonly skillIds: readonly string[]
  }, origin: 'home'): Promise<
    | { readonly outcome: 'accepted'; readonly turnId: string }
    | { readonly outcome: 'not-sent' | 'unknown'; readonly error: FirstRunChatError }
  >
  /**
   * 在那条对话名下记一句「正在发，说不准到没到」，跟首页发出去的一样：这时候强行关掉，
   * 下次打开那条对话会先对一遍记录，不当成没发过。从不抛错。
   */
  noteSending?(conversationId: string, text: string): Promise<void>
  /** 有结果了，那一句不用再对。客户在那里另外写的字不动。从不抛错。 */
  forgetSending?(conversationId: string, text: string): Promise<void>
}

interface FirstRunChatError {
  readonly code: string
  readonly customerMessage: string
  readonly actionHint?: UiActionHint
}

/** 工具的密钥写好没有。没写好就发，只会得到一句看不懂的错误。 */
export type FirstRunToolReadiness = { readonly status: 'ready' } | {
  readonly status: 'needs-attention'
  readonly reason: string
  readonly action?: ToolSetupAttention['action']
}

/** 确认更换、切换来源这些要由客户自己处理，重发消息不代表同意改配置。 */
export function canRetryToolSetup(readiness: FirstRunToolReadiness): boolean {
  return readiness.status === 'needs-attention' && (readiness.action === undefined || readiness.action === 'retry')
}

export const unconfirmedCode = 'DISPATCH_UNCONFIRMED'
export const dispatchFailedMessage = '消息未发送，内容已保留。'
/** 交出去以后没等到回音：说不准发没发，不说「未发送」，也不自动再发。 */
export const dispatchUnconfirmedMessage = '未能确认消息是否已发送，请先核对对话。'

export function createFirstRunDispatcher(options: {
  readonly chat: FirstRunChatPort
  /** 按编号取回暂存的附件；少一个都返回 null。 */
  readonly resolveAttachments: (ids: readonly string[]) => readonly ChatMessageAttachmentInput[] | null
  readonly whenToolReady: (providerId: string) => Promise<FirstRunToolReadiness>
}) {
  return async function dispatch(request: FirstRunDispatchRequest): Promise<FirstRunDispatchOutcome> {
    const { draft } = request
    let conversationId = request.conversationId

    function failed(code: string, customerMessage: string, actionHint: UiActionHint): FirstRunDispatchOutcome {
      return { ok: false, code, customerMessage, actionHint, conversationId }
    }

    /** 先留回来再去掉对话那边的，中间关掉也不会两边都没有。 */
    async function takeBack(id: string): Promise<void> {
      await request.held?.restore()
      await options.chat.forgetSending?.(id, draft.text)
    }

    const attachments = options.resolveAttachments(draft.attachmentIds)
    // 附件找不齐就不发：少带一个附件发出去，客户要为一句答非所问的话付钱。
    if (!attachments) return failed('ATTACHMENT_REJECTED', '附件已失效，请重新添加后再发送。', 'none')
    if (draft.modelId === null) return failed('MODEL_UNAVAILABLE', '请先选择模型。', 'none')
    if (draft.permissionMode === null) return failed('PERMISSION_MODE_REQUIRED', '请先选择权限。', 'none')
    let readiness: FirstRunToolReadiness
    try {
      readiness = await options.whenToolReady(draft.providerId)
      if (request.retryToolSetup && (readiness.status === 'ready' || canRetryToolSetup(readiness)) && request.isCurrent()) {
        await request.retryToolSetup(readiness.status !== 'ready')
        if (!request.isCurrent()) return failed('ACCOUNT_SWITCHED', dispatchFailedMessage, 'none')
        readiness = await options.whenToolReady(draft.providerId)
      }
    } catch {
      return failed('TOOL_NOT_CONFIGURED', '配置未完成，请重试。', 'configure-tool')
    }
    if (!request.isCurrent()) return failed('ACCOUNT_SWITCHED', dispatchFailedMessage, 'none')
    if (readiness.status !== 'ready') return failed('TOOL_NOT_CONFIGURED', readiness.reason, 'configure-tool')
    if (conversationId === null) {
      if (request.allowsPermission && !request.allowsPermission(draft.permissionMode)) {
        return failed('PERMISSION_MODE_REQUIRED', '请重新选择权限。', 'none')
      }
      const created = await options.chat.createConversation({
        providerId: draft.providerId,
        billingSourceKind: draft.billingSourceKind,
        ...(draft.folderId !== null ? { projectFolderId: draft.folderId } : {}),
        modelId: draft.modelId,
        ...(draft.reasoningEffort !== null ? { reasoningEffort: draft.reasoningEffort } : {}),
        permissionMode: draft.permissionMode,
        ...(draft.interactionMode !== null ? { interactionMode: draft.interactionMode } : {}),
        ...(draft.fastMode !== null ? { fastMode: draft.fastMode } : {}),
      })
      if (!created.ok) return failed(created.error.code, created.error.customerMessage, created.error.actionHint ?? 'retry')
      conversationId = created.data.conversationId
    }
    if (!request.isCurrent()) return failed('ACCOUNT_SWITCHED', dispatchFailedMessage, 'none')
    const target = conversationId
    if (request.held) {
      await options.chat.noteSending?.(target, draft.text)
      const released = await request.held.release()
      if (!released || !request.isCurrent()) {
        await takeBack(target)
        return released ? failed('ACCOUNT_SWITCHED', dispatchFailedMessage, 'none') : failed('SERVER_ERROR', dispatchFailedMessage, 'retry')
      }
    }
    let sent: Awaited<ReturnType<FirstRunChatPort['submitTurn']>>
    try {
      sent = await options.chat.submitTurn({
        conversationId,
        clientRequestId: request.clientRequestId,
        text: draft.text,
        attachments,
        skillIds: draft.skillIds,
      }, 'home')
    } catch {
      return failed(unconfirmedCode, dispatchUnconfirmedMessage, 'none')
    }
    if (sent.outcome === 'accepted') {
      void options.chat.forgetSending?.(target, draft.text)
      return { ok: true, conversationId, turnId: sent.turnId }
    }
    if (sent.outcome === 'unknown') return failed(unconfirmedCode, dispatchUnconfirmedMessage, 'none')
    // 只是核对的那次说「没发」，证明不了上一次没发，对话那边的留着。
    if (request.held) await takeBack(target)
    return failed(sent.error.code, sent.error.customerMessage, sent.error.actionHint ?? 'retry')
  }
}
