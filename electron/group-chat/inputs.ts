import { parseDroppedFiles } from '../dropped-files'
import type { ChatMessageAttachmentInput } from '../native-chat/types'
import { isSafeRelativePath } from './file-rules'
import { isGroupId, isProviderId } from './store'
import {
  GroupChatError,
  groupChatLimits,
  type GroupChatAdoptInput,
  type GroupChatChooseImagesInput,
  type GroupChatConflictChoice,
  type GroupChatFolderInput,
  type GroupChatFollowUpInput,
  type GroupChatGroupInput,
  type GroupChatNoticeRef,
  type GroupChatUndoInput,
  type GroupChatInspectFolderInput,
  type GroupChatPagePictureInput,
  type GroupChatPreviewAdoptionInput,
  type GroupChatRespondInput,
  type GroupChatResumeInput,
  type GroupChatRoundInput,
  type GroupChatShowInFolderInput,
  type GroupChatStartDraft,
  type GroupChatStartInput,
  type GroupChatStopInput,
  type GroupChatVersionInput,
  type GroupChatVersionRef,
} from './types'

/** 界面来的一律当外人的东西看（I5）：只取认识的字段，不认识的不往下传。 */

const maximumAttachments = groupChatLimits.images
const maximumPaths = groupChatLimits.folderFiles * 2

function fail(): never {
  throw new GroupChatError('INVALID_INPUT')
}

/** 界面报来的大小只用来早点说，真要发的时候按读出来的再核一遍。 */
export function assertImageBytes(sizes: readonly number[], receiver?: string): void {
  if (sizes.reduce((total, size) => total + size, 0) <= groupChatLimits.imageBytes) return
  const limit = `合计不能超过 ${groupChatLimits.imageBytes / 1024 ** 2} MB，请减少图片`
  throw new GroupChatError('INVALID_INPUT', receiver ? `${receiver} 还会收到最初的图片，${limit}` : `图片${limit}`)
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail()
  return value as Record<string, unknown>
}

function requestId(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : fail()
}

/** 文件夹编号归项目列表管，这里只挡明显不对的。 */
function folderId(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : fail()
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.length > groupChatLimits.textLength || value.trim() === '' || value.includes('\0')) return fail()
  return value
}

function flag(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean' ? value === true : fail()
}

function providerId(value: unknown): string {
  return isProviderId(value) ? value : fail()
}

function providerIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > groupChatLimits.members) return fail()
  const ids = value.map(providerId)
  return new Set(ids).size === ids.length ? ids : fail()
}

function versionNumber(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : fail()
}

function folder(value: unknown): GroupChatFolderInput {
  const input = record(value)
  if (input.kind === 'new' || input.kind === 'none') return { kind: input.kind }
  return input.kind === 'project' ? { kind: 'project', folderId: folderId(input.folderId) } : fail()
}

function attachment(value: unknown): ChatMessageAttachmentInput {
  const { attachmentId, name, kind, mimeType, sizeBytes } = record(value)
  if (
    typeof attachmentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(attachmentId)
    || typeof name !== 'string' || name.length === 0 || name.length > 255
    || (kind !== 'image' && kind !== 'text' && kind !== 'file')
    || !(mimeType === undefined || (typeof mimeType === 'string' && mimeType.length <= 255))
    || !Number.isSafeInteger(sizeBytes) || Number(sizeBytes) < 0
  ) return fail()
  return { attachmentId, name, kind, sizeBytes: Number(sizeBytes), ...(mimeType === undefined ? {} : { mimeType }) }
}

function attachments(value: unknown): ChatMessageAttachmentInput[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maximumAttachments) return fail()
  const items = value.map(attachment)
  assertImageBytes(items.map(({ sizeBytes }) => sizeBytes))
  return items
}

function references(value: unknown): GroupChatVersionRef[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > groupChatLimits.members) return fail()
  return value.map((entry) => {
    const input = record(entry)
    return { providerId: providerId(input.providerId), version: versionNumber(input.version) }
  })
}

function parseGroupId(value: unknown): string {
  return isGroupId(value) ? value : fail()
}

export function parseGroupInput(value: unknown): GroupChatGroupInput {
  return { groupId: parseGroupId(record(value).groupId) }
}

export function parseRoundInput(value: unknown): GroupChatRoundInput {
  return { ...parseGroupInput(value), round: versionNumber(record(value).round) }
}

const unrestoredReasons: ReadonlyArray<GroupChatNoticeRef['reason']> = ['missing', 'unsure', 'changed', 'busy']

export function parseUndoInput(value: unknown): GroupChatUndoInput {
  const { previewId, earlierFolder, keepNoticeId, notice } = record(value)
  if (previewId !== undefined) {
    if (!isGroupId(previewId) || earlierFolder !== undefined || keepNoticeId !== undefined || notice !== undefined) return fail()
    return { ...parseGroupInput(value), previewId }
  }
  if (earlierFolder !== undefined && earlierFolder !== true) return fail()
  if (keepNoticeId !== undefined && !isGroupId(keepNoticeId)) return fail()
  return { ...parseGroupInput(value), ...(earlierFolder ? { earlierFolder } : {}), ...(keepNoticeId === undefined ? {} : { keepNoticeId }), ...(notice === undefined ? {} : { notice: parseNoticeRef(notice) }) }
}

