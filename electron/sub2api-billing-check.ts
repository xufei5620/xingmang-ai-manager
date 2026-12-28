import { AsyncLocalStorage } from 'node:async_hooks'
import { BillingRejection } from './billing-rejection'
import { isRealmRecord, RealmAccountError, type RealmAccountOwner } from './realm-account'

// The historical relay supplies display defaults and turns a missing balance into 0.
// Check the original response only on the matching workbench call, before that mapping.
// Never attach a user id or the requested amount to a network request or a shared client.
type Check = { kind: 'plans' } | { kind: 'transfer'; quota: number }
const checks = new AsyncLocalStorage<{ userId: number; check: Check; active: boolean }>()

export async function withSub2ApiBillingCheck<T>(
  userId: number, check: Check, run: () => Promise<T>,
): Promise<T> {
  const scope = { userId, check, active: true }
  try {
    return await checks.run(scope, run)
  } finally {
    scope.active = false
  }
}

function current(owner: RealmAccountOwner, kind: Check['kind']): Check | null {
  const scope = checks.getStore()
  if (!scope?.active || scope.check.kind !== kind) return null
  if (owner.realmId !== 'api-account' || owner.userId !== String(scope.userId)) throw new RealmAccountError('INVALID')
  return scope.check
}

export function sub2ApiBillingPlans(owner: RealmAccountOwner, raw: unknown): unknown {
  if (!current(owner, 'plans') || !Array.isArray(raw)) return raw
  // Preserve actual titles, including the literal title the classic app uses as a fallback.
  return raw.slice(0, 100).map(item => isRealmRecord(item) && typeof item.name !== 'string'
    ? { ...item, name: '' } : item)
}

// 对齐 sub2api c14f577 的 payment/fee.go。整元档位乘费率百分数，单独把手续费向上取整到分。
function rechargeFeeCents(amount: number, rate: number): number {
  const [decimal, exponent = '0'] = rate.toString().split('e')
  const [whole, fraction = ''] = decimal.split('.')
  const places = fraction.length - Number(exponent)
  if (places <= 0) return amount * rate
  const scale = 10n ** BigInt(places)
  return Number((BigInt(amount) * BigInt(whole + fraction) + scale - 1n) / scale)
}

/** 试算和最后核价用同一算法，核价的费率必须来自核对到账和赠送的那次读取。 */
export function sub2ApiPayable(amount: number, rate: number): number {
  const cents = amount * 100 + rechargeFeeCents(amount, Math.max(0, rate))
  if (!Number.isSafeInteger(cents)) throw new RealmAccountError('PROTOCOL')
  return cents / 100
}

export function checkSub2ApiTransfer(owner: RealmAccountOwner, raw: unknown): void {
  const request = current(owner, 'transfer')
  if (request?.kind !== 'transfer') return
  const available = isRealmRecord(raw) ? raw.aff_quota : undefined
  if (typeof available !== 'number' || !Number.isFinite(available) || available < 0) {
    throw new RealmAccountError('PROTOCOL')
  }
  if (available === 0 || available !== request.quota) {
    throw new BillingRejection('AFFILIATE_TRANSFER_REJECTED', '返利只能一次性全部转入，请使用当前可转余额')
  }
}
