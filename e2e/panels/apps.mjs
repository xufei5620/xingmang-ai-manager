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

  check('works: a file that is not a page says so at once and leaves no card behind', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    const cards = await page.locator('.app-work').count()
    for (const reason of ['这个文件是空的，打不开', '这个文件不是网页，打不开']) {
      await page.evaluate((text) => { window.appsHost.refused = text }, reason)
      await page.getByRole('button', { name: '添加作品' }).click()
      await page.getByRole('menuitem', { name: '导入网页文件', exact: true }).click()
      await page.getByText(reason).waitFor()
    }
    assert.equal(await page.locator('.app-work').count(), cards)
    assert.equal(await page.getByText('网页已添加到应用中心').count(), 0)
  })

  check('works: an open one comes back when switching to another account did not work', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    await page.locator('.xm-sidebar').getByRole('button', { name: /客户甲/ }).click()
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /客户乙/ }).click()
    await page.getByRole('alert').getByText('网络连接失败，请检查网络').waitFor()
    await page.keyboard.press('Escape')
    // 收掉的那一个重新打开了，菜单关上以后露出来，中间不留一整块白。
    await page.waitForFunction(() => window.appsHost.calls.filter(([name]) => name === 'open').length === 2, undefined, { timeout: 5_000 })
    await page.waitForFunction(() => window.appsHost.calls.at(-1)[1] === true || window.appsHost.calls.at(-1)[1]?.visible === true)
    await page.waitForFunction(() => !document.querySelector('.works-message'))
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'open').map(([, { workId }]) => workId), ['image-1', 'image-1'])
  })

  check('works: the shortcuts of the app still work while the cursor is inside an open one', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    const press = (shortcut) => page.evaluate((name) => window.appsHost.pressInWork(name), shortcut)
    const lastPlace = (visible) => page.waitForFunction((shown) => window.appsHost.calls.at(-1)[0] === 'place' && window.appsHost.calls.at(-1)[1] === shown, visible)

    await press('settings')
    await page.getByRole('dialog', { name: '设置' }).waitFor()
    await lastPlace(false)
    await page.keyboard.press('Escape')
    await lastPlace(true)
    await press('search')
    await page.getByRole('combobox').waitFor()
    // 打的字是给搜索框的。
    await page.keyboard.type('记账')
    assert.equal(await page.getByRole('combobox').inputValue(), '记账')
    await page.keyboard.press('Escape')
    await lastPlace(true)
    await press('back')
    await page.getByRole('button', { name: '打开新品海报' }).waitFor()
    assert.deepEqual((await calls(page)).at(-1), ['close', 'image-1'])

    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    await press('help')
    await page.locator('.works-slot').waitFor({ state: 'detached' })
    await page.locator('.xm-main').getByText('帮助与客服').first().waitFor()
  })

  check('works: names of the sidebar icons stay out from under an open one', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    const tip = page.locator('.xm-tooltip')
    const tipPlace = () => tip.evaluate((element) => { const { left, right, top, bottom } = element.getBoundingClientRect(); return { left, right, top, bottom, cut: element.scrollHeight > element.clientHeight + 1 } })
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    for (const size of [{ width: 1440, height: 900 }, { width: 1000, height: 640 }]) {
      await page.setViewportSize(size)
      const icons = page.locator('.xm-sidebar [data-tip]')
      assert.ok(await icons.count() >= 4)
      for (const icon of await icons.all()) {
        await icon.hover()
        // 上一个图标的名字可能还挂着，等到这一个的才量。
        await tip.filter({ hasText: await icon.getAttribute('data-tip') }).waitFor()
        const { left, right, top, bottom, cut } = await tipPlace()
        const slotLeft = await page.locator('.works-slot').evaluate((element) => element.getBoundingClientRect().left)
        const name = `${await icon.getAttribute('data-tip')} at ${size.width}`
        assert.ok(left >= 0 && top >= 0 && bottom <= size.height, `${name} is inside the window`)
        assert.ok(right <= slotLeft, `${name} ends at ${right}, the work starts at ${slotLeft}`)
        assert.equal(cut, false, `${name} is shown whole`)
      }
    }
    // 别的页面照旧写在图标右边。
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('button', { name: /^返回/ }).click()
    await page.getByRole('button', { name: '打开新品海报' }).waitFor()
  })

  check('works: a page that wants the internet says why part of it is missing', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.evaluate(() => { window.appsHost.wantsInternet = true })
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '导入网页文件', exact: true }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).click()
    await page.locator('.xm-toast').getByText('网页里引用了网上的内容，在这里不会显示').waitFor()
    await page.getByRole('button', { name: /^返回/ }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).click()
    await page.locator('.xm-toast').getByText('填写的内容只保存在这台电脑上，移除作品时一起删除').waitFor()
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
