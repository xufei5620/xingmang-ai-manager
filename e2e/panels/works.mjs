import assert from 'node:assert/strict'

export default function register({ check, open, visit }) {
  async function previousWorks(page) {
    await visit(page, '/xingmang/panels/preview/apps-host.html', '.composer textarea')
    await page.evaluate(() => { window.appsHost.history = true })
    await page.locator('.composer textarea').fill('写了一半')
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    const history = page.getByRole('region', { name: '以前的内容' })
    await history.waitFor()
    return history
  }

  check('classic works: search beyond the first thirty, copy and continue only into the existing draft', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    const history = await previousWorks(page)
    await history.getByRole('button', { name: '最早一页' }).click()
    await history.getByRole('button', { name: '查看旅行计划1', exact: true }).waitFor()
    await history.getByRole('searchbox').fill('计划31')
    await history.getByRole('button', { name: '查看旅行计划31' }).click()
    const dialog = page.getByRole('dialog', { name: '旅行计划31' })
    const text = '我\n想去看海\n\nAI\n早上出发'
    assert.equal(await dialog.getByRole('region', { name: '对话内容' }).textContent(), text)
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (words) => { window.appsHost.copied = words } } })
    })
    await dialog.getByRole('button', { name: '复制文字' }).click()
    assert.equal(await page.evaluate(() => window.appsHost.copied), text)
    await dialog.getByRole('button', { name: '接着聊' }).click()
    assert.equal(await page.locator('.composer textarea').inputValue(), '写了一半\n\n' + text)
    assert.deepEqual(await page.evaluate(() => window.appsHost.calls.filter(([name]) => ['createConversation', 'sendMessage'].includes(name))), [])
  })

  check('classic works: open archived canvas, editing notes and isolated media without adding items', async (page) => {
    const history = await previousWorks(page)
    const select = (name) => history.getByRole('radio', { name }).click()
    for (const [section, title, words] of [['画布', '旧草图', '已归档 · 白云'], ['剪辑', '落日', '镜头 1，夕阳']]) {
      await select(section)
      await history.getByRole('button', { name: '查看' + title }).click()
      const dialog = page.getByRole('dialog', { name: title })
      await dialog.getByText(words).waitFor()
      assert.equal(await dialog.getByText('接着聊').count(), 0)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })
    }
    await history.getByText('这一件读不出来，原文件还在').waitFor()
    await select('图片和视频')
    for (const title of ['春日海报', '去看海']) {
      await history.getByRole('button', { name: '查看' + title }).click()
      await page.getByRole('button', { name: '另存为' }).click()
      await page.getByRole('button', { name: '返回以前的内容' }).click()
    }
    await history.waitFor()
    assert.deepEqual(await page.evaluate(() => window.appsHost.calls.filter(([name]) => name === 'saveHistory')),
      [['saveHistory', 'old-image'], ['saveHistory', 'old-video']])
    assert.equal(await page.locator('.app-work').count(), 1)
  })

  check('classic works: ignore late details after an account switch and hide the empty section', async (page) => {
    const history = await previousWorks(page)
    await page.evaluate(() => window.appsHost.holdHistory())
    await history.getByRole('button', { name: '查看旅行计划31' }).click()
    await page.getByRole('dialog', { name: '旅行计划31' }).waitFor()
    await page.evaluate(() => window.appsHost.switchAccount())
    await history.waitFor({ state: 'detached' })
    await page.evaluate(() => window.appsHost.releaseHistory())
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await page.getByRole('button', { name: '添加作品' }).waitFor()
    assert.equal(await page.getByText(/以前的内容|想去看海|旅行计划31/).count(), 0)
  })

  check('an opened work fills the panel at every window size and folds the sidebar away', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      await open('应用6_我的作品_记账', '.works-page')
      const frame = await page.locator('.works-frame').boundingBox()
      const main = await page.locator('main.xm-main').boundingBox()
      assert.equal(Math.round(main.x + main.width - frame.x - frame.width), 20)
      assert.equal(Math.round(main.y + main.height - frame.y - frame.height), 18)
      assert.equal(main.x < 80, true)
      const edit = await page.getByRole('button', { name: '继续编辑' }).boundingBox()
      // 窗口按钮在最上面单独一条里，页面自己的按钮要整个在它下面。
      const strip = await page.locator('.xm-topbar').boundingBox()
      assert.equal(edit.y >= strip.y + strip.height, true)
    }
  })
}
