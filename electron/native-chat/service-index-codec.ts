import { createHash } from 'node:crypto'
import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import { CHAT_INTERACTION_MODES, CHAT_PERMISSION_MODES, CHAT_TURN_STOP_REASONS } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { NativeChatIndex, ServiceProviderId } from './service-model'
import { isPlainSkillName, maxSkillsPerMessage } from './skill-names'
import { restoreQuotaFailure } from './types'

export const nativeChatIndexLimits = Object.freeze({
  bytes: 8 * 1024 * 1024, conversations: 2_000, receipts: 10_000, skillTurns: 10_000, inheritedStops: 20,
  fileChangeProofsPerConversation: 512, fileChangeProofs: 4_096,
  id: 256, requestId: 64, title: 256, preview: 80, folderIdentity: 128, label: 256, model: 256, effort: 64, projectPath: 4096,
})

const messages = {
  invalid: '对话记录有误或不属于当前账号，请先核对。',
  newerBackup: '对话列表备份由更高版本保存，请更新星芒后再试。',
  limit: '对话记录已满，请先从列表移除不需要的对话。',
  changed: '对话记录已变化，请重新打开后再试。',
  storage: '无法安全读取或保存对话记录，请检查后重试。',
}

export class NativeChatIndexError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code])
  }
}

type Owner = Pick<UiAccountLease, 'siteId' | 'userId'>
const limits = nativeChatIndexLimits
const preferenceKeys = ['modelId', 'reasoningEffort', 'permissionMode', 'interactionMode', 'fastMode', 'updatedAt']
const firstVersionKeys = [
  ...preferenceKeys, 'conversationId', 'nativeSessionId', 'providerId', 'billingSourceKind', 'title', 'projectLabel',
  'projectFolder', 'projectPath', 'createdAt', 'activeTurnId', 'lastStopReason', 'lastStopHasProgress', 'receipts',
]
const secondVersionKeys = [...firstVersionKeys, 'titleSource', 'pinned', 'preview', 'folderIdentity', 'lastStopRequestSent']
const thirdVersionKeys = [...secondVersionKeys, 'retiredRequests']
const conversationKeys = [...thirdVersionKeys, 'skillTurns']
const currentVersion = 6

function invalid(): never {
  throw new NativeChatIndexError('invalid')
}

function limit(size: number, maximum: number): void {
  if (size > maximum) throw new NativeChatIndexError('limit')
}

function isProvider(value: unknown): value is ServiceProviderId {
  return value === 'dsh' || value === 'claude' || value === 'codex'
}

function dataField(record: object, key: PropertyKey): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(record, key)
  return !!descriptor?.enumerable && 'value' in descriptor
}

// Apply this to drafts too. Never let JSON.stringify invoke a getter or a
// toJSON method after validation, or silently discard an unrecognised field.
function fields(value: unknown, names?: readonly string[]): asserts value is Record<string, unknown> {
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid()
  const keys = Reflect.ownKeys(value)
  if (names && keys.length !== names.length) invalid()
  for (const key of keys) {
    if (typeof key !== 'string' || !(names ? names.includes(key) : isProvider(key)) || !dataField(value, key)) invalid()
  }
}

function array(value: unknown, maximum: number): asserts value is unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid()
  limit(value.length, maximum)
  if (Reflect.ownKeys(value).length !== value.length + 1) invalid()
  for (let i = 0; i < value.length; i += 1) if (!dataField(value, i)) invalid()
}

// The same few thousand short strings are checked on every save. Remember the
// harmless ones, or a long list takes seconds to send one message.
const harmless = new Set<string>()

function withoutSecrets(value: string): boolean {
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value) || harmless.has(value)) return true
  if (/\b(?:sk-|gh[pousr]_|Bearer\s+)/i.test(value) || redactSecretPatterns(value) !== value) return false
  if (harmless.size >= 20_000) harmless.clear()
  harmless.add(value)
  return true
}

