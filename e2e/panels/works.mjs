import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('an opened work fills the panel at every window size and folds the sidebar away', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      await open('应用6_我的作品_记账', '.works-page')
      const frame = await page.locator('.works-frame').boundingBox()
      const main = await page.locator('main.xm-main').boundingBox()
      assert.equal(Math.round(main.x + main.width - frame.x - frame.width), 20)
      assert.equal(Math.round(main.y + main.height - frame.y - frame.height), 18)
      assert.equal(main.x < 80, true)
      const edit = await page.getByRole('button', { name: '继续编辑' }).boundingBox()
      assert.equal(edit.x + edit.width < viewport.width - 100, true)
    }
  })
}
