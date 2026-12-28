import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openTeamwork = (scenario) => open(scenario, '.teamwork')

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

  check('a Bot needs a name, and its menus open above the dialog', async (page) => {
    await openTeamwork('多AI分工17_设为Bot')
    await page.getByLabel('Bot 名称').fill('  ')
    assert.equal(await page.getByRole('button', { name: '启用' }).isDisabled(), true)
    await page.locator('.teamwork-bot .teamwork-chip').click()
    await page.getByRole('menuitemradio', { name: '每天' }).click()
    assert.equal(await page.getByRole('dialog').count(), 1)
  })
}
