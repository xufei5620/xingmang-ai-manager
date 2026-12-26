import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('the bell leads to every message, one kind can be shown alone, and a message opens what it is about', async (page) => {
    await open('首页5_消息', '.xm-messages-all')
    await page.getByRole('button', { name: '查看全部消息' }).click()
    await page.locator('.message-center').waitFor()
    assert.equal(await page.locator('.message-center-row').count(), 10)
    assert.equal(await page.locator('.message-center-row').getByRole('img', { name: '未读' }).count(), 2)

    await page.getByRole('radio', { name: '账单' }).click()
    assert.deepEqual(await page.locator('.message-center-row b').allTextContents(), ['充值成功', '返利到账'])
    await page.getByRole('radio', { name: '待确认' }).click()
    await page.locator('.message-center-row').click()
    await page.locator('.conversation').waitFor()
  })

  check('marking everything read clears the dots and turns the button off', async (page) => {
    await open('首页_消息中心', '.message-center-row')
    const button = page.getByRole('button', { name: '全部标为已读' })
    await button.click()
    assert.equal(await page.getByRole('img', { name: '未读' }).count(), 0)
    assert.equal(await button.isDisabled(), true)
  })
}
