import assert from 'node:assert/strict'

// 只在本机假主程序里读报价和用量。每次点“重新获取金额”只允许再问一次价格。
function installBillingReads({ stallQuote, siteId, paymentNeedsReview }) {
  // 档位在充值页打开时就预取，不能等选好金额后才挂起第一笔报价。
  if (stallQuote) {
    const schedule = window.setTimeout.bind(window)
    window.setTimeout = (callback, ms, ...args) => schedule(callback, ms === 15_000 ? 100 : ms, ...args)
  }
  const ok = (data) => ({ ok: true, data })
  const fail = (customerMessage) => ({ ok: false, error: { code: 'NETWORK_ERROR', customerMessage, retryable: true } })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => fail('暂不可用')) })
  const reads = window.billingReads = { quotes: 0, orders: 0, records: 0 }
  const listeners = new Set()
  window.orderHistory = {
    pages: [],
    changed(mode) {
      this.mode = mode
      for (const listen of listeners) listen({ type: 'balance-changed', sessionRevision: 1, balance: { siteId, displayAmount: 30 } })
    },
  }
  const domains = {
    payments: { subscribe: quiet, getCurrent: async () => ok(null) },
    usage: {
      getOverview: async ({ span }) => ok((await import('/xingmang/panels/fixtures/billing.ts')).buildUsageOverview(span, false)),
      listRequests: async ({ page, pageSize }) => {
        if (pageSize !== 7 && ++reads.records === 1) return fail('暂时读不到明细，请恢复连接后重试。')
        return ok({ page, pageSize, requests: [], total: 0, totalAmount: 0, conversationCount: null, requestCount: 0, imageCount: 0, dayTotals: [], coveredFrom: null })
      },
      subscribe: quiet,
    },
  }
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ subscribe: quiet, getSession: async () => ok((await import('/xingmang/panels/host/fake-bridge.ts')).createFakeSession({ lease: { siteId, userId: 7, sessionRevision: 1 } })) }),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId, userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: Object.keys(domains), failed: [] }), forSession: () => domains },
    billing: service({
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      getCapabilities: async () => ok({ siteId, supportsTopup: true }),
      getBalance: async () => ok({ displayAmount: 10 }),
      topup: {
        getTopupInfo: async () => ok({ paymentNeedsReview, amountOptions: [20], discounts: {}, minTopup: 1, paymentMethods: [{ type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 1 }] }),
        listTopupOrders: async ({ page, pageSize }) => {
          const history = window.orderHistory
          const mode = history.mode
          if (!mode || mode === 'empty') return ok({ paymentNeedsReview, orders: [], page, pageSize, total: 0 })
          history.pages.push(page)
          if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 1050))
          if (mode === 'stall' && page === 2) await new Promise((resolve) => { history.release = resolve })
          if (mode === 'failed' && page === 1) return fail('未能连接到订单服务。')
          const total = mode === 'slow' || mode === 'stall' ? 2000 : 1
          const orders = Array.from({ length: Math.min(pageSize, total) }, (_, offset) => {
            const id = total - (page - 1) * pageSize - offset
            const first = id === total
            const status = first ? (mode === 'pending' || mode === 'stall' ? 'pending' : 'success') : 'expired'
            const createdAt = '2026-12-28T03:00:00Z'
            return { id, tradeNo: 'USR' + id, amount: 20, paidAmount: 18, paidCurrency: 'CNY', paymentMethod: 'alipay',
              paymentProvider: 'epay', status, createdAt, completedAt: status === 'success' ? createdAt : null }
          })
          return ok({ paymentNeedsReview, orders, page, pageSize, total })
        },
        quoteTopupAmount: async ({ amount }) => {
          reads.quotes += 1
          if (stallQuote) {
            if (reads.quotes === 1) return new Promise((resolve) => {
              window.releaseQuote = () => resolve(ok({ amount, payableAmount: 19 }))
            })
            return ok({ amount, payableAmount: 18 })
          }
          if (reads.quotes === 1) return fail('暂时读不到实付金额，请恢复连接后重试。')
          if (reads.quotes === 2) throw new Error('raw quote exception')
          return ok({ amount: reads.quotes === 3 ? amount + 1 : amount, payableAmount: 18 })
        },
        createTopupPayment: async () => { reads.orders += 1; return fail('不能下单') },
      },
    }),
  }
}

