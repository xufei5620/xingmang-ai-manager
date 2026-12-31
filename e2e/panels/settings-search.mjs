import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('privacy search highlights the documents and report without opening or changing anything', async (page) => {
    await open('首页6_搜索', '.xm-search')
    const global = page.getByRole('combobox')
    await global.fill('用户协议')
    const option = page.getByRole('option', { name: /用户协议和隐私政策/ })
    assert.equal(await option.count(), 1)
    await option.click()
    const dialog = page.getByRole('dialog', { name: '设置' })
    const hit = dialog.locator('.settings-row.xm-setting-hit')
    await hit.filter({ hasText: '用户协议和隐私政策' }).waitFor()
    const local = dialog.getByPlaceholder('搜索设置')
    for (const query of ['版本报告', '隐私政策']) {
      await local.fill(query)
      await local.press('Enter')
      await hit.filter({ hasText: query }).waitFor()
      assert.equal(await page.getByRole('dialog').count(), 1)
      assert.equal(await dialog.getByRole('switch', { name: '自动发送错误报告' }).getAttribute('aria-checked'), 'true')
      assert.equal(await dialog.getByRole('switch', { name: '匿名使用统计' }).getAttribute('aria-checked'), 'false')
    }
  })

  check('privacy still opens both fixed links separately when device data is missing', async (page) => {
    const [client] = await Promise.all([page.waitForRequest(/\/deps\/react-dom_client\.js(?:\?|$)/), open('首页')])
    await page.evaluate(async (client) => {
      const { default: ReactDom } = await import(client)
      const { dataSettings } = await import('/xingmang/panels/host/settings/local/DataSettings.tsx')
      const ok = (data) => ({ ok: true, data })
      const calls = window.privacyCalls = []
      const session = new Promise((resolve) => { window.finishPrivacyLogin = () => resolve(ok({ authenticated: true })) })
      const domains = {
        settings: {
          subscribe: () => () => {},
          getSettings: async () => ok({ settings: { sendErrorReports: false, shareUsageStatistics: false }, unavailable: [] }),
          updateSettings: async () => { calls.push('write') },
        },
        diagnostics: { openLink: async ({ link }) => { calls.push(link); return ok({ opened: true }) } },
      }
      const place = document.createElement('div')
      place.id = 'privacy-test'
      place.style.cssText = 'position: fixed; inset: 0; z-index: 9999; overflow: auto; background: white'
      document.body.append(place)
      ReactDom.createRoot(place).render(dataSettings.render({
        domains, readyDomains: Object.keys(domains), openFeatures: new Set(['settings', 'help']),
        account: { getSession: () => session },
        openPrivacyPolicy: () => calls.push('fallback'),
      }))
    }, client.url())
    const privacy = page.locator('#privacy-test')
    await privacy.getByText('两项均已关闭').waitFor()
    assert.doesNotMatch(await privacy.innerText(), /占用空间|查看备份|运行日志/)
    assert.equal(await privacy.getByRole('switch').count(), 2)
    assert.equal(await privacy.getByRole('button', { name: '查看隐私政策' }).count(), 1)
    assert.deepEqual(await page.evaluate(() => window.privacyCalls), [])
    await page.evaluate(() => window.finishPrivacyLogin())
    const terms = privacy.getByRole('button', { name: '查看用户协议', exact: true })
    await terms.waitFor()
    assert.equal(await terms.count(), 1)
    await terms.click()
    await privacy.getByRole('button', { name: '查看隐私政策', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => window.privacyCalls), ['terms', 'privacy'])
  })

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
