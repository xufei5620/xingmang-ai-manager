import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openConversation = (scenario) => open(scenario, '.conversation-column')
  const textarea = (page) => page.locator('.conversation textarea')
  const view = (page) => page.locator('.conversation-view .xm-scroll-view')
  // 新内容写进页面到页面跟着滚下去，中间隔着一小段（还没画出来，客户看不见），所以等一下再判断。
  const settlesAtBottom = (page) => page.waitForFunction(() => {
    const element = document.querySelector('.conversation-view .xm-scroll-view')
    return element.scrollHeight - element.scrollTop - element.clientHeight <= 60
  }, undefined, { timeout: 1000 })
  const focused = (locator) => locator.evaluate((element) => element === document.activeElement)

  check('every conversation state fits a 960x560 window without sideways scrolling or buttons out of reach', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    for (const scenario of ['对话状态08_回答完成', '对话状态16_批准修改文件_查看改动', '对话状态17_批准删除文件', '对话状态35_排版样式', '对话状态37_宽表格', '对话状态41_计划待确认', '对话状态44_批准运行命令_管理员权限']) {
      await openConversation(scenario)
      const result = await page.evaluate(() => {
        const footer = document.querySelector('.conversation-column').lastElementChild
        const outside = [...footer.querySelectorAll('button')].filter((button) => {
          const box = button.getBoundingClientRect()
          return box.width > 0 && !button.closest('.xm-scroll-view') && (box.left < 0 || box.right > innerWidth || box.bottom > innerHeight)
        })
        return { sideways: document.documentElement.scrollWidth > innerWidth, outside: outside.map((button) => button.textContent), transcript: document.querySelector('.conversation-view').clientHeight }
      })
      assert.deepEqual({ sideways: result.sideways, outside: result.outside }, { sideways: false, outside: [] }, scenario)
      assert.ok(result.transcript >= 100, `${scenario} 的对话只剩 ${result.transcript} 像素高`)
    }
  })

  check('Enter sends once, not while composing Chinese and not while an answer is running, and focus stays in the input', async (page) => {
    await openConversation('对话状态08_回答完成')
    const input = textarea(page)
    await input.fill('再按长回答整理一次')
    await input.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true })))
    assert.equal(await page.locator('.conversation-turn').count(), 1)
    await input.press('Shift+Enter')
    assert.equal(await input.inputValue(), '再按长回答整理一次\n')
    await input.press('Backspace')
    await input.press('Enter')
    await page.getByRole('button', { name: '停止', exact: true }).waitFor()
    assert.equal(await page.locator('.conversation-turn').count(), 2)
    assert.equal(await focused(input), true)

    // 回答时可以先写下一句，但不会发出去，写好的也不能丢。
    await input.fill('下一句')
    await input.press('Enter')
    assert.equal(await page.locator('.conversation-turn').count(), 2)
    assert.match(await input.inputValue(), /^下一句/)

    // 「停止」刚换上来的半秒里点了不算。点得太早就停不下来，只能等这段长回答自己写完，要半分钟。
    await page.waitForTimeout(550)
    await page.getByRole('button', { name: '停止', exact: true }).click()
    await page.getByRole('button', { name: '发送', exact: true }).waitFor({ timeout: 10_000 })
    assert.match(await input.inputValue(), /^下一句/)
  })

  check('a growing answer is followed at the bottom, left alone once scrolled up, and joined again on request', async (page) => {
    await openConversation('对话状态08_回答完成')
    await textarea(page).fill('长回答')
    await textarea(page).press('Enter')
    await page.locator('.conversation-turn h2').nth(2).waitFor()
    await settlesAtBottom(page)
    assert.equal(await page.getByRole('button', { name: '回到最新' }).count(), 0)

    await view(page).hover()
    await page.mouse.wheel(0, -500)
    const latest = page.getByRole('button', { name: '回到最新' })
    await latest.waitFor()
    const top = await view(page).evaluate((element) => element.scrollTop)
    const sections = await page.locator('.conversation-turn h2').count()
    await page.waitForFunction((count) => document.querySelectorAll('.conversation-turn h2').length > count + 1, sections)
    assert.ok(Math.abs(await view(page).evaluate((element) => element.scrollTop) - top) <= 1, '往上翻以后不能被新内容带走')

    await latest.click()
    await settlesAtBottom(page)
    await latest.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '停止', exact: true }).click()
  })

  check('earlier messages arrive above without moving what is being read', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await open('首页1_首页')
    await page.locator('.composer textarea').fill('你好')
    await page.locator('.composer textarea').press('Enter')
    await page.locator('.conversation-column').waitFor()
    const turn = page.locator('[data-turn="turn-1"]')
    const start = (await turn.boundingBox()).y
    await view(page).hover()
    await page.mouse.wheel(0, -150)
    await page.waitForFunction((from) => document.querySelector('[data-turn="turn-1"]').getBoundingClientRect().top > from, start)
    const before = (await turn.boundingBox()).y
    await page.locator('[data-turn="earlier-0"]').waitFor({ state: 'attached' })
    assert.ok(Math.abs((await turn.boundingBox()).y - before) <= 1, '接上较早的内容时，正在看的地方不能跳走')
  })

  check('an approval takes the keyboard, ignores a key pressed too early, and gives the focus back', async (page) => {
    // 半秒从卡片出现算起。机器慢时光是打开画面就过了半秒，所以钟由用例拨：先停住，出现以后再往前拨。
    const heldClock = await page.addInitScript(() => {
      window.heldNow = 1000
      performance.now = () => window.heldNow
    })
    try {
      await openConversation('对话状态12_批准运行命令')
    } finally {
      await heldClock.dispose()
    }
    const setClock = (now) => page.evaluate((value) => { window.heldNow = value }, now)
    // 等画面画完两次再看，刚按完就数，算了数的那一下也还没画出来。
    const painted = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const allow = page.getByRole('button', { name: '允许一次' })
    assert.equal(await page.evaluate(() => document.activeElement?.closest('.conversation-column') !== null && document.activeElement?.tagName !== 'BUTTON'), true, '焦点在卡片上，不在任何一个按钮上')
    // 批准突然出现时客户可能正在打字，头半秒按到什么都不算数，差一毫秒也不算。
    for (const now of [1000, 1499]) {
      await setClock(now)
      await allow.evaluate((button) => button.click())
      await painted()
      assert.equal(await allow.count(), 1, `出现 ${now - 1000} 毫秒时点了不能算数`)
    }
    await setClock(1500)
    await page.keyboard.press('Enter')
    await painted()
    assert.equal(await allow.count(), 1, '直接按回车不能等于同意')
    await allow.focus()
    await page.keyboard.press('Enter')
    await textarea(page).waitFor()
    assert.equal(await focused(textarea(page)), true)
  })

  check('opening a step keeps the page where it is', async (page) => {
    await openConversation('对话状态08_回答完成')
    const process = page.getByRole('button', { name: /处理过程/ })
    const before = (await process.boundingBox()).y
    await process.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: /已运行 2 条命令/ }).waitFor()
    assert.ok(Math.abs((await process.boundingBox()).y - before) <= 1)
  })

  check('the side panel lists the changed files and the steps, and never squeezes the conversation in a small window', async (page) => {
    await openConversation('对话状态08_回答完成')
    assert.equal(await page.locator('.conversation-panel').count(), 0)
    await page.getByRole('button', { name: '文件和过程' }).click()
    const panel = page.locator('.conversation-panel')
    assert.deepEqual(await panel.locator('.conversation-file-name').allInnerTexts(), ['客户汇总.xlsx', '合并说明.md', '客户名单.csv', '客户汇总_旧.xlsx'])
    await panel.getByRole('button', { name: /客户名单/ }).click()
    await panel.getByText('小满工作室').waitFor()
    await panel.getByRole('radio', { name: '过程' }).click()
    await panel.getByText('已运行 2 条命令').waitFor()

    await page.setViewportSize({ width: 960, height: 560 })
    // 左侧栏收成图标有一段动画，中途对话区比最后窄。等它收完再看，不然看到的不是客户最后看到的。
    await page.waitForFunction(() => document.querySelector('.conversation').clientWidth === 884)
    assert.equal(await panel.isVisible(), false)
    assert.equal(await page.getByRole('button', { name: '文件和过程' }).isVisible(), false)
    assert.ok(await page.locator('.conversation-column').evaluate((element) => element.clientWidth) > 600)
  })

  check('a conversation without changed files has no side panel to open', async (page) => {
    await openConversation('对话3_新对话')
    assert.equal(await page.getByRole('button', { name: '文件和过程' }).count(), 0)
  })
}