export default function register({ check, open, visit }) {
  function checkBilling(name, run, { stallQuote = false, orderSite, paymentNeedsReview } = {}) {
    check(name, async (shared) => {
      await open('首页')
      const origin = new URL(shared.url()).origin
      const page = await shared.context().browser().newPage({ viewport: { width: 1200, height: 760 } })
      try {
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        if (orderSite) await page.clock.install({ time: new Date('2026-12-29T00:00:00Z') })
        await page.addInitScript(installBillingReads, { stallQuote, siteId: orderSite ?? 'xm', paymentNeedsReview })
        await visit(page, '/xingmang/panels/host/index.html', '.composer')
        await page.getByRole('button', { name: /充值/ }).first().click()
        if (orderSite) await page.clock.pauseAt(new Date('2026-12-29T01:00:00Z'))
        await run(page, page.getByRole('dialog', { name: '设置' }))
      } finally {
        await page.close()
      }
    })
  }

  async function openOrders(page, settings, mode) {
    await page.evaluate((next) => { window.orderHistory.mode = next }, mode)
    await settings.getByRole('button', { name: '订单发票' }).click()
  }

  checkBilling('a damaged payment notice opens orders and rechecks an empty list without paying', async (page, settings) => {
    await settings.getByRole('button', { name: '到账 $20', exact: true }).waitFor()
    assert.match(await settings.innerText(), /有一笔付款没核对上/)
    await settings.getByRole('button', { name: '查看订单', exact: true }).click()
    await settings.getByText('暂无订单', { exact: true }).waitFor()
    assert.match(await settings.innerText(), /有一笔付款没核对上/)
    await page.evaluate(() => { window.orderHistory.mode = 'paid' })
    await settings.getByRole('button', { name: '查看订单', exact: true }).click()
    await settings.getByText('已支付', { exact: true }).first().waitFor()
    assert.match(await settings.innerText(), /有一笔付款没核对上/)
    const search = settings.getByPlaceholder('搜索订单号')
    await search.fill('UNRELATED')
    await settings.getByText('没有符合条件的订单').waitFor()
    await settings.getByRole('button', { name: '查看订单', exact: true }).click()
    await settings.getByText('已支付', { exact: true }).first().waitFor()
    assert.equal(await search.inputValue(), '')
    assert.equal(await page.evaluate(() => window.billingReads.orders), 0)
  }, { orderSite: 'xm', paymentNeedsReview: true })

  for (const site of ['xm', 'api']) {
    for (const action of ['opening', 'settling']) {
      checkBilling(`order history completes twenty healthy pages when ${action} on ${site}`, async (page, settings) => {
        await openOrders(page, settings, action === 'opening' ? 'slow' : 'pending')
        if (action === 'settling') {
          await settings.getByText('待支付', { exact: true }).waitFor()
          assert.match(await settings.innerText(), /已支付 0 笔/)
          await page.evaluate(() => window.orderHistory.changed('slow'))
        }
        await page.waitForFunction((count) => window.orderHistory.pages.length === count, action === 'opening' ? 1 : 2)
        for (let i = 0; i < 20; i += 1) await page.clock.fastForward(1050)
        await settings.getByText('已支付', { exact: true }).first().waitFor({ timeout: 3000 })
        const summary = await settings.locator('.rec-summary').innerText()
        assert.match(summary, /已支付 1 笔，共 2000 笔订单/)
        assert.match(summary, /¥18\.00/)
        assert.doesNotMatch(await settings.innerText(), /待支付|超时|暂无订单/)
        assert.deepEqual(await page.evaluate(() => window.orderHistory.pages.slice(-20)), Array.from({ length: 20 }, (_, i) => i + 1))
        assert.equal(await page.evaluate(() => window.billingReads.orders), 0)
      }, { orderSite: site })
    }
  }

  checkBilling('order history keeps an unverified result hidden until a newer refresh succeeds', async (page, settings) => {
    await openOrders(page, settings, 'pending')
    await settings.getByText('待支付', { exact: true }).waitFor()
    await page.evaluate(() => window.orderHistory.changed('failed'))
    await settings.getByText(/未能连接到订单服务/).waitFor()
    await page.evaluate(() => window.orderHistory.changed('stall'))
    await page.waitForFunction(() => window.orderHistory.release !== undefined)
    await page.clock.fastForward(1000)
    assert.doesNotMatch(await settings.innerText(), /待支付|已支付 0 笔/)
    await page.evaluate(() => window.orderHistory.changed('paid'))
    await settings.getByText('已支付', { exact: true }).first().waitFor()
    await page.evaluate(() => window.orderHistory.release())
    await page.clock.fastForward(1000)
    assert.deepEqual(await page.evaluate(() => window.orderHistory.pages), [1, 1, 1, 2, 1])
    assert.match(await settings.innerText(), /已支付 1 笔，共 1 笔订单/)
    assert.doesNotMatch(await settings.innerText(), /尚未核实|待支付|暂无订单/)
    assert.equal(await page.evaluate(() => window.billingReads.orders), 0)
  }, { orderSite: 'api' })

  for (const mode of ['pending', 'empty']) {
    checkBilling(`order history marks a stale ${mode} result and retries only the read`, async (page, settings) => {
      await openOrders(page, settings, mode)
      await settings.getByText(mode === 'empty' ? '暂无订单' : '待支付', { exact: true }).waitFor()
      await page.evaluate(() => window.orderHistory.changed('stall'))
      await page.waitForFunction(() => window.orderHistory.release !== undefined)
      await page.clock.fastForward(15_000)
      await settings.getByText(/尚未核实/).waitFor({ timeout: 3000 })
      assert.match(await settings.innerText(), /读取超时/)
      assert.doesNotMatch(await settings.innerText(), /待支付|暂无订单|已支付 0 笔/)
      await page.evaluate(() => { window.orderHistory.mode = 'paid' })
      await settings.getByRole('button', { name: '重试', exact: true }).click()
      await settings.getByText('已支付', { exact: true }).first().waitFor()
      await page.evaluate(() => window.orderHistory.release())
      await page.clock.fastForward(1000)
      assert.match(await settings.innerText(), /已支付 1 笔，共 1 笔订单/)
      assert.doesNotMatch(await settings.innerText(), /尚未核实|待支付|暂无订单/)
      assert.deepEqual(await page.evaluate(() => window.orderHistory.pages.slice(-3)), [1, 2, 1])
      assert.equal(await page.evaluate(() => window.billingReads.orders), 0)
    }, { orderSite: 'xm' })
  }

  checkBilling('billing reads keep quote guidance and retries never place an order', async (page, settings) => {
    await settings.getByRole('button', { name: '到账 $20', exact: true }).click()
    const retry = settings.getByRole('button', { name: '重新获取金额' })
    await retry.waitFor()
    assert.match(await settings.innerText(), /暂时读不到实付金额，请恢复连接后重试。/)
    assert.equal(await page.evaluate(() => window.billingReads.quotes), 1)
    await settings.getByText('$30.00', { exact: true }).waitFor()
    for (const count of [2, 3]) {
      await retry.click()
      await page.waitForFunction((n) => window.billingReads.quotes === n, count)
      await retry.waitFor()
      assert.doesNotMatch(await settings.innerText(), /暂时读不到实付金额|raw quote exception|立即支付|上次报价|¥18/)
      assert.match(await settings.innerText(), /到账 \$20/)
      assert.match(await settings.getByRole('group', { name: '明细', exact: true }).innerText(), /充值[\s\S]*\$20\.00[\s\S]*充值后余额[\s\S]*\$30\.00/)
      if (count === 2) assert.match(await settings.innerText(), /暂时读不到，请稍后重试。/)
    }
    await retry.click()
    await settings.getByRole('button', { name: '立即支付 ¥18' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.billingReads), { quotes: 4, orders: 0, records: 0 })
  })

  checkBilling('a stalled billing quote can be retried and its late price is ignored', async (page, settings) => {
    await settings.getByRole('button', { name: '到账 $20', exact: true }).click()
    await settings.getByText('读取超时，请重试。').waitFor({ timeout: 5000 })
    assert.equal(await page.evaluate(() => window.billingReads.quotes), 1)
    await settings.getByRole('button', { name: '重新获取金额' }).click()
    await settings.getByRole('button', { name: '立即支付 ¥18' }).waitFor()
    await page.evaluate(() => {
      window.releaseQuote()
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    assert.match(await settings.innerText(), /立即支付 ¥18/)
    assert.doesNotMatch(await settings.innerText(), /读取超时|¥19/)
    assert.deepEqual(await page.evaluate(() => window.billingReads), { quotes: 2, orders: 0, records: 0 })
  }, { stallQuote: true })

  checkBilling('billing reads keep the usage records error until retry succeeds', async (page, settings) => {
    await settings.getByRole('button', { name: '用量明细' }).click()
    await settings.getByRole('radio', { name: '使用记录' }).click()
    const retry = settings.getByRole('button', { name: '重试' })
    await retry.waitFor()
    assert.match(await settings.innerText(), /暂时读不到明细，请恢复连接后重试。/)
    await retry.click()
    await settings.getByText('没有符合条件的记录').waitFor()
    assert.doesNotMatch(await settings.innerText(), /暂时读不到明细/)
    assert.equal(await page.evaluate(() => window.billingReads.records), 2)
  })
}
