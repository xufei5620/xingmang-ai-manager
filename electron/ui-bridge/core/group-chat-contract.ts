// 不要改这里。这一份抄自 xingmang/core/group-chat-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { ChatBillingSourceKind, ChatDroppedFile, ChatInteractiveRequest, ChatInteractiveResponseInput, ChatMessageAttachmentInput } from './chat-contract'
import type { UiAccountLease, UiDomainError, UiResult, UiUnsubscribe } from './common'

/**
 * AI 群聊（M1-12）：同一段话发给几家 AI，每家在项目的一份副本里各做一版，客户挑一版写入项目。
 * 界面只拿编号、文件夹名字和文件夹里的相对位置，不拿本机的完整位置。
 */
export const GROUP_CHAT_LIMITS = {
  folderBytes: 1024 ** 3,
  folderFiles: 20_000,
  textLength: 100_000,
  members: 8,
  images: 8,
  /** 一句话带的图片合计。再大发不出去，跟首页的对话一样。 */
  imageBytes: 6 * 1024 ** 2,
} as const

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
  readonly billingSource: ChatBillingSourceKind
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
  /** 仅预览成品时，未完成的修改是从哪一版开始的。旧记录可能没有。 */
  readonly unfinishedFromVersion?: number
  /** 只在用这一版追问会丢掉未完成的修改时提供。换版或开始新一轮后失效。 */
  readonly replacePreviewId?: string
  /** state、answer 说的是第几轮，见 GroupChatView.rounds。没被问到的那几轮不算。 */
  readonly round: number
  /** 这一轮的回复，前几轮的用 readRound 读。重启以后先是 null，由 readAnswers 读。 */
  readonly answer: string | null
  readonly failure: UiDomainError | null
  /** 停下之前做过事没有。做过就给「继续」，没做过给「重试」。 */
  readonly hasProgress: boolean
  /** 一个字都没回，请求却发出去了，或说不准有没有发出去。「重试」会原样再发一遍，得先说可能再扣一次。 */
  readonly mayHaveCharged?: true
  /** 点了停止，但没等到工具确认。 */
  readonly stopUnconfirmed: boolean
  readonly pendingRequest: ChatInteractiveRequest | null
  /** 最近一轮什么时候结束的。正在做、还没做过的，和以前没记下的不写。 */
  readonly finishedAt?: string
}

export interface GroupChatAdoptionView {
  readonly providerId: string
  readonly version: number
  /** 只有采用时同轮的其他成员还没做完才有。 */
  readonly stopOthersId?: string
}

/** 客户说的一句话，和它问了哪几家。 */
export interface GroupChatRoundView {
  /** 从 1 开始，第一轮就是 requestText。 */
  readonly number: number
  readonly text: string
  readonly attachments: readonly GroupChatAttachmentView[]
  readonly askedAt: string
  /** end 是这一家问下一句以前停在哪。还停在这一轮的是 null，看成员自己的 state。 */
  readonly members: ReadonlyArray<{ readonly providerId: string; readonly end: GroupChatMemberState | null }>
}

/** 一轮里各家的回复。没有回复，或者没读到，是 null。 */
export interface GroupChatRoundAnswers {
  readonly answers: ReadonlyArray<{ readonly providerId: string; readonly text: string | null }>
}

export interface GroupChatRoundInput {
  readonly groupId: string
  readonly round: number
}

export interface GroupChatAttachmentView {
  readonly name: string
  readonly kind: ChatMessageAttachmentInput['kind']
}

/**
 * 写到一半的为什么还没改回写入前的内容。missing：文件夹不在，或者换了别的；unsure：认不准是不是原来那个；
 * changed：文件后来改过，或者已经另存过，要客户自己定；busy：文件正被占用。
 */
export type GroupChatUnrestoredReason = 'missing' | 'unsure' | 'changed' | 'busy'

/** 客户点按钮时看到的是哪一条提示、写着什么原因。 */
export interface GroupChatNoticeRef {
  readonly noticeId: string
  readonly reason: GroupChatUnrestoredReason
}

