import type { ChatPermissionPromptRequest, ChatQuestionPromptRequest } from '../ui-bridge/core/chat-contract'
import type { HostedChatEvent } from '../native-chat/internal/types'

// 对话服务的内部入口，加上手机遥控自己用的几个简称。
export type * from '../native-chat/internal/types'

export type HostedApprovalRequest = ChatPermissionPromptRequest
export type HostedApprovalDetails = ChatPermissionPromptRequest['approval']
export type HostedQuestionRequest = ChatQuestionPromptRequest
export type HostedQuestion = ChatQuestionPromptRequest['questions'][number]
/** 一条要客户点头的，真正要写哪几个文件、一共动到哪几个。 */
export type HostedApprovalTargets = Pick<Extract<HostedChatEvent, { readonly type: 'approval-opened' }>, 'writeTargets' | 'fileChanges'>
