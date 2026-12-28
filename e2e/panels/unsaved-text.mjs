import assert from 'node:assert/strict'

// 字写得多的几处，写了一半离开要先问一句。用正式入口配假主程序，不联网。自定义指令那一处在 host-settings.mjs。

function installFakeHost() {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const calls = []
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入', retryable: false } })) })
  const userId = Number(new URLSearchParams(location.search).get('user')) || 7
  const session = {
    authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId, sessionRevision: 1 }, account: { userId, username: 'demo', displayName: '示例', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang', supportsSavedAccountSwitch: true },
  }
  const bots = () => import('/xingmang/panels/fixtures/bots.ts')
  const botRequest = `test-bot-request-${userId}`
  const domains = {
    automations: service({ subscribe: quiet, getOverview: async () => ok((await import('/xingmang/panels/fixtures/automations.ts')).sampleOverview) }),
    bots: service({
      subscribe: quiet,
      getOverview: async () => {
        const sample = await bots()
        if (window.failedRequest) return ok({
          ...sample.emptyOverview,
          draft: { ...sample.salesDraft, phase: 'failed', failedAt: 'writing', request: window.failedRequest },
        })
        return ok(window.noBots ? sample.emptyOverview : sample.overview)
      },
      getRequestDraft: async () => ok(sessionStorage.getItem(botRequest)),
      saveRequestDraft: async ({ text }) => {
        if (!window.canKeepRequest) return { ok: false, error: { code: 'OPERATION_FAILED', customerMessage: '没有存好' } }
        if (text) sessionStorage.setItem(botRequest, text)
        else sessionStorage.removeItem(botRequest)
        return ok(null)
      },
      describeDraft: async () => {
        sessionStorage.setItem('test-bot-submitted', 'yes')
        return ok((await bots()).salesDraft)
      },
      updateDraft: async ({ description }) => { calls.push(['updateDraft', description]); return ok({ ...(await bots()).salesDraft, description }) },
      getCompanion: async ({ companionId }) => {
        const { newsBot, salesDoneBot } = await bots()
        return ok(companionId === 'news' ? newsBot : { ...salesDoneBot, memories: [{ memoryId: 'one', text: '标题保持简短' }, { memoryId: 'two', text: '金额保留两位小数' }] })
      },
    }),
    settings: service({ subscribe: quiet }),
  }
  window.calls = calls
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(session), subscribe: quiet, logout: async () => { calls.push('logout'); return ok(session) } }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    domains: { list: async () => ok({ ready: ['automations', 'bots', 'settings'], failed: [] }), forSession: () => domains },
  }
}

