import assert from 'node:assert/strict'

export default function register({ check, open }) {
  // 客户按这一行说明决定给不给权限，后半句伸到菜单外面就等于没写。
  async function checkDescription(detail, expected) {
    assert.equal(await detail.textContent(), expected)
    const fits = await detail.evaluate((element) => {
      const row = element.closest('.xm-choice').getBoundingClientRect()
      const check = element.closest('.xm-choice').querySelector('.xm-choice-check').getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(element)
      return [...range.getClientRects()].every((box) => box.right <= check.left && box.bottom <= row.bottom)
    })
    assert.equal(fits, true)
  }

  check('the whole description of a Codex permission stays inside the menu', async (page) => {
    await open('菜单_模型')
    await page.keyboard.press('Escape')
    await page.locator('.composer button.provider').click()
    await page.getByRole('menuitemradio', { name: 'Codex' }).first().click()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '请求审批' }).click()
    await checkDescription(page.locator('.composer-permissions small').first(), '可直接修改和删除项目文件，联网、修改项目外的文件或运行高风险命令通常需要确认。可能读到这台电脑上的其他文件')
  })

  check('the DeepSeek menu shows when commands run without another question', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await open('首页1_首页')
    await page.getByRole('button', { name: '每次询问' }).click()
    const descriptions = page.locator('.composer-permissions small')
    await checkDescription(descriptions.first(), '修改文件和运行命令前需要确认')
    await checkDescription(descriptions.nth(1), '直接修改项目文件并运行命令，访问项目外的文件时需要确认（仅读取时可能不询问）')
  })
}
