import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

export default function register({ check, open }) {
  const openPage = (scenario) => open(scenario, '.page-surface')

  check('pinning an app and adding a work by keyboard change the sidebar and the page, and can be undone', async (page) => {
    await openPage('应用中心')
    const sidebar = page.locator('.xm-sidebar')
    const pin = page.getByRole('button', { name: '添加到侧边栏：手机遥控' })
    await pin.focus()
    await page.keyboard.press('Enter')
    await sidebar.getByText('手机遥控').waitFor()
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await sidebar.getByText('手机遥控').waitFor({ state: 'detached' })

    const add = page.getByRole('button', { name: '添加作品' })
    await add.focus()
    await page.keyboard.press('Enter')
    assert.equal(await focusIsInside(page.getByRole('menu', { name: '最近作品' })), true)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: '打开活动报名表' }).waitFor()
    await page.getByRole('button', { name: '从应用中心移除 活动报名表' }).focus()
    await page.keyboard.press('Enter')
    // 移除会连里面填的内容一起删，先问，停在“取消”上。
    const asking = page.getByRole('dialog', { name: '从应用中心移除' })
    await asking.getByText('在其中填写的内容将一起删除，无法恢复。', { exact: false }).waitFor()
    await page.keyboard.press('Enter')
    await asking.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '打开活动报名表' }).waitFor()
    await page.getByRole('button', { name: '从应用中心移除 活动报名表' }).click()
    await asking.getByRole('button', { name: '移除', exact: true }).click()
    await page.getByRole('button', { name: '打开活动报名表' }).waitFor({ state: 'detached' })
  })

  async function openHost(page) {
    await openFixturePage(page, new URL('/xingmang/panels/preview/apps-host.html', page.url()).href,
      (timeout) => page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).waitFor({ timeout }), { label: 'app center host' })
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await page.getByRole('button', { name: '添加作品' }).waitFor()
  }

  const calls = (page) => page.evaluate(() => window.appsHost.calls)

  check('works: import a page, open it, keep it in the sidebar, and let menus cover it', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '导入网页文件', exact: true }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).waitFor()
    // 客户在系统窗口里点了取消：什么都不说。
    await page.evaluate(() => { window.appsHost.chosen = null })
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '导入网页文件夹' }).click()
    await page.waitForFunction(() => window.appsHost.calls.length === 2)
    assert.deepEqual(await calls(page), [['import', 'file'], ['import', 'folder']])
    assert.equal(await page.locator('.app-work').count(), 2)

    await page.getByRole('button', { name: '添加到侧边栏：记账小工具' }).click()
    const pinned = page.locator('.xm-sidebar').getByRole('button', { name: '记账小工具' })
    await pinned.click()
    await page.locator('.works-slot').waitFor()
    await page.waitForFunction(() => !document.querySelector('.works-message'))
    // 打开作品时左侧栏慢慢收窄，中间那块跟着变宽，每变一点就重新摆一次，所以打开后面可以跟着几次“摆好”。
    const opening = await calls(page)
    const openedAt = opening.findLastIndex(([kind]) => kind === 'open')
    assert.deepEqual(opening[openedAt], ['open', { workId: 'page-1', visible: true }])
    for (const later of opening.slice(openedAt + 1)) assert.deepEqual(later, ['place', true])
    // 作品那一层永远在网页上面：账号菜单打开时让开，关上再回来。
    await page.locator('.xm-sidebar').getByRole('button', { name: /客户甲/ }).click()
    await page.waitForFunction(() => window.appsHost.calls.at(-1)[1] === false)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => window.appsHost.calls.at(-1)[0] === 'place' && window.appsHost.calls.at(-1)[1] === true)

    await page.evaluate(() => window.appsHost.failView('这个作品的文件找不到了'))
    await page.getByRole('button', { name: '重新打开' }).click()
    await page.locator('.works-slot').waitFor()
    await page.getByRole('button', { name: /^返回/ }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).waitFor()
    assert.deepEqual((await calls(page)).at(-1), ['close', 'page-1'])

    await page.getByRole('button', { name: '从应用中心移除 记账小工具' }).click()
    await page.getByRole('dialog', { name: '从应用中心移除' }).getByRole('button', { name: '移除', exact: true }).click()
    await pinned.waitFor({ state: 'detached' })
  })

  check('works: another account sees none of them, even with one still open', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.locator('.works-slot').waitFor()
    await page.evaluate(() => window.appsHost.switchAccount())
    await page.locator('.works-page').waitFor({ state: 'detached' })
    await page.waitForFunction(() => window.appsHost.calls.at(-1)[0] === 'close')
    assert.equal(await page.locator('.xm-sidebar').getByText('新品海报').count(), 0)
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await page.getByRole('button', { name: '添加作品' }).waitFor()
    assert.equal(await page.locator('.app-work').count(), 0)
  })

  check('the sidebar counts what waits for the customer and clears when it is done', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    const bots = page.locator('.xm-sidebar').getByRole('button', { name: /Bot/ })
    await page.evaluate(() => window.appsHost.setWaiting(2))
    await bots.getByText('2').first().waitFor()
    await page.evaluate(() => window.appsHost.setWaiting(0))
    await bots.getByText('2').first().waitFor({ state: 'detached' })
  })
}
