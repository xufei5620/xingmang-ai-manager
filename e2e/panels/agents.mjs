import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openAgents = (scenario) => open(scenario, '.agents-page')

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
