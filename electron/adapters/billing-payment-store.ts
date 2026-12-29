import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isRecord } from '../input-guards'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  assertSafeDataFile, createUnchangedFileCheck, ensureSafeDataDirectory, localPathPresentSync, readSafeFileBytes,
  removeSafeDataFile, renameWithTransientRetry, SafeDataReadLimitError, writeAtomicSafeUtf8File,
} from '../safe-local-data'

const label = '付款确认记录'
const maximumBytes = 32 * 1024
export const maximumStoredPayments = 20
/** 过了这么久还没结果的，客户在订单里看，不再每次开机都去问。 */
export const storedPaymentLifetimeMs = 3 * 24 * 60 * 60 * 1_000

/** 一笔还没有结果的付款。只记查结果和给客户看要用的，不记付款地址、表单和任何凭据。 */
export interface StoredPayment {
  tradeNo: string
  kind: 'topup' | 'subscription'
  methodType: string
  methodName: string
  payable: { amount: number; currency: string } | null
  topupAmount: number | null
  creditedUsd: number | null
  /** 其中送的。这一项出来以前存的记录没有它，照样读得出来，只是不提赠送。 */
  bonusUsd?: number
  planId: number | null
  planTitle: string | null
  createdAt: string
  expiresAt: string | null
  /** 客户看过、自己关掉的。重启以后不再弹出来，也不再拦着下新的。 */
  acknowledged: boolean
  /** 尚未打开过付款窗口。重启后只能展示原报价和查单，不能重放支付请求。 */
  confirmation?: { quoted: StoredPayment['payable'] }
  /** 上一笔的收款提示要在待核对的新单之前展示。 */
  receipt?: 'success' | 'crediting' | 'review'
  /** 只有用余额买套餐的有：买之前最新那条订阅的编号，一条都没有是 0。之后出现的才算这次买的。没读到就不带。 */
  latestSubscriptionId?: number
}

export interface PaymentOwner {
  readonly siteId: 'xm' | 'api'
  readonly userId: number
}

type Damage = 'content' | 'version' | 'entry' | 'size'
type OnReview = (id: string, damage?: Damage) => void

export interface BillingPaymentStore {
  /** 只有能提醒客户核对订单的读取才允许恢复。后台写回不能把坏记录当成空文件。 */
  read(owner: PaymentOwner, onReview?: OnReview): Promise<StoredPayment[]>
  write(owner: PaymentOwner, payments: readonly StoredPayment[]): Promise<void>
  confirmHistory?(owner: PaymentOwner, id: string): Promise<void>
}

function text(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
}
function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}
function nullable(value: unknown, valid: (value: unknown) => boolean): boolean {
  return value === null || valid(value)
}
function date(value: unknown): boolean {
  return text(value, 64) && !Number.isNaN(Date.parse(value))
}

function readPrice(value: unknown): StoredPayment['payable'] {
  return isRecord(value) && amount(value.amount) && text(value.currency, 16)
    ? { amount: value.amount, currency: value.currency } : null
}

export const storedPlanTitleLength = 200
export const storedMethodNameLength = 80

export function parseStoredPayment(value: unknown): StoredPayment | null {
  if (!isRecord(value) || !text(value.tradeNo, 255) || (value.kind !== 'topup' && value.kind !== 'subscription')
    || !text(value.methodType, 80) || !text(value.methodName, storedMethodNameLength) || !date(value.createdAt)
    || !nullable(value.expiresAt, date) || !nullable(value.topupAmount, amount) || !nullable(value.creditedUsd, amount)
    || !nullable(value.planId, item => Number.isSafeInteger(item)) || !nullable(value.planTitle, item => text(item, storedPlanTitleLength))) return null
  const payable = readPrice(value.payable)
  if (value.payable !== null && !payable) return null
  // 赠送只是到账数里的一部分，对不上的当作没记，不因为它丢掉整笔付款。
  const bonus = amount(value.bonusUsd) && amount(value.creditedUsd) && value.bonusUsd > 0 && value.bonusUsd < value.creditedUsd ? { bonusUsd: value.bonusUsd } : {}
  const { tradeNo, kind, methodType, methodName, topupAmount, creditedUsd, planId, planTitle, createdAt, expiresAt, latestSubscriptionId } = value as unknown as StoredPayment
  return {
    tradeNo, kind, methodType, methodName, topupAmount, creditedUsd, ...bonus, planId, planTitle, createdAt, expiresAt,
    acknowledged: value.acknowledged === true,
    ...(isRecord(value.confirmation) && { confirmation: { quoted: readPrice(value.confirmation.quoted) } }),
    ...((value.receipt === 'success' || value.receipt === 'crediting' || value.receipt === 'review') && { receipt: value.receipt }),
    ...(Number.isSafeInteger(latestSubscriptionId) ? { latestSubscriptionId } : {}),
    payable,
  }
}

function unavailable(): never {
  // 解析异常里可能带有原文，不能传给日志。
  throw new Error(`${label}暂时无法读取，请稍后重试。`)
}

interface History {
  payments: StoredPayment[]
  historyReview?: string
  damage?: Damage
}

