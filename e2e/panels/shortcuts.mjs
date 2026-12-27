import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

// 「按键设置」和账号菜单上写着的快捷键，在真的 HostApp 上按一遍。
export default function register({ check, open }) {
  async function openHost(page) {
    await open('应用中心', '.page-surface')
    await openFixturePage(page, new URL('/xingmang/panels/preview/apps-host.html', page.url()).href,
      (timeout) => page.locator('.xm-sidebar').waitFor({ timeout }), { label: 'apps host' })
    await page.locator('.composer').waitFor()
  }
  const settings = (page) => page.getByRole('dialog', { name: '设置' })

  check('shortcuts: settings, a new conversation and help open from the keyboard, and typed words stay', async (page) => {
    await openHost(page)
    const composer = page.locator('.composer textarea')
    await composer.fill('写了一半的话')
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await page.getByRole('button', { name: '打开新品海报' }).waitFor()

    await page.keyboard.press('Control+Comma')
    await settings(page).waitFor()
    // 弹窗开着时不把底下的页面换掉，也不再开一层。
    await page.keyboard.press('Control+n')
    await page.keyboard.press('F1')
    await page.keyboard.press('Control+Comma')
    assert.equal(await page.getByRole('dialog').count(), 1)
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '打开新品海报' }).waitFor()

    // 菜单开着时按，菜单收起来，只留打开的那一个。
    await page.locator('.xm-sidebar').getByRole('button', { name: /客户甲/ }).click()
    await page.getByRole('menu', { name: '账号' }).waitFor()
    await page.keyboard.press('F1')
    await page.getByRole('menu', { name: '账号' }).waitFor({ state: 'detached' })
    await page.locator('.xm-main').getByText('帮助与客服').first().waitFor()

    await page.keyboard.press('Control+n')
    assert.equal(await composer.inputValue(), '写了一半的话')
  })

  check('shortcuts: nothing opens before signing in', async (page) => {
    await openHost(page)
    await page.evaluate(() => window.appsHost.signOut())
    await page.locator('.xm-sidebar').waitFor({ state: 'detached' })
    for (const key of ['Control+Comma', 'Control+n', 'F1']) await page.keyboard.press(key)
    await page.waitForTimeout(200)
    assert.equal(await page.locator('.xm-sidebar').count(), 0)
    assert.equal(await page.getByRole('dialog').count(), 0)
  })
}
