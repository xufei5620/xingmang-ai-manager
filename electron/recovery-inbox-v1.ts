import { isUtf8 } from 'node:buffer'
import { parseTree, type Node, type ParseError } from 'jsonc-parser'

// Shared on disk by the takeover and rollback versions. Keep the limits and
// identifiers pinned to v1 even if the live generation services change.
const MAX_FILE_BYTES = 64 * 1024
const MAX_IMAGE_BYTES = 64 * 1024 * 1024
const MAX_VIDEO_BYTES = 512 * 1024 * 1024
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const envelopeFields = ['version', 'siteId', 'userId', 'revision', 'updatedAt', 'phase']
const recordFields = [...envelopeFields, 'deliveryId', 'source', 'taskId', 'requestId', 'projectId', 'imageSha256', 'reason', 'attempt', 'asset']

export interface RecoveryOwner {
  siteId: 'solov' | 'solov-api'
  userId: string
}

interface RecoveryEnvelope extends RecoveryOwner {
  version: 1
  revision: number
  updatedAt: string
}

export interface RecoveryState extends RecoveryEnvelope {
  phase: 'scanning' | 'active'
}

export type RecoverySource = 'stashed-image' | 'canvas-video' | 'chat-video'
export type RecoveryReason = 'unconfirmed' | 'conflict' | 'unavailable' | 'invalid' | null

export interface RecoveryAttempt {
  attemptId: string
  rootId: string
  generation: number
}

export interface RecoveryMediaAsset {
  origin: 'media'
  rootId: string
  relativePath: string
  bytes: number
  sha256: string
}

export interface RecoveryLegacyAsset {
  origin: 'legacy'
  assetId: string
  bytes: number
  sha256: string
}

export type RecoveryAsset = RecoveryMediaAsset | RecoveryLegacyAsset

interface RecoveryRecordFields extends RecoveryEnvelope {
  deliveryId: string
  source: RecoverySource
  taskId: string | null
  requestId: string | null
  projectId: string | null
  imageSha256: string | null
  reason: RecoveryReason
}

export type RecoveryRecord = RecoveryRecordFields & (
  | { phase: 'pending', attempt: RecoveryAttempt | null, asset: null }
  | { phase: 'prepared', attempt: RecoveryAttempt, asset: RecoveryMediaAsset }
  | { phase: 'delivered', attempt: null, asset: RecoveryAsset }
)

function invalid(): never {
  throw new Error('找回记录格式无效，请核对。')
}

// JSON.parse can round a fraction into a valid revision, generation or byte
// count. Check the decimal digits that remain right of the decimal point
// after the exponent is applied, without expanding a potentially huge power.
function hasFraction(literal: string): boolean {
  const [mantissa, exponent = '0'] = literal.split(/[eE]/)
  const [whole, fraction = ''] = mantissa.split('.')
  const places = fraction.length - Number(exponent)
  return places > 0 && /[1-9]/.test((whole + fraction).slice(-places))
}

function checkJsonNode(node: Node, text: string): void {
  if (node.type === 'number') {
    if (!Number.isFinite(node.value)) invalid()
    if (Number.isInteger(node.value) && (!Number.isSafeInteger(node.value)
      || hasFraction(text.slice(node.offset, node.offset + node.length)))) invalid()
  }
  if (node.type === 'object') {
    const seen = new Set<string>()
    for (const property of node.children ?? []) {
      const name: unknown = property.children?.[0]?.value
      if (typeof name !== 'string' || seen.has(name)) invalid()
      seen.add(name)
    }
  }
  for (const child of node.children ?? []) checkJsonNode(child, text)
}

export function parseStrictJson(raw: Buffer, maxBytes: number): unknown {
  if (!Buffer.isBuffer(raw) || !Number.isSafeInteger(maxBytes) || raw.length > maxBytes || !isUtf8(raw)) invalid()
  const text = raw.toString('utf8')
  try {
    // JSON.parse enforces the JSON grammar, but silently keeps the last of
    // duplicate keys. Inspect decoded property names before trusting its result.
    const value: unknown = JSON.parse(text)
    const errors: ParseError[] = []
    const tree = parseTree(text, errors, { allowTrailingComma: false, disallowComments: true })
    if (!tree || errors.length) invalid()
    checkJsonNode(tree, text)
    return value
  } catch {
    // A native syntax error can quote fragments from a private record.
    invalid()
  }
}

export function isRecoveryUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
}

export function isRecoveryOwner(owner: RecoveryOwner): boolean {
  return (owner?.siteId === 'solov' || owner?.siteId === 'solov-api')
    && typeof owner.userId === 'string' && /^[1-9]\d*$/.test(owner.userId) && Number.isSafeInteger(Number(owner.userId))
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && value > 0 && Number.isSafeInteger(value)
}

