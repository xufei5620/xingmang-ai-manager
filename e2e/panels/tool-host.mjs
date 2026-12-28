import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

export default function register({ check, open }) {
  /** 真的首页、历史对话和工具自己的一栏，主程序是假的，一打开就有几个工具、十来个项目的对话。 */
  async function enter(page, { from = '历史对话', query = '' } = {}) {
    await open('首页1_首页')
    await page.evaluate(() => sessionStorage.clear())
    await openFixturePage(page, new URL(`/xingmang/panels/preview/home-host.html?talks=sample${query}`, page.url()).href,
      (timeout) => page.locator('.composer-model-bar .model').waitFor({ timeout }), { label: 'tool column host' })
    if (from) await page.locator('.xm-sidebar').getByRole('button', { name: from, exact: true }).click()
  }

  const column = (page) => page.locator('.tool-column')
  const row = (page, title) => column(page).locator('.tool-talk', { hasText: title })
  const folder = (page, name) => column(page).getByRole('region', { name, exact: true })
  const title = (page) => page.locator('.xm-page-header h1')
  const titleIs = (page, text) => page.locator('.xm-page-header h1', { hasText: text }).waitFor({ timeout: 5000 })
  const input = (page) => page.locator('.conversation-composer textarea')
  const calls = (page, name) => page.evaluate((wanted) => window.homeHost.calls.filter(([called]) => called === wanted).map(([, detail]) => detail), name)
  const more = async (page, name, action) => {
    await row(page, name).hover()
    await column(page).getByRole('button', { name: `${name}，更多` }).click()
    await page.getByRole('menuitem', { name: action, exact: true }).click()
  }
  const openTalk = (page, name) => page.locator('.history-row').getByRole('button', { name, exact: true }).click()

  check('a tool keeps its column while the customer goes through its conversations, and back returns to where they came from', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await titleIs(page, '按供应商拆分明细')
    // 换着看时这一栏一直是同一个，没有拆掉重画。
    await column(page).evaluate((element) => { element.dataset.kept = 'yes' })
    await row(page, '导出客户名单').click()
    await titleIs(page, '导出客户名单')
    await column(page).getByRole('button', { name: '新建对话' }).click()
    await titleIs(page, '新建对话')
    await column(page).locator('.tool-switcher').click()
    // 只列用得了的；等客户处理的那个工具亮着。
    assert.deepEqual(await page.getByRole('menuitemradio').allTextContents(), ['DeepSeek', 'Codex', 'Claude Code'])
    await page.getByRole('menuitemradio', { name: 'Claude Code' }).getByRole('img', { name: '待确认' }).waitFor()
    await page.getByRole('menuitemradio', { name: 'Claude Code' }).click()
    await titleIs(page, '报名页面改成两步')
    await row(page, '加一个课程日历').click()
    await column(page).locator('.tool-switcher').click()
    await page.getByRole('menuitemradio', { name: 'Codex' }).click()
    // 回到这个工具里刚才看的那一条。
    await titleIs(page, '导出客户名单')
    assert.equal(await column(page).getAttribute('data-kept'), 'yes')
    await column(page).getByRole('button', { name: '返回历史对话' }).click()
    await column(page).waitFor({ state: 'detached' })
    await page.getByText('按供应商拆分明细', { exact: true }).first().waitFor()
  })

  check('a new conversation goes to the tool on screen, shows up in its column, and leaves the choice on the home page alone', async (page) => {
    await enter(page)
    await openTalk(page, '报名页面改成两步')
    await column(page).getByRole('button', { name: '新建对话' }).click()
    await titleIs(page, '新建对话')
    // 点了就能直接写。
    assert.equal(await input(page).evaluate((element) => element === document.activeElement), true)
    await page.keyboard.type('整理报名名单')
    await page.keyboard.press('Enter')
    await titleIs(page, '整理报名名单')
    assert.deepEqual((await calls(page, 'create')).map(({ providerId }) => providerId), ['claude'])
    assert.deepEqual((await calls(page, 'send')).map(({ text }) => text), ['整理报名名单'])
    const created = folder(page, '未选择文件夹').locator('.tool-talk', { hasText: '整理报名名单' })
    await created.locator('[aria-current="page"]').waitFor({ timeout: 5000 })
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.getByRole('button', { name: '切换 AI，当前：Codex' }).waitFor()
    assert.equal(await page.locator('.composer textarea').inputValue(), '')
  })

  check('a folder picked for the new conversation becomes a project of its own', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('button', { name: '新建对话' }).click()
    await page.getByRole('button', { name: '新文件夹' }).click()
    await page.getByRole('menuitem', { name: '选择其他文件夹' }).click()
    await page.locator('.tool-start-folder', { hasText: '网店' }).waitFor()
    await input(page).fill('核对库存')
    await page.locator('.composer-send').click()
    await folder(page, '网店').locator('.tool-talk', { hasText: '核对库存' }).waitFor({ timeout: 5000 })
    assert.equal((await calls(page, 'create'))[0].projectFolderId, 'folder-1')
    assert.equal(await page.locator('.conversation-folder').textContent(), '网店')
  })

  check('words written in the column are still there on the home page, and the other way round', async (page) => {
    await enter(page, { from: null })
    await page.locator('.composer textarea').fill('先写一半')
    await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话', exact: true }).click()
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('button', { name: '新建对话' }).click()
    assert.equal(await input(page).inputValue(), '先写一半')
    await input(page).fill('先写一半，再补一句')
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    assert.equal(await page.locator('.composer textarea').inputValue(), '先写一半，再补一句')
  })

  check('a conversation can be renamed, pinned and removed from the column, and removing the open one starts a new one', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await more(page, '按供应商拆分明细', '重命名')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('12 月供应商明细')
    await page.keyboard.press('Enter')
    await titleIs(page, '12 月供应商明细')
    await more(page, '12 月供应商明细', '置顶')
    await column(page).locator('.tool-pinned', { hasText: '12 月供应商明细' }).waitFor()
    assert.equal(await folder(page, '进货表整理').locator('.tool-talk', { hasText: '12 月供应商明细' }).count(), 0)
    await more(page, '12 月供应商明细', '从列表移除')
    await page.getByRole('dialog', { name: '从列表移除' }).getByRole('button', { name: '移除', exact: true }).click()
    await titleIs(page, '新建对话')
    await row(page, '12 月供应商明细').waitFor({ state: 'detached' })
    assert.deepEqual((await calls(page, 'update')).map(({ title: named, pinned }) => named ?? pinned), ['12 月供应商明细', true])
    assert.equal((await calls(page, 'remove')).length, 1)
  })

  check('what the main process cannot do yet is not on the project menu, and the original app is offered only when it is installed', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await folder(page, '陶艺课网站').hover()
    assert.equal(await column(page).getByRole('button', { name: '陶艺课网站，更多' }).count(), 0)
    await column(page).getByRole('button', { name: '打开原版 Codex' }).click()
    assert.deepEqual(await calls(page, 'launch'), [{ toolId: 'codex-desktop' }])
    await column(page).locator('.tool-switcher').click()
    await page.getByRole('menuitemradio', { name: 'Claude Code' }).click()
    await titleIs(page, '报名页面改成两步')
    assert.equal(await column(page).getByRole('button', { name: /打开原版/ }).count(), 0)
  })

  check('searching in the column finds a conversation by name or by project and opens it', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('button', { name: '搜索对话' }).click()
    await page.keyboard.type('陶艺')
    await column(page).getByText('搜索结果').waitFor()
    assert.equal(await column(page).locator('.tool-talk').count(), 8)
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('手机上按钮')
    await page.waitForFunction(() => document.querySelectorAll('.tool-column .tool-talk').length === 1)
    await page.keyboard.press('Enter')
    await titleIs(page, '手机上按钮太小')
    await column(page).getByRole('button', { name: '取消搜索' }).click()
    await folder(page, '陶艺课网站').locator('[aria-current="page"]').waitFor()
  })

  check('a list that cannot be read says so and comes back on request, with the conversation still usable beside it', async (page) => {
    await enter(page, { query: '&lists=refused' })
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('alert').getByText('对话读取失败').waitFor({ timeout: 5000 })
    await titleIs(page, '按供应商拆分明细')
    await page.evaluate(() => { window.homeHost.refuseLists = false })
    await column(page).getByRole('button', { name: '重新读取' }).click()
    await row(page, '按供应商拆分明细').locator('[aria-current="page"]').waitFor()
  })

  check('a folded column stays folded on the next visit, with the way back beside the title', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    await column(page).getByRole('button', { name: '收起侧栏' }).click()
    await column(page).waitFor({ state: 'hidden' })
    await page.locator('.xm-page-header').getByRole('button', { name: '返回历史对话' }).click()
    await openTalk(page, '导出客户名单')
    await titleIs(page, '导出客户名单')
    assert.equal(await column(page).isVisible(), false)
    await page.locator('.xm-page-header').getByRole('button', { name: '展开侧栏' }).click()
    await row(page, '导出客户名单').waitFor()
  })

  check('the column and the page beside it fit the smallest window in light and dark', async (page) => {
    await enter(page)
    await openTalk(page, '按供应商拆分明细')
    for (const [width, height, theme] of [[960, 560, 'light'], [853, 498, 'light'], [853, 498, 'dark']]) {
      await page.setViewportSize({ width, height })
      await page.evaluate((wanted) => { document.documentElement.dataset.theme = wanted }, theme)
      for (const go of [() => row(page, '按供应商拆分明细').click(), () => column(page).getByRole('button', { name: '新建对话' }).click()]) {
        await go()
        const problems = await page.evaluate(() => {
          const reach = (element) => {
            const box = element.getBoundingClientRect()
            return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
          }
          const issues = document.documentElement.scrollWidth > innerWidth ? ['scrolls sideways'] : []
          for (const selector of ['.composer-send', '.composer-add', '.tool-column-native', '.tool-switcher', '.tool-start-folder']) {
            const element = document.querySelector(selector)
            if (element && !reach(element)) issues.push(`cannot reach ${selector}`)
          }
          return issues
        })
        assert.deepEqual(problems, [], `${width}x${height} ${theme} ${await title(page).textContent()}`)
      }
    }
  })
}
