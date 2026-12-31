import assert from 'node:assert/strict'

// 设置里的充值、订阅、用量、订单发票接上真数据以后的样子。用的是假接口：不联网，不下真单。

/** 在页面里跑。只有正式入口认 window.xingmangUi，预览页不受影响。 */
function installFakeBridge() {
  if (!window.location.pathname.includes('/panels/host/')) return
  const setup = JSON.parse(window.name || '{}')
  const ok = (data) => ({ ok: true, data })
  const fail = (code, customerMessage) => ({ ok: false, error: { code, customerMessage, retryable: false } })
  const calls = []
  const listeners = { account: new Set(), billing: new Set(), payments: new Set(), invoice: new Set(), window: new Set(), storage: new Set() }
  const listen = (name) => (listener) => { listeners[name].add(listener); return () => listeners[name].delete(listener) }
  const emit = (name, event) => { for (const listener of [...listeners[name]]) listener(event) }
  const quiet = () => () => undefined
  const historyBlocked = () => ({
    ok: false,
    error: {
      code: 'BACKEND_GUARD_BLOCKED', retryable: false, historyReview: window.fakeHost.historyReview,
      customerMessage: '本机付款记录有损坏，原件已保留。请先到「订单发票」核对是否有已付款但未到账的订单。',
    },
  })
  let previousQuote = null
  let payment = setup.payment ? { statusRevision: 1, ...setup.payment } : null
  let folder = { sessionRevision: 1, state: 'ready', createdByDefault: false }
  // 模拟桥按发送顺序处理关窗和查询。客户连着点时，关窗的通知会在下一次查询途中才送达。
  const pendingDismissals = []
  const dismiss = (reply) => setup.deferDismissal
    ? new Promise((resolve) => pendingDismissals.push(() => resolve(reply())))
    : reply()
  let balance = 12.5
  let billingPreference = setup.billingPreference ?? 'subscription_first'
  let purchases = 0
  let orderNumber = 0
  const snapshot = () => ({ siteId: session.lease.siteId, quota: balance * 500_000, usedQuota: 0, quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 7, displayAmount: balance })
  const setPayment = (next) => {
    if (next && payment?.tradeNo === next.tradeNo && next.stage !== payment.stage && next.statusRevision === payment.statusRevision) {
      next = { ...next, statusRevision: payment.statusRevision + 1 }
    }
    payment = next
    emit('payments', { type: 'payment-changed', sessionRevision: 1, payment })
  }
  const newPayment = (change) => ({ tradeNo: `USR${orderNumber}`, stage: 'waiting', statusRevision: 1, methodType: 'alipay', methodName: '支付宝', payable: null, topupAmount: null, creditedUsd: null, planId: null, planTitle: null, createdAt: new Date().toISOString(), expiresAt: null, canReopen: true, acknowledged: false, ...change })
  const plan = { id: 3, title: '进阶套餐', subtitle: '', priceAmount: 10, currency: 'USD', durationUnit: 'month', durationValue: 1, customSeconds: 0, allowBalancePay: true, allowWalletOverflow: true, maxPurchasePerUser: 0, totalAmount: 10_000_000, upgradeGroup: '', downgradeGroup: '', quotaResetPeriod: 'monthly', quotaResetCustomSeconds: 0, supportedProviders: ['epay'] }
  const orders = [
    { id: 9, amount: 20, paidAmount: 18, tradeNo: 'USR900', paymentMethod: 'alipay', paymentProvider: 'epay', createdAt: '2026-12-20T03:00:00Z', completedAt: '2026-12-20T03:01:00Z', status: 'success' },
    { id: 8, amount: 50, paidAmount: 45, tradeNo: 'USR800', paymentMethod: 'wxpay', paymentProvider: 'epay', createdAt: '2026-12-18T03:00:00Z', completedAt: null, status: 'expired' },
  ]
  if (setup.historicalOrders) {
    orders[0] = { ...orders[0], paidAmount: 7.15, paidCurrency: 'USD' }
    orders[1] = { ...orders[1], paidCurrency: null }
  }
  const request = (index, change = {}) => ({ requestId: `req-${index}`, recordId: `r-${index}`, occurredAt: new Date(Date.now() - index * 60_000).toISOString(), sourceId: 'codex', origin: 'unmatched', conversationId: null, conversationTitle: null, keyName: null, model: 'gpt-demo', billing: { kind: 'balance' }, outcome: 'completed', amount: 0.5, inputTokens: 10, outputTokens: 20, cachedTokens: 0, imageCount: null, firstResponseMs: 100, durationMs: 1000, reasoningEffort: null, ...change })
  const usageRows = [request(0), request(1, { billing: { kind: 'unknown' } })]
  const usagePage = ({ page, pageSize, search }) => {
    const rows = search ? usageRows.filter((row) => row.requestId === search) : usageRows
    return { page, pageSize, total: rows.length, totalAmount: rows.length / 2, conversationCount: null, requestCount: rows.length, imageCount: 0, dayTotals: [], coveredFrom: null, requests: rows.slice((page - 1) * pageSize, page * pageSize) }
  }
  const profile = { id: 'p1', kind: 'business', title: '示例工作室', taxId: '91360200MA0000000X', email: 'demo@example.com', address: '', phone: '', bankName: '', bankAccount: '', revision: 1 }
  const overview = { capabilities: { siteId: 'xm', types: ['ordinary', 'special'], specialRequiredFields: ['address'], supportsReissue: false, supportsSendToEmail: false, supportsProfileRemoval: false }, minimumMinor: 1000, orders: [{ orderRef: 'o-9', kind: 'topup', state: 'available', planTitle: null, amountMinor: 1800, occurredAt: orders[0].createdAt, tradeNo: 'USR900', topupOrderId: 9 }], profiles: [profile], defaults: { profileId: 'p1', email: 'demo@example.com', type: 'ordinary' } }
  const invoiceRequest = (page) => ({ id: `page-${page}`, status: 'pending-review', type: 'ordinary', title: `第${page}页工作室`, taxId: '91360200MA0000000X', email: 'demo@example.com', amountMinor: 1800, orderRefs: ['o-9'], invoiceNumber: null, hasDocument: false, reissueRequested: false, reason: null, revision: 1, createdAt: `2026-12-1${page}T03:00:00Z`, issuedAt: null })
  let withdrawal = { ...invoiceRequest(1), id: 'request-23', revision: 7 }
  const record = (name, act) => async (...args) => {
    calls.push([name, ...args])
    if (setup.hold === name) {
      if (window.fakeHost.release) return fail('BACKEND_GUARD_BLOCKED', '上一笔操作还在处理')
      await new Promise((resolve) => { window.fakeHost.release = resolve })
      setup.hold = null
    }
    return act(...args)
  }
  const read = (name, act) => record(name, (...args) => {
    if (name === 'getBalance' && window.fakeHost.oldBalance) return window.fakeHost.oldBalance
    return window.fakeHost.offline
      ? { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: '暂时连不上服务', retryable: true } }
      : act(...args)
  })
  // 首页和登录不归这里管，没写的方法一律说不支持。
  const partly = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => fail('UNSUPPORTED', '当前版本尚未接入')) })
  const session = { authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, account: { userId: 7, username: '示例', displayName: '示例', group: 'default' }, restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' } }
  if (setup.accountMenu && setup.siteId === 'api') {
    session.lease.siteId = 'api'
    session.capabilities.accountKind = 'legacy'
  }
  const api = {
    account: partly({ getSession: async () => ok(session), subscribe: listen('account') }),
    chat: partly({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    window: { getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }), reportReady: async () => ok({ recorded: true }), restartApp: record('restartApp', async () => ok({ restarting: true })), subscribe: listen('window') },
    billing: {
      getCapabilities: async () => ok({ siteId: setup.siteId ?? 'xm', supportsTopup: true, supportsRedemption: true, supportsAffiliateTransfer: true, affiliateTransferFullBalanceOnly: false, supportsInvoicePortal: true, supportsSubscriptions: true, supportsSubscriptionPreference: true, supportsSubscriptionOnlinePayment: true, supportsSubscriptionBalancePurchase: true, supportedSubscriptionProviders: ['epay'] }),
      getBalance: read('getBalance', async () => {
        if (window.fakeHost.holdBalance) {
          await new Promise((resolve) => { window.fakeHost.finishBalance = resolve })
          return ok({ ...snapshot(), displayAmount: 1, quota: 500_000 })
        }
        if (setup.holdPaidBalance && payment?.stage === 'success') {
          await new Promise((resolve) => { window.fakeHost.showBalance = resolve })
        }
        return ok(snapshot())
      }),
      subscribe: listen('billing'),
      topup: {
        getTopupInfo: read('getTopupInfo', async () => ok({ onlineTopupEnabled: true, stripeTopupEnabled: false, creemTopupEnabled: false, waffoPancakeTopupEnabled: false, redemptionEnabled: true, paymentComplianceConfirmed: true, paymentComplianceTermsVersion: null, paymentMethods: [{ type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 3 }, { type: 'wxpay', displayName: 'wxpay', provider: 'epay', minTopup: 7 }], minTopup: 2, amountOptions: [20, 60], discounts: {}, ...window.fakeHost.offer })),
        quoteTopupAmount: record('quote', async ({ amount }) => {
          if (window.fakeHost.failQuote === amount) return fail('NETWORK_ERROR', '报价失败')
          if (setup.holdQuotes || window.fakeHost.holdQuotes) return new Promise((resolve) => {
            window.fakeHost.quotedAt = performance.now()
            window.fakeHost.quotes.push((payableAmount) => resolve(payableAmount === null ? fail('NETWORK_ERROR', '报价失败') : ok({ amount, payableAmount })))
          })
          return ok({ amount, payableAmount: setup.prices?.[amount] ?? window.fakeHost.price ?? amount * 0.9 })
        }),
        createTopupPayment: record('createTopup', async ({ amount, paymentMethod }) => {
          if (window.fakeHost.historyReview) return historyBlocked()
          await new Promise((resolve) => setTimeout(resolve, 80))
          if (setup.createFails) return fail('NETWORK_ERROR', '暂时连不上服务，请恢复连接后核对结果。')
          orderNumber += 1
          const changed = window.fakeHost.changedPrices?.[amount]
          if (changed) {
            if (payment?.confirmation && payment.acknowledged) previousQuote = payment
            const next = newPayment({
              kind: 'topup', stage: 'unconfirmed', topupAmount: amount, creditedUsd: amount,
              confirmation: { quoted: { amount: amount * 0.9, currency: 'CNY' } }, payable: { amount: changed, currency: 'CNY' },
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
              otherConfirmableTradeNos: previousQuote ? [previousQuote.tradeNo] : [],
            })
            orders.unshift({ ...orders[0], id: 9 + orderNumber, tradeNo: next.tradeNo, amount, paidAmount: changed, createdAt: next.createdAt, status: 'pending', completedAt: null })
            setPayment(next)
            return fail('BACKEND_GUARD_BLOCKED', '请先核对这笔订单')
          }
          const held = setup.confirmation ? { stage: 'unconfirmed', confirmation: setup.confirmation } : {}
          const method = window.fakeHost.offer?.paymentMethods?.find(({ type }) => type === paymentMethod)
          const chosen = method && { methodType: method.type, methodName: method.displayName }
          if (method?.provider === 'stripe') {
            setPayment(newPayment({ kind: 'topup', topupAmount: amount, ...chosen }))
            return ok({ opened: true, tradeNo: payment.tradeNo })
          }
          setPayment(newPayment({ kind: 'topup', ...chosen, payable: setup.orderPrice ?? { amount: window.fakeHost.price ?? amount * 0.9, currency: 'CNY' }, topupAmount: amount, creditedUsd: amount, ...(setup.gifts?.[amount] && { bonusUsd: setup.gifts[amount] }), ...held }))
          if (setup.confirmation) return fail('BACKEND_GUARD_BLOCKED', '请先核对这笔订单')
          return ok({ opened: true, tradeNo: payment.tradeNo })
        }),
        closePaymentWindow: record('closeWindow', async () => dismiss(() => {
          if (payment?.stage === 'waiting') setPayment({ ...payment, stage: 'confirming' })
          return ok({ closed: true })
        })),
        listTopupOrders: read('listOrders', async ({ page, pageSize, keyword }) => {
          if (setup.holdOrders) await new Promise((resolve) => { window.fakeHost.releaseOrders = resolve })
          if (setup.failOrders) return fail('NETWORK_ERROR', '暂时读不到充值记录')
          if (setup.emptyOrders) return ok({ page, pageSize, total: 0, orders: [] })
          if (keyword) return ok({ page, pageSize, total: 1, orders: [{ ...orders[0], id: 1, tradeNo: 'USR-OLD-1', paidAmount: 66 }].filter(({ tradeNo }) => tradeNo === keyword) })
          // 每次过桥都是独立快照。新建和改状态不能直接改动页面上一次读到的结果。
          return ok({ page, pageSize, total: setup.manyOrders ? 2001 : orders.length, orders: orders.map(order => ({ ...order })) })
        }),
        redeemTopupCode: record('redeem', async ({ code }) => {
          if (code !== 'GOOD') return fail('REDEMPTION_INVALID', '兑换码无效或已使用，请核对兑换记录。')
          balance += 5
          return ok({ quotaAdded: 2_500_000 })
        }),
      },
      subscription: {
        listPlans: read('listPlans', async () => ok(setup.twoPlans ? [plan, { ...plan, id: 4, title: '基础套餐', priceAmount: 5 }] : [plan])),
        getSelf: read('getSelf', async () => {
          if (purchases && setup.balanceRefresh === 'hold') {
            await new Promise((resolve) => { window.fakeHost.finishRefresh = resolve })
          }
          if (purchases && setup.balanceRefresh === 'fail') {
            window.fakeHost.refreshFailed = true
            return fail('NETWORK_ERROR', '暂时读不到订阅')
          }
          const records = Array.from({ length: setup.balanceRefresh === 'stale' ? 1 : purchases }, (_, index) => ({
            id: index + 1, planId: plan.id, planTitle: plan.title, status: 'active', amountTotal: plan.totalAmount, amountUsed: 0, endsAt: '2030-01-01T00:00:00Z',
          }))
          return ok({ state: records.length ? 'subscribed' : 'unsubscribed', billingPreference, activeSubscriptions: records, allSubscriptions: records })
        }),
        updateBillingPreference: record('updatePreference', async ({ preference }) => {
          if (window.fakeHost.offline) return fail('NETWORK_ERROR', '扣费顺序保存失败')
          billingPreference = preference
          if (setup.losePreferenceReply) {
            setup.losePreferenceReply = false
            window.fakeHost.offline = true
            return fail('NETWORK_ERROR', '扣费顺序保存结果未知')
          }
          if (setup.offlineAfterSave) window.fakeHost.offline = true
          return ok({ billingPreference })
        }),
        purchaseWithBalance: record('buyWithBalance', async () => {
          if (!setup.lostBalancePurchase) {
            if (setup.balanceRefresh) purchases += 1
            return ok({ purchased: true })
          }
          setPayment(newPayment({ tradeNo: `balance-${calls.length}`, kind: 'subscription', stage: 'review', methodType: 'balance', methodName: '余额', planId: 3, planTitle: plan.title, payable: { amount: 10, currency: 'USD' }, canReopen: false }))
          return fail('NETWORK_ERROR', '暂时连不上服务')
        }),
        createSubscriptionPayment: record('createSubscription', async () => { orderNumber += 1; setPayment(newPayment({ kind: 'subscription', planId: 3, planTitle: plan.title, payable: { amount: 10, currency: 'USD' } })); return ok({ opened: true, tradeNo: payment.tradeNo, expiresAt: null }) }),
      },
    },
    domains: {
      list: async () => ok({ ready: setup.domains ?? ['payments', 'usage', 'invoice'], failed: setup.failedDomains ?? [] }),
      forSession: () => ({
        settings: partly({ subscribe: quiet }),
        invites: {
          subscribe: quiet,
          getSummary: read('getInviteSummary', async () => ok({
            accountName: '示例', balance, code: null, qr: null, rebatePercent: null, invitedCount: 2,
            availableReward: 3.129, totalReward: 4, transferAllOnly: true, records: null, joinedSinceLastVisit: false,
          })),
        },
        storage: {
          subscribe: listen('storage'),
          getState: async () => {
            const initial = folder
            if (setup.holdFolder) await new Promise((resolve) => { window.fakeHost.finishFolderRead = resolve })
            return ok(initial)
          },
        },
        payments: {
          getCurrent: async () => {
            if (window.fakeHost.historyReview && (!payment || payment.acknowledged)) return historyBlocked()
            if (setup.lockPaymentFile && !window.fakeHost.paymentFileReleased) {
              return { ok: false, error: { code: 'BACKEND_GUARD_BLOCKED', customerMessage: '暂时读不到付款记录，请稍后重试。', retryable: true } }
            }
            if (pendingDismissals.length > 0) {
              setup.deferDismissal = false
              await Promise.resolve()
              for (const answer of pendingDismissals.splice(0)) answer()
              await Promise.resolve()
            }
            if (window.fakeHost.holdPrevious) {
              window.fakeHost.holdPrevious = false
              await new Promise((resolve) => { window.fakeHost.finishPrevious = resolve })
            }
            return ok(payment)
          },
          check: record('check', async ({ tradeNo }) => {
            const stage = setup.expireSecondQuote && tradeNo === 'USR2' ? 'expired' : setup.checkEnds
            if (!stage) return ok(payment)
            const latest = { ...payment, stage, statusRevision: payment.statusRevision + 1, canReopen: false, confirmation: undefined }
            await Promise.resolve()
            setPayment(latest)
            await Promise.resolve()
            return ok(latest)
          }),
          reopen: record('reopen', async ({ tradeNo, confirm }) => {
            if (previousQuote && previousQuote.tradeNo === tradeNo && !confirm) {
              const selected = previousQuote
              previousQuote = payment
              setPayment({ ...selected, otherConfirmableTradeNos: [previousQuote.tradeNo] })
            }
            if (tradeNo !== payment?.tradeNo) return fail('INVALID_INPUT', '订单已变')
            if (payment.confirmation && confirm !== true) return ok(payment)
            if (setup.expireOnConfirm && confirm) {
              setPayment({ ...payment, stage: 'expired', canReopen: false, confirmation: undefined })
              return ok(payment)
            }
            setPayment({ ...payment, stage: 'waiting', acknowledged: false, confirmation: undefined })
            return ok(payment)
          }),
          acknowledge: record('acknowledge', async ({ historyReview, tradeNo, stage, statusRevision }) => dismiss(async () => {
            if (historyReview !== undefined) {
              if (historyReview !== window.fakeHost.historyReview) return fail('BACKEND_GUARD_BLOCKED', '上一笔付款状态已变化，请先查看那一单。')
              window.fakeHost.historyReview = null
              return ok({ acknowledged: true })
            }
            if (setup.checkEnds || stage === 'expired') await Promise.resolve()
            if (tradeNo !== payment?.tradeNo || stage !== payment.stage || statusRevision !== payment.statusRevision) return fail('BACKEND_GUARD_BLOCKED', '订单已变')
            if (setup.afterAcknowledgement?.length) {
              setPayment(newPayment(setup.afterAcknowledgement.shift()))
            } else if (previousQuote && stage === 'expired') {
              const restored = { ...previousQuote, statusRevision: statusRevision + 1 }
              previousQuote = null
              setPayment(restored)
            } else setPayment(['success', 'failed', 'expired'].includes(payment.stage) ? null : { ...payment, acknowledged: true })
            return ok({ acknowledged: true })
          })),
          subscribe: listen('payments'),
        },
        announcements: partly({
          getSnapshot: async () => ok({ loaded: true, items: [], unreadCount: 1, popupId: 'sale' }),
          open: async () => ok({ announcement: { id: 'sale', kind: 'recharge', title: '充值活动', preview: '', publishedAt: null, endsAt: null, unread: true, muted: false }, sections: [{ title: null, text: '活动进行中' }], image: null }),
          subscribe: quiet,
        }),
        usage: {
          getOverview: async () => ok({ capabilities: { siteId: 'xm', currency: 'USD', supportsConversations: setup.supportsConversations ?? false }, earliestDay: '2026-11-01', totalAmount: 1, daily: [], hourly: null, bySource: [{ sourceId: 'codex', amount: 1 }], byModel: [{ model: 'gpt-demo', sourceId: 'codex', amount: 1 }], coveredFrom: null }),
          listRequests: record('listRequests', async (query) => {
            if (query.page === setup.holdUsagePage) await new Promise((resolve) => { window.fakeHost.releaseUsage = resolve })
            return ok(usagePage(query))
          }),
          listConversations: async () => setup.supportsConversations ? ok({ conversations: [], total: 0 }) : fail('UNSUPPORTED', '不支持'),
          exportRecords: record('export', async () => ok({ saved: true, fileName: '用量明细.csv', rowCount: 2 })),
          subscribe: quiet,
        },
        invoice: {
          getOverview: async () => {
            const answer = structuredClone(overview)
            if (setup.failFirstOverview && window.fakeHost.overviewReads === undefined) return fail('NETWORK_ERROR', '暂时连不上服务')
            if (setup.slowOverview && !window.fakeHost.releaseOverview) await new Promise((resolve) => { window.fakeHost.releaseOverview = resolve })
            return ok(answer)
          },
          listRequests: record('listInvoices', async ({ cursor } = {}) => {
            if (!setup.invoicePages) return ok({ requests: [], nextCursor: null })
            if (setup.invoicePages === 'withdraw') return ok({ requests: [withdrawal], nextCursor: null })
            const page = Number(cursor ?? 1)
            if (page === 3 && setup.invoicePages !== 'issued') await new Promise((resolve) => { window.fakeHost.releasePage = resolve })
            return ok({ requests: [{ ...invoiceRequest(page), ...(setup.invoicePages === 'issued' ? { orderRefs: [page === 3 ? 'o-9' : `other-${page}`] } : {}) }], nextCursor: page < 3 ? String(page + 1) : null })
          }),
          updateDefaults: record('updateDefaults', async (change) => { overview.defaults = { ...overview.defaults, ...change }; return ok(overview.defaults) }),
          saveProfile: record('saveProfile', async ({ title }) => {
            overview.profiles[0] = { ...profile, title, revision: profile.revision + 1 }
            return ok(overview.profiles[0])
          }),
          submitRequest: record('submit', async () => fail('RESULT_UNKNOWN', '未收到结果')),
          withdrawRequest: record('withdraw', async () => {
            withdrawal = { ...withdrawal, status: 'withdrawn', revision: withdrawal.revision + 1 }
            return ok(withdrawal)
          }),
          subscribe: listen('invoice'),
        },
      }),
    },
  }
  if (setup.invoicePages === 'issued') overview.orders[0].state = 'issued'
  window.xingmangUi = api
  window.fakeHost = { calls, session, orders, overview, quotes: [], offer: setup.offer, emitAccount: (event) => emit('account', event), settleEarlier: () => { orders[1].status = 'success'; orders[1].completedAt = '2026-12-18T03:01:00Z'; emit('billing', { type: 'balance-changed', sessionRevision: 1, balance: snapshot() }) }, emitInvoices: () => emit('invoice', { type: 'invoices-changed', sessionRevision: 1 }), setQuietly: (value) => { payment = value }, setPayment: (change) => { if (change.stage === 'success') balance += payment.creditedUsd ?? 0; setPayment({ ...payment, ...change }) } }
  window.fakeHost.historyReview = setup.historyReview
  window.fakeHost.usageRows = usageRows
  window.fakeHost.changedPrices = setup.changedPrices
  window.fakeHost.setFolder = (state) => {
    folder = { ...folder, state }
    emit('storage', { type: 'storage-changed', sessionRevision: 1, snapshot: folder })
  }
  window.fakeHost.requestUsage = () => emit('window', { type: 'page-requested', page: 'usage', source: 'notification' })
  window.fakeHost.reportSubscription = () => emit('billing', {
    type: 'subscription-changed', sessionRevision: 1,
    subscription: { state: 'subscribed', activeSubscriptions: [{ status: 'active', endsAt: new Date(Date.now() + 86_400_000).toISOString() }] },
  })
}

