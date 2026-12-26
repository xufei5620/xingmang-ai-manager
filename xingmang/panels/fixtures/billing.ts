import type { InvoiceOrder, InvoiceOverview, InvoiceProfile, InvoiceRequest } from '../../core/invoice-contract'
import type { UsageBillingSource, UsageConversation, UsageDaySpan, UsageOverview, UsageRequest, UsageSourceId } from '../../core/usage-contract'
import type { OrderRecord } from '../pages/settings/orders/orders-view'
import { addDays, countDays, toLocalDay } from '../pages/settings/records/calendar'
import type { PlanOption } from '../pages/settings/subscription/SubscriptionPage'
import type { CurrentSubscription } from '../pages/settings/subscription/subscription-view'
import type { UsageRecordsFilter } from '../pages/settings/usage/usage-view'

// 界面稿里“用量、订单、发票、订阅”的示例数据。跟界面稿用同一个随机种子，所以每个数都对得上。
export const billingToday = '2026-12-23'
export const usageEarliest = '2026-10-01'
export const ordersEarliest = '2026-03-01'

function createRandom(start: number): () => number {
  let state = start
  return () => {
    state = state + 0x6D2B79F5 | 0
    let mixed = Math.imul(state ^ state >>> 15, 1 | state)
    mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed
    return ((mixed ^ mixed >>> 14) >>> 0) / 4294967296
  }
}

function pad(value: number, length = 2): string {
  return String(Math.trunc(value)).padStart(length, '0')
}

function instantOf(daysAgo: number, seconds: number): string {
  return new Date(2026, 11, 23 - daysAgo, 0, 0, seconds).toISOString()
}

const models: Readonly<Partial<Record<UsageSourceId, ReadonlyArray<string>>>> = {
  codex: ['GPT-6.2-Sol', 'GPT-6.3-Astra', 'GPT-6.1-Terra'],
  'claude-code': ['Sonnet 5.6', 'Opus 5.6', 'Haiku 5.5'],
  canvas: ['GPT Image 2.6 Flare', 'Nano Banana 3'],
  deepseek: ['DeepSeek Flash', 'DeepSeek V4 Pro'],
  'external-app': ['GPT-6.1-Terra', 'Sonnet 5.6'],
}

const titles: Readonly<Partial<Record<UsageSourceId, ReadonlyArray<string>>>> = {
  codex: ['竞品价格表', '活动报名表', '作品集网站', '库存查询工具', '文件批量重命名', '客户资料整理', '合同模板', '物流单号查询'],
  'claude-code': ['每日销售报表', '小店官网', '照片整理', '季度工作总结', '会议纪要', '财务对账', '产品说明书'],
  canvas: ['跑鞋海报', '耳机主图', '春节贺卡', '旅行短片分镜', '蛋糕宣传图'],
  deepseek: ['订单表格', '英文邮件翻译', '旅行攻略', '读书笔记', '简历修改'],
}

export const usageSources: ReadonlyArray<UsageSourceId> = ['codex', 'claude-code', 'canvas', 'deepseek', 'external-app']

interface UsageSeed {
  index: number
  daysAgo: number
  minutes: number
  sourceId: UsageSourceId
  title: string
  amount: number
  billing: UsageBillingSource
  otherDevice: boolean
  failed: boolean
  refunded: boolean
}

type SeedExtras = Partial<Pick<UsageSeed, 'billing' | 'otherDevice' | 'failed' | 'refunded'>>

const recentDailyAmounts = [[2.2, 1.7, 1.2, 0], [2.3, 1.6, .8, 0], [1, .9, 0, .3], [.4, 0, .4, 0], [1.5, 1.1, .6, .2], [.9, .6, .4, 0]]
const recentSources: ReadonlyArray<UsageSourceId> = ['codex', 'claude-code', 'canvas', 'deepseek']

