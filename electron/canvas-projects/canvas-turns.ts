import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { hasExactKeys, isArrayOf, isBoundedText, isIntegerBetween, isOneOf, isUnique } from '../cloud-config/shape'
import type { GenerationRequest } from '../generation-records'
import { networkAuthenticationMessage } from '../network-failure'
import { isRecoveryUuid } from '../recovery-inbox-v1'
import type { CanvasKitItemId, CanvasOutput, CanvasTurn, CanvasTurnPlace, CanvasTurnVideo } from '../ui-bridge/core/canvas-contract'
import { isCanvasTimestamp } from './canvas-document'
import type { KeptJsonFormat, KeptReading } from './kept-json-file'

export const maximumPromptLength = 8_000
export const canvasPlaces = ['image', 'edit', 'kit', 'video', 'board'] as const
export const canvasKitItems = ['main', 'poster', 'banner', 'detail'] as const
const endings = ['stopped', 'not-sent', 'rejected', 'insufficient-balance', 'failed'] as const
/** 一页留最近这么多轮。没查清的不会被挤掉。 */
export const keptTurns = 100
export const maximumTurns = 400

export type OutputEnding = typeof endings[number]

export interface StoredOutput {
  readonly outputId: string
  /** 同一格重做几次都是同一个，主进程据此认出「上一次还没查清」。 */
  readonly operationId: string
  readonly kitItem: CanvasKitItemId | null
  /** 已经有了结果，不用再去核对。 */
  readonly settled: boolean
  readonly ending: OutputEnding | null
  readonly message: string | null
}

/** 点下去的那一刻先存这一条，再发请求。扣费的事实以 generation-desk 的记录为准，这里只补「当时写了什么、为什么没成」。 */
export interface StoredTurn {
  readonly turnId: string
  readonly place: CanvasTurnPlace
  /** generation-desk 里记在哪个工程下面。 */
  readonly deskProjectId: string
  readonly projectId: string | null
  readonly createdAt: string
  readonly prompt: string
  readonly modelId: string
  readonly modelName: string
  readonly ratio: string | null
  readonly resolution: string | null
  readonly referenceAssetIds: readonly string[]
  /** 只有视频写。重开以后查进度、取回来要用这个分组的密钥。 */
  readonly video?: CanvasTurnVideo & { readonly group: string }
  readonly outputs: readonly StoredOutput[]
}

export interface StoredTurns {
  readonly version: 1
  /** 旧的在前面，跟界面从上往下的顺序一样。 */
  readonly turns: readonly StoredTurn[]
}

function isOutput(value: unknown): value is StoredOutput {
  return hasExactKeys(value, ['outputId', 'operationId', 'kitItem', 'settled', 'ending', 'message'])
    && isRecoveryUuid(value.outputId) && isRecoveryUuid(value.operationId)
    && (value.kitItem === null || isOneOf(value.kitItem, canvasKitItems))
    && typeof value.settled === 'boolean'
    && (value.ending === null || isOneOf(value.ending, endings))
    && (value.message === null || isBoundedText(value.message, 1, 300))
}

function isVideo(value: unknown): value is StoredTurn['video'] {
  return hasExactKeys(value, ['seconds', 'group'], ['firstFrameAssetId', 'lastFrameAssetId'])
    && isIntegerBetween(value.seconds, 1, 60) && isBoundedText(value.group, 1, 256)
    && (value.firstFrameAssetId === undefined || isRecoveryUuid(value.firstFrameAssetId))
    && (value.lastFrameAssetId === undefined || isRecoveryUuid(value.lastFrameAssetId))
}

export function isTurn(value: unknown): value is StoredTurn {
  return hasExactKeys(value, [
    'turnId', 'place', 'deskProjectId', 'projectId', 'createdAt', 'prompt', 'modelId', 'modelName', 'ratio', 'resolution',
    'referenceAssetIds', 'outputs',
  ], ['video'])
    && (value.place === 'video') === (value.video !== undefined) && (value.video === undefined || isVideo(value.video))
    && isRecoveryUuid(value.turnId) && isOneOf(value.place, canvasPlaces) && isRecoveryUuid(value.deskProjectId)
    && (value.projectId === null || isRecoveryUuid(value.projectId))
    && isCanvasTimestamp(value.createdAt) && isBoundedText(value.prompt, 0, maximumPromptLength)
    && isBoundedText(value.modelId, 1, 256) && isBoundedText(value.modelName, 1, 256)
    && (value.ratio === null || isBoundedText(value.ratio, 1, 16)) && (value.resolution === null || isBoundedText(value.resolution, 1, 16))
    && isArrayOf(value.referenceAssetIds, 0, 8, isRecoveryUuid)
    && isArrayOf(value.outputs, 1, 8, isOutput) && isUnique(value.outputs.map(({ outputId }) => outputId))
}