function text(value: unknown, maximum: number): value is string {
  if (typeof value !== 'string') return false
  limit(value.length, maximum)
  return value.length > 0 && value.trim() === value && !/[\x00-\x1f\x7f\ufffd]/.test(value) && withoutSecrets(value)
}

function plainId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= limits.id && /^[a-z0-9][a-z0-9_.-]*$/i.test(value) && !value.includes('..')
}

function id(value: unknown): value is string {
  return text(value, limits.id) && plainId(value)
}

function windowsAlias(value: string): boolean {
  return /[. ]$/.test(value) || /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(value)
}

function label(value: unknown): boolean {
  return text(value, limits.label) && !/[\\/]/.test(value) && !/^(?:[a-z]:|file:|\.{1,2}$)/i.test(value)
}

// This is a stored reference, never permission to access the directory. The
// caller must recheck the actual workspace before using its native session.
function projectPath(value: unknown): boolean {
  if (!text(value, limits.projectPath) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(value)) return false
  if (/^[a-z]:[\\/]/i.test(value)) {
    return !/[<>:"|?*]/.test(value.slice(2)) && !value.slice(3).split(/[\\/]/).some(windowsAlias)
  }
  return /^\/(?!\/)/.test(value) && !value.includes('\\')
}

function timestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return false
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z')
}

function choice(value: unknown, options: readonly string[]): boolean {
  return value === null || (typeof value === 'string' && options.includes(value))
}

function preferences(value: Record<string, unknown>): void {
  const { modelId, reasoningEffort, permissionMode, interactionMode, fastMode, updatedAt } = value
  if ((modelId !== null && (!text(modelId, limits.model) || !/^[a-z0-9][a-z0-9._:/@+\[\]-]*$/i.test(modelId)
    || modelId.includes('..') || modelId.includes('//')))
    || (reasoningEffort !== null && (!id(reasoningEffort) || reasoningEffort.length > limits.effort))
    || !choice(permissionMode, CHAT_PERMISSION_MODES) || !choice(interactionMode, CHAT_INTERACTION_MODES)
    || (fastMode !== null && typeof fastMode !== 'boolean') || !timestamp(updatedAt)) invalid()
}

function validateFailure(failure: unknown): void {
  if (!isRecord(failure)) invalid()
  // Check data descriptors before the classifier reads anything from a mutable draft.
  fields(failure, ['code', 'keyTail', 'reason'].filter(key => Object.hasOwn(failure, key)))
  if (!Object.values(failure).every(field => typeof field === 'string') || !restoreQuotaFailure(failure)) invalid()
}

function validateInheritedStops(stops: unknown, conversationId: string): void {
  array(stops, limits.inheritedStops)
  if (!stops.length) invalid()
  const turns = new Set<string>()
  for (const stop of stops) {
    const hasFailure = isRecord(stop) && Object.hasOwn(stop, 'failure')
    fields(stop, ['sourceId', 'turnId', 'nativeTurnDigest', 'hasProgress', 'requestSent', hasFailure ? 'failure' : 'reason'])
    const { sourceId, turnId, nativeTurnDigest, hasProgress, requestSent, reason } = stop
    if (!id(sourceId) || sourceId === conversationId || !id(turnId) || turns.has(turnId)
      || typeof nativeTurnDigest !== 'string' || !/^[0-9a-f]{64}$/.test(nativeTurnDigest)
      || typeof hasProgress !== 'boolean' || typeof requestSent !== 'boolean') invalid()
    turns.add(turnId)
    if (hasFailure) validateFailure(stop.failure)
    else if (!choice(reason, CHAT_TURN_STOP_REASONS) || reason === 'insufficient-balance' || (!reason && !requestSent)) invalid()
  }
}

function validateQuota(value: unknown, provider: ServiceProviderId): void {
  fields(value, ['failure', 'match', 'hasProgress', 'requestSent'])
  const { match, failure, hasProgress, requestSent } = value
  if (typeof hasProgress !== 'boolean' || typeof requestSent !== 'boolean') invalid()
  validateFailure(failure)
  fields(match, provider === 'codex' ? ['turn'] : ['question', 'startedAt', 'endedAt'])
  const digest = provider === 'codex' ? match.turn : match.question
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) invalid()
  if (provider !== 'codex' && (!timestamp(match.startedAt) || !timestamp(match.endedAt)
    || Date.parse(match.startedAt) > Date.parse(match.endedAt))) invalid()
}

