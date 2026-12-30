import assert from 'node:assert/strict'

// 页面每次取得的名单都可以不同。订单只记站点原名和渠道，不知道界面分配的序号。
function installPaymentMethods() {
  if (!location.search.includes('x221-methods')) return
  const { methods, old } = JSON.parse(window.name)
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const partial = (api) => new Proxy(api, { get: (target, key) => target[key] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入', retryable: false } })) })
  const session = { authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, account: { userId: 7, username: '示例', displayName: '示例' }, restoring: null, expiredNotice: null, sessionOnly: false, capabilities: { accountKind: 'xingmang' } }
  const listeners = new Set()
  const data = window.methodTest = { methods, sent: [], reopened: [] }
  const base = { tradeNo: 'USR221', kind: 'topup', stage: 'waiting', statusRevision: 1, payable: { amount: 18, currency: 'CNY' }, topupAmount: 20, creditedUsd: 20, planId: null, planTitle: null, createdAt: new Date().toISOString(), expiresAt: null, canReopen: true, acknowledged: false }
  let payment = old ? { ...base, ...old } : null
  function publish(change) {
    payment = { ...payment, ...change }
    for (const listener of listeners) listener({ type: 'payment-changed', sessionRevision: 1, payment })
  }
  data.closeWindow = () => publish({ stage: 'confirming', statusRevision: 2 })
  const payments = {
    getCurrent: async () => ok(payment),
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    acknowledge: async () => ok({ acknowledged: true }),
    reopen: async ({ tradeNo }) => {
      data.reopened.push(tradeNo)
      publish({ stage: 'waiting', statusRevision: 3 })
      return ok(payment)
    },
  }
  window.xingmangUi = {
    account: partial({ getSession: async () => ok(session), subscribe: quiet }),
    chat: partial({ subscribe: quiet, listDrafts: async () => ok({ owner: session.lease, maxTextLength: 100000, drafts: [] }) }),
    window: { getState: async () => ok({ platform: 'windows', theme: 'light', maximized: false, themeChoice: 'auto' }), reportReady: async () => ok({ recorded: true }), subscribe: quiet },
    domains: { list: async () => ok({ ready: ['payments'], failed: [] }), forSession: () => ({ payments }) },
    billing: {
      subscribe: quiet,
      getCapabilities: async () => ok({ siteId: 'xm', supportsTopup: true }),
      getBalance: async () => ok({ siteId: 'xm', quotaPerUnit: 500000, displayAmount: 12 }),
      topup: {
        getTopupInfo: async () => ok({ onlineTopupEnabled: true, stripeTopupEnabled: true, paymentMethods: structuredClone(data.methods), minTopup: 1, amountOptions: [20], discounts: {} }),
        quoteTopupAmount: async ({ amount }) => ok({ amount, payableAmount: 18 }),
        createTopupPayment: async ({ paymentMethod }) => {
          data.sent.push(paymentMethod)
          const method = data.methods.find(item => item.type === paymentMethod)
          publish({ ...base, methodType: paymentMethod, methodName: method.displayName })
          return ok({ opened: true, tradeNo: payment.tradeNo })
        },
        listTopupOrders: async ({ page, pageSize }) => ok({ page, pageSize, total: payment ? 1 : 0, orders: payment ? [{
          id: 1, tradeNo: payment.tradeNo, amount: 20, paidAmount: 18, paymentProvider: 'epay', paymentMethod: payment.methodType, createdAt: payment.createdAt, completedAt: null, status: 'pending',
        }] : [] }),
      },
    },
  }
}

function method(type, displayName = '支付宝') {
  return { type, displayName, provider: type === 'stripe' ? 'stripe' : 'epay', minTopup: 1 }
}

const pair = [method('alipay'), method('ali_pay')]
const dialog = page => page.getByRole('dialog', { name: '支付' })
const pay = page => page.getByRole('button', { name: '立即支付 ¥18' })
const sent = page => page.evaluate(() => window.methodTest.sent)

export default function register({ check, open, visit }) {
  let installed = false
  async function start(page, methods, old) {
    if (!installed) {
      await page.addInitScript(installPaymentMethods)
      installed = true
    }
    await open('首页5_消息')
    await visit(page, '/xingmang/panels/host/index.html?x221-methods', '.composer',
      () => page.evaluate(value => { window.name = value }, JSON.stringify({ methods, old })))
    await page.getByRole('button', { name: /充值/ }).first().click()
    if (old) return
    await page.locator('.recharge-amounts > button').first().click()
    await pay(page).waitFor()
  }

  const bank = ['alipay', 'alipay_direct'].map(type => method(type, '中国建设银行快捷支付'))
  for (const [width, height, methods] of [
    [960, 560, bank],
    [960, 560, [...bank].reverse()],
    [1440, 900, [method('wxpay', '微信支付'), method('wechat', '微信支付'), method('alipay_direct'), method('alipay'), method('stripe', 'Stripe')]],
  ]) {
    check(`payment method numbers are clickable inside their own buttons at ${width}px with ${methods[0].type} first`, async page => {
      for (const [index, { type, displayName }] of methods.entries()) {
        if (type === 'stripe') continue
        await page.setViewportSize({ width: 1440, height: 900 })
        await start(page, methods)
        await page.setViewportSize({ width, height })
        const label = `${displayName} ${index % 2 + 1}`
        const button = page.getByRole('radio', { name: label, exact: true })
        await button.scrollIntoViewIfNeeded()
        // 点数字本身。点按钮中心测不出文字压到邻居的情况。
        const points = await button.evaluate(async element => {
          await document.fonts.ready
          const texts = document.createTreeWalker(element.querySelector('span'), NodeFilter.SHOW_TEXT)
          const nodes = []
          while (texts.nextNode()) if (texts.currentNode.data.trim()) nodes.push(texts.currentNode)
          function point(node, offset) {
            const range = document.createRange()
            range.setStart(node, offset)
            range.setEnd(node, offset + 1)
            const rect = range.getBoundingClientRect()
            const bounds = element.getBoundingClientRect()
            const x = rect.left + rect.width / 2
            const y = rect.top + rect.height / 2
            return { x, y, inside: rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right && element.contains(document.elementFromPoint(x, y)) }
          }
          return [point(nodes[0], 0), point(nodes.at(-1), nodes.at(-1).length - 1)]
        })
        for (const { x, y, inside } of points.reverse()) {
          assert.ok(inside, label)
          await page.mouse.click(x, y)
          assert.equal(await button.getAttribute('aria-checked'), 'true')
        }
        await pay(page).click()
        await dialog(page).getByRole('heading', { name: `等待${label}付款`, exact: true }).waitFor()
        assert.deepEqual(await sent(page), [type])
      }
    })
  }

  for (const selected of [0, 1]) {
    check(`payment method reorder preserves the ${selected ? 'explicit' : 'default'} choice and the original receipt`, async page => {
      await start(page, pair)
      if (selected) await page.getByRole('radio', { name: '支付宝 2' }).click()
      await page.evaluate(() => window.methodTest.methods.reverse())
      await pay(page).click()
      await page.waitForFunction(() => window.methodTest.sent.length || document.body.innerText.includes('充值信息已变化'))
      assert.deepEqual(await sent(page), [pair[selected].type])
      await dialog(page).getByRole('heading', { name: `等待支付宝 ${selected + 1}付款` }).waitFor()
    })

    check(`payment method number ${selected + 1} stays with the order when reopened from the order list`, async page => {
      await start(page, pair)
      if (selected) await page.getByRole('radio', { name: '支付宝 2' }).click()
      await pay(page).click()
      const heading = dialog(page).getByRole('heading')
      await heading.waitFor()
      await page.evaluate(() => { window.methodTest.methods.reverse(); window.methodTest.closeWindow() })
      await dialog(page).getByRole('button', { name: '查看订单' }).click()
      await page.getByRole('button', { name: '继续支付', exact: true }).click()
      await page.locator('.purchase-methods > button').nth(1).waitFor({ state: 'attached' })
      await heading.waitFor()
      assert.equal(await heading.innerText(), `等待支付宝 ${selected + 1}付款`)
      assert.deepEqual(await sent(page), [pair[selected].type])
      assert.deepEqual(await page.evaluate(() => window.methodTest.reopened), ['USR221'])
    })
  }

  for (const [before, after] of [['支付宝 2', '支付宝'], ['支付宝', '支付宝 2']]) {
    check(`payment method raw rename from ${before} to ${after} needs confirmation despite identical label`, async page => {
      await start(page, [pair[0], method('ali_pay', before)])
      await page.getByRole('radio', { name: '支付宝 2' }).click()
      await page.evaluate(name => { window.methodTest.methods[1].displayName = name }, after)
      await pay(page).click()
      await page.waitForFunction(() => window.methodTest.sent.length || document.body.innerText.includes('充值信息已变化'))
      assert.deepEqual(await sent(page), [])
      assert.equal(await page.getByRole('radio', { name: '支付宝 2' }).getAttribute('aria-checked'), 'true')
      await pay(page).click()
      await dialog(page).getByRole('heading', { name: '等待支付宝 2付款' }).waitFor()
      assert.deepEqual(await sent(page), ['ali_pay'])
    })
  }

  check('payment method removal does not silently pick the next channel', async page => {
    await start(page, pair)
    await page.evaluate(() => window.methodTest.methods.shift())
    await pay(page).click()
    await page.getByText('充值信息已变化，请核对后重新付款。').waitFor()
    assert.deepEqual(await sent(page), [])
    assert.equal(await page.getByRole('radio', { checked: true }).count(), 0)
    assert.ok(await page.getByRole('button', { name: '请选择支付方式' }).isDisabled())
    await page.getByRole('radio', { name: '支付宝' }).click()
    await pay(page).click()
    await dialog(page).waitFor()
    assert.deepEqual(await sent(page), ['ali_pay'])
  })

  check('payment method number is omitted for an older order without its original menu', async page => {
    await start(page, pair, { methodType: 'alipay', methodName: '支付宝' })
    await page.locator('.purchase-methods > button').nth(1).waitFor({ state: 'attached' })
    assert.equal(await dialog(page).getByRole('heading').innerText(), '等待支付宝付款')
    assert.deepEqual(await sent(page), [])
  })
}