/** 重做可以共用操作编号，但同一张图只属于一次点击。账本没有点击编号，不能猜哪份是对的。 */
export function conflictingClicks(current: StoredTurns, previous: StoredTurns): boolean {
  const clicks = new Map<string, string>()
  for (const { turnId, outputs } of [...previous.turns, ...current.turns]) {
    for (const { outputId } of outputs) {
      const known = clicks.get(outputId)
      if (known && known !== turnId) return true
      clicks.set(outputId, turnId)
    }
  }
  return false
}

/** 只供核账。新版备份中仍能逐项识别的轮次，也要核清请求以后才能用。 */
export function inspectBackupTurns(text: string): StoredTurns | null {
  let value: unknown
  try { value = JSON.parse(text) } catch { return null }
  if (!hasExactKeys(value, ['version'], ['turns']) || !isIntegerBetween(value.version, 2, Number.MAX_SAFE_INTEGER)) return null
  const turns = value.turns === undefined ? [] : value.turns
  if (!isArrayOf(turns, 0, maximumTurns, isTurn) || !isUnique(turns.map(({ turnId }) => turnId))) return null
  return { version: 1, turns }
}

/** 三字节汉字的首字节丢了最高位，会多出一个英文字母和两个替代字符。只修满长描述里的这一处。 */
export function recoverPromptOverflow(bytes: Buffer): KeptReading<StoredTurns> {
  const damaged = { state: 'damaged' } as const
  for (let i = 0; i + 2 < bytes.length; i++) {
    if ((bytes[i] & 0xf0) !== 0x60 || (bytes[i + 1] & 0xc0) !== 0x80 || (bytes[i + 2] & 0xc0) !== 0x80) continue
    const copy = Buffer.from(bytes)
    copy[i] |= 0x80
    if (!isUtf8(copy)) return damaged
    // 不猜客户写了哪个字。只有这一处改动，且确实落在超长的 prompt 里，其他字段仍按原来的规则逐项验。
    copy.write('\ufffd', i)
    const recovered = turnsFormat.read(copy.toString('utf8'))
    if (recovered.state !== 'ready') return damaged
    let original: unknown
    try { original = JSON.parse(bytes.toString('utf8')) } catch { return damaged }
    if (!hasExactKeys(original, ['version', 'turns']) || !Array.isArray(original.turns)) return damaged
    const turns = original.turns
    return recovered.value.turns.some(({ prompt }, index) => {
      const before: unknown = turns[index]
      return typeof before === 'object' && before !== null && 'prompt' in before && typeof before.prompt === 'string'
        && before.prompt !== prompt && !isBoundedText(before.prompt, 0, maximumPromptLength)
    }) ? recovered : damaged
  }
  return damaged
}

export const turnsFormat: KeptJsonFormat<StoredTurns> = {
  label: '生成记录',
  maximumBytes: 16 * 1024 * 1024,
  read(text) {
    let value: unknown
    try { value = JSON.parse(text) } catch { return { state: 'damaged' } }
    if (typeof value === 'object' && value !== null && 'version' in value && isIntegerBetween(value.version, 2, Number.MAX_SAFE_INTEGER)) {
      return { state: 'newer-version' }
    }
    return hasExactKeys(value, ['version', 'turns']) && value.version === 1 && isArrayOf(value.turns, 0, maximumTurns, isTurn)
      && isUnique(value.turns.map(({ turnId }) => turnId))
      ? { state: 'ready', value: { version: 1, turns: value.turns } } : { state: 'damaged' }
  },
}

/**
 * 套图没有「重做哪一格」可以带：同一张商品图的同一种图，操作编号每次都算得一样。
 * 隔多久、重开过几次、同一张图又选了一遍都认得出，上一次没查清时才能先问。
 */
