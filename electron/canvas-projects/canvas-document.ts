import { createHash } from 'node:crypto'
import { hasExactKeys, isAbsentOr, isArrayOf, isBoundedText, isIntegerBetween, isOneOf, isUnique, matches } from '../cloud-config/shape'
import { isRecoveryUuid } from '../recovery-inbox-v1'
import type { CanvasBoardDocument, CanvasBoardEdge, CanvasBoardNode } from '../ui-bridge/core/canvas-contract'

/** 跟界面 board-model.ts 的 maximumNodes 一样。 */
export const maximumCanvasNodes = 500
export const maximumCanvasEdges = 2_000
export const maximumCanvasNodeText = 20_000
export const maximumCanvasNameLength = 60
/** 整份工程存成文件最多这么大：再大就不是客户在画布上拖出来的了。 */
export const maximumCanvasProjectBytes = 16 * 1024 * 1024

const nodeKinds = ['image', 'text', 'video', 'audio', 'group'] as const
const nodeStates = ['planned', 'running', 'failed', 'unconfirmed'] as const
const maximumCoordinate = 1_000_000
const identifierPattern = /^[A-Za-z0-9_-]{1,64}$/

export interface StoredCanvasProject {
  /** 只有带新字段的画布才提升版本，旧版提示更新，不会把它当坏文件用备份盖掉。 */
  readonly version: 1 | 2 | 3
  readonly projectId: string
  /** 改过几次，只留在文件里。交给界面的是 `canvasRevision`。 */
  readonly revision: number
  readonly name: string
  readonly createdAt: string
  readonly updatedAt: string
  /** 客户删掉的先收起来，不真删。 */
  readonly deletedAt: string | null
  /** 从 0.2 版画布抄过来的，记住抄的是哪一个。 */
  readonly classicId: string | null
  readonly document: CanvasBoardDocument
}

export type StoredCanvasReading =
  | { readonly state: 'ready'; readonly project: StoredCanvasProject }
  | { readonly state: 'newer-version' }
  | { readonly state: 'damaged' }

function isIdentifier(value: unknown): value is string {
  return matches(value, identifierPattern)
}

function isCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= maximumCoordinate
}

function isLength(value: unknown): value is number {
  return isCoordinate(value) && value > 0
}

export function isCanvasTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function isNode(value: unknown): value is CanvasBoardNode {
  return hasExactKeys(
    value,
    ['id', 'kind', 'title', 'x', 'y', 'width', 'height'],
    ['text', 'assetId', 'durationLabel', 'groupId', 'state', 'operationId'],
  )
    && isIdentifier(value.id)
    && isOneOf(value.kind, nodeKinds)
    && isBoundedText(value.title, 0, 200)
    && isCoordinate(value.x) && isCoordinate(value.y) && isLength(value.width) && isLength(value.height)
    && isAbsentOr(value.text, (item) => isBoundedText(item, 0, maximumCanvasNodeText))
    && isAbsentOr(value.assetId, isRecoveryUuid)
    && isAbsentOr(value.durationLabel, (item) => isBoundedText(item, 1, 16))
    && isAbsentOr(value.groupId, isIdentifier)
    && isAbsentOr(value.state, (item) => isOneOf(item, nodeStates))
    && isAbsentOr(value.operationId, isRecoveryUuid)
}

function isEdge(value: unknown): value is CanvasBoardEdge {
  return hasExactKeys(value, ['id', 'from', 'to']) && isIdentifier(value.id) && isIdentifier(value.from) && isIdentifier(value.to)
}

/** 每个位置都得有编号。数组的空位会被 every 跳过，写成 JSON 却会多出 null，下一次就打不开了。 */
function isTrackingList<T>(value: unknown, limit: number, check: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.length > 0 && value.length <= limit && [...value].every(check)
}

function isPromptDraft(value: unknown): value is NonNullable<CanvasBoardDocument['promptDraft']> {
  return hasExactKeys(value, ['text'], ['turnId', 'remainingOutputIds'])
    && typeof value.text === 'string' && value.text.length > 0 && value.text.length <= 8_000 && !value.text.includes('\0')
    && isAbsentOr(value.turnId, isRecoveryUuid)
    && isAbsentOr(value.remainingOutputIds, (ids) => value.turnId === undefined && isTrackingList(ids, 4, isRecoveryUuid) && isUnique(ids))
}

function isPendingTurn(value: unknown): value is NonNullable<CanvasBoardDocument['pendingTurns']>[number] {
  return hasExactKeys(value, ['turnId'], ['retryOutputId']) && isRecoveryUuid(value.turnId) && isAbsentOr(value.retryOutputId, isRecoveryUuid)
}

export function canvasDocumentVersion(document: CanvasBoardDocument): StoredCanvasProject['version'] {
  if (document.pendingTurns || document.promptDraft?.remainingOutputIds) return 3
  return document.promptDraft ? 2 : 1
}

