import assert from 'node:assert/strict'

/** 正式窗口接假主程序，保留窗口对双击的统一处理。 */
function installTidyHost(keepRunning) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入' } })) })
  const sample = () => import('/xingmang/panels/fixtures/bots.ts')
  window.tidyActions = []
  let running = true
  let schedulePaused = false
  const change = async (action) => {
    window.tidyActions.push(action)
    if (action === 'stop' || !keepRunning) running = false
    if (action === 'run') running = true
    if (action === 'pause' || action === 'resume') schedulePaused = action === 'pause'
    const bot = (await sample()).tidyListingBot
    const state = running ? 'running' : schedulePaused ? 'paused' : 'idle'
    const statusLabel = running ? bot.statusLabel : schedulePaused ? '已暂停' : '已停止'
    return ok({ ...bot, state, statusLabel, schedulePaused, nextRunAt: schedulePaused ? null : bot.nextRunAt })
  }
  const bots = service({
    subscribe: quiet,
    getOverview: async () => ok((await sample()).overview),
    getCompanion: async () => ok((await sample()).tidyListingBot),
    pause: () => change('pause'),
    resume: () => change('resume'),
    stopRun: () => change('stop'),
    runNow: () => change('run'),
  })
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ subscribe: quiet, getSession: async () => ok((await import('/xingmang/panels/host/fake-bridge.ts')).createFakeSession()) }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: ['bots'], failed: [] }), forSession: () => ({ bots }) },
  }
}