function parseNoticeRef(value: unknown): GroupChatNoticeRef {
  const { noticeId, reason } = record(value)
  const known = unrestoredReasons.find((name) => name === reason)
  return isGroupId(noticeId) && known ? { noticeId, reason: known } : fail()
}

export function parseChooseImagesInput(value: unknown): GroupChatChooseImagesInput {
  const { attached, source, files } = record(value)
  if (source !== undefined && source !== 'paste') return fail()
  const dropped = files === undefined ? undefined : parseDroppedFiles(files) ?? fail()
  if (dropped && source) return fail()
  if (!Number.isSafeInteger(attached) || Number(attached) < 0 || Number(attached) > maximumAttachments) return fail()
  return { attached: Number(attached), ...(source ? { source } : {}), ...(dropped ? { files: dropped } : {}) }
}

export function parseShowInFolderInput(value: unknown): GroupChatShowInFolderInput {
  const input = record(value)
  const { relativePath, kept } = input
  if (relativePath !== undefined && !isSafeRelativePath(relativePath)) return fail()
  if (input.version !== undefined && relativePath === undefined) return fail()
  if (kept !== undefined && (kept !== true || relativePath === undefined || input.version !== undefined)) return fail()
  return {
    groupId: parseGroupId(input.groupId),
    ...(relativePath === undefined ? {} : { relativePath }),
    ...(input.version === undefined ? {} : { version: references([input.version])[0] }),
    ...(kept ? { kept } : {}),
  }
}

export function parseInspectFolderInput(value: unknown): GroupChatInspectFolderInput {
  return { folderId: folderId(record(value).folderId) }
}

export function parseStartInput(value: unknown): Required<GroupChatStartInput> {
  const input = record(value)
  return {
    clientRequestId: requestId(input.clientRequestId),
    text: text(input.text),
    providerIds: providerIds(input.providerIds),
    folder: folder(input.folder),
    includeSecretFiles: flag(input.includeSecretFiles),
    downloadCloudFiles: flag(input.downloadCloudFiles),
    attachments: attachments(input.attachments),
  }
}

export function parseFollowUpInput(value: unknown): GroupChatFollowUpInput & Required<Pick<GroupChatFollowUpInput, 'references' | 'attachments'>> {
  const input = record(value)
  const ids = input.replacePreviewIds
  if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > groupChatLimits.members
    || !ids.every(isGroupId) || new Set(ids).size !== ids.length)) return fail()
  return {
    groupId: parseGroupId(input.groupId),
    clientRequestId: requestId(input.clientRequestId),
    text: text(input.text),
    providerIds: providerIds(input.providerIds),
    references: references(input.references),
    attachments: attachments(input.attachments),
    ...(ids === undefined ? {} : { replacePreviewIds: [...ids] }),
  }
}

/** 草稿可以是空的，也可以只有空行。 */
function draftText(value: unknown): string {
  return typeof value === 'string' && value.length <= groupChatLimits.textLength && !value.includes('\0') ? value : fail()
}

/** 草稿里的图片只记主程序给过的编号和显示信息。 */
function draftImages(value: unknown): ChatMessageAttachmentInput[] {
  if (!Array.isArray(value)) return fail()
  const images = attachments(value)
  if (new Set(images.map((image) => image.attachmentId)).size !== images.length) return fail()
  for (const [index, image] of images.entries()) {
    if (Object.keys(record(value[index])).some((key) => !['attachmentId', 'name', 'kind', 'mimeType', 'sizeBytes'].includes(key))) return fail()
    if (image.kind !== 'image' || /[\\/\u0000-\u001f]/.test(image.name)) return fail()
    if (image.mimeType !== undefined && !/^image\/[a-zA-Z0-9.+-]+$/.test(image.mimeType)) return fail()
  }
  return images
}

/** 一家都没勾也是客户自己的选择，不能换成整组或默认的两家。 */
function draftProviderIds(value: unknown): string[] {
  return Array.isArray(value) && value.length === 0 ? [] : providerIds(value)
}

export function parseStartDraft(value: unknown): GroupChatStartDraft {
  const input = record(value)
  const chosen = record(input.folder)
  if (Object.keys(chosen).some((key) => key !== 'kind' && (key !== 'folderId' || chosen.kind !== 'project'))) return fail()
  return {
    clientRequestId: requestId(input.clientRequestId),
    text: draftText(input.text),
    providerIds: draftProviderIds(input.providerIds),
    folder: folder(chosen),
    attachments: draftImages(input.attachments),
  }
}

