import assert from 'node:assert/strict'

/** 正式入口配假主程序。预设还没设置好时不在列表里，选择文件夹只回数量。 */
function installBotsHost() {
  if (location.pathname !== '/xingmang/panels/host/index.html' || !location.search.startsWith('?bots-host=')) return
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入', retryable: false } })) })
  const session = {
    authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, account: { userId: 7, username: 'demo', displayName: '示例', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' },
  }
  window.botCalls = []
  const listeners = new Set()
  let bot = null
  let removed = null
  const overview = () => ({
    sessionRevision: 1, companions: bot && bot.state !== 'setup-required' ? [bot] : [],
    needsCustomerCount: 0, recentRuns: [], suggestedKinds: ['news', 'tidy'].filter((kind) => kind !== bot?.kind), runsWithoutOpening: false,
  })
  function save(change) {
    bot = { ...bot, ...change }
    for (const listener of listeners) listener({ type: 'overview-changed', sessionRevision: 1, overview: overview() })
    return ok(bot)
  }
  const record = (name, act) => async (input) => {
    window.botCalls.push([name, input])
    return act(input)
  }
  const bots = service({
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    getOverview: async () => {
      if (location.search === '?bots-host=saved' && !bot && !removed) bot = (await import('/xingmang/panels/fixtures/bots.ts')).newsBot
      if (location.search === '?bots-host=unconfirmed' && !bot && !removed) {
        const { newsBot } = await import('/xingmang/panels/fixtures/bots.ts')
        bot = { ...newsBot, scheduleEnabled: false, scheduleNeedsConfirmation: true, nextRunAt: null }
      }
      return ok(overview())
    },
    getCompanion: async () => ok(bot),
    addPreset: record('addPreset', async ({ kind }) => {
      const { newsSetupBot, tidySetupBot } = await import('/xingmang/panels/fixtures/bots.ts')
      const news = { topics: [], sites: [], recommendedSources: { available: false, enabled: false } }
      return save({ ...(kind === 'news' ? { ...newsSetupBot, news } : tidySetupBot), memories: [], scheduleEnabled: false, nextRunAt: null })
    }),
    chooseTidyFolder: record('chooseTidyFolder', ({ place }) => save({
      state: 'idle', folder: { folderId: place, displayName: place === 'other' ? '旧照片' : '下载', allowed: true }, tidyFileCount: place === 'other' ? 17 : 42,
    })),
    updateNewsSettings: record('updateNewsSettings', ({ topics, addSite }) => {
      const sites = addSite ? [{ siteId: 'source', name: '陶艺周报', address: addSite }] : bot.news.sites
      const news = { ...bot.news, topics: topics ?? bot.news.topics, sites }
      return save({ news, state: news.topics.length && sites.length ? 'idle' : 'setup-required' })
    }),
    updateSettings: record('updateSettings', ({ scheduleEnabled }) => save({ scheduleEnabled, scheduleNeedsConfirmation: false, nextRunAt: scheduleEnabled ? '2027-02-28T08:00:00' : null })),
    runNow: record('runNow', () => save({ state: 'running' })),
    remove: record('remove', () => { removed = bot; bot = null; return ok({ undoToken: 'undo' }) }),
    undoRemove: record('undoRemove', () => save(removed)),
  })
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(session), subscribe: quiet }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: ['bots'], failed: [] }), forSession: () => ({ bots }) },
  }
}

