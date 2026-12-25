import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { openFixturePage } from './fixture-readiness.mjs'
import { createBrowserFixture } from './harness.mjs'

// 1.0 新界面的弹出层要等 AppShell 把盖板挂上才画得出来。“重新登录”“必须更新”这类弹窗
// 软件一打开就要在，没有人点，也没有别的东西会让它再画一次。
const fixture = createBrowserFixture({ viewport: { width: 1440, height: 900 }, sameOriginOnly: true })
let page

before(async () => {
  await fixture.start()
  page = await fixture.newPage()
})
after(async () => { await fixture.stop(); fixture.assertNoPageErrors() })

async function open(scenario) {
  await openFixturePage(page, `${fixture.baseUrl}/xingmang/panels/preview/index.html?scenario=${encodeURIComponent(scenario)}`,
    (timeout) => page.locator('.composer').first().waitFor({ timeout }), { label: 'panels preview' })
}

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

test('a dialog that is there from the first render is drawn, focused and blocks the page behind it', async () => {
  await open('状况4_登录过期')
  const dialog = page.getByRole('dialog')
  assert.equal(await dialog.count(), 1)
  assert.equal(await focusIsInside(dialog), true)
  assert.equal(await page.locator('main.xm-main').evaluate((main) => main.hasAttribute('inert')), true)
})

test('a panel that is there from the first render is drawn, focused, and closes with Escape', async () => {
  await open('首页5_消息')
  const panel = page.getByRole('menu', { name: '消息' })
  assert.equal(await panel.count(), 1)
  assert.equal(await focusIsInside(panel), true)
  await page.keyboard.press('Escape')
  assert.equal(await panel.count(), 0)
})
