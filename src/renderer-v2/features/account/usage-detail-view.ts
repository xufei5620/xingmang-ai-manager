import type { AccountUsageRecord } from '../../../../electron/ipc-contract'

export const usagePriceFields = [
  ['input', '输入'], ['output', '输出'], ['cacheRead', '缓存读取'],
  ['cacheCreation', '缓存写入'], ['cacheCreation5m', '缓存写入（5 分钟）'], ['cacheCreation1h', '缓存写入（1 小时）'],
  ['imageInput', '图片输入'], ['imageOutput', '图片输出'], ['audioInput', '音频输入'], ['audioOutput', '音频输出'],
] as const

// 只为能复核到服务端扣费的记录列算式。动态定价、缓存写入、图片等可能另有口径，
// 不用扣费倒推单价，也不把 SUB 提供的分项金额当成 Token 单价。
export function usageTokenBill(record: AccountUsageRecord, total: number | null, ratio: number | null) {
  const { details, promptTokens, completionTokens } = record
  const { unitPrices, cacheTokens } = details
  if (!unitPrices || details.costs || record.type !== 2 || total === null || ratio === null || ratio < 0
    || ratio !== Number(ratio.toFixed(4)) || (details.modelPrice ?? 0) > 0
    || details.cacheCreationTokens || details.cacheCreationTokens5m || details.cacheCreationTokens1h
    || details.imageInputTokens || details.imageOutputTokens || details.imageCount
    || ![promptTokens, completionTokens, cacheTokens].every(value => Number.isSafeInteger(value) && value >= 0)
    || cacheTokens > promptTokens) return null

  const rows = [
    { label: cacheTokens ? '未缓存输入' : '输入', tokens: promptTokens - cacheTokens, price: unitPrices.input },
    ...(cacheTokens ? [{ label: '缓存读取', tokens: cacheTokens, price: unitPrices.cacheRead }] : []),
    { label: '输出', tokens: completionTokens, price: unitPrices.output },
  ]
  const bill = []
  let sum = 0
  for (const { label, tokens, price } of rows) {
    if (price == null || !Number.isFinite(price) || price < 0 || price !== Number(price.toFixed(8))) return null
    const amount = tokens * price * ratio / 1_000_000
    if (!Number.isFinite(amount) || Math.abs(amount - Number(amount.toFixed(8))) > 1e-12) return null
    sum += amount
    const multiplier = ratio === 1 ? '' : ` × ${ratio}`
    bill.push({ label, detail: `${usageNumber(tokens)} Token × ${usagePerMillion(price)}${multiplier}`, amount })
  }
  return Number.isFinite(total) && Math.abs(sum - total) < 1e-12 ? bill : null
}

export function usageNumber(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? value.toLocaleString('en-US', { maximumFractionDigits: 3 }) : '未提供'
}

export function usageMoney(value: number | null | undefined, table = false): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未提供'
  if (value !== 0 && Math.abs(value) < 0.00000001) return value < 0 ? '> -$0.00000001' : '< $0.00000001'
  return `${value < 0 ? '-' : ''}$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: table ? 6 : 8 })}`
}

export function usageUnitPrice(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未提供'
  if (value > 0 && value < 0.00000001) return '< $0.00000001/M'
  return `$${value.toLocaleString('en-US', { maximumFractionDigits: 8 })}/M`
}

export function usageBillingMode(record: AccountUsageRecord): string {
  const mode = record.details.billingMode
  const labels: Record<string, string> = { tiered_expr: '动态计费', token: '按 Token 计费', per_token: '按 Token 计费', per_request: '按次计费', image: '按图片计费' }
  if (mode) return labels[mode] ?? mode
  if (record.details.modelPrice !== null && record.details.modelPrice > 0) return '按次计费'
  return record.details.modelRatio !== null ? '按 Token 计费' : '未提供'
}

export function normalizedUsageTier(value: string): string {
  return value.replace(/\s+/g, '').toLowerCase()
}

export function usageTierCondition(condition: { variable: 'input' | 'output' | 'length'; operator: '<' | '<=' | '>' | '>='; value: number }): string {
  const label = { input: '输入', output: '输出', length: '上下文长度' }[condition.variable]
  return `${label} ${condition.operator} ${usageNumber(condition.value)}`
}

/** 计费明细「输入」「输出」那一行中间的单价：「$3 / 百万」（字表批07），太小的照 usageUnitPrice 那样说。 */
export function usagePerMillion(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value > 0 && value < 0.00000001) return '< $0.00000001 / 百万'
  return `$${value.toLocaleString('en-US', { maximumFractionDigits: 8 })} / 百万`
}

/** 倍率：「1×」「0.5×」，多余的零不写。「分组」那一行和计费明细里的倍率都这么写，同一个数不写成两个样子。 */
export function usageRatioText(value: number): string {
  return `${Number(value.toFixed(4))}×`
}

/** 「首字响应」那一行：接口给毫秒，按秒写、留一位小数（「1.2 秒」），跟上面「用时」一样用秒。 */
export function usageSecondsText(milliseconds: number | null | undefined): string {
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds)) return '未提供'
  return `${(milliseconds / 1000).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} 秒`
}
