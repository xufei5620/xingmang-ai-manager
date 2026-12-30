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

  check('shortcuts: icon buttons explain themselves on keyboard focus without adding a tab stop', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    for (const [scenario, selector, label] of [
      ['应用3_AI群聊_1新建', '.group-chat-new', '添加附件'],
      ['应用3_AI群聊_5已完成', '.group-chat-composer', '添加附件'],
      ['技能插件', '.plugins-page', '添加 钉钉'],
      ['应用7_Bot_对账1已完成', '.bots-schedule', '提前 30 分钟'],
    ]) {
      await open(scenario, selector)
      const button = page.locator(selector).getByRole('button', { name: label, exact: true })
      assert.equal(await button.getAttribute('title'), label)
      await button.press('Shift+Tab')
      await page.keyboard.press('Tab')
      assert.equal(await button.evaluate((element) => element.matches(':focus-visible')), true)
      const hint = page.locator('.xm-tooltip', { hasText: label })
      await hint.waitFor({ timeout: 2000 })
      const box = await hint.boundingBox()
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= page.viewportSize().width && box.y + box.height <= page.viewportSize().height)
      if (selector === '.group-chat-new') {
        const picker = await page.getByRole('group', { name: '选择 AI' }).boundingBox()
        assert.ok(box.y >= picker.y + picker.height, 'the attachment hint covers the last row of AI choices')
      }
      await page.keyboard.press('Tab')
      assert.equal(await hint.count(), 0)
    }
  })

  check('shortcuts: Escape follows the page back button but leaves the group editor and enlarged preview alone', async (page) => {
    await open('应用3_AI群聊_1新建', '.group-chat-new')
    const draft = page.locator('.group-chat-new textarea')
    await draft.fill('还在输入')
    await page.keyboard.press('Escape')
    assert.equal(await draft.inputValue(), '还在输入')
    await page.locator('.group-chat-new').getByRole('button', { name: '添加附件' }).focus()
    await page.keyboard.press('Escape')
    await page.locator('.group-chat-main').waitFor({ state: 'detached', timeout: 3000 })

    await open('应用3_AI群聊_5已完成', '.group-chat-cards')
    await page.getByRole('button', { name: /全屏预览/ }).first().click()
    const zoomed = page.locator('.group-chat-card.zoomed')
    await zoomed.waitFor()
    await page.keyboard.press('Escape')
    await zoomed.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.group-chat-main').count(), 1)
  })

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

  check('shortcuts: only local settings open before signing in', async (page) => {
    await openHost(page)
    await page.evaluate(() => window.appsHost.signOut())
    await page.locator('.xm-sidebar').waitFor({ state: 'detached' })
    for (const key of ['Control+n', 'F1']) await page.keyboard.press(key)
    await page.waitForTimeout(200)
    assert.equal(await page.locator('.xm-sidebar').count(), 0)
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.keyboard.press('Control+Comma')
    await settings(page).getByRole('button', { name: '数据隐私', exact: true }).waitFor()
    assert.equal(await settings(page).getByRole('button', { name: /账号资料/ }).count(), 0)
    await page.keyboard.press('Escape')
    await settings(page).waitFor({ state: 'detached' })
    assert.equal(await page.locator('.xm-sidebar').count(), 0)
  })
}
