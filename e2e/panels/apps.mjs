import assert from 'node:assert/strict'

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
    await page.getByRole('button', { name: '打开活动报名表' }).waitFor({ state: 'detached' })
  })
}
