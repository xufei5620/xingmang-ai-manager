import assert from 'node:assert/strict'

export default function register({ check, open, visit }) {
  const openTool = (scenario = '工具对话01_Codex') => open(scenario, '.tool-column')
  const column = (page) => page.locator('.tool-column')
  const row = (page, title) => column(page).locator('.tool-talk', { hasText: title })
  const folder = (page, name) => column(page).getByRole('button', { name, exact: true })
  const more = (page, name) => column(page).getByRole('button', { name: `${name}，更多` })
  const choose = (page, name) => page.getByRole('menuitem', { name }).click()
  const focusedText = (page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent)
  const pageTitle = (page) => page.locator('.xm-page-header h1')

  check('a tool column fits every window size, platform and theme with the longest and the fullest lists', async (page) => {
    const failures = []
    for (const [width, height, scenario, extra] of [
      [1440, 900, '工具对话09_10个项目各30条', ''], [960, 560, '工具对话09_10个项目各30条', ''], [960, 560, '工具对话10_名称很长', ''],
      [960, 560, '工具对话01_Codex', 'platform=macos'], [960, 560, '工具对话06_侧栏收起', 'platform=macos'], [960, 560, '工具对话19_深色', ''], [960, 560, '工具对话05_新建对话', ''],
      [960, 560, '工具对话10_名称很长', 'large'],
    ]) {
      await page.setViewportSize({ width, height })
      const query = extra.startsWith('platform') ? `&${extra}` : ''
      await visit(page, `/xingmang/panels/preview/index.html?scenario=${encodeURIComponent(scenario)}${query}`, '.tool-layout')
      if (extra === 'large') await page.evaluate(() => { document.documentElement.dataset.largeText = 'true' })
      const problems = await page.evaluate(() => {
        const issues = []
        if (document.documentElement.scrollWidth > innerWidth) issues.push('scrolls sideways')
        const column = document.querySelector('.tool-column')
        const frame = document.querySelector('.xm-main').getBoundingClientRect()
        // 正在看的那条、底下的“打开原版”、输入框的发送按钮，不管窗口多矮都要点得到。
        const wanted = [document.querySelector('.composer-send'), ...(column.offsetParent ? [column.querySelector('.tool-column-native')] : [])]
        for (const element of wanted) {
          const box = element?.getBoundingClientRect()
          if (!box || !element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))) issues.push(`cannot reach ${element?.textContent || element?.getAttribute('aria-label')}`)
        }
        for (const element of column.querySelectorAll('.tool-label')) {
          const box = element.getBoundingClientRect()
          if (box.width && box.right > column.getBoundingClientRect().right) issues.push(`sticks out: ${element.textContent}`)
        }
        for (const element of document.querySelectorAll('.xm-page-header > *')) if (element.getBoundingClientRect().right > frame.right) issues.push('header sticks out')
        return issues
      })
      if (problems.length) failures.push({ width, height, scenario, extra, problems })
    }
    assert.deepEqual(failures, [])
  })

  check('ten folders of thirty conversations open to the latest five and list the rest on request', async (page) => {
    await openTool('工具对话09_10个项目各30条')
    const orders = column(page).getByRole('region', { name: '进货表整理' })
    assert.equal(await column(page).locator('.tool-project').count(), 10)
    assert.equal(await column(page).locator('.tool-project-name[aria-expanded="true"]').count(), 1)
    assert.equal(await orders.locator('.tool-talk').count(), 5)
    await orders.getByRole('button', { name: '其余 25 条' }).click()
    assert.equal(await orders.locator('.tool-talk').count(), 30)
    await folder(page, '进货表整理').click()
    await folder(page, '进货表整理').click()
    assert.equal(await orders.locator('.tool-talk').count(), 5, 'folding goes back to the short list')
  })

  check('opening a conversation leaves the folders as they are and clears its new-answer dot', async (page) => {
    await openTool()
    assert.equal(await row(page, '导出客户名单').getByRole('img', { name: '有新回答' }).count(), 1)
    await column(page).getByRole('button', { name: /^导出客户名单/ }).first().click()
    await page.mouse.move(900, 300)
    assert.equal(await pageTitle(page).textContent(), '导出客户名单')
    assert.equal(await row(page, '导出客户名单').getByRole('img', { name: '有新回答' }).count(), 0)
    await column(page).getByRole('button', { name: /^陶艺课网站/ }).first().click()
    await column(page).getByRole('button', { name: /^手机上按钮太小/ }).first().click()
    assert.equal(await column(page).locator('.tool-project-name[aria-expanded="true"]').count(), 2)
    await page.locator('.conversation-folder').waitFor()
    assert.equal(await page.locator('.conversation-folder').textContent(), '陶艺课网站')
  })

  check('a conversation is renamed, pinned and removed from its own menu, and the keyboard stays on the row', async (page) => {
    await openTool()
    await row(page, '修正金额列的格式').hover()
    await more(page, '修正金额列的格式').click()
    await choose(page, '重命名')
    const input = page.getByRole('textbox', { name: '对话名称' })
    assert.equal(await input.evaluate((element) => element === document.activeElement), true)
    await input.fill('金额保留两位小数')
    await input.press('Enter')
    await row(page, '金额保留两位小数').waitFor()
    assert.match(await focusedText(page), /^金额保留两位小数/)

    await row(page, '金额保留两位小数').click({ button: 'right' })
    await choose(page, '置顶')
    assert.equal(await column(page).locator('.tool-pinned .tool-talk').count(), 2)
    assert.equal(await row(page, '金额保留两位小数').count(), 1, 'a pinned conversation is listed once')

    await row(page, '金额保留两位小数').click({ button: 'right' })
    await choose(page, '从列表移除')
    const dialog = page.getByRole('dialog', { name: '从列表移除' })
    assert.match(await dialog.textContent(), /Codex 中的记录/)
    assert.equal(await focusedText(page), '取消', 'Enter alone must not remove anything')
    await dialog.getByRole('button', { name: '移除', exact: true }).click()
    assert.equal(await row(page, '金额保留两位小数').count(), 0)
  })

  check('a running conversation and a folder with one waiting for the customer cannot be removed', async (page) => {
    await openTool()
    await row(page, '核对 12 月进货单价').click({ button: 'right' })
    assert.equal(await page.getByRole('menuitem', { name: '从列表移除' }).isDisabled(), true)
    await page.keyboard.press('Escape')
    await folder(page, /^陶艺课网站/).first().click({ button: 'right' })
    await choose(page, '从列表移除')
    assert.equal(await page.getByRole('dialog').getByRole('button', { name: '移除', exact: true }).isDisabled(), true)
  })

  check('searching stays inside this tool, Escape only ends the search, and Enter opens the first match', async (page) => {
    await openTool()
    const opener = column(page).getByRole('button', { name: '搜索对话', exact: true })
    await opener.click()
    const input = column(page).getByRole('textbox', { name: '搜索对话' })
    await input.fill('客户名单')
    await column(page).getByText('搜索结果').waitFor()
    assert.equal(await column(page).locator('.tool-talk').count(), 1)
    await input.press('Escape')
    await opener.waitFor()
    assert.equal(await opener.evaluate((element) => element === document.activeElement), true)
    assert.equal(await column(page).count(), 1, 'Escape must not leave the tool')
    await opener.click()
    await input.fill('没有这句话')
    await column(page).getByText('未找到相关对话').waitFor()
    await input.fill('客户名单')
    await input.press('Enter')
    assert.equal(await pageTitle(page).textContent(), '导出客户名单')
  })

  check('switching tools shows the other list, and the header folds and restores the column with the keyboard', async (page) => {
    await openTool()
    await column(page).getByRole('button', { name: 'Codex', exact: true }).click()
    await page.getByRole('menuitemradio', { name: /Claude Code/ }).click()
    await column(page).getByText('每日销售报表').waitFor()
    assert.equal(await page.getByPlaceholder('向 Claude Code 发送消息').count(), 1)
    await column(page).getByRole('button', { name: '收起侧栏' }).press('Enter')
    assert.equal(await column(page).isVisible(), false)
    assert.equal(await focusedText(page), '展开侧栏')
    await page.keyboard.press('Enter')
    assert.equal(await column(page).isVisible(), true)
    assert.equal(await focusedText(page), '收起侧栏')
  })

  check('a new conversation starts in the folder the customer was in, and any other can be chosen first', async (page) => {
    await openTool()
    await column(page).getByRole('button', { name: '新建对话', exact: true }).click()
    const chooser = page.locator('.tool-start-folder')
    assert.equal(await chooser.textContent(), '进货表整理')
    await chooser.click()
    await choose(page, '商品照片')
    assert.equal(await chooser.textContent(), '商品照片')
    await folder(page, /^陶艺课网站/).first().click({ button: 'right' })
    await choose(page, '在此项目中新建对话')
    assert.equal(await chooser.textContent(), '陶艺课网站')
  })

  check('resting on a cut-off name shows it in full beside the column, inside the window, and never blocks a click', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openTool('工具对话10_名称很长')
    const card = page.locator('.tool-card')
    await column(page).locator('.tool-project-row').first().hover()
    await card.waitFor()
    assert.match(await card.textContent(), /2026 年第四季度华东区经销商返利核算与对账材料（最终版）.*4 条对话/)
    const last = column(page).locator('.tool-project-row').last()
    await last.scrollIntoViewIfNeeded()
    await page.waitForTimeout(300)
    await last.hover()
    await page.waitForFunction(() => document.querySelector('.tool-card b')?.textContent === '新建文件夹 (3)')
    const box = await card.boundingBox()
    assert.ok(box.x + box.width <= 960 && box.y + box.height <= 560, 'the card must stay inside the window')
    assert.equal(await card.evaluate((element) => getComputedStyle(element).pointerEvents), 'none')
    await last.click()
    assert.equal(await card.count(), 0)
  })
}
