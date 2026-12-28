import assert from 'node:assert/strict'

const compact = { width: 853, height: 498 }

export default function register({ check, open }) {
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
}
