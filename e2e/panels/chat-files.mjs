import assert from 'node:assert/strict'

export default function register({ check, visit }) {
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
    assert.deepEqual(opened, [['open-folder', { folderId: 'default' }]])
    assert.equal(await draft.inputValue(), '下一句')
  })
}
