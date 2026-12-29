import assert from 'node:assert/strict'

const viewOnlyLabel = '仅允许查看，不允许修改文件'

export default function register({ check, open }) {
  const openPhone = () => open('应用5_手机遥控', '.phone-channel')

  check('the phone page fits small and large windows and every control stays reachable', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      await openPhone()
      const last = page.getByRole('switch', { name: viewOnlyLabel })
      await last.scrollIntoViewIfNeeded()
      const box = await last.boundingBox()
      assert.ok(box && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height, `${viewport.width} 宽时最后一个开关看不到`)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width)
    }
  })

  check('the phone page switches with the keyboard and disconnects only after a question', async (page) => {
    await openPhone()
    const viewOnly = page.getByRole('switch', { name: viewOnlyLabel })
    await viewOnly.press('Space')
    await page.waitForFunction((label) => document.querySelector(`[aria-label="${label}"]`)?.getAttribute('aria-checked') === 'true', viewOnlyLabel)
    await page.getByRole('button', { name: '管理飞书' }).click()
    const dialog = page.getByRole('dialog', { name: '飞书', exact: true })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '管理飞书' }).click()
    await dialog.getByText('已绑定 林晓（尾号 7f3a）').waitFor()
    const question = page.getByRole('dialog', { name: '断开飞书' })
    await dialog.getByRole('button', { name: '断开', exact: true }).click()
    await question.getByText('断开后需重新配对').waitFor()
    await page.keyboard.press('Escape')
    await question.waitFor({ state: 'detached' })
    assert.equal(await dialog.count(), 1)
    await dialog.getByRole('button', { name: '断开', exact: true }).click()
    await question.getByRole('button', { name: '断开', exact: true }).click()
    await page.getByRole('button', { name: '连接飞书' }).waitFor()
  })

  check('turning off asks once for the current task, and cancelling leaves the channel alone', async (page) => {
    await openPhone()
    await page.getByRole('button', { name: '管理飞书' }).click()
    await page.evaluate(() => {
      const { service, change } = window.phonePreview
      const setEnabled = service.setEnabled
      window.phoneChanges = []
      service.setEnabled = (input) => {
        window.phoneChanges.push(input)
        return setEnabled(input)
      }
      change('feishu', { activeTaskId: 'first' })
    })
    const turnOff = page.getByRole('button', { name: '暂时关闭', exact: true })
    const question = page.getByRole('dialog', { name: '暂时关闭飞书遥控' })
    await turnOff.click()
    await question.getByText('任务会中断，待确认的卡片会作废，已产生的费用不退').waitFor()
    await question.getByRole('button', { name: '取消' }).click()
    await question.waitFor({ state: 'detached' })
    await turnOff.click()
    await page.keyboard.press('Escape')
    await question.waitFor({ state: 'detached' })
    await turnOff.click()
    await question.waitFor()
    // 询问期间换了一件事，旧问题不能替新任务做决定。
    await page.evaluate(() => window.phonePreview.change('feishu', { activeTaskId: 'second' }))
    await question.waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => window.phoneChanges), [])
    await turnOff.click()
    await question.getByRole('button', { name: '停止任务并关闭' }).click()
    await page.getByRole('button', { name: '开启飞书' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.phoneChanges), [{ channel: 'feishu', enabled: false, confirmedTaskId: 'second' }])
  })

  check('turning off an idle channel needs no confirmation even when another channel has a task', async (page) => {
    await openPhone()
    await page.evaluate(() => window.phonePreview.change('weixin', { state: 'connected', activeTaskId: 'other' }))
    await page.getByRole('button', { name: '管理飞书' }).click()
    await page.getByRole('button', { name: '暂时关闭', exact: true }).click()
    await page.getByRole('button', { name: '开启飞书' }).waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
  })

  check('connecting WeChat walks through the code from the phone, pairing and the bound person', async (page) => {
    await openPhone()
    await page.getByRole('button', { name: '连接微信' }).click()
    await page.getByRole('img', { name: '微信登录二维码' }).waitFor()
    await page.evaluate(() => window.phonePreview.advanceScan({ kind: 'expired' }))
    await page.getByRole('button', { name: '重新获取' }).click()
    await page.getByRole('img', { name: '微信登录二维码' }).waitFor()
    // 「重新获取」点完就没了，焦点还得在弹窗里，Esc 才关得掉。
    await page.keyboard.press('Escape')
    await page.getByRole('dialog', { name: '连接微信' }).waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '连接微信' }).click()
    await page.getByRole('img', { name: '微信登录二维码' }).waitFor()
    await page.evaluate(() => window.phonePreview.advanceScan({ kind: 'needs-code', wrongCode: false }))
    const field = page.getByLabel('请输入手机上显示的数字')
    await field.fill('9')
    await field.press('Enter')
    await page.getByText('数字不正确，请对照手机重新输入').waitFor()
    await field.fill('1234')
    await field.press('Enter')
    await page.getByRole('dialog', { name: '配对微信' }).getByText('482913').waitFor()
    await page.evaluate(() => window.phonePreview.pairPhone('weixin'))
    await page.getByRole('dialog', { name: '微信已连接' }).getByRole('button', { name: '完成' }).click()
    await page.getByRole('button', { name: '管理微信' }).click()
    await page.getByRole('button', { name: '更换手机' }).click()
    await page.getByRole('dialog', { name: '更换手机' }).getByText('原来的手机将无法继续使用').waitFor()
  })

  check('a late answer about an old QR code does not cover the new one', async (page) => {
    await openPhone()
    await page.getByRole('button', { name: '连接微信' }).click()
    await page.getByRole('img', { name: '微信登录二维码' }).waitFor()
    await page.evaluate(() => {
      window.phonePreview.service.submitScanCode = () => new Promise((resolve) => {
        window.answerOldScan = () => resolve({ ok: false, error: { code: 'LOGIN_EXPIRED', customerMessage: '这次扫码已经结束', retryable: false } })
      })
      window.phonePreview.advanceScan({ kind: 'needs-code', wrongCode: false })
    })
    const field = page.getByLabel('请输入手机上显示的数字')
    await field.fill('9')
    await field.press('Enter')
    await page.waitForFunction(() => typeof window.answerOldScan === 'function')
    await page.evaluate(() => window.phonePreview.advanceScan({ kind: 'expired' }))
    await page.getByRole('button', { name: '重新获取' }).click()
    await page.getByRole('img', { name: '微信登录二维码' }).waitFor()
    await page.evaluate(async () => {
      window.answerOldScan()
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
    assert.equal(await page.getByText('这次扫码已经结束').count(), 0)
    assert.equal(await page.getByRole('img', { name: '微信登录二维码' }).count(), 1)
    // 新的这次还能照常输数字，没有被旧的那次卡在「正在提交」。
    await page.evaluate(() => window.phonePreview.advanceScan({ kind: 'needs-code', wrongCode: false }))
    assert.equal(await page.getByLabel('请输入手机上显示的数字').isEnabled(), true)
  })

  check('the Feishu form keeps its buttons on screen in the smallest window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openPhone()
    await page.evaluate(() => window.phonePreview.change('feishu', { state: 'not-connected', boundPerson: null }))
    await page.getByRole('button', { name: '连接飞书' }).click()
    const dialog = page.getByRole('dialog', { name: '连接飞书' })
    const submit = await dialog.getByRole('button', { name: '连接', exact: true }).boundingBox()
    const card = await dialog.boundingBox()
    assert.ok(submit && card && submit.y + submit.height <= card.y + card.height && card.y + card.height <= 560)
    assert.equal(await dialog.evaluate((element) => element.scrollHeight <= element.clientHeight), true)
    await dialog.getByText('会经过飞书的服务器').scrollIntoViewIfNeeded()
  })

  check('commands on the sample phone use the packaged monospace font', async (page) => {
    await openPhone()
    const family = await page.locator('.phone-bubble > code').evaluate((element) => getComputedStyle(element).fontFamily)
    assert.match(family, /^"?JetBrains Mono Variable/)
  })

  check('a rejected Feishu secret stays in the form with the reason and is gone after closing', async (page) => {
    await openPhone()
    await page.evaluate(() => window.phonePreview.change('feishu', { state: 'not-connected', boundPerson: null }))
    await page.getByRole('button', { name: '连接飞书' }).click()
    await page.getByLabel('App ID').fill('cli_sample')
    await page.getByLabel('App Secret').fill('wrong')
    await page.keyboard.press('Enter')
    await page.getByText('App ID 或 App Secret 不正确，请核对后重试').waitFor()
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.getByText('App ID 或 App Secret 不正确，请核对后重试').waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '连接飞书' }).click()
    assert.equal(await page.getByLabel('App Secret').inputValue(), '')
    await page.getByLabel('App ID').fill('cli_sample')
    await page.getByLabel('App Secret').fill('right')
    await page.keyboard.press('Enter')
    await page.getByRole('dialog', { name: '配对飞书' }).waitFor()
  })
}
