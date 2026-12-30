import assert from 'node:assert/strict'

// 只给这两个场景装假主程序。近期订单读完以后，再模拟按单号查旧单时断网。
function installBillingBridge() {
  const scenario = new URLSearchParams(location.search).get('offline-billing')
  if (!scenario) return
  const ok = (data) => ({ ok: true, data })
  const fail = (customerMessage) => ({ ok: false, error: { code: 'NETWORK_ERROR', customerMessage, retryable: true } })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => fail('暂时无法连接。')) })
  const session = { authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, account: { userId: 7, username: 'demo', displayName: '示例', group: 'default' }, restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' } }
  const recent = { id: 9, amount: 20, paidAmount: 18, tradeNo: 'USR900', paymentMethod: 'alipay', paymentProvider: 'epay', createdAt: '2026-12-20T03:00:00Z', completedAt: '2026-12-20T03:01:00Z', status: 'success' }
  const queries = []
  window.orderQueries = queries
  window.balanceReads = 0
  const samples = () => import('/xingmang/panels/fixtures/billing.ts')
  const domains = {
    payments: { subscribe: quiet, getCurrent: async () => ok(null) },
    invoice: {
      subscribe: quiet,
      getOverview: async () => window.invoiceRestored ? ok((await samples()).buildInvoiceOverview()) : fail('暂时读不到开票资料。'),
      listRequests: async () => fail('暂时读不到开票记录。'),
    },
    usage: {
      subscribe: quiet,
      getOverview: async ({ span }) => window.usageRestored ? ok((await samples()).buildUsageOverview(span, false)) : fail('暂时读不到用量。'),
      listRequests: async ({ pageSize }) => pageSize === 7 ? ok({ requests: [] }) : fail('暂时读不到使用记录。'),
    },
  }
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }), reportReady: async () => ok({ recorded: true }) }),
    account: service({ subscribe: quiet, getSession: async () => ok(session) }),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    domains: { list: async () => ok({ ready: Object.keys(domains), failed: [] }), forSession: () => domains },
    billing: {
      subscribe: quiet,
      getBalance: async () => {
        window.balanceReads += 1
        return ok({ siteId: 'xm', quota: 500000, quotaPerUnit: 500000, quotaDisplayType: 'USD', displayAmount: 1 })
      },
      getCapabilities: async () => ok({ siteId: 'xm', supportsTopup: true, supportsSubscriptions: true }),
      subscription: { listPlans: async () => fail(window.retryReason ?? '暂时读不到套餐。'), getSelf: async () => fail('暂时读不到订阅。') },
      topup: {
        getTopupInfo: async () => fail(window.retryReason ?? '暂时读不到充值方式。'),
        listTopupOrders: async ({ page, pageSize, keyword }) => {
          queries.push(keyword ?? null)
          if (scenario === 'initial') return fail('暂时读不到最近订单。')
          if (!keyword) return ok({ page, pageSize, total: 2001, orders: [recent] })
          if (keyword === 'USR-BLANK') return fail('   ')
          if (keyword === 'USR-THROW') throw new Error('private exception')
          if (keyword === 'USR-SLOW') return new Promise((resolve) => { window.rejectLate = () => resolve(fail('上一笔查询超时。')) })
          if (keyword === 'USR-OLD' && queries.filter((entry) => entry === keyword).length === 1) return fail('网络已断开，请检查网络连接。')
          const orders = keyword === 'USR-OLD' ? [{ ...recent, id: 1, tradeNo: keyword, paidAmount: 66 }] : []
          return ok({ page, pageSize, total: orders.length, orders })
        },
      },
    },
  }
}

