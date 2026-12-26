import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openHistory = (scenario = '历史对话') => open(scenario, '.history-card')
  const row = (page, title) => page.locator('li.history-row', { hasText: title })

  check('history rows open from the whole row and from the keyboard, while the menu does not open the conversation', async (page) => {
    await openHistory()
    await row(page, '每日销售报表').hover()
    await page.getByRole('button', { name: '每日销售报表，更多' }).click()
    assert.equal(await page.locator('.conversation').count(), 0)
    await page.keyboard.press('Escape')
    await row(page, '小店官网').locator('.history-open').focus()
    await page.keyboard.press('Enter')
    await page.locator('.conversation').waitFor()

    await openHistory()
    const box = await row(page, '订单表格').boundingBox()
    await page.mouse.click(box.x + box.width / 2, box.y + box.height - 6)
    await page.locator('.conversation').waitFor()
  })

  check('opening a conversation puts the cursor in the input unless the keyboard is already somewhere else', async (page) => {
    await openHistory()
    await row(page, '订单表格').locator('.history-open').click()
    await page.locator('.conversation textarea').waitFor()
    await page.keyboard.type('abc')
    assert.equal(await page.locator('.conversation textarea').inputValue(), 'abc')

    await openHistory()
    // 点开的同时焦点已经在左侧栏上，不能被抢走。
    await page.locator('.xm-nav-item').first().focus()
    await row(page, '订单表格').locator('.history-open').evaluate((element) => element.click())
    await page.locator('.conversation textarea').waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('xm-nav-item')), true)
  })

  check('renaming saves on Enter, ignores Enter while composing, and gives up on Escape', async (page) => {
    await openHistory()
    async function rename(title) {
      await row(page, title).hover()
      await page.getByRole('button', { name: `${title}，更多` }).click()
      await page.getByRole('menuitem', { name: '重命名' }).click()
      return page.getByLabel('对话名称')
    }
    let input = await rename('订单表格')
    await input.fill('十二月订单')
    await input.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })))
    assert.equal(await input.count(), 1)
    await input.press('Enter')
    await row(page, '十二月订单').waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '十二月订单')

    input = await rename('十二月订单')
    await input.fill('不要的名字')
    await input.press('Escape')
    await row(page, '十二月订单').waitFor()
    assert.equal(await row(page, '不要的名字').count(), 0)
  })

  check('removing asks first and is not offered while the conversation is running, and filters, search and AI narrow the list together', async (page) => {
    await openHistory()
    const count = () => page.locator('li.history-row').count()
    await row(page, '照片整理').hover()
    await page.getByRole('button', { name: '照片整理，更多' }).click()
    await page.getByRole('menuitem', { name: '从列表移除' }).click()
    // 光标先落在“取消”上，按得太快也不会移走。
    await page.getByRole('dialog', { name: '从列表移除' }).getByText('不会删除 Claude Code 中的记录').waitFor()
    await page.keyboard.press('Enter')
    assert.equal(await count(), 9)
    for (const unfinished of ['每日销售报表', '陶艺课预约']) {
      await page.getByRole('button', { name: `${unfinished}，更多` }).focus()
      await page.keyboard.press('Enter')
      assert.equal(await page.getByRole('menuitem', { name: '从列表移除' }).getAttribute('aria-disabled'), 'true', unfinished)
      await page.keyboard.press('Escape')
    }

    await page.getByRole('radio', { name: '进行中' }).click()
    assert.equal(await count(), 2)
    await page.getByRole('radio', { name: '全部' }).click()
    await page.getByLabel('搜索对话').fill('订单')
    assert.equal(await count(), 2)
    await page.getByRole('button', { name: '全部 AI' }).click()
    await page.getByRole('menuitemradio', { name: 'Claude Code' }).click()
    await page.getByText('未找到相关对话').waitFor()
  })

  check('removing the last conversation of the chosen AI goes back to all AIs', async (page) => {
    await openHistory()
    async function remove(title) {
      await row(page, title).hover()
      await page.getByRole('button', { name: `${title}，更多` }).click()
      await page.getByRole('menuitem', { name: '从列表移除' }).click()
      await page.getByRole('button', { name: '移除', exact: true }).click()
    }
    await page.getByRole('button', { name: '全部 AI' }).click()
    await page.getByRole('menuitemradio', { name: 'DeepSeek' }).click()
    assert.equal(await page.locator('li.history-row').count(), 2)
    await remove('订单表格')
    await remove('录入订单')
    assert.equal(await page.locator('li.history-row').count(), 7)
    await page.getByRole('button', { name: '全部 AI' }).waitFor()
  })

  check('history fits a 960x560 window and every row can be reached', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openHistory()
    await row(page, '录入订单').locator('.history-open').focus()
    const result = await page.evaluate(() => {
      const last = document.querySelector('li.history-row:last-child').getBoundingClientRect()
      return { sideways: document.documentElement.scrollWidth > innerWidth, bottom: last.bottom <= innerHeight + 1, outside: [...document.querySelectorAll('.history button, .history input')].filter((element) => element.getBoundingClientRect().right > innerWidth).length }
    })
    assert.deepEqual(result, { sideways: false, bottom: true, outside: 0 })
  })
}
