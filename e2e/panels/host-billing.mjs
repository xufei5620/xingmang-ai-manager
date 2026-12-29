import assert from 'node:assert/strict'

// 设置里的充值、订阅、用量、订单发票接上真数据以后的样子。用的是假接口：不联网，不下真单。

/** 在页面里跑。只有正式入口认 window.xingmangUi，预览页不受影响。 */
function installFakeBridge() {
  if (!window.location.pathname.includes('/panels/host/')) return
  const setup = JSON.parse(window.name || '{}')
  const ok = (data) => ({ ok: true, data })
  const fail = (code, customerMessage) => ({ ok: false, error: { code, customerMessage, retryable: false } })
  const calls = []
  const listeners = { account: new Set(), billing: new Set(), payments: new Set(), invoice: new Set() }
  const listen = (name) => (listener) => { listeners[name].add(listener); return () => listeners[name].delete(listener) }
  const emit = (name, event) => { for (const listener of [...listeners[name]]) listener(event) }
  const quiet = () => () => undefined
  let payment = setup.payment ?? null
  let balance = 12.5
  let orderNumber = 0
  const snapshot = () => ({ siteId: 'xm', quota: balance * 500_000, usedQuota: 0, quotaPerUnit: 500_000, quotaDisplayType: 'USD', usdExchangeRate: 7, displayAmount: balance })
  const setPayment = (next) => { payment = next; emit('payments', { type: 'payment-changed', sessionRevision: 1, payment }) }
  const newPayment = (change) => ({ tradeNo: `USR${orderNumber}`, stage: 'waiting', methodType: 'alipay', methodName: '支付宝', payable: null, topupAmount: null, creditedUsd: null, planId: null, planTitle: null, createdAt: new Date().toISOString(), expiresAt: null, canReopen: true, acknowledged: false, ...change })
  const plan = { id: 3, title: '进阶套餐', subtitle: '', priceAmount: 10, currency: 'USD', durationUnit: 'month', durationValue: 1, customSeconds: 0, allowBalancePay: true, allowWalletOverflow: true, maxPurchasePerUser: 0, totalAmount: 10_000_000, upgradeGroup: '', downgradeGroup: '', quotaResetPeriod: 'monthly', quotaResetCustomSeconds: 0, supportedProviders: ['epay'] }
  const orders = [
    { id: 9, amount: 20, paidAmount: 18, tradeNo: 'USR900', paymentMethod: 'alipay', paymentProvider: 'epay', createdAt: '2026-12-20T03:00:00Z', completedAt: '2026-12-20T03:01:00Z', status: 'success' },
    { id: 8, amount: 50, paidAmount: 45, tradeNo: 'USR800', paymentMethod: 'wxpay', paymentProvider: 'epay', createdAt: '2026-12-18T03:00:00Z', completedAt: null, status: 'expired' },
  ]
  const request = (index, change = {}) => ({ requestId: `req-${index}`, recordId: `r-${index}`, occurredAt: new Date(Date.now() - index * 60_000).toISOString(), sourceId: 'codex', origin: 'unmatched', conversationId: null, conversationTitle: null, keyName: null, model: 'gpt-demo', billing: { kind: 'balance' }, outcome: 'completed', amount: 0.5, inputTokens: 10, outputTokens: 20, cachedTokens: 0, imageCount: null, firstResponseMs: 100, durationMs: 1000, reasoningEffort: null, ...change })
  const usagePage = (query) => ({ page: query.page, pageSize: query.pageSize, total: 2, totalAmount: 1, conversationCount: null, requestCount: 2, imageCount: 0, dayTotals: [], coveredFrom: null, requests: [request(0), request(1, { billing: { kind: 'unknown' } })] })
  const profile = { id: 'p1', kind: 'business', title: '示例工作室', taxId: '91360200MA0000000X', email: 'demo@example.com', address: '', phone: '', bankName: '', bankAccount: '', revision: 1 }
  const overview = { capabilities: { siteId: 'xm', types: ['ordinary', 'special'], specialRequiredFields: ['address'], supportsReissue: false, supportsSendToEmail: false, supportsProfileRemoval: false }, minimumMinor: 1000, orders: [{ orderRef: 'o-9', kind: 'topup', state: 'available', planTitle: null, amountMinor: 1800, occurredAt: orders[0].createdAt, tradeNo: 'USR900', topupOrderId: 9 }], profiles: [profile], defaults: { profileId: 'p1', email: 'demo@example.com', type: 'ordinary' } }
  const invoiceRequest = (page) => ({ id: `page-${page}`, status: 'pending-review', type: 'ordinary', title: `第${page}页工作室`, taxId: '91360200MA0000000X', email: 'demo@example.com', amountMinor: 1800, orderRefs: ['o-9'], invoiceNumber: null, hasDocument: false, reissueRequested: false, reason: null, revision: 1, createdAt: `2026-12-1${page}T03:00:00Z`, issuedAt: null })
  const record = (name, act) => async (...args) => {
    calls.push([name, ...args])
    return act(...args)
  }
  // 首页和登录不归这里管，没写的方法一律说不支持。
  const partly = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => fail('UNSUPPORTED', '当前版本尚未接入')) })
  const session = { authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, account: { userId: 7, username: '示例', displayName: '示例', group: 'default' }, restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' } }
  const api = {
    account: partly({ getSession: async () => ok(session), subscribe: listen('account') }),
    chat: partly({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    window: { getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }), reportReady: async () => ok({ recorded: true }), restartApp: record('restartApp', async () => ok({ restarting: true })), subscribe: quiet },
    billing: {
      getCapabilities: async () => ok({ siteId: 'xm', supportsTopup: true, supportsRedemption: true, supportsAffiliateTransfer: true, affiliateTransferFullBalanceOnly: false, supportsInvoicePortal: true, supportsSubscriptions: true, supportsSubscriptionPreference: true, supportsSubscriptionOnlinePayment: true, supportsSubscriptionBalancePurchase: true, supportedSubscriptionProviders: ['epay'] }),
      getBalance: async () => ok(snapshot()),
      subscribe: listen('billing'),
      topup: {
        getTopupInfo: async () => ok({ onlineTopupEnabled: true, stripeTopupEnabled: false, creemTopupEnabled: false, waffoPancakeTopupEnabled: false, redemptionEnabled: true, paymentComplianceConfirmed: true, paymentComplianceTermsVersion: null, paymentMethods: [{ type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 3 }, { type: 'wxpay', displayName: 'wxpay', provider: 'epay', minTopup: 7 }], minTopup: 2, amountOptions: [20, 60], discounts: {} }),
        quoteTopupAmount: record('quote', async ({ amount }) => ok({ amount, payableAmount: amount * 0.9 })),
        createTopupPayment: record('createTopup', async ({ amount }) => {
          await new Promise((resolve) => setTimeout(resolve, 80))
          if (setup.createFails) return fail('NETWORK_ERROR', '暂时连不上服务，请恢复连接后核对结果。')
          orderNumber += 1
          setPayment(newPayment({ kind: 'topup', payable: { amount: amount * 0.9, currency: 'CNY' }, topupAmount: amount, creditedUsd: amount }))
          return ok({ opened: true, tradeNo: payment.tradeNo })
        }),
        closePaymentWindow: record('closeWindow', async () => { if (payment?.stage === 'waiting') setPayment({ ...payment, stage: 'confirming' }); return ok({ closed: true }) }),
        listTopupOrders: record('listOrders', async ({ page, pageSize, keyword }) => {
          if (setup.holdOrders) await new Promise((resolve) => { window.fakeHost.releaseOrders = resolve })
          if (setup.failOrders) return fail('NETWORK_ERROR', '暂时读不到充值记录')
          if (setup.emptyOrders) return ok({ page, pageSize, total: 0, orders: [] })
          if (keyword) return ok({ page, pageSize, total: 1, orders: [{ ...orders[0], id: 1, tradeNo: 'USR-OLD-1', paidAmount: 66 }].filter(({ tradeNo }) => tradeNo === keyword) })
          return ok({ page, pageSize, total: setup.manyOrders ? 2001 : orders.length, orders })
        }),
        redeemTopupCode: record('redeem', async ({ code }) => {
          if (code !== 'GOOD') return fail('REDEMPTION_INVALID', '兑换码无效或已使用，请核对兑换记录。')
          balance += 5
          return ok({ quotaAdded: 2_500_000 })
        }),
      },
      subscription: {
        listPlans: async () => ok([plan]),
        getSelf: async () => ok({ state: 'unsubscribed', billingPreference: 'subscription_first', activeSubscriptions: [], allSubscriptions: [] }),
        purchaseWithBalance: record('buyWithBalance', async () => {
          if (!setup.lostBalancePurchase) return ok({ purchased: true })
          setPayment(newPayment({ tradeNo: `balance-${calls.length}`, kind: 'subscription', stage: 'review', methodType: 'balance', methodName: '余额', planId: 3, planTitle: plan.title, payable: { amount: 10, currency: 'USD' }, canReopen: false }))
          return fail('NETWORK_ERROR', '暂时连不上服务')
        }),
        createSubscriptionPayment: record('createSubscription', async () => { orderNumber += 1; setPayment(newPayment({ kind: 'subscription', planId: 3, planTitle: plan.title, payable: { amount: 10, currency: 'USD' } })); return ok({ opened: true, tradeNo: payment.tradeNo, expiresAt: null }) }),
      },
    },
    domains: {
      list: async () => ok({ ready: setup.domains ?? ['payments', 'usage', 'invoice'], failed: setup.failedDomains ?? [] }),
      forSession: () => ({
        payments: {
          getCurrent: async () => ok(payment),
          check: record('check', async () => ok(payment)),
          reopen: record('reopen', async () => { setPayment({ ...payment, stage: 'waiting', acknowledged: false }); return ok(payment) }),
          acknowledge: record('acknowledge', async () => { if (payment) setPayment(['success', 'failed', 'expired'].includes(payment.stage) ? null : { ...payment, acknowledged: true }); return ok({ acknowledged: true }) }),
          subscribe: listen('payments'),
        },
        announcements: partly({
          getSnapshot: async () => ok({ loaded: true, items: [], unreadCount: 1, popupId: 'sale' }),
          open: async () => ok({ announcement: { id: 'sale', kind: 'recharge', title: '充值活动', preview: '', publishedAt: null, endsAt: null, unread: true, muted: false }, sections: [{ title: null, text: '活动进行中' }], image: null }),
          subscribe: quiet,
        }),
        usage: {
          getOverview: async () => ok({ capabilities: { siteId: 'xm', currency: 'USD', supportsConversations: setup.supportsConversations ?? false }, earliestDay: '2026-11-01', totalAmount: 1, daily: [], hourly: null, bySource: [{ sourceId: 'codex', amount: 1 }], byModel: [{ model: 'gpt-demo', sourceId: 'codex', amount: 1 }], coveredFrom: null }),
          listRequests: record('listRequests', async (query) => ok(usagePage(query))),
          listConversations: async () => setup.supportsConversations ? ok({ conversations: [] }) : fail('UNSUPPORTED', '不支持'),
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
            const page = Number(cursor ?? 1)
            if (page === 3 && setup.invoicePages !== 'issued') await new Promise((resolve) => { window.fakeHost.releasePage = resolve })
            return ok({ requests: [{ ...invoiceRequest(page), ...(setup.invoicePages === 'issued' ? { orderRefs: [page === 3 ? 'o-9' : `other-${page}`] } : {}) }], nextCursor: page < 3 ? String(page + 1) : null })
          }),
          updateDefaults: record('updateDefaults', async (change) => { overview.defaults = { ...overview.defaults, ...change }; return ok(overview.defaults) }),
          submitRequest: record('submit', async () => fail('RESULT_UNKNOWN', '未收到结果')),
          subscribe: listen('invoice'),
        },
      }),
    },
  }
  if (setup.invoicePages === 'issued') overview.orders[0].state = 'issued'
  window.xingmangUi = api
  window.fakeHost = { calls, session, orders, overview, emitAccount: (event) => emit('account', event), settleEarlier: () => { orders[1].status = 'success'; orders[1].completedAt = '2026-12-18T03:01:00Z'; emit('billing', { type: 'balance-changed', sessionRevision: 1, balance: snapshot() }) }, emitInvoices: () => emit('invoice', { type: 'invoices-changed', sessionRevision: 1 }), setQuietly: (value) => { payment = value }, setPayment: (change) => { if (change.stage === 'success') balance += payment.creditedUsd ?? 0; setPayment({ ...payment, ...change }) } }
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
    await settings(page).getByRole('button', { name: '$20', exact: true }).click()
    await settings(page).getByText('支付 ¥18，到账 $20', { exact: true }).waitFor()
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
    await settings(page).getByRole('button', { name: '$60', exact: true }).click()
    await settings(page).getByRole('button', { name: '立即支付 ¥54' }).click()
    await payDialog(page).getByRole('button', { name: '取消' }).click()
    assert.equal(await payDialog(page).count(), 0)
    assert.equal((await called(page, 'closeWindow')).length, 1)
    await page.getByRole('button', { name: '继续支付' }).click()
    await payDialog(page).waitFor()
    assert.equal((await called(page, 'createTopup')).length, 1)
    assert.equal((await called(page, 'reopen')).length, 1)
  })

  check('after a restart the unfinished order is shown first and a new one needs another click', async (page) => {
    const payment = { tradeNo: 'USR-restart', kind: 'topup', stage: 'confirming', methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: false }
    await openRecharge(page, { payment })
    await payDialog(page).waitFor()
    assert.match(await payDialog(page).innerText(), /正在确认[\s\S]*USR-restart/)
    assert.equal(await payDialog(page).getByRole('button', { name: '重新打开支付窗口' }).count(), 0)
    assert.equal((await called(page, 'createTopup')).length, 0)
    await payDialog(page).getByRole('button', { name: '关闭' }).click()

    await settings(page).getByRole('button', { name: '$20', exact: true }).click()
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await payDialog(page).getByText('等待支付宝付款').waitFor()
    assert.deepEqual(await called(page, 'acknowledge'), [[{ tradeNo: 'USR-restart' }]])
    assert.equal((await called(page, 'createTopup')).length, 1)
  })

  check('an order the customer has already closed stays quiet after a restart', async (page) => {
    const payment = { tradeNo: 'USR-seen', kind: 'topup', stage: 'unconfirmed', methodType: 'alipay', methodName: '支付宝', payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20, planId: null, planTitle: null, createdAt: '2026-12-26T10:00:00Z', expiresAt: null, canReopen: false, acknowledged: true }
    await openRecharge(page, { payment })
    await settings(page).getByRole('button', { name: '$20', exact: true }).waitFor()
    await push(page, { stage: 'expired' })
    await page.waitForTimeout(300)
    assert.equal(await payDialog(page).count(), 0)
    await settings(page).getByRole('button', { name: '$20', exact: true }).click()
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await payDialog(page).getByText('等待支付宝付款').waitFor()
  })

  check('a payment that may have been taken can be closed but not paid again', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '$20', exact: true }).click()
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

  check('an order continued from the orders page is shown again and never paid twice', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '$20', exact: true }).click()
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
    await settings(page).getByRole('button', { name: '$20', exact: true }).click()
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
    await settings(page).getByRole('button', { name: '$20', exact: true }).click()
    await settings(page).getByRole('button', { name: '立即支付 ¥18' }).click()
    await page.getByText('暂时连不上服务，请恢复连接后核对结果。').waitFor()
    await page.waitForTimeout(400)
    assert.equal((await called(page, 'createTopup')).length, 1)
    assert.equal(await payDialog(page).count(), 0)
  })

  check('a recharge code reports why it failed and how much arrived', async (page) => {
    await openRecharge(page)
    await settings(page).getByRole('button', { name: '使用充值码' }).click()
    const dialog = page.getByRole('dialog', { name: '使用充值码' })
    await dialog.getByRole('textbox', { name: '充值码' }).fill('BAD')
    await dialog.getByRole('button', { name: '使用', exact: true }).click()
    await dialog.getByText('兑换码无效或已使用，请核对兑换记录。').waitFor()
    await dialog.getByRole('textbox', { name: '充值码' }).fill('GOOD')
    await dialog.getByRole('button', { name: '使用', exact: true }).click()
    await dialog.getByText('$5.00 已到账，当前余额 $17.50').waitFor()
    assert.equal((await called(page, 'redeem')).length, 2)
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
    await settings(page).getByRole('button', { name: '$20', exact: true }).waitFor()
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

  check('an order older than the ones on hand is asked for once, after typing stops', async (page) => {
    await openRecharge(page, { manyOrders: true })
    await settings(page).getByRole('button', { name: '订单发票' }).click()
    await settings(page).getByText(/仅统计最近/).waitFor()
    const search = settings(page).getByPlaceholder('搜索订单号')
    await search.fill('USR900')
    await settings(page).getByText('¥45.00').waitFor({ state: 'detached' })
    await search.fill('')
    await search.pressSequentially('USR-OLD-1', { delay: 20 })
    await settings(page).getByText('¥66.00').first().waitFor()
    const searched = (await called(page, 'listOrders')).filter(([query]) => query.keyword)
    assert.deepEqual(searched.map(([{ keyword }]) => keyword), ['USR-OLD-1'])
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