function buildUsageSeeds(): ReadonlyArray<UsageSeed> {
  const seeds: UsageSeed[] = []
  function add(daysAgo: number, minutes: number, sourceId: UsageSourceId, title: string, amount: number, extras: SeedExtras = {}) {
    seeds.push({ index: seeds.length, daysAgo, minutes, sourceId, title, amount: Math.round(amount * 100) / 100, billing: { kind: 'balance' }, otherDevice: false, failed: false, refunded: false, ...extras })
  }
  add(0, 1186, 'codex', '陶艺课预约', .42)
  add(0, 1180, 'claude-code', '每日销售报表', .31)
  add(0, 980, 'canvas', '香水新品', .8)
  add(0, 902, 'codex', '竞品价格表', .21)
  add(0, 731, 'claude-code', '小店官网', .69)
  add(0, 668, 'codex', '作品集网站', .87)
  add(0, 561, 'deepseek', '订单表格', .2)
  for (let daysAgo = 1; daysAgo < 84; daysAgo += 1) {
    const random = createRandom(daysAgo * 977 + 13)
    const used: number[] = []
    const pickTitle = (sourceId: UsageSourceId) => titles[sourceId]?.[Math.trunc(random() * (titles[sourceId]?.length ?? 0))] ?? ''
    const pickMinutes = () => {
      let minutes: number
      do minutes = Math.trunc(520 + random() * 820)
      while (used.some((other) => Math.abs(other - minutes) < 9))
      used.push(minutes)
      return minutes
    }
    const recent = recentDailyAmounts[daysAgo - 1]
    if (recent) {
      recentSources.forEach((sourceId, column) => {
        let left = recent[column] ?? 0
        const shuffled = [...titles[sourceId] ?? []].sort(() => random() - .5)
        for (let count = 0; left > .004; count += 1) {
          const amount = count > 1 || left < .5 ? left : Math.round(left * (.35 + random() * .35) * 100) / 100
          add(daysAgo, pickMinutes(), sourceId, shuffled[count] ?? '', amount)
          left -= amount
        }
      })
      continue
    }
    const weekday = new Date(Date.UTC(2026, 11, 23 - daysAgo)).getUTCDay()
    const count = Math.trunc(weekday % 6 ? 3 + random() * 5 : random() * 3)
    const subscribed = daysAgo >= 25 && daysAgo <= 56
    for (let index = 0; index < count; index += 1) {
      const dice = random()
      const sourceId = dice < .42 ? 'codex' : dice < .74 ? 'claude-code' : dice < .9 ? 'canvas' : 'deepseek'
      const extras: SeedExtras = {}
      if (subscribed && random() < .92) extras.billing = { kind: 'subscription', planTitle: '套餐一' }
      if (sourceId !== 'canvas' && random() < .1) extras.otherDevice = true
      if (sourceId === 'canvas' && random() < .16) extras.billing = { kind: 'unknown' }
      let amount = .06 + random() * random() * 1.7
      if (random() < .045) {
        amount = 0
        extras.billing = { kind: 'free' }
        extras.failed = true
      }
      add(daysAgo, pickMinutes(), sourceId, pickTitle(sourceId), amount, extras)
    }
    if (daysAgo === 9 || daysAgo === 33) add(daysAgo, pickMinutes(), 'canvas', '旅行短片分镜', -.6, { refunded: true })
  }
  for (const [daysAgo, amount] of [[8, 1.1], [14, .9], [29, .7], [44, .5]] as const) add(daysAgo, 611, 'external-app', '编辑器', amount)
  for (const [daysAgo, amount] of [[11, 2.4], [19, 1.8], [40, 1.3], [62, .9]] as const) add(daysAgo, 844, 'external-app', '团队成员', amount)
  return seeds.sort((left, right) => left.daysAgo - right.daysAgo || right.minutes - left.minutes)
}

const efforts = ['low', 'medium', 'high']
const idLetters = 'abcdefghjkmnpqrstuvwxyz23456789'

