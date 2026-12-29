import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before } from 'node:test'
import { openFixturePage } from './fixture-readiness.mjs'
import { createBrowserFixture } from './harness.mjs'
// Windows CI deals this file's tests across runners; see e2e/shard-tests.mjs.
import { test } from './shard-tests.mjs'

// 这里放外壳和弹出层的用例。某一页自己的用例放在 e2e/panels/<页面>.mjs，默认导出一个登记函数，
// 会自动收进来，跟这里共用一个浏览器：
//   export default function register({ check, open, visit }) {
//     check('what it does, in English', async (page) => {
//       await open('界面稿里的画面名', '.页面里一定会有的元素')
//     })
//   }
const viewport = { width: 1440, height: 900 }
const fixture = createBrowserFixture({ viewport, sameOriginOnly: true })
let page

before(async () => {
  await fixture.start()
  page = await fixture.newPage()
  // 虚拟时钟属于整个浏览器上下文，装上就卸不掉：后面的用例连浏览器记下的已载入文件都读不到。当场报错，好过红在别的用例上。
  Object.defineProperty(page, 'clock', { get() { throw new Error('大家共用的这一页不能装虚拟时钟，请用 context().browser().newPage() 另开一页') } })
})
after(async () => { await fixture.stop(); fixture.assertNoPageErrors() })

/** 打开一张画面，等到 `ready` 出现才算打开。 */
async function open(scenario, ready = '.composer') {
  await openFixturePage(page, `${fixture.baseUrl}/xingmang/panels/preview/index.html?scenario=${encodeURIComponent(scenario)}`,
    (timeout) => page.locator(ready).first().waitFor({ timeout }), { label: 'panels preview' })
}

/**
 * 从 `open` 打开的画面再去别的网址，或者在另开的一页里打开。跟 `open` 一样，丢了会再来，总时限不变：
 * 检查机器忙的时候，连本机都会偶尔一下连不上。`prepare` 是每次打开前都要重做的事，丢过一次以后页面里的东西就没了。
 */
async function visit(target, url, ready, prepare = async () => undefined) {
  const address = new URL(url, fixture.baseUrl).href
  await openFixturePage({
    goto: async (wanted, options) => {
      await prepare()
      await target.goto(wanted, options)
    },
  }, address, (timeout) => target.locator(ready).first().waitFor({ timeout }), { label: 'panels page' })
}

/** 大家共用一个页面，改过的窗口大小和“减少动画”用完都恢复，不留给下一条。 */
function check(name, run) {
  test(name, async () => {
    try {
      await run(page)
    } finally {
      await page.setViewportSize(viewport)
      // null 是“跟着电脑的设置走”，不是恢复：Windows 的检查机器关着动画，纸飞机那类动画就不出来了。
      await page.emulateMedia({ reducedMotion: 'no-preference' })
    }
  })
}

for (const file of fs.readdirSync(new URL('./panels/', import.meta.url)).filter((name) => name.endsWith('.mjs')).sort()) {
  const { default: register } = await import(`./panels/${file}`)
  register({ check, open, visit })
}

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

// 1.0 新界面的弹出层要等 AppShell 把盖板挂上才画得出来。“重新登录”“必须更新”这类弹窗
// 软件一打开就要在，没有人点，也没有别的东西会让它再画一次。
check('a dialog that is there from the first render is drawn, focused and blocks the page behind it', async () => {
  await open('状况4_登录过期')
  const dialog = page.getByRole('dialog')
  assert.equal(await dialog.count(), 1)
  assert.equal(await focusIsInside(dialog), true)
  assert.equal(await page.locator('main.xm-main').evaluate((main) => main.hasAttribute('inert')), true)
})

check('a panel that is there from the first render is drawn, focused, and closes with Escape', async () => {
  await open('首页5_消息')
  const panel = page.getByRole('menu', { name: '消息' })
  assert.equal(await panel.count(), 1)
  assert.equal(await focusIsInside(panel), true)
  await page.keyboard.press('Escape')
  assert.equal(await panel.count(), 0)
})

// 字体晚一步读完，或者旁边的模型名变长，都会把按钮挤到别处去，按钮自己的大小却没有变。
check('an open menu stays with its button when something beside the button changes width', async () => {
  await open('菜单_模型')
  const menu = page.getByRole('menu')
  await menu.waitFor()
  const button = page.locator('.composer [aria-expanded="true"]')
  const before = await button.evaluate((element) => {
    const { left } = element.getBoundingClientRect()
    const spacer = document.createElement('span')
    spacer.style.cssText = 'flex: none; width: 30px'
    element.after(spacer)
    return { button: left, menu: document.querySelector('[role="menu"]').getBoundingClientRect().left }
  })
  // 比的是菜单离按钮多远，不是挪了几个像素：字体这会儿才读完的话，按钮自己还会再挪几个像素。
  await page.waitForFunction((previous) => {
    const [button, menu] = ['.composer [aria-expanded="true"]', '[role="menu"]'].map((selector) => document.querySelector(selector)?.getBoundingClientRect().left)
    return previous.button - button > 20 && Math.abs((menu - button) - (previous.menu - previous.button)) < 0.5
  }, before, { timeout: 2000 })
})

