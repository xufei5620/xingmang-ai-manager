import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('settings searches by alias, respects composition and highlights without toggling controls', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await open('首页6_搜索', '.xm-search')
    const input = page.getByRole('combobox')
    await input.fill('夜间')
    await input.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })))
    assert.equal(await input.isVisible(), true)
    await input.press('Enter')
    const dialog = page.getByRole('dialog', { name: '设置' })
    const hit = dialog.locator('.xm-setting-hit')
    await hit.waitFor()
    assert.equal(await hit.innerText(), '深色')
    assert.equal(await hit.getAttribute('aria-checked'), 'false')
    const local = dialog.getByPlaceholder('搜索设置')
    for (const [query, label] of [['字体大小', '字号'], ['开机启动', '开机自动启动'], ['关闭窗口时', '关闭窗口时'], ['公告与活动', '公告与活动']]) {
      await local.fill(query)
      await local.press('Enter')
      const item = hit.filter({ hasText: label })
      await item.waitFor()
      assert.equal(await item.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        const bounds = element.closest('.xm-settings-content').getBoundingClientRect()
        return rect.top >= bounds.top && rect.bottom <= bounds.bottom + 1
      }), true, label)
    }
    await local.fill('随便搜一段不存在的字')
    await local.press('Escape')
    assert.equal(await local.inputValue(), '')
    assert.equal(await dialog.isVisible(), true)
  })

  check('selecting a settings search result opens the intended tab without submitting an action', async (page) => {
    for (const [query, heading, selector] of [
      ['发票抬头', '订单发票', '.rec-setting'],
      ['全部扣费方式', '用量明细', '.rec-chip'],
      ['运行日志', '数据隐私', '.settings-row'],
      ['只在项目文件夹内写入', '对话偏好', '.settings-row'],
      ['启动时检查新版本', '版本更新', '.settings-row'],
    ]) {
      await open('首页6_搜索', '.xm-search')
      await page.getByRole('combobox').fill(query)
      await page.getByRole('option', { name: new RegExp(query) }).first().click()
      const dialog = page.getByRole('dialog', { name: '设置' })
      await dialog.getByRole('heading', { name: heading, exact: true }).waitFor()
      await dialog.locator(selector + '.xm-setting-hit').filter({ hasText: query }).waitFor()
      assert.equal(await page.getByRole('dialog').count(), 1)
    }
  })

  check('a second search in the same settings page switches tabs both ways', async (page) => {
    await open('设置_用量明细', '.usage-total')
    const input = page.getByPlaceholder('搜索设置')
    for (const [query, selector] of [
      ['全部扣费方式', '.rec-chip'], ['总用量', '.usage-total'],
      ['全部类型', '.rec-chip'], ['发票抬头', '.rec-setting'], ['全部状态', '.rec-chip'],
    ]) {
      await input.fill(query)
      await input.press('Enter')
      await page.locator(selector + '.xm-setting-hit').filter({ hasText: query }).waitFor()
    }
  })

  check('the old billing name opens the preference without changing it or opening usage', async (page) => {
    await open('设置_订阅套餐_2使用中', '.plan-preference')
    const choice = page.getByRole('radio', { name: '优先使用订阅' })
    assert.equal(await choice.getAttribute('aria-checked'), 'true')
    const input = page.getByPlaceholder('搜索设置')
    await input.fill('扣费方式')
    await input.press('Enter')
    await page.locator('.plan-preference.xm-setting-hit').waitFor()
    assert.equal(await choice.getAttribute('aria-checked'), 'true')
  })

  check('a billing option conditional on a subscription never highlights a purchase button', async (page) => {
    await open('设置_订阅套餐_1未订阅', '.plan-list')
    const input = page.getByPlaceholder('搜索设置')
    await input.fill('扣费顺序')
    await input.press('Enter')
    await page.getByText('本页当前没有显示“扣费顺序”。').waitFor()
    assert.equal(await page.locator('.xm-setting-hit').count(), 0)
    assert.equal(await page.getByRole('dialog').count(), 1)
  })
}
