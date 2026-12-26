import type { ChatMessageAttachmentInput, UiDomainError, UiResult } from '../native-chat/types'

/**
 * 跟 xingmang/core/group-chat-contract.ts 是同一套：electron/ 的产物配置不许导入目录以外的文件，
 * 只能抄一份，两边一致由 group-chat-contract.test.ts 盯着。改一边要改另一边。
 */

/** 批准和提问原样转给界面、原样转回对话服务，这里只认编号，内容由对话服务自己校验。 */
export interface GroupChatPendingRequest {
  readonly kind: 'permission' | 'question' | 'plan'
  readonly requestId: string
  readonly conversationId: string
}

export interface GroupChatPendingResponse extends GroupChatPendingRequest {
  readonly decision?: string
}

export type GroupChatResult<TData> = UiResult<TData, GroupChatErrorCode>

export type GroupChatErrorCode =
  | 'UNAUTHENTICATED'
  | 'ACCOUNT_SWITCHED'
  | 'INVALID_INPUT'
  | 'GROUP_NOT_FOUND'
  | 'MEMBER_NOT_FOUND'
  | 'MEMBER_UNAVAILABLE'
  /** 还在处理上一句，或者停止还没确认。 */
  | 'MEMBER_BUSY'
  | 'REQUEST_EXPIRED'
  | 'VERSION_NOT_FOUND'
  | 'FOLDER_UNAVAILABLE'
  | 'FOLDER_TOO_LARGE'
  | 'FOLDER_NEEDS_DOWNLOAD'
  | 'INSUFFICIENT_SPACE'
  /** 不知道上次发送有没有送到。不自动重发。 */
  | 'SEND_UNCONFIRMED'
  /** 确认以后文件又变了，要按最新的重新确认。 */
  | 'PREVIEW_EXPIRED'
  | 'FILE_CHANGED'
  | 'FILE_IN_USE'
  | 'ADOPTION_NOT_FOUND'
  | 'STORAGE_FAILED'
  | 'CANCELLED'

export interface GroupChatMemberOption {
  readonly providerId: string
  readonly displayName: string
  readonly available: boolean
  /** 「未安装」「暂不可用」这类短词；可用时为 null。 */
  readonly unavailableReason: string | null
  readonly billingSource: 'xingmang-account' | 'customer-own-credential'
}

/**
 * new：写入时才真的建文件夹，名字自动取；project：项目列表里的一个，跟智能编程用同一份列表和编号；
 * none：不用文件夹。选「其他文件夹」走对话那边现成的 selectProjectFolder，拿到编号以后算 project。
 */
export type GroupChatFolderInput =
  | { readonly kind: 'new' }
  | { readonly kind: 'project'; readonly folderId: string }
  | { readonly kind: 'none' }

export interface GroupChatFolderView {
  readonly kind: 'new' | 'project' | 'none'
  /** 新建的文件夹在第一次写入以前是 null。 */
  readonly folderId: string | null
  readonly name: string | null
  /** 文件夹被移走或删掉了，界面写「文件夹找不到了」。群聊还在，只是写不进去。 */
  readonly missing: boolean
}

/** 没带给 AI 的：能重新安装的依赖、版本管理记录、链接、读不了的特殊文件。 */
export type GroupChatOmission = 'dependencies' | 'version-control' | 'links' | 'unsupported'

/** 选好文件夹、还没发送时给客户看的情况。 */
export interface GroupChatFolderInspection {
  readonly folderId: string
  readonly name: string
  readonly fileCount: number
  readonly totalBytes: number
  readonly tooLarge: boolean
  /** 看着像密钥的文件，默认不给 AI。 */
  readonly secretFiles: readonly string[]
  readonly omitted: readonly GroupChatOmission[]
  /** 还在网盘上、没下载到本机的文件。带上它们要先下载。 */
  readonly cloudOnlyFiles: number
  readonly cloudOnlyBytes: number
}

export type GroupChatMemberState =
  | 'preparing'
  | 'running'
  /** 要客户批准或回答，见 pendingRequest。 */
  | 'awaiting'
  | 'stopping'
  | 'ready'
  | 'failed'
  | 'stopped'
  /** 星芒退出过，或者不知道上次发送有没有送到。不自动接着跑。 */
  | 'interrupted'

export interface GroupChatVersionView {
  /** 从 1 开始。存好以后不再变。 */
  readonly number: number
  /** 这一版是照哪句话改的；第一版是 null。 */
  readonly request: string | null
  readonly createdAt: string
  readonly added: number
  readonly modified: number
  readonly deleted: number
}

export interface GroupChatMemberView {
  readonly providerId: string
  readonly displayName: string
  readonly state: GroupChatMemberState
  /** 准备文件的进度，0 到 100。 */
  readonly preparePercent: number
  /** 正在做的那一步，没有就空着。 */
  readonly activity: string | null
  readonly versions: readonly GroupChatVersionView[]
  readonly currentVersion: number | null
  /** 最近一次回复。重启以后先是 null，由 readAnswers 从工具自己的记录里读。 */
  readonly answer: string | null
  readonly failure: UiDomainError | null
  /** 停下之前做过事没有。做过就给「继续」，没做过给「重试」。 */
  readonly hasProgress: boolean
  /** 点了停止，但没等到工具确认。 */
  readonly stopUnconfirmed: boolean
  readonly pendingRequest: GroupChatPendingRequest | null
}

export interface GroupChatAdoptionView {
  readonly providerId: string
  readonly version: number
}

export interface GroupChatAttachmentView {
  readonly name: string
  readonly kind: ChatMessageAttachmentInput['kind']
}

