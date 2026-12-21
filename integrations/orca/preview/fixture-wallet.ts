import type {
  AccountBalance,
  AccountTopupAmountQuote,
  AccountTopupInfo,
  AccountTopupOrdersPage,
  AccountTopupOrdersQuery,
  AccountUsagePage,
  AccountUsageQuery,
  AccountUsageRecord,
} from '../../../electron/ipc-contract'

export const displayUnits = Object.freeze({ quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 7 })
const minTopup = 10
const discounts: Readonly<Record<string, number>> = { 100: 0.95, 200: 0.9 }
const hour = 3_600_000

export function buildBalance(): AccountBalance {
  const quota = 42_600_000
  return { ...displayUnits, quota, usedQuota: 7_400_000, displayAmount: quota / displayUnits.quotaPerUnit }
}

export function buildTopupInfo(): AccountTopupInfo {
  return {
    onlineTopupEnabled: true, stripeTopupEnabled: false, creemTopupEnabled: false,
    waffoPancakeTopupEnabled: false, redemptionEnabled: false,
    paymentComplianceConfirmed: true, paymentComplianceTermsVersion: 'preview',
    paymentMethods: [
      { name: '支付宝', type: 'alipay', provider: 'epay', color: null, icon: null, minTopup },
      { name: '微信支付', type: 'wxpay', provider: 'epay', color: null, icon: null, minTopup },
    ],
    minTopup, amountOptions: [10, 20, 50, 100, 200], discounts: { ...discounts }, topupLink: null,
  }
}

export function buildQuote(amount: number): AccountTopupAmountQuote {
  if (!Number.isSafeInteger(amount) || amount < minTopup) throw new Error('演示充值金额需为 10 以上的整数。')
  const cents = Math.round(amount * displayUnits.usdExchangeRate * 100 * (discounts[String(amount)] ?? 1))
  if (!Number.isSafeInteger(cents)) throw new Error('金额超出演示范围。')
  return { amount, payableAmount: cents / 100 }
}

function paginate<T>(items: T[], { page = 1, pageSize = 10 }: { page?: number; pageSize?: number }) {
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new Error('演示列表的页码或每页条数无效。')
  }
  const size = Math.min(pageSize, 100)
  return { page, pageSize: size, total: items.length, rows: items.slice((page - 1) * size, page * size) }
}

export function buildOrders(now: number, query: AccountTopupOrdersQuery): AccountTopupOrdersPage {
  const samples: AccountTopupOrdersPage['orders'] = [
    { id: 2, tradeNo: 'DEMO-0002', amount: 20, money: buildQuote(20).payableAmount,
      createdAt: new Date(now - 48 * hour).toISOString(), completedAt: null,
      status: 'expired', paymentMethod: 'alipay', paymentProvider: 'epay' },
    { id: 1, tradeNo: 'DEMO-0001', amount: 50, money: buildQuote(50).payableAmount,
      createdAt: new Date(now - 96 * hour).toISOString(), completedAt: null,
      status: 'failed', paymentMethod: 'wxpay', paymentProvider: 'epay' },
  ]
  const keyword = query.keyword?.trim()
  const { rows, ...page } = paginate(samples.filter((order) => !keyword || order.tradeNo === keyword), query)
  return { ...page, orders: rows }
}

function buildUsageRecord(now: number, hoursAgo: number, index: number): AccountUsageRecord {
  const failed = index === 2
  const claude = index % 2 === 1
  return {
    id: 100 - index, createdAt: new Date(now - hoursAgo * hour).toISOString(),
    type: failed ? 5 : 2, modelName: claude ? 'claude-sonnet-4-5' : 'gpt-5.2',
    promptTokens: failed ? 0 : 3200 + 53 * index, completionTokens: failed ? 0 : 812 + 29 * index,
    quota: failed ? 0 : 12_000 + 250 * index, isStream: !failed,
    tokenName: claude ? 'Claude Desktop' : 'Codex', group: 'default', useTimeSeconds: failed ? 0 : 3,
    content: failed ? '演示请求未完成，未扣费。' : '演示用量', requestId: 'DEMO-USAGE-' + (100 - index),
    upstreamRequestId: '',
    details: {
      cacheTokens: 0, cacheCreationTokens: 0, cacheCreationTokens5m: 0, cacheCreationTokens1h: 0,
      firstResponseTimeMs: failed ? null : 420, reasoningEffort: '', modelRatio: null, completionRatio: null,
      modelPrice: null, groupRatio: null, userGroupRatio: null, cacheRatio: null, cacheCreationRatio: null,
      cacheCreationRatio5m: null, cacheCreationRatio1h: null, billingMode: '', matchedTier: '',
      upstreamModelName: '', streamStatus: null, billingType: 'balance',
    },
  }
}

export function buildUsage(now: number, query: AccountUsageQuery): AccountUsagePage {
  // 固定在进入演示的时刻，翻页和重新加载时沿用同一批数据。
  const samples = [0, 1, 3, 6, 12, 18, 26, 36, 44, 53, 78, 102, 122, 220, 510]
    .map((hours, index) => buildUsageRecord(now, hours, index))
    .filter((row) => {
      const seconds = Date.parse(row.createdAt) / 1000
      return (query.startTimestamp === undefined || seconds >= query.startTimestamp)
        && (query.endTimestamp === undefined || seconds <= query.endTimestamp)
        && (!query.type || row.type === query.type)
        && (!query.modelName || row.modelName === query.modelName)
        && (!query.tokenName || row.tokenName === query.tokenName)
        && (!query.group || row.group === query.group)
    })
  const quota = query.recordsOnly ? 0 : samples.reduce((sum, row) => sum + row.quota, 0)
  const stats = { quota, rpm: null, tpm: null }
  if (query.statsOnly && !query.recordsOnly) return { page: 1, pageSize: 0, total: 0, records: [], stats }
  const { rows, ...page } = paginate(samples.filter((row) =>
    (!query.requestId || row.requestId === query.requestId)
      && (!query.upstreamRequestId || row.upstreamRequestId === query.upstreamRequestId)), query)
  return { ...page, records: rows, stats }
}