export default function register({ check, open, visit }) {
  let installed = false

  async function openHost(page, setup = {}) {
    if (!installed) {
      await page.addInitScript(installFakeBridge)
      installed = true
    }
    await open('首页5_消息')
    await visit(page, '/xingmang/panels/host/index.html', '.composer', () => page.evaluate((value) => { window.name = value }, JSON.stringify(setup)))
  }
  const called = (page, name) => page.evaluate((wanted) => window.fakeHost.calls.filter(([other]) => other === wanted).map(([, ...args]) => args), name)
  const push = (page, change) => page.evaluate((value) => window.fakeHost.setPayment(value), change)
  const settings = (page) => page.getByRole('dialog', { name: '设置' })
  const payDialog = (page) => page.getByRole('dialog', { name: '支付' })
  async function openRecharge(page, setup) {
    await openHost(page, setup)
    await page.getByRole('button', { name: /充值/ }).first().click()
    await settings(page).waitFor()
  }

  const tier = (page, name) => settings(page).getByRole('button', { name, exact: true })
  /** 充值档位按到账多少找：应付是报价来了才写的，名字会变。 */
  const option = (page, credited) => settings(page).locator('.recharge-amounts > button').filter({ hasText: new RegExp(`到账 ${credited.replace('$', '\\$')}(?![\\d,.])`) })
  const answerQuote = async (page, price) => {
    await page.waitForFunction(() => window.fakeHost.quotes.length > 0)
    await page.evaluate((value) => window.fakeHost.quotes.shift()(value), price)
  }

  for (const siteId of ['xm', 'api']) {
    check(`the collapsed account menu opens recharge without paying on ${siteId}`, async (page) => {
      await openHost(page, { siteId, accountMenu: true })
      await page.locator('.xm-wallet').getByText('$12.50').waitFor()
      await page.setViewportSize({ width: 960, height: 560 })
      const avatar = page.locator('.xm-sidebar.collapsed .xm-nav-item.account')
      await avatar.press('Enter')
      const recharge = page.getByRole('menuitem', { name: /余额充值/ })
      await recharge.waitFor()
      assert.match(await recharge.innerText(), /\$12\.50/)
      await recharge.press('Enter')
      await settings(page).locator('#recharge-amount').waitFor()
      assert.equal(await settings(page).count(), 1)
      assert.deepEqual(await called(page, 'createTopup'), [])
      assert.deepEqual(await called(page, 'getInviteSummary'), [])
    })
  }

  check('the account menu reuses a known subscription without opening billing', async (page) => {
    await openHost(page)
    await page.locator('.xm-wallet').getByText('$12.50').waitFor()
    await page.evaluate(() => window.fakeHost.reportSubscription())
    await page.locator('.xm-nav-item.account').click()
    const row = page.getByRole('menuitem', { name: /订阅套餐/ })
    await row.waitFor()
    assert.match(await row.innerText(), /已订阅/)
    assert.deepEqual(await called(page, 'getSelf'), [])
  })

  check('the account menu only shows rewards after the customer has opened invitations', async (page) => {
    await openHost(page, { domains: ['payments', 'invites'] })
    const avatar = page.locator('.xm-nav-item.account')
    const row = page.getByRole('menuitem', { name: /邀请好友/ })
    await avatar.click()
    await row.waitFor()
    assert.doesNotMatch(await row.innerText(), /返利/)
    assert.deepEqual(await called(page, 'getInviteSummary'), [])
    await row.click()
    await page.locator('.invite-available').getByText('$3.12').waitFor()
    const reads = await called(page, 'getInviteSummary')
    await avatar.click()
    await row.waitFor()
    assert.match(await row.innerText(), /可用返利 \$3\.12/)
    assert.deepEqual(await called(page, 'getInviteSummary'), reads)
  })

  check('settings searches locate the current recharge controls without changing the tier or paying', async (page) => {
    await openHost(page)
    await page.keyboard.press('Control+k')
    const search = page.getByRole('combobox')
    await search.fill('充值金额')
    assert.equal(await page.getByRole('option').filter({ hasText: '充值金额' }).count(), 1)
    await search.press('Enter')
    const dialog = settings(page)
    await dialog.locator('#recharge-amount.xm-setting-hit').waitFor()
    const chosen = option(page, '$60')
    await chosen.click()
    const method = dialog.getByRole('radio', { name: /微信支付/ })
    await method.click()
    await dialog.locator('.purchase-pay button').filter({ hasText: '立即支付' }).waitFor()
    const input = dialog.getByPlaceholder('搜索设置')
    for (const [query, selector] of [
      ['自定义金额', '.recharge-amounts .other'],
      ['支付方式', '#purchase-method'],
      ['使用充值码', '.xm-settings-header button'],
      ['当前余额', '.purchase-pay'],
      ['充值后余额', '.purchase-pay'],
      ['立即支付', '.purchase-pay'],
      ['充值记录', '.rec-section'],
    ]) {
      await input.fill(query)
      await input.press('Enter')
      await dialog.locator(selector + '.xm-setting-hit').filter({ hasText: query }).waitFor()
      assert.equal(await chosen.getAttribute('aria-pressed'), 'true', query)
      assert.equal(await method.getAttribute('aria-checked'), 'true', query)
    }
    await dialog.getByRole('button', { name: '自定义金额' }).click()
    const amount = dialog.getByRole('textbox', { name: '自定义金额' })
    await amount.fill('37')
    await input.fill('自定义金额')
    await input.press('Enter')
    await dialog.locator('.recharge-custom.xm-setting-hit input[aria-label="自定义金额"]').waitFor()
    assert.equal(await amount.inputValue(), '37')
    assert.equal(await method.getAttribute('aria-checked'), 'true')
    assert.equal(await page.getByRole('dialog').count(), 1)
    assert.deepEqual(await called(page, 'createTopup'), [])
    assert.deepEqual(await called(page, 'redeem'), [])
  })

  check('recharge presets are serial, cached and independent of the current selection', async (page) => {
    await openRecharge(page, { holdQuotes: true, offer: { discounts: { 60: 0.8 } } })
    await page.setViewportSize({ width: 960, height: 560 })
    await option(page, '$60').waitFor()
    assert.deepEqual(await called(page, 'quote'), [[{ amount: 20 }]])
    await option(page, '$60').click()
    const panel = settings(page).locator('.purchase-pay')
    // 充值后余额是滚到新数的，等它停下来再量。
    await panel.getByText('$72.50').waitFor()
    assert.match(await panel.innerText(), /充值[\s\S]*\$48\.00[\s\S]*赠送[\s\S]*\+\$12\.00[\s\S]*\$72\.50[\s\S]*正在获取金额/)
    const before = await panel.locator('button').boundingBox()
    await answerQuote(page, 18)
    await page.waitForFunction(() => window.fakeHost.quotes.length > 0)
    assert.equal(await panel.getByText('正在获取金额').count(), 1)
    assert.match(await option(page, '$20').innerText(), /¥18/)
    await answerQuote(page, 54)
    await tier(page, '立即支付 ¥54').waitFor()
    assert.match(await option(page, '$60').innerText(), /¥54[\s\S]*到账 \$60[\s\S]*送 \$12/)
    assert.deepEqual(await panel.locator('button').boundingBox(), before)
    await option(page, '$20').click()
    assert.equal(await tier(page, '立即支付 ¥18').isEnabled(), true)
    assert.doesNotMatch(await panel.innerText(), /送/)
    await option(page, '$60').click()
    assert.equal(await tier(page, '立即支付 ¥54').isEnabled(), true)
    assert.deepEqual(await called(page, 'quote'), [[{ amount: 20 }], [{ amount: 60 }]])
  })

  check('coming back to recharge shows the prices read before while each one is checked again', async (page) => {
    await openRecharge(page, { holdQuotes: true })
    const section = (name) => settings(page).locator('.xm-settings-nav').getByRole('button', { name, exact: true }).click()
    await answerQuote(page, 18)
    await answerQuote(page, 54)
    await option(page, '$60').getByText('¥54').waitFor()

    // 去看别的页再回来：一份新报价都还没到，数字已经在了。
    await section('用量明细')
    await settings(page).getByRole('heading', { name: '用量明细' }).waitFor()
    await section('余额充值')
    await page.waitForFunction(() => window.fakeHost.quotes.length === 1)
    assert.match(await option(page, '$20').innerText(), /¥18/)
    assert.match(await option(page, '$60').innerText(), /¥54/)
    assert.equal(await settings(page).locator('.recharge-price-loading').count(), 0)
    // 核对回来变了就换成新的；这次没读到，照旧显示上次的，付款前还会再核一次。
    await answerQuote(page, 19)
    await option(page, '$20').getByText('¥19').waitFor()
    await answerQuote(page, null)
    await option(page, '$60').click()
    await page.waitForFunction(() => window.fakeHost.quotes.length === 1)
    assert.match(await option(page, '$60').innerText(), /¥54/)
    assert.equal(await tier(page, '立即支付 ¥54').isEnabled(), true)
    await answerQuote(page, 55)
    await tier(page, '立即支付 ¥55').waitFor()

    // 关掉设置再打开也一样；档位或活动变过了就从头读，不拿旧的充数。
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    await page.getByRole('button', { name: /充值/ }).first().click()
    await option(page, '$60').getByText('¥55').waitFor()
    await page.evaluate(() => { window.fakeHost.offer = { discounts: { 60: 0.8 } } })
    await section('用量明细')
    await settings(page).getByRole('heading', { name: '用量明细' }).waitFor()
    await section('余额充值')
    await option(page, '$60').getByText('送 $12').waitFor()
    assert.equal(await settings(page).locator('.recharge-price-loading').count(), 2)
  })

  async function reopenRecharge(page) {
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    await page.getByRole('button', { name: /充值/ }).first().click()
    await settings(page).waitFor()
  }

  for (const siteId of ['xm', 'api']) {
    for (const key of ['Space', 'mouse']) {
      check(`recharge rejects a price change during a held ${key} press on ${siteId}`, async (page) => {
        await openRecharge(page, { siteId, offer: { amountOptions: [20], creditMultiplier: 1 } })
        await option(page, '$20').getByText('¥18').waitFor()
        await page.evaluate(() => { window.fakeHost.holdQuotes = true })
        await reopenRecharge(page)
        await option(page, '$20').click()
        const button = tier(page, '立即支付 ¥18')
        assert.match(await settings(page).locator('.purchase-pay').innerText(), /上次报价/)
        if (key === 'mouse') {
          await button.hover()
          await page.mouse.down()
        } else {
          await button.focus()
          await page.keyboard.down(key)
        }
        await page.evaluate(() => {
          window.fakeHost.price = 19
          window.fakeHost.holdQuotes = false
        })
        await answerQuote(page, 19)
        await tier(page, '立即支付 ¥19').waitFor()
        assert.doesNotMatch(await settings(page).locator('.purchase-pay').innerText(), /上次报价/)
        if (key === 'mouse') await page.mouse.up()
        else await page.keyboard.up(key)
        await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'createTopup') || document.body.innerText.includes('应付金额已变'))
        assert.deepEqual(await called(page, 'createTopup'), [])
        await page.getByText(/应付金额已变.*核对/).waitFor()
        await tier(page, '立即支付 ¥19').click()
        await payDialog(page).waitFor()
        assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
      })
    }

    check(`recharge only quotes a retyped custom amount on Enter on ${siteId}`, async (page) => {
      await openRecharge(page, { siteId, offer: { amountOptions: [], creditMultiplier: 1 } })
      const input = settings(page).getByRole('textbox', { name: '自定义金额' })
      await tier(page, '自定义金额').click()
      await input.fill('40')
      await tier(page, '立即支付 ¥36').waitFor()
      await reopenRecharge(page)
      await tier(page, '自定义金额').click()
      await page.evaluate(() => { window.fakeHost.holdQuotes = true })
      await input.fill('40')
      await input.press('Enter')
      await answerQuote(page, 36)
      await tier(page, '立即支付 ¥36').waitFor()
      assert.deepEqual(await called(page, 'createTopup'), [])
      assert.deepEqual(await called(page, 'quote'), [[{ amount: 40 }], [{ amount: 40 }]])
      await tier(page, '立即支付 ¥36').click()
      await answerQuote(page, 36)
      await payDialog(page).waitFor()
      assert.equal((await called(page, 'createTopup')).length, 1)
    })
  }

  check('recharge marks a failed cached quote as old and allows a price-only retry', async (page) => {
    await openRecharge(page, { offer: { amountOptions: [20] } })
    await option(page, '$20').getByText('¥18').waitFor()
    await page.evaluate(() => { window.fakeHost.failQuote = 20 })
    await reopenRecharge(page)
    await option(page, '$20').click()
    await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'quote').length === 3)
    const panel = settings(page).locator('.purchase-pay')
    assert.match(await panel.innerText(), /上次报价[\s\S]*¥18/)
    assert.doesNotMatch(await panel.innerText(), /立即支付/)
    assert.match(await option(page, '$20').getAttribute('aria-label'), /上次报价 ¥18/)
    await tier(page, '重新获取金额').click()
    await tier(page, '重新获取金额').waitFor()
    assert.match(await panel.innerText(), /上次报价[\s\S]*¥18/)
    await page.evaluate(() => {
      window.fakeHost.failQuote = null
      window.fakeHost.price = 19
    })
    await tier(page, '重新获取金额').click()
    await tier(page, '立即支付 ¥19').waitFor()
    assert.doesNotMatch(await panel.innerText(), /上次报价/)
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('recharge ignores a mouse press that started before the first quote was available', async (page) => {
    await openRecharge(page, { offer: { amountOptions: [20] }, holdQuotes: true })
    await option(page, '$20').click()
    await tier(page, '正在获取金额').hover()
    await page.mouse.down()
    await answerQuote(page, 18)
    await tier(page, '立即支付 ¥18').waitFor()
    await page.mouse.up()
    await page.waitForFunction(() => window.fakeHost.quotes.length || document.body.innerText.includes('应付金额已变'))
    assert.deepEqual(await called(page, 'quote'), [[{ amount: 20 }]])
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('recharge discards a changed price even if reloading the offer fails', async (page) => {
    await openRecharge(page, { offer: { amountOptions: [20] } })
    await option(page, '$20').click()
    await page.evaluate(() => {
      window.fakeHost.price = 19
      window.xingmangUi.billing.topup.getTopupInfo = async () => ({ ok: false, error: { code: 'NETWORK_ERROR', customerMessage: '读取失败', retryable: true } })
    })
    await tier(page, '立即支付 ¥18').click()
    await page.getByText(/暂时无法核对充值金额/).waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [])
    assert.doesNotMatch(await settings(page).locator('.topup').innerText(), /¥18/)
    assert.equal(await tier(page, '重新获取金额').isEnabled(), true)
  })

  check('the smallest window shows the whole title, every tier and where the recharge records start', async (page) => {
    await openRecharge(page, { offer: { amountOptions: [10, 20, 30, 40, 60, 70, 80], discounts: { 30: 0.8, 80: 0.8 } } })
    await option(page, '$80').getByText('¥72').waitFor()
    await option(page, '$80').click()
    await page.setViewportSize({ width: 960, height: 560 })
    await settings(page).evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const seen = await settings(page).evaluate((dialog) => {
      const view = dialog.querySelector('.recharge-amounts').closest('.xm-scroll-view')
      const frame = view.getBoundingClientRect()
      const title = dialog.querySelector('.xm-settings-header h1')
      const words = document.createRange()
      words.selectNodeContents(title)
      const { left, right, top, bottom } = words.getBoundingClientRect()
      const middle = (top + bottom) / 2
      const records = [...dialog.querySelectorAll('.rec-section > b')].find((item) => item.textContent === '充值记录')
      return {
        titleOnTop: [left + 2, right - 2].every((x) => title.contains(document.elementFromPoint(x, middle))),
        records: records.getBoundingClientRect().bottom <= frame.bottom,
        scrolled: view.scrollTop,
        sideways: view.scrollWidth - view.clientWidth,
        clipped: [...dialog.querySelectorAll('.recharge-amounts > button')].filter((item) => item.scrollHeight > item.clientHeight + 1).length,
      }
    })
    assert.deepEqual(seen, { titleOnTop: true, records: true, scrolled: 0, sideways: 0, clipped: 0 })
  })

  check('recharge keeps the entire records heading visible with large text and window scaling', async (page) => {
    await openRecharge(page, { offer: { amountOptions: [10, 20, 30, 40, 60, 70, 80], discounts: { 30: 0.8, 80: 0.8 } } })
    await option(page, '$80').getByText('¥72').waitFor()
    await option(page, '$80').click()
    // 960×560 的内容区，自动缩放为 0.9，应用内选 125% 时是 1.125。
    for (const [width, height] of [[1067, 622], [960, 560], [853, 498]]) {
      await page.setViewportSize({ width, height })
      const seen = await settings(page).evaluate(async (dialog) => {
        document.documentElement.dataset.largeText = 'true'
        await document.fonts.ready
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const heading = [...dialog.querySelectorAll('.rec-section > b')].find((item) => item.textContent === '充值记录')
        const view = heading.closest('.xm-scroll-view')
        const frame = view.getBoundingClientRect()
        const words = document.createRange()
        words.selectNodeContents(heading)
        const box = words.getBoundingClientRect()
        const pay = dialog.querySelector('.purchase-bill button').getBoundingClientRect()
        return {
          records: box.top >= frame.top && box.bottom <= frame.bottom && box.width > 0 && heading.getBoundingClientRect().bottom <= frame.bottom,
          pay: pay.top >= frame.top && pay.bottom <= frame.bottom,
          scrolled: view.scrollTop,
          sideways: view.scrollWidth - view.clientWidth,
        }
      })
      assert.deepEqual(seen, { records: true, pay: true, scrolled: 0, sideways: 0 }, `${width}×${height}`)
    }
  })

  check('recharge keeps the payment details visible while scrolling through many tiers', async (page) => {
    await openRecharge(page, { offer: { amountOptions: [10, 20, 60, 110, 500, 1000, 7500, 99000, 100000, 120000, 150000, 180000], discounts: { 20: 0.8, 99000: 0.8 } } })
    await page.setViewportSize({ width: 960, height: 560 })
    const panel = settings(page).locator('.purchase-pay')
    for (const name of ['$20', '$180,000']) {
      await option(page, name).click()
      await panel.getByRole('button', { name: /立即支付 ¥/ }).waitFor()
      const visible = await panel.evaluate((element) => {
        const header = document.querySelector('.xm-settings-header').getBoundingClientRect()
        const view = element.closest('.xm-scroll-view').getBoundingClientRect()
        const { top, bottom } = element.getBoundingClientRect()
        return top >= header.bottom && bottom <= view.bottom && element.scrollWidth <= element.clientWidth
      })
      assert.ok(visible, name)
    }
  })

  for (const [width, height, large] of [[960, 560, false], [853, 498, true]]) {
    check('long recharge prices keep both ends clickable on their own tier at ' + width, async (page) => {
      const offer = { amountOptions: [10, 20, 50, 100, 200, 500, 1000, 2000, 5000], creditMultiplier: 1 }
      const price = { amount: 1023.45, currency: 'CNY' }
      await openRecharge(page, { siteId: 'api', offer, prices: { 1000: price.amount }, orderPrice: price })
      await page.setViewportSize({ width, height })
      const card = option(page, '$1,000')
      const amount = card.locator('b')
      await card.getByText('¥1,023.45', { exact: true }).waitFor()
      await page.evaluate(async (large) => {
        document.documentElement.dataset.largeText = String(large)
        await document.fonts.ready
      }, large)
      await card.evaluate((button) => button.scrollIntoView({ block: 'center' }))
      // 点真的数字，不点卡片中心。字伸进相邻的卡片时，末位会选中另一档。
      for (const end of ['first', 'last']) {
        if (end === 'last') await option(page, '$2,000').click()
        assert.equal(await card.getAttribute('aria-pressed'), 'false')
        const point = await amount.evaluate((element, end) => {
          const text = element.firstChild
          const offset = end === 'first' ? 1 : text.length - 1
          const range = document.createRange()
          range.setStart(text, offset)
          range.setEnd(text, offset + 1)
          const box = range.getBoundingClientRect()
          return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
        }, end)
        await page.mouse.click(point.x, point.y)
        assert.equal(await card.getAttribute('aria-pressed'), 'true', end)
      }
      assert.deepEqual(await called(page, 'createTopup'), [])
      const pay = tier(page, '立即支付 ¥1,023.45')
      for (const element of [amount, pay]) {
        assert.ok(await element.evaluate((node) => {
          const box = node.closest('button').getBoundingClientRect()
          const range = document.createRange()
          range.selectNodeContents(node)
          const text = range.getBoundingClientRect()
          return text.left >= box.left && text.right <= box.right && text.top >= box.top && text.bottom <= box.bottom
        }), await element.innerText())
      }
      await pay.click()
      await payDialog(page).waitFor()
      assert.match(await payDialog(page).innerText(), /¥1,023\.45[\s\S]*预计到账 \$1,000\.00/)
      assert.deepEqual((await called(page, 'quote')).at(-1), [{ amount: 1000 }])
      assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 1000, paymentMethod: 'alipay' }]])
    })
  }

  check('large recharge tiers leave separate space for the gift, price and credit', async (page) => {
    const offer = { amountOptions: [99999, 180000, 1000000], creditMultiplier: 1.2 }
    await openRecharge(page, { siteId: 'api', offer, prices: { 99999: 102343.98, 180000: 184222.8, 1000000: 1023456.78 } })
    await page.setViewportSize({ width: 960, height: 560 })
    await settings(page).getByText('¥1,023,456.78', { exact: true }).waitFor()
    const overlaps = await settings(page).locator('.recharge-amounts > button[aria-pressed]').evaluateAll(async (cards) => {
      document.documentElement.dataset.largeText = 'true'
      await document.fonts.ready
      return cards.filter((card) => {
        const range = document.createRange()
        const lines = [...card.children].map((item) => {
          range.selectNodeContents(item)
          return range.getBoundingClientRect()
        }).sort((a, b) => a.top - b.top)
        const bounds = card.getBoundingClientRect()
        return lines.some((line, index) => line.left < bounds.left || line.right > bounds.right
          || line.top < (lines[index - 1]?.bottom ?? bounds.top) || line.bottom > bounds.bottom)
      }).map((card) => card.innerText)
    })
    assert.deepEqual(overlaps, [])
  })

  check('recharge waits for a fresh price and keeps a changed amount for a new click', async (page) => {
    await openRecharge(page)
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').waitFor()
    await page.evaluate(() => { window.fakeHost.price = 19 })
    await tier(page, '立即支付 ¥18').dblclick()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'createTopup') || document.body.innerText.includes('立即支付 ¥19'))
    assert.deepEqual(await called(page, 'createTopup'), [])
    await page.getByText(/应付金额已变/).waitFor()
    await tier(page, '立即支付 ¥19').click()
    await payDialog(page).waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
    assert.equal((await called(page, 'quote')).filter(([{ amount }]) => amount === 20).length, 3)
  })

  check('recharge offers the method priced on its own page without borrowing the listed price', async (page) => {
    const paymentMethods = [
      { type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 3 }, { type: 'wxpay', displayName: 'wxpay', provider: 'epay', minTopup: 7 },
      { type: 'stripe', displayName: 'Stripe', provider: 'stripe', minTopup: 30 },
    ]
    await openRecharge(page, { offer: { stripeTopupEnabled: true, paymentMethods, discounts: { 60: 0.8 } } })
    await option(page, '$60').click()
    await tier(page, '立即支付 ¥54').waitFor()
    assert.equal(await settings(page).getByText('金额在付款页显示').count(), 0)
    await settings(page).getByRole('radio', { name: '国际支付' }).click()
    const panel = settings(page).locator('.purchase-pay')
    await panel.getByText('以付款页为准').first().waitFor()
    await settings(page).getByText('金额在付款页显示，确认后才扣款').waitFor()
    assert.doesNotMatch(await settings(page).locator('.recharge-amounts').innerText(), /¥|到账|送/)
    assert.doesNotMatch(await panel.innerText(), /¥|赠送/)
    const quoted = (await called(page, 'quote')).length
    await page.evaluate(() => { window.fakeHost.failQuote = 60 })
    await tier(page, '去付款页确认').dblclick()
    await payDialog(page).waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 60, paymentMethod: 'stripe' }]])
    assert.equal((await called(page, 'quote')).length, quoted)
    await payDialog(page).getByRole('heading', { name: '等待国际支付付款' }).waitFor()
    assert.match(await payDialog(page).innerText(), /以付款页为准/)
    assert.doesNotMatch(await payDialog(page).innerText(), /¥|\$|支付宝/)
  })

  // 两种方式的名字撞在一起时，按钮、付款弹窗和交出去的渠道都得是同一种。
  for (const [title, methods, wanted] of [
    ['a code that only looks like Stripe', [['alipay', '支付宝', 'epay'], ['Stripe', 'Stripe', 'epay'], ['stripe', 'Stripe', 'stripe']], [['alipay', '支付宝'], ['Stripe', 'Stripe'], ['stripe', '国际支付']]],
    ['two methods of one name', [['alipay_direct', '支付宝', 'epay'], ['alipay', 'alipay', 'epay']], [['alipay_direct', '支付宝 1'], ['alipay', '支付宝 2']]],
    ['two methods of one name the other way round', [['alipay', 'alipay', 'epay'], ['alipay_direct', '支付宝', 'epay']], [['alipay', '支付宝 1'], ['alipay_direct', '支付宝 2']]],
    ['an ordinary method named like Stripe', [['card', '国际\u200b支付', 'epay'], ['stripe', 'Stripe', 'stripe']], [['card', '其他付款方式'], ['stripe', '国际支付']]],
    ['an ordinary method named like Stripe after it', [['stripe', 'Stripe', 'stripe'], ['card', '国际支付', 'epay']], [['card', '其他付款方式'], ['stripe', '国际支付']]],
    ['Stripe named like another method', [['alipay', '支付宝', 'epay'], ['stripe', '支付宝', 'stripe']], [['alipay', '支付宝'], ['stripe', '国际支付']]],
  ]) {
    check(`recharge orders through the method on the button with ${title}`, async (page) => {
      const paymentMethods = methods.map(([type, displayName, provider]) => ({ type, displayName, provider, minTopup: 1 }))
      for (const [type, label] of wanted) {
        await openRecharge(page, { offer: { stripeTopupEnabled: true, paymentMethods } })
        await option(page, '$60').click()
        await tier(page, '立即支付 ¥54').waitFor()
        const radios = settings(page).getByRole('radio')
        assert.deepEqual(await radios.allInnerTexts().then((texts) => texts.map((text) => text.trim())), wanted.map(([, name]) => name))
        await settings(page).getByRole('radio', { name: label, exact: true }).click()
        await tier(page, type === 'stripe' ? '去付款页确认' : '立即支付 ¥54').click()
        await payDialog(page).getByRole('heading', { name: `等待${label}付款`, exact: true }).waitFor()
        assert.equal((await payDialog(page).innerText()).includes('¥54'), type !== 'stripe')
        assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 60, paymentMethod: type }]])
      }
    })
  }

  for (const reversed of [false, true]) {
    check(`recharge can still pay through the one of two methods with a low enough minimum, ${reversed ? 'last' : 'first'}`, async (page) => {
      const paymentMethods = [{ type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 100 }, { type: 'alipay_direct', displayName: '支付宝', provider: 'epay', minTopup: 1 }]
      if (!reversed) paymentMethods.reverse()
      await openRecharge(page, { offer: { paymentMethods } })
      await option(page, '$60').click()
      const label = `支付宝 ${reversed ? 2 : 1}`
      await settings(page).getByRole('radio', { name: `支付宝 ${reversed ? 1 : 2}`, exact: true }).click()
      await tier(page, '最低充值 $100').waitFor()
      await settings(page).getByRole('radio', { name: label, exact: true }).click()
      await tier(page, '立即支付 ¥54').click()
      await payDialog(page).getByRole('heading', { name: `等待${label}付款`, exact: true }).waitFor()
      assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 60, paymentMethod: 'alipay_direct' }]])
    })
  }

  check('recharge asks again when the chosen method was renamed before paying', async (page) => {
    const methods = (name) => [{ type: 'alipay', displayName: name, provider: 'epay', minTopup: 1 }]
    await openRecharge(page, { offer: { paymentMethods: methods('支付宝') } })
    await option(page, '$60').click()
    await tier(page, '立即支付 ¥54').waitFor()
    await page.evaluate((paymentMethods) => { window.fakeHost.offer = { paymentMethods } }, methods('微信支付'))
    await tier(page, '立即支付 ¥54').click()
    await page.getByText('充值信息已变化，请核对后重新付款。').waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [])
    await settings(page).getByRole('radio', { name: '微信支付', exact: true }).waitFor()
    await tier(page, '立即支付 ¥54').click()
    await payDialog(page).getByRole('heading', { name: '等待微信支付付款', exact: true }).waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 60, paymentMethod: 'alipay' }]])
  })

  check('recharge rechecks the gift even when the payable amount has not changed', async (page) => {
    await openRecharge(page)
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').waitFor()
    await page.evaluate(() => { window.fakeHost.offer = { discounts: { 20: 0.75 } } })
    await tier(page, '立即支付 ¥18').click()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'createTopup') || document.querySelector('.purchase-pay').innerText.includes('$5.00'))
    assert.deepEqual(await called(page, 'createTopup'), [])
    await settings(page).locator('.purchase-pay').getByText('+$5.00').waitFor()
  })

  check('recharge confirms the rules after a queued price and keeps the checked numbers for the next click', async (page) => {
    await openRecharge(page, { holdQuotes: true })
    await option(page, '$20').click()
    await answerQuote(page, 18)
    await page.waitForFunction(() => window.fakeHost.quotes.length === 1)
    await tier(page, '立即支付 ¥18').click()
    await tier(page, '正在下单').waitFor()
    await page.evaluate(() => { window.fakeHost.offer = { discounts: { 20: 0.75 }, amountOptions: [20] } })
    await answerQuote(page, 54)
    await answerQuote(page, 18)
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'createTopup') || document.querySelector('.purchase-pay').innerText.includes('$5.00'))
    assert.deepEqual(await called(page, 'createTopup'), [])
    assert.match(await option(page, '$20').innerText(), /¥18[\s\S]*送 \$5/)
    await tier(page, '立即支付 ¥18').dblclick()
    await answerQuote(page, 18)
    await payDialog(page).waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
  })

  check('recharge only labels a confirmed historical charge in yuan and uses the actual order currency', async (page) => {
    await openRecharge(page, { siteId: 'api', offer: { creditMultiplier: 1.2, creditUnknownFrom: 60 }, orderPrice: { amount: 8.5, currency: 'USD' } })
    await option(page, '$24').click()
    await tier(page, '立即支付 ¥18').waitFor()
    assert.match(await option(page, '$24').innerText(), /¥18[\s\S]*到账 \$24/)
    const uncertain = settings(page).locator('.recharge-amounts > button').nth(1)
    await uncertain.click()
    const panel = settings(page).locator('.purchase-pay')
    await panel.getByRole('button', { name: /立即支付 ¥|去付款页确认/ }).waitFor()
    for (const item of [uncertain, panel]) {
      assert.match(await item.innerText(), /以付款页为准/)
      assert.doesNotMatch(await item.innerText(), /¥|到账|赠送/)
    }
    await tier(page, '去付款页确认').click()
    await payDialog(page).waitFor()
    assert.match(await payDialog(page).innerText(), /\$8\.50/)
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 60, paymentMethod: 'alipay' }]])
  })

  check('recharge asks again when the selected currency changes between two uncertain offers', async (page) => {
    const offer = {
      creditMultiplier: 1.2, creditUnknownFrom: 0, amountOptions: [20],
      paymentMethods: [{ type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 1, currency: 'USD' }],
    }
    await openRecharge(page, { siteId: 'api', offer })
    await tier(page, '档位 20，以付款页为准').click()
    await page.evaluate(() => {
      const current = window.fakeHost.offer
      window.fakeHost.offer = { ...current, paymentMethods: [{ ...current.paymentMethods[0], currency: 'EUR' }] }
    })
    await tier(page, '去付款页确认').click()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'createTopup') || document.body.innerText.includes('充值信息已变化'))
    assert.equal((await called(page, 'createTopup')).length, 0)
    await tier(page, '去付款页确认').click()
    await payDialog(page).waitFor()
    assert.equal((await called(page, 'createTopup')).length, 1)
  })

  check('recharge history and the order list show only the actual price of each historical order', async (page) => {
    await openRecharge(page, { siteId: 'api', historicalOrders: true })
    await page.setViewportSize({ width: 960, height: 560 })
    const rows = settings(page).locator('.order-table .rec-row')
    for (const section of ['充值记录', '订单发票']) {
      if (section === '订单发票') await settings(page).getByRole('button', { name: section }).click()
      await rows.nth(1).waitFor()
      assert.match(await rows.first().innerText(), /\$7\.15/)
      const missing = rows.nth(1)
      assert.match(await missing.innerText(), /以付款页为准/)
      assert.doesNotMatch(await missing.innerText(), /¥|\$/)
      assert.equal(await missing.locator('.order-price-note').evaluate((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1), false)
    }
  })

  check('recharge does not guess a currency in the custom field or below a method minimum', async (page) => {
    await openRecharge(page, { siteId: 'api', offer: { creditMultiplier: 1, creditUnknownFrom: 0 } })
    await tier(page, '自定义金额').click()
    const field = settings(page).locator('.recharge-custom')
    assert.doesNotMatch(await field.innerText(), /[¥$]/)
    await field.getByRole('textbox').fill('1')
    await tier(page, '最低充值 3').waitFor()
    await field.getByRole('textbox').fill('32')
    await tier(page, '去付款页确认').waitFor()
    assert.doesNotMatch(await field.innerText(), /[¥$]/)
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('recharge debounces custom amounts, caches them and respects uncertain tiers', async (page) => {
    await openRecharge(page, { holdQuotes: true, offer: { amountOptions: [], creditMultiplier: 1.25, creditUnknownFrom: 50 } })
    await tier(page, '自定义金额').click()
    const input = settings(page).getByRole('textbox', { name: '自定义金额' })
    const panel = settings(page).locator('.purchase-pay')
    await input.evaluate((field) => {
      field.addEventListener('input', () => { window.fakeHost.typedAt = performance.now() })
      for (const value of ['4', '40']) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    await panel.getByText('$62.50').waitFor()
    assert.match(await panel.innerText(), /充值[\s\S]*\$40\.00[\s\S]*赠送[\s\S]*\+\$10\.00[\s\S]*\$62\.50/)
    await answerQuote(page, 42)
    assert.ok(await page.evaluate(() => window.fakeHost.quotedAt - window.fakeHost.typedAt >= 500))
    await tier(page, '立即支付 ¥42').waitFor()
    await input.fill('50')
    await answerQuote(page, 52)
    await tier(page, '立即支付 ¥52').waitFor()
    assert.doesNotMatch(await panel.innerText(), /到账|赠送|\$75\.00/)
    await input.fill('40')
    assert.equal(await tier(page, '立即支付 ¥42').isEnabled(), true)
    assert.deepEqual(await called(page, 'quote'), [[{ amount: 40 }], [{ amount: 50 }]])
  })

  check('recharge never pays a failed or invalid quote and discards late confirmation on sign-out', async (page) => {
    await openRecharge(page, { holdQuotes: true, offer: { amountOptions: [20] } })
    await option(page, '$20').click()
    await answerQuote(page, 18)
    await tier(page, '立即支付 ¥18').click()
    await answerQuote(page, null)
    await tier(page, '重新获取金额').click()
    await answerQuote(page, -1)
    await tier(page, '重新获取金额').click()
    await answerQuote(page, 18)
    await tier(page, '立即支付 ¥18').click()
    await page.waitForFunction(() => window.fakeHost.quotes.length === 1)
    assert.ok(await settings(page).getByRole('radio', { name: /微信支付/ }).isDisabled())
    await page.evaluate(() => window.fakeHost.emitAccount({ type: 'account-scope-reset', sessionRevision: 2, lease: null }))
    await settings(page).waitFor({ state: 'detached' })
    await answerQuote(page, 18)
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('recharge remembers a previous settlement dismissed while the confirmation is queued', async (page) => {
    const payment = { tradeNo: 'USR-queued', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20, planId: null, planTitle: null, canReopen: false, acknowledged: true }
    await openRecharge(page, { holdQuotes: true, payment })
    await option(page, '$20').click()
    await answerQuote(page, 18)
    await page.waitForFunction(() => window.fakeHost.quotes.length === 1)
    await tier(page, '立即支付 ¥18').click()
    await tier(page, '正在下单').waitFor()
    await push(page, { stage: 'success' })
    await payDialog(page).getByRole('button', { name: '完成' }).click()
    await answerQuote(page, 54)
    await answerQuote(page, 18)
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'createTopup') || document.body.innerText.includes('订单状态已变化'))
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('recharge stops if an earlier payment settles during the final quote', async (page) => {
    const payment = { tradeNo: 'USR-earlier', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20, planId: null, planTitle: null, canReopen: false, acknowledged: true }
    await openRecharge(page, { holdQuotes: true, offer: { amountOptions: [20] }, payment })
    await option(page, '$20').click()
    await answerQuote(page, 18)
    await tier(page, '立即支付 ¥18').click()
    await page.waitForFunction(() => window.fakeHost.quotes.length === 1)
    await push(page, { stage: 'success' })
    await payDialog(page).getByText('充值成功').waitFor()
    await answerQuote(page, 18)
    await payDialog(page).getByRole('button', { name: '完成' }).click()
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('the balance stays on one line in the smallest window, however long it is', async (page) => {
    await openRecharge(page)
    await page.setViewportSize({ width: 853, height: 498 })
    const balance = settings(page).locator('.purchase-pay > strong')
    for (const amount of ['$128.50', '$12,345.60', '$1,234,567.80']) {
      const { lines, over } = await balance.evaluate((element, text) => {
        element.textContent = text
        element.style.setProperty('--text-width', String([...text].reduce((total, character) => total + ('.,'.includes(character) ? 0.33 : 0.66), 0)))
        const range = document.createRange()
        range.selectNodeContents(element)
        return { lines: new Set([...range.getClientRects()].map(({ top }) => top)).size, over: element.scrollWidth - element.clientWidth }
      }, amount)
      assert.deepEqual({ lines, over }, { lines: 1, over: 0 }, amount)
    }
  })

  check('the payment window says how much of the recharge is a gift, from waiting until it arrived', async (page) => {
    await openRecharge(page, { offer: { discounts: { 60: 0.8 } }, gifts: { 60: 12 } })
    await option(page, '$60').click()
    await settings(page).getByRole('button', { name: '立即支付 ¥54' }).click()
    await payDialog(page).waitFor()
    assert.match(await payDialog(page).innerText(), /等待支付宝付款[\s\S]*¥54\.00[\s\S]*预计到账 \$60\.00，含赠送 \$12\.00/)
    await push(page, { stage: 'success' })
    await payDialog(page).getByText('已到账 $60.00，含赠送 $12.00').waitFor()
    // 金额加上赠送比原来长，最窄的弹窗里也要写得全。
    assert.equal(await payDialog(page).evaluate((dialog) => [...dialog.querySelectorAll('*')].every((element) => element.scrollWidth <= element.clientWidth + 1 || getComputedStyle(element).display === 'inline')), true)
  })

  check('a late balance counts from the previous balance, not the recharge amount', async (page) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await openRecharge(page, { holdPaidBalance: true, gifts: { 60: 12 }, offer: { discounts: { 60: 0.8 } } })
    await settings(page).getByText('$12.50', { exact: true }).first().waitFor()
    await option(page, '$60').click()
    await tier(page, '立即支付 ¥54').click()
    await payDialog(page).waitFor()
    await push(page, { stage: 'success' })
    const amount = payDialog(page).locator('.pay-amount')
    await amount.getByText('到账金额').waitFor()
    assert.match(await payDialog(page).innerText(), /含赠送 \$12\.00[\s\S]*余额正在更新/)
    await page.waitForFunction(() => window.fakeHost.showBalance)
    await amount.evaluate((element) => {
      const observer = new MutationObserver(() => {
        const current = document.querySelector('.pay-amount')
        if (current?.querySelector('small')?.textContent !== '当前余额') return
        observer.disconnect()
        window.fakeHost.firstBalance = current.firstChild.textContent
      })
      observer.observe(element.parentElement, { childList: true, characterData: true, subtree: true })
      window.fakeHost.showBalance()
    })
    await payDialog(page).getByText('$72.50').waitFor()
    assert.equal(await page.evaluate(() => window.fakeHost.firstBalance), '$12.50')
  })

  async function searchSettings(page, query, global) {
    if (global) await page.keyboard.press('Control+k')
    const input = global ? page.getByRole('combobox') : settings(page).getByPlaceholder('搜索设置')
    await input.fill(query)
    await input.press('Enter')
  }

  check('repeating the recharge history search on the same page finds the two visible orders', async (page) => {
    await openHost(page)
    const dialog = settings(page)
    for (const global of [true, false]) {
      await searchSettings(page, '充值记录', global)
      await dialog.locator('.order-table .rec-row').nth(1).waitFor()
      assert.equal(await dialog.locator('.xm-setting-missing').count(), 0)
      await dialog.locator('.rec-section.xm-setting-hit').filter({ hasText: '充值记录' }).waitFor()
    }
  })

  for (const emptyOrders of [false, true]) {
    check(`both searches wait for ${emptyOrders ? 'empty' : 'available'} recharge records before locating them`, async (page) => {
      await openHost(page, { holdOrders: true, emptyOrders })
      const dialog = settings(page)
      for (const global of [true, false]) {
        await searchSettings(page, '充值记录', global)
        await dialog.locator('#recharge-amount').waitFor()
        await page.waitForFunction(() => !!window.fakeHost.releaseOrders)
        assert.equal(await dialog.locator('.xm-setting-missing').count(), 0)
        await page.evaluate(() => {
          window.fakeHost.releaseOrders()
          delete window.fakeHost.releaseOrders
        })
        if (emptyOrders) {
          await dialog.getByText('本页当前没有显示“充值记录”。').waitFor()
          assert.equal(await dialog.locator('.xm-setting-hit').count(), 0)
        } else {
          await dialog.locator('.rec-section.xm-setting-hit').filter({ hasText: '充值记录' }).waitFor()
          assert.equal(await dialog.locator('.order-table .rec-row').count(), 2)
          assert.equal(await dialog.locator('.xm-setting-missing').count(), 0)
        }
        if (global) await dialog.getByRole('button', { name: '用量明细' }).click()
      }
      assert.deepEqual(await called(page, 'createTopup'), [])
    })
  }

  check('failed recharge records are not mistaken for an empty history', async (page) => {
    await openHost(page, { failOrders: true })
    await searchSettings(page, '充值记录', true)
    const dialog = settings(page)
    await dialog.locator('#recharge-amount').waitFor()
    await dialog.locator('[role="alert"], .xm-setting-missing').first().waitFor()
    assert.equal(await dialog.locator('.xm-setting-missing').count(), 0)
    assert.match(await dialog.getByRole('alert').innerText(), /充值记录/)
  })

  check('late recharge records cannot take over a newer settings search', async (page) => {
    await openHost(page, { holdOrders: true })
    await searchSettings(page, '充值记录', true)
    const dialog = settings(page)
    await dialog.locator('#recharge-amount').waitFor()
    await searchSettings(page, '全部扣费方式', false)
    const hit = dialog.locator('.rec-chip.xm-setting-hit')
    await hit.waitFor()
    await page.evaluate(() => window.fakeHost.releaseOrders())
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await hit.innerText(), '全部扣费方式')
    assert.equal(await dialog.locator('.xm-setting-missing').count(), 0)
  })

  check('both searches offer only the request number field on a request-only account', async (page) => {
    await openHost(page)
    await page.keyboard.press('Control+k')
    const dialog = settings(page)
    for (const global of [true, false]) {
      const input = global ? page.getByRole('combobox') : dialog.getByPlaceholder('搜索设置')
      const results = global ? page.getByRole('option') : dialog.locator('.xm-setting-result')
      for (const query of ['按请求', '按对话', '搜索对话或请求编号']) {
        await input.fill(query)
        assert.equal(await results.count(), 0, query)
      }
      await input.fill('搜索请求编号')
      assert.doesNotMatch(await results.innerText(), /对话/)
      await input.press('Enter')
      await dialog.locator('input.xm-setting-hit[placeholder="搜索请求编号"]').waitFor()
      assert.equal(await dialog.getByRole('radiogroup', { name: '怎么列' }).count(), 0)
      if (global) await dialog.getByRole('radio', { name: '概览' }).click()
    }
    assert.deepEqual(await called(page, 'export'), [])
  })

  check('both searches locate the real usage view buttons only after conversation support is known', async (page) => {
    await openHost(page, { supportsConversations: true })
    await searchSettings(page, '用量明细', true)
    const dialog = settings(page)
    await dialog.locator('.usage-total').waitFor()
    await searchSettings(page, '按对话', false)
    const group = dialog.getByRole('radiogroup', { name: '怎么列' })
    await group.locator('[aria-label="按对话"].xm-setting-hit').waitFor()
    assert.equal(await group.getByRole('radio', { name: '按请求' }).getAttribute('aria-checked'), 'true')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await searchSettings(page, '按请求', true)
    await group.locator('[aria-label="按请求"].xm-setting-hit').waitFor()
    await searchSettings(page, '搜索请求编号', false)
    await dialog.locator('input.xm-setting-hit[placeholder="搜索对话或请求编号"]').waitFor()
    await page.evaluate(() => window.fakeHost.emitAccount({ type: 'account-scope-reset', sessionRevision: 2, lease: null }))
    await dialog.waitFor({ state: 'detached' })
    await page.evaluate(() => window.fakeHost.emitAccount({ type: 'session-changed', session: { ...window.fakeHost.session, sessionRevision: 3, lease: { siteId: 'xm', userId: 8, sessionRevision: 3 }, account: { userId: 8, username: '乙', displayName: '乙', group: 'default' } } }))
    await page.getByText('乙', { exact: true }).first().waitFor()
    await page.keyboard.press('Control+k')
    await page.getByRole('combobox').fill('按对话')
    assert.equal(await page.getByRole('option').count(), 0)
  })

  check('recharge shows what the account offers and places exactly one order for a double click', async (page) => {
    await openRecharge(page)
    await option(page, '$20').click()
    const detail = settings(page).getByRole('group', { name: '支付 ¥18，到账 $20', exact: true })
    await detail.waitFor()
    await detail.getByText('$32.50').waitFor()
    assert.match(await detail.innerText(), /充值[\s\S]*\$20\.00[\s\S]*充值后余额[\s\S]*\$32\.50/)
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).dblclick()
    await payDialog(page).waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
    assert.match(await payDialog(page).innerText(), /等待支付宝付款[\s\S]*¥18\.00/)

    await push(page, { stage: 'confirming', canReopen: true })
    assert.match(await payDialog(page).innerText(), /正在确认/)
    assert.doesNotMatch(await payDialog(page).innerText(), /失败/)
    await push(page, { stage: 'success' })
    await payDialog(page).getByText('$32.50').waitFor()
    assert.match(await payDialog(page).innerText(), /充值成功[\s\S]*已到账 \$20\.00/)
    await payDialog(page).getByRole('button', { name: '完成' }).click()
    assert.equal(await payDialog(page).count(), 0)
    assert.equal((await called(page, 'createTopup')).length, 1)
  })

  check('a part that failed to start keeps its entry, says what to do, and still lets people pay on the website', async (page) => {
    await openHost(page, { domains: ['usage'], failedDomains: ['payments', 'mail', 'appCenter', 'invites'] })
    const sidebar = page.locator('.sidebar, .xm-sidebar, nav').first()
    await sidebar.getByRole('button', { name: '邮件汇报' }).click()
    await page.getByRole('heading', { name: '邮件汇报暂时打不开' }).waitFor()
    await page.getByText('请重新打开星芒，还不行请联系客服', { exact: true }).waitFor()
    if (process.env.XINGMANG_SHOT_DIR) await page.screenshot({ path: `${process.env.XINGMANG_SHOT_DIR}/failed-page.png` })
    // 说好了先不开放的，不在名单里，也不冒出来。
    assert.equal(await page.getByRole('button', { name: '手机遥控' }).count(), 0)
    await page.getByRole('button', { name: /充值/ }).first().click()
    await settings(page).getByRole('heading', { name: '余额充值暂时打不开' }).waitFor()
    await settings(page).getByRole('button', { name: '去官网充值' }).waitFor()
    if (process.env.XINGMANG_SHOT_DIR) await page.waitForTimeout(400)
    if (process.env.XINGMANG_SHOT_DIR) await page.screenshot({ path: `${process.env.XINGMANG_SHOT_DIR}/failed-settings.png` })
    await settings(page).getByRole('button', { name: '重新打开星芒' }).click()
    assert.equal((await called(page, 'restartApp')).length, 1)
  })

  check('each payment method keeps its own minimum amount', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '自定义金额' }).click()
    await settings(page).getByRole('textbox', { name: '自定义金额' }).fill('5')
    await settings(page).getByRole('button', { name: '立即支付 ¥4.50' }).waitFor()
    await settings(page).getByRole('radio', { name: /微信支付/ }).click()
    assert.equal(await settings(page).getByRole('button', { name: '最低充值 $7' }).isDisabled(), true)
  })

  check('closing the payment keeps the order and goes back to the same one', async (page) => {
    await openRecharge(page)
    await option(page, '$60').click()
    await settings(page).getByRole('button', { name: '立即支付 ¥54' }).click()
    await payDialog(page).getByRole('button', { name: '取消' }).click()
    assert.equal(await payDialog(page).count(), 0)
    assert.equal((await called(page, 'closeWindow')).length, 1)
    await page.getByRole('button', { name: '继续支付' }).click()
    await payDialog(page).waitFor()
    assert.equal((await called(page, 'createTopup')).length, 1)
    assert.equal((await called(page, 'reopen')).length, 1)
  })

  const priorOrder = { tradeNo: 'USR-prior', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: true, acknowledged: false, statusRevision: 1 }

  check('closing during a pending reopen dismisses that exact order again and preserves a later receipt', async page => {
    await openRecharge(page, { payment: { ...priorOrder, stage: 'waiting' }, hold: 'reopen' })
    const dialog = payDialog(page)
    await dialog.getByRole('button', { name: '取消' }).click()
    await page.locator('.xm-toast').getByRole('button', { name: '继续支付' }).click()
    await page.waitForFunction(() => !!window.fakeHost.release)
    assert.equal(await dialog.getByRole('button', { name: '重新打开支付窗口' }).isDisabled(), true)
    await dialog.getByRole('button', { name: '关闭' }).click()
    await dialog.waitFor({ state: 'detached' })
    // 第二次关闭必须送到主进程，哪怕这笔订单上一次关闭后就已经标成看过。
    assert.deepEqual(await called(page, 'acknowledge'), [
      [{ tradeNo: priorOrder.tradeNo, stage: 'waiting', statusRevision: 1 }],
      [{ tradeNo: priorOrder.tradeNo, stage: 'confirming', statusRevision: 2 }],
    ])
    await push(page, { tradeNo: 'USR-older', stage: 'success', statusRevision: 3, acknowledged: false, canReopen: false })
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText('充值成功').waitFor()
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: priorOrder.tradeNo }]])
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('recharge retries an unreadable receipt and shows success before a new order', async (page) => {
    await openRecharge(page, { payment: { ...priorOrder, stage: 'success', canReopen: false }, lockPaymentFile: true })
    await page.getByText('暂时读不到付款记录，请稍后重试。', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '查看订单', exact: true }).count(), 0)
    await option(page, '$20').click()
    const pay = tier(page, '立即支付 ¥18')
    await pay.click()
    assert.deepEqual(await called(page, 'createTopup'), [])
    assert.equal(await payDialog(page).count(), 0)
    await page.evaluate(() => { window.fakeHost.paymentFileReleased = true })
    await pay.click()
    await payDialog(page).getByText('充值成功').waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [])
    assert.deepEqual(await called(page, 'acknowledge'), [])
    await payDialog(page).getByRole('button', { name: '完成' }).click()
    assert.deepEqual(await called(page, 'acknowledge'), [[{ tradeNo: priorOrder.tradeNo, stage: 'success', statusRevision: 1 }]])
    assert.deepEqual(await called(page, 'createTopup'), [])
    await pay.click()
    await payDialog(page).getByText('等待支付宝付款').waitFor()
    assert.equal((await called(page, 'createTopup')).length, 1)
  })

  const historyReview = '865e799b-b4b9-4d31-924f-e31d13fb912b'
  const reviewOrders = (page) => page.getByRole('button', { name: '查看订单', exact: true })
  const confirmReview = (page) => tier(page, '我已核对，恢复付款')

  check('damaged payment history requires loaded orders and one explicit review before a new recharge', async (page) => {
    await openRecharge(page, { historyReview, hold: 'acknowledge' })
    await page.getByText('本机付款记录有损坏，原件已保留。请先到「订单发票」核对是否有已付款但未到账的订单。').waitFor()
    await page.evaluate(() => { window.fakeHost.offline = true })
    await reviewOrders(page).click()
    const retry = tier(page, '重新读取')
    await retry.waitFor()
    assert.equal(await confirmReview(page).count(), 0)
    await page.evaluate(() => { window.fakeHost.offline = false })
    await retry.click()
    const orders = settings(page).locator('.order-table')
    await orders.getByText('已支付', { exact: true }).click()
    await orders.getByText('USR900').waitFor()
    const confirm = confirmReview(page)
    await confirm.waitFor()
    assert.match(await settings(page).innerText(), /已付款但未到账[\s\S]*联系客服[\s\S]*确认后不会自动付款/)
    assert.deepEqual(await called(page, 'acknowledge'), [])
    await confirm.evaluate((button) => { button.click(); button.click() })
    await page.waitForFunction(() => !!window.fakeHost.release)
    assert.deepEqual(await called(page, 'acknowledge'), [[{ historyReview }]])
    assert.equal(await tier(page, '正在确认…').isDisabled(), true)
    assert.equal(await page.getByText('已恢复付款。如需付款，请重新下单。').count(), 0)
    await page.evaluate(() => window.fakeHost.release())
    await page.getByText('已恢复付款。如需付款，请重新下单。').waitFor()
    await confirm.waitFor({ state: 'detached' })
    await orders.getByText('已支付', { exact: true }).waitFor()
    await tier(page, '余额充值').click()
    await option(page, '$20').click()
    const pay = tier(page, '立即支付 ¥18')
    await pay.waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [])
    assert.deepEqual(await called(page, 'reopen'), [])
    await pay.click()
    await payDialog(page).getByText('等待支付宝付款').waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
  })

  check('damaged payment history is rechecked when an acknowledged order times out on the orders page', async (page) => {
    await openRecharge(page, { historyReview, payment: { ...priorOrder, acknowledged: true, canReopen: false } })
    await tier(page, '订单发票').click()
    await confirmReview(page).waitFor()
    // 留在本页等到旧单结束自动查询。重新读到的凭据才属于现在这份记录。
    const newer = '530185f7-1fb2-4226-9c2c-314f61ca6f13'
    await page.evaluate((review) => {
      window.fakeHost.historyReview = review
      window.fakeHost.setPayment({ stage: 'unconfirmed' })
    }, newer)
    await settings(page).getByText('本机付款记录有损坏，原件已保留。', { exact: true }).waitFor()
    await confirmReview(page).click()
    await page.getByText('已恢复付款。如需付款，请重新下单。').waitFor()
    assert.deepEqual(await called(page, 'acknowledge'), [[{ historyReview: newer }]])
    assert.deepEqual(await called(page, 'createTopup'), [])
    assert.deepEqual(await called(page, 'reopen'), [])
  })

  check('damaged payment history cannot be confirmed twice across a payment event during review', async (page) => {
    await openRecharge(page, { historyReview, payment: { ...priorOrder, acknowledged: true, canReopen: false }, hold: 'acknowledge' })
    await tier(page, '订单发票').click()
    await confirmReview(page).click()
    await page.waitForFunction(() => !!window.fakeHost.release)
    await push(page, { stage: 'unconfirmed' })
    assert.equal(await tier(page, '正在确认…').isDisabled(), true)
    await page.evaluate(() => window.fakeHost.release())
    await page.getByText('已恢复付款。如需付款，请重新下单。').waitFor()
    assert.equal(await confirmReview(page).count(), 0)
    assert.deepEqual(await called(page, 'acknowledge'), [[{ historyReview }]])
  })

  check('an unread receipt takes priority over damaged history as it arrives on the orders page', async (page) => {
    await openRecharge(page, { historyReview, payment: { ...priorOrder, acknowledged: true, canReopen: false } })
    await tier(page, '订单发票').click()
    await confirmReview(page).waitFor()
    await page.evaluate(() => {
      // 上一次重读的损坏提醒还在路上时，同一笔已经到账。
      window.fakeHost.setPayment({ stage: 'unconfirmed' })
      window.fakeHost.setPayment({ stage: 'success', acknowledged: false })
    })
    await confirmReview(page).waitFor({ state: 'detached' })
    await tier(page, '余额充值').click()
    await payDialog(page).getByText('充值成功').waitFor()
    assert.deepEqual(await called(page, 'acknowledge'), [])
    await payDialog(page).getByRole('button', { name: '完成' }).click()
    await tier(page, '订单发票').click()
    await confirmReview(page).waitFor()
    assert.deepEqual(await called(page, 'acknowledge'), [[{ tradeNo: priorOrder.tradeNo, stage: 'success', statusRevision: 3 }]])
  })

  check('damaged payment history found at checkout never replays that click or dismisses a surviving receipt', async (page) => {
    await openRecharge(page, { payment: { ...priorOrder, acknowledged: true }, hold: 'createTopup' })
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').click()
    await page.waitForFunction(() => !!window.fakeHost.release)
    await page.evaluate((review) => {
      window.fakeHost.historyReview = review
      window.fakeHost.release()
    }, historyReview)
    await reviewOrders(page).click()
    await confirmReview(page).waitFor()
    // 客户还在核对历史时，主进程已收到前一单的到账回执，通知还没到界面。
    await page.evaluate((receipt) => window.fakeHost.setQuietly(receipt), { ...priorOrder, stage: 'success', statusRevision: 2, canReopen: false })
    await confirmReview(page).click()
    await page.getByText('已恢复付款。如需付款，请重新下单。').waitFor()
    await tier(page, '余额充值').click()
    await payDialog(page).getByText('充值成功').waitFor()
    assert.deepEqual(await called(page, 'acknowledge'), [[{ historyReview }]])
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
    await payDialog(page).getByRole('button', { name: '完成' }).click()
    assert.deepEqual(await called(page, 'acknowledge'), [[{ historyReview }], [{ tradeNo: priorOrder.tradeNo, stage: 'success', statusRevision: 2 }]])
  })

  check('damaged payment history blocks a balance purchase and rejects stale confirmation even with no orders', async (page) => {
    await openRecharge(page)
    const buy = await selectBalance(page)
    await page.evaluate((review) => {
      window.fakeHost.historyReview = review
      window.fakeHost.orders.length = 0
    }, historyReview)
    await buy.click()
    await reviewOrders(page).click()
    await settings(page).getByText('暂无订单').waitFor()
    await confirmReview(page).waitFor()
    const reads = (await called(page, 'listOrders')).length
    const newer = '530185f7-1fb2-4226-9c2c-314f61ca6f13'
    await page.evaluate((review) => { window.fakeHost.historyReview = review }, newer)
    await confirmReview(page).click()
    await page.getByText('上一笔付款状态已变化，请先查看那一单。').waitFor()
    assert.equal(await page.getByText('已恢复付款。如需付款，请重新下单。').count(), 0)
    await confirmReview(page).waitFor()
    assert.ok((await called(page, 'listOrders')).length > reads)
    assert.deepEqual(await called(page, 'acknowledge'), [[{ historyReview }]])
    await confirmReview(page).click()
    await page.getByText('已恢复付款。如需付款，请重新下单。').waitFor()
    assert.deepEqual(await called(page, 'acknowledge'), [[{ historyReview }], [{ historyReview: newer }]])
    assert.deepEqual(await called(page, 'buyWithBalance'), [])
    assert.deepEqual(await called(page, 'createSubscription'), [])
  })

  check('payment echoes allow the first checkout click during an ordered close and status read', async (page) => {
    await openRecharge(page, { payment: { ...priorOrder, stage: 'waiting' }, deferDismissal: true })
    await payDialog(page).getByRole('button', { name: '取消' }).click()
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').click()
    await payDialog(page).getByText('等待支付宝付款').waitFor()
    assert.match(await payDialog(page).innerText(), /USR1/)
    assert.deepEqual(await called(page, 'acknowledge'), [[{ tradeNo: priorOrder.tradeNo, stage: 'waiting', statusRevision: 1 }]])
    assert.deepEqual(await called(page, 'check'), [[{ tradeNo: priorOrder.tradeNo }]])
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
  })

  check('payment echoes from an unpaid window during final pricing do not cancel the first click', async (page) => {
    await openRecharge(page, { holdQuotes: true, offer: { amountOptions: [20] }, payment: { ...priorOrder, stage: 'waiting', acknowledged: true } })
    await option(page, '$20').click()
    await answerQuote(page, 18)
    await tier(page, '立即支付 ¥18').click()
    await page.waitForFunction(() => window.fakeHost.quotes.length === 1)
    await push(page, { acknowledged: true })
    await push(page, { stage: 'confirming' })
    await answerQuote(page, 18)
    await payDialog(page).getByText('等待支付宝付款').waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
  })

  for (const stage of ['failed', 'expired']) {
    check(`payment echoes let retry recheck the price once when a ${stage} order clears`, async (page) => {
      await openRecharge(page, { deferDismissal: true })
      await option(page, '$20').click()
      await tier(page, '立即支付 ¥18').click()
      await payDialog(page).getByText('等待支付宝付款').waitFor()
      await push(page, { stage, canReopen: false })
      await payDialog(page).getByRole('button', { name: '重新支付' }).click()
      await payDialog(page).getByText('等待支付宝付款').waitFor()
      assert.match(await payDialog(page).innerText(), /USR2/)
      assert.deepEqual(await called(page, 'acknowledge'), [[{ tradeNo: 'USR1', stage, statusRevision: 2 }]])
      assert.equal((await called(page, 'quote')).filter(([{ amount }]) => amount === 20).length, 3)
      assert.equal((await called(page, 'createTopup')).length, 2)
    })

    check(`payment echoes allow one purchase when the check announces ${stage} before replying`, async (page) => {
      await openRecharge(page, { payment: priorOrder, checkEnds: stage })
      await payDialog(page).getByRole('button', { name: '关闭' }).click()
      if (stage === 'failed') {
        await option(page, '$20').click()
        await tier(page, '立即支付 ¥18').click()
        await payDialog(page).getByText('等待支付宝付款').waitFor()
        assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
        assert.deepEqual(await called(page, 'buyWithBalance'), [])
      } else {
        await (await selectBalance(page)).click()
        await page.getByText('进阶套餐 已开通').waitFor()
        assert.deepEqual(await called(page, 'buyWithBalance'), [[{ planId: 3 }]])
        assert.deepEqual(await called(page, 'createTopup'), [])
      }
      assert.deepEqual(await called(page, 'check'), [[{ tradeNo: priorOrder.tradeNo }]])
      assert.deepEqual(await called(page, 'acknowledge'), [
        [{ tradeNo: priorOrder.tradeNo, stage: 'confirming', statusRevision: 1 }],
        [{ tradeNo: priorOrder.tradeNo, stage, statusRevision: 2 }],
      ])
    })
  }

  for (const stage of ['crediting', 'review']) {
    check(`payment echoes cannot hide a new ${stage} receipt after switching tabs`, async (page) => {
      await openRecharge(page, { payment: priorOrder })
      await payDialog(page).getByRole('button', { name: '关闭' }).click()
      await tier(page, '订单发票').click()
      await page.evaluate((value) => window.fakeHost.setQuietly(value), { ...priorOrder, stage, statusRevision: 2, canReopen: false })
      await tier(page, '订阅套餐').click()
      await payDialog(page).getByText(stage === 'crediting' ? '已收到付款' : '暂未确认到账').waitFor()
      assert.match(await payDialog(page).innerText(), /USR-prior/)
      assert.equal(await page.getByRole('dialog', { name: '确认再次付款' }).count(), 0)
      assert.deepEqual(await called(page, 'buyWithBalance'), [])
      assert.deepEqual(await called(page, 'createTopup'), [])
    })
  }

  const quotedPlan = {
    ...priorOrder, tradeNo: 'SUBUSR-prior', kind: 'subscription', stage: 'unconfirmed', planId: 3, planTitle: '进阶套餐',
    topupAmount: null, creditedUsd: null, payable: { amount: 10, currency: 'CNY' }, confirmation: { quoted: { amount: 10, currency: 'USD' } },
  }

  const continueKept = (page) => page.locator('.xm-toast').getByRole('button', { name: '继续支付' })
  async function leaveKeptPayment(page, setup = {}) {
    await openRecharge(page, { payment: { ...priorOrder, stage: 'waiting' }, ...setup })
    await payDialog(page).getByRole('button', { name: '取消' }).click()
    await continueKept(page).waitFor()
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
  }

  check('a kept payment toast reopens only the original order once after closing settings', async (page) => {
    await leaveKeptPayment(page)
    await continueKept(page).evaluate((button) => { button.click(); button.click() })
    await payDialog(page).getByText('等待支付宝付款').waitFor()
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: priorOrder.tradeNo }]])
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('a kept plan toast returns from a different section without confirming a new price', async (page) => {
    await openRecharge(page, { payment: quotedPlan })
    await payDialog(page).getByRole('button', { name: '暂不支付' }).click()
    await tier(page, '订单发票').click()
    await continueKept(page).click()
    await payDialog(page).getByText('本单按人民币收取 ¥10.00').waitFor()
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: quotedPlan.tradeNo }]])
    assert.deepEqual(await called(page, 'createSubscription'), [])
  })

  async function switchCustomer(page) {
    await page.evaluate(() => window.fakeHost.emitAccount({ type: 'account-scope-reset', sessionRevision: 2, lease: null }))
    await page.evaluate(() => window.fakeHost.emitAccount({ type: 'session-changed', session: { ...window.fakeHost.session, sessionRevision: 3, lease: { siteId: 'xm', userId: 8, sessionRevision: 3 }, account: { userId: 8, username: '乙', displayName: '乙', group: 'default' } } }))
    await page.getByText('乙', { exact: true }).first().waitFor()
  }

  check('a kept payment toast cannot follow a customer into the next account', async (page) => {
    await leaveKeptPayment(page)
    await switchCustomer(page)
    assert.equal(await continueKept(page).count(), 0)
    assert.deepEqual(await called(page, 'reopen'), [])
  })

  check('a late kept payment response cannot open settings for the next account', async (page) => {
    await leaveKeptPayment(page, { hold: 'reopen' })
    await continueKept(page).click()
    await page.waitForFunction(() => !!window.fakeHost.release)
    await switchCustomer(page)
    await page.evaluate(() => {
      window.fakeHost.release()
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    assert.equal(await settings(page).count(), 0)
    assert.equal(await payDialog(page).count(), 0)
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: priorOrder.tradeNo }]])
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('an old kept payment cannot open the order that replaced it', async (page) => {
    await leaveKeptPayment(page)
    await push(page, { tradeNo: 'USR-other' })
    await continueKept(page).click()
    await page.locator('.xm-toast', { hasText: '订单已变' }).waitFor()
    assert.equal(await payDialog(page).count(), 0)
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: priorOrder.tradeNo }]])
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  const withStorage = { domains: ['payments', 'settings', 'storage', 'deviceData'] }

  check('a storage warning waits behind a kept payment after leaving recharge settings', async (page) => {
    await openRecharge(page, { ...withStorage, payment: { ...priorOrder, stage: 'waiting' } })
    await payDialog(page).getByRole('button', { name: '取消' }).click()
    await page.evaluate(() => window.fakeHost.setFolder('unavailable'))
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    await continueKept(page).click()
    await payDialog(page).waitFor()
    await page.locator('.xm-toast', { hasText: '未找到素材文件夹' }).waitFor()
  })

  check('closing settings announces only the latest unresolved storage problem', async (page) => {
    await openRecharge(page, { ...withStorage, holdFolder: true })
    await page.evaluate(() => {
      window.fakeHost.setFolder('unavailable')
      window.fakeHost.setFolder('ready')
      window.fakeHost.setFolder('move-paused')
      window.fakeHost.finishFolderRead()
    })
    assert.equal(await page.locator('.xm-toast').count(), 0)
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    await page.locator('.xm-toast', { hasText: '上次更换素材文件夹未完成' }).waitFor()
  })

  check('a storage warning that cleared while settings were open is not marked as seen', async (page) => {
    await openRecharge(page, withStorage)
    await page.evaluate(() => {
      window.fakeHost.setFolder('unavailable')
      window.fakeHost.setFolder('ready')
    })
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    assert.equal(await page.locator('.xm-toast').count(), 0)
    await page.evaluate(() => window.fakeHost.setFolder('unavailable'))
    await page.locator('.xm-toast', { hasText: '未找到素材文件夹' }).waitFor()
  })

  for (const mode of ['topup', 'balance']) {
    check(`a declined plan quote allows a new ${mode} without opening the old checkout`, async (page) => {
      await openRecharge(page, { payment: quotedPlan })
      await page.setViewportSize({ width: 960, height: 560 })
      const dialog = payDialog(page)
      await dialog.getByText('本单按人民币收取 ¥10.00').waitFor()
      assert.doesNotMatch(await dialog.innerText(), /已变|多付|少付/)
      if (mode === 'topup') {
        await dialog.getByRole('button', { name: '暂不支付' }).click()
        await option(page, '$20').click()
        await tier(page, '立即支付 ¥18').click()
        await dialog.getByText('等待支付宝付款').waitFor()
        assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
        assert.deepEqual(await called(page, 'buyWithBalance'), [])
      } else {
        await page.keyboard.press('Escape')
        await (await selectBalance(page)).click()
        await page.getByText('进阶套餐 已开通').waitFor()
        assert.deepEqual(await called(page, 'buyWithBalance'), [[{ planId: 3 }]])
        assert.deepEqual(await called(page, 'createTopup'), [])
      }
      assert.deepEqual(await called(page, 'check'), [[{ tradeNo: quotedPlan.tradeNo }]])
      assert.deepEqual(await called(page, 'reopen'), [])
      assert.deepEqual(await called(page, 'createSubscription'), [])
    })
  }

  check('a changed checkout needs a deliberate confirmation even after resuming from the toast or orders', async (page) => {
    await openRecharge(page, { orderPrice: { amount: 19.35, currency: 'CNY' }, confirmation: { quoted: { amount: 18, currency: 'CNY' } } })
    await page.setViewportSize({ width: 960, height: 560 })
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').click()
    const dialog = payDialog(page)
    const confirm = dialog.getByRole('button', { name: '确认并打开支付窗口' })
    await confirm.waitFor()
    assert.match(await dialog.innerText(), /应付金额已变化[\s\S]*¥19\.35[\s\S]*原报价 ¥18\.00，多付 ¥1\.35/)
    assert.equal(await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 || el.getBoundingClientRect().bottom > window.innerHeight), false)
    await dialog.getByRole('button', { name: '暂不支付' }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(await called(page, 'reopen'), [])
    await page.locator('.xm-toast').getByRole('button', { name: '继续支付' }).click()
    await confirm.waitFor()
    const same = [{ tradeNo: 'USR1' }]
    assert.deepEqual(await called(page, 'reopen'), [same])
    await page.evaluate(() => window.fakeHost.orders.unshift({ ...window.fakeHost.orders[0], id: 10, tradeNo: 'USR1', status: 'pending', completedAt: null }))
    await dialog.getByRole('button', { name: '查看订单' }).click()
    await tier(page, '继续支付').waitFor()
    assert.equal(await page.locator('.xm-toast').getByRole('button', { name: '继续支付' }).count(), 0)
    await tier(page, '继续支付').click()
    await confirm.waitFor()
    await confirm.dispatchEvent('click', { detail: 2 })
    assert.deepEqual(await called(page, 'reopen'), [same, same])
    await confirm.evaluate((button) => { button.click(); button.click() })
    await dialog.getByText('等待支付宝付款').waitFor()
    assert.deepEqual(await called(page, 'reopen'), [same, same, [{ tradeNo: 'USR1', confirm: true }]])
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
  })

  check('retrying an expired checkout never repeats a different tier whose final quote failed', async (page) => {
    await openRecharge(page, { changedPrices: { 20: 19.35 }, expireOnConfirm: true })
    const dialog = payDialog(page)
    const original = [{ amount: 20, paymentMethod: 'alipay' }]
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').click()
    await dialog.getByText('应付金额已变化').waitFor()
    await dialog.getByRole('button', { name: '暂不支付' }).click()
    await option(page, '$60').click()
    await tier(page, '立即支付 ¥54').waitFor()
    await page.evaluate(() => { window.fakeHost.failQuote = 60 })
    await tier(page, '立即支付 ¥54').click()
    await tier(page, '重新获取金额').waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [original])
    assert.deepEqual(await called(page, 'reopen'), [])
    await page.evaluate(() => { window.fakeHost.failQuote = null })
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').waitFor()
    await tier(page, '继续支付').click()
    await dialog.getByRole('button', { name: '确认并打开支付窗口' }).click()
    await dialog.getByText('支付已超时').waitFor()
    assert.match(await dialog.innerText(), /¥19\.35[\s\S]*USR1/)
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: 'USR1' }], [{ tradeNo: 'USR1', confirm: true }]])
    const quotes = (await called(page, 'quote')).length
    await dialog.getByRole('button', { name: '重新支付' }).evaluate(button => {
      for (let click = 0; click < 12; click += 1) button.click()
    })
    await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'createTopup').length > 1)
    assert.deepEqual((await called(page, 'quote'))[quotes], [{ amount: 20 }])
    assert.deepEqual(await called(page, 'createTopup'), [original, original])
  })

  check('retrying an expired checkout with a different selection only restores the original choice', async (page) => {
    await openRecharge(page, { changedPrices: { 20: 19.35 }, expireOnConfirm: true })
    const dialog = payDialog(page)
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').click()
    await dialog.getByRole('button', { name: '暂不支付' }).click()
    await option(page, '$60').click()
    await tier(page, '立即支付 ¥54').waitFor()
    await tier(page, '继续支付').click()
    await dialog.getByRole('button', { name: '确认并打开支付窗口' }).click()
    await dialog.getByText('支付已超时').waitFor()
    const quotes = await called(page, 'quote')
    await dialog.getByRole('button', { name: '重新支付' }).click()
    await page.getByText('请重新选择充值金额和付款方式，核对后再付款。').waitFor()
    await tier(page, '立即支付 ¥18').waitFor()
    assert.deepEqual(await called(page, 'quote'), quotes)
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
  })

  async function declineTwoQuotes(page, setup = {}) {
    await openRecharge(page, { changedPrices: { 20: 19.35, 60: 56.7 }, ...setup })
    const dialog = payDialog(page)
    for (const [amount, quote, charge] of [[20, 18, '19.35'], [60, 54, '56.70']]) {
      await option(page, `$${amount}`).click()
      await tier(page, `立即支付 ¥${quote}`).click()
      await dialog.getByText('应付金额已变化').waitFor()
      assert.ok((await dialog.innerText()).includes(`¥${charge}`))
      await dialog.getByRole('button', { name: '暂不支付' }).click()
    }
  }

  check('two declined checkout quotes refresh both recent entries on the same page', async (page) => {
    await declineTwoQuotes(page)
    const recent = settings(page).locator('.order-table')
    await recent.getByRole('button', { name: '继续支付' }).nth(1).waitFor()
    assert.equal((await called(page, 'listOrders')).length >= 3, true)
    await recent.locator('.rec-row').filter({ hasText: '¥19.35' }).getByRole('button', { name: '继续支付' }).click()
    await payDialog(page).getByText('应付金额已变化').waitFor()
    assert.match(await payDialog(page).innerText(), /¥19\.35[\s\S]*USR1/)
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: 'USR1' }]])
    assert.equal((await called(page, 'createTopup')).length, 2)
  })

  for (const retry of [false, true]) {
    check(`two declined checkout quotes allow one ${retry ? 'retry' : 'different tier'} on the first click after the second expires`, async page => {
      await declineTwoQuotes(page, { expireSecondQuote: !retry, expireOnConfirm: retry })
      // 第三单按报价收，不再触发变价后的整排报价刷新，只应核一次客户选中的档位。
      await page.evaluate(() => { window.fakeHost.changedPrices = null })
      const dialog = payDialog(page)
      const before = (await called(page, 'quote')).length
      if (retry) {
        await page.locator('.xm-toast').getByRole('button', { name: '继续支付' }).click()
        await dialog.getByRole('button', { name: '确认并打开支付窗口' }).click()
        await dialog.getByText('支付已超时').waitFor()
        await dialog.getByRole('button', { name: '重新支付' }).click()
      } else {
        await option(page, '$20').click()
        await tier(page, '立即支付 ¥18').click()
      }
      await dialog.getByText('等待支付宝付款').waitFor()
      assert.match(await dialog.innerText(), /USR3/)
      const amount = retry ? 60 : 20
      assert.deepEqual((await called(page, 'quote')).slice(before), [[{ amount }]])
      assert.deepEqual(await called(page, 'createTopup'), [20, 60, amount].map(value => [{ amount: value, paymentMethod: 'alipay' }]))
      assert.deepEqual(await called(page, 'reopen'), retry ? [[{ tradeNo: 'USR2' }], [{ tradeNo: 'USR2', confirm: true }]] : [])
    })
  }

  for (const section of ['recharge', 'orders']) {
    check(`a background order expiry refreshes ${section} without removing the current checkout`, async page => {
      await declineTwoQuotes(page)
      if (section === 'orders') await tier(page, '订单发票').click()
      const row = (price) => settings(page).locator('.rec-row').filter({ hasText: price })
      const resume = (price) => row(price).getByRole('button', { name: '继续支付' })
      await resume('¥19.35').waitFor()
      await resume('¥56.70').waitFor()
      const reads = (await called(page, 'listOrders')).length
      await page.evaluate(() => {
        window.fakeHost.orders.find(({ tradeNo }) => tradeNo === 'USR1').status = 'expired'
        window.fakeHost.setPayment({ otherConfirmableTradeNos: [] })
      })
      await resume('¥19.35').waitFor({ state: 'detached' })
      await row('¥19.35').getByText('已过期').waitFor()
      assert.equal((await called(page, 'listOrders')).length, reads + 1)
      assert.equal(await resume('¥56.70').isEnabled(), true)
      assert.deepEqual(await called(page, 'reopen'), [])
      assert.equal((await called(page, 'createTopup')).length, 2)
    })
  }

  check('two declined checkout quotes remain resumable and the earlier one requires its own confirmation', async (page) => {
    await declineTwoQuotes(page, { hold: 'reopen' })
    const dialog = payDialog(page)
    await tier(page, '订单发票').click()
    const resume = (price) => settings(page).locator('.rec-row').filter({ hasText: price }).getByRole('button', { name: '继续支付' })
    await resume('¥56.70').waitFor()
    assert.equal(await tier(page, '继续支付').count(), 2)
    assert.deepEqual(await called(page, 'reopen'), [])
    await resume('¥19.35').click()
    await page.waitForFunction(() => !!window.fakeHost.release)
    assert.equal(await dialog.count(), 0)
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: 'USR1' }]])
    await page.evaluate(() => window.fakeHost.release())
    const confirm = dialog.getByRole('button', { name: '确认并打开支付窗口' })
    await confirm.waitFor()
    assert.match(await dialog.innerText(), /¥19\.35[\s\S]*原报价 ¥18\.00[\s\S]*USR1/)
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: 'USR1' }]])
    await confirm.click()
    await dialog.getByText('等待支付宝付款').waitFor()
    assert.match(await dialog.innerText(), /¥19\.35[\s\S]*USR1/)
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: 'USR1' }], [{ tradeNo: 'USR1', confirm: true }]])
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }], [{ amount: 60, paymentMethod: 'alipay' }]])
  })

  check('a receipt arriving during a slow acknowledgement remains visible and stops the balance purchase', async (page) => {
    const payment = { tradeNo: 'USR-check', kind: 'topup', stage: 'review', statusRevision: 3, methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, creditedUsd: 20, canReopen: false, acknowledged: false }
    await openRecharge(page, { payment, hold: 'acknowledge' })
    await payDialog(page).getByRole('button', { name: '关闭' }).click()
    await (await selectBalance(page)).click()
    await page.getByRole('dialog', { name: '确认再次付款' }).getByRole('button', { name: '仍要付款' }).click()
    await page.waitForFunction(() => !!window.fakeHost.release)
    await push(page, { stage: 'success' })
    await page.evaluate(() => window.fakeHost.release())
    await payDialog(page).getByText('充值成功').waitFor()
    assert.deepEqual(await called(page, 'acknowledge'), [[{ tradeNo: 'USR-check', stage: 'review', statusRevision: 3 }]])
    assert.deepEqual(await called(page, 'buyWithBalance'), [])
    assert.deepEqual(await called(page, 'createTopup'), [])
  })

  check('approving another payment cannot open or replace the held order that appears next', async (page) => {
    const payment = { tradeNo: 'USR-got', kind: 'topup', stage: 'crediting', statusRevision: 5, methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, creditedUsd: 20, canReopen: false, acknowledged: false }
    const afterAcknowledgement = { tradeNo: 'USR-held', kind: 'subscription', stage: 'unconfirmed', planId: 3, planTitle: '进阶套餐', payable: { amount: 10, currency: 'USD' }, confirmation: { quoted: null } }
    await openRecharge(page, { payment, afterAcknowledgement: [afterAcknowledgement] })
    await payDialog(page).getByRole('button', { name: '关闭' }).click()
    assert.deepEqual(await called(page, 'acknowledge'), [])
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').click()
    await page.getByRole('dialog', { name: '确认再次付款' }).getByRole('button', { name: '仍要付款' }).click()
    const dialog = payDialog(page)
    await dialog.getByText(/上一笔付款有了新结果/).waitFor()
    assert.match(await dialog.innerText(), /\$10\.00[\s\S]*USR-held/)
    assert.deepEqual(await called(page, 'acknowledge'), [[{ tradeNo: 'USR-got', stage: 'crediting', statusRevision: 5 }]])
    assert.deepEqual(await called(page, 'reopen'), [])
    await dialog.getByRole('button', { name: '确认并打开支付窗口' }).click()
    await dialog.getByText('等待支付宝付款').waitFor()
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: 'USR-held', confirm: true }]])
    assert.deepEqual(await called(page, 'createTopup'), [])
    assert.deepEqual(await called(page, 'createSubscription'), [])
  })

  check('after a restart two unread receipts lead to the interrupted third order before any new payment', async page => {
    const first = { ...priorOrder, tradeNo: 'USR-first', stage: 'success', canReopen: false }
    const second = { ...first, tradeNo: 'USR-second', statusRevision: 2 }
    const third = { ...priorOrder, tradeNo: 'USR-third', statusRevision: 3, canReopen: false }
    await openRecharge(page, { payment: first, afterAcknowledgement: [second, third] })
    const dialog = payDialog(page)
    for (const [index, receipt] of [first, second].entries()) {
      await dialog.getByText('充值成功').waitFor()
      await dialog.getByRole('button', { name: '完成' }).click()
      assert.deepEqual((await called(page, 'acknowledge'))[index], [{ tradeNo: receipt.tradeNo, stage: 'success', statusRevision: receipt.statusRevision }])
    }
    await dialog.getByText('USR-third').waitFor()
    assert.match(await dialog.innerText(), /正在确认/)
    assert.equal(await dialog.getByRole('button', { name: '重新打开支付窗口' }).count(), 0)
    assert.equal((await called(page, 'acknowledge')).length, 2)
    await dialog.getByRole('button', { name: '关闭' }).click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'reopen'), [])
    assert.deepEqual(await called(page, 'createTopup'), [])
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').click()
    await dialog.getByText('等待支付宝付款').waitFor()
    assert.deepEqual(await called(page, 'createTopup'), [[{ amount: 20, paymentMethod: 'alipay' }]])
  })

  check('after a restart the unfinished order is shown first and a new one needs another click', async (page) => {
    const payment = { tradeNo: 'USR-restart', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: false }
    await openRecharge(page, { payment })
    await payDialog(page).waitFor()
    assert.match(await payDialog(page).innerText(), /正在确认[\s\S]*USR-restart/)
    assert.equal(await payDialog(page).getByRole('button', { name: '重新打开支付窗口' }).count(), 0)
    assert.equal((await called(page, 'createTopup')).length, 0)
    await payDialog(page).getByRole('button', { name: '关闭' }).click()

    await option(page, '$20').click()
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await payDialog(page).getByText('等待支付宝付款').waitFor()
    assert.deepEqual(await called(page, 'acknowledge'), [[{ tradeNo: 'USR-restart', stage: 'confirming', statusRevision: 1 }]])
    assert.equal((await called(page, 'createTopup')).length, 1)
  })

  check('an order the customer has already closed stays quiet after a restart', async (page) => {
    const payment = { tradeNo: 'USR-seen', kind: 'topup', stage: 'unconfirmed', methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: true }
    await openRecharge(page, { payment })
    await option(page, '$20').waitFor()
    await push(page, { stage: 'expired' })
    await page.waitForTimeout(300)
    assert.equal(await payDialog(page).count(), 0)
    await option(page, '$20').click()
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await payDialog(page).getByText('等待支付宝付款').waitFor()
  })

  check('a payment that may have been taken can be closed but not paid again', async (page) => {
    await openRecharge(page)
    await option(page, '$20').click()
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await payDialog(page).waitFor()
    for (const stage of ['crediting', 'review', 'unconfirmed']) {
      await push(page, { stage, canReopen: false })
      assert.equal(await payDialog(page).getByRole('button', { name: '关闭' }).count(), 1)
      assert.equal(await payDialog(page).getByRole('button', { name: /重新支付|重新打开/ }).count(), 0)
      assert.doesNotMatch(await payDialog(page).innerText(), /未扣款/)
    }
    await payDialog(page).getByRole('button', { name: '关闭' }).click()
    assert.equal(await payDialog(page).count(), 0)
  })

  check('the balance is not spent on a plan while an online payment has no result', async (page) => {
    const payment = { tradeNo: 'USR-plan', kind: 'subscription', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 71.5, currency: 'CNY' }, topupAmount: null, creditedUsd: null, planId: 3, planTitle: '进阶套餐', createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: false }
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '订阅套餐' }).click()
    await settings(page).getByRole('radio', { name: /余额.*\$12\.50/ }).click()
    // The page has not heard about it yet; the main process already knows.
    await page.evaluate((value) => window.fakeHost.setQuietly(value), payment)
    await settings(page).getByRole('button', { name: '立即支付 $10' }).click()
    await payDialog(page).waitFor()
    assert.match(await payDialog(page).innerText(), /¥71\.50/)
    assert.equal((await called(page, 'buyWithBalance')).length, 0)
  })

  check('same-frame requests to continue payment only reopen the original order once', async (page) => {
    await openRecharge(page, { hold: 'reopen' })
    await option(page, '$20').click()
    await tier(page, '立即支付 ¥18').click()
    await payDialog(page).getByRole('button', { name: '取消' }).click()
    await page.evaluate(() => window.fakeHost.orders.unshift({ ...window.fakeHost.orders[0], id: 10, tradeNo: 'USR1', status: 'pending', completedAt: null }))
    await push(page, { stage: 'confirming', canReopen: true })
    await tier(page, '订单发票').click()
    const resume = tier(page, '继续支付')
    await resume.evaluate((button) => { button.click(); button.click() })
    await page.waitForFunction(() => !!window.fakeHost.release)
    await resume.click()
    assert.deepEqual(await called(page, 'reopen'), [[{ tradeNo: 'USR1' }]])
    await page.evaluate(() => window.fakeHost.release())
    await payDialog(page).waitFor()
    assert.equal((await called(page, 'createTopup')).length, 1)
  })

  check('an order continued from the orders page is shown again and never paid twice', async (page) => {
    await openRecharge(page)
    await option(page, '$20').click()
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await payDialog(page).getByRole('button', { name: '取消' }).click()
    await page.evaluate(() => window.fakeHost.orders.unshift({ ...window.fakeHost.orders[0], id: 10, tradeNo: 'USR1', status: 'pending', completedAt: null }))
    await push(page, { stage: 'confirming', canReopen: true })
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByRole('button', { name: '继续支付' }).click()
    await payDialog(page).waitFor()
    await push(page, { stage: 'confirming', canReopen: false })
    await payDialog(page).getByText('正在确认').waitFor()
    assert.equal((await called(page, 'createTopup')).length, 1)
  })

  check('money that was already received is not taken again without asking, by card or by balance', async (page) => {
    const payment = { tradeNo: 'USR-got', kind: 'topup', stage: 'crediting', methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: false }
    await openRecharge(page, { payment })
    await payDialog(page).getByText('已收到付款').waitFor()
    await payDialog(page).getByRole('button', { name: '关闭' }).click()
    const twice = page.getByRole('dialog', { name: '确认再次付款' })
    await option(page, '$20').click()
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await twice.getByText('上一笔付款已收到').waitFor()
    // Escape only closes this question: it is not consent, and the settings stay open.
    await page.keyboard.press('Escape')
    await twice.waitFor({ state: 'detached' })
    assert.equal((await called(page, 'createTopup')).length, 0)
    assert.equal(await settings(page).count(), 1)
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await twice.waitFor()
    await twice.getByRole('button', { name: '先不付款' }).click()
    assert.equal((await called(page, 'createTopup')).length, 0)
    await settings(page).getByRole('button', { name: '订阅套餐' }).click()
    await payDialog(page).or(settings(page).getByRole('radio', { name: /余额.*\$12\.50/ })).first().waitFor()
    await settings(page).getByRole('radio', { name: /余额.*\$12\.50/ }).click()
    await settings(page).getByRole('button', { name: '立即支付 $10' }).click()
    await twice.waitFor()
    assert.equal((await called(page, 'buyWithBalance')).length, 0)
    await twice.getByRole('button', { name: '仍要付款' }).click()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'buyWithBalance'))
    assert.equal((await called(page, 'buyWithBalance')).length, 1)
  })

  check('settings close when the account signs out', async (page) => {
    await openRecharge(page)
    await page.evaluate(() => window.fakeHost.emitAccount({ type: 'account-scope-reset', sessionRevision: 2, lease: null }))
    await settings(page).waitFor({ state: 'detached' })
    await page.evaluate(() => window.fakeHost.emitAccount({ type: 'session-changed', session: { ...window.fakeHost.session, sessionRevision: 3, lease: { siteId: 'xm', userId: 8, sessionRevision: 3 }, account: { userId: 8, username: '乙', displayName: '乙', group: 'default' } } }))
    await page.getByText('乙', { exact: true }).first().waitFor()
    assert.equal(await settings(page).count(), 0)
  })

  check('a decimal amount is refused instead of being rounded into another one', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '自定义金额' }).click()
    const input = settings(page).getByRole('textbox', { name: '自定义金额' })
    await input.fill('8.5')
    assert.equal(await input.inputValue(), '8.5')
    assert.equal(await settings(page).getByRole('button', { name: '只能填整数' }).isDisabled(), true)
    await input.press('Enter')
    assert.equal((await called(page, 'createTopup')).length, 0)
  })

  check('an order that could not be placed is reported once and never retried by itself', async (page) => {
    await openRecharge(page, { createFails: true })
    await option(page, '$20').click()
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await page.getByText('暂时连不上服务，请恢复连接后核对结果。').waitFor()
    await page.waitForTimeout(400)
    assert.equal((await called(page, 'createTopup')).length, 1)
    assert.equal(await payDialog(page).count(), 0)
  })

  check('same-frame recharge code submissions keep the first request busy until it returns', async (page) => {
    await openRecharge(page, { hold: 'redeem' })
    await tier(page, '使用充值码').click()
    const dialog = page.getByRole('dialog', { name: '使用充值码' })
    await dialog.getByRole('textbox', { name: '充值码' }).fill('GOOD')
    await dialog.locator('form').evaluate((form) => { form.requestSubmit(); form.requestSubmit() })
    await page.waitForFunction(() => !!window.fakeHost.release)
    assert.deepEqual(await called(page, 'redeem'), [[{ code: 'GOOD' }]])
    assert.equal(await dialog.getByRole('button', { name: '取消' }).isDisabled(), true)
    await page.keyboard.press('Escape')
    await dialog.getByText('正在使用').waitFor()
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText('$5.00 已到账，当前余额 $17.50').waitFor()
    assert.equal(await dialog.getByText('上一笔操作还在处理').count(), 0)
  })

  check('a late redemption cannot reopen a dialog dismissed during submission', async (page) => {
    await openRecharge(page, { hold: 'redeem' })
    await tier(page, '使用充值码').click()
    const dialog = page.getByRole('dialog', { name: '使用充值码' })
    await dialog.getByRole('textbox', { name: '充值码' }).fill('GOOD')
    const reads = (await called(page, 'listOrders')).length
    await dialog.getByRole('button', { name: '取消' }).evaluate((cancel) => {
      cancel.form.requestSubmit()
      cancel.click()
    })
    await dialog.waitFor({ state: 'detached' })
    await page.evaluate(() => window.fakeHost.release())
    await page.waitForFunction((before) => window.fakeHost.calls.filter(([name]) => name === 'listOrders').length > before, reads)
    await tier(page, '使用充值码').click()
    assert.equal(await dialog.getByRole('textbox', { name: '充值码' }).inputValue(), '')
    assert.equal((await called(page, 'redeem')).length, 1)
  })

  check('a recharge code reports why it failed and how much arrived', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '使用充值码' }).click()
    const dialog = page.getByRole('dialog', { name: '使用充值码' })
    await dialog.getByRole('button', { name: '使用', exact: true }).click()
    assert.deepEqual(await called(page, 'redeem'), [])
    await dialog.getByText('请输入充值码').waitFor()
    await dialog.getByRole('textbox', { name: '充值码' }).fill('BAD')
    await dialog.getByRole('button', { name: '使用', exact: true }).click()
    await dialog.getByText('兑换码无效或已使用，请核对兑换记录。').waitFor()
    await dialog.getByRole('textbox', { name: '充值码' }).fill('GOOD')
    await dialog.getByRole('button', { name: '使用', exact: true }).click()
    await dialog.getByText('$5.00 已到账，当前余额 $17.50').waitFor()
    assert.equal((await called(page, 'redeem')).length, 2)
  })

  check('a failed billing preference change restores the last confirmed choice even when the readback fails', async (page) => {
    await openRecharge(page, { balanceRefresh: 'stale', offlineAfterSave: true })
    await tier(page, '订阅套餐').click()
    const confirmed = settings(page).getByRole('radio', { name: '仅使用余额' })
    await confirmed.waitFor()
    await page.evaluate(() => { window.fakeHost.calls.length = 0 })
    await confirmed.click()
    await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'getSelf').length === 1)
    assert.equal(await confirmed.isChecked(), true)
    await settings(page).getByRole('radio', { name: '优先使用余额' }).click()
    await page.getByText('扣费顺序保存失败').waitFor()
    assert.equal((await called(page, 'getSelf')).length, 2)
    assert.equal(await confirmed.isChecked(), true)
    assert.deepEqual(await called(page, 'updatePreference'), [[{ preference: 'wallet_only' }], [{ preference: 'wallet_first' }]])
  })

  for (const action of ['check', 'restore']) {
    check('a lost preference reply stays unverified and lets the customer ' + action + ' without an automatic write', async (page) => {
      await openRecharge(page, { balanceRefresh: 'stale', billingPreference: 'subscription_only', losePreferenceReply: true })
      await tier(page, '订阅套餐').click()
      const choice = settings(page).locator('.plan-preference')
      const previous = choice.getByRole('radio', { name: '仅使用订阅' })
      const changed = choice.getByRole('radio', { name: '仅使用余额' })
      await previous.waitFor()
      if (action === 'check') await page.setViewportSize({ width: 853, height: 498 })
      await page.evaluate(() => { window.fakeHost.calls.length = 0 })
      await changed.click()
      await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'getSelf'))
      assert.match(await choice.innerText(), /还没核实/)
      assert.doesNotMatch(await settings(page).innerText(), /不使用余额|当前不从余额扣费/)
      const check = await tier(page, '重新核对').boundingBox()
      const choices = await choice.getByRole('radiogroup').boundingBox()
      assert.ok(check.x + check.width <= choices.x || check.y + check.height <= choices.y, JSON.stringify({ check, choices }))
      await tier(page, '重新核对').click()
      await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'getSelf').length === 2)
      assert.match(await choice.innerText(), /还没核实/)
      assert.deepEqual(await called(page, 'updatePreference'), [[{ preference: 'wallet_only' }]])
      await page.evaluate(() => { window.fakeHost.offline = false })
      if (action === 'check') {
        await tier(page, '重新核对').click()
        await choice.getByText('不使用订阅额度').waitFor()
        assert.equal(await changed.isChecked(), true)
        assert.deepEqual(await called(page, 'updatePreference'), [[{ preference: 'wallet_only' }]])
      } else {
        await previous.click()
        await choice.getByText('订阅额度用完后停止，不使用余额').waitFor()
        assert.equal(await previous.isChecked(), true)
        assert.deepEqual(await called(page, 'updatePreference'), [[{ preference: 'wallet_only' }], [{ preference: 'subscription_only' }]])
      }
      assert.doesNotMatch(await choice.innerText(), /还没核实/)
    })
  }

  check('a pending billing preference change cannot be displaced by a second click', async (page) => {
    await openRecharge(page, { balanceRefresh: 'stale', hold: 'updatePreference' })
    await tier(page, '订阅套餐').click()
    const pending = settings(page).getByRole('radio', { name: '仅使用余额' })
    await pending.click()
    await page.waitForFunction(() => !!window.fakeHost.release)
    await settings(page).getByRole('radio', { name: '优先使用余额' }).click()
    assert.equal(await pending.isChecked(), true)
    await page.evaluate(() => window.fakeHost.release())
    assert.deepEqual(await called(page, 'updatePreference'), [[{ preference: 'wallet_only' }]])
  })

  for (const section of ['recharge', 'subscription']) {
    check('a manual ' + section + ' retry recovers when it joins an older failed balance read', async (page) => {
      await openHost(page)
      if (section === 'subscription') {
        await page.getByRole('button', { name: /充值/ }).first().click()
        await option(page, '$20').waitFor()
      }
      await page.evaluate(() => {
        const host = window.fakeHost
        host.calls.length = 0
        host.offline = true
        // 主进程把并发的读取交给同一个请求。超时后余额没变，不会另发变化通知。
        host.oldBalance = new Promise((resolve) => {
          host.expire = () => {
            host.oldBalance = null
            resolve({ ok: false, error: { code: 'NETWORK_ERROR', customerMessage: '读取超时', retryable: true } })
          }
        })
      })
      if (section === 'subscription') await tier(page, '订阅套餐').click()
      else await page.getByRole('button', { name: /充值/ }).first().click()
      const retry = tier(page, '重新读取')
      await retry.waitFor()
      await page.evaluate(() => { window.fakeHost.offline = false })
      await retry.click()
      await settings(page).locator('.purchase-pay').waitFor()
      const joined = (await called(page, 'getBalance')).length
      assert.ok(joined >= 2)
      await page.evaluate(() => window.fakeHost.expire())
      if (section === 'subscription') {
        await settings(page).getByRole('radio', { name: /余额.*\$12\.50/ }).click()
        assert.equal(await tier(page, '立即支付 $10').isEnabled(), true)
      } else {
        await option(page, '$20').click()
        await settings(page).locator('.purchase-pay').getByText('$32.50').waitFor()
      }
      assert.equal((await called(page, 'getBalance')).length, joined + 1)
      for (const name of ['createTopup', 'buyWithBalance', 'createSubscription']) assert.deepEqual(await called(page, name), [])
    })

    check(`retrying the offline ${section} page reloads the balance and recent orders once without paying`, async (page) => {
      await openHost(page)
      await page.evaluate(() => { window.fakeHost.offline = true })
      await page.getByRole('button', { name: /充值/ }).first().click()
      if (section === 'subscription') await tier(page, '订阅套餐').click()
      const retry = tier(page, '重新读取')
      await retry.waitFor()
      await page.evaluate(() => {
        const { orders, calls } = window.fakeHost
        orders.push({ ...orders[0], id: 10, tradeNo: 'SUBUSR1000', paidAmount: 29 })
        calls.length = 0
        window.fakeHost.offline = false
      })
      await retry.click()
      const panel = settings(page).locator('.purchase-pay')
      await panel.waitFor()
      const expected = ['getBalance', 'getTopupInfo', 'listOrders']
      if (section === 'subscription') expected.push('listPlans', 'getSelf')
      const reads = await page.evaluate(() => window.fakeHost.calls.map(([name]) => name).filter((name) => name !== 'quote'))
      assert.deepEqual(reads.sort(), expected.sort())
      const orders = settings(page).locator('.order-table')
      if (section === 'subscription') {
        await orders.getByText('¥29.00').waitFor()
        await settings(page).getByRole('radio', { name: /余额.*\$12\.50/ }).click()
        assert.equal(await tier(page, '立即支付 $10').isEnabled(), true)
      } else {
        await orders.getByText('¥18.00').waitFor()
        await option(page, '$20').click()
        assert.equal(await panel.locator('strong').innerText(), '$12.50')
        await panel.getByText('$32.50', { exact: true }).waitFor()
        assert.equal(await tier(page, '立即支付 ¥18').isEnabled(), true)
      }
    })
  }

  check('a late balance read on retry cannot replace a newer balance event', async (page) => {
    await openHost(page)
    await page.evaluate(() => { window.fakeHost.offline = true })
    await page.getByRole('button', { name: /充值/ }).first().click()
    const retry = tier(page, '重新读取')
    await retry.waitFor()
    await page.evaluate(() => { window.fakeHost.offline = false; window.fakeHost.holdBalance = true })
    await retry.click()
    await option(page, '$20').waitFor()
    assert.equal(await page.evaluate(() => !!window.fakeHost.finishBalance), true)
    await page.evaluate(() => {
      window.fakeHost.settleEarlier()
      window.fakeHost.finishBalance()
    })
    await option(page, '$20').click()
    await settings(page).locator('.purchase-pay').getByText('$32.50').waitFor()
  })

  check('same-frame balance payments stay busy until the single purchase finishes', async (page) => {
    await openRecharge(page, { hold: 'buyWithBalance' })
    await tier(page, '订阅套餐').click()
    await settings(page).getByRole('radio', { name: /余额.*\$12\.50/ }).click()
    await tier(page, '立即支付 $10').evaluate((button) => { button.click(); button.click() })
    await page.waitForFunction(() => !!window.fakeHost.release)
    assert.deepEqual(await called(page, 'buyWithBalance'), [[{ planId: 3 }]])
    assert.equal(await tier(page, '正在下单').isDisabled(), true)
    await page.evaluate(() => window.fakeHost.release())
    await page.getByText('进阶套餐 已开通').waitFor()
    await tier(page, '立即支付 $10').waitFor()
    // 如果第一下回得很快，鼠标双击的第二下会落在已经恢复的按钮上。
    await tier(page, '立即支付 $10').dispatchEvent('click', { detail: 2 })
    assert.equal((await called(page, 'buyWithBalance')).length, 1)
    assert.equal(await page.getByText('上一笔操作还在处理').count(), 0)
  })

  async function selectBalance(page) {
    await tier(page, '订阅套餐').click()
    await settings(page).getByRole('radio', { name: /余额.*\$12\.50/ }).click()
    return settings(page).locator('.purchase-pay button')
  }

  check('balance purchase reserves the previous-order check and abandons it when the tab closes', async (page) => {
    await openRecharge(page)
    const buy = await selectBalance(page)
    await page.evaluate(() => { window.fakeHost.holdPrevious = true })
    await buy.click()
    await page.waitForFunction(() => !!window.fakeHost.finishPrevious)
    await tier(page, '订单发票').click()
    const reopened = await selectBalance(page)
    assert.equal(await reopened.isDisabled(), true)
    await page.evaluate(() => window.fakeHost.finishPrevious())
    await tier(page, '立即支付 $10').waitFor()
    assert.equal((await called(page, 'buyWithBalance')).length, 0)
    await reopened.click()
    await page.getByText('进阶套餐 已开通').waitFor()
    assert.equal((await called(page, 'buyWithBalance')).length, 1)
  })

  check('balance purchase stays locked after success until the subscription list is refreshed', async (page) => {
    await openRecharge(page, { balanceRefresh: 'hold' })
    const buy = await selectBalance(page)
    await buy.click()
    await page.waitForFunction(() => !!window.fakeHost.finishRefresh)
    await buy.evaluate((button) => button.click())
    assert.equal((await called(page, 'buyWithBalance')).length, 1)
    assert.equal(await buy.isDisabled(), true)
    await page.evaluate(() => window.fakeHost.finishRefresh())
    await settings(page).locator('.plan-current').waitFor()
    await tier(page, '立即支付 $10').waitFor()
    assert.equal(await buy.isEnabled(), true)
    assert.equal(await page.getByText(/订阅列表暂未更新/).count(), 0)
    assert.equal((await called(page, 'buyWithBalance')).length, 1)
  })

  check('balance purchase refresh reaches the current tab even when the original tab closed during purchase', async (page) => {
    await openRecharge(page, { hold: 'buyWithBalance', balanceRefresh: 'hold' })
    await (await selectBalance(page)).click()
    await page.waitForFunction(() => !!window.fakeHost.release)
    await tier(page, '订单发票').click()
    const buy = await selectBalance(page)
    assert.equal(await buy.isDisabled(), true)
    await page.evaluate(() => window.fakeHost.release())
    await page.waitForFunction(() => !!window.fakeHost.finishRefresh)
    assert.equal(await buy.isDisabled(), true)
    await page.evaluate(() => window.fakeHost.finishRefresh())
    await settings(page).locator('.plan-current').waitFor()
    await tier(page, '立即支付 $10').waitFor()
    assert.equal((await called(page, 'buyWithBalance')).length, 1)
  })

  check('balance purchase after a failed refresh needs a fresh consent and cancel never pays', async (page) => {
    await openRecharge(page, { balanceRefresh: 'fail' })
    const buy = await selectBalance(page)
    await buy.click()
    await page.waitForFunction(() => window.fakeHost.refreshFailed)
    await buy.click()
    const twice = page.getByRole('dialog', { name: '确认再次付款' })
    await twice.getByText(/进阶套餐/).first().waitFor()
    assert.match(await twice.innerText(), /余额.*\$10/)
    await twice.getByRole('button', { name: '先不付款' }).click()
    assert.equal((await called(page, 'buyWithBalance')).length, 1)
    await buy.click()
    await twice.getByRole('button', { name: '仍要付款' }).click()
    await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'buyWithBalance').length === 2)
    assert.deepEqual(await called(page, 'buyWithBalance'), [[{ planId: 3 }], [{ planId: 3 }]])
  })

  check('balance purchase with only an older matching record prompts after switching tabs, for that plan only', async (page) => {
    await openRecharge(page, { balanceRefresh: 'stale', twoPlans: true })
    const buy = await selectBalance(page)
    await buy.click()
    await page.getByText('进阶套餐 已开通').waitFor()
    await tier(page, '订单发票').click()
    const reopened = await selectBalance(page)
    await reopened.press('Enter')
    const twice = page.getByRole('dialog', { name: '确认再次付款' })
    await twice.waitFor()
    await page.keyboard.press('Escape')
    await twice.waitFor({ state: 'detached' })
    await settings(page).getByRole('radio', { name: /基础套餐/ }).click()
    await tier(page, '立即支付 $5').click()
    await page.getByText('基础套餐 已开通').waitFor()
    assert.deepEqual(await called(page, 'buyWithBalance'), [[{ planId: 3 }], [{ planId: 4 }]])
  })

  check('a plan shows its own currency and is bought once with the balance', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '订阅套餐' }).click()
    await settings(page).getByRole('radio', { name: /进阶套餐.*\$10.*每月额度 \$20/ }).waitFor()
    await settings(page).getByRole('radio', { name: /余额.*\$12\.50/ }).click()
    await settings(page).getByRole('button', { name: '立即支付 $10' }).click()
    await page.getByText('进阶套餐 已开通').waitFor()
    assert.deepEqual(await called(page, 'buyWithBalance'), [[{ planId: 3 }]])
    assert.equal((await called(page, 'createSubscription')).length, 0)
  })

  check('a recharge announcement leads to the recharge settings page', async (page) => {
    await openHost(page, { domains: ['payments', 'usage', 'invoice', 'announcements'] })
    await page.getByRole('button', { name: '去充值' }).click()
    await option(page, '$20').waitFor()
  })

  async function openRecentUsage(page, setup = {}) {
    await openRecharge(page, setup)
    await tier(page, '用量明细').click()
    const first = settings(page).locator('.usage-requests .rec-line').first()
    await first.waitFor()
    // 概览停留到缓存过期后，同一秒又记了 20 笔。模拟新一轮查询，不等真实的半分钟。
    await page.evaluate((dropOriginal) => {
      const { usageRows } = window.fakeHost
      usageRows.unshift(...Array.from({ length: 20 }, (_, index) => ({ ...usageRows[0], recordId: `later-${index}`, requestId: `new-${index}` })))
      if (dropOriginal) usageRows.splice(20, 1)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.fakeHost.copied = text } } })
    }, setup.dropOriginal)
    await first.click()
  }

  check('recent usage opens the original request on page two after twenty new records', async (page) => {
    await openRecentUsage(page)
    const list = settings(page)
    assert.equal(await list.locator('.rec-pager [aria-current="page"]').innerText(), '2')
    await list.getByRole('button', { name: '复制 req-0', exact: true }).click()
    assert.equal(await page.evaluate(() => window.fakeHost.copied), 'req-0')
    await list.getByRole('button', { name: '上一页' }).click()
    await list.locator('.rec-pager [aria-label="第 1 页"][aria-current="page"]').waitFor()
    assert.equal(await list.locator('.rec-details').count(), 0)
  })

  check('a late recent usage lookup cannot replace a newer search', async (page) => {
    await openRecentUsage(page, { holdUsagePage: 2 })
    await page.waitForFunction(() => window.fakeHost.releaseUsage)
    const list = settings(page)
    await list.getByPlaceholder('搜索请求编号').fill('new-1')
    await list.locator('.usage-requests .rec-line').click()
    await list.getByRole('button', { name: '复制 new-1' }).waitFor()
    await page.evaluate(() => window.fakeHost.releaseUsage())
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await list.locator('.rec-copy').innerText(), 'new-1')
  })

  check('missing recent usage prompts a refresh without expanding a different request', async (page) => {
    await openRecentUsage(page, { dropOriginal: true })
    await page.getByText('暂时找不到这笔记录，请重新打开用量明细刷新。').waitFor()
    assert.equal(await settings(page).locator('.rec-pager [aria-current="page"]').innerText(), '1')
    assert.equal(await settings(page).locator('.rec-details').count(), 0)
  })

  check('switching tabs cancels a late recent usage lookup and its refresh prompt', async (page) => {
    await openRecentUsage(page, { dropOriginal: true, holdUsagePage: 2 })
    await page.waitForFunction(() => window.fakeHost.releaseUsage)
    const list = settings(page)
    await list.getByRole('radio', { name: '概览' }).click()
    await list.getByText('最近使用').waitFor()
    await page.evaluate(() => window.fakeHost.releaseUsage())
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await list.getByText('最近使用').count(), 1)
    assert.equal(await page.getByText(/暂时找不到这笔记录/).count(), 0)
  })

  check('usage lists where every request was charged and exports what is filtered', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '用量明细' }).click()
    await settings(page).getByRole('radio', { name: '使用记录' }).click()
    await settings(page).getByText('不确定').first().waitFor()
    assert.match(await settings(page).innerText(), /API/)
    await settings(page).getByRole('button', { name: /扣费方式/ }).click()
    await page.getByRole('menuitemradio', { name: '退款' }).click()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name, query]) => name === 'listRequests' && query.outcome === 'refunded' && !('billing' in query)))
    await settings(page).getByRole('button', { name: /导出/ }).click()
    await page.getByText('已导出 2 条，文件名 用量明细.csv').waitFor()
    const [[exported]] = await called(page, 'export')
    assert.equal(exported.outcome, 'refunded')
    assert.equal('page' in exported, false)
  })

  async function openInvoices(page) {
    await openRecharge(page)
    await tier(page, '订单发票').click()
    await settings(page).getByRole('radio', { name: '发票' }).or(settings(page).getByRole('tab', { name: '发票' })).first().click()
  }

  async function requestUsage(page, unsaved) {
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    const usage = settings(page).getByRole('radio', { name: '使用记录' })
    await page.evaluate(() => window.fakeHost.requestUsage())
    await question.or(usage).first().waitFor()
    assert.equal(await question.isVisible(), Boolean(unsaved))
    if (unsaved) await question.getByText(`${unsaved}还没保存`).waitFor()
    else await usage.waitFor()
    return question
  }

  async function keepInvoiceDraft(page, label) {
    const question = await requestUsage(page, label)
    await question.getByRole('button', { name: '继续编辑' }).click()
    await question.waitFor({ state: 'detached' })
  }

  check('an invoice request stays protected through its profile editor until the user accepts the notification', async (page) => {
    await openInvoices(page)
    await tier(page, '开发票').click()
    const dialog = page.getByRole('dialog', { name: '开发票' })
    const email = dialog.getByRole('textbox', { name: '接收邮箱' })
    await email.fill('partial')
    await keepInvoiceDraft(page, '开票申请')
    assert.equal(await email.inputValue(), 'partial')
    await dialog.getByRole('button', { name: /^发票抬头/ }).click()
    await page.getByRole('button', { name: '新增抬头' }).click()
    const profile = page.getByRole('dialog', { name: '发票抬头' })
    await profile.getByText('新增抬头').waitFor()
    await keepInvoiceDraft(page, '开票申请')
    await profile.getByRole('button', { name: '取消' }).click()
    assert.equal(await email.inputValue(), 'partial')
    const question = await requestUsage(page, '开票申请')
    // “不保存”刚画出来时防双击，等客户能点再确认。
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 600)))))
    await question.getByRole('button', { name: '不保存' }).click()
    await settings(page).getByRole('radio', { name: '使用记录' }).waitFor()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'submit'), [])
  })

  check('an invoice profile survives declining a notification and stops blocking after save', async (page) => {
    await openInvoices(page)
    await tier(page, '管理').click()
    const profile = page.getByRole('dialog', { name: '发票抬头' })
    await profile.getByRole('button', { name: '编辑 示例工作室' }).click()
    const title = profile.getByRole('textbox', { name: '企业名称' })
    await title.fill('新的示例工作室')
    await keepInvoiceDraft(page, '发票抬头')
    assert.equal(await title.inputValue(), '新的示例工作室')
    assert.deepEqual(await called(page, 'saveProfile'), [])
    await profile.getByRole('button', { name: '保存' }).click()
    await profile.getByText('新的示例工作室').waitFor()
    assert.equal((await called(page, 'saveProfile')).length, 1)
    await requestUsage(page)
  })

  check('an invoice mailbox survives declining a notification and stops blocking after save or reopening unchanged', async (page) => {
    await openInvoices(page)
    await tier(page, '更改').click()
    const dialog = page.getByRole('dialog', { name: '接收邮箱' })
    const email = dialog.getByRole('textbox', { name: '接收邮箱' })
    await email.fill('new@example.test')
    await keepInvoiceDraft(page, '接收邮箱')
    assert.equal(await email.inputValue(), 'new@example.test')
    assert.deepEqual(await called(page, 'updateDefaults'), [])
    await dialog.getByRole('button', { name: '保存' }).click()
    await settings(page).getByText('new@example.test').waitFor()
    assert.deepEqual(await called(page, 'updateDefaults'), [[{ email: 'new@example.test' }]])
    await tier(page, '更改').click()
    await email.waitFor()
    await requestUsage(page)
  })

  check('same-frame invoice submissions with an edited mailbox send only one request', async (page) => {
    await openRecharge(page, { hold: 'submit' })
    await tier(page, '订单发票').click()
    await settings(page).getByText('支付宝').first().click()
    await tier(page, '开发票').click()
    const dialog = page.getByRole('dialog', { name: '开发票' })
    await dialog.getByRole('textbox', { name: '接收邮箱' }).fill('changed@example.com')
    await dialog.getByRole('button', { name: '提交申请' }).evaluate((button) => { button.click(); button.click() })
    await page.waitForFunction(() => !!window.fakeHost.release)
    const sent = await called(page, 'submit')
    assert.equal(sent.length, 1)
    assert.equal(sent[0][0].email, 'changed@example.com')
    assert.equal(await dialog.getByRole('button', { name: '取消' }).isDisabled(), true)
    await page.evaluate(() => window.fakeHost.release())
    await dialog.getByText('未收到结果，请先查看开票记录').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '提交申请' }).count(), 0)
  })

  check('an invoice whose result is unknown sends the customer to the records instead of offering to submit again', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByText('$20').or(settings(page).getByText('¥18.00')).first().waitFor()
    await settings(page).getByText('支付宝').first().click()
    await settings(page).getByRole('button', { name: '开发票' }).click()
    const dialog = page.getByRole('dialog', { name: '开发票' })
    await dialog.getByRole('button', { name: '提交申请' }).dblclick()
    await dialog.getByText('未收到结果，请先查看开票记录').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '提交申请' }).count(), 0)
    const submitted = await called(page, 'submit')
    assert.equal(submitted.length, 1)
    assert.deepEqual({ ...submitted[0][0], clientRequestId: undefined }, { purpose: { kind: 'new' }, profileId: 'p1', expectedProfileRevision: 1, email: 'demo@example.com', type: 'ordinary', orderRefs: ['o-9'], expectedAmountMinor: 1800, clientRequestId: undefined })
    await dialog.getByRole('button', { name: '查看开票记录' }).click()
    await settings(page).getByText('暂无开票记录').waitFor()
  })

  check('an invoice withdrawal sends the displayed request and revision once, then refreshes the row', async (page) => {
    await openRecharge(page, { invoicePages: 'withdraw' })
    const view = settings(page)
    await view.getByRole('button', { name: '订单发票' }).click()
    await view.getByRole('radio', { name: '发票' }).or(view.getByRole('tab', { name: '发票' })).first().click()
    await view.getByText('第1页工作室').click()
    await view.getByRole('button', { name: '撤回申请' }).click()
    const requests = await called(page, 'withdraw')
    assert.deepEqual(requests.map(([{ requestId, expectedRevision }]) => [requestId, expectedRevision]), [['request-23', 7]])
    assert.ok(requests[0][0].clientRequestId)
    await view.getByRole('button', { name: '重新申请' }).waitFor()
    assert.equal(await view.getByRole('button', { name: '撤回申请' }).count(), 0)
  })

  check('a page of invoice records that comes back after the list was read again is dropped', async (page) => {
    await openRecharge(page, { invoicePages: true })
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByRole('radio', { name: '发票' }).or(settings(page).getByRole('tab', { name: '发票' })).first().click()
    await settings(page).getByText('第1页工作室').waitFor()
    await settings(page).getByRole('button', { name: '更早的记录' }).click()
    await settings(page).getByText('第2页工作室').waitFor()
    await settings(page).getByRole('button', { name: '更早的记录' }).click()
    await page.waitForFunction(() => window.fakeHost.releasePage)
    await page.evaluate(() => window.fakeHost.emitInvoices())
    await settings(page).getByText('第2页工作室').waitFor({ state: 'detached' })
    await page.evaluate(() => window.fakeHost.releasePage())
    await page.waitForTimeout(200)
    assert.equal(await settings(page).getByText('第3页工作室').count(), 0)
    await settings(page).getByRole('button', { name: '更早的记录' }).click()
    await settings(page).getByText('第2页工作室').waitFor()
  })

  check('an invoice that is not on the first page is still found from its order', async (page) => {
    await openRecharge(page, { invoicePages: 'issued' })
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByText('¥18.00').last().click()
    await settings(page).getByRole('button', { name: '查看发票' }).click()
    await settings(page).getByText('第3页工作室').waitFor()
    await settings(page).getByText('91360200MA0000000X').waitFor()
    assert.deepEqual((await called(page, 'listInvoices')).flatMap(([query]) => query?.cursor ?? []), ['2', '3'])
  })

  check('the order list is read again when a payment settles', async (page) => {
    const payment = { tradeNo: 'USR950', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 27, currency: 'CNY' }, topupAmount: 30, creditedUsd: 30, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: true }
    await openRecharge(page, { payment })
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByText('¥18.00').first().waitFor()
    assert.equal(await settings(page).getByText('¥27.00').count(), 0)
    await page.evaluate(() => window.fakeHost.orders.unshift({ ...window.fakeHost.orders[0], id: 10, amount: 30, paidAmount: 27, tradeNo: 'USR950' }))
    await push(page, { stage: 'success' })
    await settings(page).getByText('¥27.00').first().waitFor()
  })

  check('an order older than the ones on hand is asked for once, after typing stops', async (shared) => {
    // 虚拟时钟属于整个浏览器上下文，别让后面的用例也跟着走，另开一页。
    await openHost(shared)
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: shared.viewportSize() })
    try {
      await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      // 机器忙的时候，两个字之间也会隔得比「停下来」还久。打字这一段让页面的时钟停着，打完再走。
      await page.clock.install({ time: new Date('2026-12-29T00:00:00Z') })
      await page.addInitScript(installFakeBridge)
      // 假数据的设置靠 window.name 带过去，先到同一个网址才带得动。
      await visit(page, shared.url(), '.composer')
      await openRecharge(page, { manyOrders: true })
      await settings(page).getByRole('button', { name: '订单发票' }).click()
      await settings(page).getByText(/仅统计最近/).waitFor()
      const search = settings(page).getByPlaceholder('搜索订单号')
      await search.fill('USR900')
      await settings(page).getByText('¥45.00').waitFor({ state: 'detached' })
      await search.fill('')
      await page.clock.pauseAt(new Date('2026-12-29T00:10:00Z'))
      await search.pressSequentially('USR-OLD-1')
      assert.deepEqual((await called(page, 'listOrders')).filter(([query]) => query.keyword), [])
      await page.clock.resume()
      await settings(page).getByText('¥66.00').first().waitFor()
      const searched = (await called(page, 'listOrders')).filter(([query]) => query.keyword)
      assert.deepEqual(searched.map(([{ keyword }]) => keyword), ['USR-OLD-1'])
    } finally {
      await page.close()
    }
  })

  check('support credits expand on the invoices tab without opening or sending an invoice', async (page) => {
    await openRecharge(page)
    await page.evaluate(() => {
      const { orders } = window.fakeHost.overview
      const credit = { ...orders[0], kind: 'adjustment', tradeNo: null, topupOrderId: null }
      orders.push(
        { ...credit, orderRef: 'credit-a', occurredAt: '2026-12-05T06:07:08Z', amountMinor: 525 },
        { ...credit, orderRef: 'credit-b', occurredAt: '2026-12-06T09:10:11Z', amountMinor: 650 },
        { ...credit, orderRef: 'credit-c', state: 'held', amountMinor: 900 },
      )
    })
    const view = settings(page)
    await view.getByRole('button', { name: '订单发票' }).click()
    await view.getByRole('radio', { name: '发票' }).or(view.getByRole('tab', { name: '发票' })).first().click()
    await view.getByText('¥29.75', { exact: true }).waitFor()
    const toggle = view.getByRole('button', { name: /含客服入账 2 笔/ })
    const list = view.getByRole('list', { name: '客服入账明细' })
    assert.equal(await toggle.count(), 1)
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(await list.isVisible(), false)
    await toggle.click()
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
    await view.getByText('客服入账不计入「订单」页的已支付笔数。').waitFor()
    assert.deepEqual(await list.locator('time').evaluateAll((items) => items.map((item) => item.dateTime)), ['2026-12-06T09:10:11Z', '2026-12-05T06:07:08Z'])
    const rows = await list.getByRole('listitem').allTextContents()
    assert.equal(rows.length, 2)
    assert.match(rows[0], /¥6\.50/)
    assert.match(rows[1], /¥5\.25/)
    assert.equal(await page.getByRole('dialog', { name: '开发票' }).count(), 0)
    await toggle.press('Enter')
    assert.equal(await list.isVisible(), false)
    await page.evaluate(() => {
      window.fakeHost.overview.minimumMinor = 3000
      window.fakeHost.overview.orders.find((order) => order.orderRef === 'credit-b').state = 'issued'
      window.fakeHost.emitInvoices()
    })
    await view.getByText('还差 ¥6.75 可开票').waitFor()
    assert.equal(await view.getByRole('button', { name: '开发票' }).isDisabled(), true)
    await view.getByRole('button', { name: /含客服入账 1 笔/ }).click()
    assert.equal(await list.getByRole('listitem').count(), 1)
    assert.match(await list.innerText(), /¥5\.25/)
    await page.evaluate(() => {
      window.fakeHost.overview.orders.find((order) => order.orderRef === 'credit-a').state = 'held'
      window.fakeHost.emitInvoices()
    })
    await view.getByText('还差 ¥12.00 可开票').waitFor()
    assert.equal(await list.count(), 0)
    assert.equal(await view.getByRole('button', { name: /客服入账/ }).count(), 0)
    assert.deepEqual(await called(page, 'submit'), [])
  })

  check('a refunded order cannot be invoiced from the orders or from the invoices', async (page) => {
    await openRecharge(page)
    await page.evaluate(() => { window.fakeHost.orders[0].status = 'refunded' })
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByText('已退款').first().click()
    await settings(page).getByText('USR900').waitFor()
    assert.equal(await settings(page).getByRole('button', { name: '开发票' }).count(), 0)
    await settings(page).getByRole('radio', { name: '发票' }).or(settings(page).getByRole('tab', { name: '发票' })).first().click()
    await settings(page).getByText('暂无可开票订单').waitFor()
    assert.equal(await settings(page).getByRole('button', { name: '开发票' }).isDisabled(), true)
  })

  check('settling the only order on the last page falls back to the page before it', async (page) => {
    const payment = { tradeNo: 'USR950', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 27, currency: 'CNY' }, topupAmount: 30, creditedUsd: 30, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: true }
    await openRecharge(page, { payment })
    await page.evaluate(() => {
      const { orders } = window.fakeHost
      const sample = { ...orders[0], status: 'success' }
      orders.splice(0, orders.length, ...Array.from({ length: 21 }, (_, index) => ({ ...sample, id: 100 + index, tradeNo: `USR1${String(index).padStart(2, '0')}`, paidAmount: 100 + index })))
    })
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByRole('button', { name: '第 2 页' }).click()
    await settings(page).getByText('¥120.00').waitFor({ state: 'detached' })
    await page.evaluate(() => window.fakeHost.orders.shift())
    await push(page, { stage: 'success' })
    await settings(page).getByText('¥119.00').waitFor()
  })

  check('an invoice list that could not be read at first shows up once a payment settles', async (page) => {
    const payment = { tradeNo: 'USR950', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 27, currency: 'CNY' }, topupAmount: 30, creditedUsd: 30, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: true }
    await openRecharge(page, { payment, failFirstOverview: true })
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByText('¥18.00').last().click()
    await settings(page).getByText('USR900').waitFor()
    assert.equal(await settings(page).getByRole('button', { name: '开发票' }).count(), 0)
    await page.evaluate(() => { window.fakeHost.overviewReads = 1 })
    await push(page, { stage: 'success' })
    await settings(page).getByRole('button', { name: '开发票' }).waitFor()
  })

  check('an earlier order that settles while a newer one waits updates the orders on screen', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByText('已过期').last().waitFor()
    const paid = await settings(page).getByText('已支付', { exact: true }).count()
    await page.evaluate(() => window.fakeHost.settleEarlier())
    await settings(page).getByText('已支付', { exact: true }).nth(paid).waitFor()
  })

  check('a slow first read of the invoice list does not undo a newer one', async (page) => {
    const payment = { tradeNo: 'USR950', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 27, currency: 'CNY' }, topupAmount: 30, creditedUsd: 30, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: true }
    await openRecharge(page, { payment, slowOverview: true })
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByText('¥18.00').first().waitFor()
    await page.evaluate(() => {
      const { orders, overview } = window.fakeHost
      orders.unshift({ ...orders[0], id: 10, amount: 30, paidAmount: 27, tradeNo: 'USR950' })
      overview.orders.unshift({ ...overview.orders[0], orderRef: 'o-10', amountMinor: 2700, tradeNo: 'USR950', topupOrderId: 10 })
    })
    await push(page, { stage: 'success' })
    await settings(page).getByText('¥27.00').first().waitFor()
    await page.evaluate(() => window.fakeHost.releaseOverview())
    await page.waitForTimeout(200)
    await settings(page).getByText('¥27.00').first().click()
    await settings(page).getByRole('button', { name: '开发票' }).waitFor({ timeout: 3000 })
  })

  check('a balance purchase without an answer is not sent twice unless the customer says so', async (page) => {
    await openRecharge(page, { lostBalancePurchase: true })
    await settings(page).getByRole('button', { name: '订阅套餐' }).click()
    await settings(page).getByRole('radio', { name: /余额.*\$12\.50/ }).click()
    const buy = settings(page).getByRole('button', { name: '立即支付 $10' })
    await buy.click()
    const dialog = page.getByRole('dialog', { name: '支付', exact: true })
    await dialog.getByText('暂未确认开通').waitFor()
    assert.equal(await dialog.getByText('订单号').count(), 0)
    await dialog.getByRole('button', { name: '关闭' }).last().click()
    await buy.click()
    const twice = page.getByRole('dialog', { name: '确认再次付款' })
    await twice.getByText('上一次购买未收到结果').waitFor()
    assert.equal((await called(page, 'buyWithBalance')).length, 1)
    await twice.getByRole('button', { name: '先不付款' }).click()
    assert.equal((await called(page, 'buyWithBalance')).length, 1)
    await buy.click()
    await twice.getByRole('button', { name: '仍要付款' }).click()
    await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'buyWithBalance').length === 2)
  })

  check('pages whose domain is not connected are not offered', async (page) => {
    await openHost(page, { domains: ['payments'] })
    await page.getByRole('button', { name: /充值/ }).first().click()
    await settings(page).waitFor()
    assert.equal(await settings(page).getByRole('button', { name: '用量明细' }).count(), 0)
    assert.equal(await settings(page).getByRole('button', { name: '订阅套餐' }).count(), 1)
  })
}