export interface GroupChatView {
  readonly groupId: string
  readonly title: string
  readonly requestText: string
  /** 第一句话带的附件，只给名字。 */
  readonly attachments: readonly GroupChatAttachmentView[]
  readonly folder: GroupChatFolderView
  readonly omitted: readonly GroupChatOmission[]
  /** answers：几家都只回了话，按普通群聊排；versions：有成品，并排摆出来挑。 */
  readonly presentation: 'versions' | 'answers'
  readonly members: readonly GroupChatMemberView[]
  /** 现在写在项目里的是哪一版。撤销以后回到再上一次写入的，没有就是 null。 */
  readonly adoption: GroupChatAdoptionView | null
  /** 写入到一半没成、还没能恢复原样的文件。不空时不能写入和删除，界面给「重试」，调 undoAdoption。 */
  readonly unrestoredFiles: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** 只要指明哪个群聊的那几种。 */
export interface GroupChatGroupInput {
  readonly groupId: string
}

export interface GroupChatInspectFolderInput {
  readonly folderId: string
}

export interface GroupChatStartInput {
  readonly clientRequestId: string
  readonly text: string
  readonly providerIds: readonly string[]
  readonly folder: GroupChatFolderInput
  /** 客户点过「仍要提供」。 */
  readonly includeSecretFiles?: boolean
  /** 客户同意先把网盘上的文件下载下来。 */
  readonly downloadCloudFiles?: boolean
  readonly attachments?: readonly ChatMessageAttachmentInput[]
}

export interface GroupChatVersionRef {
  readonly providerId: string
  readonly version: number
}

export interface GroupChatFollowUpInput {
  readonly groupId: string
  readonly clientRequestId: string
  readonly text: string
  /** 可以带上原来不在群里的，它从项目开始那一刻的样子做起。 */
  readonly providerIds: readonly string[]
  /** 参考别家的哪一版。只把那一版复制过去，不开放别家的文件夹。 */
  readonly references?: readonly GroupChatVersionRef[]
  readonly attachments?: readonly ChatMessageAttachmentInput[]
}

export interface GroupChatResumeInput {
  readonly groupId: string
  readonly providerId: string
  readonly clientRequestId: string
}

export interface GroupChatStopInput {
  readonly groupId: string
  /** 不写就是全部停止。 */
  readonly providerId?: string
}

export interface GroupChatStopResult {
  readonly stopped: readonly string[]
  /** 没等到确认的，可能还在运行。 */
  readonly unconfirmed: readonly string[]
  readonly group: GroupChatView
}

export interface GroupChatRespondInput {
  readonly groupId: string
  readonly providerId: string
  readonly response: GroupChatPendingResponse
}

export interface GroupChatVersionInput extends GroupChatVersionRef {
  readonly groupId: string
}

export interface GroupChatVersionFile {
  readonly relativePath: string
  readonly change: 'added' | 'modified' | 'deleted'
  readonly sizeBytes: number | null
}

export interface GroupChatVersionDetail extends GroupChatVersionRef {
  readonly files: readonly GroupChatVersionFile[]
  /** 能预览的网页，首页在前；空的就按文件清单显示。 */
  readonly pages: readonly string[]
}

export interface GroupChatPreviewAdoptionInput extends GroupChatVersionInput {
  /** 「不使用文件夹」的群聊在写入时才问放到哪里，别的群聊不用写。 */
  readonly destination?: Exclude<GroupChatFolderInput, { readonly kind: 'none' }>
}

export type GroupChatConflictChoice = 'both' | 'new' | 'mine'

export interface GroupChatConflict {
  readonly relativePath: string
  /** edited：客户改过；exists：客户那边已有同名文件；removed：客户已经删了。 */
  readonly reason: 'edited' | 'exists' | 'removed'
  readonly modifiedAt: string | null
  /** 选「保留两份」时这一版存成什么名字。 */
  readonly copyName: string
}

export interface GroupChatDeletion {
  readonly relativePath: string
  /** 这一版没有它了，可客户后来又改过。 */
  readonly editedByCustomer: boolean
}

export interface GroupChatAdoptionPreview extends GroupChatVersionRef {
  readonly previewId: string
  readonly groupId: string
  readonly folderName: string
  readonly added: readonly string[]
  readonly modified: readonly string[]
  readonly conflicts: readonly GroupChatConflict[]
  readonly deletions: readonly GroupChatDeletion[]
}

export interface GroupChatAdoptInput {
  readonly previewId: string
  /** 没写的按「保留两份」。 */
  readonly conflictChoices?: Readonly<Record<string, GroupChatConflictChoice>>
  /** 客户勾了「同时删除」的。没写的一律不删。 */
  readonly deletePaths?: readonly string[]
}

export interface GroupChatUndoResult {
  readonly restored: number
  /** 写入以后又被改过，没动。 */
  readonly kept: readonly string[]
  /** 正被占用这类原因，这次没弄成。不空时这一版还算采用着，可以再撤销一次。 */
  readonly blocked: readonly string[]
  readonly group: GroupChatView
}

export interface GroupChatDeletionPreview {
  readonly groupId: string
  readonly totalBytes: number
  /** 没写进项目的版本，删了就找不回来。 */
  readonly unusedVersions: readonly GroupChatVersionRef[]
}

export type GroupChatEvent =
  | { readonly type: 'group-updated'; readonly group: GroupChatView }
  | { readonly type: 'group-removed'; readonly groupId: string }
  | { readonly type: 'account-scope-reset' }

export interface GroupChatLease {
  readonly siteId: 'xm' | 'api'
  readonly userId: number
  readonly sessionRevision: number
}

export const groupChatLimits = {
  folderBytes: 1024 ** 3,
  folderFiles: 20_000,
  textLength: 100_000,
  members: 8,
} as const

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
  SEND_UNCONFIRMED: '上次发送未确认结果，请先核对内容',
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
