import assert from 'node:assert/strict'

export default function register({ check, open, visit }) {
  const openTeamwork = (scenario) => open(scenario, '.teamwork')

  async function startSlowTeamwork(page, fromHome = false) {
    await page.setViewportSize({ width: 960, height: 560 })
    const sidebar = page.locator('.xm-sidebar')
    await visit(page, '/xingmang/panels/preview/apps-host.html', '.xm-sidebar')
    await page.evaluate(() => {
      window.appsHost.waitForTeamwork = (id) => new Promise((resolve) => {
        window.pendingTeamwork = { id, resolve }
      })
    })
    const card = page.getByRole('button', { name: '打开多 AI 分工' })
    const apps = sidebar.getByRole('button', { name: '应用中心' })
    if (fromHome) {
      await page.getByRole('button', { name: '切换 AI，当前：Codex' }).click()
      await page.getByRole('switch', { name: '多 AI 分工' }).click()
      await page.keyboard.press('Escape')
    } else {
      await apps.click()
      await card.click()
    }
    const field = page.getByRole('textbox', { name: '向 Codex 描述你的任务' })
    const send = page.locator('.composer-send')
    await field.fill('制作陶艺课预约网页')
    await send.click()
    await page.waitForFunction(() => Boolean(window.pendingTeamwork))
    if (fromHome) await apps.click()
    else await page.getByRole('button', { name: /^返回/ }).click()
    await card.waitFor()
    return { field, send, card, sidebar }
  }

  check('teamwork creation from home stays blocked in both entrances until it is accepted', async (page) => {
    const { field, send, card, sidebar } = await startSlowTeamwork(page, true)
    await card.click()
    assert.equal(await field.inputValue(), '制作陶艺课预约网页')
    assert.equal(await send.isDisabled(), true)
    await page.getByRole('button', { name: /^返回/ }).click()
    await sidebar.getByRole('button', { name: '首页', exact: true }).click()
    await page.getByText('正在创建分工', { exact: true }).waitFor()
    assert.equal(await send.isDisabled(), true)
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await page.waitForFunction(() => window.appsHost.openedTeamwork === window.pendingTeamwork.id)
    assert.deepEqual(await page.evaluate(() => window.appsHost.calls), [['teamwork', '制作陶艺课预约网页']])
  })

  check('teamwork creation keeps the rejected words as well as edits made while waiting', async (page) => {
    const { field, send, card } = await startSlowTeamwork(page)
    await card.click()
    await field.fill('新的需求')
    assert.equal(await send.isDisabled(), true)
    await page.evaluate(() => window.pendingTeamwork.resolve(false))
    await page.getByText('未能创建分工，请重试').waitFor()
    assert.equal(await field.inputValue(), '新的需求')
    await page.getByRole('button', { name: '恢复原文' }).click()
    assert.equal(await field.inputValue(), '制作陶艺课预约网页')
    await page.getByRole('button', { name: '撤销恢复' }).click()
    assert.equal(await field.inputValue(), '新的需求')
    assert.equal(await page.evaluate(() => window.appsHost.calls.length), 1)
  })

  check('a refused teamwork from home does not turn an unrelated new message into a teamwork', async (page) => {
    const { field, sidebar } = await startSlowTeamwork(page, true)
    await page.evaluate(() => window.pendingTeamwork.resolve(false))
    await page.getByText('未能创建分工，请重试').waitFor()
    const home = sidebar.getByRole('button', { name: '首页', exact: true })
    const menu = page.getByRole('button', { name: '切换 AI，当前：Codex' })
    const toggle = page.getByRole('switch', { name: '多 AI 分工' })
    await home.click()
    await menu.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'true')
    await page.keyboard.press('Escape')
    await field.fill('给我讲个笑话')
    await sidebar.getByRole('button', { name: '应用中心' }).click()
    await home.click()
    await menu.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.equal(await page.evaluate(() => window.appsHost.calls.length), 1)
  })

  check('turning teamwork off after a refused home draft survives a page change and a shorter question', async (page) => {
    await visit(page, '/xingmang/panels/preview/apps-host.html', '.xm-sidebar')
    await page.evaluate(() => { window.appsHost.waitForTeamwork = async () => false })
    const menu = page.getByRole('button', { name: '切换 AI，当前：Codex' })
    const toggle = page.getByRole('switch', { name: '多 AI 分工' })
    const field = page.getByRole('textbox', { name: '向 Codex 描述你的任务' })
    const sidebar = page.locator('.xm-sidebar')
    const original = '字'.repeat(20_001)
    await menu.click()
    await toggle.click()
    await page.keyboard.press('Escape')
    await field.fill(original)
    await field.press('Enter')
    await page.getByText('未能创建分工，请重试').waitFor()
    await menu.click()
    await toggle.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    await page.keyboard.press('Escape')
    await sidebar.getByRole('button', { name: '应用中心' }).click()
    await field.waitFor({ state: 'detached' })
    await sidebar.getByRole('button', { name: '首页', exact: true }).click()
    assert.equal(await field.inputValue(), original)
    await menu.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    await page.keyboard.press('Escape')
    await field.fill('这句话怎么改？')
    await field.press('Enter')
    // 这个夹具只接了分工，普通对话由假主程序明确回「尚未接入」。
    await page.getByText('当前版本尚未接入', { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.appsHost.calls), [['teamwork', original]])
  })

  check('teamwork creation survives leaving the page and opens the submitted task only once', async (page) => {
    const { field, send, card } = await startSlowTeamwork(page)
    await card.click()
    await field.fill('制作陶艺课预约网页！')
    assert.equal(await send.isDisabled(), true)
    assert.match(await page.locator('.composer [role="status"]').innerText(), /正在创建/)
    await field.press('Enter')
    assert.deepEqual(await page.evaluate(() => window.appsHost.calls), [['teamwork', '制作陶艺课预约网页']])
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await page.waitForFunction(() => window.appsHost.openedTeamwork === window.pendingTeamwork.id)
    await page.getByRole('button', { name: /^返回/ }).click()
    await card.click()
    assert.equal((await field.inputValue()).trim(), '制作陶艺课预约网页！')
    assert.equal(await send.isEnabled(), true)
  })

  check('teamwork creation refused while away leaves the draft for a manual retry', async (page) => {
    const { field, send, card } = await startSlowTeamwork(page)
    await page.evaluate(() => window.pendingTeamwork.resolve(false))
    await page.getByText('未能创建分工，请重试').waitFor()
    await card.click()
    assert.equal(await field.inputValue(), '制作陶艺课预约网页')
    assert.equal(await send.isEnabled(), true)
    await send.click()
    await page.waitForFunction(() => window.appsHost.calls.length === 2)
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await page.waitForFunction(() => window.appsHost.openedTeamwork === window.pendingTeamwork.id)
  })

  check('a teamwork created in the background opens on return without taking over another page', async (page) => {
    const { card } = await startSlowTeamwork(page)
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await card.click()
    await page.waitForFunction(() => window.appsHost.openedTeamwork === window.pendingTeamwork.id)
    assert.equal(await page.evaluate(() => window.appsHost.calls.length), 1)
  })

  check('a late teamwork receipt cannot erase another account’s identical draft', async (page) => {
    const { field, send, card, sidebar } = await startSlowTeamwork(page)
    await page.evaluate(() => window.appsHost.switchAccount())
    await field.waitFor()
    await sidebar.getByRole('button', { name: '应用中心' }).click()
    await card.click()
    await field.fill('制作陶艺课预约网页')
    assert.equal(await send.isEnabled(), true)
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await field.inputValue(), '制作陶艺课预约网页')
    assert.equal(await page.evaluate(() => window.appsHost.openedTeamwork), undefined)
  })

  check('teamwork fits the smallest window without scrolling sideways or covering its buttons', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    for (const scenario of ['多AI分工02_任务清单', '多AI分工06_进行中', '多AI分工11_完成', '多AI分工12_任务详情', '多AI分工15_撤销本次修改', '多AI分工17_设为Bot']) {
      await openTeamwork(scenario)
      const overflow = await page.evaluate(() => ({
        page: document.documentElement.scrollWidth - window.innerWidth,
        dialogBottom: document.querySelector('[role="dialog"]')?.getBoundingClientRect().bottom ?? 0,
        composerBottom: document.querySelector('.conversation-composer').getBoundingClientRect().bottom,
        height: window.innerHeight,
      }))
      assert.ok(overflow.page <= 0, scenario)
      assert.ok(overflow.dialogBottom <= overflow.height && overflow.composerBottom <= overflow.height, scenario)
    }
  })

  check('another AI can be chosen for one task before starting, and a task can be left out', async (page) => {
    await openTeamwork('多AI分工02_任务清单')
    await page.getByRole('button', { name: '更换 AI，当前：Grok' }).click()
    await page.getByRole('menuitemradio', { name: 'DeepSeek' }).click()
    assert.equal(await page.getByRole('menu').count(), 0)
    assert.equal(await page.getByRole('button', { name: '更换 AI，当前：DeepSeek' }).count(), 2)
    await page.getByRole('button', { name: '移除 核对同行价格' }).click()
    assert.equal(await page.getByText('核对同行价格').count(), 0)
  })

  check('a double click on the cross leaves out one task, not the next one that moved up', async (page) => {
    await openTeamwork('多AI分工02_任务清单')
    const tasks = page.locator('.teamwork-plan-task')
    const before = await tasks.count()
    await tasks.first().getByRole('button', { name: /^移除/ }).dblclick()
    await page.waitForFunction((count) => document.querySelectorAll('.teamwork-plan-task').length < count, before)
    assert.equal(await tasks.count(), before - 1)
    // 停一下再点，照样移得掉。
    await tasks.first().getByRole('button', { name: /^移除/ }).click({ delay: 20 })
    assert.equal(await tasks.count(), before - 2)
  })

  check('starting hands the work out once, and stopping offers to continue', async (page) => {
    await openTeamwork('多AI分工02_任务清单')
    await page.getByRole('button', { name: '开始', exact: true }).click()
    await page.locator('.teamwork-flight').first().waitFor()
    await page.locator('.teamwork-flight').first().waitFor({ state: 'detached' })
    await page.locator('.teamwork-node').first().click()
    await page.getByRole('heading', { name: '汇总订单和退款' }).waitFor()
    await page.getByRole('button', { name: '分工', exact: true }).click()
    await page.getByRole('button', { name: '停止', exact: true }).click()
    await page.getByRole('button', { name: '继续', exact: true }).waitFor()
    assert.equal(await page.locator('.teamwork-flight').count(), 0)
  })

  check('two AIs asking at once are answered one after the other, and the composer comes back', async (page) => {
    await openTeamwork('AI提问17_多个AI同时提问')
    const owner = page.locator('.conversation-prompt-owner')
    await owner.getByText('1 / 2').waitFor()
    await page.waitForTimeout(550)
    await page.getByRole('radio', { name: /物流问题/ }).click()
    await page.getByRole('button', { name: '提交' }).click()
    await owner.getByText('汇总订单和退款').waitFor()
    assert.equal(await page.locator('.question').getByRole('radio', { checked: true }).count(), 0)
    await page.waitForTimeout(550)
    await page.getByRole('radio', { name: /^\d?\s*不计入/ }).click()
    await page.getByRole('button', { name: '提交' }).click()
    await page.locator('.conversation-composer').waitFor()
    assert.equal(await page.locator('.question-record').count(), 2)
  })

  check('a small window keeps the model name readable, and menus stay inside the page', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openTeamwork('多AI分工06_进行中')
    assert.ok(await page.locator('.composer-model-bar .model span').evaluate((name) => name.getBoundingClientRect().width) >= 40)
    await openTeamwork('多AI分工13_由其他AI检查')
    const [menu, trigger] = await Promise.all([page.getByRole('menu').boundingBox(), page.getByRole('button', { name: '由其他 AI 检查' }).boundingBox()])
    assert.ok(menu.x + menu.width <= trigger.x + trigger.width + 1)
  })

  check('a result without a picture offers the folder inside the result tab', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openTeamwork('多AI分工21_照片整理完成')
    const result = page.locator('.teamwork-panel-body.result')
    await result.getByText('请在文件夹中打开', { exact: true }).waitFor()
    await result.getByRole('button', { name: '打开文件夹' }).click()
    // 画面夹具的打开回调只发提示，不在测试机上打开系统文件夹。
    await page.getByText('这一步还没做', { exact: true }).waitFor()
  })

  check('undo asks which files, counts them, and can be brought back', async (page) => {
    await openTeamwork('多AI分工11_完成')
    await page.getByRole('button', { name: '撤销本次修改' }).click()
    const boxes = page.getByRole('checkbox')
    assert.equal(await boxes.count(), 8)
    await boxes.first().press('Space')
    await page.getByText('已选 7 项').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.getByRole('button', { name: '撤销本次修改' }).click()
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await page.locator('.teamwork-undone').getByRole('button', { name: '恢复' }).click()
    await page.getByRole('button', { name: '撤销本次修改' }).waitFor()
  })

  check('a completed teamwork can undo the remaining file without first restoring the others', async (page) => {
    await openTeamwork('多AI分工11_完成')
    const openUndo = page.getByRole('button', { name: '撤销本次修改', exact: true })
    const confirm = page.getByRole('button', { name: '撤销', exact: true })
    await openUndo.click()
    const report = page.getByRole('checkbox', { name: /经营周报\.docx/ })
    await report.click()
    await confirm.click()
    const summary = page.locator('.teamwork-undone')
    await summary.getByText('已撤销 7 项修改').waitFor()
    assert.equal(await openUndo.count(), 1)
    await openUndo.click()
    assert.equal(await page.getByRole('checkbox').count(), 1)
    assert.equal(await report.isChecked(), true)
    await confirm.click()
    await summary.getByText('已撤销本次修改').waitFor()
    assert.equal(await openUndo.count(), 0)
  })

  check('a Bot needs a name, and its menus open above the dialog', async (page) => {
    await openTeamwork('多AI分工17_设为Bot')
    await page.getByLabel('Bot 名称').fill('  ')
    assert.equal(await page.getByRole('button', { name: '启用' }).isDisabled(), true)
    await page.locator('.teamwork-bot .teamwork-chip').click()
    await page.getByRole('menuitemradio', { name: '每天' }).click()
    assert.equal(await page.getByRole('dialog').count(), 1)
  })
}