function buildRequests(seed: UsageSeed): ReadonlyArray<UsageRequest> {
  const { sourceId, daysAgo, amount, otherDevice } = seed
  const random = createRandom(seed.index * 7919 + daysAgo * 31 + 5)
  const drawsImages = sourceId === 'canvas'
  const count = seed.refunded || seed.failed ? 1 : drawsImages ? Math.max(1, Math.min(8, Math.round(amount / .2))) : Math.max(2, Math.round(amount * (16 + random() * 22) + 2))
  const weights = Array.from({ length: count }, () => .15 + random() * random() * 3)
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0)
  const sourceModels = models[sourceId] ?? []
  let left = Math.round(amount * 1e4)
  let seconds = seed.minutes * 60 + Math.trunc(random() * 55)
  const modelDice = random()
  const mainModel = modelDice < .66 ? 0 : Math.trunc(1 + (modelDice * 97 % 1) * (sourceModels.length - 1) * .99)
  const day = addDays(billingToday, -daysAgo)
  const origin = otherDevice ? 'other-device' : sourceId === 'external-app' ? 'external-app' : 'conversation'
  return weights.map((weight, index) => {
    const isLast = index === count - 1
    const share = isLast ? left : Math.round(amount * 1e4 * weight / totalWeight)
    left -= share
    const at = seconds
    seconds -= Math.trunc(12 + random() * (drawsImages ? 160 : 95))
    const inputTokens = Math.round(3e3 + weight * 3.1e4 * (.6 + random()))
    const model = sourceModels[random() < .86 ? mainModel : 0] ?? ''
    const cachedTokens = Math.round(inputTokens * (isLast ? 0 : .62 + random() * .33))
    const outputTokens = Math.round(90 + weight * 900 * (.5 + random()))
    const durationMs = (drawsImages ? 9 + random() * 24 : 2 + weight * 7 * (.6 + random())) * 1000
    const firstResponseMs = (.4 + random() * 1.4) * 1000
    const reasoningEffort = efforts[Math.trunc(random() * 3)] ?? null
    const requestId = `${day.replaceAll('-', '')}${pad(at / 3600)}${pad(at / 60 % 60)}${pad(at % 60)}${Array.from({ length: 8 }, () => idLetters[Math.trunc(random() * 31)]).join('')}`
    return {
      recordId: requestId,
      requestId,
      occurredAt: instantOf(daysAgo, at),
      sourceId,
      origin,
      conversationId: String(seed.index),
      conversationTitle: origin === 'conversation' ? seed.title : null,
      keyName: origin === 'external-app' ? seed.title : otherDevice ? 'Codex' : null,
      model,
      billing: seed.billing,
      outcome: seed.refunded ? 'refunded' : seed.failed ? 'failed' : 'completed',
      amount: share / 1e4,
      inputTokens: drawsImages ? null : inputTokens,
      outputTokens: drawsImages ? null : outputTokens,
      cachedTokens: drawsImages ? null : cachedTokens,
      imageCount: drawsImages ? 1 : null,
      firstResponseMs: drawsImages ? null : firstResponseMs,
      durationMs,
      reasoningEffort: drawsImages ? null : reasoningEffort,
    }
  })
}

interface UsageEntry {
  conversation: UsageConversation
  requests: ReadonlyArray<UsageRequest>
}

function sumOf<TRow>(rows: ReadonlyArray<TRow>, read: (row: TRow) => number | null): number {
  return rows.reduce((sum, row) => sum + (read(row) ?? 0), 0)
}

function buildUsageEntries(): ReadonlyArray<UsageEntry> {
  return buildUsageSeeds().map((seed) => {
    const requests = buildRequests(seed)
    const drawsImages = seed.sourceId === 'canvas'
    const [first] = requests
    return {
      requests,
      conversation: {
        conversationId: String(seed.index),
        origin: first?.origin ?? 'conversation',
        title: first?.conversationTitle ?? null,
        keyName: first?.keyName ?? null,
        lastUsedAt: instantOf(seed.daysAgo, seed.minutes * 60),
        sourceId: seed.sourceId,
        models: [...new Set(requests.map(({ model }) => model))],
        billing: [seed.billing],
        outcome: first?.outcome ?? 'completed',
        amount: seed.amount,
        requestCount: requests.length,
        inputTokens: drawsImages ? null : sumOf(requests, ({ inputTokens }) => inputTokens),
        outputTokens: drawsImages ? null : sumOf(requests, ({ outputTokens }) => outputTokens),
        cachedTokens: drawsImages ? null : sumOf(requests, ({ cachedTokens }) => cachedTokens),
        imageCount: drawsImages ? requests.length : null,
        durationMs: sumOf(requests, ({ durationMs }) => durationMs),
        canOpen: true,
      },
    }
  })
}

let entries: ReadonlyArray<UsageEntry> | undefined

export function listUsageEntries(): ReadonlyArray<UsageEntry> {
  entries ??= buildUsageEntries()
  return entries
}

function isInside(instant: string, { from, to }: UsageDaySpan): boolean {
  const day = toLocalDay(instant)
  return day >= from && day <= to
}

