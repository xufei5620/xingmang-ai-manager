import assert from 'node:assert/strict'

// 只在本机假主程序里读报价和用量。每次点“重新获取金额”只允许再问一次价格。
function installBillingReads(stallQuote) {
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
    account: service({ subscribe: quiet, getSession: async () => ok((await import('/xingmang/panels/host/fake-bridge.ts')).createFakeSession()) }),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: Object.keys(domains), failed: [] }), forSession: () => domains },
    billing: service({
      subscribe: quiet,
      getCapabilities: async () => ok({ siteId: 'xm', supportsTopup: true }),
      getBalance: async () => ok({ displayAmount: 10 }),
      topup: {
        getTopupInfo: async () => ok({ amountOptions: [20], discounts: {}, minTopup: 1, paymentMethods: [{ type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 1 }] }),
        listTopupOrders: async () => ok({ orders: [] }),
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
  function checkBilling(name, run, { stallQuote = false } = {}) {
    check(name, async (shared) => {
      await open('首页')
      const origin = new URL(shared.url()).origin
      const page = await shared.context().browser().newPage({ viewport: { width: 1200, height: 760 } })
      try {
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await page.addInitScript(installBillingReads, stallQuote)
        await visit(page, '/xingmang/panels/host/index.html', '.composer')
        await page.getByRole('button', { name: /充值/ }).first().click()
        await run(page, page.getByRole('dialog', { name: '设置' }))
      } finally {
        await page.close()
      }
    })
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
