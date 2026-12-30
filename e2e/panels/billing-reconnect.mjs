import assert from 'node:assert/strict'

// 同源假桥。只给这一组用例装，所有可能写入、付款、发邮件或复制密钥的方法都记作意外调用。
function installReconnectBridge() {
  if (!location.search.includes('billing-reconnect')) return
  const state = window.reconnectReads = { failures: {}, calls: [], writes: [] }
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (methods) => new Proxy(methods, { get: (target, key) => target[key] ?? (async () => {
    state.writes.push(key)
    return { ok: false, error: { code: 'REFUSED', customerMessage: '不能写入', retryable: false } }
  }) })
  const read = (name, value) => async (input) => {
    state.calls.push([name, input])
    const error = state.failures[name]
    if (name === state.hold) await state.pending
    if (error) return { ok: false, error: { code: error, customerMessage: name + '读取失败', retryable: error !== 'REFUSED' } }
    return ok(await value(input))
  }
  const samples = () => import('/xingmang/panels/fixtures/billing.ts')
  const accessListeners = new Set()
  state.changeAccess = (sessionRevision) => {
    state.sessionRevision = sessionRevision
    for (const listener of accessListeners) listener({ type: 'access-changed', sessionRevision })
  }
  const domains = {
    payments: service({ subscribe: quiet, getCurrent: async () => ok(null) }),
    invoice: service({
      subscribe: quiet,
      getOverview: read('开票资料', async () => (await samples()).buildInvoiceOverview()),
      listRequests: (query) => read(query?.cursor ? '更早发票' : '开票记录', async () => {
        if (!state.pages) return { requests: [], nextCursor: null }
        const { issuedInvoices } = await samples()
        const cursor = query?.cursor
        return { requests: [{ ...issuedInvoices[0], id: cursor ?? '1', title: cursor ? '之前的发票' : '最新的发票' }], nextCursor: cursor ? null : '2' }
      })(query),
    }),
    access: service({
      subscribe: (listener) => {
        accessListeners.add(listener)
        return () => accessListeners.delete(listener)
      },
      list: read('密钥', () => ({ entries: [], sessionRevision: state.sessionRevision ?? 1, canEnable: true })),
      listModelScopes: read('模型', () => [{ scopeId: 'default', label: '全部模型' }]),
    }),
    usage: service({
      subscribe: quiet,
      getOverview: read('概览', async ({ span }) => (await samples()).buildUsageOverview(span, false)),
      listRequests: (query) => read(query.pageSize === 7 ? '最近用量' : '使用记录', () => ({
        ...query, requests: [], total: 0, totalAmount: 0, conversationCount: null, requestCount: 0, imageCount: 0, dayTotals: [], coveredFrom: null,
      }))(query),
    }),
  }
  const owner = { siteId: 'xm', userId: 7 }
  window.xingmangUi = {
    window: { subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }), reportReady: async () => ok({ recorded: true }) },
    account: { subscribe: quiet, getProfile: async () => ({ ok: false }), getSession: async () => ok((await import('/xingmang/panels/host/fake-bridge.ts')).createFakeSession({ lease: { ...owner, sessionRevision: 1 } })) },
    chat: { subscribe: quiet, getConversationStatus: async () => ({ ok: false }), listConversations: async () => ok({ items: [], nextCursor: null }), listDrafts: async () => ok({ owner, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) },
    domains: { list: async () => ok({ ready: Object.keys(domains), failed: [] }), forSession: () => domains },
    billing: service({
      subscribe: quiet,
      getCapabilities: async () => ok({ siteId: 'xm', supportsTopup: true, supportsSubscriptions: true }),
      getBalance: read('余额', () => ({ siteId: 'xm', displayAmount: 12 })),
      topup: service({
        getTopupInfo: read('充值方式', () => ({ amountOptions: [20], minTopup: 1, discounts: {}, paymentMethods: [{ type: 'alipay', provider: 'epay', displayName: '支付宝', minTopup: 1 }] })),
        quoteTopupAmount: read('报价', ({ amount }) => ({ amount, payableAmount: 18 })),
        listTopupOrders: (query) => read(query.keyword ? '旧订单' : '订单', ({ page, pageSize, keyword }) => {
          if (!state.partial) return { page, pageSize, total: 0, orders: [] }
          const order = { id: page, tradeNo: keyword ?? 'USR' + page, amount: 20, paidAmount: keyword ? 66 : 18, paymentMethod: 'alipay', paymentProvider: 'epay', status: 'success', createdAt: '2026-12-20T03:00:00Z', completedAt: '2026-12-20T03:01:00Z' }
          return { page, pageSize, total: keyword ? 1 : 2001, orders: [order] }
        })(query),
      }),
      subscription: service({
        listPlans: read('套餐', () => []),
        getSelf: read('订阅', () => ({ activeSubscriptions: [], allSubscriptions: [] })),
      }),
    }),
  }
}

