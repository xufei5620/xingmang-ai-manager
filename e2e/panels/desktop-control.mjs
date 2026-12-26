import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openChat = (scenario) => open(scenario, '.conversation-column')
  const button = (page, name) => page.getByRole('button', { name, exact: true })

  check('allowing desktop control ignores a click in the first half second, refusing does not', async (page) => {
    await openChat('电脑操控02_请求允许')
    // 机器慢的时候打开画面就已经过了半秒，所以把页面的钟拨回去再点，不靠抢时间。
    await button(page, '允许本次').evaluate((element) => {
      performance.now = () => 0
      element.click()
      delete performance.now
    })
    await page.waitForTimeout(550)
    assert.equal(await page.getByText('正在操作进销存').count(), 0)
    await button(page, '允许本次').click()
    await page.getByText('正在操作进销存').waitFor()

    await openChat('电脑操控02_请求允许')
    await button(page, '不允许').click()
    await page.getByText('未获得操作权限').waitFor()
    assert.equal(await page.getByText('正在操作进销存').count(), 0)
  })

  check('missing values can be filled in with the keyboard and an empty submit points at the first field', async (page) => {
    await openChat('电脑操控09_完成')
    await button(page, '补录').click()
    await page.getByText('请输入商品编号').waitFor()
    const first = page.getByLabel('第 17 行商品编号')
    assert.equal(await first.evaluate((element) => element === document.activeElement), true)
    await first.fill('B-17')
    await first.press('Enter')
    assert.equal(await page.getByLabel('第 29 行商品编号').count(), 1)
    assert.equal(await first.count(), 0)
    await page.getByLabel('第 29 行商品编号').fill('B-29')
    await page.getByLabel('第 29 行商品编号').press('Enter')
    await button(page, '补录').waitFor({ state: 'detached' })
  })

  check('the operation bar and every card stay on screen in a small window', async (page) => {
    for (const size of [{ width: 960, height: 560 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(size)
      for (const [scenario, selector] of [['电脑操控03_操作中', '.operation-bar'], ['电脑操控05_提交前确认', '.operation-bar'], ['电脑操控02_请求允许', '.desktop-notice'], ['电脑操控07_禁止的应用', '.desktop-notice'], ['电脑操控09_完成', '.desktop-missing']]) {
        await open(scenario, selector)
        const outside = await page.locator(selector).evaluate((element) => {
          const box = element.getBoundingClientRect()
          return box.left < 0 || box.right > innerWidth || document.documentElement.scrollWidth > innerWidth
        })
        assert.equal(outside, false, `${scenario} ${size.width}`)
      }
    }
  })
}
