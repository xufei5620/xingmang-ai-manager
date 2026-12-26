import assert from 'node:assert/strict'

export default function register({ check, open }) {
  const openPage = (scenario) => open(scenario, '.page-surface')

  check('log filters, search and export work on what is shown', async (page) => {
    await openPage('运行日志')
    const rows = page.locator('.logs-line')
    const all = await rows.count()
    await page.getByRole('radio', { name: '错误' }).click()
    assert.equal(await rows.count(), 2)
    await page.getByRole('button', { name: '日志来源，当前：全部来源' }).click()
    await page.getByRole('menuitemradio', { name: 'AI 工具' }).click()
    assert.equal(await rows.count(), 1)
    await page.getByRole('button', { name: '导出' }).click()
    await page.getByText('已导出 1 条日志到“下载”文件夹').waitFor()
    await page.getByRole('textbox', { name: '搜索日志' }).fill('zzzz')
    await page.getByText('没有符合条件的日志').waitFor()
    assert.equal(await page.getByRole('button', { name: '导出' }).isDisabled(), true)
    await page.getByRole('button', { name: '清空搜索' }).click()
    await page.getByRole('radio', { name: '全部' }).click()
    await page.getByRole('button', { name: '日志来源，当前：AI 工具' }).click()
    await page.getByRole('menuitemradio', { name: '全部来源' }).click()
    assert.equal(await rows.count(), all)
  })
}