export default function register({ check, visit }) {
  let installed = false
  function scenario(name, run) {
    check('billing reconnect ' + name, async (page) => {
      if (!installed) {
        await page.addInitScript(installReconnectBridge)
        installed = true
      }
      await visit(page, '/xingmang/panels/host/index.html?billing-reconnect', '.composer')
      await page.getByRole('button', { name: /充值/ }).first().click()
      const settings = page.getByRole('dialog', { name: '设置' })
      await settings.locator('.purchase-pay').waitFor()
      await page.waitForFunction(() => window.reconnectReads.calls.some(([key]) => key === '报价'))
      await page.evaluate(() => { window.reconnectReads.calls.length = 0 })
      await run(page, settings)
      assert.deepEqual(await page.evaluate(() => window.reconnectReads.writes), [])
    })
  }

  async function fail(page, failures, hold) {
    await page.evaluate(({ failures, hold }) => {
      const state = window.reconnectReads
      state.failures = failures
      state.hold = hold
      if (hold) state.pending = new Promise((resolve) => {
        state.release = () => { state.hold = undefined; resolve() }
      })
    }, { failures, hold })
  }

  async function online(page, clearFailures = true) {
    await page.evaluate((clearFailures) => {
      if (clearFailures) window.reconnectReads.failures = {}
      for (let i = 0; i < 3; i += 1) window.dispatchEvent(new Event('online'))
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, clearFailures)
  }

  async function reads(page, names) {
    const calls = await page.evaluate((names) => window.reconnectReads.calls.map(([key]) => key).filter((key) => names.includes(key)), names)
    return calls.sort()
  }

  // 开发模式会装两次首屏。清掉挂载期的请求，只数本次恢复或点击。
  async function resetReads(page) {
    await page.evaluate(() => { window.reconnectReads.calls.length = 0 })
  }

  const network = 'NETWORK_ERROR'
  const reload = (settings) => settings.getByRole('button', { name: '重新读取', exact: true })
  for (const subscription of [true, false]) {
    scenario('recovers ' + (subscription ? 'subscriptions' : 'recharge') + ' and its balance and orders once without paying', async (page, settings) => {
      await settings.getByRole('button', { name: '用量明细' }).click()
      await fail(page, { 余额: network, 订单: network, 充值方式: network, 套餐: network })
      await settings.getByRole('button', { name: subscription ? '订阅套餐' : '余额充值', exact: true }).click()
      await settings.getByText(subscription ? '套餐读取失败' : '充值方式读取失败').waitFor()
      const wanted = ['余额', '订单', '充值方式', ...(subscription ? ['套餐', '订阅'] : [])]
      const before = await reads(page, wanted)
      await online(page)
      assert.deepEqual(await reads(page, wanted), [...before, ...wanted].sort())
      await settings.getByText(subscription ? '暂无可购买的套餐' : '充值金额', { exact: true }).waitFor()
      await online(page)
      assert.deepEqual(await reads(page, wanted), [...before, ...wanted].sort())
    })
  }

  for (const disconnected of [true, false]) {
    scenario('counts ' + (disconnected ? 'a second disconnect and reconnect' : 'duplicate online events only once') + ' during a failing recharge retry', async (page, settings) => {
      await settings.getByRole('button', { name: '用量明细' }).click()
      await fail(page, { 充值方式: network })
      await settings.getByRole('button', { name: '余额充值', exact: true }).click()
      const failure = settings.getByText('充值方式读取失败')
      await failure.waitFor()
      await resetReads(page)
      await fail(page, { 充值方式: network }, '充值方式')
      await online(page, false)
      if (disconnected) await page.evaluate(() => window.dispatchEvent(new Event('offline')))
      await online(page)
      assert.deepEqual(await reads(page, ['充值方式']), ['充值方式'])
      await page.evaluate(() => {
        window.reconnectReads.release()
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      })
      assert.deepEqual(await reads(page, ['充值方式']), disconnected ? ['充值方式', '充值方式'] : ['充值方式'])
      if (disconnected) await settings.getByText('充值金额', { exact: true }).waitFor()
      else await failure.waitFor()
    })
  }

  for (const trigger of ['online', 'manual']) {
    scenario('coalesces four reread clicks during a pending ' + trigger + ' recent order refresh', async (page, settings) => {
      await settings.getByRole('button', { name: '用量明细' }).click()
      await fail(page, { 订单: network })
      await settings.getByRole('button', { name: '余额充值', exact: true }).click()
      const failure = settings.getByText('订单读取失败')
      await failure.waitFor()
      await settings.getByRole('button', { name: /到账 \$20/ }).click()
      await settings.getByRole('button', { name: '立即支付 ¥18' }).waitFor()
      await resetReads(page)
      await fail(page, {}, '订单')
      if (trigger === 'online') await online(page)
      else await reload(settings).click()
      await reload(settings).evaluate((button) => {
        for (let i = 0; i < 4; i += 1) button.click()
      })
      await page.evaluate(() => window.reconnectReads.release())
      await failure.waitFor({ state: 'hidden' })
      assert.deepEqual(await reads(page, ['订单', '余额', '充值方式', '报价']), ['订单'])
      assert.equal(await settings.getByRole('button', { name: '立即支付 ¥18' }).isEnabled(), true)
    })
  }

  scenario('discards a pending second reconnect when the order number changes', async (page, settings) => {
    await page.evaluate(() => { window.reconnectReads.partial = true })
    await fail(page, { 旧订单: network })
    await settings.getByRole('button', { name: '订单发票' }).click()
    await settings.getByText(/仅统计最近/).waitFor()
    const search = settings.getByPlaceholder('搜索订单号')
    await search.fill('USR-OLD')
    await settings.getByText('旧订单读取失败').waitFor()
    await resetReads(page)
    await fail(page, { 旧订单: network }, '旧订单')
    await online(page, false)
    await page.evaluate(() => window.dispatchEvent(new Event('offline')))
    await online(page)
    await fail(page, {})
    await search.fill('USR-NEW')
    await settings.getByText('¥66.00').first().waitFor()
    await page.evaluate(() => window.reconnectReads.release())
    await online(page)
    assert.equal(await search.inputValue(), 'USR-NEW')
    assert.deepEqual(await page.evaluate(() => window.reconnectReads.calls.filter(([key]) => key === '旧订单').map(([, query]) => query.keyword)), ['USR-OLD', 'USR-NEW'])
    assert.equal(await settings.getByText('旧订单读取失败').count(), 0)
  })

  scenario('restores a failed selected quote without changing the amount or creating a payment', async (page, settings) => {
    await fail(page, { 报价: network })
    await settings.getByRole('button', { name: '自定义金额' }).click()
    const amount = settings.getByRole('textbox', { name: '自定义金额' })
    await amount.fill('36')
    await settings.getByText('报价读取失败').waitFor()
    await online(page)
    assert.deepEqual(await reads(page, ['报价']), ['报价', '报价'])
    await settings.getByRole('button', { name: '立即支付 ¥18' }).waitFor()
    assert.equal(await amount.inputValue(), '36')
  })

  scenario('manually reloads just the missing balance and recent orders without losing a selected amount', async (page, settings) => {
    await settings.getByRole('button', { name: '用量明细' }).click()
    await fail(page, { 余额: network, 订单: network })
    await settings.getByRole('button', { name: '余额充值', exact: true }).click()
    await settings.getByRole('button', { name: /到账 \$20/ }).click()
    await settings.getByRole('button', { name: '立即支付 ¥18' }).waitFor()
    assert.equal(await reload(settings).count(), 1)
    await resetReads(page)
    await fail(page, {})
    await reload(settings).click()
    await settings.locator('.purchase-pay').getByText('$12.00').waitFor()
    assert.equal(await settings.getByRole('button', { name: '立即支付 ¥18' }).isEnabled(), true)
    assert.deepEqual(await reads(page, ['订单', '余额', '充值方式', '报价']), ['订单', '余额'].sort())
  })

  scenario('recovers only the older order query and keeps its number', async (page, settings) => {
    await page.evaluate(() => { window.reconnectReads.partial = true })
    await fail(page, { 旧订单: network })
    await settings.getByRole('button', { name: '订单发票' }).click()
    await settings.getByText(/仅统计最近/).waitFor()
    const search = settings.getByPlaceholder('搜索订单号')
    await search.fill('USR-OLD')
    await settings.getByText('旧订单读取失败').waitFor()
    await resetReads(page)
    await online(page)
    await settings.getByText('¥66.00').first().waitFor()
    assert.equal(await search.inputValue(), 'USR-OLD')
    assert.deepEqual(await reads(page, ['订单', '旧订单', '开票资料']), ['旧订单'])
  })

  scenario('recovers a failed second invoice page without replacing the first one', async (page, settings) => {
    await page.evaluate(() => { window.reconnectReads.pages = true })
    await fail(page, { 更早发票: network })
    await settings.getByRole('button', { name: '订单发票' }).click()
    await settings.getByRole('radio', { name: '发票', exact: true }).click()
    await settings.getByText('最新的发票').waitFor()
    await settings.getByRole('button', { name: '更早的记录' }).click()
    await settings.getByText('更早发票读取失败').waitFor()
    assert.equal(await reload(settings).count(), 1)
    await resetReads(page)
    await online(page)
    await settings.getByText('之前的发票').waitFor()
    assert.equal(await settings.getByText('最新的发票').count(), 1)
    assert.deepEqual(await reads(page, ['开票记录', '更早发票', '开票资料']), ['更早发票'])
  })

  scenario('finishes a pending usage read before retrying and keeps the current search', async (page, settings) => {
    await fail(page, { 概览: network }, '概览')
    await settings.getByRole('button', { name: '用量明细' }).click()
    await page.waitForFunction(() => window.reconnectReads.calls.some(([name]) => name === '概览'))
    await resetReads(page)
    await online(page)
    assert.deepEqual(await reads(page, ['概览']), [])
    await page.evaluate(() => window.reconnectReads.release())
    await page.waitForFunction(() => window.reconnectReads.calls.some(([name]) => name === '最近用量'), undefined, { timeout: 3000 })
    await settings.getByRole('radio', { name: '使用记录' }).click()
    await settings.getByText('没有符合条件的记录').waitFor()
    await fail(page, { 使用记录: network })
    const search = settings.getByPlaceholder('搜索请求编号')
    await search.fill('req-74')
    await settings.getByText('使用记录读取失败').waitFor()
    await online(page)
    await settings.getByText('没有符合条件的记录').waitFor()
    assert.equal(await search.inputValue(), 'req-74')
    assert.deepEqual(await reads(page, ['概览', '最近用量']), ['概览', '最近用量'].sort())
    assert.deepEqual(await page.evaluate(() => window.reconnectReads.calls.filter(([key]) => key === '使用记录').map(([, input]) => input.search ?? '')), ['', 'req-74', 'req-74'])
  })

  for (const action of ['orders', 'invoices', 'online']) {
    scenario('refreshes failed order and invoice data together via ' + action, async (page, settings) => {
      const wanted = ['订单', '开票资料', '开票记录']
      await fail(page, { 订单: network, 开票资料: network, 开票记录: network })
      await settings.getByRole('button', { name: '订单发票' }).click()
      await settings.getByText('订单读取失败').waitFor()
      const tab = (name) => settings.getByRole('radio', { name, exact: true })
      if (action !== 'orders') {
        await tab('发票').click()
        await settings.getByText('开票资料读取失败').waitFor()
        await page.waitForFunction(() => window.reconnectReads.calls.some(([key]) => key === '开票记录'))
      }
      await resetReads(page)
      if (action === 'online') await online(page)
      else {
        await fail(page, {})
        assert.equal(await reload(settings).count(), 1)
        await reload(settings).click()
      }
      if (action === 'orders') {
        await settings.getByText('暂无订单').waitFor()
        assert.deepEqual(await reads(page, wanted), ['订单', '开票资料'].sort())
        await tab('发票').click()
      }
      await settings.getByText('暂无开票记录').waitFor({ timeout: 3000 })
      await tab('订单').click()
      await settings.getByText('暂无订单').waitFor()
      if (action !== 'orders') assert.deepEqual(await reads(page, wanted), wanted.sort())
    })
  }

  scenario('only reloads a retryable key list and model scopes and preserves the new key draft', async (page, settings) => {
    await fail(page, { 密钥: 'UNAVAILABLE' })
    await settings.getByRole('button', { name: 'API Key', exact: true }).click()
    await settings.getByText('密钥读取失败').waitFor()
    await resetReads(page)
    await online(page)
    assert.deepEqual(await reads(page, ['密钥']), ['密钥'])
    await settings.getByText('暂无 API Key').waitFor()
    await fail(page, { 模型: 'UNAVAILABLE' })
    await settings.getByRole('button', { name: '新建' }).click()
    const dialog = page.getByRole('dialog', { name: '新建 API Key' })
    const name = dialog.getByPlaceholder('例如 翻译软件')
    await name.fill('本机草稿')
    const period = dialog.getByRole('radio', { name: '90 天' })
    await period.click()
    await dialog.getByText('模型读取失败').waitFor()
    await online(page)
    await dialog.getByRole('radio', { name: '全部模型' }).waitFor()
    assert.equal(await name.inputValue(), '本机草稿')
    assert.equal(await period.isChecked(), true)
    assert.deepEqual(await reads(page, ['密钥', '模型']), ['密钥', '模型', '模型'].sort())
  })

  scenario('discards a pending second reconnect when the access session changes', async (page, settings) => {
    await settings.getByRole('button', { name: 'API Key', exact: true }).click()
    await settings.getByText('暂无 API Key').waitFor()
    await fail(page, { 密钥: 'UNAVAILABLE' })
    await page.evaluate(() => window.reconnectReads.changeAccess(1))
    await settings.getByText('密钥读取失败').waitFor()
    await resetReads(page)
    await fail(page, { 密钥: 'UNAVAILABLE' }, '密钥')
    await online(page, false)
    await page.evaluate(() => window.dispatchEvent(new Event('offline')))
    await online(page)
    await fail(page, {})
    await page.evaluate(() => window.reconnectReads.changeAccess(2))
    await settings.getByText('密钥读取失败').waitFor({ state: 'hidden' })
    await settings.getByText('暂无 API Key').waitFor()
    await page.evaluate(() => window.reconnectReads.release())
    await online(page)
    assert.deepEqual(await reads(page, ['密钥']), ['密钥', '密钥'])
    assert.equal(await settings.getByText('密钥读取失败').count(), 0)
  })

  scenario('does not retry a refusal or a closed key dialog', async (page, settings) => {
    await fail(page, { 密钥: 'REFUSED' })
    await settings.getByRole('button', { name: 'API Key', exact: true }).click()
    await settings.getByText('密钥读取失败').waitFor()
    await resetReads(page)
    await online(page)
    assert.deepEqual(await reads(page, ['密钥']), [])
    assert.equal(await reload(settings).count(), 1)
    await reload(settings).click()
    await settings.getByText('暂无 API Key').waitFor()
    await fail(page, { 模型: 'UNAVAILABLE' })
    await settings.getByRole('button', { name: '新建' }).click()
    const dialog = page.getByRole('dialog', { name: '新建 API Key' })
    await dialog.getByText('模型读取失败').waitFor()
    await dialog.getByRole('button', { name: '取消' }).click()
    await dialog.waitFor({ state: 'detached' })
    await online(page)
    assert.deepEqual(await reads(page, ['模型']), ['模型'])
  })

  scenario('keeps a draft opened before the first key list arrived', async (page, settings) => {
    await fail(page, { 密钥: 'UNAVAILABLE', 模型: 'UNAVAILABLE' })
    await settings.getByRole('button', { name: 'API Key', exact: true }).click()
    await settings.getByText('密钥读取失败').waitFor()
    await settings.getByRole('button', { name: '新建' }).click()
    const dialog = page.getByRole('dialog', { name: '新建 API Key' })
    const name = dialog.getByPlaceholder('例如 翻译软件')
    await name.fill('等列表恢复')
    await dialog.getByText('模型读取失败').waitFor()
    await resetReads(page)
    await online(page)
    assert.deepEqual(await reads(page, ['密钥', '模型']), ['密钥', '模型'].sort())
    assert.equal(await dialog.count(), 1)
    assert.equal(await name.inputValue(), '等列表恢复')
    await dialog.getByRole('radio', { name: '全部模型' }).waitFor()
  })

  scenario('does not duplicate a reconnect in progress when reread is pressed', async (page, settings) => {
    await fail(page, { 充值方式: network, 余额: network, 订单: network })
    await settings.getByRole('button', { name: '订阅套餐', exact: true }).click()
    await settings.getByText('充值方式读取失败').waitFor()
    await resetReads(page)
    await fail(page, {}, '充值方式')
    await online(page)
    await reload(settings).click()
    await page.evaluate(() => window.reconnectReads.release())
    await settings.getByText('暂无可购买的套餐').waitFor()
    const wanted = ['余额', '订单', '充值方式']
    assert.deepEqual(await reads(page, wanted), wanted.sort())
  })
}
