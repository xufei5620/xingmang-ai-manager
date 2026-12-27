import assert from 'node:assert/strict'

export default function register({ check, open }) {
  // 客户按这一行说明决定给不给权限，后半句伸到菜单外面就等于没写。
  check('the whole description of a Codex permission stays inside the menu', async (page) => {
    await open('菜单_模型')
    await page.keyboard.press('Escape')
    await page.locator('.composer button.provider').click()
    await page.getByRole('menuitemradio', { name: 'Codex' }).first().click()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '请求审批' }).click()
    const detail = page.locator('.composer-permissions small').first()
    assert.equal(await detail.textContent(), '可直接修改和删除项目文件，联网或访问外部文件时需要确认')
    const fits = await detail.evaluate((element) => {
      const row = element.closest('.xm-choice').getBoundingClientRect()
      const check = element.closest('.xm-choice').querySelector('.xm-choice-check').getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(element)
      return [...range.getClientRects()].every((box) => box.right <= check.left && box.bottom <= row.bottom)
    })
    assert.equal(fits, true)
  })
}