export default function register({ check, visit }) {
  let installed = false
  async function openBilling(page, scenario) {
    if (!installed) {
      await page.addInitScript(installBillingBridge)
      installed = true
    }
    await visit(page, '/xingmang/panels/host/index.html?offline-billing=' + scenario, '.composer')
    await page.getByRole('button', { name: /充值/ }).first().click()
    const dialog = page.getByRole('dialog', { name: '设置' })
    await dialog.waitFor()
    return dialog
  }

  check('offline billing keeps a failed older order search retryable and ignores late failures for another number', async (page) => {
    const dialog = await openBilling(page, 'search')
    await dialog.getByRole('button', { name: '订单发票' }).click()
    await dialog.getByText(/仅统计最近/).waitFor()
    const search = dialog.getByPlaceholder('搜索订单号')
    const card = dialog.locator('.rec-empty')
    await search.fill('USR-OLD')
    await card.waitFor()
    assert.equal(await card.locator('b').innerText(), '网络已断开，请检查网络连接。')
    assert.equal(await dialog.getByText('没有符合条件的订单').count(), 0)
    await card.getByRole('button', { name: '重新读取' }).click()
    await dialog.getByText('¥66.00').first().waitFor()
    assert.equal(await search.inputValue(), 'USR-OLD')
    await search.fill('USR-SLOW')
    await page.waitForFunction(() => !!window.rejectLate)
    await search.fill('USR-MISSING')
    await card.getByText('没有符合条件的订单').waitFor()
    await page.evaluate(() => window.rejectLate())
    await search.fill('')
    await dialog.getByText('¥18.00').first().waitFor()
    assert.equal(await page.getByText('上一笔查询超时。').count(), 0)
    const queries = await page.evaluate(() => window.orderQueries)
    assert.deepEqual(queries.filter(Boolean), ['USR-OLD', 'USR-OLD', 'USR-SLOW', 'USR-MISSING'])
    assert.equal(queries.slice(queries.indexOf('USR-OLD')).includes(null), false)
    for (const number of ['USR-BLANK', 'USR-THROW']) {
      await search.fill(number)
      await page.waitForFunction((value) => window.orderQueries.includes(value), number)
      await card.getByText('暂时读不到，请稍后重试。').waitFor()
      assert.equal(await card.getByRole('button', { name: '重新读取' }).isEnabled(), true)
      assert.doesNotMatch(await dialog.innerText(), /private exception|没有符合条件的订单/)
    }
  })

  check('offline billing shows the customer reason on all five pages with a retry button', async (page) => {
    const dialog = await openBilling(page, 'initial')
    async function checkFailure(message) {
      const card = dialog.locator('.rec-empty')
      await card.waitFor()
      assert.equal(await card.locator('b').innerText(), message)
      assert.equal(await card.getByRole('button', { name: '重新读取' }).isEnabled(), true)
    }
    async function retryPurchasePage(message) {
      const before = await page.evaluate((reason) => {
        window.retryReason = reason
        return { balance: window.balanceReads, orders: window.orderQueries.length }
      }, message)
      await dialog.locator('.rec-empty').getByRole('button', { name: '重新读取' }).click()
      await dialog.getByText(message, { exact: true }).waitFor()
      await checkFailure(message)
      assert.deepEqual(await page.evaluate(() => {
        delete window.retryReason
        return { balance: window.balanceReads, orders: window.orderQueries.length }
      }), { balance: before.balance + 1, orders: before.orders + 1 })
    }
    await checkFailure('暂时读不到充值方式。')
    await retryPurchasePage('充值方式读取超时。')
    await dialog.getByRole('button', { name: '订阅套餐' }).click()
    await checkFailure('暂时读不到套餐。')
    await retryPurchasePage('套餐读取超时。')
    await dialog.getByRole('button', { name: '用量明细' }).click()
    await checkFailure('暂时读不到用量。')
    await dialog.getByRole('radio', { name: '使用记录' }).click()
    await checkFailure('暂时读不到用量。')
    await page.evaluate(() => { window.usageRestored = true })
    await dialog.getByRole('button', { name: '重新读取' }).click()
    await dialog.getByText('暂时读不到使用记录。').waitFor()
    await checkFailure('暂时读不到使用记录。')
    await dialog.getByRole('button', { name: '订单发票' }).click()
    await checkFailure('暂时读不到最近订单。')
    await dialog.getByRole('radio', { name: '发票' }).click()
    await checkFailure('暂时读不到开票资料。')
    await page.evaluate(() => { window.invoiceRestored = true })
    await dialog.getByRole('button', { name: '重新读取' }).click()
    await dialog.getByText('暂时读不到开票记录。').waitFor()
    await checkFailure('暂时读不到开票记录。')
  })
}