export function buildKitOperationId(deskProjectId: string, productSha256: string, kitItem: CanvasKitItemId): string {
  const digest = createHash('sha256').update(`canvas-kit/${deskProjectId}/${productSha256}/${kitItem}`).digest('hex')
  // 扣费记录只收随机编号那一种写法，第 13、17 位是固定的。
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

export function appendTurn(turns: readonly StoredTurn[], turn: StoredTurn): readonly StoredTurn[] | null {
  const next = [...turns, turn]
  let excess = next.length - keptTurns
  const kept = next.filter(({ outputs }) => {
    if (excess <= 0 || !outputs.every(({ settled }) => settled)) return true
    excess -= 1
    return false
  })
  return kept.length <= maximumTurns ? kept : null
}

export function updateOutput(
  turns: readonly StoredTurn[], turnId: string, outputId: string, change: (current: StoredOutput) => Partial<StoredOutput> | undefined,
): readonly StoredTurn[] {
  const target = turns.find((turn) => turn.turnId === turnId)
  const current = target?.outputs.find((output) => output.outputId === outputId)
  if (!target || !current) return turns
  const patch = change(current)
  if (!patch) return turns
  return turns.map((turn) => turn !== target ? turn : {
    ...turn, outputs: turn.outputs.map((output) => output === current ? { ...output, ...patch } : output),
  })
}

/** 只说为什么；扣没扣费写在 `charge` 里，界面接在后面显示，这里不重复说。 */
export const outputMessages = {
  stopped: '已停止。',
  neverSent: '这次没有发出去。',
  unconfirmed: '发出去了，但没有拿到结果，可能已扣费。请先核对，不要急着重做。',
  pictureLost: '图片已无法找回，扣费还没确认。请到用量明细核对。',
  unsaved: '图片没有存下来。已经生成并扣费，重新保存不会再扣。',
  unsavedYet: '图片已经生成并扣费，还没有存进素材文件夹。能存了会自动存好，先别退出星芒。',
  unsavedVideo: '视频已经做好，还没有存进素材文件夹。请点「重新保存」，不会再扣费。',
  unconfirmedVideo: '发出去了，但还没有拿到视频，可能已扣费。请先点「查询结果」，不要急着重做。',
  failed: '没有做出来，请稍后再试。',
  videoNotReady: '还没有取到视频，服务端可能还在做。请稍后再点「查询结果」，不要重做。',
  nothingFound: '还没有查到结果，请到用量明细里看这一次有没有扣费。',
  recordMissing: '这一次的记录没有读出来。',
} as const

export type LiveState = { readonly status: 'queued'; readonly ahead: number } | { readonly status: 'running' }

/** 没发出去，或者账单上查实是零。 */
function isProvenFree({ phase }: GenerationRequest): boolean {
  return phase === 'not_submitted' || phase === 'failed_confirmed_zero' || phase === 'failed_refunded_zero'
}

/** 一格只下一单，但服务端可能多给几张。暂存件还不能从素材库读取。 */
export function publishedPictureIds(request: GenerationRequest | undefined): string[] {
  return request?.assets.filter(({ relativePath }) => relativePath.startsWith('assets/')).map(({ objectId }) => objectId) ?? []
}

/** 图或下载地址只在内存里：canvas-generation.ts 会替客户存回去，关掉星芒就没了。 */
function isInHand({ recovery }: GenerationRequest): boolean {
  return recovery === 'memory' || recovery === 'temp-url'
}

/** 一张图现在什么样：先看手上正在做的，再看 generation-desk 记的，最后才是自己记的那句话。 */
export function describeOutput(
  stored: StoredOutput, live: LiveState | undefined, request: GenerationRequest | undefined, uncertain: boolean, place: CanvasTurnPlace,
): CanvasOutput {
  const video = place === 'video'
  const base = { outputId: stored.outputId, ...(stored.kitItem ? { kitItem: stored.kitItem } : {}) }
  if (live) return { ...base, ...live }
  const intercepted = stored.message === networkAuthenticationMessage
  const warning = video ? outputMessages.unconfirmedVideo : outputMessages.unconfirmed
  // 画布只在明确标为扣费未知时显示具体原因；查到账单后仍以核实的金额为准。
  const unconfirmed: CanvasOutput = intercepted
    ? { ...base, status: 'unconfirmed', charge: 'unknown', customerMessage: networkAuthenticationMessage + warning }
    : { ...base, status: 'unconfirmed', customerMessage: warning }
  // 旧副本补回的是轮次，不是扣费结论。失败原因、已经处理完，甚至账本没报损坏，都不能证明这张图没有发出。
  if (place === 'board' && !request && stored.ending !== 'stopped' && stored.ending !== 'not-sent') {
    return { ...base, status: 'unconfirmed', customerMessage: outputMessages.recordMissing }
  }
  if (stored.ending === 'insufficient-balance') return { ...base, status: 'insufficient-balance', charge: request && isProvenFree(request) ? 'not-charged' : 'unknown' }
  if (!request) {
    // 服务端明确拒绝过，不能因为账单没读到就改口说「没有发出去」。
    if (stored.ending === 'rejected' || stored.ending === 'failed') {
      return { ...base, status: stored.ending, charge: 'unknown', customerMessage: stored.message ?? outputMessages.recordMissing }
    }
    // 记录里本来该有、却没读出来：不敢说没扣费。
    if ((uncertain || (intercepted && !stored.ending)) && !stored.settled) return unconfirmed
    // 早就有过结果、现在记录不见了（文件夹被清过）：同样不敢说没扣费。
    if (stored.settled && !stored.ending) return { ...base, status: 'failed', charge: 'unknown', customerMessage: outputMessages.recordMissing }
    return {
      ...base, status: 'failed', charge: 'not-charged',
      ...(stored.ending === 'stopped' ? { cancelled: true } : {}),
      customerMessage: stored.message ?? (stored.ending === 'stopped' ? outputMessages.stopped : outputMessages.neverSent),
    }
  }
  // Only a lost synchronous picture checked by its gateway id gets these
  // messages. An explicit refusal keeps its original reason and retry policy.
  if (!video && request.siteId === 'solov' && request.gatewayRequestId && request.settlement
    && (!stored.message || intercepted) && !request.taskId && !request.recovery && !request.assets.length) {
    if (isProvenFree(request)) {
      const charge = request.phase === 'failed_refunded_zero' ? 'refunded' : 'not-charged'
      return { ...base, status: 'failed', charge, chargeChecked: true, customerMessage: '没找到图。' }
    }
    if (request.settlement.debitQuota > request.settlement.refundQuota) {
      return { ...base, status: 'failed', charge: 'charged', chargeChecked: true, customerMessage: '图找不回来，请联系客服。' }
    }
  }
  if (!video && (request.phase === 'save_failed_after_charge' || request.phase === 'pending_reconcile')) {
    const saved = publishedPictureIds(request)
    if (saved.length) {
      const message = `已保存 ${saved.length} 张图片，可在「我的素材」查看。`
      return request.recovery
        ? { ...base, status: 'unsaved', assetId: saved[0], customerMessage: message + (isInHand(request) ? '其余图片会自动再取，不会再扣费，先别退出星芒。' : '请先别退出，点「重新保存」取回其余图片，不会再扣费。') }
        : { ...base, status: 'unconfirmed', assetId: saved[0], customerMessage: message + '其余图片暂时无法取回，请先核对用量明细，不要急着重做。' }
    }
    // 临时链接过期或退出后，原来的保存失败记录还在，但既没有图可存，也不能凭它判定已经扣费。
    if (request.phase === 'save_failed_after_charge' && !request.recovery && !request.taskId && !request.assets.length) {
      return { ...base, status: 'unconfirmed', charge: 'unknown', customerMessage: outputMessages.pictureLost }
    }
  }
  switch (request.phase) {
    case 'saved': return { ...base, status: 'done', assetId: request.assets[0]?.objectId }
    case 'not_submitted':
      return { ...base, status: 'failed', charge: 'not-charged', customerMessage: stored.message ?? outputMessages.neverSent }
    case 'save_failed_after_charge': return { ...base, status: 'unsaved', customerMessage: video ? outputMessages.unsavedVideo : isInHand(request) ? outputMessages.unsavedYet : outputMessages.unsaved }
    case 'unconfirmed':
    case 'pending_reconcile': return unconfirmed
    case 'failed_unverified':
    case 'failed_confirmed_zero':
    case 'failed_refunded_zero': {
      // 收下以后没做成的视频，标题写着「生成失败」，后面接扣费那一句就够了。
      const message = stored.message ?? (video && request.taskId ? null : outputMessages.failed)
      return {
        ...base, status: stored.ending === 'rejected' ? 'rejected' : 'failed',
        charge: isProvenFree(request) ? 'not-charged' : 'unknown', ...(message ? { customerMessage: message } : {}),
      }
    }
  }
}

export function isOpenStatus({ status }: CanvasOutput): boolean {
  return status === 'queued' || status === 'running' || status === 'unconfirmed' || status === 'unsaved'
}

/** 分组是主进程自己取回用的，不交给界面。 */
function describeVideo({ seconds, firstFrameAssetId, lastFrameAssetId }: CanvasTurnVideo): CanvasTurnVideo {
  return { seconds, ...(firstFrameAssetId ? { firstFrameAssetId } : {}), ...(lastFrameAssetId ? { lastFrameAssetId } : {}) }
}

export function buildTurnView(turn: StoredTurn, outputs: readonly CanvasOutput[]): CanvasTurn {
  const { video } = turn
  return {
    turnId: turn.turnId, place: turn.place, ...(turn.projectId ? { projectId: turn.projectId } : {}), createdAt: turn.createdAt,
    prompt: turn.prompt, modelId: turn.modelId, modelName: turn.modelName, ...(turn.ratio ? { ratio: turn.ratio } : {}),
    ...(turn.resolution ? { resolution: turn.resolution } : {}), referenceAssetIds: turn.referenceAssetIds,
    ...(video ? { video: describeVideo(video) } : {}), outputs,
  }
}

/** 服务端的话只有中文、短、不带地址时才给客户看，别的换成自己的。 */
export function customerReason(message: string, fallback: string = outputMessages.failed): string {
  const text = message.replace(/\s+/g, ' ').trim()
  const readable = /[\u4e00-\u9fff]/.test(text) && text.length <= 120 && !/https?:|[A-Za-z]:\\|\/v1\/|\b[45]\d\d\b|sk-|[A-Za-z]{4,} [A-Za-z]{3,} [A-Za-z]{3,}/.test(text)
  return readable ? text : fallback
}
