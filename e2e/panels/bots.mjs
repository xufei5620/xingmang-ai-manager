import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openBots = (scenario) => open(scenario, '.bots-page')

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