function validateReceipts(receipts: unknown[], activeTurnId: string | null, provider: ServiceProviderId, versionFive: boolean): void {
  // All three identities are local to one conversation. The service can
  // reconcile a pending turn after a restart only if each lookup is unique.
  const requests = new Set<string>()
  const turns = new Set<string>()
  const userMessages = new Set<string>()
  for (const receipt of receipts) {
    const hasQuota = versionFive && isRecord(receipt) && Object.hasOwn(receipt, 'quota')
    const hasTurn = versionFive && provider === 'codex' && isRecord(receipt) && Object.hasOwn(receipt, 'nativeTurnDigest')
    fields(receipt, ['requestId', 'digest', 'turnId', 'userMessageId', 'status',
      ...(hasQuota ? ['quota'] : []), ...(hasTurn ? ['nativeTurnDigest'] : [])])
    const { requestId, digest, turnId, userMessageId, status } = receipt
    if (!text(requestId, limits.requestId) || !/^[A-Za-z0-9-]+$/.test(requestId) || requests.has(requestId)
      || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)
      || !id(turnId) || turns.has(turnId) || !id(userMessageId) || userMessages.has(userMessageId)
      || (status !== 'pending' && status !== 'accepted' && status !== 'interrupted')) invalid()
    requests.add(requestId)
    turns.add(turnId)
    userMessages.add(userMessageId)
    if (hasTurn && (status === 'pending' || hasQuota || typeof receipt.nativeTurnDigest !== 'string'
      || !/^[0-9a-f]{64}$/.test(receipt.nativeTurnDigest))) invalid()
    if (hasQuota) {
      if (status === 'pending' || turnId === activeTurnId) invalid()
      validateQuota(receipt.quota, provider)
    }
  }
  if (activeTurnId !== null && !turns.has(activeTurnId)) invalid()
}

function validateSkillTurns(turns: unknown): void {
  array(turns, limits.skillTurns)
  for (const turn of turns) {
    fields(turn, ['turnId', 'skillIds'])
    const { turnId, skillIds } = turn
    array(skillIds, maxSkillsPerMessage)
    if (!plainId(turnId) || !skillIds.length || !skillIds.every(isPlainSkillName) || new Set(skillIds).size !== skillIds.length) invalid()
  }
}