export default function register({ check, open, visit }) {
  const openBots = (scenario) => open(scenario, '.bots-page')

  async function withTidyHost(shared, keepRunning, test) {
    await openBots('应用7_Bot_全部Bot')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage()
    try {
      await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installTidyHost, keepRunning)
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await page.locator('.xm-sidebar').getByRole('button', { name: /^Bot/ }).first().click()
      await page.locator('.bots-entry').filter({ hasText: '文件整理' }).first().click()
      await page.getByRole('heading', { name: '分析文件中' }).waitFor()
      await test(page)
    } finally {
      await page.close()
    }
  }

  check('pausing a bot keeps the current analysis and its separate stop button', async (shared) => {
    await withTidyHost(shared, true, async (page) => {
      const working = page.getByRole('heading', { name: '分析文件中' })
      const stop = page.getByRole('button', { name: '停止', exact: true })
      const pause = page.getByRole('button', { name: '暂停计划' })
      const resume = page.getByRole('button', { name: '恢复运行' })
      await stop.waitFor()
      await pause.click()
      await resume.waitFor()
      assert.equal(await working.isVisible(), true)
      assert.equal(await stop.isVisible(), true)
      assert.equal(await page.getByText('自动运行已暂停', { exact: true }).isVisible(), true)
      await resume.press('Enter')
      await pause.waitFor()
      assert.equal(await working.isVisible(), true)
      const box = await stop.boundingBox()
      const point = [box.x + box.width / 2, box.y + box.height / 2]
      await page.mouse.click(...point)
      await page.getByRole('button', { name: '立即运行' }).waitFor()
      await page.mouse.click(...point)
      assert.equal(await working.isVisible(), false)
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause', 'resume', 'stop'])
    })
  })

  check('a second click near the left edge of pause cannot stop an active bot', async (shared) => {
    await withTidyHost(shared, true, async (page) => {
      const box = await page.getByTitle('暂停 Bot').boundingBox()
      const point = [box.x + 6, box.y + box.height / 2]
      await page.mouse.click(...point)
      await page.getByRole('button', { name: '恢复运行' }).waitFor()
      await page.mouse.click(...point)
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause'])
      assert.equal(await page.getByRole('heading', { name: '分析文件中' }).isVisible(), true)
    })
  })

  check('a second click on run cannot stop the bot just started', async (shared) => {
    await withTidyHost(shared, true, async (page) => {
      const stop = page.getByRole('button', { name: '停止', exact: true })
      await stop.click()
      const run = page.getByRole('button', { name: '立即运行' })
      await page.waitForFunction(() => document.querySelector('.bots-header .xm-button:not(.settling)')?.textContent.includes('立即运行'))
      const box = await run.boundingBox()
      const point = [box.x + box.width / 2, box.y + box.height / 2]
      await page.mouse.click(...point)
      await stop.waitFor()
      await page.mouse.click(...point)
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['stop', 'run'])
      assert.equal(await page.getByRole('heading', { name: '分析文件中' }).isVisible(), true)
    })
  })

  check('a second click on pause cannot resume a bot that was analysing files', async (shared) => {
    // 分析恰好在暂停时完成，恢复按钮仍然要挡住双击。
    await withTidyHost(shared, false, async (page) => {
      const pause = page.getByTitle('暂停 Bot')
      const resume = page.getByRole('button', { name: '恢复运行' })
      const waitingForMouse = () => resume.evaluate((button) => getComputedStyle(button).cursor === 'default' && button.classList.contains('settling'))
      const box = await pause.boundingBox()
      const point = [box.x + box.width / 2, box.y + box.height / 2]
      await page.mouse.click(...point)
      await resume.waitFor()
      assert.equal(await waitingForMouse(), true)
      // 两次都被系统当成单击时，窗口按双击次数做的保护管不到。
      await page.mouse.click(...point)
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause'])
      assert.equal(await page.getByText('已暂停', { exact: true }).isVisible(), true)
      // 在灰色按钮另一侧按住，等亮起再松开。click 到达时已经过了保护期。
      const target = await resume.boundingBox()
      await page.mouse.move(target.x + 12, target.y + target.height / 2)
      await page.mouse.down()
      assert.equal(await waitingForMouse(), true)
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 600)))))
      assert.equal(await waitingForMouse(), false)
      await page.mouse.up()
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause'])
      await resume.click()
      await pause.waitFor()
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause', 'resume'])
      // 这次系统认出了双击。键盘随后明确要求恢复，照常响应。
      await page.mouse.click(...point)
      await resume.waitFor()
      await page.mouse.down({ clickCount: 2 })
      await page.mouse.up({ clickCount: 2 })
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause', 'resume', 'pause'])
      assert.equal(await waitingForMouse(), true)
      await resume.press('Enter')
      await pause.waitFor()
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause', 'resume', 'pause', 'resume'])
    })
  })

  // 一种窗口一条，分得开，不挤在同一份里。
  for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
    check(`bot pages fit ${viewport.width}x${viewport.height} without anything sticking out`, async (page) => {
      const names = ['全部Bot', '首次打开', '对账1已完成', '对账2待回答', '资讯2今日资讯', '整理2确认清单', '新建2授权文件', '新建3试运行']
      // 工牌掉下来的那一下会晃出去，等它停稳才算。
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.setViewportSize(viewport)
      for (const name of names) {
        await openBots(`应用7_Bot_${name}`)
        const sticking = await page.evaluate(() => [...document.querySelectorAll('.bots-body *')]
          // 画里的树枝和小鸟本来就伸到边上；选中的角标故意压着按钮的角。
          .filter((element) => !element.closest('.bots-scene, .bots-portrait') && !element.matches('[role="radio"], [role="radio"] *'))
          .filter((element) => {
            const { overflowX, display } = getComputedStyle(element)
            return element.clientWidth > 0 && display !== 'inline' && overflowX === 'visible' && element.scrollWidth > element.clientWidth + 1
          })
          .map((element) => `${element.tagName}.${element.className} ${element.scrollWidth}>${element.clientWidth}`))
        assert.deepEqual(sticking, [], `${name} ${viewport.width}x${viewport.height}`)
      }
    })
  }

  check('a bot question can be answered with the keyboard, and nothing is chosen in advance', async (page) => {
    await openBots('应用7_Bot_对账2待回答')
    const submit = page.getByRole('button', { name: '提交' })
    assert.equal(await submit.isDisabled(), true)
    const option = page.locator('.bots-body').getByRole('radio', { name: /不计入/ })
    assert.equal(await option.getAttribute('aria-checked'), 'false')
    await option.focus()
    await page.keyboard.press('Space')
    assert.equal(await option.getAttribute('aria-checked'), 'true')
    assert.equal(await submit.isEnabled(), true)
    await submit.focus()
    await page.keyboard.press('Enter')
    await page.locator('.xm-toast').waitFor()
  })

  check('the frequency menu opens and closes with the keyboard and gives focus back', async (page) => {
    await openBots('应用7_Bot_对账1已完成')
    const trigger = page.locator('.bots-schedule [aria-haspopup]').first()
    await trigger.focus()
    await page.keyboard.press('Enter')
    const menu = page.getByRole('menu')
    await menu.waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await menu.count(), 0)
    assert.equal(await trigger.evaluate((button) => button === document.activeElement), true)
  })

  check('Enter does not describe an empty bot', async (page) => {
    await openBots('应用7_Bot_新建1描述需求')
    const box = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    await box.focus()
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('.xm-toast').count(), 0)
    // 示例只填进输入框，客户自己点了才发。
    await page.getByRole('button', { name: '每天生成 10 道口算题' }).click()
    assert.equal(await box.inputValue(), '每天生成 10 道口算题')
    assert.equal(await page.locator('.xm-toast').count(), 0)
    await box.fill('每天 21:30 汇总销售表')
    await page.keyboard.press('Enter')
    await page.locator('.xm-toast').waitFor()
  })
}
