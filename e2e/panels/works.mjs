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

  check('classic works: a recovery replaces the folder hint and takes the customer straight to the recovered media once', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await visit(page, '/xingmang/panels/preview/apps-host.html', '.composer textarea')
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).waitFor()
    const toast = page.locator('.xm-toast')
    await page.evaluate(() => window.appsHost.reportRecovery(0, true))
    await toast.getByRole('button', { name: '更换' }).waitFor()
    await page.evaluate(() => window.appsHost.reportRecovery(2, true))
    await toast.getByText('找回了 2 件以前的作品').waitFor()
    await toast.getByRole('button', { name: '查看' }).click()
    const history = page.getByRole('region', { name: '以前的内容' })
    const media = history.getByRole('radio', { name: '图片和视频' })
    const first = history.getByRole('button', { name: '查看春日海报' })
    await first.waitFor()
    assert.equal(await media.getAttribute('aria-checked'), 'true')
    assert.equal(await media.evaluate((element) => document.activeElement === element), true)
    assert.equal(await first.evaluate((element) => {
      const view = element.closest('.xm-scroll-view').getBoundingClientRect()
      const card = element.getBoundingClientRect()
      return card.top >= view.top && card.bottom <= view.bottom
    }), true)
    await page.evaluate(() => {
      window.appsHost.reportRecovery(2, true)
      window.appsHost.reportRecovery(0, true)
    })
    await history.getByRole('button', { name: '查看去看海' }).click()
    await page.getByRole('button', { name: '另存为' }).waitFor()
    assert.equal(await toast.count(), 0)
    assert.equal(await page.evaluate(() => window.appsHost.historyScans), 1)
  })

  check('classic works: viewing a recovery rescans an open list and ignores a late search', async (page) => {
    const history = await previousWorks(page)
    await page.evaluate(() => window.appsHost.holdHistory())
    await history.getByRole('searchbox').fill('计划31')
    await history.getByText('正在读取以前的内容').waitFor()
    await page.evaluate(() => window.appsHost.reportRecovery(1))
    await page.locator('.xm-toast').getByRole('button', { name: '查看' }).click()
    await history.getByRole('button', { name: '查看春日海报' }).waitFor()
    await page.evaluate(() => window.appsHost.releaseHistory())
    await page.evaluate(() => window.appsHost.reportRecovery(2))
    await page.locator('.xm-toast').getByText('找回了 2 件以前的作品').waitFor()
    assert.equal(await history.getByRole('searchbox').inputValue(), '')
    assert.equal(await history.getByRole('radio', { name: '图片和视频' }).getAttribute('aria-checked'), 'true')
    assert.equal(await page.evaluate(() => window.appsHost.historyScans), 2)
    await page.evaluate(() => window.appsHost.switchAccount())
    await page.locator('.composer textarea').waitFor()
    await page.locator('.xm-toast').waitFor({ state: 'detached' })
    await page.evaluate(() => window.appsHost.reportRecovery(3, false, 1))
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await page.getByRole('button', { name: '添加作品' }).waitFor()
    assert.equal(await page.getByText(/找回了|以前的内容|春日海报/).count(), 0)
  })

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

  check('classic works: a conversation too long for the box leaves the draft and the details alone', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    const history = await previousWorks(page)
    const draft = '长'.repeat(199_990)
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.locator('.composer textarea').fill(draft)
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await history.getByRole('searchbox').fill('计划31')
    await history.getByRole('button', { name: '查看旅行计划31' }).click()
    const dialog = page.getByRole('dialog', { name: '旅行计划31' })
    await dialog.getByRole('button', { name: '接着聊' }).click()
    await page.getByText('内容太长，输入框放不下，请选一段复制').waitFor()
    await dialog.getByRole('button', { name: '复制文字' }).waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    assert.equal(await page.locator('.composer textarea').inputValue(), draft)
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
    await history.getByText('这一件现在读不出来').waitFor()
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

  check('web works: keep the window busy across a new chat shortcut until the customer leaves', async (page) => {
    await visit(page, '/xingmang/panels/preview/apps-host.html', '.composer textarea')
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '导入网页文件', exact: true }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    const activity = () => page.evaluate(() => window.appsHost.activity)
    assert.deepEqual(await activity(), [{ busy: false, work: [] }, { busy: true, work: [] }])
    await page.keyboard.press('Control+n')
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    assert.equal(await page.locator('.works-slot').count(), 1)
    assert.equal(await page.evaluate(() => window.appsHost.calls.some(([name]) => name === 'close')), false)
    await page.getByRole('button', { name: '返回应用中心' }).click()
    await page.locator('.works-slot').waitFor({ state: 'detached' })
    await page.waitForFunction(() => window.appsHost.activity.at(-1)?.busy === false)
    assert.deepEqual(await activity(), [{ busy: false, work: [] }, { busy: true, work: [] }, { busy: false, work: [] }])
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
