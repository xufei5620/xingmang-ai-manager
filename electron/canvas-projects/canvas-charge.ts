import type { GenerationRequest } from '../generation-records'
import type { NewApiAccountUsagePage } from '../new-api-client'
import type { RelayBackendClient } from '../relay-backend'
import { readRelayRequestId } from '../relay-request-id'
import type { CanvasAccount } from './canvas-generation'
import type { CanvasFolder } from './canvas-folder'
import { outputMessages } from './canvas-turns'

export type PictureBilling = Pick<RelayBackendClient, 'getUsage' | 'getBalance'>

const checkAgainMs = 10_000
const waitForBill = '没找到图，扣费还没确认。请稍后再查，或到用量明细核对。'

/** 同步图片只认这一次响应号下完整的一页。日志编号是展示顺序，同额的两笔也要分开算。 */
function pictureBill(page: NewApiAccountUsagePage, requestId: string, model: string) {
  if (page.page !== 1 || !page.total || page.total !== page.records.length || page.total > page.pageSize || page.total > 100) return null
  let debitQuota = 0
  let refundQuota = 0
  let completed = false
  const sources = new Set<string | null>()
  for (const row of page.records) {
    if (row.requestId !== requestId || row.modelName !== model || !Number.isSafeInteger(row.quota) || row.quota < 0) return null
    if (row.type === 2) {
      completed = true
      debitQuota += row.quota
      if (row.quota) sources.add(row.details.billingType ?? null)
    } else if (row.type === 6) refundQuota += row.quota
    else return null
  }
  if (!completed || !Number.isSafeInteger(debitQuota) || refundQuota > debitQuota) return null
  const source = sources.size === 1 ? [...sources][0] : null
  return { debitQuota, refundQuota, source }
}

interface Check {
  readonly revision: number
  readonly responseId: string
  readonly work: Promise<string | null>
  retryAt: number
  zero: boolean
}

/** 只在手动查询时读本人明细。按这次登录隔开连点；第一张零账单不能排除迟到的补扣。 */
export function createPictureChargeCheck(now: () => number) {
  const checks = new WeakMap<CanvasFolder, Map<string, Check>>()
  return async function check(account: CanvasAccount, request: GenerationRequest, model: string): Promise<string | null> {
    if (request.settlement) return null
    const client = account.pictureBilling
    const { gatewayRequestId, requestId, projectId } = request
    if (!client || !account.sameSession() || request.siteId !== 'solov' || request.userId !== String(account.userId)
      || !gatewayRequestId || readRelayRequestId({ get: () => gatewayRequestId }) !== gatewayRequestId
      || (request.phase !== 'pending_reconcile' && request.phase !== 'save_failed_after_charge')
      || request.taskId || request.recovery || request.assets.length || account.desk.isHeld(request)) return outputMessages.nothingFound

    let pending = checks.get(account.folder)
    if (!pending) checks.set(account.folder, pending = new Map())
    const key = projectId + '/' + requestId
    const prior = pending.get(key)
    const same = prior?.revision === request.revision && prior.responseId === gatewayRequestId
    if (same && prior.retryAt > now()) return prior.work

    const work = async (): Promise<string | null> => {
      const page = await client.getUsage({
        page: 1, pageSize: 100, requestId: gatewayRequestId, recordsOnly: true, requireCompleteRequest: true,
      })
      if (!account.sameSession()) return waitForBill
      const bill = pictureBill(page, gatewayRequestId, model)
      if (!bill) return waitForBill
      const { debitQuota, refundQuota, source } = bill
      if (!debitQuota && !(same && prior.zero)) {
        entry.zero = true
        return waitForBill
      }
      // 只用站点公布的单位和汇率换算账本金额，余额的涨跌不能证明这一单扣了多少钱。
      let micros = 0
      if (debitQuota > refundQuota) {
        const { quotaPerUnit, usdExchangeRate } = await client.getBalance()
        if (!(quotaPerUnit > 0 && usdExchangeRate > 0)) return waitForBill
        micros = Math.round((debitQuota - refundQuota) / quotaPerUnit * usdExchangeRate * 1_000_000)
        if (!Number.isSafeInteger(micros) || micros <= 0) return waitForBill
      }
      if (!account.sameSession()) return waitForBill
      await account.desk.settle(account.userId, { projectId, requestId },
        { debitQuota, refundQuota, checkedAt: new Date(now()).toISOString() }, { source, micros, ended: true }, request)
      return null
    }
    const entry: Check = {
      revision: request.revision, responseId: gatewayRequestId, retryAt: Infinity, zero: false,
      work: work().catch(() => waitForBill).finally(() => { entry.retryAt = now() + checkAgainMs }),
    }
    pending.set(key, entry)
    const message = await entry.work
    if (!message && pending.get(key) === entry) pending.delete(key)
    return message
  }
}
