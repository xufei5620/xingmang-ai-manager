import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openPlugins = (scenario = '技能插件') => open(scenario, '.plugins-page')
  const button = (within, name) => within.getByRole('button', { name, exact: true })

  check('the plugins page fits every window size without sideways scrolling', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      await openPlugins()
      for (const tab of ['插件', '技能', '我的']) {
        await page.getByRole('radio', { name: tab }).click()
        const sideways = await page.locator('.plugins-page .xm-scroll-view').evaluate((view) => view.scrollWidth - view.clientWidth)
        assert.equal(sideways <= 0, true, `${tab} @ ${viewport.width} scrolls sideways`)
      }
      const customize = await button(page, '自定义').boundingBox()
      assert.equal(customize.x + customize.width < viewport.width - 100, true, `the button is under the window controls @ ${viewport.width}`)
    }
  })

  check('adding from the grid marks it, the own page can switch it off, and removing asks first', async (page) => {
    await openPlugins()
    await button(page, '添加 钉钉').click()
    await page.locator('.xm-toast', { hasText: '已添加' }).waitFor()
    assert.equal(await button(page, '添加 钉钉').count(), 0)
    await page.getByRole('radio', { name: '我的' }).click()
    const toggle = page.getByRole('switch', { name: '使用 钉钉' })
    await toggle.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.equal(await page.getByRole('dialog').count(), 0)
    await button(page, '钉钉').click()
    const detail = page.getByRole('dialog', { name: '钉钉', exact: true })
    await button(detail, '移除').click()
    const confirm = page.getByRole('dialog', { name: '移除“钉钉”' })
    assert.equal(await button(confirm, '取消').evaluate((element) => element === document.activeElement), true)
    await button(confirm, '移除').click()
    await page.locator('.xm-toast', { hasText: '已移除' }).waitFor()
    await button(detail, '添加').waitFor()
  })

  check('a plugin that is only in some tools can be added to the rest without removing it first', async (page) => {
    await openPlugins()
    await page.locator('.plugins-card').getByRole('button', { name: 'GitHub', exact: true }).click()
    const detail = page.getByRole('dialog', { name: 'GitHub', exact: true })
    assert.deepEqual(await detail.locator('.plugins-installs b').allTextContents(), ['Codex'])
    assert.equal(await button(detail, '移除').count(), 1)
    await button(detail, '添加到 Claude Code').click()
    await page.locator('.xm-toast', { hasText: '已添加' }).waitFor()
    assert.deepEqual(await detail.locator('.plugins-installs b').allTextContents(), ['Codex', 'Claude Code'])
    assert.equal(await detail.getByRole('button', { name: /^添加/ }).count(), 0)
    await button(detail, '全部移除').waitFor()
  })

  check('a category narrows the list and searching looks everywhere', async (page) => {
    await openPlugins()
    await button(page.getByRole('group', { name: '分类' }), '电商').click()
    assert.deepEqual(await page.locator('.plugins-card b').allTextContents(), ['支付宝', 'Shopify', 'WordPress'])
    await page.getByLabel('搜索插件和技能').fill('表格')
    assert.deepEqual(await page.locator('.plugins-section > h2').allTextContents(), ['插件', '技能'])
    await page.getByLabel('搜索插件和技能').fill('没有这个')
    await page.getByText('未找到相关结果').waitFor()
  })

  check('the add button can be reached in a small window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await open('技能插件_详情', '.plugins-detail')
    const add = button(page.getByRole('dialog', { name: 'Figma' }), '添加')
    await add.scrollIntoViewIfNeeded()
    const box = await add.boundingBox()
    assert.equal(box.y + box.height <= 560, true)
    await add.click()
    await page.locator('.xm-toast', { hasText: '已添加' }).waitFor()
  })

  check('connecting a server refuses a bad address and keeps what was typed', async (page) => {
    await openPlugins()
    await button(page, '自定义').click()
    await page.getByRole('menuitem', { name: '连接 MCP 服务' }).click()
    const dialog = page.getByRole('dialog', { name: '连接 MCP 服务' })
    await dialog.getByLabel('名称').fill('my-docs')
    await dialog.getByLabel('服务地址').fill('http://docs.example.com')
    await dialog.getByLabel('服务地址').press('Enter')
    await dialog.getByText('服务地址应以 https:// 开头').waitFor()
    await dialog.getByLabel('服务地址').fill('https://docs.example.com')
    await dialog.getByLabel('服务地址').press('Enter')
    await dialog.waitFor({ state: 'detached' })
    await page.locator('.xm-toast', { hasText: '已连接' }).waitFor()
  })
}
