import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openAgents = (scenario) => open(scenario, '.agents-page')

  check('installed agent cards keep both destinations on one line with large text in a small window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openAgents('AI智能体')
    await page.evaluate(async () => {
      // 预览服务器没走打包时的大字处理，按同样的规则把卡片上的小字放大 2px。
      document.querySelector('.xm-app').dataset.largeText = 'true'
      const sizes = [...document.querySelectorAll('.agents-card :is(b, button)')].map((node) => [node, parseFloat(getComputedStyle(node).fontSize)])
      for (const [node, size] of sizes) if (size <= 20) node.style.fontSize = `${size + 2}px`
      await document.fonts.ready
    })
    for (const name of ['DeepSeek Harness', 'Codex', 'Claude Code', 'Codex 桌面端']) {
      const card = page.getByRole('article', { name, exact: true })
      const bounds = await card.evaluate((item) => {
        const rect = item.getBoundingClientRect()
        const buttons = [...item.querySelectorAll('button')].filter((node) => ['在星芒里用', '打开原版'].includes(node.textContent))
        return buttons.map((node) => {
          const box = node.getBoundingClientRect()
          const range = document.createRange()
          range.selectNodeContents(node)
          return { left: box.left - rect.left, right: box.right - rect.left, top: box.top, fits: box.right <= rect.right && box.bottom <= rect.bottom && node.scrollWidth <= node.clientWidth && range.getClientRects().length === 1 }
        })
      })
      assert.equal(bounds.length, 2, name)
      const [home, original] = bounds
      assert.ok(home.fits && original.fits && home.left >= 0 && home.right < original.left && home.top === original.top, `${name} ${JSON.stringify(bounds)}`)
    }
    assert.ok(await page.locator('.agents-page .xm-scroll-view').evaluate((view) => view.scrollWidth <= view.clientWidth))
  })

  check('command-line details tell customers where the original tool opens', async (page) => {
    await openAgents('AI智能体')
    for (const name of ['Codex', 'Claude Code', 'Grok']) {
      await page.getByRole('button', { name: `管理 ${name}`, exact: true }).click()
      const dialog = page.getByRole('dialog', { name, exact: true })
      await dialog.waitFor()
      assert.match(await dialog.innerText(), /没有单独的应用图标.*终端/)
      await page.keyboard.press('Escape')
    }
  })

  check('agents page fits every window size without sideways scrolling or squeezed cards', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1210, height: 760 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      await openAgents('AI智能体_安装中')
      // 字体没加载完时先用系统的字，宽窄不一样，量出来不算数。
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      const squeezed = await page.evaluate(() => {
        const view = document.querySelector('.agents-page .xm-scroll-view')
        const cards = [...document.querySelectorAll('.agents-page .agents-card')]
        return [
          ...(view.scrollWidth > view.clientWidth ? ['page'] : []),
          ...cards.filter((card) => {
            const buttons = [...card.querySelectorAll('button')].map((button) => button.getBoundingClientRect())
            const name = card.querySelector('b')
            const range = document.createRange()
            if (name) range.selectNodeContents(name)
            const text = name && range.getBoundingClientRect()
            return card.scrollWidth > card.clientWidth + 1 || (text && buttons.some((box) => box.left < text.right && box.right > text.left && box.top < text.bottom && box.bottom > text.top))
          }).map((card) => card.getAttribute('aria-label') ?? card.textContent),
        ]
      })
      assert.deepEqual(squeezed, [], `${viewport.width}x${viewport.height}`)
    }
  })

  check('agent details keep their buttons reachable in the smallest window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openAgents('AI智能体_工具详情_卸载')
    const box = await page.locator('.agents-dialog-foot').boundingBox()
    assert.ok(box && box.y + box.height <= 560)
    assert.ok(await page.locator('.agents-uninstall').isVisible())
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '取消')
  })

  check('DeepSeek desktop keeps the uninstall warning and candidate notice readable in a small window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openAgents('AI智能体')
    const card = page.getByRole('article', { name: 'DeepSeek 桌面版', exact: true })
    await card.getByRole('button', { name: '管理 DeepSeek 桌面版' }).click()
    const dialog = page.getByRole('dialog', { name: 'DeepSeek 桌面版', exact: true })
    await dialog.getByRole('button', { name: '卸载', exact: true }).click()
    const confirm = dialog.getByRole('group', { name: '卸载 DeepSeek 桌面版' })
    await confirm.getByText('只卸载程序，保留设置和历史对话。', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '取消')
    await confirm.getByRole('button', { name: '卸载', exact: true }).click()
    const notice = card.getByText('DeepSeek 目前提供的是候选版', { exact: true })
    await notice.waitFor()
    await notice.evaluate(async (node) => {
      node.style.fontSize = `${parseFloat(getComputedStyle(node).fontSize) + 2}px`
      await document.fonts.ready
    })
    assert.ok(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight))
    assert.ok(await card.evaluate((node) => node.scrollWidth <= node.clientWidth))
    await card.getByRole('button', { name: '安装', exact: true }).click()
    await card.getByRole('button', { name: '取消安装 DeepSeek 桌面版' }).click()
    await notice.waitFor()
  })

  check('changing the account source asks for a restart, but an own API key changes nothing until it is saved', async (page) => {
    await openAgents('AI智能体_工具详情')
    const dialog = page.getByRole('dialog', { name: 'Codex', exact: true })
    const account = dialog.getByRole('radio', { name: /星芒账号/ })
    await dialog.getByRole('radio', { name: /自有 API Key/ }).click()
    const form = page.getByRole('dialog', { name: 'Codex 的 API Key' })
    await form.getByLabel('API Key', { exact: true }).fill('wrong')
    await form.getByRole('button', { name: '保存' }).click()
    await form.getByText('API Key 无效').waitFor()
    await form.getByRole('button', { name: '取消' }).click()
    await form.waitFor({ state: 'detached' })
    assert.equal(await account.getAttribute('aria-checked'), 'true')
    assert.equal(await dialog.getByText('重新打开后生效').count(), 0)
    await dialog.getByRole('radio', { name: /官方账号/ }).click()
    assert.equal(await account.getAttribute('aria-checked'), 'false')
    await dialog.getByText('重新打开后生效').waitFor()
    await dialog.getByRole('button', { name: '重新打开', exact: true }).waitFor()
    await dialog.getByRole('button', { name: '在终端中打开' }).waitFor()
  })

  check('a saved own API key is marked as the source, and replacing it starts from an empty field', async (page) => {
    await openAgents('AI智能体_工具详情')
    const own = page.getByRole('dialog', { name: 'Codex', exact: true }).getByRole('radio', { name: /自有 API Key/ })
    const form = page.getByRole('dialog', { name: 'Codex 的 API Key' })
    const field = form.getByLabel('API Key', { exact: true })
    await own.click()
    await field.fill('sk-preview')
    await page.keyboard.press('Enter')
    await form.waitFor({ state: 'detached' })
    assert.equal(await own.getAttribute('aria-checked'), 'true')
    await own.click()
    await form.getByRole('heading', { name: '更换 API Key' }).waitFor()
    assert.equal(await field.inputValue(), '')
    await page.keyboard.press('Escape')
    await form.waitFor({ state: 'detached' })
    assert.equal(await own.getAttribute('aria-checked'), 'true')
  })

  check('escape closes the menu first, then the details, and search finds tools in both lists', async (page) => {
    await openAgents('AI智能体')
    await page.getByRole('button', { name: '管理 Codex', exact: true }).click()
    await page.getByRole('button', { name: /^默认模型/ }).click()
    await page.getByRole('menuitemradio', { name: 'GPT-6.2-Luna' }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('menu').count(), 0)
    assert.equal(await page.getByRole('dialog').count(), 1)
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('dialog').count(), 0)
    const search = page.getByLabel('搜索 AI 工具')
    await search.fill('code')
    assert.ok(await page.getByRole('article', { name: 'Claude Code' }).isVisible())
    assert.ok(await page.getByRole('button', { name: 'Qwen Code' }).isVisible())
    await search.fill('没有这个')
    await page.getByText('未找到相关工具').waitFor()
  })
}
