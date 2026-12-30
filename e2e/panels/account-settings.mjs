import assert from 'node:assert/strict'

const resetMail = '您正在重置密码，请点击：https://example.com/user/reset?email=alex@example.com&token=0123456789abcdef0123456789abcdef'

export default function register({ check, open, visit }) {
  const openSettings = (scenario) => open(scenario, '.settings-page')
  /** 界面稿里没有的样子，名字见 `preview/pages/profile.tsx`。 */
  const openProfileVariant = async (page, variant) => {
    await openSettings('账号1_账号资料')
    await visit(page, `${page.url()}&variant=${variant}`, '.settings-page')
  }

  check('signed-in privacy opens the two real policy targets without turning reporting on', async (page) => {
    const [client] = await Promise.all([page.waitForRequest(/\/deps\/react-dom_client\.js(?:\?|$)/), open('首页')])
    await page.evaluate(async (client) => {
      const { default: ReactDom } = await import(client)
      const { dataSettings } = await import('/xingmang/panels/host/settings/local/DataSettings.tsx')
      const ok = (data) => ({ ok: true, data })
      const subscribe = () => () => {}
      const calls = window.privacyCalls = []
      const domains = {
        settings: {
          subscribe,
          getSettings: async () => ok({ settings: { sendErrorReports: false, shareUsageStatistics: false }, unavailable: [] }),
          updateSettings: async () => { calls.push('write') },
        },
        deviceData: { subscribe, getStorageUsage: async () => ok({ parts: [] }), listBackups: async () => ok({ backups: [], limit: 10 }) },
        diagnostics: { openLink: async (input) => { calls.push(input); return ok({ opened: true }) } },
      }
      const place = document.createElement('div')
      place.id = 'privacy-test'
      place.style.cssText = 'position: fixed; inset: 0; z-index: 9999; overflow: auto; background: white'
      document.body.append(place)
      ReactDom.createRoot(place).render(dataSettings.render({ domains, readyDomains: Object.keys(domains), openFeatures: new Set(), platform: 'windows' }))
    }, client.url())
    const privacy = page.locator('#privacy-test')
    await privacy.getByText('两项均已关闭').waitFor()
    assert.match(await privacy.innerText(), /用户协议和隐私政策/)
    await privacy.getByRole('button', { name: '查看用户协议', exact: true }).click()
    await privacy.getByRole('button', { name: '查看隐私政策', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => window.privacyCalls), [{ link: 'terms' }, { link: 'privacy' }])
  })

  check('sign-out keeps the task warning and explains that remembered passwords stay on the device', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await open('账号6_退出登录', '.account-sign-out')
    const message = await page.getByRole('dialog', { name: '退出登录' }).innerText()
    assert.match(message, /进行中的任务将停止/)
    assert.match(message, /已记住的密码仍会保留/)
  })

  check('removing a saved account distinguishes signing in again from clearing its password', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await open('账号5_切换账号', '.account-switcher-row')
    await page.getByRole('button', { name: '移除账号 陶小铺' }).click()
    const ask = page.getByRole('alertdialog', { name: '移除账号' })
    assert.match(await ask.innerText(), /移除账号“陶小铺”.*重新登录.*已记住的密码仍会保留.*切换到该账号.*账号资料/)
    await ask.getByRole('button', { name: '取消' }).click()
    await page.getByRole('button', { name: '移除账号 陶小铺' }).waitFor()
  })

  check('account and settings pages fit 960x560 without sideways scrolling or cut-off dialog buttons', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    for (const scenario of ['账号_深色', '账号4_修改密码', '账号7_注销账号', '设置_API Key', '设置_API Key_新建', '设置_对话偏好', '设置_通用设置', '设置_外观设置', '设置_数据隐私_导入', '设置_版本更新_卸载']) {
      await openSettings(scenario)
      const problems = await page.evaluate(() => {
        const found = []
        const view = document.querySelector('.settings-page').closest('.xm-scroll-view')
        if (view.scrollWidth > view.clientWidth) found.push('内容横着滚')
        for (const button of document.querySelectorAll('.settings-sub-footer button')) {
          const { left, top, width, height } = button.getBoundingClientRect()
          if (!button.contains(document.elementFromPoint(left + width / 2, top + height / 2))) found.push(`看不到 ${button.textContent}`)
        }
        return found
      })
      assert.deepEqual(problems, [], scenario)
    }
  })

  check('a half-typed nickname and unsaved instructions are still there after looking at another page', async (page) => {
    await openSettings('账号2_修改昵称')
    await page.getByRole('textbox', { name: '昵称' }).fill('陶小')
    await page.getByRole('button', { name: '对话偏好' }).click()
    await page.getByRole('button', { name: '编辑' }).click()
    await page.locator('.settings-sub textarea').fill('先给结论')
    await page.keyboard.press('Escape')
    await page.getByText('有未保存的修改').waitFor()
    await page.getByRole('button', { name: '账号资料' }).click()
    assert.equal(await page.getByRole('textbox', { name: '昵称' }).inputValue(), '陶小')
    await page.getByRole('button', { name: '对话偏好' }).click()
    await page.getByRole('button', { name: '编辑' }).click()
    assert.equal(await page.locator('.settings-sub textarea').inputValue(), '先给结论')
    await page.getByRole('button', { name: '取消' }).click()
    assert.equal(await page.getByText('有未保存的修改').count(), 1)
    await page.getByRole('button', { name: '编辑' }).click()
    assert.equal(await page.locator('.settings-sub textarea').inputValue(), '先给结论')
    await page.getByRole('dialog', { name: '自定义指令' }).getByRole('button', { name: '保存', exact: true }).click()
    await page.locator('.settings-sub textarea').waitFor({ state: 'detached' })
    assert.equal(await page.getByText('有未保存的修改').count(), 0)
  })

  check('Escape gives up renaming first, then closes settings', async (page) => {
    await openSettings('账号2_修改昵称')
    const settings = page.getByRole('dialog', { name: '设置' })
    await page.getByRole('textbox', { name: '昵称' }).press('Escape')
    await page.getByRole('button', { name: '修改昵称' }).waitFor()
    assert.equal(await settings.count(), 1)
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'detached' })
  })

  check('a wrong current password stays in the dialog, the right one closes it', async (page) => {
    await openSettings('账号1_账号资料')
    await page.getByRole('button', { name: '修改密码' }).click()
    const dialog = page.getByRole('dialog', { name: '修改密码' })
    await dialog.getByLabel('当前密码', { exact: true }).fill('wrong-one')
    await dialog.getByLabel('新密码', { exact: true }).fill('taoyi2026')
    await page.keyboard.press('Enter')
    await dialog.getByText('当前密码错误').waitFor()
    await dialog.getByLabel('当前密码', { exact: true }).fill('12345678')
    await page.keyboard.press('Enter')
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.getByRole('dialog', { name: '设置' }).count(), 1)
  })

  check('an account without a password sets one with the mailed link, and an expired link asks for another', async (page) => {
    await openProfileVariant(page, 'no-password')
    await page.getByRole('button', { name: '设置密码' }).click()
    const dialog = page.getByRole('dialog', { name: '设置密码' })
    await dialog.getByRole('button', { name: '发送邮件' }).click()
    const box = dialog.getByRole('textbox', { name: '邮件里的链接' })
    await dialog.getByText(/^\d+ 秒后可重新发送$/).waitFor()
    await box.fill('https://example.com/pricing')
    await dialog.getByText('未识别到重置链接，请粘贴邮件全文').waitFor()
    await box.fill(`${resetMail}expired`)
    await dialog.getByText('已识别重置链接').waitFor()
    await dialog.getByLabel('新密码', { exact: true }).fill('taoyi2026')
    await page.keyboard.press('Enter')
    await dialog.getByText('链接已失效，请重新发送邮件').waitFor()
    await box.fill(resetMail)
    await dialog.getByLabel('新密码', { exact: true }).fill('taoyi2026')
    await page.keyboard.press('Enter')
    await dialog.waitFor({ state: 'detached' })
  })

  check('signing out another device asks first and keeps the keyboard inside settings', async (page) => {
    await openSettings('账号1_账号资料')
    await page.getByRole('button', { name: '退出 MacBook Air' }).focus()
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: '确认退出' }).focus()
    await page.keyboard.press('Enter')
    await page.getByText('MacBook Air').waitFor({ state: 'detached' })
    assert.equal(await page.getByRole('dialog', { name: '设置' }).evaluate((dialog) => dialog.contains(document.activeElement)), true)
  })

  check('devices that could not be read can be read again', async (page) => {
    await openProfileVariant(page, 'devices-failed')
    await page.getByText('登录设备读取失败').waitFor()
    await page.getByRole('button', { name: '重试' }).click()
    await page.getByText('MacBook Air').waitFor()
  })

  check('Tab leaves the shortcut box, and a taken or bare key cannot be saved', async (page) => {
    await openSettings('设置_按键设置')
    await page.getByRole('button', { name: '设置语音快捷键' }).click()
    const dialog = page.getByRole('dialog', { name: '设置语音快捷键' })
    await page.keyboard.press('v')
    await dialog.getByText('请同时按下 Ctrl 或 Alt').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '保存' }).isDisabled(), true)
    await page.keyboard.press('Control+Shift+V')
    assert.equal(await dialog.getByRole('button', { name: '保存' }).isEnabled(), true)
    await page.keyboard.press('Tab')
    assert.equal(await dialog.getByRole('group').evaluate((box) => box === document.activeElement), false)
  })

  check('a new API key can be filled in without scrolling in a short window, and its choices stay clear of the buttons', async (page) => {
    for (const height of [560, 640, 700]) {
      await page.setViewportSize({ width: 960, height })
      await openSettings('设置_API Key_新建')
      const dialog = page.getByRole('dialog', { name: '新建 API Key' })
      await dialog.getByRole('radio', { name: '90 天', checked: true }).waitFor()
      const { hidden, gap, below } = await dialog.evaluate((box) => {
        const body = box.querySelector('.settings-sub-body')
        const buttons = box.querySelector('.settings-sub-footer button').getBoundingClientRect()
        return {
          hidden: body.scrollHeight - body.clientHeight,
          gap: buttons.top - box.querySelector('[aria-label="有效期"]').getBoundingClientRect().bottom,
          below: window.innerHeight - box.getBoundingClientRect().bottom,
        }
      })
      assert.ok(hidden <= 1, `${height}：还要滚 ${hidden}`)
      assert.ok(gap >= 20, `${height}：离按钮只有 ${gap}`)
      assert.ok(below >= 20, `${height}：离窗口底边只有 ${below}`)
    }
  })

  check('instructions cannot be edited while they are being saved', async (page) => {
    await openSettings('设置_对话偏好')
    await page.getByRole('button', { name: '编辑' }).click()
    const dialog = page.getByRole('dialog', { name: '自定义指令' })
    await dialog.getByRole('textbox').fill('回答尽量简洁')
    const locked = await dialog.evaluate(async (element) => {
      [...element.querySelectorAll('button')].find((button) => button.textContent === '保存').click()
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return element.querySelector('textarea').readOnly && [...element.querySelectorAll('.settings-suggestions button')].every((button) => button.disabled)
    })
    assert.equal(locked, true)
    await dialog.waitFor({ state: 'detached' })
    await page.getByText('回答尽量简洁').waitFor()
  })

  check('the nickname cannot be edited while it is being saved', async (page) => {
    await openSettings('账号2_修改昵称')
    const input = page.getByRole('textbox', { name: '昵称' })
    await input.fill('陶小满')
    const locked = await page.locator('.account-name-editor').evaluate(async (form) => {
      form.requestSubmit()
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return form.querySelector('input').readOnly
    })
    assert.equal(locked, true)
    await input.waitFor({ state: 'detached' })
    await page.getByText('陶小满').first().waitFor()
  })
}
