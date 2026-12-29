import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isRecord } from '../input-guards'
import { resolveRelocatedPath } from '../relocated-folders'
import {
  assertSafeDataFile, createUnchangedFileCheck, ensureSafeDataDirectory, localPathPresentSync, readSafeFileBytes, removeSafeDataFile,
  renameWithTransientRetry, SafeDataReadLimitError, writeAtomicSafeBinaryFile, writeAtomicSafeUtf8File,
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

export interface BillingPaymentStore {
  read(owner: PaymentOwner): Promise<StoredPayment[]>
  write(owner: PaymentOwner, payments: readonly StoredPayment[]): Promise<void>
  needsReview?(owner: PaymentOwner): Promise<boolean>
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

interface PaymentHistory {
  payments: StoredPayment[]
  reviewSince?: number
}

function parseHistory(bytes: Buffer) {
  let state: unknown
  try { state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { return null }
  if (!isRecord(state) || state.version !== 1 || !Array.isArray(state.payments)) return null
  const payments = state.payments.flatMap(item => parseStoredPayment(item) ?? []).slice(-maximumStoredPayments)
  // 跟单到期后不再一直催人，另存的原件不随提醒过期删除。
  const since = state.reviewSince
  const now = Date.now()
  const reviewSince = typeof since === 'number' && Number.isSafeInteger(since) && since > 0
    && since <= now && now - since < storedPaymentLifetimeMs ? since : undefined
  return { payments, reviewSince, damaged: payments.length !== state.payments.length }
}

function saveHistory(file: string, { payments, reviewSince }: PaymentHistory, beforeReplace: () => void) {
  const state = { version: 1, payments: payments.slice(-maximumStoredPayments), reviewSince }
  return writeAtomicSafeUtf8File(file, `${JSON.stringify(state)}\n`, label, { beforeReplace })
}

function backupPath(file: string) {
  return `${file}.unverified-${randomUUID()}.bak`
}

// 超限的原件不能读入内存。给改名和写提醒之间留一个固定的中间名，重启还能接着做。
async function finishOversizedRecovery(file: string, pending: string) {
  const unchanged = createUnchangedFileCheck(pending, label)
  if (!unchanged()) throw new Error('付款确认记录已变化')
  const recovered = assertSafeDataFile(file, label) ? null : { payments: [], reviewSince: Date.now() }
  if (recovered) {
    await saveHistory(file, recovered, () => {
      if (!unchanged() || localPathPresentSync(file)) throw new Error('付款确认记录已变化')
    })
  }
  const backup = backupPath(file)
  await renameWithTransientRetry(pending, backup, () => {
    if (!unchanged() || localPathPresentSync(backup)) throw new Error('付款确认记录已变化')
  })
  return recovered
}

async function readHistory(file: string): Promise<PaymentHistory> {
  const pending = `${file}.oversized`
  if (localPathPresentSync(pending)) {
    const recovered = await finishOversizedRecovery(file, pending)
    if (recovered) return recovered
  }
  const unchanged = createUnchangedFileCheck(file, label)
  if (!unchanged()) return { payments: [] }
  let bytes: Buffer | null
  try {
    bytes = await readSafeFileBytes(file, label, maximumBytes)
    if (bytes === null) throw new Error('付款确认记录已变化')
  } catch (error) {
    // 占用、权限和路径错误仍须拦住新付款，不能把暂时读不到的回执当成坏文件。
    if (!(error instanceof SafeDataReadLimitError)) throw error
    await renameWithTransientRetry(file, pending, () => {
      if (!unchanged() || localPathPresentSync(pending)) throw new Error('付款确认记录已变化')
    })
    const recovered = await finishOversizedRecovery(file, pending)
    if (!recovered) throw new Error('付款确认记录已变化')
    return recovered
  }
  const history = parseHistory(bytes)
  if (history && !history.damaged) return history

  const backup = backupPath(file)
  function checkSource() {
    if (!unchanged()) throw new Error('付款确认记录已变化')
  }
  function checkBackup() {
    checkSource()
    if (localPathPresentSync(backup)) throw new Error('付款确认记录备份已存在')
  }
  const recovered = { payments: history?.payments ?? [], reviewSince: Date.now() }
  // 先逐字节留底，再原子替换。中断时仍从原文件读得到同一批有效回执。
  await writeAtomicSafeBinaryFile(backup, bytes, label, { beforeReplace: checkBackup })
  await saveHistory(file, recovered, checkSource)
  return recovered
}

/** 每个账号一个文件，换账号时谁也读不到别人的。 */
export function createBillingPaymentStore(rootDirectory: string): BillingPaymentStore {
  const root = path.resolve(rootDirectory)
  let tail: Promise<unknown> = Promise.resolve()

  function fileFor({ siteId, userId }: PaymentOwner): string {
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0) throw new Error('付款账号标识格式错误')
    return resolveRelocatedPath(path.join(root, `${siteId}-${userId}.json`))
  }
  function queued<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  return {
    read: owner => queued(async () => (await readHistory(fileFor(owner))).payments),
    needsReview: owner => queued(async () => (await readHistory(fileFor(owner))).reviewSince !== undefined),
    write: (owner, payments) => queued(async () => {
      const file = fileFor(owner)
      const { reviewSince } = await readHistory(file)
      if (payments.length === 0 && !reviewSince) return removeSafeDataFile(file, label)
      ensureSafeDataDirectory(root, label)
      const unchanged = createUnchangedFileCheck(file, label)
      const existed = unchanged()
      await saveHistory(file, { payments: [...payments], reviewSince }, () => {
        if (unchanged() !== existed) throw new Error('付款确认记录已变化')
      })
    }),
  }
}
