import { isRecord, isStringArray } from '../input-guards'
import { isPlainSkillName } from '../native-chat/skill-names'
import { isInteractionMode, isPermissionMode } from '../native-chat/types'
import type { FirstRunEnqueuePendingSendInput, FirstRunOpenArtifactInput } from '../ui-bridge/core/first-run-contract'

const maxTextLength = 200_000
const maxIdLength = 200
const maxIds = 100
// 编号只由主进程发，不会有路径分隔符、盘符和空白；带了就是有人拿路径来试。
const unsafeId = /[\\/:\s\u0000-\u001f\u007f]|\.\./

export type FirstRunDraftFields = Omit<FirstRunEnqueuePendingSendInput, 'text' | 'providerId' | 'billingSourceKind'>

export function parseFirstRunId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= maxIdLength && !unsafeId.test(value) ? value : null
}

export function parseDraftText(value: unknown): string | null {
  return typeof value === 'string' && value.length <= maxTextLength ? value : null
}

function parseIds(value: unknown, isId: (id: string) => boolean): string[] | null {
  return isStringArray(value, { maxItems: maxIds, maxLength: maxIdLength }) && value.every(isId) ? value : null
}

function isIssuedId(id: string): boolean {
  return parseFirstRunId(id) !== null
}

function optionText(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.length > 0 && value.length <= maxIdLength && !/[\u0000-\u001f\u007f]/.test(value))
}

/** 只挑认识的字段，缺的不补；任何一项不对就整份不收（I5），返回 null。 */
export function parseDraftFields(input: unknown): FirstRunDraftFields | null {
  if (!isRecord(input)) return null
  const fields: { -readonly [K in keyof FirstRunDraftFields]: FirstRunDraftFields[K] } = {}
  // 技能的编号就是它的名字，客户自己起的，会有中文和空格。
  for (const [key, isId] of [['attachmentIds', isIssuedId], ['skillIds', isPlainSkillName]] as const) {
    if (input[key] === undefined) continue
    const ids = parseIds(input[key], isId)
    if (!ids) return null
    fields[key] = ids
  }
  if (input.folderId !== undefined) {
    const folderId = input.folderId === null ? null : parseFirstRunId(input.folderId)
    if (folderId === null && input.folderId !== null) return null
    fields.folderId = folderId
  }
  for (const key of ['modelId', 'reasoningEffort'] as const) {
    const value = input[key]
    if (value === undefined) continue
    if (!optionText(value)) return null
    fields[key] = value
  }
  if (input.permissionMode !== undefined) {
    if (input.permissionMode !== null && !isPermissionMode(input.permissionMode)) return null
    fields.permissionMode = input.permissionMode
  }
  if (input.interactionMode !== undefined) {
    if (input.interactionMode !== null && !isInteractionMode(input.interactionMode)) return null
    fields.interactionMode = input.interactionMode
  }
  if (input.fastMode !== undefined) {
    if (input.fastMode !== null && typeof input.fastMode !== 'boolean') return null
    fields.fastMode = input.fastMode
  }
  return fields
}

export function parseOpenArtifact(input: unknown): FirstRunOpenArtifactInput | null {
  if (!isRecord(input) || (input.action !== 'open-file' && input.action !== 'reveal-in-folder')) return null
  const conversationId = parseFirstRunId(input.conversationId)
  const fileRefId = parseFirstRunId(input.fileRefId)
  return conversationId && fileRefId ? { conversationId, fileRefId, action: input.action } : null
}
