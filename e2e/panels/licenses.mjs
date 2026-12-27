import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('the license list opens one component at a time and Escape goes back to the settings page', async (page) => {
    await open('设置_数据隐私_开源许可', '.settings-license')
    const dialog = page.getByRole('dialog', { name: '开源许可' })
    const text = dialog.locator('pre')
    await text.filter({ hasText: 'Meta Platforms' }).waitFor()
    await dialog.getByRole('button', { name: /^Electron/ }).click()
    assert.equal(await text.count(), 1)
    assert.match(await text.innerText(), /Electron contributors/)
    await page.keyboard.press('Escape')
    assert.equal(await dialog.count(), 0)
    assert.equal(await page.getByRole('button', { name: '查看开源许可' }).count(), 1)
  })
}
