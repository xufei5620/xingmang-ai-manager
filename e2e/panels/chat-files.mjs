import assert from 'node:assert/strict'

export default function register({ check, visit, open }) {
  check('file previews and open buttons work independently by keyboard in the transcript and side panel', async (page) => {
    await open('对话状态08_回答完成', '.conversation-files')
    await page.getByRole('button', { name: '文件和过程' }).click()
    for (const list of [page.locator('.conversation-files'), page.locator('.conversation-panel')]) {
      const preview = list.getByRole('button', { name: /客户名单\.csv/ })
      const launch = list.getByTitle('打开 客户名单.csv', { exact: true })
      assert.equal(await launch.count(), 1)
      await preview.press('Enter')
      await list.getByText('小满工作室').waitFor()
      assert.equal(await list.locator('.conversation-diff i').first().innerText(), '41')
      await page.keyboard.press('Tab')
      assert.ok(await launch.evaluate((element) => element === document.activeElement))
      await page.keyboard.press('Enter')
      await page.getByText('示例数据，不会真的执行').first().waitFor()
      assert.equal(await preview.getAttribute('aria-expanded'), 'true')
      await preview.press('Space')
      assert.equal(await preview.getAttribute('aria-expanded'), 'false')
    }
  })

  check('home chat opens its own folder by id and shows a failure without losing the draft', async (page) => {
    await visit(page, '/xingmang/panels/preview/home-host.html', '.composer-model-bar .model')
    await page.locator('.composer textarea').fill('整理文件')
    await page.locator('.composer-send').click()
    await page.locator('.conversation-turn').first().waitFor()
    const draft = page.locator('.conversation textarea').first()
    await draft.fill('下一句')
    const problem = '找不到这段对话的项目文件夹，请重新选择。'
    await page.evaluate(text => { window.homeHost.folderProblem = text }, problem)
    await page.locator('.conversation').getByRole('button', { name: '更多', exact: true }).click()
    await page.getByRole('menuitem', { name: '打开文件夹' }).click()
    await page.getByText(problem).waitFor()
    const opened = await page.evaluate(() => window.homeHost.calls.filter(([name]) => name === 'open-folder'))
    const conversationId = await page.evaluate(() => window.homeHost.calls.find(([name]) => name === 'send')[1].conversationId)
    assert.ok(conversationId)
    assert.deepEqual(opened, [['open-folder', { folderId: 'default', conversationId }]])
    assert.equal(await draft.inputValue(), '下一句')
  })

  async function stoppedTurn(page, text, attachments) {
    const home = '/xingmang/panels/preview/home-host.html'
    await visit(page, home, '.composer-model-bar .model')
    await page.locator('.composer textarea').fill(text)
    await page.locator('.composer-send').click()
    await page.locator('.conversation-turn').first().waitFor()
    await page.evaluate(files => {
      const key = 'home-host:conversations:7'
      const conversations = JSON.parse(sessionStorage.getItem(key))
      const [, detail] = conversations.at(-1)
      detail.messages[0].attachments = files
      Object.assign(detail.messages[1], { content: '', status: 'stopped', stopReason: 'network-disconnected', hasProgress: false })
      sessionStorage.setItem(key, JSON.stringify(conversations))
    }, attachments)
    await visit(page, home, '.composer-model-bar .model')
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' }).click()
    await page.locator('.history-open', { hasText: text }).first().click()
    const box = page.locator('.conversation-composer')
    const draft = box.locator('textarea')
    const retry = page.getByRole('button', { name: '重试', exact: true })
    return { box, draft, retry }
  }

  async function upload(page, box) {
    await box.getByRole('button', { name: '添加内容' }).click()
    await page.getByRole('menuitem', { name: '上传图片和文件' }).click()
  }

  check('retrying a stopped turn checks the remaining files after removal before accepting Enter', async (page) => {
    const { box, draft, retry } = await stoppedTurn(page, '对比两张订单', ['订单.png', '收据.png'].map((name, i) => ({
      attachmentId: 'expired-' + i, name, kind: 'image', sizeBytes: 42,
    })))
    await retry.click()
    await upload(page, box)
    await box.getByRole('button', { name: '移除 订单.png' }).click()
    await page.evaluate(() => { window.homeHost.nextPicture = { attachmentId: 'picture-2', name: '收据.png' } })
    await upload(page, box)
    await box.getByRole('button', { name: '移除 收据.png' }).waitFor()
    const disabled = await box.locator('.composer-send').isDisabled()
    await draft.press('Enter')
    assert.deepEqual(await page.evaluate(() => window.homeHost.calls.filter(([name]) => name === 'send')), [])
    assert.equal(disabled, true)
    assert.match(await box.locator('.composer-notice.missing').innerText(), /订单\.png/)
    await upload(page, box)
    await box.locator('.composer-send').click()
    const sent = await page.evaluate(() => window.homeHost.calls.filter(([name]) => name === 'send').map(([, input]) => input))
    assert.deepEqual(sent.map(input => input.attachments.map(file => file.name)), [['订单.png', '收据.png']])
  })

  check('retrying a stopped turn asks once which missing picture to replace without opening the picker again', async (page) => {
    const { box, draft, retry } = await stoppedTurn(page, '查看历史图片', [{ attachmentId: 'history:m:1', name: '图片', kind: 'image', sizeBytes: 0 }])
    await retry.click()
    await upload(page, box)
    await box.getByRole('button', { name: '移除 订单.png' }).waitFor()
    await draft.press('Enter')
    assert.equal(await box.locator('.composer-send').isDisabled(), true)
    const reminder = box.locator('.composer-notice.missing')
    assert.match(await reminder.innerText(), /订单\.png/)
    await reminder.getByRole('button', { name: '补第 1 张图' }).click()
    assert.deepEqual(await page.evaluate(() => window.homeHost.calls.filter(([name]) => name === 'send')), [])
    await draft.press('Enter')
    const calls = await page.evaluate(() => window.homeHost.calls)
    assert.equal(calls.filter(([name]) => name === 'select-attachments').length, 1)
    assert.deepEqual(calls.filter(([name]) => name === 'send').map(([, input]) => input.attachments.map(file => file.attachmentId)), [['picture-1']])
  })

  check('retrying a stopped turn keeps its file reminder in the composer until acknowledged', async (page) => {
    const { box, draft, retry } = await stoppedTurn(page, '整理这份文件', [{ attachmentId: 'expired', name: '记录.txt', kind: 'text', sizeBytes: 12 }])
    await draft.fill('先保留下一句')
    await retry.click()
    assert.equal(await draft.inputValue(), '先保留下一句')
    await draft.fill('')
    await retry.click()
    assert.equal(await draft.inputValue(), '整理这份文件')
    const reminder = box.locator('.composer-notice.missing')
    assert.match(await reminder.innerText(), /记录\.txt/)
    assert.equal(await box.locator('.composer-send').isDisabled(), true)
    await draft.press('Enter')
    assert.deepEqual(await page.evaluate(() => window.homeHost.calls.filter(([name]) => name === 'send')), [])
    await reminder.getByRole('button', { name: '知道了' }).click()
    await box.locator('.composer-send').click()
    const sent = await page.evaluate(() => window.homeHost.calls.filter(([name]) => name === 'send').map(([, input]) => input))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].text, '整理这份文件')
    assert.equal(sent[0].attachments, undefined)
  })
}
