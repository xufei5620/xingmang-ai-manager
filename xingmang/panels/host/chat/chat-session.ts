import type {
  ChatConversationDetail,
  ChatConversationSummary,
  ChatDomainEvent,
  ChatBridgeService,
  ChatCreateConversationInput,
  ChatDraft,
  ChatErrorCode,
  ChatProjectFolderRef,
  ChatInteractiveResponseInput,
  ChatMessageAttachmentInput,
  ChatMessageRecord,
  ChatPlanDecision,
  ChatProviderCatalogSnapshot,
  ChatProviderOption,
  ChatQuestionPromptRequest,
  SkillForChat,
  SkillsDomainService,
  UiResult,
} from '../../../core/index'
import type { ChatHeldQuestion } from '../../../core/chat-contract'
import type { OutgoingMessage } from '../../pages/conversation/ConversationPage'
import { iconForFile, toSkillBubble } from '../../pages/conversation/format'
import { applyChatEvent, createEventBuffer, prependEarlier } from '../../pages/conversation/conversation-store'
import type { FileDiff } from '../../pages/conversation/FileChanges'
import { findLast } from '../../pages/conversation/find-last'
import type { QuestionResponse } from '../../pages/conversation/question-draft'
import { logQuestionEvent, logQuestionResponse, settleQuestion, type QuestionLogEntry } from '../../pages/conversation/question-log'
import { prepareSend, type SendLedger } from '../../pages/conversation/send-ledger'
import { needsModelReload, needsReinstall, type SendFailure } from '../../pages/conversation/stop-notice'
import type { ComposerAttachment, ComposerFolder, ComposerProvider, ComposerSelection } from '../../pages/home/types'
import { findSendBlock, isFlashModel } from '../../pages/home/composer-state'
import { createHostActionRunner } from '../../pages/shared/host-action'
import type { DroppedFiles } from '../../ui/use-file-drop'
import { dropAgainHint, folderDropHint, readDroppedFiles } from '../dropped-files'
import { createLatestRequest } from '../latest-request'
import { createObservable } from '../observable'
import { createOpenActions } from '../open-actions'
import { deliversReply } from '../tools/reply-visibility'
import { describeMissing, joinExtras, needsImageConfirmation, noExtras, toExtras, withoutChosen, type DraftAttachmentSlot, type DraftExtras } from './draft-extras'
import { createDraftKeeper, joinHomeWords, joinWords, outgoingExtrasOf } from './draft-keeper'
import { replayEvents } from './pending-events'
import type { UiDomainApi } from '../bridge'
import type { SkillList } from './skill-props'
import { applySelectionChange, chosenOptions, describeMissingProvider, diffChoice, emptyChoice, settleChoice, settleHomeChoice, toComposerProvider, toExplicitOptions, toSelection, type ChatChoice } from './provider-options'

/** 补选只填原消息里的位置。文件只在当前登录里有效，写盘只用 extra。 */
interface RetrySlot {
  extra: DraftExtras[number]
  file?: ChatMessageAttachmentInput
  /** 需要核对顺序且没有 file 时，只能由客户单独选一个文件填这个位置。 */
  checkOrder?: boolean
}

export interface OpenConversation {
  status: 'loading' | 'failed' | 'ready'
  detail?: ChatConversationDetail
  /** 仅旧对话可以在发送前确认分组。不能把这份候选给到首页或别的对话。 */
  resumedProvider?: { base: ComposerProvider; provider: ComposerProvider; modelId: string }
  /** 续期时保留上次的正文。重读成功或收到新回答前，不能用它确认已读。 */
  detailStale?: boolean
  /** 没读到时主程序说的原因。 */
  failedMessage?: string
  text: string
  attachments: ReadonlyArray<ChatMessageAttachmentInput>
  /** 下一句要带上的技能。跟附件一样只管一句，发出去就清掉。 */
  skills: ReadonlyArray<SkillForChat>
  /** 按下一句自己的提醒补选过的技能，重试上一句时不能拿走。 */
  restoredSkillIds?: readonly string[]
  /** 输入框里的字以前带着、现在没有了的，要客户重新选。 */
  missing?: DraftExtras
  /** 补齐后也要留着原来的位置，移除附件时才能重新提示。 */
  draftSlots?: readonly DraftAttachmentSlot[]
  /** 客户在这条对话里改过的选项。没改过就照对话自己记的。 */
  choice?: ChatChoice
  /** 接续的问题还在输入框，不能按默认模型发出去。 */
  forkDraft?: boolean
  /** 只认副本首句自己的回执，不能把继承来的余额提示当作这次发送的结果。 */
  forkTurn?: { turnId: string; userMessageId: string; choice: ChatChoice }
  /** 占用挡下的原句或副本首句，独立于后来写的草稿和选择。 */
  retryChoice?: ChatChoice
  /** 已经让出发送位置的原句，保留每一次提问（即使字一样）。 */
  heldQuestions?: readonly ChatHeldQuestion[]
  /** 重选期间菜单只改原句，不动下一句的权限。 */
  selectingRetry?: boolean
  /** replacementId 只属于这一句。尚未查过是 undefined，查过但没有可用目录是 null。 */
  outgoing?: OutgoingMessage & { retrySlots?: readonly RetrySlot[]; refusedModel?: string; replacementId?: string | null; retryFolder?: boolean }
  /** 正在为未发出的这句新开对话，原处仍可接着写下一句。 */
  forking?: boolean
  /** 跟着 `outgoing` 一起的附件，再点一次发送还是这几个。 */
  outgoingAttachments?: ReadonlyArray<ChatMessageAttachmentInput>
  outgoingSkills?: ReadonlyArray<SkillForChat>
  /** 上次交出去、没等到回话的那一句当时带着的。 */
  outgoingMissing?: DraftExtras
  /** 交出去之前，客户最后连着说过几遍一样的话。关掉再打开，消息的编号会变，只能靠它认出这一句到没到。 */
  outgoingRepeats?: number
  earlier: 'idle' | 'loading' | 'failed'
  earlierFailure?: { customerMessage: string; retryable: boolean }
  answeringRequestId?: string
  diffs: Readonly<Record<string, FileDiff>>
  questionLog: ReadonlyArray<QuestionLogEntry>
  /** 已经收走、还没见到回答的那次提问。停下时主程序先收走提问再说停了，两条之间靠它记着。 */
  closedQuestion?: ChatQuestionPromptRequest
  rechargedBalanceLabel?: string
}

export interface ChatSessionState {
  catalog: 'loading' | 'failed' | 'ready'
  catalogFailure?: string
  options: ReadonlyArray<ChatProviderOption>
  providers: ReadonlyArray<ComposerProvider>
  providerId: string
  choices: Readonly<Record<string, ChatChoice>>
  /** 要告诉客户的一句，例如原来的模型没有了、换成了哪个。 */
  notices: Readonly<Record<string, string>>
  homeText: string
  homeAttachments: ReadonlyArray<ChatMessageAttachmentInput>
  homeSkills: ReadonlyArray<SkillForChat>
  homeMissing: DraftExtras
  /** 每个 AI 用得了的技能，打开过“使用技能”才有。 */
  skillLists: Readonly<Record<string, SkillList>>
  /** 主程序收不收附件。不收时入口不显示。 */
  acceptsAttachments: boolean
  creating: boolean
  folders: ReadonlyArray<ComposerFolder>
  folderId: string | null
  /** 在哪个已有的项目里新建，跟 `folderId` 只有一个。首页和多 AI 分工不能在已有项目里新建，到了那边就放下。 */
  startProject: StartProject | null
  /** 只在本次登录里记得草稿离开的是哪个项目。存盘的文件夹名字不能用来认项目。 */
  suspendedProject?: StartProject
  /** 正在换到新文件夹，一次只换一个。`from` 是没发出去、要带走的那一条。 */
  folderMove: { readonly from?: string } | null
  list: {
    status: 'loading' | 'failed' | 'ready'
    items: ReadonlyArray<ChatConversationSummary>
    /** null 是读完了，undefined 是没有能接着读的对话，下一页从头核对。 */
    nextCursor: string | null | undefined
    loadingMore: boolean
    loadMoreFailed?: boolean
    unreadable?: boolean
    failedMessage?: string
  }
  conversations: Readonly<Record<string, OpenConversation>>
  /** 文字、选择的名称写不进去或没地方写，现在关窗、退出登录就没了。 */
  wordsAtRisk: boolean
  /** 还在写、或删空还没确认。走的时候会等它写完，不用提醒；这时还不能把界面收起来省内存。 */
  wordsSaving: boolean
}

export interface StartProject {
  readonly projectId: string
  readonly providerId: string
  /** 有同名的，带上上一层文件夹。 */
  readonly name: string
}

export interface ChatSessionOptions {
  readonly chat: ChatBridgeService
  createId(): string
  now(): Date
  notify(text: string): void
}

export const emptyChatState: ChatSessionState = {
  catalog: 'loading',
  options: [],
  providers: [],
  providerId: '',
  choices: {},
  notices: {},
  homeText: '',
  homeAttachments: [],
  homeSkills: [],
  homeMissing: noExtras,
  skillLists: {},
  acceptsAttachments: false,
  creating: false,
  folders: [],
  folderId: null,
  startProject: null,
  folderMove: null,
  list: { status: 'loading', items: [], nextCursor: null, loadingMore: false },
  conversations: {},
  wordsAtRisk: false,
  wordsSaving: false,
}

type SkillSource = Pick<UiDomainApi<SkillsDomainService>, 'listForChat'>
type SendSource = 'home' | 'draft' | 'resend' | 'action' | { answerId: string }

const emptyConversation: OpenConversation = { status: 'loading', text: '', attachments: [], skills: [], earlier: 'idle', diffs: {}, questionLog: [] }

const unfinishedMessage = '操作未完成，请重试'
const maximumTitleLength = 40

/** 停下来的卡片认得的原因；别的只写“未发送”，原因放在提示条里。 */
const noticeCodes: ReadonlySet<ChatErrorCode> = new Set<ChatErrorCode>([
  'CONVERSATION_IN_USE',
  'PROVIDER_RESPONSE_FAILED', 'PROVIDER_UNAVAILABLE', 'NETWORK_ERROR', 'TOOL_EXITED', 'INSUFFICIENT_BALANCE', 'TOOL_NOT_INSTALLED',
  'TOOL_NOT_CONFIGURED', 'UNAUTHENTICATED', 'CONTEXT_FULL', 'ATTACHMENT_LIMIT_EXCEEDED', 'MODEL_UNAVAILABLE',
  'CHAT_ALLOWANCE_LIMIT', 'SUBSCRIPTION_LIMIT', 'MODEL_TEMPORARILY_UNAVAILABLE', 'PROJECT_FOLDER_NOT_FOUND',
])
/** 这个对话再也发不出去的原因。 */
const deadEndCodes: ReadonlySet<string> = new Set<ChatErrorCode>(['ATTACHMENT_LIMIT_EXCEEDED', 'PROJECT_FOLDER_NOT_FOUND'])

/** 跟着每条事件记提问的下场。`detail` 是改之前的那一份。 */
function followQuestion(view: OpenConversation, detail: ChatConversationDetail, event: ChatDomainEvent): Pick<OpenConversation, 'questionLog' | 'closedQuestion'> {
  const { questionLog, closedQuestion } = view
  const pending = detail.pendingRequest
  if (event.type === 'interactive-request-resolved' && event.conversationId === detail.conversationId) {
    return { questionLog, closedQuestion: pending?.kind === 'question' && pending.requestId === event.requestId ? pending : closedQuestion }
  }
  if (event.type !== 'turn-stopped' && event.type !== 'turn-failed') return { questionLog, closedQuestion }
  // 已经答过或跳过的，记下来的那一条不改成“没回答”。
  const unanswered = closedQuestion && !questionLog.some(({ requestId }) => requestId === closedQuestion.requestId) ? closedQuestion : undefined
  return { questionLog: logQuestionEvent(questionLog, pending || !unanswered ? detail : { ...detail, pendingRequest: unanswered }, event), closedQuestion: undefined }
}

/** 对话名先取客户说的第一行。看着像密钥的不拿来当名字。 */
export function deriveTitle(text: string): string | undefined {
  const line = text.split(/[\r\n]/).map((part) => part.replace(/[\u0000-\u001f\u007f\ufffd]/g, ' ').replace(/\s+/g, ' ').trim()).find((part) => part !== '')
  if (!line || /\b(?:sk-|gh[pousr]_|Bearer\s)/i.test(line)) return undefined
  return [...line].slice(0, maximumTitleLength).join('').trim()
}

function choiceOf({ modelId, reasoningEffort, permissionMode, interactionMode, fastMode }: ChatChoice): ChatChoice {
  return { modelId, reasoningEffort, permissionMode, interactionMode, fastMode }
}

function isModelRejection(code: ChatErrorCode | 'NO_ANSWER'): boolean {
  return code === 'MODEL_UNAVAILABLE' || code === 'MODEL_TEMPORARILY_UNAVAILABLE'
}

function byUpdatedAt(left: ChatConversationSummary, right: ChatConversationSummary): number {
  return right.updatedAt.localeCompare(left.updatedAt) || right.conversationId.localeCompare(left.conversationId)
}

/** 主程序先数置顶的，不能按画面筛选过或只按时间排的顺序接着读。 */
function byPageOrder(left: ChatConversationSummary, right: ChatConversationSummary): number {
  return Number(Boolean(right.pinned)) - Number(Boolean(left.pinned)) || byUpdatedAt(left, right)
}

/** 取消置顶可能把上一页的末条移到未读内容后面。只从原来读到的位置或更靠前的对话接着读。 */
function resolveHistoryCursor(page: Pick<ChatSessionState['list'], 'items' | 'nextCursor'>, items: readonly ChatConversationSummary[]) {
  const { nextCursor } = page
  if (nextCursor === null || nextCursor === undefined) return nextCursor
  const boundary = page.items.find(item => item.conversationId === nextCursor)
  // 正常翻页时末条原样并入，不必逐条比较整份历史的时间。
  if (!boundary || items.includes(boundary)) return nextCursor
  let previous: ChatConversationSummary | undefined
  for (const item of items) {
    if (byPageOrder(item, boundary) > 0) continue
    if (item.conversationId === nextCursor) return nextCursor
    if (!previous || byPageOrder(item, previous) > 0) previous = item
  }
  return previous?.conversationId
}

/** 草稿确认写入后可以靠名称提醒客户重选。建对话、持有工作文件夹或还有待发送的消息时仍不能关。 */
export function hasUnsentWords({ creating, folderId, conversations, wordsAtRisk, wordsSaving }: ChatSessionState): boolean {
  return wordsAtRisk || wordsSaving || creating || folderId !== null || Object.values(conversations).some(({ outgoing, heldQuestions }) =>
    outgoing !== undefined || heldQuestions?.some(item => !item.dismissed && item.retryExtras?.length))
}

export function toComposerAttachment({ attachmentId, name, kind }: ChatMessageAttachmentInput): ComposerAttachment {
  return { id: attachmentId, name, icon: kind === 'image' ? 'image' : iconForFile(name), image: kind === 'image' }
}

function missingBubbles(extras: DraftExtras = noExtras): OutgoingMessage['attachments'] {
  return extras.map((extra, index) => ({
    key: 'missing-' + index,
    icon: extra.kind === 'skill' ? toSkillBubble(extra.name).icon : isMissingImage(extra) ? 'image' : iconForFile(extra.name),
    name: extra.name + '（未保留）',
  }))
}