/** 草稿可以只有图片、空行或完全清空。 */
export function parseFollowUpDraft(value: unknown) {
  const input = record(value)
  const images = draftImages(input.attachments)
  if (input.unconfirmed !== undefined && input.unconfirmed !== true) return fail()
  const draft = {
    groupId: parseGroupId(input.groupId), clientRequestId: requestId(input.clientRequestId), text: draftText(input.text), attachments: images,
    ...(input.chosenIds !== undefined && { chosenIds: draftProviderIds(input.chosenIds) }),
    ...(input.unconfirmed === true && { unconfirmed: true as const }),
  }
  if (input.target === undefined) return draft
  const target = record(input.target)
  if (Object.keys(target).some((key) => key !== 'providerIds' && key !== 'references') || !Array.isArray(target.references)) return fail()
  const refs = references(target.references)
  if (target.references.some((item) => Object.keys(record(item)).some((key) => key !== 'providerId' && key !== 'version'))) return fail()
  return { ...draft, target: { providerIds: providerIds(target.providerIds), references: refs } }
}

export function parseResumeInput(value: unknown): GroupChatResumeInput {
  const input = record(value)
  return { groupId: parseGroupId(input.groupId), providerId: providerId(input.providerId), clientRequestId: requestId(input.clientRequestId) }
}

export function parseStopInput(value: unknown): GroupChatStopInput {
  const input = record(value)
  if (input.afterAdoption !== undefined) {
    if (input.providerId !== undefined) return fail()
    return { groupId: parseGroupId(input.groupId), afterAdoption: parseGroupId(input.afterAdoption) }
  }
  return { groupId: parseGroupId(input.groupId), ...(input.providerId === undefined ? {} : { providerId: providerId(input.providerId) }) }
}

const maximumQuestions = 8

function textEntries<TValue>(value: unknown, read: (entry: unknown) => TValue): Record<string, TValue> {
  const entries = Object.entries(record(value))
  if (entries.length > maximumQuestions || !entries.every(([id]) => /^[A-Za-z0-9_.:-]{1,128}$/.test(id))) return fail()
  return Object.assign(Object.create(null) as Record<string, TValue>, Object.fromEntries(entries.map(([id, entry]) => [id, read(entry)])))
}

function shortText(value: unknown): string {
  return typeof value === 'string' && value.length <= 2000 && !value.includes('\0') ? value : fail()
}

/** 题目对不对得上由对话服务核对，那边知道这次问的是什么。这里只管样子，并且只留认识的字段。 */
export function parseRespondInput(value: unknown): GroupChatRespondInput {
  const input = record(value)
  const response = record(input.response)
  const { kind, requestId: id, conversationId } = response
  if ((kind !== 'permission' && kind !== 'question') || typeof id !== 'string' || typeof conversationId !== 'string') return fail()
  // 命令和删除每次都问，群聊里没有「以后都允许」。
  if (kind === 'permission' && response.decision !== 'allow-once' && response.decision !== 'deny') return fail()
  return {
    groupId: parseGroupId(input.groupId),
    providerId: providerId(input.providerId),
    response: {
      kind,
      requestId: id,
      conversationId,
      ...(kind === 'permission' ? { decision: response.decision as string } : {}),
      ...(kind === 'question' ? {
        answers: textEntries(response.answers, (entry) => Array.isArray(entry) && entry.length <= 20 ? entry.map(shortText) : fail()),
        ...(response.freeTextAnswers === undefined ? {} : { freeTextAnswers: textEntries(response.freeTextAnswers, shortText) }),
        ...(response.unanswered === undefined ? {} : { unanswered: flag(response.unanswered) }),
      } : {}),
    },
  }
}

export function parseVersionInput(value: unknown): GroupChatVersionInput {
  const input = record(value)
  return { groupId: parseGroupId(input.groupId), providerId: providerId(input.providerId), version: versionNumber(input.version) }
}

export function parsePagePictureInput(value: unknown): GroupChatPagePictureInput {
  const { device } = record(value)
  if (device !== 'desktop' && device !== 'phone') return fail()
  return { ...parseVersionInput(value), device }
}

export function parsePreviewAdoptionInput(value: unknown): GroupChatPreviewAdoptionInput {
  const input = record(value)
  const version = parseVersionInput(value)
  if (input.destination === undefined) return version
  const destination = folder(input.destination)
  return destination.kind === 'none' ? fail() : { ...version, destination }
}

const conflictChoices: ReadonlySet<unknown> = new Set<GroupChatConflictChoice>(['both', 'new', 'mine'])

export function parseAdoptInput(value: unknown): Required<GroupChatAdoptInput> {
  const input = record(value)
  const choices = Object.entries(input.conflictChoices === undefined ? {} : record(input.conflictChoices))
  const deletePaths = input.deletePaths ?? []
  if (
    !isGroupId(input.previewId)
    || choices.length > maximumPaths || !choices.every(([name, choice]) => isSafeRelativePath(name) && conflictChoices.has(choice))
    || !Array.isArray(deletePaths) || deletePaths.length > maximumPaths || !deletePaths.every((name) => isSafeRelativePath(name))
  ) return fail()
  return {
    previewId: input.previewId,
    // 不用普通对象接：文件名可以叫 __proto__。
    conflictChoices: Object.assign(Object.create(null) as Record<string, GroupChatConflictChoice>, Object.fromEntries(choices)),
    deletePaths,
  }
}