function digest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function exactFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key))
}

function validEnvelope(value: Record<string, unknown>, owner: RecoveryOwner): boolean {
  const { updatedAt } = value
  return isRecoveryOwner(owner) && value.siteId === owner.siteId && value.userId === owner.userId
    && value.version === 1 && positiveInteger(value.revision)
    && typeof updatedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(updatedAt)
    && Number.isFinite(Date.parse(updatedAt)) && new Date(updatedAt).toISOString() === updatedAt
}

function validState(value: unknown, owner: RecoveryOwner): value is RecoveryState {
  return exactFields(value, envelopeFields) && validEnvelope(value, owner)
    && (value.phase === 'scanning' || value.phase === 'active')
}

export function parseRecoveryState(raw: Buffer, owner: RecoveryOwner): RecoveryState {
  const value = parseStrictJson(raw, MAX_FILE_BYTES)
  if (!validState(value, owner)) invalid()
  return value
}

export function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160
    && !/[\x00-\x1f\x7f-\x9f]/.test(value)
    && !/\b(?:apiKey|accessToken|refreshToken)\b|:\/\/|^\s*(?:[a-z]:)?[\\/]/i.test(value)
}

export function isRecoveryTaskId(value: unknown): value is string {
  return typeof value === 'string' && TASK_ID_PATTERN.test(value)
}

function validSource(value: Record<string, unknown>): boolean {
  const { source, taskId, requestId, projectId, imageSha256 } = value
  if (source === 'stashed-image') {
    return digest(imageSha256) && taskId === null && requestId === null && projectId === null
  }
  if ((source !== 'canvas-video' && source !== 'chat-video') || imageSha256 !== null) return false
  if (projectId !== null && (typeof projectId !== 'string' || !/^[a-f0-9-]{36}$/.test(projectId))) return false
  if (requestId !== null && !validRequestId(requestId)) return false
  if (taskId === null) {
    // No remote task to poll. Keep the request as evidence only.
    return requestId !== null && value.phase === 'pending' && value.reason !== null && value.attempt === null
  }
  return isRecoveryTaskId(taskId)
}

function validAttempt(value: unknown): value is RecoveryAttempt {
  return exactFields(value, ['attemptId', 'rootId', 'generation'])
    && isRecoveryUuid(value.attemptId) && isRecoveryUuid(value.rootId) && positiveInteger(value.generation)
}

function validAsset(value: unknown, deliveryId: string, imageSha256: unknown): value is RecoveryAsset {
  const image = imageSha256 !== null
  if (exactFields(value, ['origin', 'assetId', 'bytes', 'sha256'])) {
    return !image && value.origin === 'legacy' && typeof value.assetId === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.assetId)
      && positiveInteger(value.bytes) && value.bytes <= MAX_VIDEO_BYTES && digest(value.sha256)
  }
  if (!exactFields(value, ['origin', 'rootId', 'relativePath', 'bytes', 'sha256'])
    || value.origin !== 'media' || !isRecoveryUuid(value.rootId) || !positiveInteger(value.bytes) || !digest(value.sha256)) return false
  if (value.bytes > (image ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES) || (image && value.sha256 !== imageSha256)) return false
  const extensions = image ? ['png', 'jpg', 'webp'] : ['mp4']
  return extensions.some((ext) => value.relativePath === `recovered/v1/${deliveryId}/asset.${ext}`)
}

function validRecord(value: unknown, owner: RecoveryOwner, deliveryId: string): value is RecoveryRecord {
  if (!exactFields(value, recordFields) || !validEnvelope(value, owner)
    || !isRecoveryUuid(deliveryId) || value.deliveryId !== deliveryId || !validSource(value)) return false
  const { phase, reason, attempt, asset } = value
  if (reason !== null && reason !== 'unconfirmed' && reason !== 'conflict' && reason !== 'unavailable' && reason !== 'invalid') return false
  if (attempt !== null && !validAttempt(attempt)) return false
  if (phase === 'pending') return asset === null
  if (!validAsset(asset, deliveryId, value.imageSha256)) return false
  if (phase === 'prepared') return attempt !== null && asset.origin === 'media' && asset.rootId === attempt.rootId
  return phase === 'delivered' && attempt === null
}

export function parseRecoveryRecord(raw: Buffer, owner: RecoveryOwner, deliveryId: string): RecoveryRecord {
  const value = parseStrictJson(raw, MAX_FILE_BYTES)
  if (!validRecord(value, owner, deliveryId)) invalid()
  return value
}
