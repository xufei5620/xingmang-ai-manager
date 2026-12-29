import assert from 'node:assert/strict'

const compact = { width: 853, height: 498 }

export default function register({ check, open, visit }) {
  check('the board and image prompt keep Generate inside the toolbar at minimum width', async (page) => {
    await page.setViewportSize(compact)
    for (const [scenario, ready] of [['应用2_无限画布', '.canvas-board'], ['应用2_生成图片', '.canvas-floating-prompt']]) {
      await open(scenario, ready)
      for (const large of [false, true]) {
        await page.evaluate(async (large) => {
          document.documentElement.dataset.largeText = String(large)
          await document.fonts.ready
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        }, large)
        const tools = page.locator('.canvas-prompt-tools')
        assert.equal(await tools.count(), 1, scenario)
        await page.locator('.canvas-prompt :is(input, textarea)').fill('傍晚的海边')
        const button = tools.getByRole('button', { name: '生成', exact: true })
        const box = await button.boundingBox()
        const bar = await tools.boundingBox()
        assert.ok(box.x + box.width <= bar.x + bar.width + 1 && box.x + box.width <= compact.width, scenario)
        assert.ok(box.y + box.height <= compact.height, scenario)
        await button.click({ trial: true })
      }
    }
  })

  check('the teamwork composer keeps the chosen model readable in a narrow column', async (page) => {
    await page.setViewportSize(compact)
    await open('多AI分工06_进行中', '.teamwork.working')
    const model = page.locator('.teamwork-conversation .composer-model-bar .model > span')
    assert.equal(await model.textContent(), 'DeepSeek Flash')
    assert.ok(await model.evaluate((name) => name.clientWidth > 0 && name.scrollWidth <= name.clientWidth + 1))
    const bar = page.locator('.teamwork-conversation .conversation-composer-toolbar')
    assert.ok(await bar.evaluate((node) => node.scrollWidth <= node.clientWidth + 1))
  })

  check('coding window actions leave the pending badge uncovered on hover and keyboard focus', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport)
      await open('应用1_智能编程_左栏收起', '.code-window-title > .xm-pending-tag')
      const header = page.locator('.code-window-title:has(> .xm-pending-tag)').first()
      const close = header.getByRole('button', { name: '关闭窗口' })
      for (const keyboard of [false, true]) {
        if (keyboard) {
          await page.mouse.move(0, 0)
          await close.focus()
        } else {
          await header.hover()
        }
        const badge = await header.locator('.xm-pending-tag').boundingBox()
        const actions = await header.locator('.code-window-actions').boundingBox()
        assert.ok(badge.x + badge.width <= actions.x + 1)
        await close.click({ trial: true })
      }
    }
  })

  check('adopted group chat keeps the main model and both alternative cards in view', async (page) => {
    await page.setViewportSize(compact)
    await open('应用3_AI群聊_6已采用', '.group-chat-chosen')
    await page.evaluate(() => { document.documentElement.dataset.largeText = 'true' })
    const chosen = page.locator('.group-chat-chosen')
    const cards = chosen.locator('.group-chat-card.aside')
    assert.equal(await cards.count(), 2)
    assert.ok(await chosen.evaluate((row) => row.scrollWidth <= row.clientWidth + 2))
    const model = chosen.locator('.featured > header b')
    assert.ok(await model.evaluate((name) => name.clientWidth > 0 && name.scrollWidth <= name.clientWidth + 1))
    for (const card of await cards.all()) {
      await card.getByRole('button', { name: '改用此版本' }).click({ trial: true })
      assert.ok(await card.evaluate((node) => node.scrollWidth <= node.clientWidth + 1))
    }
  })

  check('the invite code switches to a dark surface with light text in dark mode', async (page) => {
    const colors = async (screen) => {
      await open(screen, '.invite-code')
      return page.locator('.invite-code').evaluate((code) => {
        const style = getComputedStyle(code)
        const brightness = (color) => color.match(/\d+/g).slice(0, 3).reduce((sum, value) => sum + Number(value), 0)
        return brightness(style.backgroundColor) - brightness(style.color)
      })
    }
    assert.ok(await colors('邀请好友1_首页') > 0)
    assert.ok(await colors('邀请好友_深色') < 0)
  })

  check('flying bots stay clear of the title bar buttons at the top of their flight', async (page) => {
    await page.setViewportSize(compact)
    await open('应用7_Bot_执行中', '.bots-overview .bots-bird.fly')
    const birds = page.locator('.bots-overview .bots-bird.fly')
    await birds.evaluateAll((nodes) => {
      for (const bird of nodes) {
        for (const flight of bird.getAnimations()) {
          flight.pause()
          flight.currentTime = flight.effect.getTiming().duration / 2
        }
      }
    })
    for (const bird of await birds.all()) {
      const box = await bird.boundingBox()
      for (const target of ['.xm-window-controls', '.bots-create']) {
        const button = await page.locator(target).boundingBox()
        assert.ok(box.x + box.width <= button.x || box.x >= button.x + button.width || box.y >= button.y + button.height, target)
      }
    }
  })

  check('plan prices and payment summaries fit their cards at the smallest size', async (page) => {
    await page.setViewportSize(compact)
    for (const screen of ['设置_订阅套餐_2使用中', '设置_余额充值']) {
      await open(screen, '.purchase-pay')
      await page.evaluate(() => { document.documentElement.dataset.largeText = 'true' })
      const cards = page.locator('.plan-option, .purchase-pay > div')
      const outside = await cards.evaluateAll((items) => items.flatMap((card) => {
        const rect = card.getBoundingClientRect()
        return [...card.children].filter((item) => {
          const box = item.getBoundingClientRect()
          return box.right > rect.right + 1 || box.bottom > rect.bottom + 1 || box.top < rect.top - 1 || item.scrollWidth > item.clientWidth + 1
        }).map((item) => item.textContent)
      }))
      assert.deepEqual(outside, [], screen)
    }
  })

  check('the payment dialogs keep every button on screen in the smallest window', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, compact]) {
      await page.setViewportSize(viewport)
      for (const screen of ['付款1_等待支付', '付款2_支付成功', '付款3_未到账', '付款4_失败']) {
        await open(screen, '.pay-dialog')
        await page.evaluate(() => { document.documentElement.dataset.largeText = 'true' })
        const cut = await page.locator('.pay-dialog').evaluate((dialog) => {
          const { bottom } = dialog.getBoundingClientRect()
          const body = dialog.querySelector('.pay-body')
          return {
            buttons: [...dialog.querySelectorAll('.pay-actions button')].filter((button) => button.getBoundingClientRect().bottom > Math.min(bottom, innerHeight)).map((button) => button.textContent),
            scrolled: body.scrollHeight - body.clientHeight,
          }
        })
        assert.deepEqual(cut, { buttons: [], scrolled: 0 }, `${screen} ${viewport.width}x${viewport.height}`)
      }
    }
  })

  check('the narrow orders table has room for the type heading and subscription names', async (page) => {
    await page.setViewportSize(compact)
    await open('设置_订单发票_1订单', '.order-table .rec-line')
    const types = page.locator('.order-table .rec-head > span:nth-child(2), .order-table .rec-line > .title')
    assert.ok((await types.count()) > 1)
    assert.deepEqual(await types.evaluateAll((cells) => cells.filter((cell) => cell.scrollWidth > cell.clientWidth + 1).map((cell) => cell.textContent)), [])
  })

  check('the remove action does not cover a long account name or email', async (page) => {
    await open('账号5_切换账号', '.account-switcher-row')
    const row = page.locator('.account-switcher-row:has(> .xm-icon-button)').first()
    await row.evaluate((item) => {
      item.querySelector('b').textContent = '很长的账号名'.repeat(8)
      item.querySelector('small').textContent = 'a'.repeat(50) + '@example.invalid'
    })
    const remove = row.locator('.xm-icon-button')
    await row.hover()
    const button = await remove.boundingBox()
    for (const selector of ['b', 'small']) {
      const text = await row.locator(selector).boundingBox()
      assert.ok(text.x + text.width <= button.x)
    }
    await remove.click({ trial: true })
  })

  check('short windows show an overflow hint without having to hover or scroll first', async (page) => {
    await page.setViewportSize(compact)
    const cases = [
      ['设置_外观设置', '.xm-settings-nav', '.xm-settings-content'],
      ['设置_数据隐私', '.xm-settings-content'],
      ['设置_用量明细_3使用记录', '.xm-settings-content'],
      ['首页', '.home-page'],
      ['AI智能体', '.agents-page'],
    ]
    for (const [screen, ...areas] of cases) {
      await page.mouse.move(0, 0)
      await open(screen, areas[0])
      await page.evaluate(() => {
        document.documentElement.dataset.largeText = 'true'
        const app = document.querySelector('.xm-app')
        app.dataset.platform = 'macos'
        app.dataset.theme = 'dark'
      })
      for (const area of areas) {
        const thumb = page.locator(area + ' > .xm-scroll > .xm-scroll-thumb')
        await thumb.waitFor()
        assert.ok(await thumb.evaluate((element) => Number(getComputedStyle(element).opacity) > 0), screen + ' ' + area)
      }
    }
  })

  // 960×560 的窗口，界面缩放调到 125%、110% 时，页面里差不多分别是这么大。
  for (const [width, height] of [[853, 498], [960, 560]]) {
    for (const platform of ['windows', 'macos']) {
      check(`the smallest window shows the whole sidebar, account menu and canvas tools at ${width}x${height} on ${platform}`, async (page) => {
        await page.setViewportSize({ width, height })
        const show = async (scenario, ready) => {
          await visit(page, `/xingmang/panels/preview/index.html?platform=${platform}&scenario=${encodeURIComponent(scenario)}`, ready)
          await page.evaluate(() => { document.documentElement.dataset.largeText = 'true' })
        }
        const cut = (selector) => page.locator(selector).evaluate((element) => element.scrollHeight - element.clientHeight)
        // 「重启更新」也占着一行的时候最挤。
        await show('顶部栏2_公告和更新', '.xm-update')
        assert.equal(await cut('.xm-sidebar-scroll'), 0)
        await page.getByRole('button', { name: '邮件汇报' }).click({ trial: true })
        await show('首页4_账号菜单', '.xm-popover')
        assert.equal(await cut('.xm-popover'), 0)
        const [menu, signOut] = [await page.locator('.xm-popover').boundingBox(), await page.getByRole('menuitem', { name: '退出登录' }).boundingBox()]
        assert.ok(menu.y >= 40 && signOut.y + signOut.height <= menu.y + menu.height && menu.y + menu.height <= height, JSON.stringify({ menu, signOut }))
        await show('应用2_无限画布', '.canvas-tools')
        const [tools, board] = [await page.locator('.canvas-tools').boundingBox(), await page.locator('.canvas-board').boundingBox()]
        assert.ok(tools.y + tools.height <= board.y + board.height - 8, JSON.stringify({ tools, board }))
        for (const name of ['选择', '分组']) await page.locator('.canvas-tools').getByRole('button', { name }).click({ trial: true })
      })
    }
  }
}
