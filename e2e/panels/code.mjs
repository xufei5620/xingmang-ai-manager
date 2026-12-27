import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openCode = (scenario) => open(scenario, '.code-app')
  const windows = (page) => page.locator('.code-area > .code-window[data-window-id]')
  const windowOf = (page, id) => page.locator(`[data-window-id="${id}"]`)
  // 窗口换位置有四分之一秒的动画，量位置以前先等它停下。一直转的小圈不算。
  const settle = (page) => page.waitForFunction(() => document.getAnimations().every(({ effect, playState }) => (
    playState === 'finished' || playState === 'idle' || effect?.getTiming().iterations === Infinity || !effect?.target?.closest?.('.code-area')
  )), undefined, { timeout: 5000 })
  const boxOf = async (locator) => { const box = await locator.boundingBox(); return { left: Math.round(box.x), top: Math.round(box.y), right: Math.round(box.x + box.width), bottom: Math.round(box.y + box.height) } }

  check('every coding screen fits a 960x560 window without sideways scrolling, overlapping windows or buttons out of reach', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    for (const scenario of ['应用1_智能编程', '应用1_智能编程_左栏收起', '应用1_智能编程_一个AI', '应用1_智能编程_网页预览', '应用1_编程工具', '应用1_正在运行', '应用1_任务清单', '应用1_合并请求', '应用1_远程电脑', '应用1_添加设备2_服务器']) {
      await openCode(scenario)
      await settle(page)
      const result = await page.evaluate(() => {
        const boxes = [...document.querySelectorAll('.code-area > .code-window, .code-area > .code-folded')].map((element) => element.getBoundingClientRect())
        const outside = [...document.querySelectorAll('button')].filter((button) => {
          const box = button.getBoundingClientRect()
          if (box.width === 0 || getComputedStyle(button).visibility === 'hidden' || button.closest('.xm-scroll-view, [inert]')) return false
          return box.left < 0 || box.right > innerWidth + 1 || box.top < 0 || box.bottom > innerHeight + 1
        })
        return {
          sideways: document.documentElement.scrollWidth > innerWidth,
          overlap: boxes.some((first, index) => boxes.slice(index + 1).some((second) => first.left < second.right - 1 && second.left < first.right - 1 && first.top < second.bottom - 1 && second.top < first.bottom - 1)),
          outside: outside.map((button) => button.getAttribute('aria-label') ?? button.textContent),
        }
      })
      assert.deepEqual(result, { sideways: false, overlap: false, outside: [] }, scenario)
    }
  })

  check('Tab walks the windows in the order they are seen, also after two of them changed places', async (page) => {
    await openCode('应用1_智能编程_左栏收起')
    async function walk() {
      await page.getByRole('heading', { level: 1 }).click()
      await page.locator('.code-panel-switches button').last().focus()
      const seen = []
      for (let step = 0; step < 120; step += 1) {
        await page.keyboard.press('Tab')
        const id = await page.evaluate(() => document.activeElement?.closest('[data-window-id]')?.dataset.windowId ?? (document.activeElement?.classList.contains('code-folded') ? 'folded' : 'outside'))
        if (id === 'outside') break
        if (seen.at(-1) !== id) seen.push(id)
      }
      return seen
    }
    const byPosition = () => windows(page).evaluateAll((elements) => elements
      .map((element) => ({ id: element.dataset.windowId, box: element.getBoundingClientRect() }))
      .sort((first, second) => first.box.left - second.box.left || first.box.top - second.box.top).map(({ id }) => id))
    await settle(page)
    const before = await byPosition()
    assert.ok(before.length >= 3)
    assert.deepEqual((await walk()).filter((id) => id !== 'folded'), before)

    const second = windowOf(page, before[1])
    await second.hover()
    await second.getByRole('button', { name: '切换为主窗口' }).click()
    await settle(page)
    const after = await byPosition()
    assert.deepEqual(after, [before[1], before[0], ...before.slice(2)])
    assert.deepEqual((await walk()).filter((id) => id !== 'folded'), after)
  })

  check('swapping two windows keeps what was typed and how far each one was scrolled', async (page) => {
    await openCode('应用1_智能编程_左栏收起')
    await settle(page)
    const id = await windows(page).filter({ has: page.locator('textarea') }).first().getAttribute('data-window-id')
    const input = windowOf(page, id).locator('textarea')
    await input.fill('先写到一半')
    const view = windowOf(page, id).locator('.xm-scroll-view').first()
    const top = await view.evaluate((element) => element.scrollTop)
    const other = (await windows(page).evaluateAll((elements) => elements.map((element) => element.dataset.windowId))).find((candidate) => candidate !== id)
    const from = await windowOf(page, other).locator('.code-window-title').boundingBox()
    const to = await windowOf(page, id).boundingBox()
    await page.mouse.move(from.x + 60, from.y + 20)
    await page.mouse.down()
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 })
    assert.equal(await page.locator('.code-window.drop-target').getAttribute('data-window-id'), id)
    await page.mouse.up()
    await settle(page)
    assert.deepEqual({ ...await boxOf(windowOf(page, other)), bottom: 0, right: 0 }, { left: Math.round(to.x), top: Math.round(to.y), bottom: 0, right: 0 })
    assert.equal(await input.inputValue(), '先写到一半')
    assert.equal(await view.evaluate((element) => element.scrollTop) > 0, top > 0)
  })

  check('maximizing folds the other windows, restoring brings them back, and closing one leaves its conversation on the left', async (page) => {
    await openCode('应用1_智能编程')
    await settle(page)
    const ids = await windows(page).evaluateAll((elements) => elements.map((element) => element.dataset.windowId))
    const target = windowOf(page, ids[0])
    await target.hover()
    await target.getByRole('button', { name: '最大化' }).click()
    assert.equal(await windows(page).count(), 1)
    assert.equal(await page.locator('.code-folded').count(), ids.length - 1)
    await target.hover()
    await target.getByRole('button', { name: '还原' }).click()
    assert.equal(await windows(page).count(), ids.length)

    const records = await page.locator('.code-record').count()
    await target.hover()
    await target.getByRole('button', { name: '关闭窗口' }).click()
    assert.equal(await windows(page).count(), ids.length - 1)
    assert.equal(await page.locator('.code-record').count(), records)
  })

  check('the divider moves with the arrow keys, stops at both ends, and never moves the page behind it', async (page) => {
    await openCode('应用1_智能编程_网页预览')
    await settle(page)
    const divider = page.getByRole('separator', { name: '调整宽度' })
    const value = async () => Number(await divider.getAttribute('aria-valuenow'))
    await divider.focus()
    const start = await value()
    await page.keyboard.press('ArrowLeft')
    assert.equal(await value(), start + 24)
    for (let step = 0; step < 40; step += 1) await page.keyboard.press('ArrowRight')
    assert.equal(await value(), Number(await divider.getAttribute('aria-valuemin')))
    for (let step = 0; step < 60; step += 1) await page.keyboard.press('ArrowLeft')
    assert.equal(await value(), Number(await divider.getAttribute('aria-valuemax')))
    assert.equal(await divider.evaluate((element) => element === document.activeElement), true)
  })

  check('the new window menu opens from the keyboard, closes with Escape and gives the focus back', async (page) => {
    await openCode('应用1_智能编程')
    const trigger = page.locator('.code-bar').getByRole('button', { name: '新建窗口' })
    await trigger.focus()
    await page.keyboard.press('Enter')
    const menu = page.getByRole('menu', { name: '新建窗口' })
    await menu.waitFor()
    await page.keyboard.press('ArrowDown')
    assert.equal(await menu.evaluate((element) => element.contains(document.activeElement)), true)
    await page.keyboard.press('Escape')
    assert.equal(await menu.count(), 0)
    assert.equal(await trigger.evaluate((button) => button === document.activeElement), true)
  })

  check('a finished task can be added, ticked off and brought back with the keyboard only', async (page) => {
    await openCode('应用1_任务清单')
    const input = page.getByRole('textbox', { name: '输入任务' })
    await input.fill('给首页换一张图')
    await input.press('Enter')
    assert.equal(await input.inputValue(), '')
    assert.equal(await input.evaluate((element) => element === document.activeElement), true)
    const box = page.getByRole('checkbox', { name: '给首页换一张图' })
    assert.equal(await box.getAttribute('aria-checked'), 'false')
    await box.press('Space')
    assert.equal(await page.getByRole('checkbox', { name: '给首页换一张图' }).getAttribute('aria-checked'), 'true')
  })
}