export default function register({ check, open, visit }) {
  /** 用正式入口另开一页，用完关掉。 */
  const checkHost = (name, run, prepare = () => undefined) => check(name, async (shared) => {
    await open('自动任务', '.automations-card')
    const page = await shared.context().browser().newPage({ viewport: { width: 1200, height: 760 } })
    try {
      await page.addInitScript(installFakeHost)
      await page.addInitScript(prepare)
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await run(page)
    } finally {
      await page.close()
    }
  })
  const question = (page) => page.getByRole('dialog', { name: '有没保存的内容' })
  const keep = async (page) => {
    await question(page).getByRole('button', { name: '继续编辑' }).click()
    await question(page).waitFor({ state: 'detached' })
  }
  /** 「不保存」画出来半秒以后才收。 */
  const drop = async (page) => {
    await question(page).waitFor()
    await page.evaluate(() => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 600))) }))
    await question(page).getByRole('button', { name: '不保存' }).click()
    await question(page).waitFor({ state: 'detached' })
  }
  const goTo = (page, name) => page.getByRole('button', { name }).first().click()

  checkHost('closing a changed task asks first, and a double click on the cross does not throw it away', async (page) => {
    await goTo(page, /^自动任务/)
    const card = page.getByRole('button', { name: /^编辑 昨日订单检查/ })
    const editor = page.getByRole('dialog', { name: '编辑任务' })
    const content = editor.getByRole('textbox', { name: '任务内容' })
    const close = editor.getByRole('button', { name: '关闭' })
    await card.click({ position: { x: 20, y: 120 } })
    const before = await content.inputValue()
    await close.click()
    assert.equal(await editor.count(), 0)

    await card.click({ position: { x: 20, y: 120 } })
    await content.fill('改过的内容')
    await close.dblclick()
    await question(page).getByText('自动任务还没保存').waitFor()
    await keep(page)
    assert.equal(await content.inputValue(), '改过的内容')
    await close.click()
    await drop(page)
    assert.equal(await editor.count(), 0)
    await card.click({ position: { x: 20, y: 120 } })
    assert.equal(await content.inputValue(), before)
  })

  checkHost('a half-written bot memory is asked about before another page, bot, memory or account', async (page) => {
    await goTo(page, /^Bot/)
    const column = page.locator('.bots-page')
    await column.getByRole('button', { name: /对账/ }).first().click()
    await page.getByRole('button', { name: '添加记忆' }).click()
    const input = page.getByRole('textbox', { name: '添加记忆' })
    // 还没写字的，直接走。
    await page.getByRole('button', { name: '编辑', exact: true }).first().click()
    await page.getByRole('textbox', { name: '编辑记忆' }).waitFor()
    await page.getByRole('button', { name: '添加记忆' }).click()
    await input.fill('月底多写一份汇总')
    const leaving = [
      () => page.keyboard.press('Control+n'),
      () => goTo(page, '首页'),
      () => column.getByRole('button', { name: /资讯/ }).first().click(),
      () => page.getByRole('button', { name: '编辑', exact: true }).first().click(),
      async () => {
        await page.getByRole('button', { name: '示例', exact: false }).first().click()
        await page.getByRole('menuitem', { name: '退出登录' }).click()
      },
    ]
    for (const leave of leaving) {
      await leave()
      await question(page).getByText('Bot 的记忆还没保存').waitFor()
      await keep(page)
      assert.equal(await input.inputValue(), '月底多写一份汇总')
    }
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await column.getByRole('button', { name: /资讯/ }).first().click()
    await drop(page)
    await input.waitFor({ state: 'detached' })
    await goTo(page, '首页')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    assert.equal(await question(page).count(), 0)
  })

  checkHost('an unsent bot request survives reopening without generating anything and stays cleared after erasing it', async (page) => {
    const request = '每周五  合并销售表 📊'
    const input = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    const reopen = async () => {
      await visit(page, page.url(), '.xm-sidebar')
      await goTo(page, /^Bot/)
      await input.waitFor()
      await page.waitForFunction(() => document.querySelector('.bots-describe input:enabled:not([readonly])'))
      assert.equal(await page.evaluate(() => sessionStorage.getItem('test-bot-submitted')), null)
    }
    await goTo(page, /^Bot/)
    await input.fill(request)
    await reopen()
    assert.equal(await input.inputValue(), request)
    await input.fill('')
    await reopen()
    assert.equal(await input.inputValue(), '')
  }, () => { window.noBots = true; window.canKeepRequest = true })

  checkHost('the new bot form restores only the current account and never submits on return', async (page) => {
    const input = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    const openNew = async (user) => {
      await visit(page, `/xingmang/panels/host/index.html?user=${user}`, '.xm-sidebar')
      await goTo(page, /^Bot/)
      await goTo(page, '新建 Bot')
      await page.locator('.bots-describe input:enabled:not([readonly])').waitFor()
    }
    await openNew(7)
    await input.fill('这一份留给甲')
    await goTo(page, '首页')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    await openNew(8)
    assert.equal(await input.inputValue(), '')
    await input.fill('这一份留给乙')
    await openNew(7)
    assert.equal(await input.inputValue(), '这一份留给甲')
    assert.equal(await page.evaluate(() => sessionStorage.getItem('test-bot-submitted')), null)
  }, () => { window.canKeepRequest = true })

  checkHost('clearing a failed bot request prevents its earlier text from returning on the next visit', async (page) => {
    const input = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    await page.evaluate(() => sessionStorage.setItem('test-bot-request-7', window.failedRequest))
    await goTo(page, /^Bot/)
    await page.locator('.bots-describe input:enabled:not([readonly])').waitFor()
    assert.equal(await input.inputValue(), '上次生成失败')
    await input.fill('')
    await goTo(page, '首页')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    await goTo(page, /^Bot/)
    await page.locator('.bots-describe input:enabled:not([readonly])').waitFor()
    assert.equal(await input.inputValue(), '')
  }, () => { window.canKeepRequest = true; window.failedRequest = '上次生成失败' })

  checkHost('a half-written bot description is asked about, an example is not', async (page) => {
    await goTo(page, /^Bot/)
    const input = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    await page.getByRole('button', { name: '每天生成 10 道口算题' }).click()
    await goTo(page, '首页')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    await goTo(page, /^Bot/)
    await input.fill('每周五把三张销售表合成一份')
    await goTo(page, '首页')
    await question(page).getByText('Bot 的描述还没保存').waitFor()
    await keep(page)
    assert.equal(await input.inputValue(), '每周五把三张销售表合成一份')
    await goTo(page, '首页')
    await drop(page)
    await page.locator('.bots-page').waitFor({ state: 'detached' })
  }, () => { window.noBots = true })

  checkHost('a description changed on the badge is saved when a shortcut leaves the page', async (page) => {
    await goTo(page, /^Bot/)
    await page.getByRole('textbox', { name: '描述 Bot 的任务' }).fill('每周五把三张销售表合成一份')
    await page.getByRole('button', { name: '生成配置' }).click()
    await page.getByRole('textbox', { name: '任务描述' }).fill('每周五合并三张销售表，标出重复的')
    await page.keyboard.press('Control+n')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => window.calls), [['updateDraft', '每周五合并三张销售表，标出重复的']])
  }, () => { window.noBots = true })
}