/** 接续草稿跟上面那句可能各有一份选择。旧草稿没有同时记两份，用 continuation 记输入框的选择。 */
function restoredDraftChoice({ forkDraftChoice, continuation, unconfirmedText }: ChatDraft): Partial<OpenConversation> {
  const choice = forkDraftChoice ?? (!unconfirmedText && !continuation?.retryText ? continuation : undefined)
  return choice ? { forkDraft: true, choice: choiceOf(choice) } : {}
}

/** 未确认的先跟记录对一遍。占用时肯定没发出的，重开后只能重新发送，不沿用旧的占用判断。 */
function restoredMessage({ unconfirmedText, unconfirmedExtras, unconfirmedRepeats, continuation }: ChatDraft): Partial<OpenConversation> {
  const choice = continuation && choiceOf(continuation)
  if (unconfirmedText) return {
    outgoing: {
      text: unconfirmedText, status: { kind: 'blocked', code: 'SEND_UNCONFIRMED' },
      // 只能显示上次的文件名，不能当成仍可发送的附件。
      attachments: missingBubbles(unconfirmedExtras),
    },
    outgoingMissing: unconfirmedExtras, outgoingRepeats: unconfirmedRepeats, retryChoice: choice,
  }
  if (continuation?.retryText) return {
    outgoing: { text: continuation.retryText, attachments: [], status: { kind: 'unsent' } },
    outgoingMissing: continuation.retryExtras, retryChoice: choice, selectingRetry: choice?.modelId === null,
  }
  return {}
}

/** 只有确认没发出的才允许排队。正在交付或回执不明时仍按原来的规则核对。 */
export function canHoldQuestion(view: OpenConversation): boolean {
  const status = view.outgoing?.status
  return !!view.retryChoice && (status?.kind === 'unsent' || (status?.kind === 'blocked' && status.code !== 'SEND_UNCONFIRMED'))
}

/** 同一款 Flash 改名仍属于原选择，不能让客户反复点刚被拒绝的分组。 */
export function retryProvider(provider: ComposerProvider, view?: OpenConversation): ComposerProvider {
  const resumed = view?.resumedProvider
  const current = resumed?.base === provider && resumed.modelId === view?.detail?.modelId ? resumed.provider : provider
  const refused = view?.outgoing?.refusedModel
  if (!refused || current.id !== 'dsh') return current
  const needsImages = view?.outgoingAttachments?.some(file => file.kind === 'image')
  const models = current.models.filter(({ id, acceptsImages }) => (!needsImages || acceptsImages)
    && id !== refused && !(isFlashModel(id) && isFlashModel(refused)))
  return { ...current, models }
}

export function retryImageConflict(view: OpenConversation, provider: ComposerProvider): boolean {
  return provider.models.some(model => model.id === view.retryChoice?.modelId && !model.acceptsImages)
    && !!view.outgoingAttachments?.some(file => file.kind === 'image')
}

/** 旧草稿只存显示名。剪贴板图片统一叫“截图”，没有扩展名。 */
export function isMissingImage(extra: DraftExtras[number]): boolean {
  return extra.kind === 'attachment' && (extra.name === '截图' || iconForFile(extra.name) === 'image')
}

/** 交出去以后主程序不留附件。只记名字和是不是图片，等客户按位置补选。 */
function toMissingFiles(attachments: NonNullable<ChatMessageRecord['attachments']>): Pick<OpenConversation, 'missing' | 'draftSlots'> {
  const missing = toExtras(attachments, [])
  return { missing, draftSlots: missing.map((extra, i) => ({ extra, image: attachments[i].kind === 'image' })) }
}

/** 只按仍在输入框里的附件核对。已经确认的图片不能再按名字抵另一个位置。 */
function withDraftFiles(current: OpenConversation, attachments: OpenConversation['attachments'], slots = current.draftSlots): OpenConversation {
  const missing = current.missing ?? noExtras
  const required: DraftAttachmentSlot[] = [...slots ?? []]
  for (const extra of missing) {
    if (extra.kind === 'attachment' && !slots?.some(slot => slot.extra === extra)) {
      required.push({ extra, image: extra.name === '图片' || isMissingImage(extra) })
    }
  }
  const others = missing.filter(extra => extra.kind !== 'attachment')
  const unchosen = withoutChosen(others, toExtras([], current.skills))
  if (!required.length) return { ...current, attachments, missing: current.missing && unchosen }
  const names = toExtras(attachments, [])
  const available = attachments.map((file, i) => ({ file, name: names[i].name })).filter(({ file }) => !slots?.some(slot => slot.file === file))
  const draftSlots = required.map((slot): DraftAttachmentSlot => {
    if (slot.file && attachments.includes(slot.file)) return slot
    const empty = { extra: slot.extra, image: slot.image }
    if (needsImageConfirmation(empty)) return empty
    const index = available.findIndex(({ file, name }) => name === slot.extra.name && (!slot.image || file.kind === 'image'))
    return index < 0 ? empty : { ...empty, file: available.splice(index, 1)[0].file }
  })
  const { files, left } = retryFiles(draftSlots)
  return {
    ...current, draftSlots,
    attachments: [...files, ...available.map(item => item.file)],
    missing: [...left, ...unchosen],
  }
}

export function retryImageChoice(view: OpenConversation) {
  const slots = view.draftSlots
  if (!slots?.some(needsImageConfirmation)) return
  const file = view.attachments.find(item => item.kind === 'image' && !slots.some(slot => slot.file === item))
  if (!file) return
  let number = 0
  const positions = slots.flatMap((slot, index) => {
    if (slot.image) number += 1
    return needsImageConfirmation(slot) ? [{ number, index }] : []
  })
  return { file, positions }
}

function needsIndividualPick(slot: RetrySlot): boolean {
  return !!slot.checkOrder && !slot.file
}

/** 只有明确选了粘贴或替换才允许图片改名。一次贴一张时，其余附件仍要补齐。 */
function matchRetryFiles(slots: readonly RetrySlot[], added: readonly ChatMessageAttachmentInput[], replacingImages: boolean) {
  if (replacingImages && added.some(file => file.kind !== 'image')) return
  const names = toExtras(added, [])
  const pending = slots.find(needsIndividualPick)
  if (pending) {
    if (replacingImages || added.length !== 1 || names[0].name !== pending.extra.name) return
    return retryFiles(slots.map(slot => slot === pending ? { ...slot, file: added[0] } : slot))
  }
  const available = names.map((extra, index) => ({
    extra,
    // 主程序给的名字也可能已经截短。连界面上都分不清的，不能让客户确认一份猜出来的顺序。
    file: added.some((other, i) => i !== index && other.name === added[index].name) ? undefined : added[index],
    // 草稿里的名字最多 120 字，不能把文件选择框的返回顺序当成原来的顺序。
    checkOrder: names.some((other, i) => i !== index && other.name === extra.name),
  }))
  const ordered: RetrySlot[] = []
  for (const slot of slots) {
    if (slot.file || slot.extra.kind !== 'attachment') ordered.push(slot)
    else if (replacingImages) ordered.push(isMissingImage(slot.extra) ? available.shift() ?? slot : slot)
    else {
      // 普通重选必须一次选齐，每个名字只抵一个还空着的位置。
      const index = available.findIndex(({ extra }) => extra.name === slot.extra.name)
      if (index < 0) return
      ordered.push(available.splice(index, 1)[0])
    }
  }
  if (available.length) return
  return retryFiles(ordered)
}

function retryFiles(slots: readonly RetrySlot[]) {
  return {
    slots,
    files: slots.flatMap(slot => slot.file ? [slot.file] : []),
    left: slots.flatMap(slot => slot.file ? [] : [slot.extra]),
  }
}

/** 客户最后连着说了几遍这句话。“继续”这样的短句常常会连着说。 */
function countRepeats({ messages }: ChatConversationDetail, text: string): number {
  const asked = messages.filter(({ role }) => role === 'user')
  let count = 0
  while (asked.at(-1 - count)?.content === text) count += 1
  return count
}

/** 只剩编号的技能。编号就是名字。 */
function toChosenSkill(id: string): SkillForChat {
  return { id, name: id, summary: '' }
}

function joinSkills(returned: ReadonlyArray<SkillForChat>, chosen: ReadonlyArray<SkillForChat>): ReadonlyArray<SkillForChat> {
  return [...returned.filter(({ id }) => !chosen.some((skill) => skill.id === id)), ...chosen]
}

/** 上一句停在“未发送”或者说不准发没发出去，客户改发了另一句：上一句连附件和技能放回输入框，不能跟着没了。 */
function keepUnsent(current: OpenConversation, text: string, attachments: ReadonlyArray<ChatMessageAttachmentInput>, skills: ReadonlyArray<SkillForChat>): Pick<OpenConversation, 'text' | 'attachments' | 'skills' | 'missing'> | undefined {
  const { outgoing, outgoingAttachments = [], outgoingSkills = [], outgoingMissing = noExtras, missing = noExtras } = current
  if (!outgoing) return undefined
  const ids = new Set(attachments.map(({ attachmentId }) => attachmentId))
  const left = outgoingAttachments.filter(({ attachmentId }) => !ids.has(attachmentId))
  const leftSkills = outgoingSkills.filter(({ id }) => !skills.some((skill) => skill.id === id))
  if (outgoing.text === text && left.length === 0 && leftSkills.length === 0) return undefined
  const again = outgoing.text === text
  return {
    text: again ? current.text : joinWords(outgoing.text, current.text),
    attachments: [...left, ...current.attachments],
    skills: joinSkills(leftSkills, current.skills),
    missing: again ? missing : joinExtras(outgoingMissing, missing),
  }
}

/** 新对话要放在哪个文件夹里，没选是 undefined。 */
function folderNameOf({ folders, folderId, startProject }: ChatSessionState): string | undefined {
  return startProject?.name ?? folders.find(({ id }) => id === folderId)?.name
}

function hasHomeDraft({ homeText, homeAttachments, homeSkills, homeMissing }: ChatSessionState): boolean {
  return homeText.trim() !== '' || homeAttachments.length + homeSkills.length + homeMissing.length > 0
}

function toBubbles(attachments: ReadonlyArray<ChatMessageAttachmentInput>, skills: ReadonlyArray<SkillForChat>) {
  return [...attachments.map(({ attachmentId, name }) => ({ key: attachmentId, name, icon: iconForFile(name) })), ...skills.map(({ id }) => toSkillBubble(id))]
}

interface SendOptions {
  attachments?: OpenConversation['attachments']
  skills?: OpenConversation['skills']
  forkChoice?: ChatChoice
  /** 和正在发送的原句一起更新，不能在两次写盘之间留下空草稿。 */
  composer?: Partial<Pick<OpenConversation, 'text' | 'attachments' | 'skills' | 'restoredSkillIds' | 'missing' | 'draftSlots' | 'forkDraft'>>
}

export type ChatSession = ReturnType<typeof createChatSession>

/** 主进程一条消息最多收这么多，多了它会说。这里只用来决定要不要先把内容读出来。 */
const maximumAttachments = 5