/**
 * 工程内容合不合规。界面交上来的和盘上读出来的用同一套：多一个字段、连线连到没有的格子、编号重复，整份不收。
 * 悄悄丢掉一格，客户要到下次打开才发现少了东西。
 */
export function isCanvasBoardDocument(value: unknown): value is CanvasBoardDocument {
  if (!hasExactKeys(value, ['nodes', 'edges'], ['promptDraft', 'pendingTurns']) || !isAbsentOr(value.promptDraft, isPromptDraft)) return false
  if (!isAbsentOr(value.pendingTurns, (items) => isTrackingList(items, maximumCanvasNodes, isPendingTurn) && isUnique(items.map(({ turnId }) => turnId)))) return false
  const { nodes, edges } = value
  if (!isArrayOf(nodes, 0, maximumCanvasNodes, isNode) || !isArrayOf(edges, 0, maximumCanvasEdges, isEdge)) return false
  const nodeIds = new Set(nodes.map(({ id }) => id))
  return nodeIds.size === nodes.length
    && isUnique(edges.map(({ id }) => id))
    && edges.every(({ from, to }) => from !== to && nodeIds.has(from) && nodeIds.has(to))
    && nodes.every(({ groupId }) => groupId === undefined || nodeIds.has(groupId))
}

/**
 * 交给界面的 revision，存的时候拿回来跟盘上的对。按内容算，不用改过几次：换了素材文件夹以后，
 * 里面同一张可能是以前的备份，改过的次数正好一样、画的是别的，凭次数会把它盖掉。
 */
export function canvasRevision(document: CanvasBoardDocument): number {
  return createHash('sha256').update(JSON.stringify(document)).digest().readUIntBE(0, 6) + 1
}

export function isCanvasProjectName(value: unknown): value is string {
  return isBoundedText(value, 1, maximumCanvasNameLength) && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value)
}

/** 读盘上的一份。永不抛错：认不得的写明是坏了还是版本比这一版新。 */
export function readStoredCanvasProject(text: string, projectId: string): StoredCanvasReading {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { state: 'damaged' }
  }
  if (typeof value === 'object' && value !== null && 'version' in value && typeof value.version === 'number'
    && Number.isSafeInteger(value.version) && value.version > 1) {
    // 只认自己写过的两种扩展。其余未识别的新版照旧保留，不能回退到旧备份。
    if (!('document' in value)) return { state: 'newer-version' }
    const { document } = value
    const draft = value.version === 2 && hasExactKeys(document, ['nodes', 'edges', 'promptDraft'])
    const tracking = value.version === 3 && hasExactKeys(document, ['nodes', 'edges'], ['pendingTurns', 'promptDraft'])
      && (document.pendingTurns !== undefined || hasExactKeys(document.promptDraft, ['text', 'remainingOutputIds']))
    if (!draft && !tracking) return { state: 'newer-version' }
  }
  if (!hasExactKeys(value, ['version', 'projectId', 'revision', 'name', 'createdAt', 'updatedAt', 'deletedAt', 'classicId', 'document'])
    || !isOneOf(value.version, [1, 2, 3] as const) || value.projectId !== projectId || !isRecoveryUuid(projectId)
    || !isIntegerBetween(value.revision, 1, Number.MAX_SAFE_INTEGER)
    || !isCanvasProjectName(value.name)
    || !isCanvasTimestamp(value.createdAt) || !isCanvasTimestamp(value.updatedAt)
    || (value.deletedAt !== null && !isCanvasTimestamp(value.deletedAt))
    || (value.classicId !== null && !matches(value.classicId, /^[a-f0-9-]{36}$/))
    || !isCanvasBoardDocument(value.document) || value.version !== canvasDocumentVersion(value.document)) return { state: 'damaged' }
  return {
    state: 'ready',
    project: {
      version: value.version, projectId, revision: value.revision, name: value.name, createdAt: value.createdAt, updatedAt: value.updatedAt,
      deletedAt: value.deletedAt, classicId: value.classicId, document: value.document,
    },
  }
}

/** 封面用最后放上去的那张图：客户最近做的多半就是它。 */
export function findCanvasCover(document: CanvasBoardDocument): string | undefined {
  for (let index = document.nodes.length - 1; index >= 0; index -= 1) {
    const { kind, assetId, state } = document.nodes[index]
    if (kind === 'image' && assetId !== undefined && state === undefined) return assetId
  }
  return undefined
}

/** 没起名的按「画布 1、画布 2」往下排，不跟已有的重名。 */
export function nextCanvasName(names: readonly string[], base = '画布'): string {
  const taken = new Set(names)
  for (let index = 1; ; index += 1) {
    const candidate = `${base} ${index}`
    if (!taken.has(candidate)) return candidate
  }
}

export function duplicateCanvasName(name: string, names: readonly string[]): string {
  const taken = new Set(names)
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? ' 副本' : ` 副本 ${index}`
    const candidate = [...name].slice(0, maximumCanvasNameLength - suffix.length).join('').trimEnd() + suffix
    if (!taken.has(candidate)) return candidate
  }
}
