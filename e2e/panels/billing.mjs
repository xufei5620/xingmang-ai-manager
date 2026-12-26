import assert from 'node:assert/strict'

const screens = ['设置_余额充值', '设置_余额充值_自定义金额', '付款1_等待支付', '付款3_未到账', '充值码1_使用', '设置_订阅套餐_2使用中', '设置_用量明细', '设置_订单发票_2订单详情']

export default function register({ check, open }) {
  const openSettings = (scenario) => open(scenario, '.xm-settings-header')

  check('billing pages never scroll sideways, in the smallest and the largest window', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      for (const scenario of screens) {
        await openSettings(scenario)
        const sideways = await page.evaluate(() => {
          const views = [...document.querySelectorAll('.xm-dialog-layer .xm-scroll-view')].filter((view) => view.scrollWidth > view.clientWidth + 1)
          const outside = [...document.querySelectorAll('.xm-dialog button')].filter((button) => {
            const { left, right, width } = button.getBoundingClientRect()
            return width > 0 && (left < 0 || right > window.innerWidth)
          })
          return document.documentElement.scrollWidth > window.innerWidth || views.length > 0 || outside.length > 0
        })
        assert.equal(sideways, false, `${scenario} ${viewport.width}`)
      }
    }
  })

  check('nothing in the order and usage lists is cut off at the narrow window sizes', async (page) => {
    for (const width of [960, 1024, 1100, 1200]) {
      await page.setViewportSize({ width, height: 700 })
      for (const scenario of ['设置_订单发票_1订单', '设置_用量明细_3使用记录', '设置_用量明细_5按请求']) {
        await openSettings(scenario)
        await page.locator('.rec-line').first().waitFor()
        const cut = await page.evaluate(() => [...document.querySelectorAll('.rec-line > *, .rec-line > * > *')].filter((cell) => cell.clientWidth > 0 && cell.scrollWidth > cell.clientWidth + 1).map((cell) => cell.textContent))
        assert.deepEqual(cut, [], `${scenario} ${width}`)
      }
    }
  })

  check('recharging asks for an amount first, then waits for one payment and shows the new balance', async (page) => {
    await openSettings('设置_余额充值')
    await page.getByRole('button', { name: '自定义金额' }).click()
    const input = page.getByRole('textbox', { name: '自定义金额' })
    await page.getByRole('button', { name: '请输入金额' }).click()
    assert.equal(await input.evaluate((element) => element === document.activeElement), true)
    await input.fill('a80')
    assert.equal(await input.inputValue(), '80')
    await page.getByRole('radio', { name: '微信支付' }).click()
    await page.getByRole('button', { name: '立即支付 ¥80' }).click()
    const dialog = page.getByRole('dialog', { name: '支付', exact: true })
    await dialog.getByRole('heading', { name: '等待微信支付付款' }).waitFor()
    await dialog.getByRole('heading', { name: '充值成功' }).waitFor()
    await dialog.getByText('$208.50').waitFor()
    await dialog.getByRole('button', { name: '完成' }).click()
    assert.equal(await dialog.count(), 0)
  })

  check('leaving a payment keeps the order and says so', async (page) => {
    await openSettings('付款1_等待支付')
    await page.getByRole('dialog', { name: '支付', exact: true }).getByRole('button', { name: '取消' }).click()
    await page.getByText('订单已保留').waitFor()
    await page.getByRole('button', { name: '继续支付' }).last().click()
    await page.getByRole('heading', { name: '等待支付宝付款' }).waitFor()
  })

  check('an unconfirmed payment never offers to pay again', async (page) => {
    await openSettings('付款3_未到账')
    const dialog = page.getByRole('dialog', { name: '支付', exact: true })
    assert.equal(await dialog.getByRole('button', { name: '重新支付' }).count(), 0)
    await dialog.getByRole('button', { name: '重新查询' }).waitFor()
  })

  check('a recharge code explains what is wrong and then what was added', async (page) => {
    await openSettings('设置_余额充值')
    await page.getByRole('button', { name: '使用充值码' }).click()
    const code = page.getByRole('textbox', { name: '充值码' })
    assert.equal(await code.evaluate((element) => element === document.activeElement), true)
    await page.keyboard.press('Enter')
    await page.getByText('请输入充值码').waitFor()
    await code.fill(' XMAI-2026-8F3K ')
    await page.getByRole('button', { name: '使用', exact: true }).click()
    await page.getByText('$20.00 已到账，当前余额 $148.50').waitFor()
  })

  check('an invoice can be requested from the orders page and withdrawn again', async (page) => {
    await openSettings('设置_订单发票_2订单详情')
    await page.getByRole('button', { name: '开发票' }).first().click()
    await page.getByRole('button', { name: '提交申请' }).click()
    await page.getByText('申请已提交，等待审核').waitFor()
    await page.getByRole('button', { name: /^撤回/ }).first().click()
    await page.getByText('已撤回').first().waitFor()
  })
}
