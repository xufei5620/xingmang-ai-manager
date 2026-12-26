import { requireEvidence } from './recovery-account'
import { isRealmRecord } from './realm-account'
import { isRecoveryUuid, parseStrictJson, type RecoveryOwner } from './recovery-inbox-v1'

export const generationRecordLimit = 64 * 1024

/** Decided by the main-process entry point, never taken from a page or a tool argument. */
export const generationTriggers = ['manual', 'automation', 'bot', 'mcp', 'remote'] as const
export type GenerationTrigger = typeof generationTriggers[number]

export const generationPhases = [
  'not_submitted', 'unconfirmed', 'pending_reconcile', 'failed_unverified', 'failed_confirmed_zero',
  'failed_refunded_zero', 'save_failed_after_charge', 'saved',
] as const
export type GenerationPhase = typeof generationPhases[number]

export type GenerationRecoveryPath = 'disk' | 'task' | 'memory' | 'temp-url'

export interface GenerationAsset {
  objectId: string
  rootId: string
  relativePath: string
  bytes: number
  sha256: string
}

export interface GenerationSettlement {
  debitQuota: number
  refundQuota: number
  checkedAt: string
}

export interface GenerationKey {
  projectId: string
  requestId: string
}

interface Envelope extends GenerationKey, RecoveryOwner {
  version: 1
  revision: number
  updatedAt: string
}

/** One paid request, kept with the works in the media folder. Holds no prompt, key, address or absolute path. */
export interface GenerationRequest extends Envelope {
  operationId: string
  createdAt: string
  phase: GenerationPhase
  gatewayRequestId: string | null
  taskId: string | null
  settlement: GenerationSettlement | null
  chargeSource: string | null
  recheckCount: number
  nextCheckAt: string | null
  recovery: GenerationRecoveryPath | null
  assets: GenerationAsset[]
}

/** The same request in the account's own ledger, which never moves with the media folder. */
export interface GenerationLedgerEntry extends Envelope {
  trigger: GenerationTrigger
  taskGroupId: string | null
  runId: string | null
  unitCount: number
  settledMicros: number | null
  billingSource: string | null
  phase: 'registered' | 'armed' | 'settled' | 'released'
  registeredAt: string
  armedAt: string | null
}

export type GenerationPause = 'failures' | 'duration' | 'stopped'

export interface GenerationRun extends RecoveryOwner {
  version: 1
  revision: number
  updatedAt: string
  runId: string
  startedAt: string
  consecutiveFailures: number
  paused: GenerationPause | null
  reason: string | null
}

const envelopeKeys = ['version', 'siteId', 'userId', 'revision', 'updatedAt']
const requestKeys = [...envelopeKeys, 'projectId', 'requestId', 'operationId', 'createdAt', 'phase', 'gatewayRequestId',
  'taskId', 'settlement', 'chargeSource', 'recheckCount', 'nextCheckAt', 'recovery', 'assets']
const ledgerKeys = [...envelopeKeys, 'projectId', 'requestId', 'trigger', 'taskGroupId', 'runId', 'unitCount',
  'settledMicros', 'billingSource', 'phase', 'registeredAt', 'armedAt']
const runKeys = [...envelopeKeys, 'runId', 'startedAt', 'consecutiveFailures', 'paused', 'reason']

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRealmRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function count(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

function time(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function optional(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === null || check(value)
}

/** Ids handed out by a server. Restricting them keeps addresses and free text out of the record. */
export function isServerId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value)
}

function source(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(value)
}

function envelope(value: Record<string, unknown>, owner: RecoveryOwner): boolean {
  return value.version === 1 && value.siteId === owner.siteId && value.userId === owner.userId
    && count(value.revision, 1) && time(value.updatedAt)
}

function identity(value: Record<string, unknown>, key: GenerationKey): boolean {
  return isRecoveryUuid(value.projectId) && isRecoveryUuid(value.requestId)
    && value.projectId === key.projectId && value.requestId === key.requestId
}

function settlement(value: unknown): boolean {
  return exact(value, ['debitQuota', 'refundQuota', 'checkedAt']) && count(value.debitQuota) && count(value.refundQuota)
    && value.refundQuota <= value.debitQuota && time(value.checkedAt)
}

