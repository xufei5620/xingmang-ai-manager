import type {
  GroupChatAdoptInput,
  GroupChatAdoptionPreview,
  GroupChatDeletionPreview,
  GroupChatFolderInput,
  GroupChatFolderInspection,
  GroupChatMemberOption,
  GroupChatNoticeRef,
  GroupChatUndoPreview,
  GroupChatVersionFile,
  GroupChatVersionRef,
  GroupChatView,
} from '../../../core/group-chat-contract'
import type { ChatInteractiveResponseInput } from '../../../core/chat-contract'
import type { OpenFeatures } from '../../app/features'
import type { BackTarget } from '../../ui/BackButton'
import type { IconName } from '../../ui/Icon'
import type { DroppedFiles } from '../../ui/use-file-drop'
import type { ComposerAttachment, ComposerProvider, ComposerSelection, VoiceInputState } from '../home/types'

export interface GroupChatProject {
  id: string
  name: string
  icon: IconName
  background: string
}

/** 还没发出去的那一份。发出去的就是界面上显示的，界面不替客户换值。 */
export interface GroupChatDraft {
  text: string
  providerIds: ReadonlyArray<string>
  folder: GroupChatFolderInput
  attachments: ReadonlyArray<ComposerAttachment>
  /** 客户点过「仍要提供」。只管这一个群聊，新开的一律从不提供开始。 */
  includeSecretFiles: boolean
  /** 客户同意先把网盘上的文件下载下来。 */
  downloadCloudFiles: boolean
}

/** 接着改时写了一半的话。每个群聊一份，切走再回来还在；确定收下了才清空，没发出去的留着。 */
export interface GroupChatFollowUpDraft {
  text: string
  attachments: ReadonlyArray<ComposerAttachment>
  /** 没收到上次的回话，改字后仍要提醒客户先核对记录。 */
  unconfirmed?: boolean
  /** 客户勾的那几家，跟着草稿走。没勾过就是整组。 */
  chosenIds?: ReadonlyArray<string>
}

export type GroupChatDevice = 'desktop' | 'phone'

/** 网页那一版长什么样。是主进程在隔离窗口里画好的图，界面里不放网页本身。 */
export type GroupChatPicture =
  | { status: 'loading' }
  | { status: 'failed' }
  /** 成品不是网页，按文件清单显示。 */
  | { status: 'none' }
  | { status: 'ready'; url: string; width: number; height: number }

/** 客户点的那一条横条。earlierFolder 是另存以前用的那个文件夹。 */
export interface UndoNotice extends GroupChatNoticeRef {
  readonly earlierFolder: boolean
}

export type GroupChatDialog =
  | { kind: 'adopt'; preview: GroupChatAdoptionPreview }
  | { kind: 'confirm-undo'; title: string; preview: GroupChatUndoPreview }
  | { kind: 'undo'; groupId: string; notice?: UndoNotice; restored: number; summary?: string; kept: ReadonlyArray<string>; blocked: ReadonlyArray<string> }
  | { kind: 'delete'; title: string; preview: GroupChatDeletionPreview }

/** 已采用以后，输入框里能换的权限、模型、思考强度。主程序给不出就不传，不显示。 */
export interface GroupChatTuning {
  provider: ComposerProvider
  selection: ComposerSelection
  onChange(change: Partial<ComposerSelection>): void
}

export interface GroupChatFollowUp {
  text: string
  providerIds: ReadonlyArray<string>
  attachments: ReadonlyArray<ComposerAttachment>
  references: ReadonlyArray<GroupChatVersionRef>
  replacePreviewIds?: ReadonlyArray<string>
}

/** 以前那一轮里各家说了什么。正在读的没有这一项，没读到是 null，确实没有文字是空串。 */
export type GroupChatRoundTexts = Readonly<Partial<Record<string, string | null>>>

