import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openQuestion = (scenario) => open(scenario, '.question')
  const focused = (locator) => locator.evaluate((element) => element === document.activeElement)

  check('a question is answered from the keyboard, and keys typed before the card has focus are ignored', async (page) => {
    await openQuestion('AI提问01_单选')
    const card = page.locator('.question')
    assert.equal(await focused(card), true)
    await page.keyboard.press('2')
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('.question-option[aria-checked="true"]').count(), 0)

    await page.locator('.question-option').first().focus()
    await page.keyboard.press('2')
    assert.equal(await page.locator('.question-option').nth(1).getAttribute('aria-checked'), 'true')
    await page.keyboard.press('ArrowDown')
    assert.equal(await focused(page.locator('.question-option').nth(2)), true)
    await page.keyboard.press('ArrowUp')
    await page.waitForTimeout(500)
    await page.keyboard.press('Enter')
    await page.locator('.question-record', { hasText: 'PDF' }).waitFor()
    // 答完输入框回来，光标也回来。
    await page.locator('.conversation textarea').waitFor()
    assert.equal(await focused(page.locator('.conversation textarea')), true)
  })

  check('several questions move on by themselves, keep earlier answers, and send skipped ones as skipped', async (page) => {
    await openQuestion('AI提问05_仅填写')
    // 示例页是一步步点到第三题的，机器忙时这里会比它快。
    await page.getByText('落款使用哪个名称？').waitFor()
    assert.equal(await page.locator('.question-steps .done').count(), 2)
    await page.locator('.question-steps button').first().click()
    await page.locator('.question-option', { hasText: 'PDF' }).click()
    await page.getByText('落款使用哪个名称？').waitFor()
    await page.waitForTimeout(500)
    await page.getByRole('button', { name: '跳过', exact: true }).click()
    const record = page.locator('.question-record')
    await record.waitFor()
    assert.equal(await record.locator('dl').innerText().then((text) => text.replace(/\s+/g, ' ')), '格式 PDF 内容 放假与返岗日期、值班安排 落款 已跳过')
  })

  check('stopping leaves the question to be answered later as a new message, exactly once', async (page) => {
    await openQuestion('AI提问01_单选')
    await page.locator('.question').getByRole('button', { name: '停止' }).click()
    const reopen = page.getByRole('button', { name: '回答并继续' })
    await reopen.click()
    await page.locator('.question-option', { hasText: '图片' }).click()
    await page.waitForTimeout(500)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.locator('.conversation-turn', { hasText: '通知使用哪种格式：图片' }).waitFor()
    assert.equal(await page.locator('.conversation-turn').count(), 2)
    assert.equal(await reopen.count(), 0)
  })

  check('the buttons of a question stay in reach at 960x560', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    for (const scenario of ['AI提问01_单选', 'AI提问03_多题多选', 'AI提问05_仅填写']) {
      await openQuestion(scenario)
      const boxes = await page.locator('.question .conversation-prompt-actions button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().bottom))
      assert.ok(boxes.every((bottom) => bottom <= 560), `${scenario}：${boxes}`)
      assert.ok(await page.locator('.conversation-view').evaluate((element) => element.clientHeight) >= 60, scenario)
    }
  })
}