function groupAmounts<TKey extends string>(rows: ReadonlyArray<readonly [TKey, number]>): ReadonlyArray<readonly [TKey, number]> {
  const totals = new Map<TKey, number>()
  for (const [key, amount] of rows) totals.set(key, (totals.get(key) ?? 0) + amount)
  return [...totals]
}

export function buildUsageOverview(span: UsageDaySpan, supportsConversations = true): UsageOverview {
  const chosen = listUsageEntries().filter(({ conversation }) => isInside(conversation.lastUsedAt, span))
  const requests = chosen.flatMap((entry) => entry.requests)
  const modelSources = new Map(requests.map(({ model, sourceId }) => [model, sourceId]))
  return {
    capabilities: { siteId: 'xm', currency: 'CNY', supportsConversations },
    earliestDay: usageEarliest,
    totalAmount: sumOf(chosen, ({ conversation }) => conversation.amount),
    daily: groupAmounts(chosen.map(({ conversation }) => [toLocalDay(conversation.lastUsedAt), conversation.amount])).map(([day, amount]) => ({ day, amount })),
    hourly: countDays(span) === 1
      ? Array.from({ length: 24 }, (_, hour) => sumOf(chosen.filter(({ conversation }) => new Date(conversation.lastUsedAt).getHours() === hour), ({ conversation }) => conversation.amount))
      : null,
    bySource: groupAmounts(chosen.map(({ conversation }) => [conversation.sourceId, conversation.amount])).map(([sourceId, amount]) => ({ sourceId, amount })),
    byModel: groupAmounts(requests.map(({ model, amount }) => [model, amount])).map(([model, amount]) => ({ model, amount, sourceId: modelSources.get(model) ?? 'unknown' })),
    coveredFrom: null,
  }
}

export function queryUsage(filter: UsageRecordsFilter, span: UsageDaySpan, supportsConversations = true) {
  const search = filter.search.trim().toLowerCase()
  const chosen = listUsageEntries().filter(({ conversation, requests }) => isInside(conversation.lastUsedAt, span)
    && (filter.sourceId === null || conversation.sourceId === filter.sourceId)
    && (filter.billing === null || (filter.billing === 'refunded' ? conversation.outcome === 'refunded' : conversation.billing[0]?.kind === filter.billing && conversation.outcome !== 'refunded'))
    && (filter.conversationId === null || conversation.conversationId === filter.conversationId)
    && (filter.model === null || conversation.models.includes(filter.model))
    && (search === '' || conversation.title?.toLowerCase().includes(search) || requests.some(({ requestId }) => requestId?.includes(search))))
  const requests = chosen.flatMap((entry) => entry.requests).filter(({ model }) => filter.model === null || model === filter.model)
  const conversations = chosen.map(({ conversation }) => conversation)
  const byRequest = filter.model !== null
  const amounts = byRequest ? requests.map(({ occurredAt, amount }) => [toLocalDay(occurredAt), amount] as const) : conversations.map(({ lastUsedAt, amount }) => [toLocalDay(lastUsedAt), amount] as const)
  const start = (filter.page - 1) * filter.pageSize
  const base = {
    page: filter.page,
    pageSize: filter.pageSize,
    totalAmount: sumOf(amounts, ([, amount]) => amount),
    conversationCount: supportsConversations ? conversations.length : null,
    requestCount: requests.length,
    imageCount: sumOf(requests, ({ imageCount }) => imageCount),
    dayTotals: groupAmounts(amounts).map(([day, amount]) => ({ day, amount })),
    coveredFrom: null,
  }
  return filter.view === 'requests' || byRequest || !supportsConversations
    ? { ...base, total: requests.length, requests: requests.slice(start, start + filter.pageSize) }
    : { ...base, total: conversations.length, conversations: conversations.slice(start, start + filter.pageSize) }
}

const monthlyQuotas: Readonly<Record<string, number>> = { 套餐一: 50, 套餐二: 140, 套餐三: 300 }