export function isFileChangeProof(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

export function validateFileChangeProofs(value: unknown, maximum: number): asserts value is string[] {
  array(value, maximum)
  if (!value.length || !value.every(isFileChangeProof) || new Set(value).size !== value.length) invalid()
}

function validateIndex(value: unknown, version = currentVersion): asserts value is NativeChatIndex {
  const versionFive = version >= 5
  fields(value, ['defaultProviderId', 'defaults', 'conversations'])
  if (value.defaultProviderId !== null && !isProvider(value.defaultProviderId)) invalid()
  fields(value.defaults)
  for (const entry of Object.values(value.defaults)) {
    fields(entry, preferenceKeys)
    preferences(entry)
  }

  const ids = new Set<string>()
  const sessions = new Set<string>()
  let available = limits.receipts
  let proofsLeft = limits.fileChangeProofs
  array(value.conversations, limits.conversations)
  for (const item of value.conversations) {
    const bound = versionFive && isRecord(item) && dataField(item, 'deepSeekGroupHash')
    const hasProofs = versionFive && isRecord(item) && Object.hasOwn(item, 'fileChangeProofs')
    const hasStops = version === currentVersion && isRecord(item) && Object.hasOwn(item, 'inheritedStops')
    fields(item, [...conversationKeys, ...(bound ? ['deepSeekGroupHash'] : []), ...(hasProofs ? ['fileChangeProofs'] : []),
      ...(hasStops ? ['inheritedStops'] : [])])
    if (hasProofs) {
      validateFileChangeProofs(item.fileChangeProofs, Math.min(proofsLeft, limits.fileChangeProofsPerConversation))
      proofsLeft -= item.fileChangeProofs.length
    }
    preferences(item)
    if (bound && (item.providerId !== 'dsh' || item.billingSourceKind !== 'xingmang-account' || item.modelId === null
      || typeof item.deepSeekGroupHash !== 'string' || !/^[0-9a-f]{64}$/.test(item.deepSeekGroupHash))) invalid()
    if (!id(item.conversationId) || ids.has(item.conversationId) || !isProvider(item.providerId)
      || (item.billingSourceKind !== 'xingmang-account' && item.billingSourceKind !== 'customer-own-credential')
      || !text(item.title, limits.title) || (item.projectLabel !== null && !label(item.projectLabel))
      || !projectPath(item.projectPath) || !timestamp(item.createdAt)
      || (item.activeTurnId !== null && !id(item.activeTurnId)) || !choice(item.lastStopReason, CHAT_TURN_STOP_REASONS)
      || typeof item.lastStopHasProgress !== 'boolean' || typeof item.lastStopRequestSent !== 'boolean'
      || typeof item.pinned !== 'boolean' || !['default', 'message', 'customer'].includes(String(item.titleSource))
      || (item.preview !== null && !text(item.preview, limits.preview))
      || (item.folderIdentity !== null && (typeof item.folderIdentity !== 'string' || !/^\d{1,40}:\d{1,40}$/.test(item.folderIdentity)))) invalid()
    ids.add(item.conversationId)
    if (hasStops) {
      if (item.providerId !== 'codex' || !item.nativeSessionId) invalid()
      validateInheritedStops(item.inheritedStops, item.conversationId)
    }
    if (item.nativeSessionId !== null) {
      if (!id(item.nativeSessionId) || windowsAlias(item.nativeSessionId)) invalid()
      const session = item.providerId + ':' + item.nativeSessionId
      if (sessions.has(session)) invalid()
      sessions.add(session)
    }
    fields(item.projectFolder, ['folderId', 'displayName', 'isDefaultWorkspace'])
    if (!id(item.projectFolder.folderId) || !label(item.projectFolder.displayName)
      || typeof item.projectFolder.isDefaultWorkspace !== 'boolean') invalid()

    // Losing a receipt to eviction could make an old request billable again.
    array(item.receipts, available)
    available -= item.receipts.length
    validateReceipts(item.receipts, item.activeTurnId, item.providerId, versionFive)
    if (typeof item.retiredRequests !== 'string' || !/^(?:[0-9a-f]{12})*$/.test(item.retiredRequests)) invalid()
    validateSkillTurns(item.skillTurns)
  }
}

// A checksum detects corruption and misplaced files. It is not proof of the
// local writer's identity and must not be used as an access-control decision.
function serialize(owner: Owner, index: unknown, version: number): string {
  const payload = { version, siteId: owner.siteId, userId: owner.userId, index }
  const checksum = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  return JSON.stringify({ ...payload, checksum }) + '\n'
}

function indexVersion(index: NativeChatIndex): number {
  // Older readers have a strict field list. Keep their exact format unless
  // a copy actually carries read-only history from another conversation.
  if (index.conversations.some(item => item.inheritedStops)) return currentVersion
  // Version four also loses confirmed stop reasons on read and cannot carry
  // the new receipts or the DeepSeek group, even if all file proofs have already been evicted.
  return index.conversations.some(item => item.fileChangeProofs || item.deepSeekGroupHash
    || item.lastStopReason === 'insufficient-balance' || item.lastStopReason === 'tool-exited'
    || item.receipts.some(receipt => receipt.quota || receipt.nativeTurnDigest)) ? 5 : 4
}

// Each proof is fixed-width ASCII. Count the comma with each removed entry,
// and the field name and brackets too when the last one goes. Do not touch
// receipts or repeatedly serialize the entire eight-megabyte index.
function withoutOldProofs(index: NativeChatIndex, excess: number): NativeChatIndex {
  const conversations = index.conversations.map(item => ({ ...item }))
  for (const item of [...conversations].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
    const proofs = item.fileChangeProofs
    if (!proofs) continue
    const drop = Math.ceil(excess / (JSON.stringify(proofs[0]).length + 1))
    if (drop < proofs.length) {
      item.fileChangeProofs = proofs.slice(drop)
      break
    }
    excess -= JSON.stringify({ fileChangeProofs: proofs }).length - 1
    delete item.fileChangeProofs
    if (excess <= 0) break
  }
  return { ...index, conversations }
}

export function encodeNativeChatIndex(owner: Owner, index: NativeChatIndex): string {
  validateIndex(index)
  const version = indexVersion(index)
  const content = serialize(owner, index, version)
  const excess = Buffer.byteLength(content) - limits.bytes
  if (excess <= 0) return content
  if (version === 4) throw new NativeChatIndexError('limit')
  const reduced = withoutOldProofs(index, excess)
  const next = serialize(owner, reduced, indexVersion(reduced))
  limit(Buffer.byteLength(next), limits.bytes)
  return next
}

// Checks nothing beyond what it needs: the result is validated like any other.
function upgrade(index: unknown, version: 1 | 2 | 3): unknown {
  if (!isRecord(index) || !Array.isArray(index.conversations)) invalid()
  return {
    ...index, conversations: index.conversations.map(item => {
      fields(item, version === 1 ? firstVersionKeys : version === 2 ? secondVersionKeys : thirdVersionKeys)
      if (version === 3) return { ...item, skillTurns: [] }
      if (version === 2) return { ...item, retiredRequests: '', skillTurns: [] }
      return {
        ...item, retiredRequests: '', skillTurns: [], titleSource: item.title === '新对话' ? 'default' : 'customer', pinned: false, preview: null, folderIdentity: null,
        // It was not recorded then. Rather warn once too often about a charge.
        lastStopRequestSent: item.lastStopReason !== null,
      }
    }),
  }
}

function parseIndex(content: string): unknown {
  limit(Buffer.byteLength(content), limits.bytes)
  try {
    return JSON.parse(content)
  } catch {
    return null
  }
}

export function decodeNativeChatIndex(owner: Owner, content: string): NativeChatIndex {
  return decodeIndex(owner, content, parseIndex(content))
}

export function isDamagedNativeChatBackup(owner: Owner, content: string): boolean {
  const value = parseIndex(content)
  // Failing the current decoder alone is not proof of damage. Do not move
  // another account's backup or one written using a format we don't know yet.
  if (isRecord(value)) {
    if (typeof value.version === 'number' && value.version > currentVersion) throw new NativeChatIndexError('newerBackup')
    if ((value.siteId !== undefined && value.siteId !== owner.siteId)
      || (value.userId !== undefined && value.userId !== owner.userId)) invalid()
  }
  try {
    decodeIndex(owner, content, value)
    return false
  } catch (error) {
    if (error instanceof NativeChatIndexError && error.code === 'invalid') return true
    throw error
  }
}

function decodeIndex(owner: Owner, content: string, value: unknown): NativeChatIndex {
  if (!isRecord(value)) invalid()
  const version = value.version
  if (version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5 && version !== currentVersion) invalid()
  // Round-trip the complete private format, including the expected owner,
  // to reject duplicate keys, unexpected fields and future schema versions.
  if (!isRecord(value.index) || serialize(owner, value.index, version) !== content) invalid()
  const index = version === 1 || version === 2 || version === 3 ? upgrade(value.index, version) : value.index
  validateIndex(index, version)
  if (version === currentVersion && !index.conversations.some(item => item.inheritedStops)) invalid()
  if (version < 5) {
    // Older versions guessed these from ambiguous errors. Keep the billing and progress flags.
    for (const item of index.conversations) {
      if (item.lastStopReason === 'insufficient-balance' || item.lastStopReason === 'tool-exited') item.lastStopReason = null
    }
  }
  return index
}