// 菜单在位置算出来之前是藏着的，藏法不对就接不住焦点，Esc 和方向键都会落空。
check('a menu opened from a button takes the keyboard: arrows move inside it and Escape closes it', async () => {
  await open('首页')
  const trigger = page.getByRole('button', { name: '添加内容' })
  await trigger.click()
  const menu = page.getByRole('menu', { name: '添加内容' })
  assert.equal(await focusIsInside(menu), true)
  await page.keyboard.press('ArrowDown')
  assert.equal(await menu.getByRole('menuitem').first().evaluate((item) => item === document.activeElement), true)
  await page.keyboard.press('Escape')
  assert.equal(await menu.count(), 0)
  assert.equal(await trigger.evaluate((button) => button === document.activeElement), true)
})

test('Escape that cancels Chinese input does not close the dialog around it', async () => {
  await open('首页6_搜索')
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  await dialog.locator('input').evaluate((input) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })))
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await dialog.count(), 1)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
})

// 点过的按钮自己消失了，或者点了弹窗外的空白，焦点就落在页面上。
check('a dialog that lost the focus still closes with Escape and takes Tab back inside', async () => {
  await open('状况4_登录过期')
  const dialog = page.getByRole('dialog')
  await dialog.locator('input').last().focus()
  await page.mouse.click(700, 880)
  assert.equal(await dialog.locator('input').last().evaluate((input) => input === document.activeElement), true)
  await open('首页7_新建对话')
  await dialog.waitFor()
  await page.evaluate(() => document.activeElement.blur())
  await page.keyboard.press('Tab')
  assert.equal(await focusIsInside(dialog), true)
  await page.evaluate(() => document.activeElement.blur())
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
})

check('Tab stays inside an open menu, and a menu that lost the focus still closes with Escape', async () => {
  await open('首页')
  await page.getByRole('button', { name: '添加内容' }).click()
  const menu = page.getByRole('menu', { name: '添加内容' })
  for (const key of ['Shift+Tab', ...Array(12).fill('Tab')]) {
    await page.keyboard.press(key)
    assert.equal(await focusIsInside(menu), true)
  }
  await page.evaluate(() => document.activeElement.blur())
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'detached' })
})

// 点过的那一行被下一级换掉，焦点跟着没了，方向键得接着能用。
check('arrow keys keep working after a menu opens its next level', async () => {
  await open('首页')
  await page.getByRole('button', { name: '添加内容' }).click()
  const menu = page.getByRole('menu', { name: '添加内容' })
  await menu.getByRole('menuitem', { name: '使用技能' }).focus()
  await page.keyboard.press('Enter')
  await menu.getByText('使用技能').waitFor()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  assert.equal(await menu.evaluate((element) => element !== document.activeElement && element.contains(document.activeElement)), true)
})

// 弹窗放不下时按钮停在底部：下面不能露出滚过去的字，Tab 走到的输入框也不能藏在它后面。
check('buttons pinned to the bottom of a long dialog cover what scrolls under them and never hide the focused field', async () => {
  await open('状况4_登录过期')
  const dialog = page.getByRole('dialog')
  const actions = dialog.locator('.xm-dialog-actions')
  await actions.waitFor()
  await actions.evaluate((element) => {
    for (let index = 0; index < 30; index += 1) {
      const row = document.createElement('p')
      row.className = 'long-row'
      row.innerHTML = '<input style="height: 40px; width: 100%; background: red">'
      element.before(row)
    }
  })
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const uncovered = await dialog.evaluate((element) => {
    const box = element.getBoundingClientRect()
    const pinned = element.querySelector('.xm-dialog-actions').getBoundingClientRect()
    return { below: box.bottom - pinned.bottom, shadow: getComputedStyle(element.querySelector('.xm-dialog-actions')).boxShadow }
  })
  assert.ok(uncovered.below <= 36, `buttons float ${uncovered.below}px above the edge`)
  assert.match(uncovered.shadow, /0px 20px 0px 16px/)
  for (let index = 0; index < 32; index += 1) {
    await page.keyboard.press('Tab')
    const hidden = await dialog.evaluate((element) => {
      const field = document.activeElement
      if (!field.closest('.long-row')) return 0
      return field.getBoundingClientRect().bottom - element.querySelector('.xm-dialog-actions').getBoundingClientRect().top
    })
    assert.ok(hidden <= 0, `the focused field is ${hidden}px behind the buttons`)
  }
})

// 窗口宽过 1280 时整页会放大：1366×768 最大化，页面里只有 1280×675；1920×1080 开 150% 缩放还要再矮一点。
check('every sidebar entry fits on a 1366×768 laptop, and the open one is scrolled into view on a lower window', async () => {
  await page.setViewportSize({ width: 1280, height: 672 })
  await open('首页')
  assert.equal(await page.locator('.xm-sidebar-scroll').evaluate((area) => area.scrollHeight - area.clientHeight), 0)
  await page.setViewportSize({ width: 1366, height: 560 })
  const last = page.locator('.xm-sidebar-scroll .xm-nav-item').last()
  await last.evaluate((entry) => entry.click())
  await page.waitForFunction(() => {
    const area = document.querySelector('.xm-sidebar-scroll').getBoundingClientRect()
    const entry = document.querySelector('.xm-sidebar-scroll [aria-current]').getBoundingClientRect()
    return entry.top >= area.top && entry.bottom <= area.bottom
  }, undefined, { timeout: 2000 })
})
