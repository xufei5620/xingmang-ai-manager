import assert from 'node:assert/strict'

// 预览页的 Bot 不会变化。这里用正式入口，记录真正发到主程序的操作。
function installBotsHost() {
  const ok = (data) => ({ ok: true, data })
  const service = (methods) => new Proxy({ subscribe: () => () => undefined, ...methods }, {
    get: (target, key) => target[key] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '暂不可用', retryable: false } })),
  })
  const owner = { siteId: 'xm', userId: 7 }
  const session = {
    authenticated: true, sessionRevision: 1, lease: { ...owner, sessionRevision: 1 }, account: { userId: 7, username: 'demo', displayName: '示例', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' },
  }
  const sample = () => import('/xingmang/panels/fixtures/bots.ts')
  let sales
  const listeners = new Set()
  window.changeBotSession = (userId, sessionRevision) => {
    const next = { ...session, sessionRevision, account: { ...session.account, userId }, lease: { ...owner, userId, sessionRevision } }
    for (const listener of listeners) listener({ type: 'session-changed', sessionRevision, session: next })
  }
  window.botCalls = []
  const bots = (revision) => service({
    getOverview: async () => ok((await sample()).overview),
    getCompanion: async () => {
      sales ??= (await sample()).salesDoneBot
      window.botRevision = revision
      return ok(sales)
    },
    removeMemory: async ({ memoryId }) => {
      sales = { ...sales, memories: sales.memories.filter((entry) => entry.memoryId !== memoryId) }
      return ok(sales)
    },
    saveMemory: async ({ companionId, text, restoreId }) => {
      window.botCalls.push(['save', companionId, text])
      window.savedAtRevision = revision
      if (window.failOnce === text) {
        window.failOnce = null
        return { ok: false, error: { code: 'UNAVAILABLE', customerMessage: '保存失败', retryable: true } }
      }
      sales = { ...sales, memories: [...sales.memories, { memoryId: restoreId ?? crypto.randomUUID(), text }] }
      return ok(sales)
    },
    remove: async ({ companionId }) => {
      window.botCalls.push(['remove', companionId])
      return ok({ undoToken: 'restore-sales' })
    },
    undoRemove: async ({ undoToken }) => {
      window.botCalls.push(['undo', undoToken])
      return ok((await sample()).salesDoneBot)
    },
  })
  window.xingmangUi = {
    window: service({ getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(session), subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } }),
    billing: service({}), recovery: service({}),
    chat: service({ listDrafts: async () => ok({ owner, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    domains: { list: async () => ok({ ready: ['bots', 'settings'], failed: [] }), forSession: (revision) => ({ bots: bots(revision), settings: service({}) }) },
  }
}

export default function register({ check, open, visit }) {
  const openBots = (scenario) => open(scenario, '.bots-page')

  async function withSalesBot(shared, run) {
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await page.addInitScript(installBotsHost)
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await page.getByRole('button', { name: /^Bot/ }).first().click()
      await page.locator('.bots-page').getByRole('button', { name: /对账/ }).first().click()
      await page.getByRole('button', { name: '删除 Bot' }).waitFor()
      await run(page)
    } finally {
      await page.close()
    }
  }

  check('deleting a bot asks first, defaults to cancel and still offers undo', (shared) => withSalesBot(shared, async (page) => {
    const remove = page.getByRole('button', { name: '删除 Bot', exact: true })
    const question = page.getByRole('dialog', { name: '删除 Bot' })
    await remove.click()
    assert.deepEqual(await page.evaluate(() => window.botCalls), [])
    assert.match(await question.innerText(), /销售对账.*记忆.*运行记录/)
    assert.equal(await question.getByRole('button', { name: '取消' }).evaluate((button) => button === document.activeElement), true)
    await page.keyboard.press('Enter')
    assert.equal(await question.count(), 0)
    await remove.click()
    await page.keyboard.press('Escape')
    assert.deepEqual(await page.evaluate(() => window.botCalls), [])
    await remove.click()
    await question.getByRole('button', { name: '删除', exact: true }).click()
    await page.getByRole('button', { name: '撤销' }).click()
    await remove.waitFor()
    assert.deepEqual(await page.evaluate(() => window.botCalls), [['remove', 'sales'], ['undo', 'restore-sales']])
  }))

  check('deleting two bot memories leaves both recoverable from the visible undo button', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    const original = await list.locator('div > span').allTextContents()
    assert.equal(original.length, 2)
    await remove.click()
    await page.getByText('已删除记忆', { exact: true }).waitFor()
    // 两次各自独立的点击，第二次不会被当作双击。
    await page.waitForTimeout(550)
    await remove.click()
    await list.getByText('暂无记忆').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.getByRole('button', { name: '撤销' }).click()
    await list.locator('div > span').nth(1).waitFor()
    assert.deepEqual(await page.evaluate(() => window.botCalls), original.map((text) => ['save', 'sales', text]))
    assert.deepEqual(await list.locator('div > span').allTextContents(), original)
  }))

  check('bot memory undo follows the current login for the same owner and vanishes on a switch', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    const undo = page.getByRole('button', { name: '撤销' })
    const original = await list.locator('div > span').allTextContents()
    await remove.click()
    await undo.waitFor()
    await page.evaluate(() => window.changeBotSession(7, 2))
    await page.waitForFunction(() => window.botRevision === 2)
    await undo.click()
    assert.equal(await page.evaluate(() => window.savedAtRevision), 2)
    assert.deepEqual(await list.locator('div > span').allTextContents(), [original[1], original[0]])
    await remove.click()
    await undo.waitFor()
    await undo.focus()
    await page.evaluate(() => window.changeBotSession(8, 3))
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    assert.equal(await undo.count(), 0)
    assert.deepEqual(await page.evaluate(() => window.botCalls), [['save', 'sales', original[0]]])
  }))

  check('a failed bot memory stays beside its own retry button until saved', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    const original = await list.locator('div > span').allTextContents()
    await page.evaluate((text) => { window.failOnce = text }, original[1])
    await remove.click()
    await page.getByText('已删除记忆', { exact: true }).waitFor()
    await page.waitForTimeout(550)
    await remove.click()
    await list.getByText('暂无记忆').waitFor()
    await page.getByRole('button', { name: '撤销' }).click()
    const retry = list.getByRole('button', { name: '重试' })
    await page.getByText('保存失败', { exact: true }).waitFor()
    assert.equal(await retry.count(), 1)
    assert.ok((await list.getByRole('status').innerText()).includes(original[1]))
    await page.locator('.xm-toast').waitFor({ state: 'hidden' })
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    assert.deepEqual(await list.locator('div > span').allTextContents(), original)
    assert.deepEqual(await page.evaluate(() => window.botCalls), [...original, original[1]].map((text) => ['save', 'sales', text]))
  }))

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
