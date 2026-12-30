import assert from 'node:assert/strict'

export default function register({ check, open, visit }) {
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

  // 首页预览默认开着分工，正式首页默认关着。先核对开关，再切换。
  async function setTeamwork(page, enabled) {
    await page.locator('.composer button.provider').click()
    await page.getByRole('switch', { name: '多 AI 分工', checked: !enabled }).click()
    await page.keyboard.press('Escape')
  }

  check('the work folder menu explains the default and keeps an explicit choice until it is cleared', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await open('菜单_添加内容')
    const workingFolder = page.getByRole('menuitem', { name: '工作文件夹' })
    const add = page.getByRole('button', { name: '添加内容' })
    const option = page.getByRole('menuitem', { name: '默认文件夹', exact: true })
    assert.equal(await workingFolder.locator('.xm-menu-hint').textContent(), '默认文件夹')
    await workingFolder.click()
    assert.equal(await option.getAttribute('aria-current'), 'true')
    const note = option.locator('small')
    assert.equal(await note.textContent(), '没选文件夹的对话都放在这里')
    assert.equal(await option.getAttribute('aria-describedby'), await note.getAttribute('id'))
    assert.equal(await note.evaluate((element) => {
      const row = element.closest('button')
      const check = row.querySelector('.xm-menu-check').getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(element)
      return [...range.getClientRects()].every((rect) => rect.right <= check.left && rect.bottom <= row.getBoundingClientRect().bottom)
    }), true)
    await page.getByRole('menuitem', { name: '陶艺课预约', exact: true }).click()
    await add.click()
    assert.equal(await workingFolder.locator('.xm-menu-hint').textContent(), '陶艺课预约')
    await workingFolder.click()
    assert.equal(await option.getAttribute('aria-current'), null)
    await option.click()
    await add.click()
    assert.equal(await workingFolder.locator('.xm-menu-hint').textContent(), '默认文件夹')
  })

  check('the whole description of a Codex permission stays inside the menu', async (page) => {
    await open('菜单_模型')
    await page.keyboard.press('Escape')
    await setTeamwork(page, false)
    await page.locator('.composer button.provider').click()
    await page.getByRole('menuitemradio', { name: 'Codex' }).first().click()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '请求审批' }).click()
    await checkDescription(page.locator('.composer-permissions small').first(), '可直接修改和删除项目文件，联网、修改项目外的文件或运行高风险命令通常需要确认。可能读到这台电脑上的其他文件')
  })

  check('the DeepSeek menu shows when commands run without another question', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await open('首页1_首页')
    await setTeamwork(page, false)
    await page.getByRole('button', { name: '每次询问' }).click()
    const descriptions = page.locator('.composer-permissions small')
    await checkDescription(descriptions.first(), '修改文件和运行命令前需要确认')
    await checkDescription(descriptions.nth(1), '直接修改项目文件并运行命令，访问项目外的文件时需要确认（仅读取时可能不询问）')
  })

  for (const entry of ['home', 'app center']) {
    check(`teamwork permissions from ${entry} describe the same approvals for all three tools and revert in chat`, async (page) => {
      await page.setViewportSize({ width: 960, height: 560 })
      await visit(page, '/xingmang/panels/preview/apps-host.html', '.composer-permission')
      const sidebar = page.locator('.xm-sidebar')
      if (entry === 'home') await setTeamwork(page, true)
      else {
        await sidebar.getByRole('button', { name: '应用中心' }).click()
        await page.getByRole('button', { name: '打开多 AI 分工' }).click()
        await page.locator('.teamwork-start .composer-permission').waitFor()
      }

      const ask = '写入清单外的文件、移动或删除文件、运行命令前都需您确认'
      const edit = '可自动写入和移动工作文件夹内的普通文件。删除文件和运行命令前仍需您确认'
      const plan = '沿用已选的文件权限。删除文件和运行命令前仍需您确认'
      for (const [name, expected] of [
        ['Codex', { 请求审批: ask, 完全访问权限: edit }],
        ['Claude Code', { 手动: ask, 接受编辑: edit, 计划: plan, 自动: edit, 跳过权限: edit }],
        ['DeepSeek', { 每次询问: ask, 接受编辑: edit, 完全访问: edit }],
      ]) {
        await page.locator('.composer button.provider').click()
        await page.getByRole('menuitemradio', { name, exact: true }).click()
        await page.locator('.composer-permission').click()
        const rows = page.locator('.composer-permissions .xm-choice')
        await rows.first().waitFor()
        assert.deepEqual(await rows.locator('b').allTextContents(), Object.keys(expected))
        for (const [index, text] of Object.values(expected).entries()) await checkDescription(rows.nth(index).locator('small'), text)
        if (name !== 'DeepSeek') await page.keyboard.press('Escape')
      }

      await page.getByRole('menuitemradio', { name: /^接受编辑/ }).click()
      if (entry === 'home') await setTeamwork(page, false)
      else await sidebar.getByRole('button', { name: '首页', exact: true }).click()
      // 分工由谁来主持单独选，首页还是原来那个。首页上打开分工用的是同一个输入框，选过的权限按工具记着；「多 AI 分工」那一页自己选的不带到首页。
      await page.locator('.composer-permission').filter({ hasText: '请求审批' }).waitFor()
      await page.locator('.composer button.provider').click()
      await page.getByRole('menuitemradio', { name: 'DeepSeek', exact: true }).click()
      await page.getByRole('button', { name: entry === 'home' ? '接受编辑' : '每次询问', exact: true }).click()
      await checkDescription(page.locator('.composer-permissions small').nth(1), '直接修改项目文件并运行命令，访问项目外的文件时需要确认（仅读取时可能不询问）')
    })
  }
}
