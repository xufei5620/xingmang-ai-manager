import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('mail marks wait for storage and leave a failed message open for retry', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    const [client] = await Promise.all([page.waitForRequest(/\/deps\/react-dom_client\.js(?:\?|$)/), open('应用4_邮件汇报_4今日汇报', '.xm-app-layout')])
    await page.evaluate(async (client) => {
      const { default: ReactDom } = await import(client)
      const { mailPage } = await import('/xingmang/panels/host/pages/MailPage.tsx')
      const { mailState, todayReport, mailBodies } = await import('/xingmang/panels/fixtures/mail.ts')
      const ok = (data) => ({ ok: true, data })
      const report = { ...todayReport, items: todayReport.items.map((item) => ({ ...item, canMarkImportant: item.mailId !== 'o2' })) }
      const calls = window.markCalls = []
      const notices = window.markNotices = []
      const mail = {
        subscribe: () => () => {},
        getState: async () => ok(mailState),
        getReport: async () => ok(report),
        readMail: async ({ mailId }) => ok(mailBodies[mailId] ?? { ...mailBodies.rent, mailId }),
        changeMail: ({ mailId, change }) => new Promise((resolve) => {
          calls.push([mailId, change.kind])
          window.finishMark = (saved) => resolve(saved ? ok(report) : { ok: false, error: { code: 'WRITE_FAILED', customerMessage: '未能保存标记' } })
        }),
      }
      const place = document.createElement('div')
      place.style.display = 'contents'
      document.querySelector('.xm-app-layout').replaceWith(place)
      ReactDom.createRoot(place).render(mailPage.render({
        domains: { mail }, accountScope: {}, signedIn: true, back: { label: '返回', onBack() {} },
        showToast: ({ text, actionLabel }) => notices.push([text, actionLabel]),
      }))
    }, client.url())
    const others = page.getByRole('region', { name: '其他邮件' })
    const row = (subject) => others.getByRole('button', { name: subject }).locator('..')
    const invalid = row(/照片的回忆/)
    await invalid.getByText('无有效发件地址').waitFor()
    assert.equal(await invalid.getByRole('button', { name: '标为重要' }).isDisabled(), true)
    await invalid.getByRole('button', { name: /照片的回忆/ }).click()
    const reader = page.getByRole('region', { name: '您有 3 张照片的回忆' })
    await reader.getByText('无有效发件地址').waitFor()
    assert.equal(await reader.getByRole('button', { name: '标为重要' }).isDisabled(), true)
    await reader.getByRole('button', { name: '关闭' }).click()

    const valid = row(/拉坯机年末最后三天/)
    await valid.hover()
    const listMark = valid.getByRole('button', { name: '标为重要' })
    await listMark.click()
    assert.equal(await listMark.isDisabled(), true)
    await page.evaluate(() => window.finishMark(false))
    await others.getByRole('alert').filter({ hasText: '未能保存标记' }).waitFor()
    assert.equal(await listMark.isEnabled(), true)

    for (const [entry, subject, label] of [
      [/拉坯机年末最后三天/, '拉坯机年末最后三天', '标为重要'],
      [/下季度房租/, '下季度房租', '标为已处理'],
      [/申请将周六课程改到下午/, '周六亲子课时间调整', '标为已回复'],
    ]) {
      await page.getByRole('button', { name: entry }).click()
      const reading = page.getByRole('region', { name: subject })
      const mark = reading.getByRole('button', { name: label })
      await mark.click()
      assert.equal(await mark.isDisabled(), true)
      await page.evaluate(() => window.finishMark(false))
      await reading.getByRole('alert').filter({ hasText: '未能保存标记' }).waitFor()
      assert.equal(await mark.isEnabled(), true)
      assert.deepEqual(await page.evaluate(() => window.markNotices), [])
      if (label !== '标为已回复') await reading.getByRole('button', { name: '关闭' }).click()
    }
    await page.getByRole('button', { name: '标为已回复' }).click()
    await page.evaluate(() => window.finishMark(true))
    await others.waitFor()
    assert.deepEqual(await page.evaluate(() => window.markNotices), [['已标记', '撤销']])
    assert.deepEqual(await page.evaluate(() => window.markCalls), [
      ['o1', 'important-sender'], ['o1', 'important-sender'], ['rent', 'done'], ['lin', 'done'], ['lin', 'done'],
    ])
  })
}