/** 对话这一块的状态：首页输入框、历史列表、打开过的每条对话。界面只读这一份，点了什么都从这里出去。 */
export function createChatSession(options: ChatSessionOptions) {
  const { chat, notify, now } = options
  const store = createObservable<ChatSessionState>(emptyChatState)
  const folders = createOpenActions()
  const files = createHostActionRunner(() => undefined)
  const ledgers = new Map<string, SendLedger & { choice: ChatChoice }>()
  // 这次登录里选过的文件、技能和请求号不进草稿。重开只剩原话、选项和需补选的名字。
  const heldDetails = new WeakMap<ChatHeldQuestion, {
    attachments?: OpenConversation['outgoingAttachments']
    skills?: OpenConversation['outgoingSkills']
    missing?: DraftExtras
    retrySlots?: readonly RetrySlot[]
    ledger?: SendLedger & { choice: ChatChoice }
  }>()
  const loads = new Map<string, { events: ChatDomainEvent[] }>()
  const earlierReads = new Map<string, symbol>()
  /** 新对话读好前还不在 conversations 里，仍要听它被移除、被别处用上的事件。 */
  const pendingForks = new Set<{ source: string; target?: string }>()
  let openCopy: ((id: string) => void) | undefined
  const buffers = new Map<string, ReturnType<typeof createEventBuffer>>()
  /** 换人、退出就加一：上一个人还没回来的结果一律不要。 */
  let generation = 0
  let owner: string | null = null
  let catalogRead = 0
  const heardWhileListing = new Map<string, ChatConversationSummary>()
  let listRead = 0
  const pageRead = createLatestRequest()
  let lastBalance: number | undefined
  /** 客户自己点过首页的 AI。点过以后，不再跟着默认的那一家走。 */
  let providerChosen = false
  let skillService: SkillSource | null = null
  const skillReads = new Map<string, number>()
  const pendingDefaults = new Map<string, Partial<ChatChoice>>()
  const drafts = createDraftKeeper({ chat, notify, getState: store.getState, onRestore: restoreDrafts, onRiskChange({ atRisk, saving }) {
    const state = store.getState()
    if (state.wordsAtRisk !== atRisk || state.wordsSaving !== saving) update({ wordsAtRisk: atRisk, wordsSaving: saving })
  } })
  store.subscribe(drafts.follow)

  function update(change: Partial<ChatSessionState>) {
    store.setState((current) => ({ ...current, ...change }))
  }

  function patch(id: string, change: (current: OpenConversation) => OpenConversation) {
    store.setState((current) => {
      const previous = current.conversations[id]
      if (!previous) return current
      const next = settleForkTurn(change(previous))
      return next === previous ? current : { ...current, conversations: { ...current.conversations, [id]: next } }
    })
  }

  function conversation(id: string): OpenConversation | undefined {
    return store.getState().conversations[id]
  }

  async function ask<T, E extends string = ChatErrorCode>(run: () => Promise<UiResult<T, E>>): Promise<UiResult<T, E | 'NO_ANSWER'>> {
    try {
      return await run()
    } catch {
      return { ok: false, error: { code: 'NO_ANSWER', customerMessage: unfinishedMessage, retryable: true } }
    }
  }

  function providerOf(providerId: string): ComposerProvider {
    return store.getState().providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)
  }

  function applyCatalog(snapshot: ChatProviderCatalogSnapshot) {
    const providers = snapshot.providers.map(toComposerProvider)
    const missing = snapshot.missingDefaultProviderNotice
    store.setState((current) => {
      const kept = providers.some(({ id }) => id === current.providerId)
      const choices = Object.fromEntries(Object.entries(current.choices).flatMap(([id, choice]) => {
        const provider = providers.find((candidate) => candidate.id === id)
        return provider ? [[id, settleHomeChoice(provider, choice)]] : []
      }))
      // 只有重新读到这家可用的模型，才让客户手动发原句。保留附件、请求号和下一句草稿。
      let updated: Record<string, OpenConversation> | undefined
      for (const [id, view] of Object.entries(current.conversations)) {
        const outgoing = view.outgoing
        if (outgoing?.status.kind !== 'blocked' || !(needsModelReload(outgoing.status) || needsReinstall(outgoing.status))) continue
        if (!providers.some(provider => provider.id === view.detail?.providerId && !provider.unavailable && provider.models.length)) continue
        updated ??= { ...current.conversations }
        updated[id] = { ...view, outgoing: { ...outgoing, status: { kind: 'unsent' } } }
      }
      return {
        ...current,
        catalog: 'ready',
        catalogFailure: undefined,
        conversations: updated ?? current.conversations,
        acceptsAttachments: snapshot.attachmentLimits.maxCount > 0,
        options: snapshot.providers,
        providers,
        providerId: kept ? current.providerId : snapshot.defaultProviderId ?? providers[0]?.id ?? '',
        choices,
        notices: missing?.fallbackValue ? { ...current.notices, [missing.fallbackValue]: missing.customerMessage } : current.notices,
      }
    })
    void loadDefaults(store.getState().providerId)
  }

  /** 现读一遍，读不出来是 undefined。读的时候原来那一份先留着。 */
  async function loadSkills(providerId: string): Promise<ReadonlyArray<SkillForChat> | undefined> {
    const service = skillService
    if (!service) return undefined
    const started = generation
    const read = (skillReads.get(providerId) ?? 0) + 1
    skillReads.set(providerId, read)
    const set = (list: SkillList) => store.setState((current) => ({ ...current, skillLists: { ...current.skillLists, [providerId]: list } }))
    const known = store.getState().skillLists[providerId]
    if (known?.status !== 'ready') set({ status: 'loading', items: known?.items ?? [] })
    const result = await ask(() => service.listForChat({ providerId }))
    if (started !== generation) return undefined
    if (skillReads.get(providerId) === read) {
      set(result.ok ? { status: 'ready', items: result.data.skills } : { status: 'failed', items: known?.items ?? [], failedMessage: result.error.customerMessage })
    }
    return result.ok ? result.data.skills : undefined
  }

  async function loadDefaults(providerId: string) {
    const provider = store.getState().providers.find(({ id }) => id === providerId)
    if (!provider || provider.unavailable || store.getState().choices[providerId] || pendingDefaults.has(providerId)) return
    const edits: Partial<ChatChoice> = {}
    pendingDefaults.set(providerId, edits)
    const result = await ask(() => chat.getDefaults({ providerId }))
    if (pendingDefaults.get(providerId) !== edits) return
    pendingDefaults.delete(providerId)
    const latest = providerOf(providerId)
    // 只合回没动过的选项。例如先点「接受编辑」，仍要等到原型号，不能改用列表第一款。
    const choice = result.ok
      ? settleChoice(latest, { ...choiceOf(result.data), ...edits })
      : settleHomeChoice(latest, { ...emptyChoice, ...edits })
    const notice = result.ok && edits.modelId === undefined ? result.data.missingNotices[0]?.customerMessage : undefined
    store.setState((current) => ({
      ...current,
      choices: { ...current.choices, [providerId]: choice },
      notices: notice === undefined ? current.notices : { ...current.notices, [providerId]: notice },
    }))
  }

  async function loadCatalog(): Promise<void> {
    const started = generation
    const read = catalogRead += 1
    if (store.getState().options.length === 0) update({ catalog: 'loading', catalogFailure: undefined })
    const result = await ask(() => chat.listProviders())
    if (started !== generation || read !== catalogRead) return
    if (result.ok) applyCatalog(result.data)
    // 正在换登录时读不到，换完主程序会说一声，到时再读。
    else if (result.error.code !== 'ACCOUNT_SWITCHED') {
      const { code, customerMessage } = result.error
      const fallback = code === 'UNAUTHENTICATED' ? '登录已失效，请重新登录。' : '暂时无法读取模型，请稍后重试。'
      update({ catalog: 'failed', catalogFailure: customerMessage.trim() || fallback })
    }
  }

  async function loadList(): Promise<void> {
    const started = generation
    const read = listRead += 1
    heardWhileListing.clear()
    const result = await ask(() => chat.listConversations({ limit: 50 }))
    if (started !== generation || read !== listRead) return
    if (result.ok) {
      // 刷新没成功时仍在用原列表，正在翻的那一页也仍然有效。
      pageRead.invalidate()
      // 读的这段时间里变过的，以事件为准：读到的那一份可能是变之前的。
      const heard = [...heardWhileListing.values()]
      const unchanged = result.data.items.filter(({ conversationId }) => !heardWhileListing.has(conversationId))
      const items = [...heard, ...unchanged].sort(byUpdatedAt)
      update({ list: { status: 'ready', items, nextCursor: resolveHistoryCursor(result.data, items), loadingMore: false } })
    } else if (result.error.code !== 'ACCOUNT_SWITCHED') {
      const unreadable = result.error.code === 'CONVERSATION_RECORDS_UNREADABLE'
      store.setState((current) => current.list.status === 'ready' ? current : {
        ...current, list: { ...current.list, status: 'failed', unreadable, failedMessage: unreadable ? undefined : result.error.customerMessage },
      })
    }
  }

  function noteSummary(summary: ChatConversationSummary) {
    heardWhileListing.set(summary.conversationId, summary)
    store.setState((current) => {
      if (current.list.status !== 'ready') return current
      const items = [summary, ...current.list.items.filter(({ conversationId }) => conversationId !== summary.conversationId)].sort(byUpdatedAt)
      const nextCursor = current.list.nextCursor === summary.conversationId ? resolveHistoryCursor(current.list, items) : current.list.nextCursor
      return { ...current, list: { ...current.list, items, nextCursor } }
    })
  }

  function forgetConversation(id: string) {
    heardWhileListing.delete(id)
    const { list } = store.getState()
    const items = list.items.filter(({ conversationId }) => conversationId !== id)
    const nextCursor = list.nextCursor === id ? resolveHistoryCursor(list, items) : list.nextCursor
    // 正在读的那一份里可能还有它，作废了再读一遍；前面没有别的可以接着数的，也从头读。
    const reading = list.status === 'loading' || list.nextCursor === id && nextCursor === undefined && !list.loadMoreFailed
    listRead += 1
    pageRead.invalidate()
    buffers.get(id)?.clear()
    buffers.delete(id)
    loads.delete(id)
    earlierReads.delete(id)
    ledgers.delete(id)
    askedBefore.delete(id)
    drafts.forget(id)
    store.setState((current) => {
      const conversations = { ...current.conversations }
      delete conversations[id]
      return { ...current, conversations, list: { ...current.list, nextCursor, loadingMore: false, items } }
    })
    if (reading) void loadList()
  }

  function dropFolder(folderId: string | null) {
    if (folderId === null) return
    store.setState((current) => ({
      ...current,
      folderId: current.folderId === folderId ? null : current.folderId,
      folders: current.folders.filter(({ id }) => id !== folderId),
    }))
  }

  function applyEvents(id: string, events: ReadonlyArray<ChatDomainEvent>) {
    patch(id, (current) => events.reduce<OpenConversation>((view, event) => {
      if (!view.detail) return view
      const next = { ...view, ...followQuestion(view, view.detail, event), detail: applyChatEvent(view.detail, event, now) }
      // 重读没成功时，状态通知不能替旧正文作证，但这一轮的完整回答能直接画出来。
      if (view.detailStale && deliversReply(event)) return { ...next, detailStale: false }
      return event.type === 'turn-started' ? { ...next, outgoing: undefined, rechargedBalanceLabel: undefined } : next
    }, current))
  }

  function bufferOf(id: string) {
    const existing = buffers.get(id)
    if (existing) return existing
    const buffer = createEventBuffer((events) => applyEvents(id, events))
    buffers.set(id, buffer)
    return buffer
  }

  // 占用和目录的判断只在这一次登录里有效。重新发送要用原句的选项和编号，不能带走下一句。
  function expireFork(id: string) {
    const view = conversation(id)
    const outgoing = view?.outgoing
    if (outgoing?.status.kind !== 'blocked') return
    const retryFolder = outgoing.status.code === 'PROJECT_FOLDER_NOT_FOUND' && view?.detail?.projectFolder.isDefaultWorkspace === false
    if (!retryFolder && outgoing.status.code !== 'CONVERSATION_IN_USE') return
    patch(id, current => ({
      ...current,
      retryChoice: current.retryChoice ?? ledgers.get(id)?.choice,
      outgoing: { ...outgoing, replacementId: undefined, retryFolder, status: { kind: 'unsent' } },
    }))
  }

  function expireForks() {
    pendingForks.clear()
    for (const id of Object.keys(store.getState().conversations)) expireFork(id)
  }

  function receive(event: ChatDomainEvent) {
    if (event.type === 'account-scope-reset') {
      expireForks()
      // 换登录时对话服务是停着的，放开以后再读一遍。换没换人由外面说，这里不清东西。
      if (event.lease && owner !== null) refresh()
      return
    }
    if (owner === null) return
    if (event.type === 'conversation-removed' || event.type === 'turn-started') {
      for (const fork of pendingForks) {
        if (event.conversationId === fork.source || event.conversationId === fork.target) pendingForks.delete(fork)
      }
    }
    if (event.type === 'providers-changed') {
      catalogRead += 1
      applyCatalog(event.snapshot)
      return
    }
    if (event.type === 'conversation-removed') return forgetConversation(event.conversationId)
    if (event.type === 'conversation-created' || event.type === 'conversation-updated') noteSummary(event.conversation)
    const id = event.type === 'conversation-created' || event.type === 'conversation-updated' ? event.conversation.conversationId : 'conversationId' in event ? event.conversationId : undefined
    if (id === undefined || !conversation(id)) return
    const load = loads.get(id)
    if (load) load.events.push(event)
    else bufferOf(id).push(event)
  }

  // 旧正文还在、甚至有新事件，都不能说明这次重读成功。被换人或后一次读取取代时不给结果。
  async function readConversation(id: string): Promise<{ ok: true } | { ok: false; customerMessage: string } | undefined> {
    const started = generation
    const load = { events: [] }
    // 先把已经收到的都画上，才知道这次开始读的时候到了哪一个字。
    buffers.get(id)?.flush()
    const superseded = loads.get(id)
    if (superseded) applyEvents(id, superseded.events)
    loads.set(id, load)
    const shown = conversation(id)?.detail
    patch(id, (current) => current.detail
      ? { ...current, detailStale: true }
      : current.status === 'failed' ? { ...current, status: 'loading' } : current)
    const result = await ask(() => chat.getConversation({ conversationId: id }))
    if (started !== generation || loads.get(id) !== load) return
    loads.delete(id)
    if (!result.ok) {
      patch(id, (current) => {
        // 已经画出来的内容不因为后来一次没读到就收走；攒着的事件接着用。
        if (current.detail) return current
        return { ...current, status: 'failed', failedMessage: result.error.code === 'NO_ANSWER' ? undefined : result.error.customerMessage }
      })
      if (conversation(id)?.detail) applyEvents(id, load.events)
      return { ok: false, customerMessage: result.error.customerMessage }
    }
    const detail = replayEvents(result.data, load.events, now, shown)
    // 重读正文后可能从同一条消息重新翻页，旧请求的失败不能挡住新的那次。
    earlierReads.delete(id)
    patch(id, (current) => {
      const outgoing = settleOutgoing(current, detail, id)
      const questions = load.events.reduce<OpenConversation>((view, event) => view.detail
        ? { ...view, ...followQuestion(view, view.detail, event), detail: applyChatEvent(view.detail, event, now) }
        : view, current)
      return {
        ...current, status: 'ready', detail, detailStale: false, failedMessage: undefined, outgoing, questionLog: questions.questionLog, closedQuestion: questions.closedQuestion,
        earlier: 'idle', earlierFailure: undefined,
        rechargedBalanceLabel: current.outgoing && !outgoing ? undefined : current.rechargedBalanceLabel,
      }
    })
    void loadResumedProvider(id, detail)
    return { ok: true }
  }

  async function loadResumedProvider(id: string, detail: ChatConversationDetail) {
    const { providerId, modelId } = detail
    if (providerId !== 'dsh' || !modelId) return
    const base = providerOf(providerId)
    const option = store.getState().options.find(item => item.id === providerId)
    if (!option || base.models.some(model => model.id === modelId || (isFlashModel(model.id) && isFlashModel(modelId)))) return
    const result = await ask(() => chat.getProviderOptions({ providerId, conversationId: id }))
    if (conversation(id)?.detail !== detail || providerOf(providerId) !== base || !result.ok) return
    if (result.data.availability !== 'ready' || !result.data.models.some(model => model.id === modelId || (isFlashModel(model.id) && isFlashModel(modelId)))) return
    const provider = toComposerProvider({ ...option, ...result.data })
    patch(id, current => ({ ...current, resumedProvider: { base, provider, modelId } }))
  }

  function lastAsked(detail: ChatConversationDetail) {
    return findLast(detail.messages, ({ role }) => role === 'user')
  }

  function composerFree(view: OpenConversation) {
    return !view.text && !view.attachments.length && !view.skills.length && !view.missing?.length
  }

  // 回执和结束事件谁都可能先到。已接收的附件不能再用原编号发送，只保留名字请客户补选。
  function settleForkTurn(view: OpenConversation): OpenConversation {
    const { detail, forkTurn } = view
    if (!forkTurn || !detail || detail.activeTurnId === forkTurn.turnId) return view
    const { turnId, userMessageId, choice } = forkTurn
    const end = detail.messages.at(-1)
    if (end?.turnId !== turnId || end.role === 'user') return view
    const settled = { ...view, forkTurn: undefined }
    if (end.failure?.code !== 'INSUFFICIENT_BALANCE' || end.hasProgress !== false ||
        view.choice !== choice || view.outgoing || !composerFree(view)) return settled
    const asked = lastAsked(detail)
    if (asked?.turnId !== turnId || asked.messageId !== userMessageId) return settled
    return {
      ...settled, forkDraft: true, text: asked.content, ...toMissingFiles(asked.attachments ?? []),
      skills: (asked.skillIds ?? []).map(toChosenSkill),
    }
  }

  /** 只有没拿到明确回执时，才需要靠历史记录核对这句话。 */
  function settleOutgoing(view: OpenConversation, detail: ChatConversationDetail, id: string): OutgoingMessage | undefined {
    const { outgoing, outgoingRepeats = 0, retryChoice } = view
    if (!outgoing || inFlight.has(id)) return outgoing
    if (canHoldQuestion(view)) return outgoing
    const last = lastAsked(detail)
    const sameSession = askedBefore.has(id)
    const checkRepeats = !sameSession || !!retryChoice
    const arrived = last?.content === outgoing.text
      && (!sameSession || last.messageId !== askedBefore.get(id))
      && (!checkRepeats || countRepeats(detail, outgoing.text) > outgoingRepeats)
    if (arrived) {
      ledgers.delete(id)
      return undefined
    }
    return outgoing.status.kind === 'sending' ? { ...outgoing, status: { kind: 'unsent' } } : outgoing
  }

  const inFlight = new Set<string>()
  const retryingFolder = new Set<string>()
  /** 发出去之前，对话里客户的最后一句是哪一条。后来读到的还是它，说明这一句没到。 */
  const askedBefore = new Map<string, string | undefined>()

  function show(id: string, detail?: ChatConversationDetail) {
    if (conversation(id)) return
    const draft = drafts.take(id)
    const view: OpenConversation = draft ? {
      ...emptyConversation, text: draft.text, missing: draft.extras, heldQuestions: draft.heldQuestions,
      ...restoredDraftChoice(draft), ...restoredMessage(draft),
    } : emptyConversation
    store.setState((current) => ({
      ...current,
      conversations: {
        ...current.conversations,
        [id]: detail ? { ...view, status: 'ready', detail } : view,
      },
    }))
  }

  /** 读回来以前客户已经接着写了的，接在后面。没打开过的对话，等打开时再填。 */
  function restoreDrafts(saved: ReadonlyArray<ChatDraft>, folder?: ChatProjectFolderRef | null) {
    const home = saved.find(({ conversationId }) => conversationId === null)
    if (home) store.setState((current) => {
      // 读盘前已经进了新建页，那里带来的项目也不能替刚读出的草稿确认位置。
      const needsFolder = home.extras?.some((extra) => extra.kind === 'folder')
      const homeText = joinHomeWords(home.text, current.homeText)
      // 读盘前客户亲手选的优先。两份不同的文字合在一起时，不能擅自替新写的那句选旧位置。
      const picked = current.folders.find(item => item.id === current.folderId)
      const restored = needsFolder && !picked && folder && !folder.isDefaultWorkspace && homeText === home.text
        ? { id: folder.folderId, name: folder.displayName } : undefined
      return {
        ...current,
        ...(needsFolder && { startProject: null, suspendedProject: undefined, folderId: picked?.id ?? restored?.id ?? null }),
        ...(restored && { folders: [...current.folders, restored] }),
        homeText,
        homeMissing: withoutChosen(
          joinExtras(home.extras ?? noExtras, current.homeMissing),
          toExtras(current.homeAttachments, current.homeSkills, needsFolder ? picked?.name ?? restored?.name : folderNameOf(current)),
        ),
      }
    })
    for (const id of Object.keys(store.getState().conversations)) {
      const draft = drafts.take(id)
      if (!draft) continue
      patch(id, (current) => {
        const restored = { ...current, ...restoredDraftChoice(draft), ...(!current.outgoing && restoredMessage(draft)) }
        // 读盘期间已经问了另一句，旧问题仍排在前面，不能覆盖正在等回执的那一句。
        const earlier = [...draft.heldQuestions ?? []]
        if (current.outgoing && draft.unconfirmedText) {
          // 新消息已经占了回执的位置。旧消息即使同文也不能按新消息的回执核销，更不能变成可重试。
          earlier.push({
            ...choiceOf(draft.continuation ?? emptyChoice), unconfirmed: true, retryText: draft.unconfirmedText,
            ...(draft.unconfirmedExtras?.length && { retryExtras: draft.unconfirmedExtras }),
          })
        } else if (current.outgoing && draft.continuation?.retryText) {
          earlier.push({ ...draft.continuation, retryText: draft.continuation.retryText })
        }
        return {
          ...restored,
          heldQuestions: earlier.length ? [...earlier, ...current.heldQuestions ?? []] : current.heldQuestions,
          text: joinWords(draft.text, current.text),
          missing: joinExtras(draft.extras ?? noExtras, current.missing ?? noExtras),
          outgoing: current.detail ? settleOutgoing(restored, current.detail, id) : restored.outgoing,
        }
      })
    }
  }

  function open(id: string) {
    const known = conversation(id)
    if (!known) show(id)
    if (!known || known.status === 'failed' || (known.detailStale && !loads.has(id))) void readConversation(id)
    else if (known.detail?.providerId === 'dsh' && known.resumedProvider?.base !== providerOf('dsh')) {
      void loadResumedProvider(id, known.detail)
    }
  }

  function isBusy({ detail, outgoing }: OpenConversation): boolean {
    return outgoing?.status.kind === 'sending' || detail?.activeTurnId != null || (detail !== undefined && ['running', 'awaiting-answer', 'stopping'].includes(detail.runState))
  }

  function holdQuestion(id: string, view: OpenConversation, dismissed = false): ChatHeldQuestion | undefined {
    if (!view.outgoing || !view.retryChoice || !canHoldQuestion(view)) return
    const extras = outgoingExtrasOf(view)
    const item: ChatHeldQuestion = {
      ...choiceOf(view.retryChoice), retryText: view.outgoing.text,
      ...(dismissed ? { dismissed: true } : extras.length ? { retryExtras: extras } : {}),
    }
    if (!dismissed) heldDetails.set(item, {
      attachments: view.outgoingAttachments, skills: view.outgoingSkills, missing: view.outgoingMissing, retrySlots: view.outgoing.retrySlots, ledger: ledgers.get(id),
    })
    return item
  }

  /** 只有点过的这一张才接管重试入口。原来的输入框、下一句和其他卡片都不参与。 */
  function selectHeld(id: string, item: ChatHeldQuestion) {
    const view = conversation(id)
    if (!view?.detail || isBusy(view) || inFlight.has(id) || item.dismissed || item.unconfirmed || !view.heldQuestions?.includes(item)) return
    const previous = holdQuestion(id, view)
    if (view.outgoing && !previous) return notify('请先处理当前未发送的消息')
    const heldQuestions = view.heldQuestions.filter(other => other !== item)
    if (previous) heldQuestions.push(previous)
    const live = heldDetails.get(item)
    if (live?.ledger) ledgers.set(id, live.ledger)
    else ledgers.delete(id)
    askedBefore.delete(id)
    patch(id, current => ({
      ...current, heldQuestions: heldQuestions.length ? heldQuestions : undefined,
      outgoing: { text: item.retryText, attachments: toBubbles(live?.attachments ?? [], live?.skills ?? []), retrySlots: live?.retrySlots, status: { kind: 'unsent' } },
      outgoingAttachments: live?.attachments, outgoingSkills: live?.skills, outgoingRepeats: undefined,
      outgoingMissing: live ? live.missing : item.retryExtras, retryChoice: choiceOf(item), selectingRetry: item.modelId === null,
    }))
    return conversation(id)
  }

  function dismissRetry(id: string, item?: ChatHeldQuestion) {
    const view = conversation(id)
    if (!view || isBusy(view) || inFlight.has(id)) return
    if (item) {
      if (item.dismissed || item.unconfirmed || !view.heldQuestions?.includes(item)) return
      patch(id, current => ({
        ...current, heldQuestions: current.heldQuestions?.map(other => other === item
          ? { ...choiceOf(item), retryText: item.retryText, dismissed: true } : other),
      }))
    } else {
      const dismissed = holdQuestion(id, view, true)
      if (!dismissed) return
      ledgers.delete(id)
      askedBefore.delete(id)
      patch(id, current => ({
        ...current, heldQuestions: [...current.heldQuestions ?? [], dismissed], outgoing: undefined,
        outgoingAttachments: undefined, outgoingSkills: undefined, outgoingMissing: undefined, outgoingRepeats: undefined,
        retryChoice: undefined, selectingRetry: false,
      }))
    }
    const removed = item ? heldDetails.get(item)?.attachments : view.outgoingAttachments
    for (const { attachmentId } of removed ?? []) {
      if (!view.attachments.some(file => file.attachmentId === attachmentId)) void ask(() => chat.removeAttachment({ conversationId: id, attachmentId }))
    }
  }

  function choiceFor(id: string): ChatChoice {
    const view = conversation(id)
    if (!view?.detail) return emptyChoice
    const provider = retryProvider(providerOf(view.detail.providerId), view)
    const retry = view.outgoing && view.selectingRetry ? view.retryChoice : undefined
    const selected = retry ?? view.choice ?? choiceOf(view.detail)
    // 等重选时保留原来的强度，选定后才按新模型支持的档位核对。
    if (view.forkDraft || retry) return hasModel(provider, selected) ? selected : { ...selected, modelId: null }
    const choice = settleChoice(provider, selected)
    return provider.id === 'dsh' && selected.modelId === null ? { ...choice, modelId: null, reasoningEffort: null } : choice
  }

  function hasModel(provider: ComposerProvider, choice: ChatChoice) {
    return !provider.unavailable && provider.models.some(model => model.id === choice.modelId)
  }

  function keepForkDraft(id: string, choice: ChatChoice, text: string, attachments: ReadonlyArray<ChatMessageAttachmentInput> = [], skills: ReadonlyArray<SkillForChat> = []) {
    patch(id, current => ({
      ...current, forkDraft: true, choice: { ...choice, modelId: null }, outgoing: undefined,
      retryChoice: undefined, selectingRetry: false,
      text: joinWords(text, current.text), attachments: [...attachments, ...current.attachments], skills: joinSkills(skills, current.skills),
    }))
    notify('原来的模型已不可用，消息未发送，请重新选择模型后发送')
  }

  function requestRetryModel(id: string, choice: ChatChoice) {
    patch(id, current => ({
      ...current, retryChoice: { ...choice, modelId: null }, selectingRetry: true,
      // 型号在点击之后才被拒绝，退回气泡上的重新发送入口。原有占用卡片仍能接续。
      outgoing: current.outgoing?.status.kind === 'sending' ? { ...current.outgoing, status: { kind: 'unsent' } } : current.outgoing,
    }))
    notify('原来的模型已不可用，请选择模型后再重试原消息')
  }

  /** 名字只能核对客户从这条消息重新选过的文件，不能证明输入框里的同名文件属于它。 */
  async function reselectRetryAttachments(id: string, item?: ChatHeldQuestion, source: 'dialog' | 'paste' | 'replace-image' = 'dialog') {
    if (picking.has(id)) return
    const view = item ? selectHeld(id, item) : conversation(id)
    if (!view?.detail || !view.outgoing || !canHoldQuestion(view) || inFlight.has(id) || isBusy(view)) return
    const { outgoing, detail } = view
    const missing = view.outgoingMissing ?? noExtras
    const replacing = source !== 'dialog'
    const slots = outgoing.retrySlots ?? missing.map(extra => ({ extra }))
    const individual = slots.some(needsIndividualPick)
    if (individual && replacing) return
    if (replacing ? !missing.some(isMissingImage) : !missing.some(extra => extra.kind === 'attachment')) return
    const started = generation
    picking.add(id)
    const result = await ask(() => chat.selectAttachments({
      source: source === 'paste' ? 'paste' : 'dialog', providerId: detail.providerId, conversationId: id,
      ...(replacing && { allowedKinds: ['image'] as const }),
      existingAttachmentIds: (view.outgoingAttachments ?? []).map(file => file.attachmentId),
    }))
    if (generation !== started) return
    picking.delete(id)
    const current = conversation(id)
    const applies = current?.outgoing === outgoing && current.outgoingMissing === view.outgoingMissing
    if (!result.ok) return applies ? notify(result.error.customerMessage) : undefined
    const { added, canceled } = result.data
    if (canceled || !added.length) return
    const matched = individual && result.data.skippedReason ? undefined : matchRetryFiles(slots, added, replacing)
    const existing = new Set([...current?.attachments ?? [], ...current?.outgoingAttachments ?? []].map(file => file.attachmentId))
    const ids = new Set(added.map(file => file.attachmentId))
    const valid = applies && matched && ids.size === added.length && !added.some(file => existing.has(file.attachmentId))
    for (const attachmentId of ids) {
      if (!existing.has(attachmentId) && !(valid && matched.files.some(file => file.attachmentId === attachmentId))) {
        void ask(() => chat.removeAttachment({ conversationId: id, attachmentId }))
      }
    }
    if (!valid) {
      if (applies && individual) return notify('请只选一个与这个位置名称相符的附件')
      if (applies) notify(replacing ? '请只选图片，数量不要超过原消息缺少的图片数' : '请一次选齐原消息需要的附件，名称和数量都要相符')
      return
    }
    patch(id, latest => ({
      ...latest, outgoingMissing: matched.left, outgoingAttachments: matched.files,
      outgoing: { ...outgoing, retrySlots: matched.slots, attachments: toBubbles(matched.files, view.outgoingSkills ?? []) },
    }))
  }

  /** 确认只针对这一次补选，切到另一条问题或再次补选后，旧按钮不能替新附件确认。 */
  function retryOrder(id: string, item?: ChatHeldQuestion) {
    const slots = item ? heldDetails.get(item)?.retrySlots : conversation(id)?.outgoing?.retrySlots
    if (!slots?.some(slot => slot.checkOrder)) return
    const attachments = slots.filter(slot => slot.extra.kind === 'attachment')
    const nextIndex = attachments.findIndex(needsIndividualPick)
    const finish = (reset: boolean) => {
      if (!reset && nextIndex >= 0) return
      const view = item ? selectHeld(id, item) : conversation(id)
      if (!view?.outgoing || view.outgoing.retrySlots !== slots || !canHoldQuestion(view) || isBusy(view) || inFlight.has(id)) return
      const outgoing = view.outgoing
      const next = retryFiles(slots.map(slot => slot.checkOrder ? { extra: slot.extra, file: reset ? undefined : slot.file } : slot))
      patch(id, current => ({
        ...current, outgoingMissing: next.left, outgoingAttachments: next.files,
        outgoing: { ...outgoing, retrySlots: next.slots, attachments: toBubbles(next.files, view.outgoingSkills ?? []) },
      }))
      if (reset) for (const { file, checkOrder } of slots) {
        if (checkOrder && file && !view.attachments.some(other => other.attachmentId === file.attachmentId)) {
          void ask(() => chat.removeAttachment({ conversationId: id, attachmentId: file.attachmentId }))
        }
      }
    }
    return {
      names: attachments.map(slot => slot.file?.name ?? `待选 · ${slot.extra.name}`),
      nextPosition: nextIndex < 0 ? undefined : nextIndex + 1,
      onConfirm: () => finish(false),
      onReset: () => finish(true),
    }
  }

  /** 只有重开前那几个附件和技能需要补选，后来给下一句选的不能一起交出去。 */
  function retryOriginal(id: string, view: OpenConversation, outgoing: OutgoingMessage, choice: ChatChoice) {
    if (!view.detail || isBusy(view) || inFlight.has(id)) return
    if (view.outgoing?.retrySlots?.some(slot => slot.checkOrder)) return notify('请先确认原消息的附件顺序')
    const provider = retryProvider(providerOf(view.detail.providerId), view)
    if (view.outgoing?.refusedModel && !hasModel(provider, choice)) return
    if (!hasModel(provider, choice)) return requestRetryModel(id, choice)
    const missing = view.outgoingMissing ?? noExtras
    const selected = toExtras([], view.skills)
    const needed = describeMissing(withoutChosen(missing, selected))
    if (needed) return notify(needed)
    // 退出后只保留了名字，遇到同名的不能擅自多带一份或少带一份。
    const matches = (item: DraftExtras[number]) => (extra: DraftExtras[number]) => extra.kind === item.kind && extra.name === item.name
    if (missing.some(item => selected.filter(matches(item)).length !== missing.filter(matches(item)).length)) {
      return notify('有同名的附件或技能，请只选原消息需要的那几项再重试')
    }
    const restoredSkills = view.skills.filter((_, i) => missing.some(matches(selected[i])))
    const attachments = view.outgoingAttachments ?? []
    const skills = [...view.outgoingSkills ?? [], ...restoredSkills]
    const blocked = findSendBlock(provider, toSelection(provider, choice, null), attachments.map(toComposerAttachment))
    if (blocked) {
      patch(id, current => ({ ...current, selectingRetry: true }))
      return notify(retryImageConflict(view, provider) ? '这个模型看不了图片' : blocked)
    }
    const remaining = view.skills.filter(skill => !restoredSkills.includes(skill) || view.restoredSkillIds?.includes(skill.id))
    void submit(id, outgoing.text, 'resend', { attachments, skills, forkChoice: choice, composer: { skills: remaining } })
  }

  async function findReplacement(id: string, isCurrent = () => true): Promise<string | undefined> {
    const view = conversation(id)
    const outgoing = view?.outgoing
    if (!view?.detail || view.detail.projectFolder.isDefaultWorkspace ||
        outgoing?.status.kind !== 'blocked' || outgoing.status.code !== 'PROJECT_FOLDER_NOT_FOUND') return
    const started = generation
    const result = await ask(() => chat.getProjectFolderStatus({ conversationId: id }))
    if (started !== generation || !isCurrent() || conversation(id)?.outgoing !== outgoing || inFlight.has(id)) return
    const replacementId = result.ok && result.data.available ? result.data.replacementId : undefined
    patch(id, current => ({ ...current, outgoing: { ...outgoing, replacementId: replacementId ?? null } }))
    return replacementId
  }

  /** 只有新对话确实能打开，才把未发的那一句交过去。新写的字和后来改的选项仍属于原对话。 */
  async function forkAndResend(id: string, isCurrent: () => boolean, replacementId?: string): Promise<string | undefined> {
    const view = conversation(id)
    const outgoing = view?.outgoing
    if (!view?.detail || outgoing?.status.kind !== 'blocked'
      || !isCurrent() || isBusy(view) || inFlight.has(id)) return
    if (replacementId !== undefined) {
      if (outgoing.status.code !== 'PROJECT_FOLDER_NOT_FOUND' || outgoing.replacementId !== replacementId ||
          view.detail.projectFolder.isDefaultWorkspace || store.getState().folderMove) return
    } else if (view.detail.providerId !== 'codex' || outgoing.status.code !== 'CONVERSATION_IN_USE') return
    const started = generation
    const source = view.detail
    if (owner !== `${source.owner.siteId}:${source.owner.userId}`) return
    // 正在写的下一句可能已经换了模型和权限。接续只认原问题交出去的那一份。
    const choice = view.retryChoice ?? ledgers.get(id)?.choice
    if (!choice) return
    if (retryImageConflict(view, providerOf(source.providerId))) {
      patch(id, current => ({ ...current, selectingRetry: true }))
      notify('这个模型看不了图片')
      return
    }
    const fork: { source: string; target?: string } = { source: id }
    const current = () => pendingForks.has(fork) && isCurrent() && conversation(id)?.outgoing === outgoing
    const failed = (message?: string) => {
      notify(message || '新对话没能打开，原来的消息还在，请重试')
      return undefined
    }
    // 跟原地重试、发送框共用同一把锁。即使页面还来不及收起按钮，也只能选一条路。
    pendingForks.add(fork)
    inFlight.add(id)
    patch(id, (previous) => ({ ...previous, forking: true }))
    try {
      const result = await ask(() => chat.forkConversationToCli({ conversationId: id, ...(replacementId !== undefined && { replacementId }) }))
      if (!current()) return
      if (source.providerId === 'codex' && !result.ok && result.error.code === 'UNSUPPORTED') {
        expireFork(id)
        return failed(replacementId === undefined
          ? '请在原对话点「重新发送」，确认是否仍被占用'
          : '请在原对话点「重新发送」，重新核对工作文件夹')
      }
      if (!result.ok) return failed(result.error.customerMessage)
      if (!result.data.forked) return failed(result.data.customerMessage)
      const { originalConversationId, originalUnchanged, forkedSessionRef: next } = result.data
      if (originalConversationId !== id || !originalUnchanged || !next.trim() || next === id) return failed()

      // 主程序只交回还没用过的副本。可能已经从历史页看过它，读的过程中又动过就停下。
      const previous = conversation(next)
      if (previous && (isBusy(previous) || previous.status === 'loading' || previous.outgoing || previous.heldQuestions?.length || previous.text ||
          previous.attachments.length || previous.skills.length || previous.missing || previous.choice)) {
        return failed('新对话里已有内容，请先在历史对话里查看。原消息还在这里。')
      }
      fork.target = next
      const read = await ask(() => chat.getConversation({ conversationId: next }))
      if (!current()) return
      if (!read.ok) return failed(read.error.customerMessage)
      const detail = read.data
      if (detail.conversationId !== next || detail.providerId !== source.providerId || detail.billingSourceKind !== source.billingSourceKind
        || detail.owner.siteId !== source.owner.siteId || detail.owner.userId !== source.owner.userId
        || (replacementId !== undefined && (detail.projectFolder.isDefaultWorkspace || detail.projectFolder.folderId === source.projectFolder.folderId))
        || detail.runState !== 'idle' || detail.activeTurnId !== null || detail.hasPendingRequest || detail.pendingRequest
        || conversation(next) !== previous || inFlight.has(next) || loads.has(next)) return failed()

      show(next, detail)
      const copy = conversation(next)
      if (!copy || copy.text || copy.outgoing || copy.missing || copy.heldQuestions?.length) return failed()
      noteSummary(detail)
      patch(next, current => ({ ...current, status: 'ready', detail, choice }))
      if (!hasModel(providerOf(detail.providerId), choice)) keepForkDraft(next, choice, outgoing.text, view.outgoingAttachments, view.outgoingSkills)
      else void submit(next, outgoing.text, 'action', { attachments: view.outgoingAttachments, skills: view.outgoingSkills, forkChoice: choice })
      ledgers.delete(id)
      askedBefore.delete(id)
      patch(id, (previous) => ({ ...previous, outgoing: undefined, outgoingAttachments: undefined, outgoingSkills: undefined, outgoingMissing: undefined, outgoingRepeats: undefined, retryChoice: undefined, selectingRetry: false }))
      // 宿主和页面用同一个编号，重选当前对话、从副本回原对话和报错重载才分得清。
      if (isCurrent() && started === generation) openCopy?.(next)
      return next
    } finally {
      pendingForks.delete(fork)
      if (started === generation) {
        inFlight.delete(id)
        patch(id, (previous) => ({ ...previous, forking: false }))
      }
    }
  }

  // “继续”、重试、补答都能绕过输入框的发送按钮，也要核对当前菜单。
  function deepSeekSendBlock(providerId: string, choice: ChatChoice, attachments: ReadonlyArray<ChatMessageAttachmentInput>, view?: OpenConversation) {
    if (providerId !== 'dsh') return undefined
    const provider = retryProvider(providerOf(providerId), view)
    return findSendBlock(provider, toSelection(provider, choice, null), attachments.map(toComposerAttachment))
  }

  /** 唯一往外发一句话的地方。编号先记下再发；结果说不准时停下来，不自己再发一次。 */
  async function submit(id: string, text: string, source: SendSource, { attachments = [], skills = [], forkChoice, composer }: SendOptions = {}): Promise<void> {
    const view = conversation(id)
    if (!view?.detail || text.trim() === '' || isBusy(view) || inFlight.has(id)) return
    const started = generation
    const choice = forkChoice ?? choiceFor(id)
    if (view.forkDraft && !choice.modelId) return
    const blocked = deepSeekSendBlock(view.detail.providerId, choice, attachments, view)
    if (blocked) {
      // 首页建对话的这段时间里菜单可能变了。已经从首页拿走的那一句，留在新对话里。
      if (source === 'home') patch(id, (current) => ({ ...current, text, attachments, skills }))
      return notify(blocked)
    }
    if (typeof source === 'object') patch(id, (current) => ({ ...current, questionLog: settleQuestion(current.questionLog, source.answerId) }))
    const keepsNumber = source === 'draft' || source === 'resend'
    const continuing = source === 'action' && forkChoice !== undefined && view.detail.providerId === 'codex'
    const skillIds = skills.map((skill) => skill.id)
    const previous = !forkChoice ? holdQuestion(id, view) : undefined
    const ledger = prepareSend(keepsNumber && !previous ? ledgers.get(id) ?? null : null, {
      conversationId: id,
      text,
      attachmentIds: attachments.map(({ attachmentId }) => attachmentId),
      skillIds,
      modelId: choice.modelId ?? undefined,
      effortId: choice.reasoningEffort ?? undefined,
      permissionId: choice.permissionMode ?? undefined,
      fast: Boolean(choice.fastMode),
      planMode: choice.interactionMode === 'plan',
    }, options.createId)
    // 被挡下的原句仍用同一请求号防重，但可能已让位给另一句，核对回执要从本次重试前算起。
    const keepBaseline = ledgers.get(id)?.clientRequestId === ledger.clientRequestId && askedBefore.has(id) && !canHoldQuestion(view)
    if (!keepBaseline) askedBefore.set(id, lastAsked(view.detail)?.messageId)
    const outgoingRepeats = keepBaseline ? view.outgoingRepeats : countRepeats(view.detail, text)
    ledgers.set(id, { ...ledger, choice })
    inFlight.add(id)
    if (view.outgoing?.retryFolder || (view.outgoing?.status.kind === 'blocked' && view.outgoing.status.code === 'PROJECT_FOLDER_NOT_FOUND')) retryingFolder.add(id)
    const returned = previous ? { heldQuestions: [...view.heldQuestions ?? [], previous] } : keepUnsent({ ...view, ...composer }, text, attachments, skills)
    if (returned && !previous) {
      // 说不准的那一句可能已经到了、扣过钱，不能说成没发送，客户会照着再发一遍。
      const uncertain = view.outgoing?.status.kind === 'blocked' && view.outgoing.status.code === 'SEND_UNCONFIRMED'
      notify(uncertain ? '上一句未能确认是否已发送，已放回输入框，请先查看对话再发送' : '上一句未发送，已放回输入框')
    }
    // 发起重试不代表下一轮已开始。被退回时，上一轮的充值结果仍然有效。
    patch(id, current => ({
      ...current, ...composer, ...returned,
      outgoing: { text, attachments: toBubbles(attachments, skills), status: { kind: 'sending' } },
      outgoingAttachments: attachments, outgoingSkills: skills, outgoingMissing: undefined, outgoingRepeats,
      retryChoice: forkChoice, selectingRetry: false, forkTurn: undefined,
    }))
    const result = await ask(() => chat.sendMessage({ conversationId: id, clientRequestId: ledger.clientRequestId, text, ...toExplicitOptions(choice), ...(attachments.length > 0 ? { attachments } : {}), ...(skillIds.length > 0 ? { skillIds } : {}) }))
    if (started !== generation) return
    inFlight.delete(id)
    retryingFolder.delete(id)
    if (result.ok && result.data.accepted && result.data.conversationId === id && result.data.userMessageId) {
      ledgers.delete(id)
      patch(id, view => view.outgoing && view.rechargedBalanceLabel !== undefined ? { ...view, rechargedBalanceLabel: undefined } : view)
      const { userMessageId } = result.data
      const current = conversation(id)
      // 回执确认的是这一笔请求。长回答会把提问挤到上一页，补读失败也不能再给它一个新编号。
      if (current?.outgoing?.status.kind === 'sending') clearUnsent(id, true)
      if (continuing) {
        const { turnId } = result.data
        patch(id, current => ({ ...current, forkTurn: { turnId, userMessageId, choice } }))
      }
      if (!current?.detail?.messages.some(message => message.role === 'user' && message.messageId === userMessageId)) await readConversation(id)
      return
    }
    if (!result.ok && view.detail.providerId === 'dsh' && result.error.code === 'MODEL_TEMPORARILY_UNAVAILABLE'
      && result.error.actionHint === 'choose-other-payment') {
      patch(id, current => current.outgoing ? {
        ...current, retryChoice: choice, outgoing: { ...current.outgoing, status: { kind: 'unsent' } },
      } : current)
      return notify(result.error.customerMessage)
    }
    const failure = !result.ok ? result.error : result.data.accepted ? { code: 'SEND_UNCONFIRMED' as const } : result.data.blocked
    if (continuing && failure.code === 'INSUFFICIENT_BALANCE') {
      const copy = conversation(id)
      if (copy?.outgoing?.status.kind === 'sending' && composerFree(copy) && copy.choice === choice) {
        patch(id, current => ({
          ...withoutUnsent(current, true), forkDraft: true, text, attachments, skills, rechargedBalanceLabel: undefined,
        }))
        return notify('余额不足，接续的消息未发送，已放回输入框')
      }
    }
    // 主程序明确拒绝了这次型号，原句还没交给工具。只在原句上换，不能带走下一句草稿。
    if (view.detail.providerId === 'dsh' && choice.modelId && failure.code === 'MODEL_UNAVAILABLE') {
      const refusedModel = choice.modelId
      patch(id, current => current.outgoing ? {
        ...current, retryChoice: { ...choice, modelId: null }, selectingRetry: true,
        outgoing: { ...current.outgoing, refusedModel, status: { kind: 'blocked', code: 'MODEL_UNAVAILABLE' } },
      } : current)
      void loadCatalog()
      return
    }
    if (forkChoice && failure.code === 'MODEL_UNAVAILABLE') {
      if (keepsNumber || conversation(id)?.text) requestRetryModel(id, forkChoice)
      else keepForkDraft(id, forkChoice, text, attachments, skills)
      void loadCatalog()
      return
    }
    settleFailure(id, text, choice, failure)
  }

  function settleFailure(id: string, text: string, choice: ChatChoice, { code, customerMessage, actionHint, retryable }: SendFailure & { code: ChatErrorCode | 'NO_ANSWER' }) {
    const giveBack = (current: OpenConversation): OpenConversation => {
      // 原句有自己的附件、技能和权限，退回它自己的气泡，不能跟后来写的字合成一条。
      if (current.retryChoice && current.outgoing) return { ...current, outgoing: { ...current.outgoing, status: { kind: 'unsent' } } }
      return { ...current, outgoing: undefined, text: joinWords(text, current.text), attachments: [...current.outgoingAttachments ?? [], ...current.attachments], skills: joinSkills(current.outgoingSkills ?? [], current.skills) }
    }
    // 客户在它开始之前就点了停止，字放回输入框。
    if (code === 'TURN_NOT_RUNNING') {
      // 这一轮主程序没记下，不会有事件来说停好了。
      patch(id, (current) => leaveStopping(giveBack(current)))
      return
    }
    if (code === 'TURN_ALREADY_RUNNING') {
      patch(id, giveBack)
      if (customerMessage) notify(customerMessage)
      return
    }
    // 附件已经不在主程序手里了，留着只会一直发不出去：字放回输入框，附件请客户重新加。
    if (code === 'ATTACHMENT_NOT_FOUND') {
      // 重试的原话另有卡片，失效的附件也只从这张卡片补，不能把原话拼进下一句。
      patch(id, current => current.retryChoice && current.outgoingAttachments?.length ? {
        ...current, outgoing: { text, status: { kind: 'unsent' }, attachments: toBubbles([], current.outgoingSkills ?? []) },
        outgoingMissing: toExtras(current.outgoingAttachments, []), outgoingAttachments: undefined,
      } : { ...giveBack(current), attachments: current.attachments })
      return notify(customerMessage || '附件已失效，请重新添加')
    }
    // 选好的技能在发之前被删了、停用了、改了名：没发出去，也没扣钱。连技能一起放回去，重新读一遍，标签上会写明是哪一个。
    if (code === 'SKILL_UNAVAILABLE' || code === 'SKILL_UNSUPPORTED') {
      const providerId = conversation(id)?.detail?.providerId
      patch(id, giveBack)
      if (providerId !== undefined) void loadSkills(providerId)
      return notify(customerMessage || '选好的技能现在用不了，消息没有发送')
    }
    // 换登录、没等到回话时，那一句可能已经交出去了。
    const uncertain = code === 'SEND_UNCONFIRMED' || code === 'ACCOUNT_SWITCHED' || code === 'NO_ANSWER'
    if (uncertain) {
      patch(id, (current) => current.outgoing ? { ...current, outgoing: { ...current.outgoing, status: { kind: 'blocked', code: 'SEND_UNCONFIRMED' } } } : current)
      void readConversation(id)
      return
    }
    const known = noticeCodes.has(code)
    patch(id, (current) => ({
      ...current,
      rechargedBalanceLabel: code === 'INSUFFICIENT_BALANCE' ? undefined : current.rechargedBalanceLabel,
      // 退回时输入框可能已经在写下一句。换模型只改原句的重试选择，提示仍指向被拒的那一次。
      retryChoice: code === 'CONVERSATION_IN_USE' || isModelRejection(code) ? choice : current.retryChoice,
      outgoing: {
        text, attachments: toBubbles(current.outgoingAttachments ?? [], current.outgoingSkills ?? []),
        status: known ? { kind: 'blocked', code, customerMessage, actionHint, retryable, ...(code === 'MODEL_UNAVAILABLE' && choice.modelId && { modelId: choice.modelId }) } : { kind: 'unsent' },
      },
    }))
    if (!known && customerMessage) notify(customerMessage)
  }

  /** 这个对话再也发不出去时没发成的那一句，连同附件、技能和后来接着写的。还发得出去的没有。 */
  function readUnsent(id: string) {
    const view = conversation(id)
    const status = view?.outgoing?.status
    if (!view?.outgoing || status?.kind !== 'blocked' || !deadEndCodes.has(status.code)) return undefined
    const { text, attachments, skills, detail, missing = noExtras } = { ...view, ...keepUnsent(view, '', [], []) }
    return { text, attachments, skills, detail, missing, view, keepDraft: !!view.retryChoice }
  }

  // 退格回到原文也算编辑过。占用后重试的原句本来就和下一句分开存。
  function watchUnsent(from: string, unsent: NonNullable<ReturnType<typeof readUnsent>>) {
    if (unsent.keepDraft) return
    return store.subscribe(() => {
      const current = conversation(from)
      const before = unsent.view
      if (current && (current.text !== before.text || current.attachments !== before.attachments
        || current.skills !== before.skills || current.missing !== before.missing)) unsent.keepDraft = true
    })
  }

  /** 已经放到别处了，这里不再留一份。`keepsWriting`：输入框里是后来写的，没有一起带走。 */
  function withoutUnsent(current: OpenConversation, keepsWriting: boolean): OpenConversation {
    return {
      ...current, outgoing: undefined, outgoingAttachments: undefined, outgoingSkills: undefined, outgoingMissing: undefined, outgoingRepeats: undefined,
      retryChoice: undefined, selectingRetry: false,
      ...(keepsWriting ? {} : { text: '', attachments: [], skills: [], restoredSkillIds: undefined, missing: undefined, draftSlots: undefined }),
    }
  }

  function clearUnsent(id: string, keepsWriting = false) {
    patch(id, current => withoutUnsent(current, keepsWriting))
  }

  /** 没发成的那一句带到首页，新对话里不用重打、重新加。工作文件夹带不过去，写明少了它。 */
  function carryUnsentHome(id: string) {
    const unsent = readUnsent(id)
    // 正往新文件夹里搬的，由那一次搬走。
    if (!unsent || inFlight.has(id)) return
    const { text, attachments, skills, detail, missing } = unsent
    const folder = detail && !detail.projectFolder.isDefaultWorkspace ? toExtras([], [], detail.projectFolder.displayName) : noExtras
    store.setState((current) => ({
      ...current,
      homeText: joinWords(text, current.homeText),
      homeAttachments: [...attachments, ...current.homeAttachments],
      homeSkills: joinSkills(skills, current.homeSkills),
      homeMissing: joinExtras(joinExtras(missing, folder), current.homeMissing),
    }))
    forgetChosen(null)
    clearUnsent(id)
  }

  /** 用要发的那句起名字。主程序对名字查得更细，名字不合适不该让整句话发不出去；建对话不花钱，可以再建一次。 */
  async function createNamed(text: string, create: (title?: string) => Promise<UiResult<ChatConversationDetail, ChatErrorCode | 'NO_ANSWER'> | undefined>) {
    const started = generation
    const title = deriveTitle(text)
    const result = await create(title)
    return result && !result.ok && result.error.code === 'INVALID_INPUT' && title !== undefined && started === generation ? create() : result
  }

  /**
   * 在 `place` 里新建一条，`from` 没发成的那一句放进它的输入框，等客户自己发。
   * 不经过首页：首页写着的是另一件事，混在一起会一次发出去。没建成就都不动，返回 undefined。
   * 从点重选起又往输入框里写了、加了东西的，那是下一句，整个留在原处。
   */
  async function continueIn(from: string, place: Pick<ChatCreateConversationInput, 'projectId' | 'projectFolderId'>, unsent: NonNullable<ReturnType<typeof readUnsent>>): Promise<string | undefined> {
    const before = unsent.view
    if (!before.detail || !before.outgoing || conversation(from)?.outgoing !== before.outgoing) return undefined
    const { providerId } = before.detail
    const started = generation
    const choice = choiceFor(from)
    const input = { providerId, ...toExplicitOptions(choice), ...place }
    const original = { text: before.outgoing.text, attachments: before.outgoingAttachments ?? [], skills: before.outgoingSkills ?? [], missing: before.outgoingMissing ?? noExtras }
    const result = await createNamed(original.text, (title) => ask(() => chat.createConversation(title === undefined ? input : { ...input, title })))
    if (!result || started !== generation) return undefined
    if (!result.ok) {
      notify(result.error.customerMessage)
      return undefined
    }
    const { conversationId } = result.data
    show(conversationId, result.data)
    noteSummary(result.data)
    // 原来那一句已经不是这一笔了，搬过去就成了两份。
    const after = conversation(from)
    const target = conversation(conversationId)
    if (!after || after.outgoing !== before.outgoing || !target || target.outgoing || isBusy(target) || inFlight.has(conversationId)) return undefined
    // 两处按同一个决定分。新对话先出现在左栏，回话到以前可能已经点开写了字。
    function split(source: OpenConversation, destination: OpenConversation) {
      const { text, attachments, skills, missing } = unsent.keepDraft ? original : unsent
      const extras = joinExtras(missing, destination.missing ?? noExtras)
      const next = {
        ...destination, choice, text: joinWords(text, destination.text), attachments: [...attachments, ...destination.attachments],
        skills: joinSkills(skills, destination.skills), missing: extras.length ? extras : undefined,
      }
      return { left: withoutUnsent(source, unsent.keepDraft), next }
    }
    inFlight.add(conversationId)
    try {
      // 超限另开对话沿用普通草稿保存。只有换目录才需要先写交接记录，再撤下原稿。
      const overLimit = before.outgoing.status.kind === 'blocked' && before.outgoing.status.code === 'ATTACHMENT_LIMIT_EXCEEDED'
      const saved = overLimit ? { ok: true } as const : await drafts.move(from, conversationId, split)
      if (started !== generation) return undefined
      const source = conversation(from)
      const destination = conversation(conversationId)
      if (!source || !destination || source.outgoing !== before.outgoing) {
        notify('草稿没能移到新对话，请查看原对话。')
        return undefined
      }
      if (!saved.ok) {
        // 新对话已写入主程序，等待期间客户也可能在里面打了字，不能直接删。
        notify(`草稿仍在原对话，新对话已保留。${saved.reason || '暂时无法移动草稿，请稍后重试。'}`)
        return undefined
      }
      // 一起换，避免订阅者把交接一半的画面又交给主程序。
      const { left, next } = split(source, destination)
      update({ conversations: {
        ...store.getState().conversations,
        [from]: left,
        [conversationId]: next,
      } })
      return conversationId
    } finally {
      if (started === generation) inFlight.delete(conversationId)
    }
  }

  async function pickFolder(open: () => ReturnType<typeof chat.selectProjectFolder>): Promise<ChatProjectFolderRef | null> {
    const started = generation
    const result = await ask(open)
    if (started !== generation) return null
    if (result.ok) return result.data.folder
    notify(result.error.customerMessage)
    return null
  }

  function useFolder({ folderId, displayName }: ChatProjectFolderRef) {
    store.setState((current) => ({ ...current, startProject: null, suspendedProject: undefined, folderId, folders: [...current.folders.filter(({ id }) => id !== folderId), { id: folderId, name: displayName }] }))
    forgetChosen(null)
  }

  function leaveStopping(current: OpenConversation): OpenConversation {
    return current.detail?.runState === 'stopping' && current.detail.activeTurnId == null ? { ...current, detail: { ...current.detail, runState: 'idle' } } : current
  }

  async function answer(id: string, input: ChatInteractiveResponseInput, onAccepted?: () => void): Promise<void> {
    const started = generation
    if (conversation(id)?.answeringRequestId === input.requestId) return
    patch(id, (current) => ({ ...current, answeringRequestId: input.requestId }))
    const result = await ask(() => chat.respondInteractiveRequest(input))
    if (started !== generation) return
    if (result.ok) {
      onAccepted?.()
      return
    }
    patch(id, (current) => current.answeringRequestId === input.requestId ? { ...current, answeringRequestId: undefined } : current)
    notify(result.error.customerMessage)
    if (result.error.code === 'INTERACTIVE_REQUEST_EXPIRED' || result.error.code === 'NO_ANSWER') void readConversation(id)
  }

  function changeSkills(id: string | null, change: (current: ReadonlyArray<SkillForChat>) => ReadonlyArray<SkillForChat>) {
    if (id === null) store.setState((current) => ({ ...current, homeSkills: change(current.homeSkills) }))
    else patch(id, current => {
      const skills = change(current.skills)
      const selected = toExtras([], skills)
      const restoredSkillIds = skills.filter((skill, index) => current.restoredSkillIds?.includes(skill.id)
        || current.missing?.some(extra => extra.kind === 'skill' && extra.name === selected[index].name)).map(skill => skill.id)
      return { ...current, skills, restoredSkillIds }
    })
    forgetChosen(id)
  }

  /** 重新选上了的，不用再说少了它。 */
  function forgetChosen(id: string | null) {
    if (id === null) store.setState((current) => ({ ...current, homeMissing: withoutChosen(current.homeMissing, toExtras(current.homeAttachments, current.homeSkills, folderNameOf(current))) }))
    else patch(id, current => current.missing?.length ? withDraftFiles(current, current.attachments) : current)
  }

  /** 一处草稿：首页的，或者某条对话的。 */
  function changeAttachments(id: string | null, change: (current: ReadonlyArray<ChatMessageAttachmentInput>) => ReadonlyArray<ChatMessageAttachmentInput>) {
    if (id !== null) return patch(id, current => withDraftFiles(current, change(current.attachments)))
    store.setState(current => ({ ...current, homeAttachments: change(current.homeAttachments) }))
    forgetChosen(null)
  }

  async function updateSummary(input: { readonly conversationId: string; readonly title?: string; readonly pinned?: boolean }): Promise<void> {
    const started = generation
    const result = await ask(() => chat.updateConversation(input))
    if (started !== generation) return
    if (!result.ok) return notify(result.error.customerMessage)
    noteSummary(result.data)
    patch(input.conversationId, (current) => current.detail ? { ...current, detail: { ...current.detail, title: result.data.title } } : current)
  }

  const picking = new Set<string | null>()

  /** 正文和侧栏可能同时出现同一个文件。系统实际只做定位时，还要告诉客户去哪里找。 */
  async function showFile(conversationId: string, changeId: string, action: 'open' | 'reveal') {
    const input = { conversationId, changeId }
    const key = JSON.stringify([conversationId, changeId, action])
    const result = await files.run<{ ok: true; message?: string }>(key, async () => {
      const reply = action === 'open' ? await chat.openFileChangeInSystemApp(input) : await chat.revealFileChangeInFolder(input)
      if (!reply.ok) {
        if (reply.error.code === 'ACCOUNT_SWITCHED') return { ok: false, canceled: true }
        return { ok: false, message: reply.error.customerMessage }
      }
      return { ok: true, message: 'customerMessage' in reply.data ? reply.data.customerMessage : undefined }
    }, unfinishedMessage)
    if (result?.message) notify(result.message)
  }

  function refresh() {
    void loadCatalog()
    void loadList()
    if (owner !== null) void drafts.load(owner)
    for (const id of Object.keys(store.getState().conversations)) void readConversation(id)
  }

  function clear(keepHomeDraft = false) {
    generation += 1
    folders.reset()
    files.reset()
    // 在清画面之前停下，清空的那一下不能当成客户自己删掉的。
    drafts.stop()
    for (const buffer of buffers.values()) buffer.clear()
    buffers.clear()
    loads.clear()
    earlierReads.clear()
    pendingForks.clear()
    ledgers.clear()
    askedBefore.clear()
    inFlight.clear()
    retryingFolder.clear()
    picking.clear()
    skillReads.clear()
    pendingDefaults.clear()
    lastBalance = undefined
    providerChosen = false
    // 只接回首页输入框，不能把上一轮的对话、文件夹许可或模型列表一起带过来。
    store.setState(({ homeText, homeAttachments, homeSkills, homeMissing }) => keepHomeDraft
      ? { ...emptyChatState, homeText, homeAttachments, homeSkills, homeMissing }
      : emptyChatState)
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,

    /**
     * 现在是谁。同一个人重新登录：内容留着，重新读一遍。换了人、退出：上一个人的全部清掉。
     * 登录过期不要传 null，等重新登录以后再说；那段时间内容还在屏幕上，只是发不出去。
     */
    signIn(next: string | null, keepHomeDraft = false) {
      if (next === owner && next !== null) {
        expireForks()
        folders.reset()
        files.reset()
        // 选文件夹的许可跟着登录走，重新登录以后旧的不能用了。字还在屏幕上，少了文件夹要写明。已有的项目还是那个人的，不受影响。
        store.setState((current) => ({ ...current, folders: [], folderId: null, homeMissing: current.startProject ? current.homeMissing : joinExtras(current.homeMissing, toExtras([], [], folderNameOf(current))) }))
        refresh()
        return
      }
      clear(owner === null && next !== null && keepHomeDraft)
      owner = next
      if (next !== null) refresh()
    },

    setHomeText(text: string) {
      store.setState((current) => ({ ...current, homeText: text, ...(text.trim() === '' && { homeMissing: noExtras, suspendedProject: undefined }) }))
    },

    /** 客户看过了少了哪几样，不用再写着。null 是首页。 */
    dismissMissing(id: string | null) {
      if (id === null) update({ homeMissing: noExtras, suspendedProject: undefined })
      else patch(id, current => ({ ...current, missing: undefined, draftSlots: undefined }))
    },

    confirmRetryImage(id: string, attachmentId: string, index: number) {
      patch(id, current => {
        const choice = retryImageChoice(current)
        if (!choice || choice.file.attachmentId !== attachmentId || !choice.positions.some(position => position.index === index)) return current
        const slots = current.draftSlots?.map((slot, i) => i === index ? { ...slot, file: choice.file } : slot)
        return withDraftFiles(current, current.attachments, slots)
      })
    },

    /** 首页默认用哪一家由主程序定。客户自己选过、或者名单里没有这一家，就不换。 */
    followDefaultProvider(providerId: string) {
      const current = store.getState()
      if (providerChosen || current.providerId === providerId || !current.providers.some(({ id }) => id === providerId)) return
      update({ providerId })
      void loadDefaults(providerId)
    },

    /** 主程序先收下了这一句，连同选好的技能：清掉输入框。这时候又接着打了字、另选了技能的，留着。 */
    clearHome(sentText: string, sentSkills: ReadonlyArray<SkillForChat> = []) {
      store.setState((current) => ({
        ...current,
        homeText: current.homeText === sentText ? '' : current.homeText,
        homeSkills: current.homeSkills.filter((skill) => !sentSkills.includes(skill)),
        homeMissing: noExtras,
        folderId: null,
        startProject: null,
        suspendedProject: undefined,
      }))
    },

    /** 没发出去的一句退回输入框。这期间另外写了字的，接在后面，两边都不丢。 */
    returnToHome(text: string, folderId: string | null, skillIds: ReadonlyArray<string> = []) {
      store.setState((current) => {
        const known = current.folders.some(({ id }) => id === folderId)
        // 退回来的在首页接着写，那里不能在已有项目里新建。
        return {
          ...current,
          homeText: joinWords(text, current.homeText),
          homeSkills: joinSkills(skillIds.map(toChosenSkill), current.homeSkills),
          folderId: current.folderId ?? (known ? folderId : null),
          startProject: null,
          suspendedProject: undefined,
          // 选过的文件夹已经不能用了，连名字也不知道了。
          homeMissing: folderId === null || known || current.folderId !== null ? current.homeMissing : joinExtras(current.homeMissing, toExtras([], [], '')),
        }
      })
    },

    dropFolder,

    /** 读技能要问另一个领域，接通以后才给。没接通时是 null，“使用技能”那一行也不显示。 */
    connectSkills(service: SkillSource | null) {
      skillService = service
    },

    loadSkills,
    loadDefaults,

    /** 带着技能的输入框又露面了：技能停用以后再打开的，不重读就一直被“没有找到技能”挡着。null 是首页。 */
    refreshSkills(id: string | null, homeProvider = store.getState().providerId) {
      const { homeSkills, conversations } = store.getState()
      const view = id === null ? undefined : conversations[id]
      const providerId = id === null ? homeProvider : view?.detail?.providerId
      const chosen = id === null ? homeSkills : view?.skills ?? []
      if (chosen.length === 0 || providerId === undefined) return
      const provider = providerOf(providerId)
      if (provider.usesSkills && !provider.unavailable) void loadSkills(providerId)
    },

    /** `id` 是 null 时是首页的输入框。 */
    toggleSkill(id: string | null, skillId: string, homeProvider = store.getState().providerId) {
      const { homeSkills, skillLists } = store.getState()
      const view = id === null ? undefined : conversation(id)
      const chosen = id === null ? homeSkills : view?.skills ?? []
      if (chosen.some((skill) => skill.id === skillId)) return changeSkills(id, (current) => current.filter((skill) => skill.id !== skillId))
      const providerId = view?.detail?.providerId ?? homeProvider
      const skill = skillLists[providerId]?.items.find((item) => item.id === skillId)
      const max = providerOf(providerId).usesSkills?.max ?? 0
      if (!skill) return
      if (chosen.length >= max) return notify(`每条消息最多使用 ${max} 个技能`)
      changeSkills(id, (current) => [...current, skill])
    },

    /** `justLooking`：还没装的那一家。 */
    selectProvider(providerId: string, justLooking = providerOf(providerId).installable) {
      providerChosen = true
      update({ providerId })
      void loadDefaults(providerId)
      // 还没装的只是先看一眼，点了“安装”才由主程序记成默认。现在就记，下次打开会自己去装它。
      if (!justLooking) void ask(() => chat.setDefaultProvider({ providerId }))
    },

    changeHomeSelection(change: Partial<ComposerSelection>, providerId = store.getState().providerId) {
      const { choices } = store.getState()
      const before = choices[providerId] ?? emptyChoice
      const provider = providerOf(providerId)
      const fields = chosenOptions(provider, change)
      const pending = pendingDefaults.get(providerId)
      if (pending) Object.assign(pending, fields)
      const after = settleHomeChoice(provider, { ...before, ...fields })
      store.setState((current) => {
        const notices = { ...current.notices }
        delete notices[providerId]
        return { ...current, notices, choices: { ...current.choices, [providerId]: after } }
      })
      const changed = pending ? fields : diffChoice(before, { ...before, ...fields })
      if (Object.keys(changed).length) void ask(() => chat.updateDefaults({ providerId, ...changed }))
    },

    selectFolder(folderId: string | null) {
      update({ folderId, startProject: null, suspendedProject: undefined })
      forgetChosen(null)
    },

    /**
     * 在某个工具里新建，先放在 `project` 里，null 是新文件夹。`chosen` 是客户点名要在这个项目里。
     * 没点名的，草稿写了一半、自己选过文件夹时都不动：那句话是冲着原来的地方写的，换了地方就发错了。
     * 只有少了的正好就是这个项目时，替客户接回来。
     */
    startIn(project: StartProject | null, chosen = false) {
      store.setState((current) => {
        const wasHere = project !== null && current.suspendedProject?.projectId === project.projectId
        const settled = current.folderId !== null || (hasHomeDraft(current) && !wasHere)
        return settled && !chosen ? current : { ...current, startProject: project, suspendedProject: undefined, folderId: null }
      })
      forgetChosen(null)
    },

    /** 到首页、分工时暂时放下项目。从一栏移除时只断开这一栏的草稿，回去也要重选。 */
    leaveProject(removed?: Pick<StartProject, 'projectId' | 'providerId'>) {
      store.setState((current) => {
        const project = current.startProject ?? current.suspendedProject
        if (!project || (removed && (removed.providerId !== project.providerId || removed.projectId !== project.projectId))) return current
        if (!current.startProject) return removed ? { ...current, suspendedProject: undefined } : current
        const keep = hasHomeDraft(current)
        return {
          ...current,
          startProject: null,
          suspendedProject: keep && !removed ? project : undefined,
          homeMissing: keep ? joinExtras(current.homeMissing, toExtras([], [], project.name)) : current.homeMissing,
        }
      })
    },

    /** `id` 是 null 时加到首页的输入框。选来、贴来的由主程序去读，这里只知道名字和大小；拖来的由这里交内容。 */
    async addAttachments(id: string | null, from: 'dialog' | 'paste' | DroppedFiles, homeProvider = store.getState().providerId): Promise<void> {
      const { homeAttachments, choices } = store.getState()
      const view = id === null ? undefined : conversation(id)
      const providerId = view?.detail?.providerId ?? homeProvider
      if (id !== null && !view?.detail) return
      // 拖放没有按钮可以变灰，不说一声客户会以为加上了。
      if (picking.has(id)) return typeof from === 'object' ? notify(dropAgainHint) : undefined
      const { modelId } = id === null ? choices[providerId] ?? emptyChoice : choiceFor(id)
      const provider = retryProvider(providerOf(providerId), view)
      const acceptsImages = provider.models.find((model) => model.id === modelId)?.acceptsImages ?? true
      const dropped = typeof from === 'object' ? from : undefined
      if (dropped && dropped.folders > 0) notify(folderDropHint)
      if (dropped && dropped.files.length === 0) return
      const started = generation
      picking.add(id)
      const files = dropped && await readDroppedFiles(dropped, maximumAttachments - (view?.attachments ?? homeAttachments).length)
      // 读到一半换了账号，上一个人的文件不能交到这个人名下。
      if (started !== generation) return
      const result = await ask(() => chat.selectAttachments({
        ...(typeof from === 'object' ? { source: 'drop', files } : { source: from }),
        providerId,
        ...(id === null ? {} : { conversationId: id }),
        ...(modelId === null ? {} : { modelId }),
        existingAttachmentIds: (view?.attachments ?? homeAttachments).map(({ attachmentId }) => attachmentId),
        ...(acceptsImages ? {} : { allowedKinds: ['text'] as const }),
      }))
      if (started !== generation) return
      picking.delete(id)
      if (!result.ok) return notify(result.error.customerMessage)
      const { added, skippedReason } = result.data
      if (added.length > 0) changeAttachments(id, (current) => [...current, ...added])
      if (skippedReason) notify(skippedReason)
    },

    removeAttachment(id: string | null, attachmentId: string) {
      changeAttachments(id, (current) => current.filter((attachment) => attachment.attachmentId !== attachmentId))
      void ask(() => chat.removeAttachment({ attachmentId, ...(id === null ? {} : { conversationId: id }) }))
    },

    rename: (id: string, title: string) => updateSummary({ conversationId: id, title }),
    pin: (id: string, pinned: boolean) => updateSummary({ conversationId: id, pinned }),

    async exportConversation(id: string): Promise<void> {
      const started = generation
      const result = await ask(() => chat.exportConversation({ conversationId: id }))
      if (started !== generation) return
      if (!result.ok) notify(result.error.customerMessage)
      else if (!result.data.canceled) notify('对话已导出')
    },

    /** 移走了才是 true。 */
    async remove(id: string): Promise<boolean> {
      const started = generation
      const result = await ask(() => chat.removeConversation({ conversationId: id }))
      if (started !== generation) return false
      if (!result.ok) {
        notify(result.error.customerMessage)
        return false
      }
      forgetConversation(id)
      notify('已从列表移除')
      return true
    },

    /** 对话列表坏了、读不出来时，留着旧文件重新开始。 */
    async startOver(): Promise<void> {
      const started = generation
      const result = await ask(() => chat.resetConversationRecords())
      if (started !== generation) return
      if (!result.ok) return notify(result.error.customerMessage)
      update({ list: emptyChatState.list })
      await loadList()
    },

    /** 在系统的文件管理器里打开选好的文件夹。位置由主程序自己找，打不开的原因也由它说。 */
    openFolder(folderId: string, conversationId?: string) {
      const target = conversationId === undefined ? { folderId } : { folderId, conversationId }
      return folders.open(JSON.stringify(target), () => chat.openProjectFolder(target), notify, unfinishedMessage)
    },

    /** 打开项目现在用着的文件夹，不管里面的旧对话当时在哪。 */
    openProject(projectId: string) {
      return folders.open(JSON.stringify({ projectId }), () => chat.openProjectFolder({ projectId }), notify, unfinishedMessage)
    },

    /** 只选一个，不替首页选上：分工那一页有自己的输入框。 */
    chooseFolder: () => pickFolder(() => chat.selectProjectFolder()),

    async browseFolder() {
      const folder = await pickFolder(() => chat.selectProjectFolder())
      if (folder) useFolder(folder)
    },

    /**
     * 项目原来的文件夹不在了，重新指一个；不知道是哪个项目时只是另选一个文件夹。取消了、没选成返回 undefined。
     * `from` 里没发出去的那一句放进新建好的对话，编号一起返回；没有要带的，选好的文件夹留给新建对话页。
     * 从点下去到搬完，这一句跟重试、发送共用同一把锁：两条路都走就会搬两份，或者把后来写的清掉。
     */
    async chooseProjectFolder(projectId: string | undefined, from: string | undefined, members: readonly string[] = []): Promise<{ readonly conversationId?: string } | undefined> {
      if (store.getState().folderMove) {
        notify('正在换到新文件夹，请稍候')
        return undefined
      }
      // 重试中提示卡已收起，项目菜单这时拿不到 from，仍要等同项目的重试结束。
      if (members.some(id => retryingFolder.has(id))) {
        notify('正在重试，请稍后再换文件夹')
        return undefined
      }
      if (from !== undefined && inFlight.has(from)) return undefined
      const started = generation
      const unsent = from !== undefined ? readUnsent(from) : undefined
      const stop = from !== undefined && unsent ? watchUnsent(from, unsent) : undefined
      update({ folderMove: { from } })
      if (from !== undefined) inFlight.add(from)
      try {
        const folder = await pickFolder(() => projectId === undefined ? chat.selectProjectFolder() : chat.reselectProjectFolder({ projectId }))
        if (!folder) return undefined
        if (from !== undefined && unsent) {
          const conversationId = await continueIn(from, { projectFolderId: folder.folderId }, unsent)
          return conversationId === undefined ? undefined : { conversationId }
        }
        // 从项目菜单修好别处的文件夹，不代表要把手里正在写的那一句搬过去。
        const current = store.getState()
        if (projectId !== undefined && current.startProject?.projectId !== projectId && (current.folderId !== null || hasHomeDraft(current))) return {}
        useFolder(folder)
        return {}
      } finally {
        stop?.()
        if (started === generation) {
          if (from !== undefined) inFlight.delete(from)
          update({ folderMove: null })
        }
      }
    },

    /**
     * 没发出去的那一句单独放进新对话。null 是已知的默认工作区，undefined 是找不到原项目，必须另选。
     * 没有要带的返回空的，没建成、正在搬返回 undefined。
     */
    async continueInNew(from: string, projectId: string | null | undefined): Promise<{ readonly conversationId?: string } | undefined> {
      if (inFlight.has(from)) return undefined
      const unsent = readUnsent(from)
      if (!unsent) return {}
      const stop = watchUnsent(from, unsent)
      const started = generation
      inFlight.add(from)
      patch(from, (current) => ({ ...current, forking: true }))
      try {
        let place: Pick<ChatCreateConversationInput, 'projectId' | 'projectFolderId'>
        if (projectId === undefined) {
          const folder = await pickFolder(() => chat.selectProjectFolder())
          if (!folder) return undefined
          place = { projectFolderId: folder.folderId }
        } else {
          place = projectId === null ? {} : { projectId }
        }
        const conversationId = await continueIn(from, place, unsent)
        return conversationId === undefined ? undefined : { conversationId }
      } finally {
        stop?.()
        if (started === generation) {
          inFlight.delete(from)
          patch(from, (current) => ({ ...current, forking: false }))
        }
      }
    },

    hasUnsentWords: () => hasUnsentWords(store.getState()),

    carryUnsentHome,

    /**
     * 建好对话、那一句交出去就返回对话编号，不等它答完。没建成返回 undefined，首页的字还在。
     * 在某个工具里新建的写明是哪一家，首页选着的那一家不跟着变。
     */
    async sendFromHome(providerId = store.getState().providerId): Promise<string | undefined> {
      const { homeText, homeAttachments, homeSkills, homeMissing, creating, choices, folderId, startProject } = store.getState()
      const choice = choices[providerId]
      if (creating || homeMissing.length > 0 || homeText.trim() === '' || !choice) return undefined
      const started = generation
      update({ creating: true })
      // 建对话之前先看技能还在不在：选好以后可能在别处删掉、改名了。少了哪个，标签上会写明。
      if (homeSkills.length > 0 && skillService) {
        const listed = await loadSkills(providerId)
        if (started !== generation) return undefined
        if (!listed || homeSkills.some(({ id }) => !listed.some((skill) => skill.id === id))) {
          update({ creating: false })
          if (!listed) notify('没有读到技能，消息没有发送，请重试')
          return undefined
        }
      }
      // 读技能、建对话的过程中都可能收到新菜单。每次只用当时在售的同一款。
      const result = await createNamed(homeText, async (title) => {
        const current = providerId === 'dsh' ? settleHomeChoice(providerOf(providerId), choice) : choice
        const blocked = deepSeekSendBlock(providerId, current, homeAttachments)
        if (blocked) {
          notify(blocked)
          return undefined
        }
        const input = { providerId, ...toExplicitOptions(current), ...(startProject ? { projectId: startProject.projectId } : folderId === null ? {} : { projectFolderId: folderId }) }
        return ask(() => chat.createConversation(title === undefined ? input : { ...input, title }))
      })
      if (started !== generation) return undefined
      update({ creating: false })
      if (!result) return undefined
      if (!result.ok) {
        notify(result.error.customerMessage)
        // 主程序不认这个文件夹了，再点多少次都一样：收掉，客户照提示重新选。
        if (result.error.code === 'INVALID_INPUT' || result.error.code === 'PROJECT_FOLDER_NOT_FOUND') dropFolder(folderId)
        return undefined
      }
      const detail = result.data
      show(detail.conversationId, detail)
      noteSummary(detail)
      patch(detail.conversationId, (current) => ({ ...current, choice }))
      // 建对话的时候又接着打了字的，留着。
      store.setState((current) => ({ ...current, homeText: current.homeText === homeText ? '' : current.homeText, homeMissing: noExtras, homeAttachments: current.homeAttachments.filter((attachment) => !homeAttachments.includes(attachment)), homeSkills: current.homeSkills.filter((skill) => !homeSkills.includes(skill)) }))
      if (!hasHomeDraft(store.getState())) update({ startProject: null })
      // 选一次文件夹只够开一段对话，留在菜单里下一次就建不成。
      dropFolder(folderId)
      void submit(detail.conversationId, homeText, 'home', { attachments: homeAttachments, skills: homeSkills })
      return detail.conversationId
    },

    open,
    reload: (id: string) => readConversation(id),
    refreshAnswer(id: string) {
      // 没打开过的留到打开时读，也不打断正在读的那一次。
      if (conversation(id)?.detail && !loads.has(id)) void readConversation(id)
    },

    setText(id: string, text: string) {
      patch(id, current => {
        // 全选改写时输入框会短暂变空，不能替客户确认忽略附件。
        const clear = text.trim() === '' && !current.missing?.some(extra => extra.kind === 'attachment')
        return { ...current, text, missing: clear ? undefined : current.missing }
      })
    },

    choiceFor,

    changeSelection(id: string, change: Partial<ComposerSelection>) {
      const view = conversation(id)
      const providerId = view?.detail?.providerId
      if (providerId === undefined) return
      const provider = retryProvider(providerOf(providerId), view)
      if (view?.outgoing?.refusedModel && change.modelId !== undefined && !provider.models.some(model => model.id === change.modelId)) return
      const before = choiceFor(id)
      const choice = applySelectionChange(provider, before, change)
      if (providerId === 'dsh' && before.modelId === null && change.modelId === undefined) choice.modelId = null
      // 改权限或思考强度不等于同意使用默认模型。
      patch(id, current => {
        const retry = current.outgoing && current.selectingRetry
        if (!current.forkDraft && !retry) {
          const status = current.outgoing?.status
          const modelError = status?.kind === 'blocked' && isModelRejection(status.code)
          const hasNextDraft = current.text.trim() || current.attachments.length || current.skills.length || current.missing?.length
          // 原句需要换模型，或者还没开始写下一句时，可以直接从底部换。绝不带上下一句的权限或计划。
          if (current.retryChoice && change.modelId && canHoldQuestion(current) && (!hasNextDraft || modelError || retryImageConflict(current, provider))) {
            const next = applySelectionChange(provider, current.retryChoice, { modelId: change.modelId })
            const modelId = next.modelId === change.modelId ? next.modelId : null
            const retryChoice = { ...current.retryChoice, modelId, reasoningEffort: next.reasoningEffort }
            return { ...current, choice, retryChoice, selectingRetry: !modelId }
          }
          return { ...current, choice }
        }
        const modelId = change.modelId ?? before.modelId
        const chosen = {
          ...choice, modelId, reasoningEffort: modelId ? choice.reasoningEffort : before.reasoningEffort,
          permissionMode: change.permissionId === undefined ? before.permissionMode : choice.permissionMode,
        }
        if (!retry) return { ...current, choice: chosen }
        // DeepSeek 拒绝了原来的付款分组，直到手动重试前，菜单一直显示原句的新选择。
        if (current.outgoing?.refusedModel) return { ...current, retryChoice: chosen }
        const blocked = findSendBlock(provider, toSelection(provider, chosen, null), (current.outgoingAttachments ?? []).map(toComposerAttachment))
        return { ...current, retryChoice: chosen, selectingRetry: !hasModel(provider, chosen) || !!blocked }
      })
    },

    send(id: string) {
      const view = conversation(id)
      if (!view || view.missing?.length || view.text.trim() === '' || isBusy(view) || inFlight.has(id)) return
      if (view.outgoing && view.selectingRetry) return
      const forkChoice = view.forkDraft ? choiceFor(id) : undefined
      const { text, attachments, skills } = view
      if (forkChoice) {
        if (!view.detail || !forkChoice.modelId) return
        const provider = providerOf(view.detail.providerId)
        const blocked = describeMissing(view.missing ?? noExtras) ?? findSendBlock(provider, toSelection(provider, forkChoice, null), attachments.map(toComposerAttachment))
        if (blocked) return notify(blocked)
      }
      void submit(id, text, 'draft', {
        attachments, skills, forkChoice,
        composer: { text: '', attachments: [], skills: [], restoredSkillIds: undefined, missing: undefined, draftSlots: undefined, forkDraft: false },
      })
    },

    /** 没发出去的那一句再发一次，编号不变：主程序认得出是同一句，不会发成两句。 */
    resend(id: string) {
      const view = conversation(id)
      if (!view?.outgoing) return
      if (view.retryChoice) return retryOriginal(id, view, view.outgoing, view.retryChoice)
      if (view.outgoingMissing?.length) {
        // 重启后只有名称，先让客户处理缺失提示，不能直接少带东西重发。
        patch(id, (current) => ({
          ...current, ...keepUnsent(current, '', [], []),
          outgoing: undefined, outgoingAttachments: undefined, outgoingSkills: undefined, outgoingMissing: undefined, outgoingRepeats: undefined,
        }))
        forgetChosen(id)
        notify('上一句未能确认是否已发送，已放回输入框，请先查看对话再发送')
        return
      }
      void submit(id, view.outgoing.text, 'resend', { attachments: view.outgoingAttachments, skills: view.outgoingSkills })
    },

    findReplacement,
    forkAndResend,

    dismissRetry,
    reselectRetryAttachments,
    retryOrder,

    removeDismissed(id: string, item: ChatHeldQuestion) {
      patch(id, current => {
        if ((!item.dismissed && !item.unconfirmed) || !current.heldQuestions?.includes(item)) return current
        const heldQuestions = current.heldQuestions.filter(other => other !== item)
        return { ...current, heldQuestions: heldQuestions.length ? heldQuestions : undefined }
      })
    },

    heldMissing(item: ChatHeldQuestion) {
      return heldDetails.has(item) ? heldDetails.get(item)?.missing : item.retryExtras
    },

    heldAttachments(item: ChatHeldQuestion) {
      if (item.unconfirmed) return missingBubbles(item.retryExtras)
      const live = heldDetails.get(item)
      return toBubbles(live?.attachments ?? [], live?.skills ?? [])
    },

    retryHeld(id: string, item: ChatHeldQuestion) {
      const view = selectHeld(id, item)
      if (view?.outgoing && view.retryChoice) retryOriginal(id, view, view.outgoing, view.retryChoice)
    },

    selectRetryModel(id: string, selecting = true) {
      patch(id, view => {
        if (!canHoldQuestion(view) || inFlight.has(id) || !!view.selectingRetry === selecting) return view
        if (!selecting && (view.outgoing?.refusedModel || !view.retryChoice?.modelId || !view.detail || retryImageConflict(view, providerOf(view.detail.providerId)))) return view
        return { ...view, selectingRetry: selecting }
      })
    },

    onOpenCopy(openConversation: (id: string) => void) {
      openCopy = openConversation
      return () => {
        if (openCopy === openConversation) openCopy = undefined
      }
    },

    /** 在这条对话里发一句新的话，算新的一轮。 */
    say(id: string, text: string) {
      void submit(id, text, 'action')
    },

    /** 把那一轮客户的原话重新发一次。只在那一轮什么都没做时才有这个按钮。 */
    retry(id: string, turnId: string) {
      const view = conversation(id)
      if (!view?.detail || isBusy(view) || inFlight.has(id)) return
      // 首句在发送前就被挡下时，充值卡片指向的仍是原对话的上一句。
      if (view.forkDraft && view.text && view.detail.providerId === 'codex' && view.detail.lastStopReason === 'insufficient-balance') {
        return notify('接续的消息在输入框里，请核对后点「发送」')
      }
      const { messages } = view.detail
      // 历史记录补齐后，旧按钮的回调也不能把已经做过的事从头再发。
      if (messages.some(message => message.turnId === turnId && message.hasProgress)) return
      const asked = messages.find((message) => message.turnId === turnId && message.role === 'user')
      if (!asked) return
      const skills = (asked.skillIds ?? []).map(toChosenSkill)
      if (!asked.attachments?.length) return void submit(id, asked.content, 'action', { skills })
      // 输入框只放一条消息。不能把旧技能带给下一句，也不能借用下一句选的同名附件。
      if (view.outgoing || view.forking) return notify('请先处理当前未发送的消息，再重试原问题')
      if (view.text !== '' || view.attachments.length || view.skills.length || view.missing?.length || view.forkDraft || picking.has(id)) {
        return notify('请先处理输入框里的草稿，再重试原问题')
      }
      // 附件交出去以后主程序就不留了。只记名字，等客户补选或明确忽略。
      patch(id, current => ({ ...current, text: asked.content, skills, ...toMissingFiles(asked.attachments ?? []) }))
      notify('请重新添加附件后再发送')
    },

    async stop(id: string) {
      const started = generation
      const before = conversation(id)?.detail?.runState
      patch(id, (current) => current.detail ? { ...current, detail: { ...current.detail, runState: 'stopping' } } : current)
      const result = await ask(() => chat.stopTurn({ conversationId: id }))
      if (started !== generation) return
      if (!result.ok) {
        patch(id, (current) => current.detail?.runState === 'stopping' && before ? { ...current, detail: { ...current.detail, runState: before } } : current)
        if (result.error.code !== 'TURN_NOT_RUNNING') notify(result.error.customerMessage)
      }
      // 停在主程序记下这一轮之前的，不会有事件来说停好了，所以停成了也再读一次。
      await readConversation(id)
    },

    async loadEarlier(id: string) {
      const view = conversation(id)
      const beforeMessageId = view?.detail?.historyPagination?.nextBeforeMessageId
      if (!view || !beforeMessageId || view.earlier === 'loading' || view.earlierFailure?.retryable === false) return
      const read = Symbol()
      earlierReads.set(id, read)
      patch(id, (current) => ({ ...current, earlier: 'loading', earlierFailure: undefined }))
      const result = await ask(() => chat.getConversation({ conversationId: id, beforeMessageId }))
      if (earlierReads.get(id) !== read) return
      earlierReads.delete(id)
      patch(id, current => {
        if (!current.detail) return current
        if (result.ok) return { ...current, earlier: 'idle', detail: prependEarlier(current.detail, result.data) }
        const { customerMessage, retryable } = result.error
        return { ...current, earlier: 'failed', earlierFailure: { customerMessage, retryable } }
      })
    },

    respondToApproval(id: string, requestId: string, decision: 'allow-once' | 'deny') {
      return answer(id, { kind: 'permission', conversationId: id, requestId, decision })
    },

    decidePlan(id: string, requestId: string, decision: ChatPlanDecision) {
      return answer(id, { kind: 'plan', conversationId: id, requestId, decision })
    },

    answerQuestion(id: string, requestId: string, response: QuestionResponse) {
      const asked = conversation(id)
      const request = asked?.detail?.pendingRequest
      if (!asked?.detail || request?.kind !== 'question' || request.requestId !== requestId) return undefined
      const { detail } = asked
      return answer(id, { kind: 'question', conversationId: id, requestId, ...response }, () => patch(id, (current) => ({ ...current, questionLog: logQuestionResponse(current.questionLog, current.detail ?? detail, request, response) })))
    },

    answerLate(id: string, text: string, requestId: string) {
      void submit(id, text, { answerId: requestId })
    },

    async requestDiff(id: string, changeId: string) {
      const view = conversation(id)
      const status = view?.diffs[changeId]?.status
      if (!view || status === 'loading' || status === 'ready') return
      const started = generation
      const set = (diff: FileDiff) => patch(id, (current) => ({ ...current, diffs: { ...current.diffs, [changeId]: diff } }))
      const pending: FileDiff = { status: 'loading' }
      set(pending)
      const result = await ask(() => chat.getFileChangeDiff({ conversationId: id, changeId }))
      if (started !== generation || conversation(id)?.diffs[changeId] !== pending) return
      if (result.ok) set({ status: 'ready', text: result.data.diffText, truncated: result.data.truncated })
      else set({ status: 'failed', customerMessage: result.error.code === 'ACCOUNT_SWITCHED' ? undefined : result.error.customerMessage })
    },

    openFile: (id: string, changeId: string) => showFile(id, changeId, 'open'),
    revealFile: (id: string, changeId: string) => showFile(id, changeId, 'reveal'),

    reloadList: loadList,
    reloadCatalog: loadCatalog,

    /** AI 名单读到了，或者确定读不到。窗口说“准备好了”之前等它。 */
    catalogSettled(): Promise<void> {
      return new Promise((resolve) => {
        function check(): boolean {
          return owner === null || store.getState().catalog !== 'loading'
        }
        if (check()) return resolve()
        const stop = store.subscribe(() => {
          if (!check()) return
          stop()
          resolve()
        })
      })
    },

    async loadMore(source: 'auto' | 'retry' = 'auto') {
      const { list } = store.getState()
      if (list.status !== 'ready' || list.nextCursor === null || list.loadingMore) return
      // 观察器的通知可能已经排队。失败后只认手动重试，旧的重试也不能翻到下一页。
      if (source !== (list.loadMoreFailed ? 'retry' : 'auto')) return
      const started = generation
      const currentPage = pageRead.begin()
      const cursor = list.nextCursor
      update({ list: { ...list, loadingMore: true, loadMoreFailed: false } })
      const result = await ask(() => chat.listConversations({ limit: 50, cursor }))
      // 列表重读后可能已经在翻新的一页，旧请求不能清掉它的读取状态。
      if (started !== generation || !currentPage()) return
      store.setState((current) => {
        if (!current.list.loadingMore) return current
        if (!result.ok) return { ...current, list: { ...current.list, loadingMore: false, loadMoreFailed: true } }
        // 请求发出后才取消置顶，主程序可能已按新顺序数过了，不能拿这一页当作读完的依据。
        if (current.list.nextCursor !== cursor) return { ...current, list: { ...current.list, loadingMore: false } }
        const known = new Set(current.list.items.map(({ conversationId }) => conversationId))
        const items = [...current.list.items, ...result.data.items.filter(({ conversationId }) => !known.has(conversationId))]
        return { ...current, list: { status: 'ready', items, nextCursor: resolveHistoryCursor(result.data, items), loadingMore: false } }
      })
    },

    /** 余额变多了：停在“余额不足”的对话换成“充值成功”。 */
    noteBalance(amount: number, label: string) {
      const recharged = lastBalance !== undefined && amount > lastBalance
      lastBalance = amount
      if (!recharged) return
      for (const [id, { detail, outgoing }] of Object.entries(store.getState().conversations)) {
        const blocked = outgoing?.status.kind === 'blocked' && outgoing.status.code === 'INSUFFICIENT_BALANCE'
        if (blocked || detail?.lastStopReason === 'insufficient-balance') patch(id, (current) => ({ ...current, rechargedBalanceLabel: label }))
      }
    },

    /** 开始听主程序的事件，返回停下来的办法。 */
    connect() {
      const unsubscribe = chat.subscribe(receive)
      return () => {
        unsubscribe()
        clear()
        owner = null
      }
    },
  }
}
