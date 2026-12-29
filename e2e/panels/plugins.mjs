import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openPlugins = (scenario = '技能插件') => open(scenario, '.plugins-page')
  const button = (within, name) => within.getByRole('button', { name, exact: true })

  check('the customize button shows its focus ring on the first frame and takes focus back after Escape', async (page) => {
    await openPlugins()
    const customize = button(page, '自定义')
    // 读焦点刚到时的样式，等到下一条浏览器命令时，按钮的过渡动画可能已经跑完了。
    await customize.evaluate((element) => {
      element.addEventListener('focus', () => {
        const style = getComputedStyle(element)
        element.dataset.firstOutline = style.outlineStyle + ' ' + style.outlineWidth
      }, { once: true })
    })
    await page.getByLabel('搜索插件和技能').press('Tab')
    assert.equal(await customize.getAttribute('data-first-outline'), 'solid 2px')
    await page.keyboard.press('Enter')
    await page.getByRole('menu', { name: '自定义' }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await customize.evaluate((element) => element.matches(':focus-visible')), true)
  })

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
      // 窗口按钮在最上面单独一条里，页面自己的按钮要整个在它下面。
      const strip = await page.locator('.xm-topbar').boundingBox()
      assert.equal(customize.y >= strip.y + strip.height, true, `the button is under the window controls @ ${viewport.width}`)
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
    await page.getByLabel('搜索技能插件').fill('表格')
    assert.deepEqual(await page.locator('.plugins-section > h2').allTextContents(), ['插件和外部服务（MCP）', '技能'])
    await page.getByLabel('搜索技能插件').fill('没有这个')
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
    await page.getByRole('menuitem', { name: '连接外部服务（MCP）' }).click()
    const dialog = page.getByRole('dialog', { name: '连接外部服务（MCP）' })
    await dialog.getByLabel('名称').fill('my-docs')
    await dialog.getByLabel('服务地址').fill('http://docs.example.com')
    await dialog.getByLabel('服务地址').press('Enter')
    await dialog.getByText('服务地址应以 https:// 开头').waitFor()
    await dialog.getByLabel('服务地址').fill('https://docs.example.com')
    await dialog.getByLabel('服务地址').press('Enter')
    await dialog.waitFor({ state: 'detached' })
    await page.locator('.xm-toast', { hasText: '已连接' }).waitFor()
  })

  check('adding a whole bundle leaves the ones that need a look for the customer', async (page) => {
    await openPlugins()
    const bundle = page.locator('.plugins-bundle', { hasText: '电商套件' })
    await button(bundle, '全部添加').click()
    await page.locator('.xm-toast', { hasText: '已添加' }).waitFor()
    const list = page.getByRole('dialog', { name: '需要单独添加' })
    assert.deepEqual(await list.locator('.plugins-look b').allTextContents(), ['Shopify', 'WordPress'])
    await list.getByText('会在您的电脑上运行，并能读取您登录的店铺。').waitFor()
    await list.getByText('请先安装能使用它的工具').waitFor()
    await list.getByRole('button', { name: /Shopify/ }).click()
    const detail = page.getByRole('dialog', { name: 'Shopify', exact: true })
    await detail.getByText('添加前请留意').waitFor()
    await button(detail, '添加').click()
    await detail.locator('.plugins-added').waitFor()
    await page.keyboard.press('Escape')
    await list.waitFor()
    assert.deepEqual(await list.locator('.plugins-look b').allTextContents(), ['WordPress'])
    await button(list, '关闭').click()
    await list.waitFor({ state: 'detached' })
    assert.equal(await button(bundle, '全部添加').count(), 1)
  })

  check('a plugin no installed tool can use leads to where tools are installed', async (page) => {
    await openPlugins()
    await page.getByLabel('搜索技能插件').fill('WordPress')
    await page.locator('.plugins-card').getByRole('button', { name: 'WordPress', exact: true }).click()
    const detail = page.getByRole('dialog', { name: 'WordPress', exact: true })
    await detail.getByText('请先安装能使用它的工具').waitFor()
    await button(detail, '去安装').click()
    await page.locator('.xm-toast', { hasText: '打开 AI 智能体' }).waitFor()
  })

  check('a server request that gets no answer lets go of the dialog and keeps what was typed', async (page) => {
    await openPlugins()
    await page.evaluate(() => { document.documentElement.dataset.noAnswer = '' })
    await button(page, '自定义').click()
    await page.getByRole('menuitem', { name: '连接外部服务（MCP）' }).click()
    const dialog = page.getByRole('dialog', { name: '连接外部服务（MCP）' })
    await dialog.getByLabel('名称').fill('my-docs')
    await dialog.getByLabel('服务地址').fill('https://docs.example.com')
    await button(dialog, '连接').click()
    await dialog.getByText('没有收到结果，请先在“我的”里查看是否已连接').waitFor()
    assert.equal(await dialog.getByLabel('名称').inputValue(), 'my-docs')
    assert.equal(await button(dialog, '连接').isEnabled(), true)
    await button(dialog, '取消').click()
    await dialog.waitFor({ state: 'detached' })
  })
}