function buildOrders(): ReadonlyArray<OrderRecord> {
  const orders: OrderRecord[] = []
  function add(daysAgo: number, minutes: number, kind: OrderRecord['kind'], amount: number, method: OrderRecord['method'], status: OrderRecord['status'], planTitle: string | null = null) {
    const random = createRandom(daysAgo * 131 + minutes)
    const day = addDays(billingToday, -daysAgo)
    const number = `XM${day.replaceAll('-', '')}${pad(minutes / 60)}${pad(minutes % 60)}${1e5 + Math.trunc(random() * 9e5)}`
    const paid = status === 'paid'
    const paidMinutes = minutes + 1 + Math.trunc(random() * 2)
    orders.push({
      id: number,
      number,
      kind,
      planTitle,
      method,
      amount,
      currency: 'CNY',
      creditCurrency: 'CNY',
      status,
      canContinue: status === 'pending',
      day,
      time: `${pad(minutes / 60)}:${pad(minutes % 60)}`,
      paidTime: paid ? `${pad(paidMinutes / 60)}:${pad(paidMinutes % 60)}` : null,
      creditedAmount: paid && planTitle === null ? amount : null,
      monthlyQuota: paid && planTitle !== null ? monthlyQuotas[planTitle] ?? null : null,
      invoice: 'none',
    })
  }
  add(0, 1172, 'topup', 100, 'alipay', 'pending')
  add(3, 872, 'topup', 100, 'alipay', 'paid')
  add(21, 633, 'topup', 50, 'wechat', 'paid')
  add(25, 1290, 'topup', 100, 'alipay', 'expired')
  add(37, 701, 'code', 20, null, 'paid')
  add(56, 548, 'subscription', 39, 'alipay', 'paid', '套餐一')
  const random = createRandom(77)
  for (let daysAgo = 61; daysAgo < 300;) {
    const dice = random()
    const status = dice < .8 ? 'paid' : dice < .93 ? 'expired' : 'failed'
    const redeemed = status === 'paid' && random() < .12
    const minutes = Math.trunc(540 + random() * 800)
    const amount = redeemed ? [10, 20, 50][Math.trunc(random() * 3)] ?? 10 : [20, 50, 50, 100, 100, 200][Math.trunc(random() * 6)] ?? 20
    const method = redeemed ? null : random() < .6 ? 'alipay' : 'wechat'
    add(daysAgo, minutes, redeemed ? 'code' : 'topup', amount, method, status)
    daysAgo += Math.trunc(2 + random() * 9)
  }
  return orders
}

const rawOrders = buildOrders()

export const sampleProfiles: ReadonlyArray<InvoiceProfile> = [
  { id: 'studio', kind: 'business', title: '青禾陶艺工作室（示例）', taxId: '91360200MA0000000X', email: 'alex@example.com', address: '', phone: '', bankName: '', bankAccount: '', revision: 1 },
  { id: 'personal', kind: 'personal', title: '个人', taxId: '', email: 'alex@example.com', address: '', phone: '', bankName: '', bankAccount: '', revision: 1 },
]

function toInvoiceOrder(order: OrderRecord): InvoiceOrder {
  const [hours = 0, minutes = 0] = order.time.split(':').map(Number)
  return {
    orderRef: order.id,
    kind: order.kind === 'subscription' ? 'subscription' : 'topup',
    state: 'available',
    planTitle: order.planTitle,
    amountMinor: Math.round((order.amount ?? 0) * 100),
    occurredAt: instantOf(countDays({ from: order.day, to: billingToday }) - 1, (hours * 60 + minutes) * 60),
    tradeNo: order.number,
    topupOrderId: null,
  }
}

const invoiceableOrders = rawOrders.filter(({ status, method }) => status === 'paid' && method !== null && method !== 'balance')

function totalYuan(orders: ReadonlyArray<OrderRecord>): number {
  return orders.reduce((sum, { amount }) => sum + (amount ?? 0), 0)
}

function buildIssuedInvoices(): ReadonlyArray<InvoiceRequest> {
  const requests: InvoiceRequest[] = []
  let batch: OrderRecord[] = []
  const old = invoiceableOrders.filter(({ day }) => countDays({ from: day, to: billingToday }) - 1 > 84).sort((left, right) => left.day.localeCompare(right.day))
  function issue() {
    const index = requests.length
    const newest = batch.at(-1)
    if (!newest) return
    const daysAgo = Math.max(0, countDays({ from: newest.day, to: billingToday }) - 1 - 4 - index % 3)
    const issuedAt = instantOf(daysAgo, (612 + index * 37 % 300) * 60)
    requests.unshift({
      id: `issued-${index}`,
      status: 'issued',
      type: 'ordinary',
      title: sampleProfiles[0]?.title ?? '',
      taxId: sampleProfiles[0]?.taxId ?? '',
      email: 'alex@example.com',
      amountMinor: totalYuan(batch) * 100,
      orderRefs: batch.map(({ id }) => id),
      invoiceNumber: `2636${String(20260000 + index * 7919).padStart(16, '0')}`,
      hasDocument: true,
      reissueRequested: false,
      reason: null,
      revision: 3,
      createdAt: issuedAt,
      issuedAt,
    })
    batch = []
  }
  old.forEach((order, index) => {
    batch.push(order)
    if (totalYuan(batch) >= 200 && totalYuan(old.slice(index + 1)) >= 200) issue()
  })
  issue()
  return requests
}

