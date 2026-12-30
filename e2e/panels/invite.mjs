import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openInvite = (scenario) => open(scenario, '.invite-page')

  check('the invite page fits every window size without sideways scrolling or cut off buttons', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      for (const scenario of ['邀请好友1_首页', '邀请好友4_历史账号', '邀请好友_深色']) {
        await openInvite(scenario)
        const sideways = await page.locator('.invite-page .xm-scroll-view').evaluate((view) => view.scrollWidth - view.clientWidth)
        assert.equal(sideways <= 0, true, `${scenario} @ ${viewport.width} scrolls sideways`)
        for (const name of ['复制邀请链接', '转入余额', '复制图片', '保存']) {
          const button = page.getByRole('button', { name, exact: true })
          await button.scrollIntoViewIfNeeded()
          const box = await button.boundingBox()
          assert.equal(box.x >= 0 && box.x + box.width <= viewport.width, true, `${name} is cut off in ${scenario} @ ${viewport.width}`)
        }
      }
    }
  })

  check('a transfer refuses too much, then moves the entered amount', async (page) => {
    await openInvite('邀请好友1_首页')
    await page.getByRole('button', { name: '转入余额', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '转入余额' })
    const amount = dialog.getByLabel('转入金额')
    assert.equal(await amount.evaluate((input) => input === document.activeElement), true)
    await amount.fill('99')
    await amount.press('Enter')
    await dialog.getByText('不能超过可用返利').waitFor()
    await amount.fill('5')
    assert.equal(await dialog.getByRole('alert').textContent(), '')
    await dialog.getByText('$133.50').waitFor()
    // 账号里的钱是美元，页面和弹窗里一处人民币都不能有。
    for (const place of [dialog, page.locator('.invite-page')]) assert.doesNotMatch(await place.innerText(), /[¥￥]/)
    await amount.press('Enter')
    await page.locator('.xm-toast', { hasText: '已转入 $5.00' }).waitFor()
    assert.equal(await dialog.count(), 0)
    await page.locator('.invite-available', { hasText: '$7.00' }).waitFor()
  })

  check('a pending transfer accepts only one submission even with repeated Enter', async (page) => {
    await openInvite('邀请好友1_首页')
    // 预览点完就回话。单独挂同一个弹窗，让第一笔等到第二次提交以后再回来。
    await page.evaluate(async () => {
      const loaded = performance.getEntriesByType('resource').map(({ name }) => name)
      const { default: React } = await import(loaded.find((name) => /\/deps\/react\.js/.test(name)))
      const { default: ReactDom } = await import(loaded.find((name) => /\/deps\/react-dom_client\.js/.test(name)))
      const { TransferDialog } = await import('/xingmang/panels/pages/invite/TransferDialog.tsx')
      const { OverlayRootContext } = await import('/xingmang/panels/ui/Popover.tsx')
      const host = ReactDom.createRoot(document.body.appendChild(document.createElement('div')))
      const pending = new Promise((resolve) => { window.finishTransfer = () => resolve({ status: 'done' }) })
      window.transfers = []
      host.render(React.createElement(OverlayRootContext.Provider, { value: document.querySelector('.xm-overlay-root') },
        React.createElement(TransferDialog, {
          summary: { availableReward: 12, transferAllOnly: false }, balance: 128.5,
          onTransfer(request) { window.transfers.push(request); return pending },
          onClose: () => host.unmount(),
        })))
    })
    const dialog = page.getByRole('dialog', { name: '转入余额' })
    const amount = dialog.getByLabel('转入金额')
    await amount.fill('5')
    await amount.press('Enter')
    await amount.press('Enter')
    // 按钮变灰后浏览器可能拦住回车。把第二次提交直接送到表单，核对处理函数自己也会拦。
    await dialog.locator('form').evaluate((form) => form.requestSubmit())
    assert.deepEqual(await page.evaluate(() => window.transfers), [{ kind: 'amount', amount: 5 }])
    await page.evaluate(() => window.finishTransfer())
    await dialog.waitFor({ state: 'detached' })
    // 第一笔返回以后也不能再补交一次。
    assert.equal(await page.evaluate(() => window.transfers.length), 1)
  })

  check('an account that can only move everything cannot edit the amount', async (page) => {
    await openInvite('邀请好友4_历史账号')
    await page.getByRole('button', { name: '转入余额', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '转入余额' })
    assert.equal(await dialog.getByLabel('转入金额').getAttribute('readonly'), '')
    assert.equal(await dialog.getByRole('button', { name: '全部' }).count(), 0)
    await dialog.getByRole('button', { name: '转入', exact: true }).click()
    await page.locator('.xm-toast', { hasText: '已转入 $12.00' }).waitFor()
    assert.equal(await page.getByRole('button', { name: '已全部转入' }).isDisabled(), true)
  })

  check('the picture follows the chosen background and words, and is drawn as a full size PNG', async (page) => {
    await openInvite('邀请好友1_首页')
    await page.getByRole('radio', { name: '热气球' }).click()
    await page.getByLabel('图片上的文字').fill('周末一起来试试')
    assert.equal(await page.locator('.invite-slogan').textContent(), '周末一起来试试')
    assert.match(await page.locator('.invite-card').evaluate((card) => getComputedStyle(card).backgroundImage), /balloons/)
    await page.evaluate(() => {
      const original = HTMLCanvasElement.prototype.toBlob
      HTMLCanvasElement.prototype.toBlob = function (...args) {
        window.lastPictureSize = [this.width, this.height]
        return original.apply(this, args)
      }
    })
    await page.getByRole('button', { name: '复制图片' }).click()
    await page.locator('.xm-toast', { hasText: '图片已复制' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.lastPictureSize), [978, 1536])
  })

  check('a file that is not a picture is refused as a background', async (page) => {
    await openInvite('邀请好友1_首页')
    await page.locator('.invite-backgrounds input').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') })
    await page.locator('.xm-toast', { hasText: '请选择 PNG、JPG 或 WebP 图片' }).waitFor()
  })

  check('a transfer that gets no answer closes the dialog instead of inviting a second try', async (page) => {
    await openInvite('邀请好友1_首页')
    await page.evaluate(() => { document.documentElement.dataset.noAnswer = '' })
    await page.getByRole('button', { name: '转入余额', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '转入余额' })
    await dialog.getByRole('button', { name: '转入', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.locator('.xm-toast', { hasText: '没收到结果，返利可能已经转入，请核对余额' }).waitFor()
    assert.equal(await page.getByRole('button', { name: '复制图片' }).isEnabled(), true)
  })

  check('a picture that could not be copied or saved is not called a failed picture', async (page) => {
    await openInvite('邀请好友1_首页')
    await page.evaluate(() => { document.documentElement.dataset.noAnswer = '' })
    for (const [name, text] of [['复制图片', '图片没有复制成功，请重试'], ['保存', '图片没有保存成功，请重试']]) {
      await page.getByRole('button', { name, exact: true }).click()
      await page.locator('.xm-toast', { hasText: text }).waitFor()
      assert.equal(await page.getByRole('button', { name, exact: true }).isEnabled(), true)
    }
    await page.evaluate(() => { HTMLCanvasElement.prototype.toBlob = function (done) { done(null) } })
    await page.getByRole('button', { name: '复制图片' }).click()
    await page.locator('.xm-toast', { hasText: '图片生成失败，请重试' }).waitFor()
  })
}