/** 另存以前用的那个文件夹又接上了，里面还有写到一半的文件，要客户点了才改回写入前的内容。 */
export interface GroupChatEarlierFolderView {
  /** 点「保留现状」时带回去，见 GroupChatUndoInput.keepNoticeId。 */
  readonly noticeId: string
  readonly name: string
  readonly unrestoredFiles: readonly string[]
  readonly reason: GroupChatUnrestoredReason
}

export interface GroupChatView {
  readonly groupId: string
  readonly title: string
  readonly requestText: string
  /** 第一句话带的附件，只给名字。 */
  readonly attachments: readonly GroupChatAttachmentView[]
  /** 每一轮问的话，先问的在前，至少一轮。 */
  readonly rounds: readonly GroupChatRoundView[]
  readonly folder: GroupChatFolderView
  readonly omitted: readonly GroupChatOmission[]
  /** 客户点过「仍要提供」：可能含密钥的文件也给了 AI，不能再说没带。 */
  readonly secretFilesIncluded: boolean
  /** answers：几家都只回了话，按普通群聊排；versions：有成品，并排摆出来挑。 */
  readonly presentation: 'versions' | 'answers'
  readonly members: readonly GroupChatMemberView[]
  /** 现在写在项目里的是哪一版。撤销以后回到再上一次写入的，没有就是 null。 */
  readonly adoption: GroupChatAdoptionView | null
  /** 写入到一半没成、还没能恢复原样的文件。不空时界面给「重试」，调 undoAdoption；文件夹找不到了可以另存到新文件夹，别的情况不能写入。 */
  readonly unrestoredFiles: readonly string[]
  /** unrestoredFiles 不空时才有。 */
  readonly unrestoredReason: GroupChatUnrestoredReason | null
  /** 撤销只退了一部分。没有 noticeId 的文件必须重新预览，不能直接恢复。 */
  readonly undoPending?: true
  readonly unrestoredNoticeId: string | null
  /** 不空时界面给「改回写入前」，调 undoAdoption 并带上 earlierFolder。不影响继续用现在的文件夹。 */
  readonly earlierFolder: GroupChatEarlierFolderView | null
  /** 正在写进项目，0 到 100；没在写是 null。文件多的要几十秒。 */
  readonly writePercent: number | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface GroupChatSnapshot {
  readonly lease: UiAccountLease | null
  /** 最近更新的在前。 */
  readonly groups: readonly GroupChatView[]
  /** 读不出来的群聊有几个。文件还留着，不当作没有。 */
  readonly unreadable: number
}

/** 只要指明哪个群聊的那几种。 */
export interface GroupChatGroupInput {
  readonly groupId: string
}

/** 群聊里用过的文件夹。界面只拿编号和名字。 */
export interface GroupChatFolder {
  readonly folderId: string
  readonly name: string
}

export interface GroupChatChooseImagesInput {
  /** 已经加了几张，跟这次选的一起不超过上限。 */
  readonly attached: number
  /** 客户在输入框里粘贴。图片由主进程去剪贴板取；两样都不写就是打开选择窗口。 */
  readonly source?: 'paste'
  /** 客户拖进输入框的。 */
  readonly files?: readonly ChatDroppedFile[]
}

export interface GroupChatShowInFolderInput {
  readonly groupId: string
  /** 不写就打开项目文件夹；写了就在文件夹里选中这个文件。 */
  readonly relativePath?: string
  /** 看的是哪一版存着的文件；不写就是项目里现在那一份。 */
  readonly version?: GroupChatVersionRef
  /** 上一次撤销或改回以后，因为客户改过而留着的文件。它可能在以前的文件夹里，不在现在用的这个。 */
  readonly kept?: true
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
  /** 客户确认要放弃哪些未完成的修改。点「继续」不走这里。 */
  readonly replacePreviewIds?: readonly string[]
  readonly attachments?: readonly ChatMessageAttachmentInput[]
}

export interface GroupChatResumeInput {
  readonly groupId: string
  readonly providerId: string
  readonly clientRequestId: string
}

export interface GroupChatStopInput {
  readonly groupId: string
  /** 两项都没写才是全部停止。 */
  readonly providerId?: string
  /** 只停这次采用时还没做完的同轮任务，不能跟 providerId 一起用。 */
  readonly afterAdoption?: string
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
  readonly response: ChatInteractiveResponseInput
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

export interface GroupChatPagePictureInput extends GroupChatVersionInput {
  readonly device: 'desktop' | 'phone'
}

/** 那一版的首页画成的图。界面里只放图，不放网页本身。 */
export interface GroupChatPagePicture extends GroupChatVersionRef {
  readonly device: 'desktop' | 'phone'
  /** data: 开头的图片地址，直接放进 img。 */
  readonly url: string
  readonly width: number
  readonly height: number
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

/** 主进程核对写入记录和项目后给出的相对路径。已经恢复的文件不列出。 */
export interface GroupChatUndoPreview extends GroupChatGroupInput {
  readonly previewId: string
  readonly folderName: string
  readonly restore: readonly string[]
  readonly remove: readonly string[]
  /** 写入时新建、撤销后仍是原来那一个且为空才删除的文件夹。 */
  readonly removeDirectories?: readonly string[]
  readonly kept: readonly string[]
  readonly blocked: readonly string[]
}

export interface GroupChatUndoInput extends GroupChatGroupInput {
  /** 撤销已完成的写入必须带这一份预览的编号。处理未完成写入的提示时不带。 */
  readonly previewId?: string
  /** 恢复 GroupChatView.earlierFolder 写着的那个文件夹，不撤销现在这个。 */
  readonly earlierFolder?: true
  /**
   * 点「重试」「改回写入前」时带上客户看到的那一条。跟现在的对不上，或者有提示却没带，一个文件都不动，
   * 只把最新的情况还回来：连点「重试」时第二下可能正好点在「改回写入前」上。
   */
  readonly notice?: GroupChatNoticeRef
  /**
   * 「保留现状」：文件一个都不动，写入前的备份删掉，以后不能再改回。填客户看到的那一条的编号，已经变了的不算数。
   * 原因是 unsure、changed 时才行。
   */
  readonly keepNoticeId?: string
}

export interface GroupChatUndoResult {
  /** 已撤销的文件总数，含删除的新增文件。 */
  readonly restored: number
  /** 总数中实际删除的文件数。 */
  readonly removed?: number
  /** 另计，不算作文件。 */
  readonly removedDirectories?: number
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
  /** 写到一半、还没改回去的文件。删了群聊，写入前的备份也没了。 */
  readonly unrestoredFiles: readonly string[]
}

/** 带着是哪一次登录的，换了账号以后晚到的由公用部分丢掉。 */
export type GroupChatEvent = { readonly sessionRevision: number } & (
  | { readonly type: 'group-updated'; readonly group: GroupChatView }
  | { readonly type: 'group-removed'; readonly groupId: string }
)

export interface GroupChatChosenImages {
  readonly images: readonly ChatMessageAttachmentInput[]
  /** 一起选的里面有几张没加上时，是哪一张、为什么，直接给客户看。 */
  readonly skippedReason?: string
}

export interface GroupChatFollowUpDraft {
  readonly groupId: string
  readonly clientRequestId: string
  readonly text: string
  readonly attachments: readonly ChatMessageAttachmentInput[]
  /** 尝试发送过的才记。换了收件人或引用，不能复用上次的请求编号。 */
  readonly target?: { readonly providerIds: readonly string[]; readonly references: readonly GroupChatVersionRef[] }
  /** 客户自己勾过的那几家。没勾过的不带，按整组算。 */
  readonly chosenIds?: readonly string[]
  /** 前一句没收到回话，后来又接着写了。重开以后仍要提醒先核对记录。 */
  readonly unconfirmed?: true
}

/** 新建群聊写了一半的，一个账号一份。点过的「仍要提供」「下载并使用」不留，重开以后再问一次。 */
export interface GroupChatStartDraft {
  /** 开成以后，晚到的同一份不再存下来。 */
  readonly clientRequestId: string
  readonly text: string
  readonly providerIds: readonly string[]
  readonly folder: GroupChatFolderInput
  readonly attachments: readonly ChatMessageAttachmentInput[]
}

export interface GroupChatDomainService {
  /** 没有写了一半的是 null。 */
  readStartDraft(): Promise<UiResult<GroupChatStartDraft | null, GroupChatErrorCode>>
  /** 字和图片都没有就是清掉。 */
  saveStartDraft(input: GroupChatStartDraft): Promise<UiResult<null, GroupChatErrorCode>>
  listFollowUpDrafts(): Promise<UiResult<readonly GroupChatFollowUpDraft[], GroupChatErrorCode>>
  saveFollowUpDraft(input: GroupChatFollowUpDraft): Promise<UiResult<null, GroupChatErrorCode>>
  /** 用过的在前。 */
  listFolders(): Promise<UiResult<readonly GroupChatFolder[], GroupChatErrorCode>>
  /** 打开系统的文件夹选择窗口。取消是 null。 */
  chooseFolder(): Promise<UiResult<GroupChatFolder | null, GroupChatErrorCode>>
  /** 打开系统的图片选择窗口，或者从剪贴板取。过大的缩小以后再存。取消、剪贴板里没有图片是空的。一张都没加上才算失败。 */
  chooseImages(input: GroupChatChooseImagesInput): Promise<UiResult<GroupChatChosenImages, GroupChatErrorCode>>
  /** 只在文件夹里指给客户看，不替客户打开 AI 写的文件。 */
  showInFolder(input: GroupChatShowInFolderInput): Promise<UiResult<{ readonly shown: true }, GroupChatErrorCode>>
  getSnapshot(): Promise<UiResult<GroupChatSnapshot, GroupChatErrorCode>>
  listMembers(): Promise<UiResult<readonly GroupChatMemberOption[], GroupChatErrorCode>>
  inspectFolder(input: GroupChatInspectFolderInput): Promise<UiResult<GroupChatFolderInspection, GroupChatErrorCode>>
  /** 同一个 clientRequestId 重复到达只算一次，返回同一个群聊。 */
  start(input: GroupChatStartInput): Promise<UiResult<GroupChatView, GroupChatErrorCode>>
  /** 准备文件时点「取消」。还没有一家发出去就整个撤掉，已经发出去的按停止处理。 */
  cancelStart(input: GroupChatGroupInput): Promise<UiResult<{ readonly removed: boolean }, GroupChatErrorCode>>
  followUp(input: GroupChatFollowUpInput): Promise<UiResult<GroupChatView, GroupChatErrorCode>>
  /** 客户点「继续」或「重试」。主进程按 hasProgress 决定发哪一种。 */
  resume(input: GroupChatResumeInput): Promise<UiResult<GroupChatView, GroupChatErrorCode>>
  stop(input: GroupChatStopInput): Promise<UiResult<GroupChatStopResult, GroupChatErrorCode>>
  respond(input: GroupChatRespondInput): Promise<UiResult<GroupChatView, GroupChatErrorCode>>
  readAnswers(input: GroupChatGroupInput): Promise<UiResult<GroupChatView, GroupChatErrorCode>>
  /** 往上翻时读以前那一轮的回复。 */
  readRound(input: GroupChatRoundInput): Promise<UiResult<GroupChatRoundAnswers, GroupChatErrorCode>>
  /** 换到旧的一版。下一次修改从这一版接着改。 */
  selectVersion(input: GroupChatVersionInput): Promise<UiResult<GroupChatView, GroupChatErrorCode>>
  describeVersion(input: GroupChatVersionInput): Promise<UiResult<GroupChatVersionDetail, GroupChatErrorCode>>
  /** 要一两秒。没有网页的那一版返回 null，按文件清单显示。 */
  getPagePicture(input: GroupChatPagePictureInput): Promise<UiResult<GroupChatPagePicture | null, GroupChatErrorCode>>
  previewAdoption(input: GroupChatPreviewAdoptionInput): Promise<UiResult<GroupChatAdoptionPreview, GroupChatErrorCode>>
  adopt(input: GroupChatAdoptInput): Promise<UiResult<GroupChatView, GroupChatErrorCode>>
  previewUndo(input: GroupChatGroupInput): Promise<UiResult<GroupChatUndoPreview, GroupChatErrorCode>>
  undoAdoption(input: GroupChatUndoInput): Promise<UiResult<GroupChatUndoResult, GroupChatErrorCode>>
  previewDeletion(input: GroupChatGroupInput): Promise<UiResult<GroupChatDeletionPreview, GroupChatErrorCode>>
  deleteGroup(input: GroupChatGroupInput): Promise<UiResult<{ readonly groupId: string }, GroupChatErrorCode>>
  subscribe(listener: (event: GroupChatEvent) => void): UiUnsubscribe
}