export default function register({ check, open, visit }) {
  const openBots = (scenario) => open(scenario, '.bots-page')
  let installed = false
  async function enter(page, start = 'empty') {
    if (!installed) {
      await page.addInitScript(installBotsHost)
      installed = true
    }
    await page.setViewportSize({ width: 960, height: 560 })
    await visit(page, `/xingmang/panels/host/index.html?bots-host=${start}`, '.xm-sidebar')
    await page.locator('.xm-sidebar').getByRole('button', { name: /^Bot/ }).click()
    await page.locator('.bots-body').waitFor()
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const automatic = (page) => page.getByRole('switch', { name: '自动运行', exact: true })
  const calls = (page) => page.evaluate(() => window.botCalls)

  async function clickInSmallWindow(control) {
    await control.scrollIntoViewIfNeeded()
    const box = await control.boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= 960 && box.y >= 0 && box.y + box.height <= 560, `${control} 在小窗口里显示不全`)
    await control.click()
  }

  async function runOnce(page, companionId, control, working) {
    await clickInSmallWindow(control)
    await working.waitFor()
    const runs = (await calls(page)).filter(([name]) => name === 'runNow')
    assert.equal(runs.length, 1)
    assert.equal(runs[0][1].companionId, companionId)
    assert.ok(runs[0][1].clientRequestId)
  }

  check('bot host picks and changes a folder without starting a run until asked', async (page) => {
    await enter(page)
    await button(page, '选择文件夹').click()
    const other = button(page, '选择其他文件夹')
    await other.waitFor()
    assert.equal(await automatic(page).count(), 1)
    assert.equal(await automatic(page).isDisabled(), true)
    assert.equal(await page.locator('.bots-entry').count(), 0)
    await page.getByRole('button', { name: /^桌面/ }).waitFor()
    await page.getByRole('button', { name: /^下载/ }).click()
    await page.getByText('可整理 42 个文件').waitFor()
    await clickInSmallWindow(other)
    await page.getByText('可整理 17 个文件').waitFor()
    await page.getByRole('heading', { name: /旧照片/ }).waitFor()
    assert.deepEqual((await calls(page)).map(([name, { clientRequestId, ...input }]) => [name, input]), [
      ['addPreset', { kind: 'tidy' }],
      ['chooseTidyFolder', { companionId: 'tidy', place: 'downloads' }],
      ['chooseTidyFolder', { companionId: 'tidy', place: 'other' }],
    ])
    assert.equal(await automatic(page).isEnabled(), true)
    assert.equal(await automatic(page).getAttribute('aria-checked'), 'false')
    await runOnce(page, 'tidy', button(page, '立即运行'), page.getByRole('heading', { name: '分析文件中' }))
  })

  check('bot host saves topics and sources before allowing a first edition or an independent schedule', async (page) => {
    await enter(page)
    await button(page, '设置关注主题').click()
    const generate = button(page, '生成首份资讯')
    const schedule = automatic(page)
    await generate.waitFor()
    assert.equal(await generate.isDisabled(), true)
    const topic = page.getByRole('textbox', { name: '添加主题' })
    await topic.fill('陶艺')
    await topic.press('Enter')
    await button(page, '移除 陶艺').waitFor()
    assert.equal(await generate.isDisabled(), true)
    assert.equal(await schedule.count(), 1)
    assert.equal(await schedule.isDisabled(), true)
    await page.getByRole('textbox', { name: '添加网站' }).fill('https://example.com/clay')
    await button(page, '添加').click()
    await button(page, '移除 陶艺周报').waitFor()
    await page.locator('.bots-entry').getByText('每日资讯').waitFor()
    assert.equal(await generate.isEnabled(), true)
    assert.equal(await schedule.getAttribute('aria-checked'), 'false')
    await clickInSmallWindow(schedule)
    const next = page.getByText(/下次运行.*2 月 28 日 8:00/)
    await next.waitFor()
    assert.equal(await schedule.getAttribute('aria-checked'), 'true')
    assert.equal(await page.getByRole('switch', { name: '开机自动启动' }).getAttribute('aria-checked'), 'false')
    await schedule.click()
    await next.waitFor({ state: 'detached' })
    assert.equal(await schedule.getAttribute('aria-checked'), 'false')
    assert.deepEqual(await calls(page), [
      ['addPreset', { kind: 'news' }],
      ['updateNewsSettings', { companionId: 'news', topics: ['陶艺'] }],
      ['updateNewsSettings', { companionId: 'news', addSite: 'example.com/clay' }],
      ['updateSettings', { companionId: 'news', scheduleEnabled: true }],
      ['updateSettings', { companionId: 'news', scheduleEnabled: false }],
    ])
    await runOnce(page, 'news', generate, page.locator('.bots-working'))
  })

  check('bot host lets the customer keep an ambiguous old schedule off without enabling it first', async (page) => {
    await enter(page, 'unconfirmed')
    await page.locator('.bots-entry').getByText('每日资讯').click()
    const hint = page.getByText(/无法确认旧版的自动运行设置/)
    await hint.waitFor()
    assert.equal(await automatic(page).getAttribute('aria-checked'), 'false')
    assert.deepEqual(await calls(page), [])
    await clickInSmallWindow(button(page, '保持关闭'))
    await hint.waitFor({ state: 'detached' })
    assert.equal(await automatic(page).getAttribute('aria-checked'), 'false')
    assert.deepEqual(await calls(page), [['updateSettings', { companionId: 'news', scheduleEnabled: false }]])
  })

  check('bot host cancels removal without a request, then confirms and undoes it', async (page) => {
    await enter(page, 'saved')
    await page.locator('.bots-entry').getByText('每日资讯').click()
    const remove = button(page, '删除 Bot')
    const dialog = page.getByRole('dialog', { name: '删除 Bot' })
    await clickInSmallWindow(remove)
    assert.deepEqual(await calls(page), [])
    await dialog.getByText(/每日资讯.*停止运行/).waitFor()
    await button(dialog, '取消').click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await calls(page), [])
    await remove.click()
    await clickInSmallWindow(button(dialog, '删除'))
    await button(page, '撤销').click()
    await remove.waitFor()
    assert.deepEqual(await calls(page), [['remove', { companionId: 'news' }], ['undoRemove', { undoToken: 'undo' }]])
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
