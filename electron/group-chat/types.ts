import type { UiDomainError, UiResult } from '../native-chat/types'
import type * as contract from '../ui-bridge/core/group-chat-contract'
import type { GroupChatErrorCode } from '../ui-bridge/core/group-chat-contract'

export { GROUP_CHAT_LIMITS as groupChatLimits } from '../ui-bridge/core/group-chat-contract'
export type {
  GroupChatAdoptInput,
  GroupChatAdoptionPreview,
  GroupChatAdoptionView,
  GroupChatAttachmentView,
  GroupChatChooseImagesInput,
  GroupChatConflict,
  GroupChatConflictChoice,
  GroupChatDeletion,
  GroupChatDeletionPreview,
  GroupChatEarlierFolderView,
  GroupChatNoticeRef,
  GroupChatUnrestoredReason,
  GroupChatErrorCode,
  GroupChatFolder,
  GroupChatFolderInput,
  GroupChatFolderInspection,
  GroupChatFolderView,
  GroupChatFollowUpInput,
  GroupChatGroupInput,
  GroupChatInspectFolderInput,
  GroupChatMemberOption,
  GroupChatMemberState,
  GroupChatOmission,
  GroupChatPagePicture,
  GroupChatPagePictureInput,
  GroupChatPreviewAdoptionInput,
  GroupChatResumeInput,
  GroupChatRoundAnswers,
  GroupChatRoundInput,
  GroupChatRoundView,
  GroupChatShowInFolderInput,
  GroupChatStartDraft,
  GroupChatStartInput,
  GroupChatStopInput,
  GroupChatUndoInput,
  GroupChatUndoPreview,
  GroupChatVersionDetail,
  GroupChatVersionFile,
  GroupChatVersionInput,
  GroupChatVersionRef,
  GroupChatVersionView,
} from '../ui-bridge/core/group-chat-contract'

// 下面这几样跟界面契约有意不同：批准和提问原样转给界面、原样转回对话服务，这里只认编号，内容由对话服务自己校验。

export interface GroupChatPendingRequest {
  readonly kind: 'permission' | 'question' | 'plan'
  readonly requestId: string
  readonly conversationId: string
  readonly createdAt?: string
}

export interface GroupChatPendingResponse extends GroupChatPendingRequest {
  readonly decision?: string
}

export type GroupChatResult<TData> = UiResult<TData, GroupChatErrorCode>

export interface GroupChatMemberView extends Omit<contract.GroupChatMemberView, 'pendingRequest'> {
  readonly pendingRequest: GroupChatPendingRequest | null
}

export interface GroupChatView extends Omit<contract.GroupChatView, 'members'> {
  readonly members: readonly GroupChatMemberView[]
}

export interface GroupChatStopResult extends Omit<contract.GroupChatStopResult, 'group'> {
  readonly group: GroupChatView
}

export interface GroupChatUndoResult extends Omit<contract.GroupChatUndoResult, 'group'> {
  readonly group: GroupChatView
}

export interface GroupChatRespondInput extends Omit<contract.GroupChatRespondInput, 'response'> {
  readonly response: GroupChatPendingResponse
}

export type GroupChatEvent = { readonly sessionRevision: number } & (
  | { readonly type: 'group-updated'; readonly group: GroupChatView }
  | { readonly type: 'group-removed'; readonly groupId: string }
)

export interface GroupChatLease {
  readonly siteId: 'xm' | 'api'
  readonly userId: number
  readonly sessionRevision: number
}

const failureMessages: Readonly<Record<GroupChatErrorCode, string>> = {
  UNAUTHENTICATED: '请先登录账号',
  ACCOUNT_SWITCHED: '账号已切换，请重新操作',
  INVALID_INPUT: '提交的内容有误，请重试',
  GROUP_NOT_FOUND: '未找到该群聊',
  MEMBER_NOT_FOUND: '未找到该 AI',
  MEMBER_UNAVAILABLE: '所选 AI 暂不可用',
  MEMBER_BUSY: '所选 AI 正在处理，请稍后再试',
  REQUEST_EXPIRED: '该请求已失效',
  VERSION_NOT_FOUND: '未找到该版本',
  FOLDER_UNAVAILABLE: '无法读取该文件夹，请重新选择',
  FOLDER_TOO_LARGE: '文件夹超出上限，请选择子文件夹',
  FOLDER_NEEDS_DOWNLOAD: '部分文件尚未下载到本机',
  INSUFFICIENT_SPACE: '磁盘空间不足，请清理后重试',
  SEND_UNCONFIRMED: '上次发送未确认，可能已扣费。继续会带上原话和附件，可能重复发送，请先核对内容和用量',
  PREVIEW_EXPIRED: '文件有变化，请重新确认',
  FILE_CHANGED: '文件在写入时发生变化，已全部恢复',
  FILE_IN_USE: '文件正被其他软件占用，已全部恢复',
  ADOPTION_NOT_FOUND: '没有可撤销的写入',
  STORAGE_FAILED: '保存失败，请稍后重试',
  CANCELLED: '已取消',
}

/** 能直接给客户看的失败。别的异常一律换成 STORAGE_FAILED，原文只进日志。 */
export class GroupChatError extends Error {
  readonly code: GroupChatErrorCode

  constructor(code: GroupChatErrorCode, customerMessage: string = failureMessages[code]) {
    super(customerMessage)
    this.name = 'GroupChatError'
    this.code = code
  }
}

const retryableCodes: ReadonlySet<GroupChatErrorCode> = new Set([
  'MEMBER_BUSY', 'FOLDER_UNAVAILABLE', 'INSUFFICIENT_SPACE', 'PREVIEW_EXPIRED', 'FILE_CHANGED', 'FILE_IN_USE', 'STORAGE_FAILED',
])

export function groupChatFailure(error: GroupChatError): UiDomainError<GroupChatErrorCode> {
  return { code: error.code, customerMessage: error.message, retryable: retryableCodes.has(error.code) }
}

export function isOutOfSpaceError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOSPC' || code === 'EDQUOT'
}

export function toGroupChatError(error: unknown): GroupChatError {
  if (error instanceof GroupChatError) return error
  return new GroupChatError(isOutOfSpaceError(error) ? 'INSUFFICIENT_SPACE' : 'STORAGE_FAILED')
}