export interface GroupChatActions {
  onNew(): void
  onOpenGroup(groupId: string): void
  onDraftChange(change: Partial<GroupChatDraft>): void
  /** 打开系统的文件夹选择窗口，选好以后由传数据的那一层改草稿。 */
  onBrowseFolder(): void
  /** null 是加到新建的那一份，不然加到这个群聊接着改的那一份。 */
  onUpload(groupId: string | null): void
  /** 粘贴的是图片或文件。内容由主进程去剪贴板取。 */
  onPasteFiles(groupId: string | null): void
  /** 从文件夹、桌面拖进来的，落在页面哪儿都算。 */
  onDropFiles(groupId: string | null, dropped: DroppedFiles): void
  onStart(): void
  onCancelStart(groupId: string): void
  onFollowUpDraftChange(groupId: string, change: Partial<GroupChatFollowUpDraft>): void
  onFollowUp(groupId: string, input: GroupChatFollowUp): void
  onResume(groupId: string, providerId: string): void
  /** 只打开充值页，回来以后仍由客户手动重试。 */
  onRecharge?(): void
  /** 不给 providerId 就是全部停止。 */
  onStop(groupId: string, providerId?: string): void
  onRespond(groupId: string, providerId: string, response: ChatInteractiveResponseInput): void
  onSelectVersion(groupId: string, version: GroupChatVersionRef): void
  /** 打开确认写入的弹窗。没有文件夹的群聊在这时才定放到哪里；原来的文件夹不在了的，另存到新文件夹。 */
  onPreviewAdoption(groupId: string, version: GroupChatVersionRef, destination?: Exclude<GroupChatFolderInput, { kind: 'none' }>): void
  /** 清单还没出来就切到这一家的别的版本，刚才点的采用不算了。 */
  onDropAdoptionPreview(groupId: string, providerId: string): void
  onBrowseDestination(groupId: string, version: GroupChatVersionRef): void
  onAdopt(input: GroupChatAdoptInput): void
  /** 普通撤销先看清单。只有恢复上次未完成的写入时，才带上客户看到的那条提示。 */
  onUndo(groupId: string, notice?: UndoNotice): void
  /** 客户确认的是这一份清单，文件变了要重新确认。 */
  onConfirmUndo(previewId: string): void
  /** 「保留现状」，点过确认才来。 */
  onKeepAsIs(groupId: string, noticeId: string): void
  onRequestDelete(groupId: string): void
  onDelete(groupId: string): void
  onDialogClose(): void
  onOpenFolder(groupId: string): void
  onOpenProjectFile(relativePath: string): void
  onOpenVersionFile(groupId: string, version: GroupChatVersionRef, relativePath: string): void
  onCopy(text: string): void
  /** 计划里的网址，只会是 http 和 https。 */
  onOpenLink(url: string): void
  onVoice(groupId: string | null): void
}

export interface GroupChatPageProps extends GroupChatActions {
  openFeatures: OpenFeatures
  back: BackTarget
  members: ReadonlyArray<GroupChatMemberOption>
  groups: ReadonlyArray<GroupChatView>
  /** 记录读不出来的有几个。不能当作没有。 */
  unreadable?: number
  projects: ReadonlyArray<GroupChatProject>
  /** null 是在新建。 */
  currentGroupId: string | null
  draft: GroupChatDraft
  followUpDraftOf(groupId: string): GroupChatFollowUpDraft
  /** 所选文件夹的情况，还没查完是 null。 */
  inspection: GroupChatFolderInspection | null
  /** 正在把上一次的操作交给主进程，再点不算。 */
  busy?: boolean
  /** 新群聊还没收到主程序的回话。 */
  starting?: boolean
  voice: VoiceInputState
  dialog: GroupChatDialog | null
  tuning?: GroupChatTuning
  pictureOf(groupId: string, version: GroupChatVersionRef, device: GroupChatDevice): GroupChatPicture
  /** 前几轮的回复，还在读取是 undefined。retry 只重读指定轮，不重新提问。还停在那一轮的优先看成员自己的 answer。 */
  answersOf(groupId: string, round: number, retry?: boolean): GroupChatRoundTexts | undefined
  /** 还没读到是 undefined。 */
  filesOf(groupId: string, version: GroupChatVersionRef): ReadonlyArray<GroupChatVersionFile> | undefined
}
