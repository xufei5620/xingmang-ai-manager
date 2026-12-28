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
}
