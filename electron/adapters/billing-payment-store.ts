import path from 'node:path'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, localPathPresentSync, readSafeFileBytes, removeSafeDataFile, writeAtomicSafeUtf8File } from '../safe-local-data'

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

async function readPayments(file: string): Promise<StoredPayment[]> {
  const bytes = await readSafeFileBytes(file, label, maximumBytes).catch(unavailable)
  if (bytes === null) {
    if (localPathPresentSync(file)) unavailable()
    return []
  }
  let state: unknown
  try {
    state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch { unavailable() }
  // 没有订单时旧版和当前版都会删文件。即使只跳过一条坏记录，也可能漏掉未读的到账回执。
  if (!isRecord(state) || state.version !== 1 || !Array.isArray(state.payments)
    || state.payments.length === 0 || state.payments.length > maximumStoredPayments) unavailable()
  return state.payments.map(item => parseStoredPayment(item) ?? unavailable())
}

/** 每个账号一个文件，换账号时谁也读不到别人的。 */
export function createBillingPaymentStore(rootDirectory: string): BillingPaymentStore {
  const root = path.resolve(rootDirectory)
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

  return {
    read: owner => queued(() => readPayments(fileFor(owner))),
    write: (owner, payments) => queued(async () => {
      const file = fileFor(owner)
      if (payments.length === 0) {
        if ((await readPayments(file)).length > 0) await removeSafeDataFile(file, label)
        return
      }
      const content = `${JSON.stringify({ version: 1, payments: payments.slice(-maximumStoredPayments) })}\n`
      if (Buffer.byteLength(content) > maximumBytes) throw new Error(`${label}超过安全上限`)
      ensureSafeDataDirectory(root, label)
      await writeAtomicSafeUtf8File(file, content, label, {
        // 包括系统占用后重试的每一次，读不懂的原件都不能覆盖。
        beforeReplace: async () => { await readPayments(file) },
      })
    }),
  }
}