export function isHistoryReview(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

function knownPayments(items: unknown[]): StoredPayment[] {
  return items.map(parseStoredPayment).filter(item => item !== null).slice(-maximumStoredPayments)
}

/** 写到一半就断了时，只补最外层的两个括号。只认文件开头到某一笔结尾能完整解析、逐笔核过的那段。 */
function readCompletePrefix(bytes: Buffer): StoredPayment[] {
  let end = bytes.length
  // 限制尝试次数，不能因为文件里有大量右括号而反复解析。
  for (let attempt = 0; attempt < maximumStoredPayments && end > 0; attempt += 1) {
    end = bytes.lastIndexOf('}', end - 1)
    if (end < 0) break
    try {
      const prefix = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end + 1))
      const state: unknown = JSON.parse(prefix + ']}')
      if (isRecord(state) && state.version === 1 && Array.isArray(state.payments)) return knownPayments(state.payments)
    } catch { /* 可能是金额里的右括号，或订单名里的一部分。 */ }
  }
  return []
}

async function readHistory(file: string): Promise<History | null> {
  let bytes: Buffer | null
  try {
    bytes = await readSafeFileBytes(file, label, maximumBytes)
  } catch (error) {
    if (error instanceof SafeDataReadLimitError) return { payments: [], damage: 'size' }
    unavailable()
  }
  if (bytes === null) {
    if (localPathPresentSync(file)) unavailable()
    return null
  }
  let state: unknown
  try {
    state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch { return { payments: readCompletePrefix(bytes), damage: 'content' } }
  if (!isRecord(state) || !Array.isArray(state.payments)) return { payments: [], damage: 'content' }
  const payments = knownPayments(state.payments)
  if (state.version !== 1) return { payments, damage: 'version' }
  if (payments.length !== state.payments.length) return { payments, damage: 'entry' }
  if (isHistoryReview(state.historyReview)) return { payments, historyReview: state.historyReview }
  if (state.historyReview !== undefined || !payments.length) return { payments, damage: 'content' }
  return { payments }
}

function encode(payments: readonly StoredPayment[], historyReview?: string): string {
  const content = `${JSON.stringify({ version: 1, payments: payments.slice(-maximumStoredPayments), historyReview })}\n`
  if (Buffer.byteLength(content) > maximumBytes) throw new Error(`${label}超过安全上限`)
  return content
}

async function moveAside(source: string, destination: string, unchanged: () => boolean) {
  await renameWithTransientRetry(source, destination, () => {
    if (!unchanged() || assertSafeDataFile(destination, label) || localPathPresentSync(destination)) unavailable()
  })
}

/** 两次改名之间断电，固定的中间文件就是尚未完成的标志。没有核对标记时绝不把它当成已恢复。 */
async function loadHistory(file: string, onReview?: OnReview): Promise<History> {
  const pending = file + '.recovering'
  const unchanged = createUnchangedFileCheck(file, label)
  const existed = unchanged()
  let state = await readHistory(file)
  if (state?.damage || localPathPresentSync(pending)) {
    if (!onReview) unavailable()
    if (state?.damage) {
      if (!existed) unavailable()
      await moveAside(file, pending, unchanged)
      state = null
    }
    const original = createUnchangedFileCheck(pending, label)
    if (!original()) unavailable()
    let damage: Damage | undefined
    if (!state) {
      const broken = await readHistory(pending)
      if (!broken?.damage) unavailable()
      damage = broken.damage
      state = { payments: broken.payments, historyReview: randomUUID() }
      await writeAtomicSafeUtf8File(file, encode(state.payments, state.historyReview), label, {
        beforeReplace() { if (!original() || localPathPresentSync(file)) unavailable() },
      })
    }
    if (!state.historyReview) unavailable()
    await moveAside(pending, `${file}.damaged-${randomUUID()}`, original)
    onReview(state.historyReview, damage)
  } else if (state?.historyReview) {
    onReview?.(state.historyReview, undefined)
  }
  return state ?? { payments: [] }
}

/** 每个账号一个文件，换账号时谁也读不到别人的。 */
export function createBillingPaymentStore(rootDirectory: string): Required<BillingPaymentStore> {
  const root = resolveRelocatedPath(path.resolve(rootDirectory))
  let tail: Promise<unknown> = Promise.resolve()

  function fileFor({ siteId, userId }: PaymentOwner): string {
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0) throw new Error('付款账号标识格式错误')
    return path.join(root, `${siteId}-${userId}.json`)
  }
  function queued<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  async function save(file: string, payments: readonly StoredPayment[] | null, confirmation?: string) {
    const unchanged = createUnchangedFileCheck(file, label)
    const existed = unchanged()
    const state = await loadHistory(file)
    if (confirmation !== undefined && (!isHistoryReview(confirmation) || confirmation !== state.historyReview)) unavailable()
    const review = confirmation ? undefined : state.historyReview
    const next = payments ?? state.payments
    function check() {
      if (unchanged() !== existed || localPathPresentSync(file + '.recovering')) unavailable()
    }
    if (!next.length && !review) {
      check()
      if (existed) await removeSafeDataFile(file, label)
      return
    }
    ensureSafeDataDirectory(root, label)
    await writeAtomicSafeUtf8File(file, encode(next, review), label, { beforeReplace: check })
  }

  return {
    read: (owner, onReview) => queued(async () => (await loadHistory(fileFor(owner), onReview).catch(unavailable)).payments),
    write: (owner, payments) => queued(() => save(fileFor(owner), payments)),
    confirmHistory: (owner, id) => queued(() => save(fileFor(owner), null, id).catch(unavailable)),
  }
}
