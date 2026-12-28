import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('the privacy preview omits bundled licenses and still opens the agreement', async (page) => {
    await open('设置_数据隐私', '.settings-storage')
    const agreement = page.getByRole('button', { name: '查看用户协议和隐私政策' })
    await agreement.waitFor()
    assert.equal(await page.getByText('开源许可').count(), 0)
    await agreement.click()
    const dialog = page.getByRole('dialog', { name: '用户协议' })
    await dialog.waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await agreement.waitFor()
  })
}