export const issuedInvoices = buildIssuedInvoices()

export function buildInvoiceOverview(requests: ReadonlyArray<InvoiceRequest> = issuedInvoices, change: Partial<InvoiceOverview> = {}): InvoiceOverview {
  const active = requests.filter(({ status }) => !['withdrawn', 'rejected', 'voided'].includes(status))
  return {
    capabilities: { siteId: 'xm', types: ['ordinary', 'special'], specialRequiredFields: ['address', 'phone', 'bankName', 'bankAccount'], supportsReissue: true, supportsSendToEmail: true, supportsProfileRemoval: true },
    minimumMinor: 100_00,
    orders: invoiceableOrders.map(toInvoiceOrder).map((order) => {
      const request = active.find(({ orderRefs }) => orderRefs.includes(order.orderRef))
      return request ? { ...order, state: request.status === 'issued' || request.status === 'credit-noted' ? 'issued' as const : 'held' as const } : order
    }),
    profiles: sampleProfiles,
    defaults: { profileId: 'studio', email: 'alex@example.com', type: 'ordinary' },
    ...change,
  }
}

/** 今天刚提交的那一张，状态按画面要的来。 */
export function buildTodayInvoice(overview: InvoiceOverview, change: Partial<InvoiceRequest>): InvoiceRequest {
  const orders = overview.orders.filter(({ state }) => state === 'available')
  return {
    id: 'today',
    status: 'pending-review',
    type: 'ordinary',
    title: sampleProfiles[0]?.title ?? '',
    taxId: sampleProfiles[0]?.taxId ?? '',
    email: 'alex@example.com',
    amountMinor: orders.reduce((sum, { amountMinor }) => sum + amountMinor, 0),
    orderRefs: orders.map(({ orderRef }) => orderRef),
    invoiceNumber: '26362026122400004812',
    hasDocument: false,
    reissueRequested: false,
    reason: null,
    revision: 1,
    createdAt: instantOf(0, 1187 * 60),
    issuedAt: null,
    ...change,
  }
}

const usedRefs = new Set(issuedInvoices.flatMap(({ orderRefs }) => orderRefs))

export const sampleOrders: ReadonlyArray<OrderRecord> = rawOrders.map((order) => ({
  ...order,
  invoice: !invoiceableOrders.includes(order) ? 'none' : usedRefs.has(order.id) ? 'issued' : 'available',
}))

const planMethods: PlanOption['paymentMethods'] = [
  { id: 'alipay', label: '支付宝', mark: 'alipay' },
  { id: 'wechat', label: '微信支付', mark: 'wechat' },
  { id: 'balance', label: '余额', mark: 'balance' },
]

export function buildPlans(renewing: { validUntil: string; purchase: 'renew' | 'buy'; others: 'switch' | 'buy' } = { validUntil: '2027-01-23', purchase: 'buy', others: 'buy' }): ReadonlyArray<PlanOption> {
  return ([['套餐一', 39, 50], ['套餐二', 99, 140], ['套餐三', 199, 300]] as const).map(([title, price, quota]) => ({
    id: title,
    title,
    price,
    priceCurrency: 'CNY',
    periodLabel: '/ 月',
    quota: { resetPeriod: 'monthly', amount: quota },
    validUntil: title === '套餐二' ? renewing.validUntil : '2027-01-23',
    purchase: title === '套餐二' ? renewing.purchase : renewing.others,
    paymentMethods: planMethods,
  }))
}

export const activeSubscription: CurrentSubscription = {
  id: 'current',
  planTitle: '套餐二',
  endsOn: '2027-01-23',
  ended: false,
  quota: { resetPeriod: 'monthly', amount: 140 },
  usedAmount: 12.6,
}