function asset(value: unknown, key: GenerationKey): boolean {
  if (!exact(value, ['objectId', 'rootId', 'relativePath', 'bytes', 'sha256']) || !isRecoveryUuid(value.objectId)
    || !isRecoveryUuid(value.rootId) || !count(value.bytes, 1) || typeof value.sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(value.sha256) || typeof value.relativePath !== 'string') return false
  return ['png', 'jpg', 'webp', 'mp4'].some((extension) => [
    stashRelativePath(key, value.objectId as string, extension), assetRelativePath(key.projectId, value.objectId as string, extension),
  ].includes(value.relativePath as string))
}

export function stashRelativePath(key: GenerationKey, objectId: string, extension: string): string {
  return ['stash', 'v1', key.projectId, key.requestId, objectId + '.' + extension].join('/')
}

export function assetRelativePath(projectId: string, objectId: string, extension: string): string {
  return ['assets', 'v1', projectId, objectId + '.' + extension].join('/')
}

function sound(value: Record<string, unknown>): boolean {
  const { phase, settlement: settled, recovery, assets } = value
  const net = settled as GenerationSettlement | null
  // "Not charged" and "refunded" are different facts and both need the full proof.
  if (phase === 'failed_confirmed_zero' && (!net || net.debitQuota !== 0)) return false
  if (phase === 'failed_refunded_zero' && (!net || !net.debitQuota || net.debitQuota !== net.refundQuota)) return false
  if (phase === 'not_submitted' && (value.gatewayRequestId !== null || value.taskId !== null || net)) return false
  if (recovery === 'disk' && !(assets as unknown[]).length) return false
  return recovery !== 'task' || value.taskId !== null
}

export function parseGenerationRequest(raw: Buffer, owner: RecoveryOwner, key: GenerationKey): GenerationRequest {
  const value = parseStrictJson(raw, generationRecordLimit)
  requireEvidence(exact(value, requestKeys) && envelope(value, owner) && identity(value, key)
    && isRecoveryUuid(value.operationId) && time(value.createdAt)
    && (generationPhases as readonly unknown[]).includes(value.phase) && optional(value.gatewayRequestId, isServerId)
    && optional(value.taskId, isServerId) && optional(value.settlement, settlement) && optional(value.chargeSource, source)
    && count(value.recheckCount) && optional(value.nextCheckAt, time)
    && optional(value.recovery, (entry) => ['disk', 'task', 'memory', 'temp-url'].includes(String(entry)))
    && Array.isArray(value.assets) && value.assets.length <= 64 && value.assets.every((entry) => asset(entry, key))
    && new Set(value.assets.map((entry: GenerationAsset) => entry.objectId)).size === value.assets.length
    && sound(value))
  return value as unknown as GenerationRequest
}

export function parseGenerationLedgerEntry(raw: Buffer, owner: RecoveryOwner, key: GenerationKey): GenerationLedgerEntry {
  const value = parseStrictJson(raw, generationRecordLimit)
  requireEvidence(exact(value, ledgerKeys) && envelope(value, owner) && identity(value, key)
    && (generationTriggers as readonly unknown[]).includes(value.trigger) && optional(value.taskGroupId, isRecoveryUuid)
    && optional(value.runId, isRecoveryUuid) && (value.trigger === 'manual') === (value.runId === null)
    && count(value.unitCount, 1) && optional(value.settledMicros, count) && optional(value.billingSource, source)
    && ['registered', 'armed', 'settled', 'released'].includes(String(value.phase)) && time(value.registeredAt)
    && optional(value.armedAt, time) && (value.phase !== 'registered' || value.armedAt === null)
    && ((value.phase !== 'armed' && value.phase !== 'settled') || value.armedAt !== null)
    && (value.phase === 'settled') === (value.settledMicros !== null))
  return value as unknown as GenerationLedgerEntry
}

export function parseGenerationRun(raw: Buffer, owner: RecoveryOwner, runId: string): GenerationRun {
  const value = parseStrictJson(raw, generationRecordLimit)
  requireEvidence(exact(value, runKeys) && envelope(value, owner) && isRecoveryUuid(value.runId) && value.runId === runId
    && time(value.startedAt) && count(value.consecutiveFailures)
    && optional(value.paused, (entry) => ['failures', 'duration', 'stopped'].includes(String(entry)))
    && optional(value.reason, (entry) => typeof entry === 'string' && entry.length <= 200))
  return value as unknown as GenerationRun
}
