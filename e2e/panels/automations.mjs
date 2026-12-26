import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openPage = (scenario = '自动任务') => open(scenario, '.automations-card')

  /** 从左侧栏点进来：带「选择文件夹」和开机启动那一行，跟真的软件一样。 */
  async function enterFromSidebar(page) {
    await open('首页')
    await page.getByRole('button', { name: /^自动任务/ }).first().click()
    await page.locator('.automations-card').first().waitFor()
  }

  check('the automations page and its editor fit every window size without cutting off the main buttons', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      await openPage()
      const overflow = await page.locator('.automations .xm-scroll-view').evaluate((view) => view.scrollWidth - view.clientWidth)
      assert.equal(overflow, 0, `${viewport.width} 横向放不下`)
      await page.getByRole('button', { name: '新建任务', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '新建任务' })
      await dialog.getByRole('radio', { name: '每周' }).click()
      for (const button of ['创建', '试运行', '关闭']) {
        const box = await dialog.getByRole('button', { name: button, exact: true }).boundingBox()
        assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `${viewport.width}×${viewport.height} 看不到「${button}」`)
      }
    }
  })

  check('an empty task is not created, and the typed one can be created and undone', async (page) => {
    await enterFromSidebar(page)
    const cards = page.locator('.automations-card')
    const before = await cards.count()
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    assert.equal(await content.evaluate((element) => element === document.activeElement), true)
    await dialog.getByRole('button', { name: '创建' }).click()
    await page.getByText('请输入任务内容').waitFor()
    assert.equal(await dialog.count(), 1)
    await content.fill('每天整理订单')
    await dialog.getByRole('button', { name: '推后 30 分钟' }).click()
    await dialog.getByRole('button', { name: '创建' }).click()
    await page.getByText('已创建，每天 9:30 首次执行').waitFor()
    assert.equal(await cards.count(), before + 1)
    await page.getByRole('button', { name: '撤销' }).click()
    await page.waitForFunction((count) => document.querySelectorAll('.automations-card').length === count, before)
  })

  check('closing a half-filled task keeps it for next time, and it can be cleared', async (page) => {
    await enterFromSidebar(page)
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByRole('textbox', { name: '任务内容' }).fill('每天整理订单')
    await page.keyboard.press('Escape')
    assert.equal(await dialog.count(), 0)
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    await dialog.getByText('已恢复未完成的内容').waitFor()
    assert.equal(await dialog.getByRole('textbox', { name: '任务内容' }).inputValue(), '每天整理订单')
    await dialog.getByRole('button', { name: '清空' }).click()
    assert.equal(await dialog.getByRole('textbox', { name: '任务内容' }).inputValue(), '')
  })

  check('the switch on a card turns the task off without opening the editor', async (page) => {
    await openPage()
    const toggle = page.getByRole('switch', { name: '启用 昨日订单检查' })
    await toggle.click()
    await page.getByText('已停用 昨日订单检查').waitFor()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.getByRole('button', { name: /^编辑 昨日订单检查/ }).click({ position: { x: 20, y: 120 } })
    assert.equal(await page.getByRole('dialog', { name: '编辑任务' }).count(), 1)
  })

  check('changes to a saved task are not lost by a click outside the editor', async (page) => {
    await openPage()
    await page.getByRole('button', { name: /^编辑 昨日订单检查/ }).focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: '编辑任务' })
    await dialog.getByRole('textbox', { name: '任务内容' }).fill('改过的内容')
    await page.mouse.click(20, 450)
    assert.equal(await dialog.count(), 1)
    await dialog.getByRole('button', { name: '保存' }).click()
    await page.getByText('已保存').waitFor()
  })

  check('a folder can be chosen and removed, and an AI that is not installed cannot be picked', async (page) => {
    await enterFromSidebar(page)
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByRole('button', { name: '选择文件夹' }).click()
    await dialog.getByText('店铺资料').waitFor()
    await dialog.getByRole('button', { name: '移除文件夹' }).click()
    await dialog.getByRole('button', { name: 'DeepSeek' }).click()
    const menu = page.getByRole('menu', { name: '选择 AI' })
    assert.equal(await menu.getByRole('menuitemradio', { name: /Grok/ }).isDisabled(), true)
    await menu.getByRole('menuitemradio', { name: 'Codex' }).click()
    assert.equal(await dialog.getByRole('button', { name: 'Codex' }).count(), 1)
  })
}
