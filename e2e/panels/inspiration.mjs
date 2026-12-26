import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openPage = () => open('灵感广场', '.inspiration-page')

  check('the inspiration page fits every window size without sideways scrolling', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      await openPage()
      const sideways = await page.locator('.inspiration-page .xm-scroll-view').evaluate((view) => view.scrollWidth - view.clientWidth)
      assert.equal(sideways <= 0, true, `scrolls sideways @ ${viewport.width}`)
      await page.getByRole('button', { name: '新年贺卡', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '新年贺卡' })
      const use = await dialog.getByRole('button', { name: '做同款' }).boundingBox()
      assert.equal(use.x + use.width <= viewport.width && use.y + use.height <= viewport.height, true, `the button is cut off @ ${viewport.width}`)
    }
  })

  check('a changed word goes into the sentence that is handed over', async (page) => {
    await open('灵感广场_详情', '.inspiration-detail')
    const dialog = page.getByRole('dialog', { name: '新年贺卡' })
    await dialog.getByLabel('替换“外婆”').fill('妈妈')
    await dialog.getByRole('button', { name: '做同款' }).click()
    await page.locator('.xm-toast', { hasText: '给妈妈设计一张剪纸风格的新年贺卡，文字为“新年吉祥，年年安康”。' }).waitFor()
  })

  check('arrow keys walk through the works but move the cursor while typing', async (page) => {
    await open('灵感广场_详情', '.inspiration-detail')
    await page.keyboard.press('ArrowRight')
    const next = page.getByRole('dialog', { name: '陶艺课预约' })
    await next.waitFor()
    await next.getByLabel('替换“陶艺课”').focus()
    await page.keyboard.press('ArrowRight')
    assert.equal(await next.count(), 1)
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('dialog').count(), 0)
  })

  check('saved works can be shown on their own', async (page) => {
    await openPage()
    await page.getByRole('button', { name: '收藏', exact: true }).click()
    await page.getByText('暂无收藏').waitFor()
    await page.getByRole('button', { name: '收藏', exact: true }).click()
    await page.getByRole('button', { name: '收藏 羊年日历' }).click()
    await page.getByRole('button', { name: '收藏', exact: true }).click()
    assert.deepEqual(await page.locator('.inspiration-card > b').allTextContents(), ['羊年日历'])
  })
}
